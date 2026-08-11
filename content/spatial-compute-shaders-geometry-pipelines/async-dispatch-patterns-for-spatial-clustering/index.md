---
title: "Async Dispatch Patterns for Spatial Clustering in WebGPU"
description: "Non-blocking WebGPU compute dispatch for spatial clustering: queue submission, onSubmittedWorkDone chaining, buffer state transitions, and device-lost recovery."
slug: async-dispatch-patterns-for-spatial-clustering
type: guide
breadcrumb: "Async Dispatch for Clustering"
datePublished: 2025-09-19
dateModified: 2026-06-26
---

# Async Dispatch Patterns for Spatial Clustering in WebGPU

Clustering a few hundred thousand features per frame is the moment most browser GIS pipelines fall apart: the moment the application calls `device.queue.submit()` and then synchronously waits — or worse, maps a result buffer on the same tick — the main thread stalls, input handling backs up, and the map visibly hitches as the user pans. The concrete scenario this guide addresses is a viewport that streams new tiles on every camera move, where each tile must be filtered, binned, and reduced to cluster centroids on the GPU while the render loop keeps painting at 60fps. The solution is an asynchronous submission graph: record a chain of compute passes, submit once, and resolve completion through `queue.onSubmittedWorkDone()` so the main thread never blocks on the GPU. This article takes one stage of the [spatial compute shaders and geometry pipelines](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/) architecture — the asynchronous orchestration around clustering — to production depth.

<svg viewBox="0 0 760 540" role="img" aria-labelledby="adp-seq-t adp-seq-d" xmlns="http://www.w3.org/2000/svg" style="max-width:720px;margin:1.5rem auto;font-family:inherit">
  <title id="adp-seq-t">Asynchronous clustering dispatch sequence across the main thread, encoder, queue, and GPU</title>
  <desc id="adp-seq-d">A sequence diagram with four lifelines: the JS main thread, the GPUCommandEncoder, the GPUQueue, and GPU compute. The main thread records the filter, bin, and reduce passes into one command buffer, calls queue.submit which returns immediately, then awaits queue.onSubmittedWorkDone without blocking. During that wait the rAF tick keeps the main thread free for input, layout, and paint. The queue schedules and executes the passes on the GPU; when they complete the queue resolves the promise back to the main thread, which binds the centroid buffer on the next frame.</desc>
  <defs>
    <marker id="adp-arr" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="760" height="540" fill="var(--canvas,#fbf8f2)"/>
  <!-- lifeline heads -->
  <g font-size="12.5" font-weight="600" text-anchor="middle">
    <g><rect x="22" y="18" width="146" height="42" rx="5" fill="var(--teal,#156a73)" fill-opacity="0.16" stroke="var(--teal,#156a73)" stroke-width="1.6"/><text x="95" y="44" fill="currentColor">JS main thread</text></g>
    <g><rect x="212" y="18" width="146" height="42" rx="5" fill="var(--moss,#4b8b6a)" fill-opacity="0.16" stroke="var(--moss,#4b8b6a)" stroke-width="1.6"/><text x="285" y="38" fill="currentColor">GPU</text><text x="285" y="53" fill="currentColor">CommandEncoder</text></g>
    <g><rect x="402" y="18" width="146" height="42" rx="5" fill="var(--coral,#e0644d)" fill-opacity="0.16" stroke="var(--coral,#e0644d)" stroke-width="1.6"/><text x="475" y="44" fill="currentColor">GPUQueue</text></g>
    <g><rect x="600" y="18" width="150" height="42" rx="5" fill="var(--violet,#6a4a9c)" fill-opacity="0.16" stroke="var(--violet,#6a4a9c)" stroke-width="1.6"/><text x="675" y="44" fill="currentColor">GPU compute</text></g>
  </g>
  <!-- lifelines -->
  <g stroke="currentColor" stroke-width="1" stroke-dasharray="3 4" opacity="0.45">
    <line x1="95" y1="60" x2="95" y2="522"/>
    <line x1="285" y1="60" x2="285" y2="522"/>
    <line x1="475" y1="60" x2="475" y2="522"/>
    <line x1="675" y1="60" x2="675" y2="522"/>
  </g>
  <!-- GPU activation bar -->
  <rect x="671" y="345" width="8" height="75" rx="2" fill="var(--violet,#6a4a9c)" fill-opacity="0.3" stroke="var(--violet,#6a4a9c)" stroke-width="1.2"/>
  <g font-size="11.5" fill="currentColor" text-anchor="middle">
    <!-- m1 record -->
    <line x1="95" y1="92" x2="283" y2="92" stroke="currentColor" stroke-width="1.6" marker-end="url(#adp-arr)"/>
    <text x="190" y="85">record filter · bin · reduce</text>
    <!-- m2 finish (return) -->
    <line x1="285" y1="132" x2="97" y2="132" stroke="currentColor" stroke-width="1.4" stroke-dasharray="5 4" marker-end="url(#adp-arr)"/>
    <text x="191" y="125" opacity="0.85">finish() → commandBuffer</text>
    <!-- m3 submit -->
    <line x1="95" y1="180" x2="473" y2="180" stroke="currentColor" stroke-width="1.6" marker-end="url(#adp-arr)"/>
    <text x="284" y="173">submit([commandBuffer])</text>
    <text x="284" y="195" font-size="10" opacity="0.7">returns immediately — never awaited</text>
    <!-- m4 onSubmittedWorkDone -->
    <line x1="95" y1="226" x2="473" y2="226" stroke="currentColor" stroke-width="1.6" marker-end="url(#adp-arr)"/>
    <text x="284" y="219">await onSubmittedWorkDone()</text>
  </g>
  <!-- note on JS: rAF free -->
  <g>
    <rect x="22" y="250" width="262" height="48" rx="5" fill="currentColor" fill-opacity="0.05" stroke="currentColor" stroke-width="1" stroke-dasharray="4 3"/>
    <text x="153" y="270" font-size="11" fill="currentColor" text-anchor="middle" font-weight="600">rAF tick — main thread stays free</text>
    <text x="153" y="287" font-size="10.5" fill="currentColor" text-anchor="middle" opacity="0.8">input · layout · paint keep running</text>
  </g>
  <g font-size="11.5" fill="currentColor" text-anchor="middle">
    <!-- m5 schedule -->
    <line x1="475" y1="345" x2="667" y2="345" stroke="currentColor" stroke-width="1.6" marker-end="url(#adp-arr)"/>
    <text x="575" y="338">schedule + execute</text>
    <!-- m6 complete (return) -->
    <line x1="671" y1="420" x2="477" y2="420" stroke="currentColor" stroke-width="1.4" stroke-dasharray="5 4" marker-end="url(#adp-arr)"/>
    <text x="575" y="413" opacity="0.85">passes complete</text>
    <!-- m7 resolve (return) -->
    <line x1="473" y1="458" x2="97" y2="458" stroke="currentColor" stroke-width="1.4" stroke-dasharray="5 4" marker-end="url(#adp-arr)"/>
    <text x="284" y="451" opacity="0.85">promise resolves (seq N)</text>
  </g>
  <!-- note on JS: next frame binds -->
  <g>
    <rect x="22" y="478" width="262" height="38" rx="5" fill="currentColor" fill-opacity="0.05" stroke="currentColor" stroke-width="1" stroke-dasharray="4 3"/>
    <text x="153" y="502" font-size="11" fill="currentColor" text-anchor="middle">next frame binds the centroid buffer</text>
  </g>
</svg>

## Prerequisites

This guide assumes working familiarity with the following before you attempt an asynchronous clustering pipeline:

1. **A valid `GPUDevice`.** Adapter negotiation, feature checks, and limit inspection are handled upstream during [WebGPU device initialization for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/); this article assumes a device and `device.queue` are already in hand.
2. **The distinction between compute and render work.** Async dispatch only pays off when you understand why compute passes execute independently of draw calls — covered in the [compute versus render pipeline fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) reference.
3. **Storage-buffer alignment.** Coordinate payloads must satisfy WGSL's 16-byte rules described in [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/), or the binning pass will read garbage at tile boundaries.
4. **Browser support.** WebGPU ships in Chrome/Edge 113+ and recent Firefox and Safari 18+; environments without it need a graceful path through [browser support and fallback routing strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/).
5. **Data format assumptions.** Geometry arrives as packed Structure-of-Arrays buffers (`Float32Array` coordinate pairs, `Uint32Array` attribute masks), typically prepared by a Python backend and uploaded with `device.queue.writeBuffer()`.

## Dispatch and Synchronization API Reference

The asynchronous behavior of a clustering pipeline is governed by a small set of queue and pass APIs. The table below summarizes the fields and methods that determine whether a submission blocks the main thread.

| API surface | Purpose in clustering | Spatial-workload notes |
| --- | --- | --- |
| `device.queue.submit(buffers)` | Hands recorded command buffers to the GPU | Fire-and-forget — returns immediately; never `await` it directly |
| `queue.onSubmittedWorkDone()` | Resolves when all prior submissions finish | Use to gate the next tile batch, not to block the render loop |
| `GPUBuffer.mapAsync(mode)` | Maps a readback buffer for CPU access | Only resolves after the copy completes; map a dedicated `MAP_READ` buffer, never a `STORAGE` buffer in flight |
| `GPUComputePassEncoder.dispatchWorkgroups(x, y, z)` | Launches one binning or reduce stage | `x = ceil(featureCount / workgroup_size)`; cap at `maxComputeWorkgroupsPerDimension` |
| `GPUComputePassDescriptor.timestampWrites` | Records GPU-side stage timings | Pair with `GPUQuerySet` of type `"timestamp"` to attribute stalls to a stage |
| `GPUBufferUsage.STORAGE \| COPY_SRC` | Lets a buffer be both written and copied out | Declare both at creation to avoid implicit transitions mid-frame |
| `device.limits.maxComputeWorkgroupsPerDimension` | Hardware dispatch ceiling | At ~65,535 on most drivers, split very large tiles into multiple dispatches |
| `device.limits.maxStorageBufferBindingSize` | Largest bindable storage range | Caps how many features one pass can address; tile accordingly |

## Implementation Walkthrough

### Step 1 — A reusable submission context

Rather than recreating an encoder per pass, wrap `device.createCommandEncoder()` in a context that tracks a monotonically increasing sequence value. The sequence number lets you correlate a resolved `onSubmittedWorkDone()` promise with the specific tile batch it belongs to, which matters when the camera moves faster than the GPU drains.

```typescript
interface DispatchContext {
  encoder: GPUCommandEncoder;
  seq: number;
}

class ClusterDispatcher {
  private seq = 0;

  constructor(private device: GPUDevice) {}

  begin(): DispatchContext {
    // A fresh encoder per frame batch keeps command buffers small and
    // avoids retaining stale bind groups from a panned-away tile.
    return { encoder: this.device.createCommandEncoder(), seq: ++this.seq };
  }

  async submit(ctx: DispatchContext): Promise<number> {
    this.device.queue.submit([ctx.encoder.finish()]);
    // Resolve when *this* batch is done without blocking the main thread:
    // the await happens off the render loop's critical path.
    await this.device.queue.onSubmittedWorkDone();
    return ctx.seq;
  }
}
```

### Step 2 — Chaining filter, bin, and reduce into one submission

The whole point of async dispatch is to record the entire clustering chain into a single command buffer so the GPU schedules it without per-stage round trips. The filter stage reuses [geometry filtering with WGSL compute shaders](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/) to compact valid features; the reduce stage feeds [spatial aggregation in GPU memory](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/) to produce centroids.

```typescript
function recordClusterPasses(
  ctx: DispatchContext,
  pipelines: { filter: GPUComputePipeline; bin: GPUComputePipeline; reduce: GPUComputePipeline },
  binds: { filter: GPUBindGroup; bin: GPUBindGroup; reduce: GPUBindGroup },
  featureCount: number,
  gridRows: number,
): void {
  const WG = 256;
  const groups = Math.ceil(featureCount / WG);

  const pass = ctx.encoder.beginComputePass({ label: `cluster-${ctx.seq}` });

  // Pass 1: spatial + attribute predicate, atomic compaction of survivors.
  pass.setPipeline(pipelines.filter);
  pass.setBindGroup(0, binds.filter);
  pass.dispatchWorkgroups(groups);

  // Pass 2: scatter survivors into grid bins via atomicAdd on sums/counts.
  pass.setPipeline(pipelines.bin);
  pass.setBindGroup(0, binds.bin);
  pass.dispatchWorkgroups(groups);

  // Pass 3: normalize bin sums to centroids — one workgroup per bin row.
  pass.setPipeline(pipelines.reduce);
  pass.setBindGroup(0, binds.reduce);
  pass.dispatchWorkgroups(gridRows);

  pass.end();
}
```

Recording all three stages inside a single `beginComputePass()`/`end()` block keeps them in one pipeline barrier scope: the driver orders the dispatches as recorded, so the filter's compacted index buffer is visible to the binning stage without an explicit fence. Only split into separate passes when a stage needs a different bind-group layout that cannot coexist in one pass.

### Step 3 — Non-blocking readback of the surviving-feature count

The main thread usually needs the surviving-feature count to size the next frame's draw call. Read it back through a dedicated mappable buffer so the in-flight `STORAGE` buffer is never stalled by a CPU map.

```typescript
async function readClusterCount(
  device: GPUDevice,
  countBuffer: GPUBuffer,   // STORAGE | COPY_SRC, holds the atomic counter
  readBuffer: GPUBuffer,    // MAP_READ | COPY_DST, 4 bytes
): Promise<number> {
  const enc = device.createCommandEncoder();
  enc.copyBufferToBuffer(countBuffer, 0, readBuffer, 0, 4);
  device.queue.submit([enc.finish()]);

  // mapAsync resolves on a later tick; awaiting here never blocks paint
  // because the render loop already consumed last frame's centroids.
  await readBuffer.mapAsync(GPUMapMode.READ);
  const count = new Uint32Array(readBuffer.getMappedRange())[0];
  readBuffer.unmap();
  return count;
}
```

### Step 4 — Driving it from the frame loop

The orchestration glue submits the current tile batch and uses the resolved sequence number to discard results from tiles the user has already panned past — the freshest-wins rule that keeps a fast-panning map responsive.

```typescript
let latestSeq = 0;

function frame(dispatcher: ClusterDispatcher, scene: SceneState): void {
  const ctx = dispatcher.begin();
  recordClusterPasses(ctx, scene.pipelines, scene.binds, scene.featureCount, scene.gridRows);

  dispatcher.submit(ctx).then((seq) => {
    if (seq < latestSeq) return;     // stale batch — newer tiles superseded it
    latestSeq = seq;
    scene.markClustersReady(seq);    // next rAF binds the centroid buffer
  });

  requestAnimationFrame(() => frame(dispatcher, scene));
}
```

Backend teams can pre-partition datasets into spatial tiles and upload them as `GPUBuffer` chunks with `copyBufferToBuffer()` to minimize transfer overhead during dispatch. When integrating with GeoPandas or Dask, pad tile boundaries by a margin equal to the maximum clustering radius so features near an edge are not split across two bins. Dispatch tuning for the individual stages — workgroup occupancy, indirect dispatch, timestamp profiling — is covered separately in [optimization flags for compute dispatches](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/optimization-flags-for-compute-dispatches/).

<svg viewBox="0 0 820 392" role="img" aria-labelledby="adp-buf-t adp-buf-d" xmlns="http://www.w3.org/2000/svg" style="max-width:780px;margin:1.5rem auto;font-family:inherit">
  <title id="adp-buf-t">Buffer usage state transitions across the filter, bin, and reduce chain</title>
  <desc id="adp-buf-d">A swimlane grid with three recorded compute passes — filter, bin, reduce — as columns, followed by a submit and gate column. Three buffer rows show how each buffer's usage changes per stage. The index buffer is STORAGE write in the filter pass then STORAGE read in the bin pass. The bin sums buffer is STORAGE write in the bin pass then STORAGE read in the reduce pass; these handoffs are visible within one compute pass without an explicit fence. The atomic count buffer is STORAGE plus COPY_SRC in the filter pass, then after queue.submit and onSubmittedWorkDone resolve, it is copied into a separate MAP_READ buffer for non-blocking readback. A dashed vertical gate after the reduce pass marks where onSubmittedWorkDone gates the next batch.</desc>
  <defs>
    <marker id="adp-barr" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="820" height="392" fill="var(--canvas,#fbf8f2)"/>
  <!-- column headers -->
  <g font-size="12.5" font-weight="600" text-anchor="middle">
    <g><rect x="152" y="36" width="166" height="34" rx="5" fill="var(--teal,#156a73)" fill-opacity="0.16" stroke="var(--teal,#156a73)" stroke-width="1.5"/><text x="235" y="58" fill="currentColor">filter pass</text></g>
    <g><rect x="322" y="36" width="166" height="34" rx="5" fill="var(--moss,#4b8b6a)" fill-opacity="0.16" stroke="var(--moss,#4b8b6a)" stroke-width="1.5"/><text x="405" y="58" fill="currentColor">bin pass</text></g>
    <g><rect x="492" y="36" width="166" height="34" rx="5" fill="var(--coral,#e0644d)" fill-opacity="0.16" stroke="var(--coral,#e0644d)" stroke-width="1.5"/><text x="575" y="58" fill="currentColor">reduce pass</text></g>
    <g><rect x="662" y="36" width="148" height="34" rx="5" fill="var(--violet,#6a4a9c)" fill-opacity="0.16" stroke="var(--violet,#6a4a9c)" stroke-width="1.5"/><text x="736" y="58" fill="currentColor">submit + gate</text></g>
  </g>
  <text x="152" y="29" font-size="10.5" fill="currentColor" text-anchor="start" opacity="0.7">one beginComputePass() … end()</text>
  <!-- row labels -->
  <g font-size="11.5" font-weight="600" fill="currentColor" text-anchor="start">
    <text x="12" y="116">index buffer</text>
    <text x="12" y="178">bin sums buffer</text>
    <text x="12" y="234">count buffer</text>
    <text x="12" y="248" font-size="9.5" opacity="0.7">(atomic counter)</text>
  </g>
  <!-- gate divider -->
  <line x1="660" y1="80" x2="660" y2="300" stroke="currentColor" stroke-width="1.4" stroke-dasharray="5 4" opacity="0.6"/>
  <text x="660" y="320" font-size="10.5" fill="currentColor" text-anchor="middle" opacity="0.85">onSubmittedWorkDone() gates the next batch</text>
  <!-- ROW 1: index buffer -->
  <g font-size="11" text-anchor="middle">
    <g><rect x="165" y="88" width="140" height="48" rx="5" fill="var(--coral,#e0644d)" fill-opacity="0.16" stroke="var(--coral,#e0644d)" stroke-width="1.5"/><text x="235" y="110" fill="currentColor" font-weight="600">STORAGE · write</text><text x="235" y="125" fill="currentColor" font-size="9.5" opacity="0.75">compact survivors</text></g>
    <g><rect x="335" y="88" width="140" height="48" rx="5" fill="var(--teal,#156a73)" fill-opacity="0.16" stroke="var(--teal,#156a73)" stroke-width="1.5"/><text x="405" y="110" fill="currentColor" font-weight="600">STORAGE · read</text><text x="405" y="125" fill="currentColor" font-size="9.5" opacity="0.75">scatter into bins</text></g>
    <rect x="505" y="88" width="140" height="48" rx="5" fill="currentColor" fill-opacity="0.04" stroke="currentColor" stroke-width="1" stroke-dasharray="4 3"/><text x="575" y="116" fill="currentColor" opacity="0.55">idle</text>
    <line x1="307" y1="112" x2="333" y2="112" stroke="currentColor" stroke-width="1.5" marker-end="url(#adp-barr)"/>
  </g>
  <!-- ROW 2: bin sums buffer -->
  <g font-size="11" text-anchor="middle">
    <rect x="165" y="150" width="140" height="48" rx="5" fill="currentColor" fill-opacity="0.04" stroke="currentColor" stroke-width="1" stroke-dasharray="4 3"/><text x="235" y="178" fill="currentColor" opacity="0.55">idle</text>
    <g><rect x="335" y="150" width="140" height="48" rx="5" fill="var(--coral,#e0644d)" fill-opacity="0.16" stroke="var(--coral,#e0644d)" stroke-width="1.5"/><text x="405" y="172" fill="currentColor" font-weight="600">STORAGE · write</text><text x="405" y="187" fill="currentColor" font-size="9.5" opacity="0.75">atomicAdd sums</text></g>
    <g><rect x="505" y="150" width="140" height="48" rx="5" fill="var(--teal,#156a73)" fill-opacity="0.16" stroke="var(--teal,#156a73)" stroke-width="1.5"/><text x="575" y="172" fill="currentColor" font-weight="600">STORAGE · read</text><text x="575" y="187" fill="currentColor" font-size="9.5" opacity="0.75">normalize centroids</text></g>
    <line x1="477" y1="174" x2="503" y2="174" stroke="currentColor" stroke-width="1.5" marker-end="url(#adp-barr)"/>
  </g>
  <!-- ROW 3: count buffer -->
  <g font-size="11" text-anchor="middle">
    <g><rect x="165" y="212" width="140" height="48" rx="5" fill="var(--coral,#e0644d)" fill-opacity="0.16" stroke="var(--coral,#e0644d)" stroke-width="1.5"/><text x="235" y="234" fill="currentColor" font-weight="600">STORAGE | COPY_SRC</text><text x="235" y="249" fill="currentColor" font-size="9.5" opacity="0.75">survivor count</text></g>
    <g><rect x="668" y="212" width="136" height="48" rx="5" fill="var(--violet,#6a4a9c)" fill-opacity="0.16" stroke="var(--violet,#6a4a9c)" stroke-width="1.5"/><text x="736" y="234" fill="currentColor" font-weight="600">MAP_READ buffer</text><text x="736" y="249" fill="currentColor" font-size="9.5" opacity="0.75">mapAsync → CPU</text></g>
    <line x1="307" y1="236" x2="666" y2="236" stroke="currentColor" stroke-width="1.5" stroke-dasharray="5 4" marker-end="url(#adp-barr)"/>
    <text x="480" y="229" fill="currentColor" font-size="9.5" opacity="0.8">copyBufferToBuffer() after gate</text>
  </g>
  <!-- legend -->
  <g font-size="10" fill="currentColor">
    <rect x="14" y="356" width="14" height="12" rx="2" fill="var(--coral,#e0644d)" fill-opacity="0.16" stroke="var(--coral,#e0644d)" stroke-width="1.3"/><text x="34" y="366">write</text>
    <rect x="92" y="356" width="14" height="12" rx="2" fill="var(--teal,#156a73)" fill-opacity="0.16" stroke="var(--teal,#156a73)" stroke-width="1.3"/><text x="112" y="366">read</text>
    <rect x="168" y="356" width="14" height="12" rx="2" fill="var(--violet,#6a4a9c)" fill-opacity="0.16" stroke="var(--violet,#6a4a9c)" stroke-width="1.3"/><text x="188" y="366">readback</text>
    <rect x="262" y="356" width="14" height="12" rx="2" fill="currentColor" fill-opacity="0.04" stroke="currentColor" stroke-width="1" stroke-dasharray="3 2"/><text x="282" y="366">idle this stage</text>
  </g>
</svg>

## Memory and Performance Implications

<figure>
<svg viewBox="0 0 701 268" role="img" aria-labelledby="ad-inflight-t ad-inflight-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="ad-inflight-t">Where a frame stalls when the CPU waits on the GPU</title>
  <desc id="ad-inflight-d">Two lanes over three frame slots compare a blocking readback with a pipelined one. In the blocking arrangement the CPU encodes frame N, then waits for the GPU to finish before it can read the cluster result, so the CPU lane sits idle for most of the frame and the GPU lane drains. In the pipelined arrangement the CPU encodes frame N while reading the result of frame N minus two from a ring of readback buffers, so neither lane ever waits: the number is two frames old and the pipeline stays full.</desc>
  <defs>
    <marker id="ad-inflight-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="701" height="268" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">BLOCKING vs PIPELINED READBACK</text>
  <rect x="24" y="38" width="653" height="85" rx="10" fill="none" stroke="currentColor" stroke-width="1.2" opacity="0.28"/>
  <text x="34" y="84" font-size="11.5" font-weight="700" fill="currentColor" opacity="0.85">Blocking</text>
  <rect x="24" y="137" width="653" height="85" rx="10" fill="none" stroke="currentColor" stroke-width="1.2" opacity="0.28"/>
  <text x="34" y="184" font-size="11.5" font-weight="700" fill="currentColor" opacity="0.85">Pipelined</text>
  <rect x="102" y="46" width="169" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="186" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Encode frame N</text>
  <text x="186" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">dispatch clusters</text>
  <rect x="305" y="46" width="169" height="69" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="390" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Wait for the GPU</text>
  <text x="390" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">CPU idle, queue drains</text>
  <rect x="508" y="46" width="169" height="69" rx="10" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="2"/>
  <text x="592" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Read, then encode N+1</text>
  <text x="592" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">a frame has been lost</text>
  <rect x="102" y="145" width="169" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="186" y="170" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Encode frame N</text>
  <text x="186" y="192" text-anchor="middle" font-size="10" fill="var(--ink)">dispatch clusters</text>
  <rect x="305" y="145" width="169" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="390" y="170" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Read frame N−2</text>
  <text x="390" y="192" text-anchor="middle" font-size="10" fill="var(--ink)">from the ring buffer</text>
  <rect x="508" y="145" width="169" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="592" y="170" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Encode frame N+1</text>
  <text x="592" y="192" text-anchor="middle" font-size="10" fill="var(--ink)">no lane ever waits</text>
  <line x1="275" y1="80" x2="299" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#ad-inflight-a)"/>
  <line x1="478" y1="80" x2="502" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#ad-inflight-a)"/>
  <line x1="275" y1="180" x2="299" y2="180" stroke="currentColor" stroke-width="2" marker-end="url(#ad-inflight-a)"/>
  <line x1="478" y1="180" x2="502" y2="180" stroke="currentColor" stroke-width="2" marker-end="url(#ad-inflight-a)"/>
  <text x="24" y="260" font-size="10.5" fill="currentColor" opacity="0.8">Three readback buffers is the usual ring size — one being written, one in flight, one being read.</text>
</svg>
<figcaption>The pipelined arrangement trades freshness for throughput, and for clustering that is almost always the right trade: a cluster centroid that is two frames stale is invisible to the user, while a dropped frame is not.</figcaption>
</figure>

The dominant VRAM cost in an asynchronous clustering pipeline is double-buffering. Because the GPU may still be reading frame N's input while the CPU records frame N+1, the input and output buffers for consecutive batches cannot alias. Budget roughly `2 × (featureCount × strideBytes)` for the in-flight feature buffers plus the grid buffers. For a typical 500k-feature viewport with a 32-byte stride (a `vec4<f32>` coordinate-plus-extent record), that is ~32 MB for feature storage alone, before grid and index buffers — comfortable on discrete GPUs but worth tiling on integrated hardware where `maxStorageBufferBindingSize` is lower.

Workgroup sizing of 256 invocations balances occupancy against register pressure for the scalar predicate work in the filter and bin stages; values that are not multiples of the hardware wavefront (32 on NVIDIA, 64 on AMD) waste lanes. The reduce stage is the inverse: it is bound by atomic contention on bin counters, not by occupancy, so spreading work across more workgroups can *worsen* throughput by increasing contention on hot bins. Profile both stages independently with `timestampWrites` rather than assuming a single workgroup size is optimal across the chain.

CPU/GPU transfer cost is dominated by the per-batch upload, not the readback. The readback in Step 3 moves 4 bytes; the upload moves the full tile. Streaming new geometry through pre-allocated buffers with `copyBufferToBuffer()` avoids per-frame `createBuffer()` calls, which are the most common source of allocator-driven jank in clustering pipelines. Keep buffers aligned to 16 bytes so `vec4<f32>` loads execute as single coalesced transactions; unaligned strides silently double bandwidth on AMD and NVIDIA.

## Failure Modes and Diagnostics

## Deciding how much clustering work belongs in one dispatch

Clustering is unusual among spatial kernels in that the amount of work is not known when the dispatch is recorded: it depends on how many points fall inside the viewport and how they distribute across cells. That makes dispatch sizing a design decision rather than an arithmetic one, and there are three workable answers.

The simplest is to dispatch for the resident point count and let invocations whose points are off-screen return immediately. This wastes lanes but costs nothing to implement, and for datasets where most points are usually visible it is the right answer. The second is to run a cull pass first and dispatch the clustering pass indirectly from the survivor count, which removes the wasted lanes at the cost of an extra pass and an indirect buffer. The third, worth it only for very large datasets, is to persist the cluster assignment across frames and only re-cluster the cells the camera has actually changed — an incremental scheme that is substantially more code and substantially faster when the camera moves slowly.

The middle option is the default worth reaching for. It is a single extra pass, it composes with the culling the renderer already needs, and it makes the clustering cost proportional to what is on screen rather than to what is loaded.

## Cross-frame consistency and the flicker problem

An asynchronous clustering pipeline that reads its results two frames late has a subtle visual consequence: the clusters drawn this frame were computed for a slightly older camera. During a slow pan that is invisible. During a fast zoom it is not — cluster bubbles lag the basemap, then snap, and the effect reads as jitter even though every individual frame is correct.

The fix is not to make the pipeline synchronous. It is to transform the stale result by the delta between the camera it was computed for and the camera being drawn. Storing the view matrix alongside each cluster result and applying the difference in the vertex shader costs one extra uniform and removes the lag entirely, because the cluster positions are then drawn where they would have been had they been computed this frame.

That trick has a limit: it corrects position, not membership. If the zoom changed enough that points should have joined or left a cluster, the correction cannot know. In practice that means holding the previous result during fast motion and re-clustering when the camera settles, which is exactly what a debounce on the camera-change event gives you — and it is worth measuring the settle threshold against real interaction rather than guessing it.

**`GPUValidationError` on submit — buffer usage mismatch.** Recording a `copyBufferToBuffer()` from a buffer created without `COPY_SRC`, or binding a `MAP_READ` buffer as `STORAGE`, raises a validation error at submit time. Wrap the device in `device.pushErrorScope("validation")` around the recording block and `await device.popErrorScope()` after submit to capture the exact offending buffer. Always declare `GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC` together for any buffer you intend to read back.

**`OperationError` on `mapAsync()` — buffer already mapped or destroyed.** Calling `mapAsync()` on a readback buffer that is still mapped from a prior frame, or that was destroyed when a tile was evicted, rejects the promise. Guard the map with `buffer.mapState === "unmapped"` and ensure every `mapAsync()` is paired with `unmap()` before the next batch maps the same buffer; the freshest-wins guard in Step 4 prevents two batches from racing for the same readback buffer.

**Device lost — `GPUDevice.lost` resolves.** A driver reset, a tab backgrounded too long, or a runaway dispatch that exceeds the watchdog timeout causes the device to be lost; every subsequent submit silently no-ops. Subscribe to `device.lost` and rebuild the pipeline by re-running device initialization, then re-upload tile buffers. Treat device loss as a routing decision, not just an error — fall back to a CPU clustering path or a WebGL renderer through [browser support and fallback routing strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/) when re-acquisition fails repeatedly.

**Atomic counter overflow — silent truncation.** When a viewport's surviving-feature count exceeds the capacity of the compacted index buffer, `atomicAdd` keeps incrementing past the array bound and writes are dropped or, worse, clobber adjacent memory. Size the index buffer to the worst-case feature count for the tile, and clamp the write with a bounds check (`if (write_pos < capacity)`) inside the WGSL kernel so overflow degrades to dropped features rather than corruption.

**Frame pacing collapse — over-subscribed queue.** Submitting a new batch every rAF tick without waiting for `onSubmittedWorkDone()` lets command buffers pile up faster than the GPU drains them, growing latency until the map feels unresponsive. Cap concurrent in-flight batches (commonly two) and skip recording a new batch while the previous sequence is unresolved.

## Budgeting the clustering pass against the frame

A clustering pipeline that never stalls can still be too slow, and it is worth setting a budget for the pass rather than discovering its cost by watching the frame rate. A workable rule for an interactive map is that all compute work together should fit in roughly a third of the frame budget — about five milliseconds of a sixteen-millisecond frame — leaving the rest for raster work, browser compositing and the application's own JavaScript.

Within that five milliseconds, clustering usually competes with culling and aggregation, so the realistic allowance for a clustering dispatch is one to two milliseconds. Measured with a timestamp query around the pass, that number tells you directly whether the current dispatch strategy is viable at the current data scale, and it converts a vague sense that the map feels heavy into a specific decision: reduce the resident point count, cull before clustering, or move to an incremental scheme.

The budget is also the right place to hang an automatic degradation. When the measured pass duration exceeds its allowance for several consecutive frames, the cheapest response is to coarsen the cluster grid — fewer cells means fewer atomic operations and fewer output records — and that is a change the user reads as a stylistic choice rather than as a performance failure.

## Deeper Implementation References

This stage links to focused companion pages that take a single sub-problem to copy-pasteable depth:

- [Writing a WGSL Kernel for Point-in-Polygon Clustering](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/async-dispatch-patterns-for-spatial-clustering/writing-a-wgsl-kernel-for-point-in-polygon-clustering/) — ray-casting containment in WGSL with shared-memory vertex caching and `workgroupBarrier()` synchronization, for clustering against irregular administrative boundaries instead of a regular grid.
- [Pipelining Compute Dispatches with Double Buffering](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/async-dispatch-patterns-for-spatial-clustering/pipelining-compute-dispatches-with-double-buffering/) — ping-pong buffer sets so the next frame's clustering overlaps the current frame's readback and render instead of stalling on it.

## Related

- [Spatial Compute Shaders & Geometry Pipelines](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/) — parent reference for the full GPU clustering architecture
- [Geometry Filtering with WGSL Compute Shaders](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/) — the upstream filter stage that compacts features before binning
- [Spatial Aggregation in GPU Memory](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/) — the downstream reduce stage that turns bins into centroids
- [Optimization Flags for Compute Dispatches](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/optimization-flags-for-compute-dispatches/) — workgroup occupancy and timestamp profiling for each stage
- [Memory Alignment for Spatial Data Buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) — the 16-byte rules the binning stage depends on

Up: [Spatial Compute Shaders & Geometry Pipelines](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/)
