---
title: "Feature-Detecting Timestamp Query Support"
description: "Probe adapter.features for 'timestamp-query' before requesting it, then degrade GPU profiling gracefully when a browser or driver omits the feature."
slug: feature-detecting-timestamp-query-support
type: article
breadcrumb: "Detecting Timestamp Query"
datePublished: 2026-07-14
dateModified: 2026-07-14
---

# Feature-Detecting Timestamp Query Support

The failure this page prevents is a device request that throws on a machine you cannot see. `timestamp-query` is the WebGPU feature that lets you write GPU-side timestamps around a compute or render pass and measure its duration in nanoseconds — the foundation of any real profiler. But it is an *optional* feature: many browsers gate it behind a flag, some drivers omit it entirely, and privacy-hardened configurations disable it to blunt timing side channels. If you pass `'timestamp-query'` in `requiredFeatures` without first checking that the adapter advertises it, `requestDevice` rejects outright and your entire application fails to initialize — trading a missing profiler for a blank screen. The correct pattern is a two-step probe: read `adapter.features` to see whether the string is present, request it in `requiredFeatures` only when it is, and carry a boolean through the app so every profiling call degrades to a no-op (or a coarse CPU-side wall-clock estimate) when the feature is absent. Profiling becomes a progressive enhancement, not a hard dependency.

This is a routing decision, so it belongs with the [browser support and fallback routing strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/) that already handle [WebGL2 fallbacks when WebGPU fails](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/implementing-webgl2-fallbacks-when-webgpu-fails/). The feature it gates is what powers [frame profiling with timestamp queries](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/frame-profiling-with-timestamp-queries/), and it runs during [WebGPU device initialization for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/), where features must be resolved before the device exists.

## Runnable reference implementation

<figure>
<svg viewBox="0 0 993 254" role="img" aria-labelledby="ts-probe-t ts-probe-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="ts-probe-t">Probing for timestamp-query without losing the device</title>
  <desc id="ts-probe-d">A decision diagram. The question asks whether the adapter reports timestamp-query in its feature set, before requestDevice is called. On the yes branch the flow adds the feature to requiredFeatures, creates a GPUQuerySet of type timestamp, and resolves real per-pass GPU timings. On the no branch the flow omits the feature entirely, keeps the device request valid, and falls back to coarse wall-clock timing around queue.onSubmittedWorkDone, which measures submission latency rather than GPU time.</desc>
  <defs>
    <marker id="ts-probe-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="993" height="254" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">PROBE BEFORE YOU REQUEST</text>
  <rect x="24" y="100" width="287" height="69" rx="10" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="2"/>
  <text x="168" y="126" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">adapter.features.has("timestamp-query")</text>
  <text x="168" y="148" text-anchor="middle" font-size="10.5" fill="var(--ink)">asked before requestDevice</text>
  <rect x="353" y="46" width="287" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="496" y="72" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Add to requiredFeatures</text>
  <text x="496" y="94" text-anchor="middle" font-size="10.5" fill="var(--ink)">createQuerySet type "timestamp"</text>
  <path d="M315 135 L332 135 L332 80" fill="none" stroke="currentColor" stroke-width="2" marker-end="url(#ts-probe-a)"/>
  <line x1="332" y1="80" x2="347" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#ts-probe-a)"/>
  <text x="319" y="72" font-size="10" font-style="italic" fill="currentColor" opacity="0.85">yes</text>
  <rect x="682" y="46" width="287" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="826" y="72" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Real per-pass GPU time</text>
  <text x="826" y="94" text-anchor="middle" font-size="10.5" fill="var(--ink)">begin/end write timestamps</text>
  <line x1="644" y1="80" x2="676" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#ts-probe-a)"/>
  <rect x="353" y="155" width="287" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="496" y="181" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Omit the feature</text>
  <text x="496" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">the device request stays valid</text>
  <path d="M315 135 L332 135 L332 190" fill="none" stroke="currentColor" stroke-width="2" marker-end="url(#ts-probe-a)"/>
  <line x1="332" y1="190" x2="347" y2="190" stroke="currentColor" stroke-width="2" marker-end="url(#ts-probe-a)"/>
  <text x="319" y="182" font-size="10" font-style="italic" fill="currentColor" opacity="0.85">no</text>
  <rect x="682" y="155" width="287" height="69" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="826" y="181" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Coarse wall-clock only</text>
  <text x="826" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">onSubmittedWorkDone deltas</text>
  <line x1="644" y1="190" x2="676" y2="190" stroke="currentColor" stroke-width="2" marker-end="url(#ts-probe-a)"/>
  <text x="24" y="244" font-size="10.5" fill="currentColor" opacity="0.78">The fallback branch still yields a usable trend line; it just cannot separate compute from render.</text>
</svg>
<figcaption>The probe has to happen on the adapter, not the device. Adding an unsupported feature to <code>requiredFeatures</code> does not degrade the request — it rejects it outright, so an app that probes too late loses the device instead of losing the profiler.</figcaption>
</figure>

The initializer probes the adapter, requests the feature only when advertised, and returns a small profiler object that either issues real timestamp writes or falls back to `performance.now()` bracketing. The rest of the app calls the same interface regardless of support.

```typescript
interface ProfilerContext {
  device: GPUDevice;
  timestampsSupported: boolean;
  querySet?: GPUQuerySet;      // present only when supported
  resolveBuffer?: GPUBuffer;   // COPY_DST | QUERY_RESOLVE staging for resolved counts
  readBuffer?: GPUBuffer;      // MAP_READ target for CPU-side inspection
}

async function initProfiler(canvasFeatures: GPUFeatureName[] = []): Promise<ProfilerContext> {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) throw new Error("no WebGPU adapter — route to the WebGL2 fallback");

  // 1. PROBE before requesting. adapter.features is a read-only GPUSupportedFeatures set.
  const timestampsSupported = adapter.features.has("timestamp-query");

  // 2. Request the feature ONLY when advertised; requesting an absent feature rejects.
  const required: GPUFeatureName[] = [...canvasFeatures];
  if (timestampsSupported) required.push("timestamp-query");

  const device = await adapter.requestDevice({ requiredFeatures: required });

  if (!timestampsSupported) {
    // 3a. Degrade: no query set. Callers fall back to CPU wall-clock timing.
    console.info("timestamp-query unavailable — profiling degrades to performance.now()");
    return { device, timestampsSupported: false };
  }

  // 3b. Supported: allocate a two-slot query set (begin/end) plus resolve + read buffers.
  const querySet = device.createQuerySet({ type: "timestamp", count: 2 });
  const resolveBuffer = device.createBuffer({
    size: 2 * 8,                                       // two 64-bit timestamps
    usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
  });
  const readBuffer = device.createBuffer({
    size: 2 * 8,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  return { device, timestampsSupported: true, querySet, resolveBuffer, readBuffer };
}

// Time a compute pass. When supported, attach timestampWrites to the pass descriptor;
// otherwise bracket the submit with performance.now() as a coarse fallback.
async function timeComputePass(
  ctx: ProfilerContext,
  record: (pass: GPUComputePassEncoder) => void,
): Promise<number> {
  const enc = ctx.device.createCommandEncoder();

  if (ctx.timestampsSupported && ctx.querySet && ctx.resolveBuffer && ctx.readBuffer) {
    const pass = enc.beginComputePass({
      timestampWrites: { querySet: ctx.querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
    });
    record(pass);
    pass.end();
    enc.resolveQuerySet(ctx.querySet, 0, 2, ctx.resolveBuffer, 0);
    enc.copyBufferToBuffer(ctx.resolveBuffer, 0, ctx.readBuffer, 0, 16);
    ctx.device.queue.submit([enc.finish()]);

    await ctx.readBuffer.mapAsync(GPUMapMode.READ);
    const ts = new BigUint64Array(ctx.readBuffer.getMappedRange());
    const deltaNs = Number(ts[1] - ts[0]);            // GPU nanoseconds between begin and end
    ctx.readBuffer.unmap();
    return deltaNs / 1e6;                              // → milliseconds
  }

  // Fallback: CPU wall-clock around submit. Coarser (includes queue latency) but non-fatal.
  const pass = enc.beginComputePass();
  record(pass);
  pass.end();
  const t0 = performance.now();
  ctx.device.queue.submit([enc.finish()]);
  await ctx.device.queue.onSubmittedWorkDone();
  return performance.now() - t0;
}
```

The single decision that keeps the app alive on unsupported hardware is building `requiredFeatures` conditionally: the feature string is appended only after `adapter.features.has` confirms it, so `requestDevice` never sees a feature the adapter cannot grant. Everything downstream reads the `timestampsSupported` boolean and either issues real `timestampWrites` or brackets the submit with `performance.now()` — the caller's code path is identical.

## Degrading profiling gracefully

<figure>
<svg viewBox="0 0 569 276" role="img" aria-labelledby="ts-what-t ts-what-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="ts-what-t">What each timing source can and cannot tell you</title>
  <desc id="ts-what-d">A comparison of two timing sources against four questions. Timestamp queries can separate compute from render time, can measure GPU-side duration, are accurate to roughly a microsecond, and are quantised for privacy on some browsers. Wall-clock timing around onSubmittedWorkDone cannot separate passes, measures submission-to-completion latency rather than GPU time, is accurate only to about a millisecond, and is available everywhere.</desc>
  <defs>
    <marker id="ts-what-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="569" height="276" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">TIMING SOURCE CAPABILITIES</text>
  <text x="296" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">timestamp-query</text>
  <text x="418" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">wall clock</text>
  <line x1="24" y1="70" x2="478" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">Separates compute from render</text>
  <rect x="242" y="81" width="109" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="296" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">yes</text>
  <rect x="363" y="81" width="109" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="418" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">no</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">Measures GPU-side duration</text>
  <rect x="242" y="123" width="109" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="296" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">yes</text>
  <rect x="363" y="123" width="109" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="418" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">latency only</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">Practical resolution</text>
  <rect x="242" y="165" width="109" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="296" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">~1 µs</text>
  <rect x="363" y="165" width="109" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="418" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">~1 ms</text>
  <text x="24" y="227" font-size="11.5" font-weight="700" fill="currentColor">Available everywhere</text>
  <rect x="242" y="207" width="109" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="296" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">no</text>
  <rect x="363" y="207" width="109" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="418" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">yes</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.78">Some browsers quantise timestamps to blunt timing attacks; treat single readings as noisy and average.</text>
</svg>
<figcaption>The wall clock is not useless — it catches a regression that doubles a frame — but it cannot answer the question that actually drives tuning, which is whether the time went to the compute pass or the raster.</figcaption>
</figure>

Feature detection is only half the job; the other half is deciding what the application does with the answer. Treat profiling as three tiers of fidelity so the missing feature never becomes a missing app. The top tier is GPU timestamps — nanosecond-accurate, per-pass, and the only source precise enough to attribute cost between a scatter pass and a smooth pass. The middle tier, active whenever `timestampsSupported` is false, is the `performance.now()` bracket around `queue.submit` plus `onSubmittedWorkDone`: it measures wall-clock latency including queue and submission overhead, so it over-reports a pass's true GPU cost but still tracks relative changes across code revisions. The bottom tier is disabling the profiling surface entirely — hiding the per-pass timing overlay and any budget assertions that depend on real GPU durations — so a debug panel does not display numbers it cannot trust.

```typescript
type ProfilingTier = "gpu-timestamps" | "cpu-wallclock" | "disabled";

function selectTier(ctx: ProfilerContext, showDebugOverlay: boolean): ProfilingTier {
  if (ctx.timestampsSupported) return "gpu-timestamps";     // full per-pass attribution
  if (showDebugOverlay) return "cpu-wallclock";             // coarse, relative-only timings
  return "disabled";                                         // no numbers rather than wrong numbers
}

// The UI reads the tier to label its readings honestly instead of implying precision.
function timingLabel(tier: ProfilingTier, ms: number): string {
  switch (tier) {
    case "gpu-timestamps": return `${ms.toFixed(3)} ms GPU`;
    case "cpu-wallclock":  return `~${ms.toFixed(1)} ms wall (incl. queue)`;
    case "disabled":       return "profiling unavailable";
  }
}
```

The rule that keeps the degradation honest is never presenting a CPU wall-clock figure with the same authority as a GPU timestamp: the wall-clock bracket includes submission latency and queue depth, so a 4 ms reading might reflect a 1 ms pass behind a 3 ms queue. Labelling the tier — as the `timingLabel` helper does — stops a coarse estimate from being mistaken for a precise per-pass duration when you compare against a frame budget. When the feature is present but its resolution is quantized to uselessness, downgrade to the wall-clock tier at runtime rather than trusting a zero delta, closing the loop between detection and the failure modes below.

## Parameter reference

| Value | Setting | Guidance |
| --- | --- | --- |
| Feature string | `"timestamp-query"` | Exact `GPUFeatureName`. Check with `adapter.features.has(...)` before adding to `requiredFeatures`. |
| Probe target | `adapter.features` | A read-only set on the adapter, available before `requestDevice`. Never probe `device.features` to decide what to request — the device already exists by then. |
| `GPUQuerySet.type` | `"timestamp"` | Required type for timing queries. Only creatable when the feature was granted. |
| `GPUQuerySet.count` | 2 | One begin, one end per pass. Raise to `2 * passCount` to time several passes in one frame. |
| Resolve buffer usage | `QUERY_RESOLVE \| COPY_SRC` | `resolveQuerySet` writes here; `COPY_SRC` stages it for readback. |
| Read buffer usage | `MAP_READ \| COPY_DST` | Maps resolved timestamps to the CPU. Omit entirely if you consume timings GPU-side. |
| Timestamp unit | nanoseconds | Values are 64-bit `u64` nanoseconds; subtract then divide by `1e6` for milliseconds. May be quantized by the browser for privacy. |

Whichever timing source ends up live, record which one it was alongside every measurement you keep. A dashboard that mixes microsecond timestamp-query readings from desktop Chrome with millisecond wall-clock readings from a browser that withheld the feature will show a bimodal distribution that looks like a performance cliff and is really just two different instruments. Tagging the sample with its source makes that separation obvious and keeps the comparison honest.

## Failure modes

<figure>
<svg viewBox="0 0 555 386" role="img" aria-labelledby="ts-fail-t ts-fail-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="ts-fail-t">The order that keeps a timestamp query legal</title>
  <desc id="ts-fail-d">Three ordered steps for a timestamp query. First, create the query set and a resolve buffer once, at start-up, not per frame, because creating them per frame dominates the very cost being measured. Second, attach the timestampWrites descriptor to the pass being timed, naming the query set and the begin and end indices. Third, resolve into the buffer and copy to a mapped readback buffer, then read the result one or more frames later — never in the same frame, because mapping blocks until the GPU has finished.</desc>
  <defs>
    <marker id="ts-fail-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="555" height="386" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">QUERY LIFECYCLE · ONCE, PER PASS, LATER</text>
  <circle cx="36" cy="87" r="12" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.6"/>
  <text x="36" y="91" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">1</text>
  <rect x="58" y="44" width="260" height="86" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="188" y="70" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Create the query set once</text>
  <text x="188" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">at start-up, not per frame</text>
  <text x="344" y="91" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">creation costs more than the pass</text>
  <circle cx="36" cy="199" r="12" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.6"/>
  <text x="36" y="203" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">2</text>
  <rect x="58" y="156" width="260" height="86" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="188" y="182" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Attach timestampWrites to the pass</text>
  <text x="188" y="204" text-anchor="middle" font-size="10.5" fill="var(--ink)">beginningOfPassWriteIndex</text>
  <text x="188" y="221" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">endOfPassWriteIndex</text>
  <text x="344" y="203" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">two slots per timed pass</text>
  <line x1="188" y1="132" x2="188" y2="150" stroke="currentColor" stroke-width="2" marker-end="url(#ts-fail-a)"/>
  <circle cx="36" cy="311" r="12" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.6"/>
  <text x="36" y="315" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">3</text>
  <rect x="58" y="268" width="260" height="86" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="188" y="294" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Resolve, copy, read a frame later</text>
  <text x="188" y="316" text-anchor="middle" font-size="10.5" fill="var(--ink)">resolveQuerySet then mapAsync</text>
  <text x="344" y="315" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">reading this frame stalls the pipeline</text>
  <line x1="188" y1="244" x2="188" y2="262" stroke="currentColor" stroke-width="2" marker-end="url(#ts-fail-a)"/>
  <text x="24" y="374" font-size="10.5" fill="currentColor" opacity="0.78">Ring three readback buffers and always read the oldest — the number is two frames stale and correct.</text>
</svg>
<figcaption>Almost every wrong timestamp number comes from breaking the third rule. Mapping the readback buffer in the frame that wrote it forces the CPU to wait for the GPU, which serialises the pipeline and inflates the very measurement you are collecting.</figcaption>
</figure>

- **`requestDevice` rejects on an unsupported feature.** Passing `'timestamp-query'` in `requiredFeatures` on an adapter that does not advertise it rejects the promise, so the device is never created and the app dead-ends. Detection: an unhandled rejection at init on a subset of machines, often specific browsers or privacy modes. Fix: gate the push on `adapter.features.has('timestamp-query')` as shown, and only ever request features the adapter lists.
- **Quantized or zero timestamp deltas.** Some browsers coarsen timestamp resolution — or clamp deltas to zero — as a timing side-channel mitigation, so a real pass reports 0 ms or a suspiciously rounded value. Detection: `ts[1] - ts[0]` is zero or snaps to a fixed granularity across different workloads. Fix: treat sub-microsecond or zero deltas as "unavailable at useful resolution", average over many frames, and fall back to the CPU wall-clock estimate for coarse guidance.
- **Reading the query set before resolve.** Mapping the read buffer without `resolveQuerySet` first leaves it holding stale or zero data, because timestamps are not readable until resolved into a buffer. Detection: timings are always zero even though the feature is supported. Fix: call `resolveQuerySet` then `copyBufferToBuffer` into the `MAP_READ` buffer before `mapAsync`, in that order, within the same encoder.
- **Assuming support from a prior session.** Caching `timestampsSupported: true` across reloads is unsafe because the user may switch GPUs, browsers, or toggle a flag between sessions. Detection: init throws after a hardware or browser change despite cached state. Fix: re-probe `adapter.features` on every initialization and never persist the result past the current device.

## Related

- [Browser Support & Fallback Routing Strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/) — the broader capability-routing model this probe fits into.
- [Frame Profiling with Timestamp Queries](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/frame-profiling-with-timestamp-queries/) — what the detected feature unlocks once it is confirmed present.
- [Initializing WebGPU Devices for GIS Workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/) — where feature negotiation happens before the device exists.
- [Implementing WebGL2 Fallbacks When WebGPU Fails](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/implementing-webgl2-fallbacks-when-webgpu-fails/) — the deeper fallback when no adapter is available at all.

Up: [Browser Support & Fallback Routing Strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/)
