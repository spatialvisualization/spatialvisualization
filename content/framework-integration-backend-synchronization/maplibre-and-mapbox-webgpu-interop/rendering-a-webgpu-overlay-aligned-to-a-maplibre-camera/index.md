---
title: "Rendering a WebGPU Overlay Aligned to a MapLibre Camera"
description: "The transform chain from tile-local metres to the matrix MapLibre hands your custom layer, including the y flip that mirrors an otherwise perfect overlay."
slug: rendering-a-webgpu-overlay-aligned-to-a-maplibre-camera
type: article
breadcrumb: "Aligning to a MapLibre Camera"
datePublished: 2026-08-11
dateModified: 2026-08-11
---

# Rendering a WebGPU Overlay Aligned to a MapLibre Camera

The overlay is in roughly the right place, and it drifts as the user zooms. That single symptom accounts for most of the time spent on this integration, and it has one cause: the transform between the application's coordinates and the matrix MapLibre passes to `render` was reconstructed rather than composed. This page is the exact chain — tile-local metres to world metres to normalised Mercator to clip space — the double-precision half that belongs on the host, the `y` flip that mirrors an otherwise perfect overlay, and the graticule fixture that catches all three failure shapes in one screenshot. It is one stage of [MapLibre and Mapbox WebGPU interop](https://www.spatialvisualization.org/framework-integration-backend-synchronization/maplibre-and-mapbox-webgpu-interop/).

<figure>
<svg viewBox="0 0 816 164" role="img" aria-labelledby="al-chain-t al-chain-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="al-chain-t">The four spaces a vertex passes through</title>
  <desc id="al-chain-d">Four stages left to right. A vertex begins as metres from its tile origin, a few hundred at most. Adding the tile origin gives world Mercator metres, up to twenty million. Dividing by the world extent and flipping the y axis gives normalised Mercator, the unit square the host works in. The host matrix then maps that into clip space. Every step except the last is composed into one matrix on the host in double precision, so the shader only ever multiplies a small residual.</desc>
  <defs>
    <marker id="al-chain-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="816" height="164" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">TILE-LOCAL → CLIP SPACE</text>
  <rect x="24" y="44" width="159" height="86" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="104" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">Tile-local m</text>
  <text x="104" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">a few hundred</text>
  <text x="104" y="109" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">what the buffer holds</text>
  <rect x="227" y="44" width="159" height="86" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="306" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">World Mercator m</text>
  <text x="306" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">up to 20 037 508</text>
  <text x="306" y="109" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">never reaches the shader</text>
  <line x1="187" y1="87" x2="221" y2="87" stroke="currentColor" stroke-width="2" marker-end="url(#al-chain-a)"/>
  <rect x="430" y="44" width="159" height="86" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="510" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">Normalised</text>
  <text x="510" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">unit square, y southwards</text>
  <text x="510" y="109" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">the host convention</text>
  <line x1="390" y1="87" x2="424" y2="87" stroke="currentColor" stroke-width="2" marker-end="url(#al-chain-a)"/>
  <rect x="633" y="44" width="159" height="86" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="712" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">Clip space</text>
  <text x="712" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">the host matrix</text>
  <text x="712" y="109" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">passed to render()</text>
  <line x1="593" y1="87" x2="627" y2="87" stroke="currentColor" stroke-width="2" marker-end="url(#al-chain-a)"/>
  <text x="24" y="156" font-size="10.5" fill="currentColor" opacity="0.8">The flip between the second and third boxes is the single most-missed step.</text>
</svg>
<figcaption>The second box is the one that must never exist as a value in a shader. Composing the whole chain into one matrix on the host is what keeps it a coefficient rather than a coordinate.</figcaption>
</figure>

## Runnable reference implementation

The host matrix maps *normalised* Mercator — the world as a unit square, origin north-west, `y` increasing southwards — into clip space. Everything before that is the application's responsibility and all of it happens in double precision.

```typescript
const WORLD_METRES = 20037508.342789244 * 2;   // full Mercator extent

/**
 * Compose tile-local residual metres -> the host's clip space.
 * Every multiply here is f64; only the finished matrix is narrowed.
 */
function localToClip(hostMatrix: number[], originX: number, originY: number): Float32Array {
  const s = 1 / WORLD_METRES;                 // metres -> normalised units
  // Normalised x = (worldX + halfWorld) / worldExtent
  // Normalised y = (halfWorld - worldY) / worldExtent   <- the flip
  const tx = (originX + WORLD_METRES / 2) * s;
  const ty = (WORLD_METRES / 2 - originY) * s;

  // Column-major, as WebGPU and MapLibre both expect.
  const localToWorld = new Float64Array([
    s,  0,  0, 0,
    0, -s,  0, 0,          // negative: y increases southwards downstream
    0,  0,  1, 0,
    tx, ty, 0, 1,
  ]);

  return new Float32Array(multiply4x4(hostMatrix, localToWorld));
}
```

The shader then does nothing clever, which is the point: the residual is small, the matrix carries the magnitude, and no two large numbers are ever added.

```wgsl
struct Frame { local_to_clip : mat4x4<f32> };
@group(0) @binding(0) var<uniform> frame : Frame;

@vertex
fn vs(@location(0) local_xy : vec2<f32>) -> @builtin(position) vec4<f32> {
  // local_xy is metres from this tile's origin — a few hundred at most.
  return frame.local_to_clip * vec4<f32>(local_xy, 0.0, 1.0);
}
```

One matrix is composed per tile per frame. Sixty-four bytes multiplied by the tiles on screen is a few kilobytes, which is nothing, and building it per draw call rather than per tile is the mistake that makes it look expensive.

## Parameter reference

| Value | Setting here | Guidance |
| --- | --- | --- |
| `WORLD_METRES` | 40 075 016.6856 | `2 × R × π` with `R = 6378137`. Using a rounded value produces a scale error that grows towards the map edges. |
| Matrix source | the `render` argument | Never `map.getZoom()` and friends — the host's matrix includes adjustments its public API does not expose. |
| Precision of the compose | `f64` | JavaScript numbers already are; the narrowing happens once, on the finished matrix. |
| `y` sign | negative | Mercator `y` grows north, the normalised scheme grows south. |
| Matrix order | column-major | Both MapLibre and WebGPU expect it; a row-major upload transposes the transform. |

<figure>
<svg viewBox="0 0 490 234" role="img" aria-labelledby="al-signature-t al-signature-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="al-signature-t">Telling three alignment failures apart</title>
  <desc id="al-signature-d">A table of three alignment failures with their visual signature, how the error behaves across zoom levels, and the usual cause. A scale error agrees at the view centre and diverges towards the edges, gets proportionally worse with distance from centre, and comes from a wrong world extent or a transposed compose. An offset error displaces everything uniformly, stays constant across zoom, and comes from a tile origin that does not match the geometry. A flip mirrors the overlay about the equator, is symmetric about it, and comes from a missing negative on the y scale.</desc>
  <defs>
    <marker id="al-signature-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="490" height="234" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">ALIGNMENT FAILURE · SIGNATURE</text>
  <text x="147" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Looks like</text>
  <text x="263" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Across zoom</text>
  <text x="379" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Cause</text>
  <line x1="24" y1="70" x2="437" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">Scale</text>
  <rect x="95" y="81" width="104" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="147" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">diverges at edges</text>
  <rect x="211" y="81" width="104" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="263" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">worse further out</text>
  <rect x="327" y="81" width="104" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="379" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">wrong extent</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">Offset</text>
  <rect x="95" y="123" width="104" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="147" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">uniform shift</text>
  <rect x="211" y="123" width="104" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="263" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">constant</text>
  <rect x="327" y="123" width="104" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="379" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">origin mismatch</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">Flip</text>
  <rect x="95" y="165" width="104" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="147" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">mirrored N–S</text>
  <rect x="211" y="165" width="104" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="263" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">symmetric</text>
  <rect x="327" y="165" width="104" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="379" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">y sign</text>
  <text x="24" y="224" font-size="10.5" fill="currentColor" opacity="0.78">Draw whole-degree lines over the basemap graticule and the diagnosis takes one glance.</text>
</svg>
<figcaption>In real data all three look like "the overlay is a bit off". In a graticule fixture they look completely different, which is the entire argument for having one.</figcaption>
</figure>

## The three failure shapes, and telling them apart

An overlay that is not aligned fails in one of three ways, and each has a distinct signature once you know to look for it.

**A scale error** shows as agreement at the centre of the screen and divergence towards the edges, growing with distance from the view centre. It comes from a wrong world extent, a wrong Earth radius, or a matrix multiplied in the wrong order so the scale and translate are composed backwards.

**An offset error** shows as uniform displacement — every feature wrong by the same screen distance, in the same direction, at every zoom. It comes from a tile origin that does not match the one the geometry was encoded against, which usually means the origin travelled separately from the vertices and the two got out of step.

**A flip** shows as the overlay mirrored about the equator, which on a regional map reads as a large offset rather than as an obvious mirror. It comes from the missing negative in the `y` scale.

The reason it is worth naming them is that they look similar in real data and completely different in a graticule. Drawing the overlay as a grid of lines at whole degrees, over a basemap with its own graticule, separates the three in one glance: divergent lines are a scale error, parallel displacement is an offset, and an upside-down pattern is a flip.

## Pitch, bearing and the third dimension

Everything above assumes a flat overlay, and a pitched map complicates it in one specific way worth stating.

The host matrix already contains the pitch and bearing, so an overlay drawn with it is correctly perspective-projected without the application knowing either value. That is the good news, and it means a 2D overlay needs no changes at all to work on a tilted map.

What does need attention is the `z` component. The chain above sets `z` to zero, which puts the overlay on the ground plane. For geometry with real elevation the `z` has to be scaled into the same normalised units as `x` and `y` — the host treats one normalised unit as the full world extent in all three axes — so a height in metres becomes `height / WORLD_METRES` before the matrix is applied. Forgetting the division produces an overlay that shoots off the top of the screen at the first non-zero elevation, which is at least unambiguous.

There is also a `renderingMode` interaction. In `"2d"` mode the host may not supply a depth buffer at all, so an overlay with elevation will draw over terrain it should be behind. That is the case the mode exists to distinguish, and the fix is to declare `"3d"` rather than to compensate in the shader.

## Failure modes

- **The overlay drifts as the user zooms.** The matrix was recomputed rather than taken from the `render` argument.
- **The overlay is mirrored north-south.** The `y` scale is positive; it must be negative.
- **The overlay is correct at zoom 4 and visibly wrong at zoom 18.** A precision problem rather than a transform one — the residual encoding is missing and full-magnitude coordinates are reaching the shader.
- **Everything is rotated ninety degrees.** The matrix was uploaded row-major.
- **The overlay shoots off screen the moment elevation is non-zero.** The `z` component was left in metres instead of being divided by the world extent like `x` and `y`.
- **The overlay renders once and then freezes.** The map is idle and nothing called `triggerRepaint`; the host only redraws when it believes something changed.

<figure>
<svg viewBox="0 0 481 335" role="img" aria-labelledby="al-test-t al-test-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="al-test-t">A zoom sweep that separates precision from transform</title>
  <desc id="al-test-d">Three checks in order. Capture the graticule fixture at a low zoom, around level four, where a transform error is obvious and a precision error is invisible. Capture it again at a middle zoom around eleven, where a scale error has grown and precision still has headroom. Capture it at a high zoom around eighteen, where any remaining error is precision rather than transform, because at that scale the residual encoding is the only thing still carrying detail.</desc>
  <defs>
    <marker id="al-test-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="481" height="335" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">ZOOM SWEEP · THREE CAPTURES</text>
  <circle cx="36" cy="78" r="12" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.6"/>
  <text x="36" y="82" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">1</text>
  <rect x="58" y="44" width="154" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="135" y="70" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Zoom 4</text>
  <text x="135" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">transform errors visible</text>
  <text x="238" y="82" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">precision is irrelevant here</text>
  <circle cx="36" cy="174" r="12" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.6"/>
  <text x="36" y="178" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">2</text>
  <rect x="58" y="139" width="154" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="135" y="165" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Zoom 11</text>
  <text x="135" y="187" text-anchor="middle" font-size="10.5" fill="var(--ink)">scale errors have grown</text>
  <text x="238" y="178" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">both causes still possible</text>
  <line x1="135" y1="115" x2="135" y2="133" stroke="currentColor" stroke-width="2" marker-end="url(#al-test-a)"/>
  <circle cx="36" cy="268" r="12" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.6"/>
  <text x="36" y="272" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">3</text>
  <rect x="58" y="234" width="154" height="69" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="135" y="260" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Zoom 18</text>
  <text x="135" y="282" text-anchor="middle" font-size="10.5" fill="var(--ink)">only precision remains</text>
  <text x="238" y="272" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">a transform error would already have shown</text>
  <line x1="135" y1="210" x2="135" y2="228" stroke="currentColor" stroke-width="2" marker-end="url(#al-test-a)"/>
  <text x="24" y="323" font-size="10.5" fill="currentColor" opacity="0.78">Store the three as references and re-run them on every host library upgrade.</text>
</svg>
<figcaption>A single screenshot cannot distinguish a transform bug from a precision bug. Three, at spread zooms, can — and the sweep is a few seconds in a headless browser.</figcaption>
</figure>

## Backend / Python interop note

The tile origin has to reach the client, and putting it in the tile's own metadata rather than deriving it client-side removes an entire class of offset bug.

A tile's origin is a function of its `(z, x, y)` key and nothing else, so both ends can compute it — which is exactly why they should not. Two implementations of the same formula drift; one value transported once does not. Emitting the origin as two doubles in the record batch metadata, alongside the geometry, means the client uses the same number the geometry was encoded against by construction.

```python
WORLD = 20037508.342789244

def tile_origin(z: int, x: int, y: int) -> tuple[float, float]:
    """North-west corner of a tile in Web Mercator metres."""
    span = (WORLD * 2) / (2 ** z)
    return (-WORLD + x * span, WORLD - y * span)
```

It is worth noting what the origin is *not*. It is not the tile's centre, and it is not the bounding box of the features the tile happens to contain. Both are tempting because they make the residuals slightly smaller, and both break the moment two tiles are drawn together: a residual is only meaningful relative to a stated origin, and an origin derived from content changes whenever the content does. The tile key is the only source that is stable, shared and derivable by both ends.

The other server-side note is about consistency across sources. A map showing an overlay derived from one service over a basemap from another only aligns if both use the same Mercator constants — and while EPSG:3857 fixes them, a service that quietly uses a different Earth radius produces an overlay that is a few hundred metres out at high latitudes. Checking a known landmark at 60° north is a faster diagnosis than reading either service's source.

## Related

- [MapLibre and Mapbox WebGPU interop](https://www.spatialvisualization.org/framework-integration-backend-synchronization/maplibre-and-mapbox-webgpu-interop/) — the topic this page belongs to.
- [Synchronizing MapLibre tile events with GPU buffer uploads](https://www.spatialvisualization.org/framework-integration-backend-synchronization/maplibre-and-mapbox-webgpu-interop/synchronizing-maplibre-tile-events-with-gpu-buffer-uploads/) — keeping the data in step once the geometry is aligned.
- [Relative-to-eye encoding for f32 coordinate precision](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/coordinate-precision-and-projection-on-the-gpu/relative-to-eye-encoding-for-f32-coordinate-precision/) — why the residual reaches the shader rather than the coordinate.
- [Web Mercator projection in a WGSL vertex shader](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/coordinate-precision-and-projection-on-the-gpu/web-mercator-projection-in-a-wgsl-vertex-shader/) — the constants this chain depends on.
- [deck.gl layer integration with WebGPU](https://www.spatialvisualization.org/framework-integration-backend-synchronization/deckgl-layer-integration-with-webgpu/) — the same alignment problem with a different host.
