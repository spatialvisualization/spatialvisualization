---
title: "Uploading Raster Tiles into a texture_2d_array"
description: "The full copy path for a raster map tile: worker-side decode, copyExternalImageToTexture against an array layer, row-stride rules, and the errors each one raises."
slug: uploading-raster-tiles-into-a-texture-2d-array
type: article
breadcrumb: "Uploading Raster Tiles"
datePublished: 2026-08-11
dateModified: 2026-08-11
---

# Uploading Raster Tiles into a texture_2d_array

The exact sub-problem here is the hand-off between a fetched image and an array layer: a 512-pixel PNG arrives over the network, and a specific layer `z` of an existing `texture_2d_array` has to hold its pixels before the next frame draws, without decoding on the main thread and without a row-stride mistake that shears the image. There are two viable paths — `copyExternalImageToTexture` from an `ImageBitmap`, and `writeTexture` from raw bytes — and they suit different tile types. This page is the complete implementation of both, the rules that govern the copy parameters, and the small set of errors each path can raise. It is one stage of [texture and tile atlas management in WebGPU](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/texture-and-tile-atlas-management-in-webgpu/).

<figure>
<svg viewBox="0 0 940 164" role="img" aria-labelledby="up-path-t up-path-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="up-path-t">Two upload paths, chosen by what the tile carries</title>
  <desc id="up-path-d">A four-stage flow. A fetched tile is decoded either by createImageBitmap on a worker, for PNG and JPEG imagery, or read as raw bytes for data tiles such as elevation grids. The imagery path reaches the GPU through copyExternalImageToTexture, which never materialises pixels in JavaScript. The raw path reaches it through writeTexture, where the caller supplies bytesPerRow and rowsPerImage. Both write into one layer of the same texture 2D array, addressed by the z component of the copy origin.</desc>
  <defs>
    <marker id="up-path-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="940" height="164" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">FETCHED TILE → ARRAY LAYER</text>
  <rect x="24" y="44" width="190" height="86" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="119" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">Fetch</text>
  <text x="119" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">one tile, one request</text>
  <rect x="258" y="44" width="190" height="86" rx="10" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="2"/>
  <text x="353" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">Decode</text>
  <text x="353" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">createImageBitmap on a worker</text>
  <text x="353" y="109" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">or raw bytes for data tiles</text>
  <line x1="218" y1="87" x2="252" y2="87" stroke="currentColor" stroke-width="2" marker-end="url(#up-path-a)"/>
  <rect x="492" y="44" width="190" height="86" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="587" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">Copy</text>
  <text x="587" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">copyExternalImageToTexture</text>
  <text x="587" y="109" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">or writeTexture</text>
  <line x1="452" y1="87" x2="486" y2="87" stroke="currentColor" stroke-width="2" marker-end="url(#up-path-a)"/>
  <rect x="726" y="44" width="190" height="86" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="821" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">Layer z</text>
  <text x="821" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">origin.z is the address</text>
  <text x="821" y="109" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">mipLevel 0</text>
  <line x1="686" y1="87" x2="720" y2="87" stroke="currentColor" stroke-width="2" marker-end="url(#up-path-a)"/>
  <text x="24" y="156" font-size="10.5" fill="currentColor" opacity="0.8">The decode is the only stage that benefits from a worker — the copy has to happen where the device is.</text>
</svg>
<figcaption>Imagery and data tiles diverge at the decode and converge again at the layer. Keeping both paths writing into the same array is what lets one bind group serve a basemap and an elevation layer without a second texture object.</figcaption>
</figure>

## Runnable reference implementation

The decode belongs off the main thread. `createImageBitmap` is available in workers, returns a transferable object, and does the PNG or JPEG work on a background thread; transferring the bitmap back costs no copy. Only the final `copyExternalImageToTexture` has to happen where the device lives.

```typescript
// --- worker.ts: decode only, no GPU access ---
self.onmessage = async (e: MessageEvent<{ url: string; key: string }>) => {
  const res = await fetch(e.data.url);
  const blob = await res.blob();
  // premultiplyAlpha "none" keeps the source values intact for data tiles;
  // use "premultiply" for imagery that will be alpha-blended.
  const bitmap = await createImageBitmap(blob, { premultiplyAlpha: "none" });
  (self as unknown as Worker).postMessage({ key: e.data.key, bitmap }, [bitmap]);
};
```

```typescript
// --- main thread: the copy into one array layer ---
const TILE = 512;

function uploadBitmapToLayer(
  device: GPUDevice,
  tileArray: GPUTexture,
  layer: number,
  bitmap: ImageBitmap,
): void {
  if (bitmap.width !== TILE || bitmap.height !== TILE) {
    throw new Error(`tile is ${bitmap.width}x${bitmap.height}, expected ${TILE}`);
  }
  device.queue.copyExternalImageToTexture(
    { source: bitmap, flipY: false },
    { texture: tileArray, origin: { x: 0, y: 0, z: layer }, mipLevel: 0 },
    { width: TILE, height: TILE, depthOrArrayLayers: 1 },
  );
  bitmap.close();               // release the decoded pixels immediately
}
```

For a tile whose bytes are not an image — an elevation grid of `f32` heights, or a classification raster — `writeTexture` takes the typed array directly and the row stride becomes the caller's responsibility.

```typescript
function uploadRawToLayer(
  device: GPUDevice,
  tileArray: GPUTexture,          // format: "r32float"
  layer: number,
  heights: Float32Array,          // TILE * TILE values, row-major
): void {
  const bytesPerRow = TILE * Float32Array.BYTES_PER_ELEMENT;   // 2048
  if (heights.length !== TILE * TILE) {
    throw new Error(`expected ${TILE * TILE} samples, got ${heights.length}`);
  }
  device.queue.writeTexture(
    { texture: tileArray, origin: { x: 0, y: 0, z: layer }, mipLevel: 0 },
    heights,
    { offset: 0, bytesPerRow, rowsPerImage: TILE },
    { width: TILE, height: TILE, depthOrArrayLayers: 1 },
  );
}
```

`bitmap.close()` matters more than it looks. An `ImageBitmap` holds decoded pixels — a megabyte for a 512-pixel RGBA tile — outside the JavaScript heap, and leaving them to the garbage collector means a basemap pan can hold a few hundred megabytes of decoded images that the GPU already has its own copy of. Closing immediately after the copy releases them deterministically.

## Parameter and configuration reference

| Parameter | Value here | Guidance for map tiles |
| --- | --- | --- |
| `bytesPerRow` | `width × bytesPerPixel` | Must be a multiple of 256 for buffer-sourced copies; `writeTexture` from a typed array relaxes it, but matching the rule keeps the two paths interchangeable. |
| `rowsPerImage` | tile height | Only meaningful when copying more than one layer at a time; set it anyway so a multi-layer copy is a one-line change. |
| `origin.z` | the array layer | This is the whole addressing scheme — `x` and `y` stay zero for a full-tile copy. |
| `mipLevel` | `0` | Higher levels are written by the mip chain, never by the upload. |
| `flipY` | `false` | Web map tiles are already top-left origin; flipping produces a vertically mirrored basemap that looks plausible at a glance. |
| `premultiplyAlpha` | `"none"` for data, `"premultiply"` for imagery | Premultiplying a data tile corrupts every channel wherever alpha is not 1. |
| `colorSpaceConversion` | `"none"` | Prevents the browser applying an embedded ICC profile the shader does not expect. |

The `bytesPerRow` rule is the one worth internalising. It exists because the copy engine reads rows at an alignment the hardware likes, and a source whose rows are packed tighter than the declared stride is read at the wrong offsets. The symptom is not an error.

<figure>
<svg viewBox="0 0 930 278" role="img" aria-labelledby="up-stride-t up-stride-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="up-stride-t">What bytesPerRow describes, and how a mismatch shears</title>
  <desc id="up-stride-d">Two strips show the first three rows of a tile as they sit in the source buffer. In the correct case the declared bytesPerRow matches the true row stride, so row one begins exactly where row zero ends and every row starts at the left edge of the image. In the mismatched case the declared stride is eight bytes longer than the true one, so row one begins eight bytes early, row two sixteen bytes early, and the image shears progressively further left with each row.</desc>
  <defs>
    <marker id="up-stride-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="930" height="278" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">64-BYTE BLOCK</text>
  <text x="133" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">0</text>
  <text x="261" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">4</text>
  <text x="389" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">8</text>
  <text x="517" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">12</text>
  <text x="645" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">16</text>
  <text x="773" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">20</text>
  <text x="901" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">24</text>
  <rect x="133" y="62" width="256" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="261" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">row 0</text>
  <rect x="389" y="62" width="256" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="517" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">row 1</text>
  <rect x="645" y="62" width="256" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="773" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">row 2</text>
  <text x="24" y="80" font-size="12" font-weight="700" fill="currentColor">Correct</text>
  <text x="24" y="97" font-size="10.5" fill="currentColor" opacity="0.8">stride matches</text>
  <text x="133" y="138" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">each row starts where the previous one ended — the image is square</text>
  <rect x="133" y="172" width="256" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="261" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">row 0</text>
  <rect x="389" y="172" width="32" height="52" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="405" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">off</text>
  <rect x="421" y="172" width="256" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="549" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">row 1</text>
  <rect x="677" y="172" width="32" height="52" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="693" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">off</text>
  <rect x="709" y="172" width="192" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="805" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">row 2</text>
  <text x="24" y="190" font-size="12" font-weight="700" fill="currentColor">Mismatched</text>
  <text x="24" y="207" font-size="10.5" fill="currentColor" opacity="0.8">stride too long</text>
  <text x="133" y="248" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">each row starts a little early — the error accumulates and the image shears</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.75">Derive the stride from the format rather than assuming four bytes per texel.</text>
</svg>
<figcaption>A stride mismatch raises nothing. The copy is legal, the bytes are read, and the result is a picture that leans — which is why the shear is worth recognising on sight rather than debugging from first principles.</figcaption>
</figure>

## Where the upload sits in the frame

An upload is a queue operation, not a pass, and that distinction decides where it belongs. `writeTexture` and `copyExternalImageToTexture` are both issued on the queue directly rather than recorded into a command encoder, which means they are ordered against submissions but are not part of one. In practice the queue processes them in call order relative to the submits around them, so an upload issued before `queue.submit()` is visible to that submission and one issued after is not.

The consequence for a tile pipeline is that uploads should be drained at a single point each frame, before the encoder for that frame is finished. Scattering them through the code — one when a fetch resolves, another when a worker posts back, a third from a cache warm-up — makes the set of tiles a given frame can see depend on network timing, and produces the intermittent bug where a tile appears one frame later than its neighbours on slow connections but never on a fast one.

Draining also gives a natural place to bound the work. A pan that crosses several tile boundaries at once can resolve twenty tiles in a single frame, and twenty megabytes of copies in one frame is a visible hitch. Taking a fixed number per frame — four is a reasonable starting point at 512 pixels — spreads the cost across a few frames and, because the missing tiles simply render at the coarser zoom level below them, costs nothing a user notices.

## Failure modes specific to this upload

- **The tile renders as a diagonal smear.** `bytesPerRow` is larger or smaller than the true row stride of the source, so each successive row starts at the wrong offset and the image shears progressively. Detection: the shear angle is constant and the first row is correct. Fix: compute `bytesPerRow` from the format's bytes-per-texel rather than assuming four.
- **`GPUValidationError: Destination origin is out of range`.** `origin.z` is at or past `depthOrArrayLayers`. This is almost always an off-by-one in the layer allocator rather than a copy bug. Fix: assert the layer index against the texture's declared layer count at the allocation site, where the error is attributable.
- **The basemap is upside down.** `flipY: true` on tiles that already use a top-left origin. Web Mercator tile schemes are top-left; TMS schemes are bottom-left, and mixing the two in one basemap is the usual cause of a single flipped layer among correct ones.
- **Imagery looks washed out where it is translucent.** Alpha was premultiplied twice — once by `createImageBitmap` and once by the blend state. Pick one: premultiply at decode and use a premultiplied blend, or neither.
- **Memory climbs during a pan and never falls.** `ImageBitmap` objects are not being closed. Detection: memory rises in steps of exactly one tile's decoded size. Fix: `close()` immediately after the copy.

<figure>
<svg viewBox="0 0 520 276" role="img" aria-labelledby="up-fail-t up-fail-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="up-fail-t">Upload symptoms and where each one comes from</title>
  <desc id="up-fail-d">A table of four upload symptoms with their cause and fix. A diagonal smear comes from a bytesPerRow that disagrees with the source stride, fixed by computing it from the format. An out-of-range validation error comes from a layer index past the array depth, fixed by asserting at the allocator. An upside-down basemap comes from flipY set on tiles that already use a top-left origin, fixed by turning it off. Memory that climbs during a pan comes from ImageBitmap objects that are never closed, fixed by closing after the copy.</desc>
  <defs>
    <marker id="up-fail-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="520" height="276" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">UPLOAD SYMPTOM · CAUSE · FIX</text>
  <text x="262" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Cause</text>
  <text x="418" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Fix</text>
  <line x1="24" y1="70" x2="496" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">diagonal smear</text>
  <rect x="190" y="81" width="144" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="262" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">stride mismatch</text>
  <rect x="346" y="81" width="144" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="418" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">derive from the format</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">validation: out of range</text>
  <rect x="190" y="123" width="144" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="262" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">layer past the depth</text>
  <rect x="346" y="123" width="144" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="418" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">assert at the allocator</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">basemap upside down</text>
  <rect x="190" y="165" width="144" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="262" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">flipY on a top-left scheme</text>
  <rect x="346" y="165" width="144" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="418" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">flipY: false</text>
  <text x="24" y="227" font-size="11.5" font-weight="700" fill="currentColor">memory climbs on pan</text>
  <rect x="190" y="207" width="144" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="262" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">bitmaps never closed</text>
  <rect x="346" y="207" width="144" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="418" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">bitmap.close()</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.78">All four are visible within one pan of a fresh basemap — pan before shipping.</text>
</svg>
<figcaption>Only the second of these raises an error. The other three produce a map that renders, which is why each is worth recognising by its signature rather than waiting for the console to say something.</figcaption>
</figure>

## Backend / Python interop note

Where the tiles are produced by a Python service, two decisions on that side remove work from the browser entirely.

The first is to emit a fixed tile size and a fixed format for a whole layer, and to say so in the layer metadata. A client that has to branch on tile dimensions cannot use a `texture_2d_array` at all, and discovering a 256-pixel tile in a 512-pixel array at upload time is a runtime failure rather than a configuration one.

The second is to pre-encode elevation rather than shipping `f32`. Writing heights as three channels of an 8-bit RGB tile — the Terrarium encoding is `height = (r * 256 + g + b / 256) - 32768` — quarters nothing on the wire, since `f32` is also four bytes, but it removes the dependency on the `float32-filterable` optional feature and works on every adapter. With `rasterio` and `numpy` the encode is a handful of array operations:

```python
import numpy as np

def encode_terrarium(heights: np.ndarray) -> np.ndarray:
    """heights: 2-D float32 array of metres -> (H, W, 3) uint8 tile."""
    v = np.clip(heights + 32768.0, 0.0, 65535.99)
    r = np.floor(v / 256.0)
    g = np.floor(v - r * 256.0)
    b = np.floor((v - np.floor(v)) * 256.0)
    return np.stack([r, g, b], axis=-1).astype(np.uint8)
```

The client then samples with `nearest`, decodes in the shader with the inverse expression, and gets metres back — with the caveat that no interpolation is possible without decoding neighbouring texels manually, which is exactly the trade the `r32float` path avoids.

## Related

- [Texture and tile atlas management in WebGPU](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/texture-and-tile-atlas-management-in-webgpu/) — the topic this page belongs to.
- [Generating mipmaps for WebGPU map tiles](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/texture-and-tile-atlas-management-in-webgpu/generating-mipmaps-for-webgpu-map-tiles/) — what happens to a layer after it is uploaded.
- [Evicting tile textures without stalling the queue](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/texture-and-tile-atlas-management-in-webgpu/evicting-tile-textures-without-stalling-the-queue/) — how a layer becomes free again.
- [VRAM budget management across tile zoom levels](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/vram-budget-management-across-tile-zoom-levels/) — how many layers you can afford.
- [Initializing WebGPU devices for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/) — where the device and its limits come from.
