---
title: "Frame Profiling with WebGPU Timestamp Queries"
description: "Attribute GPU frame time per pass in WebGPU: the timestamp-query feature, GPUQuerySet, timestampWrites, resolveQuerySet, and a live nanosecond frame budget."
slug: frame-profiling-with-timestamp-queries
type: guide
breadcrumb: "Frame Profiling"
datePublished: 2026-07-14
dateModified: 2026-07-14
---

# Frame Profiling with WebGPU Timestamp Queries

A spatial pipeline that drops below 60 fps rarely tells you *where* the frame went. The browser's `performance.now()` measures only CPU wall time — the interval spent recording commands — and returns long before the GPU has finished draining the queue you submitted. On a map that scatters ten million points into a density grid, culls a vector-tile set, and then paints three render passes, a `submit()` that returns in 0.4 ms can still cost 22 ms on the GPU. To see the real distribution you have to ask the device itself to stamp the clock at the boundary of each pass and hand those stamps back. That is exactly what the `timestamp-query` feature provides: a [GPUQuerySet](https://developer.mozilla.org/en-US/docs/Web/API/GPUQuerySet) that the GPU writes nanosecond counters into as it crosses pass boundaries, which you resolve into a buffer, read back, and difference into per-pass durations.

This section is one stage of [Performance Tuning & Profiling for WebGPU Spatial Pipelines](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/). Profiling sits upstream of every other tuning decision here: you cannot rationally choose a [workgroup occupancy target](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/workgroup-occupancy-optimization-for-spatial-kernels/) or a [VRAM budget across zoom levels](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/vram-budget-management-across-tile-zoom-levels/) without first knowing which pass owns the frame. Because a timestamp is written at the boundary between GPU programs, the mental model here builds on the [compute versus render pipeline fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/), and it assumes you already hold a `GPUDevice` negotiated during [WebGPU device initialization for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/) — because the feature must be requested at that step or it is unavailable for the life of the device.

<figure class="diagram">
<svg viewBox="0 0 940 350" role="img" aria-labelledby="tsq-life-t tsq-life-d" xmlns="http://www.w3.org/2000/svg" style="max-width:920px;margin:1.5rem auto;display:block;font-family:inherit">
  <title id="tsq-life-t">Lifecycle of a WebGPU timestamp query, from query set to differenced nanosecond deltas</title>
  <desc id="tsq-life-d">A single GPUQuerySet of type timestamp with a capacity of six queries sits in GPU memory. Each pass in the command encoder carries a timestampWrites descriptor that names the query set plus a beginning-of-pass write index and an end-of-pass write index: the compute scatter pass writes indices 0 and 1, the cull pass writes indices 2 and 3, and the render pass writes indices 4 and 5. At submit time the GPU stamps its nanosecond counter into each named slot as it crosses that pass boundary. After submission, resolveQuerySet copies the raw counters into a resolve buffer flagged QUERY_RESOLVE and COPY_SRC. That resolve buffer is copied into a second staging buffer flagged MAP_READ, which is mapped asynchronously with mapAsync. On the CPU the eight-byte BigUint64 values are read, and consecutive pairs are subtracted — index 1 minus index 0, index 3 minus index 2, index 5 minus index 4 — to yield the duration in nanoseconds of each pass, which is divided by one million for milliseconds and drawn as a live frame-budget overlay.</desc>
  <defs>
    <marker id="tsq-arr" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <!-- query set -->
  <rect x="20" y="30" width="900" height="70" rx="10" fill="var(--teal,#156a73)" fill-opacity="0.10" stroke="var(--teal,#156a73)" stroke-width="2"/>
  <text x="34" y="52" font-size="12.5" font-weight="600" fill="currentColor">GPUQuerySet · type "timestamp" · count 6</text>
  <g text-anchor="middle" font-size="10.5">
    <rect x="34"  y="62" width="140" height="28" rx="5" fill="currentColor" fill-opacity="0.04" stroke="currentColor" stroke-opacity="0.35"/><text x="104" y="80" fill="currentColor">slot 0 · begin</text>
    <rect x="182" y="62" width="140" height="28" rx="5" fill="currentColor" fill-opacity="0.04" stroke="currentColor" stroke-opacity="0.35"/><text x="252" y="80" fill="currentColor">slot 1 · end</text>
    <rect x="330" y="62" width="140" height="28" rx="5" fill="currentColor" fill-opacity="0.04" stroke="currentColor" stroke-opacity="0.35"/><text x="400" y="80" fill="currentColor">slot 2 · begin</text>
    <rect x="478" y="62" width="140" height="28" rx="5" fill="currentColor" fill-opacity="0.04" stroke="currentColor" stroke-opacity="0.35"/><text x="548" y="80" fill="currentColor">slot 3 · end</text>
    <rect x="626" y="62" width="140" height="28" rx="5" fill="currentColor" fill-opacity="0.04" stroke="currentColor" stroke-opacity="0.35"/><text x="696" y="80" fill="currentColor">slot 4 · begin</text>
    <rect x="774" y="62" width="132" height="28" rx="5" fill="currentColor" fill-opacity="0.04" stroke="currentColor" stroke-opacity="0.35"/><text x="840" y="80" fill="currentColor">slot 5 · end</text>
  </g>
  <!-- passes writing into slots -->
  <g text-anchor="middle" stroke-width="2">
    <rect x="34"  y="130" width="288" height="46" rx="9" fill="var(--coral,#e0644d)" fill-opacity="0.13" stroke="var(--coral,#e0644d)"/>
    <text x="178" y="150" font-size="11.5" font-weight="600" fill="currentColor">compute scatter pass</text>
    <text x="178" y="167" font-size="9" fill="currentColor" opacity="0.85" font-family="ui-monospace,Menlo,Consolas,monospace">timestampWrites → 0, 1</text>
    <rect x="330" y="130" width="288" height="46" rx="9" fill="var(--coral,#e0644d)" fill-opacity="0.13" stroke="var(--coral,#e0644d)"/>
    <text x="474" y="150" font-size="11.5" font-weight="600" fill="currentColor">compute cull pass</text>
    <text x="474" y="167" font-size="9" fill="currentColor" opacity="0.85" font-family="ui-monospace,Menlo,Consolas,monospace">timestampWrites → 2, 3</text>
    <rect x="626" y="130" width="280" height="46" rx="9" fill="var(--violet,#6a4a9c)" fill-opacity="0.14" stroke="var(--violet,#6a4a9c)"/>
    <text x="766" y="150" font-size="11.5" font-weight="600" fill="currentColor">render pass</text>
    <text x="766" y="167" font-size="9" fill="currentColor" opacity="0.85" font-family="ui-monospace,Menlo,Consolas,monospace">timestampWrites → 4, 5</text>
  </g>
  <g stroke="currentColor" stroke-width="1.4" fill="none" opacity="0.5" stroke-dasharray="3 3">
    <line x1="178" y1="130" x2="178" y2="92"/>
    <line x1="474" y1="130" x2="474" y2="92"/>
    <line x1="766" y1="130" x2="766" y2="92"/>
  </g>
  <!-- resolve chain -->
  <g stroke="currentColor" stroke-width="2" fill="none" marker-end="url(#tsq-arr)">
    <line x1="470" y1="182" x2="470" y2="212"/>
    <line x1="322" y1="245" x2="352" y2="245"/>
    <line x1="588" y1="245" x2="618" y2="245"/>
  </g>
  <g text-anchor="middle" stroke-width="2" font-size="11">
    <rect x="150" y="222" width="172" height="46" rx="9" fill="var(--gold,#d99b27)" fill-opacity="0.15" stroke="var(--gold,#d99b27)"/>
    <text x="236" y="242" font-weight="600" fill="currentColor">resolveQuerySet</text>
    <text x="236" y="259" font-size="8.5" fill="currentColor" opacity="0.85" font-family="ui-monospace,Menlo,Consolas,monospace">→ resolve buf · QUERY_RESOLVE</text>
    <rect x="354" y="222" width="234" height="46" rx="9" fill="var(--teal,#156a73)" fill-opacity="0.12" stroke="var(--teal,#156a73)"/>
    <text x="471" y="242" font-weight="600" fill="currentColor">copy → staging buf</text>
    <text x="471" y="259" font-size="8.5" fill="currentColor" opacity="0.85" font-family="ui-monospace,Menlo,Consolas,monospace">MAP_READ · mapAsync()</text>
    <rect x="620" y="222" width="286" height="46" rx="9" fill="var(--violet,#6a4a9c)" fill-opacity="0.14" stroke="var(--violet,#6a4a9c)"/>
    <text x="763" y="242" font-weight="600" fill="currentColor">difference BigUint64 pairs</text>
    <text x="763" y="259" font-size="8.5" fill="currentColor" opacity="0.85">slot[1]−slot[0] … → ns → ms overlay</text>
  </g>
  <text x="236" y="300" text-anchor="middle" font-size="9.5" font-style="italic" fill="currentColor" opacity="0.7">after queue.submit(), off the render-blocking path</text>
</svg>
<figcaption>One query set records begin and end counters per pass; resolve, copy, map, and difference turn them into per-pass milliseconds.</figcaption>
</figure>

## Prerequisites

Before wiring timestamps into a frame, you should have:

1. **A `GPUDevice` created with `requiredFeatures: ['timestamp-query']`.** The feature must be listed in the adapter's `features` set and requested at `requestDevice` time; you cannot enable it later. Negotiating optional features is part of [initializing WebGPU devices for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/).
2. **A guard for absence.** Not every adapter exposes `timestamp-query`, and Safari gates it. Detect it before requesting, and degrade to CPU-only timing when it is missing — the detection recipe lives in [feature-detecting timestamp-query support](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/feature-detecting-timestamp-query-support/).
3. **A cross-origin-isolated document for fine resolution.** Without `COOP`/`COEP` headers many browsers quantize timestamps to a coarse bucket (often 100 µs) as a side-channel mitigation, which is too blunt to profile a sub-millisecond compute pass.
4. **Passes you actually want to isolate.** Decide up front which passes get a begin/end pair — a scatter pass, a cull pass, each render batch — because the query-set capacity is fixed at creation and every pass consumes two slots.
5. **A staging buffer strategy.** Reading timestamps back requires a `MAP_READ` buffer, and mapping stalls if you await it on the same buffer every frame; a small ring of staging buffers keeps readback off the critical path.

## API and feature reference

The fields and constraints below govern every timestamp buffer and query set. The capacity and usage flags are the constraints that bite first.

| Field / rule | Value | Why it matters for frame profiling |
| --- | --- | --- |
| Feature name | `'timestamp-query'` | Must appear in `adapter.features` and be passed to `requiredFeatures`; absent it, `createQuerySet({type:'timestamp'})` throws. |
| `GPUQuerySet.type` | `'timestamp'` \| `'occlusion'` | Use `'timestamp'` for pass timing; `'occlusion'` counts fragments and is unrelated here. |
| `GPUQuerySet.count` | `2 × passes` (≤ 4096) | Each pass needs a begin and an end slot; size the set to the passes you profile, not per frame. |
| `timestampWrites` | `{querySet, beginningOfPassWriteIndex, endOfPassWriteIndex}` | Attached to a compute or render pass descriptor; the GPU stamps those slots at pass boundaries. |
| `GPUCommandEncoder.writeTimestamp` | encoder-level, feature-gated | Writes one stamp between passes; gated behind `timestamp-query` and not universally shipped — prefer `timestampWrites`. |
| Resolve buffer usage | `QUERY_RESOLVE \| COPY_SRC` | `resolveQuerySet` writes here; `COPY_SRC` stages it to a mappable buffer. |
| Staging buffer usage | `COPY_DST \| MAP_READ` | The only buffer you may `mapAsync`; a `QUERY_RESOLVE` buffer cannot be mapped directly. |
| Timestamp value | `BigUint64`, nanoseconds | Each slot is 8 bytes; resolved values are absolute nanosecond counters, differenced into durations. |
| Resolution | ns, may be quantized | Without cross-origin isolation the low bits are zeroed; deltas can read as 0 for short passes. |

For authoritative wording on query sets, `resolveQuerySet`, and the isolation requirement, consult the [W3C WebGPU specification](https://www.w3.org/TR/webgpu/) and the [MDN GPUQuerySet reference](https://developer.mozilla.org/en-US/docs/Web/API/GPUQuerySet).

## Implementation walkthrough

The flow is five moves: create the query set, attach `timestampWrites` to each pass, resolve the raw counters into a buffer, copy that buffer to a mappable staging buffer, then map and difference. Everything after `submit` runs asynchronously, off the frame's critical path.

### Step 1 — Create the query set and its buffers once

Allocate the query set and both buffers at startup, sized to the worst case. A query set is cheap but not free to recreate, and mid-frame `createBuffer` fragments VRAM — the same allocator-churn trap covered in the aggregation work. Two slots per pass; here, three passes means a count of six.

```typescript
const PASS_COUNT = 3;               // scatter, cull, render
const QUERY_COUNT = PASS_COUNT * 2; // one begin + one end per pass

const querySet = device.createQuerySet({
  type: "timestamp",
  count: QUERY_COUNT,
});

// resolveQuerySet writes 8 bytes per query here.
const resolveBuffer = device.createBuffer({
  size: QUERY_COUNT * 8,
  usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
});

// The only buffer we may mapAsync; a QUERY_RESOLVE buffer cannot be mapped.
const readbackBuffer = device.createBuffer({
  size: QUERY_COUNT * 8,
  usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
});
```

Keeping the query set independent of point count is deliberate: profiling overhead must not scale with the ten-million-point payload, or the instrument distorts the measurement.

### Step 2 — Attach timestampWrites to each pass

The modern, portable way to stamp a pass is the `timestampWrites` descriptor on `beginComputePass` and `beginRenderPass`. It names the query set and the two slot indices to write at the pass's start and end. The GPU fills them as it crosses those boundaries — no per-draw instrumentation, no shader changes.

```typescript
function recordFrame(): void {
  const encoder = device.createCommandEncoder();

  // Pass 0 → slots 0,1. The spatial scatter/aggregation pass.
  const scatter = encoder.beginComputePass({
    timestampWrites: { querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
  });
  scatter.setPipeline(scatterPipeline);
  scatter.setBindGroup(0, scatterBindGroup);
  scatter.dispatchWorkgroups(Math.ceil(pointCount / 256));
  scatter.end();

  // Pass 1 → slots 2,3. Viewport culling of vector tiles.
  const cull = encoder.beginComputePass({
    timestampWrites: { querySet, beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3 },
  });
  cull.setPipeline(cullPipeline);
  cull.setBindGroup(0, cullBindGroup);
  cull.dispatchWorkgroups(Math.ceil(tileCount / 64));
  cull.end();

  // Pass 2 → slots 4,5. The map render pass.
  const render = encoder.beginRenderPass({
    colorAttachments: [colorAttachment],
    timestampWrites: { querySet, beginningOfPassWriteIndex: 4, endOfPassWriteIndex: 5 },
  });
  render.setPipeline(renderPipeline);
  render.setBindGroup(0, renderBindGroup);
  render.draw(vertexCount);
  render.end();

  resolveAndSubmit(encoder);
}
```

Each pass carries its own begin/end pair, so the deltas isolate exactly that pass — the scatter's atomic contention, the cull's branch divergence, the render's fill cost — instead of one opaque frame total. This per-pass attribution is the whole point: it is what lets you decide whether to spend effort on [workgroup occupancy for spatial kernels](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/workgroup-occupancy-optimization-for-spatial-kernels/) or on the render side.

### Step 3 — Resolve the query set into a buffer

`resolveQuerySet` is a command, recorded on the same encoder after the passes end. It copies the raw counters out of the opaque query set into your `QUERY_RESOLVE` buffer, then a `copyBufferToBuffer` stages them into the mappable readback buffer. Both are queue operations, so they run in submission order after the passes they measure.

```typescript
function resolveAndSubmit(encoder: GPUCommandEncoder): void {
  // Move counters out of the opaque query set into a readable buffer.
  encoder.resolveQuerySet(querySet, 0, QUERY_COUNT, resolveBuffer, 0);

  // Only mappable buffers can be read on the CPU; stage the resolved bytes across.
  // Guard the copy: mapAsync leaves the buffer unmappable until unmap() completes.
  if (readbackBuffer.mapState === "unmapped") {
    encoder.copyBufferToBuffer(resolveBuffer, 0, readbackBuffer, 0, QUERY_COUNT * 8);
  }

  device.queue.submit([encoder.finish()]);
  readTimestamps(); // async; does not block this frame
}
```

The `mapState` guard matters: if the previous frame's `mapAsync` has not resolved, the readback buffer is still mapped and the copy would raise a validation error. Skipping a frame's readback is harmless — a profiler samples, it does not need every frame.

### Step 4 — Map, difference, and derive per-pass milliseconds

After submission, `mapAsync` resolves once the GPU has drained past the copy. Read the mapped range as a `BigUint64Array`, subtract each pass's begin from its end, and convert nanoseconds to milliseconds. Because the values are absolute counters, only the *difference* is meaningful; the counters' origin is arbitrary and may reset.

```typescript
interface PassTimings {
  scatterMs: number;
  cullMs: number;
  renderMs: number;
}

async function readTimestamps(): Promise<void> {
  if (readbackBuffer.mapState !== "unmapped") return; // still in flight
  await readbackBuffer.mapAsync(GPUMapMode.READ);

  const ns = new BigUint64Array(readbackBuffer.getMappedRange().slice(0));
  readbackBuffer.unmap(); // release immediately so the next frame can copy

  const toMs = (end: bigint, begin: bigint): number => Number(end - begin) / 1e6;
  const timings: PassTimings = {
    scatterMs: toMs(ns[1], ns[0]),
    cullMs: toMs(ns[3], ns[2]),
    renderMs: toMs(ns[5], ns[4]),
  };
  updateBudgetOverlay(timings);
}
```

Calling `.slice(0)` copies the mapped bytes before `unmap` invalidates the view — reading the `BigUint64Array` after `unmap` throws. Unmapping immediately is what lets Step 3's guard copy into the same buffer next frame without a growing ring.

### Step 5 — Overlay a live frame budget

Per-pass milliseconds are only actionable against a budget. At 60 fps the whole frame must fit inside 16.7 ms; subtract vsync and compositor overhead and the GPU budget is closer to 14 ms. Draw each pass as a segment of a stacked bar against that ceiling so a regression is visible the instant a pass crosses its share.

```typescript
const FRAME_BUDGET_MS = 14.0; // GPU share of a 60 fps frame after compositor overhead

function updateBudgetOverlay(t: PassTimings): void {
  const total = t.scatterMs + t.cullMs + t.renderMs;
  const overBudget = total > FRAME_BUDGET_MS;
  const pct = (ms: number): string => `${((ms / FRAME_BUDGET_MS) * 100).toFixed(0)}%`;

  overlay.render([
    { label: "scatter", width: pct(t.scatterMs), color: "coral" },
    { label: "cull", width: pct(t.cullMs), color: "gold" },
    { label: "render", width: pct(t.renderMs), color: "violet" },
  ], { total, overBudget }); // flag red when the stack exceeds 100% of the budget
}
```

Because the readback trails the frame it measured by one or two frames, the overlay shows a rolling recent history rather than the in-flight frame — which is exactly what you want when hunting an intermittent spike triggered by a pan or a zoom.

## Memory and performance implications

The instrument's footprint is tiny and fixed: a six-query set plus two 48-byte buffers, independent of the ten-million-point payload flowing through the passes. That invariance is the design rule — profiling cost must never scale with data, or the measurement drifts as the dataset grows. The real cost is the readback latency, not bytes: `mapAsync` completes only after the GPU drains past the `copyBufferToBuffer`, so the timings you read describe a frame one to three submissions in the past. Sampling every frame is unnecessary and, if you `await` on the render-blocking path, actively harmful; sample every few frames and keep the map off the critical path.

Timestamp writes themselves add a small, real overhead — the GPU flushes to record the counter at each boundary, which lightly serializes adjacent passes. On most spatial workloads this is under a few percent and constant, so relative comparisons between passes stay valid, but absolute numbers run slightly pessimistic. Profile in a build you can toggle off, and never ship the readback loop enabled by default. The one place the overhead distorts conclusions is a chain of very short passes: stamping around a 20 µs pass can cost as much as the pass, so coarsen the granularity — one pair around a group of tiny dispatches — rather than instrumenting each. Tuning the passes the timings expose, especially the compute side, is the work of [workgroup occupancy optimization for spatial kernels](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/workgroup-occupancy-optimization-for-spatial-kernels/), and the render side often traces back to VRAM pressure covered in [VRAM budget management across tile zoom levels](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/vram-budget-management-across-tile-zoom-levels/).

## Failure modes and diagnostics

- **Feature not supported.** `device.createQuerySet({type:"timestamp"})` throws `OperationError` when `'timestamp-query'` was not in `requiredFeatures`, or the whole device request rejects when the adapter lacks the feature. Detection: the throw fires synchronously at query-set creation, or `requestDevice` rejects. Fix: check `adapter.features.has("timestamp-query")` before requesting and only pass it when present, then fall back to `performance.now()` CPU timing — the guard pattern is in [feature-detecting timestamp-query support](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/feature-detecting-timestamp-query-support/).
- **Quantized to zero (coarse timestamp period).** Outside a cross-origin-isolated context, browsers zero the low bits of the counter as a side-channel defense, so a sub-100 µs pass differences to exactly `0n`. Detection: short passes read as 0 ms while long ones look plausible. Fix: serve the document with `COOP`/`COEP` headers to earn fine resolution, or coarsen instrumentation so each measured span is well above the quantization bucket.
- **Disjoint / non-monotonic timestamps.** The spec permits a counter to be invalid across a GPU clock or power-state change, so `end - begin` can be negative or absurdly large. Detection: a duration that is negative or spikes into seconds for one sample. Fix: discard any delta that is negative or exceeds a sane ceiling (say 100 ms) and keep the last valid sample; never divide by or accumulate a disjoint value.
- **Validation error on resolve or map.** Resolving into a buffer without `QUERY_RESOLVE`, or `mapAsync` on a buffer lacking `MAP_READ` (or one still mapped from last frame), raises `GPUValidationError`. Detection: a synchronous validation error at `resolveQuerySet` or `mapAsync`. Fix: give the resolve buffer `QUERY_RESOLVE | COPY_SRC`, the staging buffer `COPY_DST | MAP_READ`, and gate the copy on `mapState === "unmapped"` as in Step 3.
- **Reading after unmap.** Touching the `BigUint64Array` after `unmap()` throws because the backing memory is detached. Detection: `TypeError` on array access right after unmapping. Fix: copy the mapped range with `.slice(0)` before `unmap`, then read from the copy (Step 4).

## Continue in this section

- [Measuring Compute Pass Duration with Timestamp Query](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/frame-profiling-with-timestamp-queries/measuring-compute-pass-duration-with-timestamp-query/) — a complete, runnable reference that times a single spatial compute pass end to end, from query set to a stable millisecond reading.
- [Finding Render Pass Bottlenecks with GPU Timestamps](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/frame-profiling-with-timestamp-queries/finding-render-pass-bottlenecks-with-gpu-timestamps/) — attributing frame time across multiple render passes and draw batches to locate the fill-bound or overdraw-bound stage of a map.

## Related

- [Performance Tuning & Profiling for WebGPU Spatial Pipelines](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/) — the wider tuning workflow that these timings feed every decision in.
- [Workgroup Occupancy Optimization for Spatial Kernels](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/workgroup-occupancy-optimization-for-spatial-kernels/) — where a compute pass the timestamps flag as hot gets tuned.
- [VRAM Budget Management Across Tile Zoom Levels](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/vram-budget-management-across-tile-zoom-levels/) — the memory pressure that often explains a render pass gone slow.
- [Feature-Detecting timestamp-query Support](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/feature-detecting-timestamp-query-support/) — guarding for the feature and degrading to CPU timing when it is absent.
- [WebGPU Device Initialization for GIS Workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/) — where `timestamp-query` must be requested for any of this to work.

Up: [Performance Tuning & Profiling for WebGPU Spatial Pipelines](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/)
