---
title: "Driving Cesium Primitives from a WebGPU Compute Result"
description: "Cesium keeps its own render loop, so interop means feeding its primitives rather than sharing its pass. The pre-render hook, the ECEF frame, and the fence that keeps them in step."
slug: driving-cesium-primitives-from-a-webgpu-compute-result
type: article
breadcrumb: "Driving Cesium Primitives"
datePublished: 2026-08-11
dateModified: 2026-08-11
---

# Driving Cesium Primitives from a WebGPU Compute Result

CesiumJS does not hand a custom layer its command encoder. It owns a scene graph, a render loop and a camera, and the seam it offers is the primitive: an object you build, hand to the scene, and update between frames. That makes WebGPU interop a different problem from the [MapLibre case](https://www.spatialvisualization.org/framework-integration-backend-synchronization/maplibre-and-mapbox-webgpu-interop/) — not "how do I draw inside their pass" but "how do I compute something and get it into their primitive before they draw". This page is the pre-render hook that makes the two loops one, the geocentric frame both sides have to agree on, and the fence that stops a primitive being updated from a buffer the GPU has not finished writing. It is one stage of [CesiumJS mapping pipeline optimization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/cesiumjs-mapping-pipeline-optimization/).

<figure>
<svg viewBox="0 0 778 268" role="img" aria-labelledby="cd-hook-t cd-hook-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="cd-hook-t">One loop, driven by the host</title>
  <desc id="cd-hook-d">Two lanes compare an independent animation loop with a pre-render hook. In the independent arrangement the compute loop and Cesium loop run on separate schedules, so the result Cesium draws was computed for a camera position one or two frames stale and varying, and both loops submit command buffers with no ordering between them. In the hooked arrangement Cesium raises pre-render, the compute pass records and submits inside that callback with the camera Cesium is about to use, and a result from two frames earlier is applied to the primitive before Cesium draws.</desc>
  <defs>
    <marker id="cd-hook-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="778" height="268" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">TWO LOOPS vs ONE</text>
  <rect x="24" y="38" width="730" height="85" rx="10" fill="none" stroke="currentColor" stroke-width="1.2" opacity="0.28"/>
  <text x="34" y="84" font-size="11.5" font-weight="700" fill="currentColor" opacity="0.85">Independent</text>
  <rect x="24" y="137" width="730" height="85" rx="10" fill="none" stroke="currentColor" stroke-width="1.2" opacity="0.28"/>
  <text x="34" y="184" font-size="11.5" font-weight="700" fill="currentColor" opacity="0.85">preRender hook</text>
  <rect x="140" y="46" width="182" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="231" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Own rAF loop</text>
  <text x="231" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">separate schedule</text>
  <rect x="356" y="46" width="182" height="69" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="447" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Submits whenever</text>
  <text x="447" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">no ordering with Cesium</text>
  <rect x="572" y="46" width="182" height="69" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="663" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Stale, varying camera</text>
  <text x="663" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">lag then snap</text>
  <rect x="140" y="145" width="182" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="231" y="170" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Cesium raises preRender</text>
  <text x="231" y="192" text-anchor="middle" font-size="10" fill="var(--ink)">the only clock</text>
  <rect x="356" y="145" width="182" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="447" y="170" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Record + submit here</text>
  <text x="447" y="192" text-anchor="middle" font-size="10" fill="var(--ink)">this frame’s camera</text>
  <rect x="572" y="145" width="182" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="663" y="170" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Apply a retired result</text>
  <text x="663" y="192" text-anchor="middle" font-size="10" fill="var(--ink)">two frames old, no stall</text>
  <line x1="326" y1="80" x2="350" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#cd-hook-a)"/>
  <line x1="542" y1="80" x2="566" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#cd-hook-a)"/>
  <line x1="326" y1="180" x2="350" y2="180" stroke="currentColor" stroke-width="2" marker-end="url(#cd-hook-a)"/>
  <line x1="542" y1="180" x2="566" y2="180" stroke="currentColor" stroke-width="2" marker-end="url(#cd-hook-a)"/>
  <text x="24" y="260" font-size="10.5" fill="currentColor" opacity="0.8">postRender is one frame late by construction — the results would apply to the next draw.</text>
</svg>
<figcaption>Cesium owns the clock whether or not the application acknowledges it. Registering on its hook is the difference between one ordered frame and two loops competing for the same device.</figcaption>
</figure>

## Runnable reference implementation

Registering on `scene.preRender` makes Cesium's loop the only loop. The compute pass runs when Cesium says a frame is starting, and its results are current for exactly that frame.

```typescript
function attachComputeDriver(viewer: Cesium.Viewer, device: GPUDevice, driver: ComputeDriver) {
  // Cesium owns the clock. Never also drive requestAnimationFrame.
  viewer.scene.preRender.addEventListener((scene) => {
    const camera = scene.camera;
    // Cesium works in ECEF metres; hand the same frame to the compute pass.
    driver.setCamera(camera.positionWC, camera.directionWC);

    const encoder = device.createCommandEncoder({ label: "cesium-driver" });
    driver.recordPasses(encoder);
    device.queue.submit([encoder.finish()]);

    // The primitive reads results from TWO frames ago; never this frame's.
    const ready = driver.takeRetiredResult();
    if (ready) applyToPrimitive(driver.primitive, ready);
  });
}
```

The two-frame lag is the load-bearing detail, and it is what the ring of readback buffers exists for. Reading this frame's result would mean awaiting the GPU inside Cesium's pre-render callback, which stalls Cesium's entire frame — the classic mistake in this integration, and one that shows as a frame rate that halves the moment the compute pass is enabled.

```typescript
/** Applying a retired result to a Cesium primitive. */
function applyToPrimitive(primitive: Cesium.Primitive, result: Float64Array) {
  // Cesium expects ECEF metres in f64; the compute pass produced f32
  // residuals against an anchor, so widen and re-add here on the host.
  const attr = primitive.getGeometryInstanceAttributes("clusters");
  attr.position = Cesium.Cartesian3.pack(
    Cesium.Cartesian3.fromArray(Array.from(result)), []);
}
```

## Parameter reference

| Value | Setting here | Guidance |
| --- | --- | --- |
| Hook | `scene.preRender` | Runs before Cesium draws, so results apply to the frame about to render. `postRender` is one frame late by construction. |
| Result lag | 2 frames | A ring of three readback buffers; anything less means awaiting the GPU inside Cesium's callback. |
| Coordinate frame | ECEF metres | Cesium's native frame. Converting on the GPU is covered under [ECEF and ENU conversions](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/coordinate-precision-and-projection-on-the-gpu/converting-ecef-and-enu-frames-in-compute-shaders/). |
| Precision on the wire back | `f64` on the host | Cesium's `Cartesian3` is double-precision; narrowing to `f32` at the boundary reintroduces the jitter the anchor removed. |
| Own render loop | none | Cesium's `requestAnimationFrame` is the only one; adding a second produces two loops racing. |

<figure>
<svg viewBox="0 0 431 335" role="img" aria-labelledby="cd-ring-t cd-ring-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="cd-ring-t">Why the result is two frames old</title>
  <desc id="cd-ring-d">Three stages of the readback ring. In frame N the compute pass writes into slot N modulo three and the encoder is submitted with no wait. In frame N plus one that submission is still in flight and nothing reads it. In frame N plus two the submission has retired, so slot N can be mapped and read with no stall at all, and the value applied to the primitive is two frames old and entirely accurate.</desc>
  <defs>
    <marker id="cd-ring-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="431" height="335" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">READBACK RING · THREE SLOTS</text>
  <circle cx="36" cy="78" r="12" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.6"/>
  <text x="36" y="82" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">1</text>
  <rect x="58" y="44" width="197" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="156" y="70" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Frame N: write</text>
  <text x="156" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">compute into slot N % 3</text>
  <text x="281" y="82" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">submit, do not wait</text>
  <circle cx="36" cy="174" r="12" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.6"/>
  <text x="36" y="178" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">2</text>
  <rect x="58" y="139" width="197" height="69" rx="10" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="2"/>
  <text x="156" y="165" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Frame N+1: in flight</text>
  <text x="156" y="187" text-anchor="middle" font-size="10.5" fill="var(--ink)">nothing reads it yet</text>
  <text x="281" y="178" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">the GPU is still working</text>
  <line x1="156" y1="115" x2="156" y2="133" stroke="currentColor" stroke-width="2" marker-end="url(#cd-ring-a)"/>
  <circle cx="36" cy="268" r="12" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.6"/>
  <text x="36" y="272" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">3</text>
  <rect x="58" y="234" width="197" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="156" y="260" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Frame N+2: read</text>
  <text x="156" y="282" text-anchor="middle" font-size="10.5" fill="var(--ink)">mapAsync resolves immediately</text>
  <text x="281" y="272" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">no stall, two frames stale</text>
  <line x1="156" y1="210" x2="156" y2="228" stroke="currentColor" stroke-width="2" marker-end="url(#cd-ring-a)"/>
  <text x="24" y="323" font-size="10.5" fill="currentColor" opacity="0.78">Three slots is the minimum that guarantees the read target has retired.</text>
</svg>
<figcaption>Two frames of staleness is imperceptible for cluster positions and aggregate values. Awaiting the GPU inside Cesium’s callback to avoid it costs a visible halving of the frame rate.</figcaption>
</figure>

## Two loops, and why there must be one

The single most common structural mistake here is running an independent animation loop alongside Cesium's. It looks harmless — the compute pass has nothing to do with rendering — and it produces two specific problems.

The first is temporal mismatch. The compute pass runs on its own schedule, so the result Cesium draws was computed for a camera position between one and two frames stale, varying with how the two loops happen to interleave. During a smooth camera flight that reads as cluster markers that lag and then snap, which is the same jitter signature as a stale-camera problem in any other integration.

The second is contention. Two loops each submitting command buffers means the GPU sees interleaved work from two sources with no ordering between them, and a compute pass can land between Cesium's own passes in a way that delays its rendering unpredictably. The frame rate becomes noisy rather than slow, which is harder to diagnose.

Registering on `preRender` fixes both by making Cesium's loop the only clock. The compute work is recorded and submitted inside the callback, so it is ordered relative to Cesium's own submission for that frame, and its inputs are the camera Cesium is about to use.

## Which primitive type to drive

Cesium offers several primitive types and they differ in how cheaply an update lands, which matters when the update happens every frame.

`PointPrimitiveCollection` and `BillboardCollection` are the cheapest to update: they hold per-item position and appearance in typed arrays Cesium owns, and changing one item marks a small range dirty. For a cluster overlay whose positions change per frame, they are the right target.

A general `Primitive` built from geometry instances is more expensive. Its geometry is compiled into GPU buffers when the primitive is created, and while per-instance attributes can be updated cheaply, the geometry itself cannot — so anything that changes shape rather than transform needs the primitive rebuilt, which is a full recompile.

`CustomShader` on a `Cesium3DTileset` is a third route and a genuinely different one: rather than feeding Cesium new positions, it lets a compute result be sampled inside Cesium's own shading of the tileset. For per-feature colouring driven by a GPU computation — a classification, a density, a query result — it avoids the readback entirely, because the result stays in a buffer Cesium's shader reads.

The rule that emerges is to match the primitive to what actually changes. Positions changing per frame want a point collection; appearance changing per frame wants a custom shader; geometry changing at all wants a rebuild and should therefore change as rarely as possible.

## Failure modes

- **Frame rate halves when the compute pass is enabled.** The callback is awaiting a readback. Use the ring and accept a two-frame lag.
- **Cluster markers lag and snap during a camera flight.** A second animation loop, or results applied from `postRender`.
- **Everything is in the right place at the equator and wrong at high latitude.** The compute pass worked in a tangent frame while Cesium expects geocentric; the two only agree near the anchor.
- **Positions jitter at building scale.** The result was narrowed to `f32` at the boundary. Cesium's `Cartesian3` is `f64` for a reason; widen before handing it over.
- **The primitive does not update at all.** Cesium caches geometry aggressively; updating attributes requires the per-instance attribute API rather than mutating the geometry object.

<figure>
<svg viewBox="0 0 471 276" role="img" aria-labelledby="cd-frames-t cd-frames-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="cd-frames-t">What each side expects the numbers to be</title>
  <desc id="cd-frames-d">A table of four properties comparing what Cesium expects against what a compute pass naturally produces. Cesium expects geocentric ECEF metres while a compute pass produces residuals against an anchor. Cesium expects double precision while the GPU produces single. Cesium expects positions in its own Cartesian3 type while the GPU produces packed float arrays. Cesium expects updates through the per-instance attribute API while the natural instinct is to mutate the geometry directly.</desc>
  <defs>
    <marker id="cd-frames-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="471" height="276" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">CESIUM EXPECTS · GPU PRODUCES</text>
  <text x="184" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Cesium</text>
  <text x="304" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Compute pass</text>
  <line x1="24" y1="70" x2="365" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">Frame</text>
  <rect x="129" y="81" width="109" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="184" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">geocentric ECEF</text>
  <rect x="250" y="81" width="109" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="304" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">anchor residuals</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">Precision</text>
  <rect x="129" y="123" width="109" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="184" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">f64</text>
  <rect x="250" y="123" width="109" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="304" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">f32</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">Type</text>
  <rect x="129" y="165" width="109" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="184" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">Cartesian3</text>
  <rect x="250" y="165" width="109" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="304" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">packed f32 array</text>
  <text x="24" y="227" font-size="11.5" font-weight="700" fill="currentColor">Update path</text>
  <rect x="129" y="207" width="109" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="184" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">instance attributes</text>
  <text x="304" y="227" text-anchor="middle" font-size="10.5" fill="currentColor">—</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.78">Mutating the geometry object instead of the instance attributes silently does nothing.</text>
</svg>
<figcaption>Every row is a conversion at the boundary, and three of the four are places where doing it in the wrong direction loses precision the anchor was there to preserve. Widen first, then convert.</figcaption>
</figure>

## Keeping Cesium's culling informed

Cesium culls aggressively against its own scene graph, and a primitive whose contents are being rewritten every frame can end up culled on stale bounds — appearing and disappearing as the camera moves in ways that look like a rendering bug and are a bookkeeping one.

The mechanism is the bounding sphere. Every primitive carries one, Cesium tests it against the frustum, and a primitive whose geometry has moved outside its declared sphere is simply not drawn. When the compute pass produces positions that vary — clusters that move as the camera zooms, particles that advect — the sphere has to be updated alongside them.

Computing it is cheap and belongs in the same pass. A parallel reduction over the output positions gives a centre and a radius for a handful of microseconds, and reading them back through the same ring as everything else costs nothing extra. Setting a deliberately generous sphere is the lazy alternative and it works, at the cost of Cesium drawing the primitive in frames where nothing of it is visible.

The related trap is `Primitive.show`. Toggling it is the cheap way to hide an overlay and it does not release anything, so a pipeline that creates a primitive per layer and hides the inactive ones still holds all their GPU memory. For a handful of layers that is fine; for a layer per query in an exploratory tool it is a leak with a friendly name.

## Backend / Python interop note

Cesium's tile format is 3D Tiles, and a Python service producing them has one decision that dominates this integration: which frame the tile content is expressed in.

3D Tiles content is positioned by a transform on the tile, with vertex data expressed relative to that transform — which is exactly the anchor-and-residual pattern the [precision work](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/coordinate-precision-and-projection-on-the-gpu/) describes, arrived at independently. A service that honours it produces tiles whose vertices are small numbers and whose transform carries the magnitude, and a compute pass can then work in the tile's local frame with full `f32` precision.

The failure to avoid is a generator that bakes absolute ECEF metres into the vertex data and leaves the transform as identity. It is easier to write, it is valid 3D Tiles, and it hands the client six-million-metre coordinates in a format that will be narrowed to `f32` somewhere — producing a building model whose walls are a metre out of plumb. Checking the transform is non-identity is a one-line assertion worth making at load.

## Related

- [CesiumJS mapping pipeline optimization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/cesiumjs-mapping-pipeline-optimization/) — the topic this page belongs to.
- [Syncing Cesium 3D Tiles with WebGPU compute buffers](https://www.spatialvisualization.org/framework-integration-backend-synchronization/cesiumjs-mapping-pipeline-optimization/syncing-cesium-3d-tiles-with-webgpu-compute-buffers/) — the buffer hand-off in detail.
- [Converting ECEF and ENU frames in compute shaders](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/coordinate-precision-and-projection-on-the-gpu/converting-ecef-and-enu-frames-in-compute-shaders/) — the frame both sides have to agree on.
- [MapLibre and Mapbox WebGPU interop](https://www.spatialvisualization.org/framework-integration-backend-synchronization/maplibre-and-mapbox-webgpu-interop/) — the same problem where the host does share its pass.
- [Frame profiling with timestamp queries](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/frame-profiling-with-timestamp-queries/) — confirming the compute pass is not what costs the frame.
