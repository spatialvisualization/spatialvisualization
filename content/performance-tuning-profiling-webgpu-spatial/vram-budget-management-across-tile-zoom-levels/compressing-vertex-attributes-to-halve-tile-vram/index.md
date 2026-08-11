---
title: "Compressing Vertex Attributes to Halve Tile VRAM"
description: "Normalised integers and packed formats cut a vertex from 32 bytes to 12 with no visible loss, because the source data never carried the precision f32 was storing."
slug: compressing-vertex-attributes-to-halve-tile-vram
type: article
breadcrumb: "Compressing Vertex Attributes"
datePublished: 2026-08-11
dateModified: 2026-08-11
---

# Compressing Vertex Attributes to Halve Tile VRAM

A vertex stored as three `f32` positions, two `f32` texture coordinates and four `f32` colour channels is 36 bytes, and almost none of that precision survives contact with the data. Vector tile coordinates are already quantised to a grid; texture coordinates live in a unit square; colour is eight bits per channel by the time it reaches a screen. Storing all of it as single-precision float is a habit rather than a requirement, and replacing it with normalised integers cuts the same vertex to 12 bytes with no visible difference — which is the difference between three zoom levels resident and one. This page is the format choices, the shader-side decode, and the one case where the compression genuinely costs something. It is one stage of [VRAM budget management across tile zoom levels](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/vram-budget-management-across-tile-zoom-levels/).

<figure>
<svg viewBox="0 0 825 278" role="img" aria-labelledby="cv-layout-t cv-layout-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="cv-layout-t">The same vertex, stored two ways</title>
  <desc id="cv-layout-d">Two byte strips over a 36-byte ruler. The uncompressed vertex stores three f32 position components, two f32 texture coordinates and four f32 colour channels, totalling 36 bytes. The compressed vertex stores position as two 16-bit normalised values, elevation and one attribute as two more, and colour as four 8-bit normalised channels, totalling 12 bytes. The decode is done by fixed-function hardware, so the shader still sees floats.</desc>
  <defs>
    <marker id="cv-layout-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="825" height="278" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">BYTE OFFSET</text>
  <text x="112" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">0</text>
  <text x="188" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">4</text>
  <text x="264" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">8</text>
  <text x="340" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">12</text>
  <text x="416" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">16</text>
  <text x="492" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">20</text>
  <text x="568" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">24</text>
  <text x="644" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">28</text>
  <text x="720" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">32</text>
  <text x="796" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">36</text>
  <rect x="112" y="62" width="228" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="226" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">position 3 × f32</text>
  <rect x="340" y="62" width="152" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="416" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">uv 2 × f32</text>
  <rect x="492" y="62" width="304" height="52" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="644" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">colour 4 × f32</text>
  <text x="24" y="80" font-size="12" font-weight="700" fill="currentColor">Float32</text>
  <text x="24" y="97" font-size="10.5" fill="currentColor" opacity="0.8">36 B</text>
  <text x="112" y="138" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">stores 24 bits of mantissa for data that carries 12</text>
  <rect x="112" y="172" width="76" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="150" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">pos u16×2</text>
  <rect x="188" y="172" width="76" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="226" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">elev+attr</text>
  <rect x="264" y="172" width="76" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="302" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">colour u8×4</text>
  <text x="24" y="190" font-size="12" font-weight="700" fill="currentColor">Normalised</text>
  <text x="24" y="207" font-size="10.5" fill="currentColor" opacity="0.8">12 B</text>
  <text x="112" y="248" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">still finer than the source — and a third of the memory</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.75">The hardware decodes normalised integers for free — the shader sees floats either way.</text>
</svg>
<figcaption>The compressed row carries more precision than the vector tile source it came from. That is the whole argument: the float layout was storing zeros.</figcaption>
</figure>

## Runnable reference implementation

The vertex buffer layout declares the formats and WebGPU does the decode in fixed-function hardware, which means the shader sees floats and pays nothing.

```typescript
const compactLayout: GPUVertexBufferLayout = {
  arrayStride: 12,                       // down from 36
  attributes: [
    // Position: tile-local, quantised to 16 bits per axis over the tile extent.
    { shaderLocation: 0, offset: 0, format: "unorm16x2" },   // 4 bytes
    // Elevation + one packed attribute, also 16-bit normalised.
    { shaderLocation: 1, offset: 4, format: "unorm16x2" },   // 4 bytes
    // Colour: 8 bits per channel, decoded to 0..1 by the hardware.
    { shaderLocation: 2, offset: 8, format: "unorm8x4" },    // 4 bytes
  ],
};
```

```wgsl
struct VSIn {
  // The hardware has already decoded these to floats in 0..1.
  @location(0) pos_n   : vec2<f32>,
  @location(1) elev_n  : vec2<f32>,
  @location(2) colour  : vec4<f32>,
};

struct Tile {
  // Scale and offset that map the 0..1 range back to tile-local metres.
  pos_scale  : vec2<f32>,
  elev_range : vec2<f32>,
  local_to_clip : mat4x4<f32>,
};
@group(1) @binding(0) var<uniform> tile : Tile;

@vertex
fn vs(in : VSIn) -> @builtin(position) vec4<f32> {
  // One multiply-add per axis: the whole decode cost.
  let local = in.pos_n * tile.pos_scale;
  let z     = mix(tile.elev_range.x, tile.elev_range.y, in.elev_n.x);
  return tile.local_to_clip * vec4<f32>(local, z, 1.0);
}
```

The decode is a multiply-add, which is free on any GPU built in the last decade, and it composes naturally with the origin subtraction from [relative-to-eye encoding](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/coordinate-precision-and-projection-on-the-gpu/relative-to-eye-encoding-for-f32-coordinate-precision/): both are just scale and offset applied on the way in.

## Parameter reference

| Value | Setting here | Guidance |
| --- | --- | --- |
| Position format | `unorm16x2` | 65 536 steps across a tile: 8 mm at a 512 m tile, finer than any vector tile source carries. |
| Elevation format | `unorm16` | 65 536 steps across the tile's own elevation range, not the world's — usually centimetres. |
| Colour format | `unorm8x4` | Eight bits per channel is what a display shows; more is storage for nothing. |
| Normals, if present | `snorm8x4` | Octahedral encoding in two `snorm8` channels is finer still, at the cost of a decode. |
| Stride | multiple of 4 | Vertex attribute offsets must be 4-byte aligned; pad rather than pack tighter. |

<figure>
<svg viewBox="0 0 851 404" role="img" aria-labelledby="cv-vram-t cv-vram-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="cv-vram-t">What the saving buys in resident zoom levels</title>
  <desc id="cv-vram-d">A bar chart in mebibytes of resident video memory for a viewport of vector tiles under two vertex formats, at three retained zoom depths. With float vertices, three levels cost about 291 mebibytes, four cost about 562 and five cost about 1104. With normalised integer vertices the same three levels cost about 97, four cost about 187 and five cost about 368. A dashed marker at 512 mebibytes shows a common budget: floats fit three levels, compressed vertices fit five.</desc>
  <defs>
    <marker id="cv-vram-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="851" height="404" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">RESIDENT MiB BY RETAINED LEVELS</text>
  <line x1="406" y1="40" x2="406" y2="316" stroke="var(--coral)" stroke-width="1.8" stroke-dasharray="5 4"/>
  <text x="406" y="32" text-anchor="middle" font-size="10.5" fill="currentColor" opacity="0.85">VRAM budget</text>
  <rect x="121.0" y="58" width="161.9" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="24" y="76" font-size="11.5" font-weight="700" fill="currentColor">3 levels</text>
  <text x="24" y="92" font-size="11.5" font-weight="700" fill="currentColor">float32</text>
  <text x="293" y="83" font-size="11" fill="currentColor" opacity="0.9">291 MiB</text>
  <rect x="121.0" y="126" width="312.8" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="24" y="144" font-size="11.5" font-weight="700" fill="currentColor">4 levels</text>
  <text x="24" y="160" font-size="11.5" font-weight="700" fill="currentColor">float32</text>
  <text x="444" y="151" font-size="11" fill="currentColor" opacity="0.9">562 MiB</text>
  <rect x="121.0" y="194" width="104.1" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="212" font-size="11.5" font-weight="700" fill="currentColor">4 levels</text>
  <text x="24" y="228" font-size="11.5" font-weight="700" fill="currentColor">normalised</text>
  <text x="235" y="219" font-size="11" fill="currentColor" opacity="0.9">187 MiB</text>
  <rect x="121.0" y="262" width="204.8" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="280" font-size="11.5" font-weight="700" fill="currentColor">5 levels</text>
  <text x="24" y="296" font-size="11.5" font-weight="700" fill="currentColor">normalised</text>
  <text x="336" y="287" font-size="11" fill="currentColor" opacity="0.9">368 MiB</text>
  <line x1="121" y1="324" x2="761" y2="324" stroke="currentColor" stroke-width="1.2" opacity="0.5"/>
  <text x="121" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">0</text>
  <text x="249" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">230</text>
  <text x="377" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">460</text>
  <text x="505" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">690</text>
  <text x="633" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">920</text>
  <text x="761" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">1150 MiB</text>
  <rect x="121" y="363" width="11" height="11" rx="2" fill="var(--coral-soft)" stroke="var(--coral)"/>
  <text x="138" y="372" font-size="10" fill="currentColor" opacity="0.85">float32 vertices</text>
  <rect x="243" y="363" width="11" height="11" rx="2" fill="var(--moss-soft)" stroke="var(--moss)"/>
  <text x="260" y="372" font-size="10" fill="currentColor" opacity="0.85">normalised vertices</text>
  <text x="24" y="398" font-size="10.5" fill="currentColor" opacity="0.78">Modelled from a 12-byte against 36-byte vertex at typical vector tile densities.</text>
</svg>
<figcaption>Two extra zoom levels resident is what the compression actually buys, and that is a change the user feels directly: a zoom-out that shows detail immediately instead of a coarse placeholder.</figcaption>
</figure>

## Where the precision actually goes

The argument for compression is not that precision does not matter — it is that the precision being stored was never in the data.

A Mapbox Vector Tile quantises coordinates to a 4096-unit grid by convention, which is 12 bits per axis. Storing those in `f32` uses 24 bits of mantissa to represent 12 bits of information, so half of every coordinate byte is provably zero. `unorm16` stores 16 bits, which is four bits *more* than the source carries, and costs half the space.

Elevation is similar. A terrain source quantised to decimetres over a tile spanning 300 metres of relief carries about 12 bits of real information; 16 bits of normalised range over the tile's own minimum and maximum is again more than enough. The subtlety is that the range must be per tile — normalising against the world's elevation range would waste most of the codes on values the tile does not contain.

Colour is the clearest case of all: a display shows 8 bits per channel, so anything stored beyond that is discarded at the last step regardless.

The case where compression genuinely costs something is a continuous surface with subtle shading, where 16-bit elevation quantisation can produce visible terracing on a smooth slope under raking light. The fix there is not more bits but a smaller range: per-tile normalisation already helps, and per-tile-per-region helps further.

## Compressing indices as well

The vertex buffer is the obvious target and the index buffer is frequently larger, which makes it the second thing to compress and the one most often forgotten.

A triangulated polygon has roughly three indices per triangle and about twice as many triangles as vertices, so a mesh with 10 000 vertices carries around 60 000 indices. At four bytes each that is 240 kilobytes against 120 kilobytes of compressed vertices — the indices are now the larger half.

`uint16` indices halve it, at the cost of a 65 535-vertex ceiling per draw. For tiled data that ceiling is rarely a constraint, because a tile with more than 65 535 vertices is already too dense to draw efficiently and wants splitting for other reasons. The practical approach is to use `uint16` where the vertex count allows and fall back to `uint32` per mesh, recording which in the tile metadata.

There is a further step for meshes that will be resident a long time: index reordering for vertex-cache locality. Reordering triangles so that consecutive ones share vertices raises the post-transform cache hit rate, which reduces vertex shader invocations rather than memory. It is a build-time operation, it does not change the byte count, and on dense terrain meshes it is worth a measurable fraction of the vertex stage.

## Failure modes

- **Geometry is subtly offset within a tile.** The scale and offset uniform does not match the range the encoder used. They have to travel together with the tile.
- **Terracing on smooth terrain.** Elevation quantised against too wide a range. Normalise per tile, not globally.
- **Colours look slightly wrong.** `unorm8x4` decodes to 0–1 linearly; a source in sRGB needs either an sRGB format or a decode in the shader.
- **A validation error about vertex attribute offsets.** Offsets must be 4-byte aligned. Pad the layout rather than packing to 3-byte boundaries.
- **The saving is smaller than expected.** The index buffer was not compressed. At three indices per triangle it is often larger than the vertex buffer; `uint16` indices halve it where the vertex count allows.

<figure>
<svg viewBox="0 0 528 318" role="img" aria-labelledby="cv-formats-t cv-formats-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="cv-formats-t">Which format each attribute wants</title>
  <desc id="cv-formats-d">A table of five vertex attributes with the format to use and the precision it delivers. Tile-local position wants unorm16x2, which resolves about 8 millimetres over a 512-metre tile. Elevation wants unorm16 normalised against the tile own range, usually centimetres. Texture coordinates want unorm16x2, far finer than a texel. Colour wants unorm8x4, which is exactly what a display shows. Normals want snorm8x4 with octahedral encoding, which is about a degree of angular error.</desc>
  <defs>
    <marker id="cv-formats-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="528" height="318" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">ATTRIBUTE · FORMAT · PRECISION</text>
  <text x="243" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Format</text>
  <text x="417" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Delivers</text>
  <line x1="24" y1="70" x2="504" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">Tile-local position</text>
  <rect x="162" y="81" width="162" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="243" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">unorm16x2</text>
  <rect x="336" y="81" width="162" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="417" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">~8 mm at 512 m</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">Elevation</text>
  <rect x="162" y="123" width="162" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="243" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">unorm16</text>
  <rect x="336" y="123" width="162" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="417" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">centimetres per tile</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">Texture coords</text>
  <rect x="162" y="165" width="162" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="243" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">unorm16x2</text>
  <rect x="336" y="165" width="162" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="417" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">finer than a texel</text>
  <text x="24" y="227" font-size="11.5" font-weight="700" fill="currentColor">Colour</text>
  <rect x="162" y="207" width="162" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="243" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">unorm8x4</text>
  <rect x="336" y="207" width="162" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="417" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">exactly what a display shows</text>
  <text x="24" y="269" font-size="11.5" font-weight="700" fill="currentColor">Normals</text>
  <rect x="162" y="249" width="162" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="243" y="269" text-anchor="middle" font-size="10.5" fill="var(--ink)">snorm8x4 octahedral</text>
  <rect x="336" y="249" width="162" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="417" y="269" text-anchor="middle" font-size="10.5" fill="var(--ink)">about one degree</text>
  <text x="24" y="308" font-size="10.5" fill="currentColor" opacity="0.78">Keep the stride a multiple of four — attribute offsets have to be 4-byte aligned.</text>
</svg>
<figcaption>Every row delivers more precision than the source data carries, which is why the compression is invisible. The only row with a real trade is the last, and one degree of normal error is below the threshold for diffuse shading.</figcaption>
</figure>

## Deciding whether the compression is worth it

Compression is not free of consequences, and three questions settle whether a given pipeline should adopt it.

Does the data justify the precision being stored? For vector tiles and terrain the answer is almost always no — the source is already quantised — and the compression is pure gain. For survey-grade or scientific data the answer may be yes, and the honest response is to compress the attributes that do not carry precision (colour, texture coordinates, normals) and leave the positions alone.

Is VRAM the constraint? If the map comfortably holds every level it wants, halving vertex size buys nothing a user will notice, and the complexity of carrying scale-and-offset metadata with every tile is a cost without a benefit. Compression earns its place when the budget is the thing limiting how much of the map is resident.

Can the metadata travel reliably? The scale and offset have to arrive with the tile and be used exactly. A pipeline where geometry and metadata take different paths — a tile from one endpoint and a style from another — has a real risk of them getting out of step, and a mismatched scale is a subtle, hard-to-attribute offset rather than an obvious failure.

Where all three answers are favourable, which for a tiled basemap they usually are, the compression is one of the highest-return changes available: it costs a multiply-add per vertex and doubles what fits in memory.

## Backend / Python interop note

The quantisation belongs on the server, because it is a vectorised column operation there and a per-vertex loop in the browser — and because the scale and offset it produces have to travel with the tile anyway.

```python
import numpy as np

def quantise_unorm16(values: np.ndarray) -> tuple[np.ndarray, float, float]:
    """Return u16 codes plus the offset and scale needed to decode them."""
    lo = float(values.min())
    hi = float(values.max())
    span = max(hi - lo, 1e-9)
    codes = np.clip((values - lo) / span, 0.0, 1.0) * 65535.0
    return codes.astype(np.uint16), lo, span
```

The offset and span go in the tile's metadata, one pair per quantised attribute, and the client feeds them straight into the uniform the shader reads. Deriving them client-side from the received data is the mistake to avoid: a tile whose codes happen not to reach 0 or 65535 would decode against a narrower range than it was encoded with, which shifts every vertex slightly and produces seams between neighbouring tiles.

The other server-side benefit is on the wire. Quantised attributes compress far better than floats, because neighbouring vertices in a spatially sorted tile share high bytes — so the same change that halves VRAM also shrinks the payload, often by more.

## Related

- [VRAM budget management across tile zoom levels](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/vram-budget-management-across-tile-zoom-levels/) — the topic this page belongs to.
- [Estimating VRAM footprint per zoom level](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/vram-budget-management-across-tile-zoom-levels/estimating-vram-footprint-per-zoom-level/) — what the saving buys in resident levels.
- [Packing vec3 attributes without wasted padding](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/packing-vec3-attributes-without-wasted-padding/) — the alignment half of the same problem.
- [Relative-to-eye encoding for f32 coordinate precision](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/coordinate-precision-and-projection-on-the-gpu/relative-to-eye-encoding-for-f32-coordinate-precision/) — the scale-and-offset this composes with.
- [Building an LRU VRAM cache for tile buffers](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/vram-budget-management-across-tile-zoom-levels/building-an-lru-vram-cache-for-tile-buffers/) — where the halved tiles are counted.
