---
title: "Requesting Optional Features for Spatial Workloads"
description: "Which WebGPU optional features a GIS pipeline actually benefits from, how to intersect a wish list with the adapter, and why an unsupported feature rejects the device outright."
slug: requesting-optional-features-for-spatial-workloads
type: article
breadcrumb: "Requesting Optional Features"
datePublished: 2026-08-11
dateModified: 2026-08-11
---

# Requesting Optional Features for Spatial Workloads

`requestDevice` has one behaviour that surprises people the first time: a feature listed in `requiredFeatures` that the adapter does not support does not degrade — it rejects the device entirely. A single optimistic entry can therefore turn a working map into a blank page on a machine that was perfectly capable of rendering it. The correct pattern is to keep a wish list, intersect it with `adapter.features` before the request, and record what was actually granted so the rest of the application can branch on capability rather than on hope. This page is that pattern, plus which features a spatial pipeline genuinely benefits from and what each one costs. It is one stage of [initializing WebGPU devices for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/).

<figure>
<svg viewBox="0 0 903 254" role="img" aria-labelledby="of-intersect-t of-intersect-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="of-intersect-t">Intersecting the wish list before requesting</title>
  <desc id="of-intersect-d">A decision diagram. The question asks whether every feature in the request is present in the adapter feature set. On the yes branch requestDevice resolves, the granted features are recorded in a capability record, and the application branches on that record. On the no branch requestDevice rejects outright: there is no partial grant and no degradation, so a single unsupported entry costs the whole device and the map renders nothing at all.</desc>
  <defs>
    <marker id="of-intersect-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="903" height="254" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">requiredFeatures · ALL OR NOTHING</text>
  <rect x="24" y="100" width="257" height="69" rx="10" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="2"/>
  <text x="152" y="126" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Every requested feature supported?</text>
  <text x="152" y="148" text-anchor="middle" font-size="10.5" fill="var(--ink)">checked against adapter.features</text>
  <rect x="323" y="46" width="257" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="452" y="72" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Device resolves</text>
  <text x="452" y="94" text-anchor="middle" font-size="10.5" fill="var(--ink)">record what was granted</text>
  <path d="M285 135 L302 135 L302 80" fill="none" stroke="currentColor" stroke-width="2" marker-end="url(#of-intersect-a)"/>
  <line x1="302" y1="80" x2="317" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#of-intersect-a)"/>
  <text x="289" y="72" font-size="10" font-style="italic" fill="currentColor" opacity="0.85">yes</text>
  <rect x="622" y="46" width="257" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="750" y="72" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Branch on the record</text>
  <text x="750" y="94" text-anchor="middle" font-size="10.5" fill="var(--ink)">not on hope</text>
  <line x1="584" y1="80" x2="616" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#of-intersect-a)"/>
  <rect x="323" y="155" width="257" height="69" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="452" y="181" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">requestDevice rejects</text>
  <text x="452" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">no partial grant</text>
  <path d="M285 135 L302 135 L302 190" fill="none" stroke="currentColor" stroke-width="2" marker-end="url(#of-intersect-a)"/>
  <line x1="302" y1="190" x2="317" y2="190" stroke="currentColor" stroke-width="2" marker-end="url(#of-intersect-a)"/>
  <text x="289" y="182" font-size="10" font-style="italic" fill="currentColor" opacity="0.85">no</text>
  <rect x="622" y="155" width="257" height="69" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="750" y="181" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">The map renders nothing</text>
  <text x="750" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">on capable hardware</text>
  <line x1="584" y1="190" x2="616" y2="190" stroke="currentColor" stroke-width="2" marker-end="url(#of-intersect-a)"/>
  <text x="24" y="244" font-size="10.5" fill="currentColor" opacity="0.78">Requested limits behave the same way: above the ceiling is a rejection, not a clamp.</text>
</svg>
<figcaption>There is no middle outcome. That asymmetry is the entire argument for filtering the wish list against the adapter first — it turns a fatal request into a capability question.</figcaption>
</figure>

## Runnable reference implementation

The intersection is four lines. What matters is that it happens before the request, on the adapter, and that the result is recorded rather than re-derived.

```typescript
/** Features this application would use if offered, in priority order. */
const WISH_LIST: GPUFeatureName[] = [
  "timestamp-query",          // per-pass GPU profiling
  "float32-filterable",       // interpolating r32float elevation
  "texture-compression-bc",   // desktop compressed tiles
  "texture-compression-etc2", // mobile compressed tiles
  "indirect-first-instance",  // instance offsets in indirect draws
];

export interface Capabilities {
  readonly features: ReadonlySet<GPUFeatureName>;
  readonly maxBufferSize: number;
  readonly maxStorageBufferBindingSize: number;
}

export async function acquire(): Promise<{ device: GPUDevice; caps: Capabilities }> {
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) throw new Error("no adapter — route to the fallback renderer");

  // The intersection. Requesting anything not in this list rejects the device.
  const granted = WISH_LIST.filter((f) => adapter.features.has(f));

  const device = await adapter.requestDevice({
    label: "spatial-device",
    requiredFeatures: granted,
    requiredLimits: {
      maxBufferSize: Math.min(256 * 1024 * 1024, adapter.limits.maxBufferSize),
      maxStorageBufferBindingSize: Math.min(
        256 * 1024 * 1024, adapter.limits.maxStorageBufferBindingSize),
    },
  });

  return {
    device,
    caps: {
      features: new Set(granted),
      maxBufferSize: device.limits.maxBufferSize,
      maxStorageBufferBindingSize: device.limits.maxStorageBufferBindingSize,
    },
  };
}
```

The `Math.min` on the limits is the same idea applied to a different axis: a requested limit above the adapter's ceiling is also a rejection, not a clamp. Taking the smaller of what you want and what exists turns both classes of rejection into a capability record the application reads once.

## Parameter reference

| Feature | What it buys a spatial pipeline | Cost of not having it |
| --- | --- | --- |
| `timestamp-query` | per-pass GPU timings | fall back to wall-clock deltas around `onSubmittedWorkDone` — no pass attribution |
| `float32-filterable` | linear sampling of `r32float` elevation | sample with `nearest` and interpolate manually, or use an encoded RGB height tile |
| `texture-compression-bc` | quarter-size tiles on desktop | upload uncompressed; four times the VRAM per tile |
| `texture-compression-etc2` | the same on mobile | as above, where it hurts most |
| `indirect-first-instance` | non-zero `firstInstance` in an indirect draw | pack the offset into the instance data instead |
| `shader-f16` | half-precision arithmetic in kernels | use `f32`; rarely a real loss for spatial work |
| `depth32float-stencil8` | combined depth and stencil at full precision | separate attachments, or a lower-precision depth format |

Two of these are worth calling out for what they are *not*. `shader-f16` sounds attractive for coordinate work and is exactly wrong for it — half precision carries about three decimal digits, which is coarser than anything on the [coordinate precision](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/coordinate-precision-and-projection-on-the-gpu/) page can rescue. And the compression features are optimisations rather than architecture: a deployment must have the uncompressed path anyway, so treat them as a bonus rather than as a design input.

<figure>
<svg viewBox="0 0 469 318" role="img" aria-labelledby="of-value-t of-value-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="of-value-t">What each optional feature is worth to a map</title>
  <desc id="of-value-d">A table of five optional features with what each buys and what it costs to go without. Timestamp query buys per-pass profiling and costs pass attribution when absent. Float32-filterable buys linear sampling of float elevation and costs a manual decode when absent. Texture compression buys a quarter of the VRAM per tile and costs four times the memory when absent. Indirect-first-instance buys a non-zero instance offset and costs packing the offset into instance data. Shader f16 buys half-precision arithmetic and costs essentially nothing for spatial work, because coordinates should not be f16 anyway.</desc>
  <defs>
    <marker id="of-value-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="469" height="318" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">FEATURE · VALUE · COST WITHOUT IT</text>
  <text x="243" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Buys</text>
  <text x="373" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Without it</text>
  <line x1="24" y1="70" x2="438" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">timestamp-query</text>
  <rect x="184" y="81" width="118" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="243" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">per-pass timings</text>
  <rect x="314" y="81" width="118" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="373" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">wall clock only</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">float32-filterable</text>
  <rect x="184" y="123" width="118" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="243" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">linear f32 sampling</text>
  <rect x="314" y="123" width="118" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="373" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">manual decode</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">texture-compression</text>
  <rect x="184" y="165" width="118" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="243" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">4× less VRAM</text>
  <rect x="314" y="165" width="118" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="373" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">4× the memory</text>
  <text x="24" y="227" font-size="11.5" font-weight="700" fill="currentColor">indirect-first-instance</text>
  <rect x="184" y="207" width="118" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="243" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">instance offsets</text>
  <rect x="314" y="207" width="118" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="373" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">pack it yourself</text>
  <text x="24" y="269" font-size="11.5" font-weight="700" fill="currentColor">shader-f16</text>
  <rect x="184" y="249" width="118" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="243" y="269" text-anchor="middle" font-size="10.5" fill="var(--ink)">half-precision maths</text>
  <rect x="314" y="249" width="118" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="373" y="269" text-anchor="middle" font-size="10.5" fill="var(--ink)">nothing much</text>
  <text x="24" y="308" font-size="10.5" fill="currentColor" opacity="0.78">shader-f16 is the one to be wary of — half precision is far too coarse for coordinates.</text>
</svg>
<figcaption>Only the third row changes an architecture; the rest change convenience or observability. Ranking them this way is what stops a wish list turning into a requirement list.</figcaption>
</figure>

## Why the capability record beats re-querying

`device.features.has(...)` is available everywhere and cheap, which makes it tempting to call at each use site. That is worse than recording the result once, for two reasons.

The first is agreement. A tile cache that decides its byte budget at start-up and a layer that tests for a feature every frame can end up on different sides of the same question after a device is lost and re-acquired with a different adapter — a laptop switching from discrete to integrated graphics is the concrete case. One record, rebuilt whole on recovery, cannot disagree with itself.

The second is that the record is the natural place to put *derived* decisions. Whether the profiler is enabled is not a feature; it is a function of a feature and a build flag. Whether tiles are compressed is a function of two features and the platform. Computing those once, next to the features they depend on, keeps the branching in one file rather than scattered through the renderer.

The record should be immutable and small: the granted feature set, the granted limits, and a handful of booleans derived from them. Anything larger is usually a sign that application state has crept into it.

## Features that change the shape of a pipeline

Most of the wish list is convenience, but two entries genuinely change what a pipeline looks like, and both deserve a decision at design time rather than a runtime branch.

`timestamp-query` decides whether performance work is measured or guessed. Without it, a frame can be timed but not attributed, so the difference between a slow compute pass and a slow render pass is invisible. Because it is widely but not universally available, the honest design is a profiler interface with two implementations — a real one and a wall-clock one — chosen once from the capability record, with the same shape so the dashboard reading them does not care which is live. That is a small amount of extra code and it keeps every measurement comparable.

The compression features decide how many tiles fit in VRAM, which decides the eviction policy, which decides how aggressively the map prefetches. A deployment that assumes compression and then runs without it does not merely use more memory — it thrashes, because a cache sized for quarter-size tiles is a quarter too small for full-size ones. Sizing the cache from the capability record rather than from a constant is what keeps that from becoming a platform-specific bug report.

The rest of the list — `indirect-first-instance`, `shader-f16`, `depth32float-stencil8` — can be branched on locally, at the one or two places that use them, without any structural consequence.

## Failure modes

- **`requestDevice` rejects with no obvious cause.** A feature in `requiredFeatures` that the adapter does not support, or a limit above its ceiling. Detection: the rejection message names the feature or limit. Fix: intersect before requesting.
- **A feature works in development and not in production.** The development machine has a discrete GPU and the target does not. This is the whole reason the wish list is a list rather than a constant.
- **`createQuerySet` throws even though the feature was granted.** The query set was created against a device acquired before the feature was added to the request — usually a stale device reference after a recovery.
- **Compressed textures fail on one platform only.** `texture-compression-bc` is desktop, `etc2` is mobile, and `astc` is neither universally. Wishing for all three and using whichever was granted is the portable pattern.
- **The capability record is stale after a device loss.** It was reused rather than rebuilt. The new adapter may report different limits entirely; rebuild it as the first step of recovery.

<figure>
<svg viewBox="0 0 494 335" role="img" aria-labelledby="of-record-t of-record-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="of-record-t">Building the capability record once</title>
  <desc id="of-record-d">Three steps. The wish list is filtered against the adapter feature set, producing the exact set that will be requested. Requested limits are clamped to the adapter ceilings with a minimum, because an over-request rejects the device just as an unsupported feature does. The granted features and limits are then frozen into one immutable record, along with the handful of derived booleans the renderer actually branches on, and every subsystem reads that record instead of querying the device again.</desc>
  <defs>
    <marker id="of-record-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="494" height="335" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">CAPABILITY RECORD · THREE STEPS</text>
  <circle cx="36" cy="78" r="12" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.6"/>
  <text x="36" y="82" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">1</text>
  <rect x="58" y="44" width="192" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="154" y="70" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Filter the wish list</text>
  <text x="154" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">adapter.features.has(f)</text>
  <text x="276" y="82" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">before the request, never after</text>
  <circle cx="36" cy="174" r="12" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.6"/>
  <text x="36" y="178" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">2</text>
  <rect x="58" y="139" width="192" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="154" y="165" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Clamp the limits</text>
  <text x="154" y="187" text-anchor="middle" font-size="10.5" fill="var(--ink)">Math.min(want, ceiling)</text>
  <text x="276" y="178" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">over-requesting also rejects</text>
  <line x1="154" y1="115" x2="154" y2="133" stroke="currentColor" stroke-width="2" marker-end="url(#of-record-a)"/>
  <circle cx="36" cy="268" r="12" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.6"/>
  <text x="36" y="272" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">3</text>
  <rect x="58" y="234" width="192" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="154" y="260" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Freeze one record</text>
  <text x="154" y="282" text-anchor="middle" font-size="10.5" fill="var(--ink)">features + limits + derived flags</text>
  <text x="276" y="272" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">rebuilt whole on recovery</text>
  <line x1="154" y1="210" x2="154" y2="228" stroke="currentColor" stroke-width="2" marker-end="url(#of-record-a)"/>
  <text x="24" y="323" font-size="10.5" fill="currentColor" opacity="0.78">Keep it small — if application state is creeping in, it has stopped being a capability record.</text>
</svg>
<figcaption>The record is the interface between negotiation and everything else. Subsystems that read it cannot disagree with each other, and recovery is a matter of rebuilding one object rather than auditing every call site.</figcaption>
</figure>

## Backend / Python interop note

Two of the features above change what the server should send, which makes the capability record something the client has to act on at fetch time rather than only at render time.

Compressed textures are the clearest case. If `texture-compression-bc` was granted, the client should request a `.ktx2` tile with BC7 payload; if `etc2` was granted, an ETC2 payload; if neither, a PNG. That is a content negotiation decision, and putting it in the tile URL — a path segment rather than a header — keeps it cacheable and debuggable. On the Python side, generating the variants is a build-time step with `KTX-Software` or `basisu`, not a per-request one.

`float32-filterable` changes the elevation format the same way: granted, and the server can ship `r32float`; not granted, and the encoded RGB height tile described under [texture and tile atlas management](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/texture-and-tile-atlas-management-in-webgpu/) is the portable choice. Because the encoded form works everywhere, a service that only produces one format should produce that one — and let clients with the feature use it anyway, at the cost of a shader decode they could have skipped.

Recording which features were granted alongside every telemetry sample is the other half of this. A support ticket that says the map is slow is worth very little; the same ticket carrying the granted feature set, the granted limits and the adapter's reported vendor turns a guess into a diagnosis, and it is three fields on an event the application is already sending.

## Related

- [Initializing WebGPU devices for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/) — the topic this page belongs to.
- [Handling device lost and recreating GIS resources](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/handling-device-lost-and-recreating-gis-resources/) — where the capability record has to be rebuilt.
- [Feature-detecting timestamp-query support](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/feature-detecting-timestamp-query-support/) — the probe for the most-used feature here, in detail.
- [How to configure WebGPU adapter limits for large GeoJSON](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/how-to-configure-webgpu-adapter-limits-for-large-geojson/) — the limits half of the same negotiation.
- [Texture and tile atlas management in WebGPU](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/texture-and-tile-atlas-management-in-webgpu/) — what the compression features actually change.
