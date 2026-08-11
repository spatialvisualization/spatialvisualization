---
title: "Coordinate Precision and Projection on the GPU"
description: "Why f32 is not enough for projected metres, how relative-to-eye encoding fixes it, and where Web Mercator, ECEF and ENU conversions belong in a WebGPU spatial pipeline."
slug: coordinate-precision-and-projection-on-the-gpu
type: guide
breadcrumb: "Coordinate Precision & Projection"
datePublished: 2026-08-11
dateModified: 2026-08-11
---

# Coordinate Precision and Projection on the GPU

WGSL has no double-precision float. Every coordinate a shader sees is an `f32`, which carries about seven significant decimal digits, and a Web Mercator metre coordinate near the edge of the world needs eight or nine before it is unambiguous. The result is not a rounding error in the abstract sense — it is buildings that shear, road centrelines that stair-step, and vertices that visibly snap to a grid whose spacing grows with distance from the projection origin. This page covers where the precision actually goes, the relative-to-eye encoding that recovers it, how Web Mercator is applied in a vertex shader once coordinates are small, and when a pipeline needs geocentric or local-tangent frames instead. It sits alongside the layout rules in [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/), and it decides where the tiles from [texture and tile atlas management](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/texture-and-tile-atlas-management-in-webgpu/) actually land.

## Prerequisites

1. **A device and a working render path.** Nothing here needs an optional feature; every technique is arithmetic inside shaders that a baseline [WebGPU device](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/) already supports.
2. **Source coordinates in a known CRS.** The techniques assume you know whether the incoming numbers are degrees, Web Mercator metres, or geocentric metres — mixing them is the most common cause of what looks like a precision bug.
3. **A tile or chunk structure.** Relative-to-eye encoding needs an origin to be relative *to*, and a tile is the natural unit.
4. **Double precision available on the host.** JavaScript numbers are `f64`, so every subtraction described here happens correctly before upload — which is exactly why the technique works.

## Where the precision goes

An IEEE 754 single-precision float has 24 bits of mantissa, so it represents about 7.2 decimal digits regardless of magnitude. The absolute spacing between representable values therefore grows with the value itself, and that is the whole problem.

| Coordinate value | Representable spacing in `f32` | What that means on the ground |
| --- | --- | --- |
| 1 | 1.2 × 10⁻⁷ | irrelevant |
| 1 000 | 6.1 × 10⁻⁵ | irrelevant |
| 100 000 | 7.8 × 10⁻³ | sub-centimetre, fine |
| 1 000 000 | 6.3 × 10⁻² | 6 cm — visible on a building footprint |
| 10 000 000 | 1.0 | one metre — roads visibly stair-step |
| 20 037 508 | 2.0 | two metres — the Web Mercator world edge |

The last row is the one that matters, because 20 037 508 is exactly the extent of Web Mercator in metres. A city at longitude 150° sits near that value, so its vertices snap to a two-metre grid — while the identical data at longitude 0° snaps to a centimetre grid and looks perfect. That asymmetry is why the bug is so often reported as "the map is broken in Australia".

<figure>
<svg viewBox="0 0 869 472" role="img" aria-labelledby="pr-spacing-t pr-spacing-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="pr-spacing-t">How far apart two representable f32 values are</title>
  <desc id="pr-spacing-d">A bar chart of the spacing between adjacent representable single-precision values, in metres, at six coordinate magnitudes. At a value of one thousand the spacing is 0.00006 metres. At one hundred thousand it is 0.0078. At one million it is 0.063 metres, six centimetres. At ten million it is 1.0 metre. At the Web Mercator world edge of 20 037 508 metres it is 2.0 metres. The spacing grows in proportion to the value because the mantissa is a fixed 24 bits.</desc>
  <defs>
    <marker id="pr-spacing-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="869" height="472" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">f32 SPACING AT COORDINATE MAGNITUDE · METRES</text>
  <rect x="139.0" y="58" width="0.0" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="76" font-size="11.5" font-weight="700" fill="currentColor">1 000 m</text>
  <text x="149" y="83" font-size="11" fill="currentColor" opacity="0.9">0.06 mm</text>
  <rect x="139.0" y="126" width="2.3" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="144" font-size="11.5" font-weight="700" fill="currentColor">100 000 m</text>
  <text x="151" y="151" font-size="11" fill="currentColor" opacity="0.9">7.8 mm</text>
  <rect x="139.0" y="194" width="18.3" height="42" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="24" y="212" font-size="11.5" font-weight="700" fill="currentColor">1 000 000 m</text>
  <text x="167" y="219" font-size="11" fill="currentColor" opacity="0.9">6.3 cm</text>
  <rect x="139.0" y="262" width="290.9" height="42" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="24" y="280" font-size="11.5" font-weight="700" fill="currentColor">10 000 000 m</text>
  <text x="440" y="287" font-size="11" fill="currentColor" opacity="0.9">1.0 m</text>
  <rect x="139.0" y="330" width="581.8" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="24" y="348" font-size="11.5" font-weight="700" fill="currentColor">20 037 508 m</text>
  <text x="731" y="355" font-size="11" fill="currentColor" opacity="0.9">2.0 m — world edge</text>
  <line x1="139" y1="392" x2="779" y2="392" stroke="currentColor" stroke-width="1.2" opacity="0.5"/>
  <text x="139" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">0</text>
  <text x="299" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">0.55</text>
  <text x="459" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">1.1</text>
  <text x="619" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">1.65</text>
  <text x="779" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">2.2 m</text>
  <rect x="139" y="431" width="11" height="11" rx="2" fill="var(--moss-soft)" stroke="var(--moss)"/>
  <text x="156" y="440" font-size="10" fill="currentColor" opacity="0.85">imperceptible</text>
  <rect x="250" y="431" width="11" height="11" rx="2" fill="var(--teal-soft)" stroke="var(--teal)"/>
  <text x="267" y="440" font-size="10" fill="currentColor" opacity="0.85">visible on a footprint</text>
  <rect x="394" y="431" width="11" height="11" rx="2" fill="var(--gold-soft)" stroke="var(--gold)"/>
  <text x="411" y="440" font-size="10" fill="currentColor" opacity="0.85">roads stair-step</text>
  <rect x="517" y="431" width="11" height="11" rx="2" fill="var(--coral-soft)" stroke="var(--coral)"/>
  <text x="534" y="440" font-size="10" fill="currentColor" opacity="0.85">unusable</text>
  <text x="24" y="466" font-size="10.5" fill="currentColor" opacity="0.78">20 037 508 m is exactly the Web Mercator extent — the worst case is a real place, not a hypothetical.</text>
</svg>
<figcaption>The mantissa is a fixed 24 bits, so absolute precision degrades in proportion to the value. That is why the same dataset renders perfectly near the prime meridian and badly at the antimeridian.</figcaption>
</figure>

## Relative-to-eye encoding

The fix is not a wider type, because WGSL does not have one. It is to make the numbers small before they reach the shader, by subtracting a nearby origin on the CPU where `f64` is available.

Concretely: pick an origin — the tile's south-west corner, or the camera position — subtract it from every coordinate in double precision on the host, and upload the residual. A residual within a 512-metre tile never exceeds 512, where `f32` spacing is 3 × 10⁻⁵ metres, which is thirty micrometres. The projection matrix then carries the origin, so the shader reconstructs world position by adding it back at a point where the arithmetic is happening in clip space and the magnitudes no longer matter.

```typescript
// Host side: f64 arithmetic, then narrow. This subtraction is the whole trick.
function toTileLocal(
  coords: Float64Array,        // interleaved x, y in projected metres
  originX: number,
  originY: number,
): Float32Array {
  const local = new Float32Array(coords.length);
  for (let i = 0; i < coords.length; i += 2) {
    local[i]     = coords[i]     - originX;   // subtract in f64...
    local[i + 1] = coords[i + 1] - originY;   // ...then store as f32
  }
  return local;
}
```

```wgsl
struct Camera {
  // view_proj already has the tile origin folded in on the host, so the
  // shader never adds two large numbers together.
  view_proj  : mat4x4<f32>,
  // Residual of the tile origin relative to the camera, small by construction.
  origin_rel : vec2<f32>,
};
@group(0) @binding(0) var<uniform> camera : Camera;

@vertex
fn vs(@location(0) local_xy : vec2<f32>) -> @builtin(position) vec4<f32> {
  // Both terms are small; their sum is small; precision is preserved.
  let eye_space = local_xy + camera.origin_rel;
  return camera.view_proj * vec4<f32>(eye_space, 0.0, 1.0);
}
```

The rule that makes this work is simple to state: **never add two large numbers in a shader.** The origin is folded into the matrix on the host, the vertex is small, and the only addition in the shader is between two small quantities.

## Projecting in the vertex shader

Once coordinates are small, the projection itself is cheap and can move onto the GPU. Web Mercator from longitude and latitude in degrees is two lines, and doing it per vertex means the buffers can hold geographic coordinates rather than projected ones — which matters when the same data feeds several projections.

```wgsl
const PI : f32 = 3.14159265359;
const R  : f32 = 6378137.0;          // WGS 84 semi-major axis, metres

fn web_mercator(lon_deg : f32, lat_deg : f32) -> vec2<f32> {
  let lon = radians(lon_deg);
  let lat = clamp(radians(lat_deg), -1.4844222, 1.4844222);  // ±85.051129°
  return vec2<f32>(R * lon, R * log(tan(PI * 0.25 + lat * 0.5)));
}
```

The clamp is not optional. Web Mercator is undefined at the poles — the logarithm diverges — and a latitude of exactly ±90° produces an infinity that propagates through the matrix multiply and makes the entire draw call disappear. Clamping to ±85.051129° is the standard convention and is what makes the projected world square.

Projecting on the GPU has a precision consequence worth naming: the output is a full-magnitude Mercator metre value, which is exactly the large number the previous section worked to avoid. So the two techniques compose in one direction only — project on the GPU when the result is immediately transformed by a matrix that brings it back to clip space, and pre-project on the host when the result has to be stored, compared or binned.

<figure>
<svg viewBox="0 0 488 335" role="img" aria-labelledby="pr-rte-t pr-rte-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="pr-rte-t">Relative-to-eye encoding, end to end</title>
  <desc id="pr-rte-d">Three steps. On the host, in double precision, the tile origin is subtracted from every coordinate so the stored residual never exceeds the tile size. The projection matrix is built with that origin already folded in, so it maps residuals directly to clip space. In the shader the only addition is between two small values — the vertex residual and the small offset of the tile origin relative to the camera — so no large magnitudes ever meet.</desc>
  <defs>
    <marker id="pr-rte-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="488" height="335" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">RELATIVE-TO-EYE · THREE STEPS</text>
  <circle cx="36" cy="78" r="12" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.6"/>
  <text x="36" y="82" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">1</text>
  <rect x="58" y="44" width="218" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="167" y="70" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Subtract in f64 on the host</text>
  <text x="167" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">residual &lt; tile size</text>
  <text x="302" y="82" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">JavaScript numbers are f64</text>
  <circle cx="36" cy="174" r="12" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.6"/>
  <text x="36" y="178" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">2</text>
  <rect x="58" y="139" width="218" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="167" y="165" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Fold the origin into the matrix</text>
  <text x="167" y="187" text-anchor="middle" font-size="10.5" fill="var(--ink)">built per tile, on the host</text>
  <text x="302" y="178" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">the matrix carries the magnitude</text>
  <line x1="167" y1="115" x2="167" y2="133" stroke="currentColor" stroke-width="2" marker-end="url(#pr-rte-a)"/>
  <circle cx="36" cy="268" r="12" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.6"/>
  <text x="36" y="272" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">3</text>
  <rect x="58" y="234" width="218" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="167" y="260" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Add only small values</text>
  <text x="167" y="282" text-anchor="middle" font-size="10.5" fill="var(--ink)">local_xy + origin_rel</text>
  <text x="302" y="272" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">never two large numbers</text>
  <line x1="167" y1="210" x2="167" y2="228" stroke="currentColor" stroke-width="2" marker-end="url(#pr-rte-a)"/>
  <text x="24" y="323" font-size="10.5" fill="currentColor" opacity="0.78">A 512 m tile gives f32 residuals accurate to about 30 micrometres.</text>
</svg>
<figcaption>The rule the whole technique reduces to is the third box. Precision is lost when two large numbers are added and their difference is small, so the design goal is simply to make sure that never happens inside a shader.</figcaption>
</figure>

## Geocentric and local-tangent frames

A globe view is a different problem. There is no plane to project onto, and the natural representation is geocentric Cartesian — ECEF, earth-centred earth-fixed — where a point is metres from the centre of the planet along three axes. Those values reach 6.4 million, which puts them squarely in the one-metre-spacing band of the table above.

The same fix applies with a different origin: subtract the camera's ECEF position on the host and upload residuals. For a camera 500 km above the surface looking at a city, every visible vertex is within a few hundred kilometres of the camera, and the residuals sit comfortably in the range where `f32` is accurate to millimetres.

A local tangent frame — east-north-up, anchored at a reference point — is the third useful representation, and it is what a site-scale visualisation should generally use. Converting ECEF to ENU is a rotation by the reference point's latitude and longitude followed by the same translation, and once in ENU the coordinates are small by construction because they are metres from a nearby anchor.

| Frame | Typical magnitude | Where it belongs |
| --- | --- | --- |
| Geographic (degrees) | ±180 | storage and transport; never for rendering arithmetic |
| Web Mercator (metres) | ±20 037 508 | 2D map rendering, after an origin subtraction |
| ECEF (metres) | ±6 378 137 | globe rendering, after a camera-relative subtraction |
| ENU (metres) | site-scale | site and building-scale work; small by construction |

<figure>
<svg viewBox="0 0 600 276" role="img" aria-labelledby="pr-frames-t pr-frames-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="pr-frames-t">Which coordinate frame belongs where</title>
  <desc id="pr-frames-d">A table of four coordinate frames with their typical magnitude and where each belongs. Geographic degrees range to 180 and belong in storage and transport but never in rendering arithmetic. Web Mercator metres reach twenty million and belong in 2D map rendering after an origin subtraction. Earth-centred earth-fixed metres reach six point four million and belong in globe rendering after a camera-relative subtraction. Local east-north-up metres are site-scale and small by construction, and belong in site and building-scale work.</desc>
  <defs>
    <marker id="pr-frames-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="600" height="276" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">FRAME · MAGNITUDE · WHERE IT BELONGS</text>
  <text x="258" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Magnitude</text>
  <text x="420" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Where it belongs</text>
  <line x1="24" y1="70" x2="500" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">Geographic degrees</text>
  <rect x="184" y="81" width="149" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="258" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">±180</text>
  <rect x="345" y="81" width="149" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="420" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">storage and transport</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">Web Mercator metres</text>
  <rect x="184" y="123" width="149" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="258" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">±20 037 508</text>
  <rect x="345" y="123" width="149" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="420" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">2D maps, after subtraction</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">ECEF metres</text>
  <rect x="184" y="165" width="149" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="258" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">±6 378 137</text>
  <rect x="345" y="165" width="149" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="420" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">globes, camera-relative</text>
  <text x="24" y="227" font-size="11.5" font-weight="700" fill="currentColor">Local ENU metres</text>
  <rect x="184" y="207" width="149" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="258" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">site-scale</text>
  <rect x="345" y="207" width="149" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="420" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">small by construction</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.78">Degrees are compact but non-uniform — a degree of longitude is 111 km at the equator and nothing at the pole.</text>
</svg>
<figcaption>Two of the four are large enough to need help and two are not. Recognising which frame the numbers in a buffer are in is usually the first step in diagnosing anything that looks like a precision problem.</figcaption>
</figure>

## The quantisation trap

There is a second way precision is lost that has nothing to do with `f32`, and it catches pipelines that have already done the origin subtraction correctly.

Vector tile formats quantise coordinates. The Mapbox Vector Tile specification, for instance, stores positions as integers in a fixed grid — 4096 units across a tile by convention — so a coordinate arriving from such a tile has already been snapped to roughly 4 metres at zoom 12 and 15 centimetres at zoom 17. No amount of care on the GPU recovers detail the tile never carried.

This matters because the two effects compound in a confusing way. A pipeline with an `f32` problem shows artefacts that grow with distance from the projection origin; a pipeline with a quantisation problem shows artefacts that shrink as the user zooms in, because deeper tiles have finer grids over smaller areas. Seeing both at once — geometry that is coarse everywhere and *additionally* coarser in one hemisphere — is the signature of a pipeline that needs fixing in two places.

The practical response is to know the source grid and to stop optimising past it. If the tiles quantise to 15 centimetres, storing residuals as `f32` at 30 micrometres is thirteen bits of precision that carry nothing, and a normalised `u16` would carry the data exactly while halving the buffer. Matching the storage precision to the source precision is both cheaper and more honest about what the map actually knows.

## Memory and performance implications

Precision work is almost free at run time and costs something at upload time. The subtraction is one pass over the coordinate array in `f64` on the host, which is exactly the kind of per-record loop that [Arrow-based streaming](https://www.spatialvisualization.org/framework-integration-backend-synchronization/python-to-gpu-streaming-with-arrow-geoparquet/) exists to avoid — so the right place for it is the server, where it is a vectorised column operation, or a worker, where it is off the main thread.

Storage improves. Residuals within a tile fit comfortably in `f32` and often in `f16` or a normalised `u16`: a 512-metre tile quantised to `u16` has a resolution of 8 millimetres, which is finer than most source data, and halves the coordinate buffer. That is the same trade as any attribute compression, with the difference that here the precision was never available in the first place.

The one cost is per-tile uniform data. Each tile now carries its own origin, so a draw that batches many tiles needs the origin per instance rather than per pass — a `vec2` per tile in an instance buffer, which is negligible, but it does mean the origins have to be uploaded and kept in step with the tiles they belong to.

## Failure modes and diagnostics

- **Geometry snaps to a grid, worse further from the projection origin.** The classic `f32` symptom. Detection: the artefact scales with longitude and vanishes near the prime meridian. Fix: subtract a per-tile origin on the host.
- **A whole draw call disappears when the camera crosses the pole.** A latitude of ±90° produced an infinity in the Mercator formula, which propagated through the matrix. Fix: clamp latitude to ±85.051129°.
- **Adjacent tiles have a visible seam that grows with zoom.** Two tiles used different origins and the shader added each to a matrix built for the other. Fix: make the origin travel with the tile, in the same instance record as its vertex range.
- **Vertices jitter when the camera moves, but not when it is still.** The origin is the camera position and is being updated every frame, so the residuals change every frame and the `f32` rounding differs frame to frame. Fix: quantise the camera-relative origin to a coarse grid so it only changes when the camera has moved a long way.
- **A globe view is accurate near the camera and wrong at the limb.** ECEF residuals relative to the camera grow to thousands of kilometres at the horizon. Fix: per-tile origins rather than a single camera-relative one, exactly as in the 2D case.

## Choosing where the projection happens

There are three places a projection can be applied, and the choice is usually made by accident rather than deliberately.

**On the server**, in the tile generator. The buffer holds projected metres, the client does nothing, and the data is bound to one projection forever. This is what most vector tile schemes do, and it is the right answer when the map only ever shows one projection — which for a Web Mercator basemap it does.

**On the host, at load time.** The buffer holds geographic degrees on the wire, the client projects once per tile into a typed array and uploads the result. This costs a pass over the coordinates in JavaScript, which is exactly the per-record work that a columnar pipeline exists to avoid, but it buys the ability to change projection without refetching. For an analysis tool that offers several projections it is often worth it — and it belongs in a worker, not on the main thread.

**In the vertex shader.** The buffer holds degrees, and every vertex is projected every frame. This costs a handful of transcendental operations per vertex per frame, which sounds expensive and generally is not: a `log` and a `tan` are a few cycles on hardware designed for exactly this, and the vertex stage is rarely the bottleneck in a map. What it buys is the ability to change projection between frames — for an animated projection transition, or a globe that flattens into a plane — with no data movement at all.

The precision interaction decides the rest. Projecting in the shader produces full-magnitude Mercator metres, so it composes with relative-to-eye encoding only when the projected value is consumed immediately by a matrix that returns it to clip space. If the projected value has to be stored, compared against a neighbour, or written to a buffer another pass reads, it needs to be small first — which means projecting earlier, with an origin, on the host or the server.

## Continue in this section

- **[Relative-to-eye encoding for f32 coordinate precision](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/coordinate-precision-and-projection-on-the-gpu/relative-to-eye-encoding-for-f32-coordinate-precision/)** — the subtraction, the uniform layout, and how the origin travels with the tile.
- **[Web Mercator projection in a WGSL vertex shader](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/coordinate-precision-and-projection-on-the-gpu/web-mercator-projection-in-a-wgsl-vertex-shader/)** — the projection itself, the pole clamp, and when to project on the GPU at all.
- **[Converting ECEF and ENU frames in compute shaders](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/coordinate-precision-and-projection-on-the-gpu/converting-ecef-and-enu-frames-in-compute-shaders/)** — geocentric and local-tangent conversions for globe and site-scale work.

## Testing precision without a globe

Precision bugs are hard to see on a screenshot and trivial to see in a test, and two cheap checks catch nearly all of them.

The first is a round-trip assertion. Take a handful of coordinates spread across the world — the antimeridian, a high latitude, the projection origin — run them through the host-side origin subtraction and the shader's reconstruction arithmetic in double precision on the CPU, and assert the result is within a millimetre of the input. It is a unit test with no GPU in it, it runs in milliseconds, and it fails the moment someone changes which side of the boundary the origin subtraction happens on.

The second is a visual fixture at the worst case. Render a regular grid of known spacing at longitude 179.9°, at the deepest zoom the application supports, and compare against a stored image. Precision loss is a grid that stops being regular, which is one of the few artefacts that is genuinely obvious in a pixel diff — far more so than in the real data, where an irregular building footprint hides it.

Both belong in continuous integration rather than in a debugging session, because this is a class of bug that is introduced by refactoring — someone moves a subtraction, or changes a buffer from `f64` to `f32` one step too early — rather than by writing new code.

## Related

- [WebGPU architecture for spatial visualization](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/) — the section this topic belongs to.
- [Memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) — how the coordinates are laid out once they are small.
- [Texture and tile atlas management in WebGPU](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/texture-and-tile-atlas-management-in-webgpu/) — the raster counterpart to this vector-side work.
- [Python to GPU streaming with Arrow and GeoParquet](https://www.spatialvisualization.org/framework-integration-backend-synchronization/python-to-gpu-streaming-with-arrow-geoparquet/) — where the origin subtraction belongs.
- [On-GPU viewport culling for vector tiles](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/on-gpu-viewport-culling-for-vector-tiles/) — the pass that consumes these coordinates first.
