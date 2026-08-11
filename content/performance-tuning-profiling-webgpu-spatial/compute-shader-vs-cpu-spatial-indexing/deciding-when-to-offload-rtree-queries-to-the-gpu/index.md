---
title: "Deciding When to Offload R-tree Queries to the GPU"
description: "A runnable model that measures the break-even batch size for offloading spatial R-tree queries from flatbush on the CPU to a WebGPU compute kernel."
slug: deciding-when-to-offload-rtree-queries-to-the-gpu
type: article
breadcrumb: "Offloading R-tree Queries"
datePublished: 2026-07-14
dateModified: 2026-07-14
---

# Deciding When to Offload R-tree Queries to the GPU

The break-even batch size $Q^{*}$ is not a constant you can copy from a blog post — it is a property of your device, your data, and your result size, and it can differ by two orders of magnitude between a phone and a workstation. Guessing it wrong is expensive in both directions: offload too early and you pay upload and readback latency for savings that never materialize; offload too late and a single CPU thread grinds through a query flood that thousands of GPU lanes would have absorbed. The reliable move is to measure $Q^{*}$ on the hardware the code actually runs on, then let the router pick the path from that number. This page gives you a self-contained harness that sweeps batch sizes, times the CPU `flatbush` path and the GPU compute path fairly, and reports the crossover so the offload decision is data, not a hunch.

The model behind the measurement — the fixed upload-and-readback overhead, the per-query costs, and the inequality $Q^{*} = (t_{up} + t_{down}) / (t_{cpu} - t_{gpu})$ — is derived in [compute shader vs CPU spatial indexing](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/compute-shader-vs-cpu-spatial-indexing/). Here we make it concrete and runnable.

## Runnable reference implementation

<figure>
<svg viewBox="0 0 912 278" role="img" aria-labelledby="rt-flatten-t rt-flatten-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="rt-flatten-t">A pointer-based R-tree node flattened for the GPU</title>
  <desc id="rt-flatten-d">Two strips show the same R-tree node. The pointer layout scatters the node across memory: a bounding box of four f32 values, a child pointer of eight bytes, a child count, and a parent pointer, with the children themselves at unrelated addresses. The flattened layout packs the same node into a fixed 32-byte record — four f32 bounds, a u32 first-child index into the same array, a u32 child count, and eight bytes of padding to keep the stride aligned — so a workgroup reads a run of sibling nodes in one coalesced transaction.</desc>
  <defs>
    <marker id="rt-flatten-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="912" height="278" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">BYTE OFFSET</text>
  <text x="127" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">0</text>
  <text x="211" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">4</text>
  <text x="295" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">8</text>
  <text x="379" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">12</text>
  <text x="463" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">16</text>
  <text x="547" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">20</text>
  <text x="631" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">24</text>
  <text x="715" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">28</text>
  <text x="799" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">32</text>
  <text x="883" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">36</text>
  <rect x="127" y="62" width="336" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="295" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">bounds (4 × f32)</text>
  <rect x="463" y="62" width="168" height="52" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="547" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">child ptr</text>
  <rect x="631" y="62" width="84" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="673" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">count</text>
  <rect x="715" y="62" width="168" height="52" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="799" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">parent ptr</text>
  <text x="24" y="80" font-size="12" font-weight="700" fill="currentColor">Pointer layout</text>
  <text x="24" y="97" font-size="10.5" fill="currentColor" opacity="0.8">scattered</text>
  <text x="127" y="138" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">each pointer dereference is an uncoalesced read at an unrelated address</text>
  <rect x="127" y="172" width="336" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="295" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">bounds (4 × f32)</text>
  <rect x="463" y="172" width="84" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="505" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">first</text>
  <rect x="547" y="172" width="84" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="589" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">count</text>
  <rect x="631" y="172" width="168" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="715" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">pad</text>
  <text x="24" y="190" font-size="12" font-weight="700" fill="currentColor">Flattened</text>
  <text x="24" y="207" font-size="10.5" fill="currentColor" opacity="0.8">32 B stride</text>
  <text x="127" y="248" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">siblings are contiguous — one workgroup reads a whole level in a few transactions</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.75">Build the flattened array in breadth-first order so a level is a contiguous range.</text>
</svg>
<figcaption>Flattening is what makes a tree usable on a GPU at all. The traversal logic barely changes; what changes is that following a child index reads memory the wavefront has probably already fetched, instead of jumping somewhere the cache has never seen.</figcaption>
</figure>

The harness builds a `flatbush` R-tree and an equivalent GPU grid over the same feature boxes, then times a batch of range queries on each path across a geometric sweep of batch sizes. The CPU path is timed with `performance.now()` around the tree walk; the GPU path is timed end to end — upload, dispatch, and readback — because that whole span is what the CPU alternative avoids. It returns the smallest batch size at which the GPU total beats the CPU total: your measured $Q^{*}$.

```typescript
import Flatbush from "flatbush";

interface BreakEven { qStar: number | null; samples: { Q: number; cpuMs: number; gpuMs: number }[]; }

// --- CPU baseline: flatbush range queries, timed with the wall clock ---
function timeCpu(index: Flatbush, queries: Float32Array, Q: number): number {
  const t0 = performance.now();
  let sink = 0;
  for (let q = 0; q < Q; q++) {
    const o = q * 4;
    sink += index.search(queries[o], queries[o + 1], queries[o + 2], queries[o + 3]).length;
  }
  const t1 = performance.now();
  if (sink < 0) throw new Error("unreachable");   // defeat dead-code elimination
  return t1 - t0;                                  // ~ Q * t_cpu, single thread
}

// --- GPU path: upload + dispatch + readback, timed end to end ---
async function timeGpu(
  device: GPUDevice, pipeline: GPUComputePipeline,
  queryBuf: GPUBuffer, hitsBuf: GPUBuffer, readback: GPUBuffer,
  bind: GPUBindGroup, queries: Float32Array, Q: number,
): Promise<number> {
  const view = queries.subarray(0, Q * 4);
  const t0 = performance.now();
  device.queue.writeBuffer(queryBuf, 0, view);           // t_up
  const enc = device.createCommandEncoder();
  const pass = enc.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, bind);
  pass.dispatchWorkgroups(Math.ceil(Q / 64));            // one lane per query
  pass.end();
  enc.copyBufferToBuffer(hitsBuf, 0, readback, 0, Q * 4);
  device.queue.submit([enc.finish()]);
  await readback.mapAsync(GPUMapMode.READ);              // t_down: forces completion
  readback.getMappedRange();                             // touch the result
  readback.unmap();
  const t1 = performance.now();
  return t1 - t0;                                        // t_up + dispatch + t_down
}

// --- Sweep batch sizes and find the crossover ---
export async function findBreakEven(
  device: GPUDevice, pipeline: GPUComputePipeline,
  queryBuf: GPUBuffer, hitsBuf: GPUBuffer, readback: GPUBuffer, bind: GPUBindGroup,
  index: Flatbush, queries: Float32Array,
  batchSizes: number[], reps: number,
): Promise<BreakEven> {
  const samples: BreakEven["samples"] = [];
  let qStar: number | null = null;

  // Warm both paths so JIT and pipeline compilation stay out of the medians.
  timeCpu(index, queries, Math.min(1024, queries.length / 4));
  await timeGpu(device, pipeline, queryBuf, hitsBuf, readback, bind, queries, 1024);

  for (const Q of batchSizes) {
    const cpu: number[] = [];
    const gpu: number[] = [];
    for (let r = 0; r < reps; r++) {
      cpu.push(timeCpu(index, queries, Q));
      gpu.push(await timeGpu(device, pipeline, queryBuf, hitsBuf, readback, bind, queries, Q));
    }
    const cpuMs = median(cpu);
    const gpuMs = median(gpu);
    samples.push({ Q, cpuMs, gpuMs });
    if (qStar === null && gpuMs < cpuMs) qStar = Q;       // first Q where offload wins
  }
  return { qStar, samples };
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// --- Build the CPU index and a matching random query set for the sweep ---
export function buildIndexAndQueries(featBoxes: Float32Array, maxQ: number, extent: Float32Array): {
  index: Flatbush; queries: Float32Array;
} {
  const n = featBoxes.length / 4;
  const index = new Flatbush(n);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    index.add(featBoxes[o], featBoxes[o + 1], featBoxes[o + 2], featBoxes[o + 3]);
  }
  index.finish();

  // Random small query boxes across the extent — same set feeds both paths.
  const [minX, minY, maxX, maxY] = extent;
  const w = (maxX - minX) * 0.02, h = (maxY - minY) * 0.02;
  const queries = new Float32Array(maxQ * 4);
  for (let q = 0; q < maxQ; q++) {
    const cx = minX + Math.random() * (maxX - minX);
    const cy = minY + Math.random() * (maxY - minY);
    const o = q * 4;
    queries[o] = cx - w; queries[o + 1] = cy - h;
    queries[o + 2] = cx + w; queries[o + 3] = cy + h;
  }
  return { index, queries };
}
```

Drive it with a geometric sweep so the crossover is bracketed, not stepped past:

```typescript
const { index, queries } = buildIndexAndQueries(featBoxes, 500_000, extent);
// gridPipeline, queryBuf, hitsBuf, readback, and bind come from the grid setup
// in the compute-vs-CPU-indexing reference; the grid queries the same featBoxes.
const result = await findBreakEven(
  device, gridPipeline, queryBuf, hitsBuf, readback, bind,
  index, queries,
  [500, 1_000, 5_000, 10_000, 50_000, 100_000, 250_000, 500_000], // batch sweep
  15,                                                              // reps per size
);
console.log(`break-even Q* = ${result.qStar ?? "GPU never won in range"}`);
```

The WGSL grid-query kernel this drives is the one from the [compute shader vs CPU spatial indexing](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/compute-shader-vs-cpu-spatial-indexing/) reference; reuse it verbatim so the only variable across the sweep is the batch size.

## Parameter reference

<figure>
<svg viewBox="0 0 539 234" role="img" aria-labelledby="rt-params-t rt-params-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="rt-params-t">What each traversal strategy costs on a GPU</title>
  <desc id="rt-params-d">A comparison of three traversal strategies across three properties. A recursive descent has no GPU equivalent because WGSL has no recursion, needs unbounded stack, and is not implementable. An explicit stack per invocation is implementable, costs registers proportional to tree depth, and diverges heavily because each lane descends a different path. A level-by-level breadth-first sweep is implementable, uses no per-lane stack, and keeps lanes uniform because every lane processes the same level at the same time.</desc>
  <defs>
    <marker id="rt-params-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="539" height="234" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">TRAVERSAL STRATEGY ON A GPU</text>
  <text x="220" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Implementable?</text>
  <text x="338" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Cost</text>
  <text x="456" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Divergence</text>
  <line x1="24" y1="70" x2="515" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">Recursive descent</text>
  <rect x="167" y="81" width="106" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="220" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">no</text>
  <text x="338" y="101" text-anchor="middle" font-size="10.5" fill="currentColor">—</text>
  <text x="456" y="101" text-anchor="middle" font-size="10.5" fill="currentColor">—</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">Per-lane stack</text>
  <rect x="167" y="123" width="106" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="220" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">yes</text>
  <rect x="285" y="123" width="106" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="338" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">registers × depth</text>
  <rect x="403" y="123" width="106" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="456" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">heavy</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">Level sweep</text>
  <rect x="167" y="165" width="106" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="220" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">yes</text>
  <rect x="285" y="165" width="106" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="338" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">one pass per level</text>
  <rect x="403" y="165" width="106" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="456" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">none</text>
  <text x="24" y="224" font-size="10.5" fill="currentColor" opacity="0.78">Depth is bounded and small, so the number of sweep passes is a compile-time-ish constant.</text>
</svg>
<figcaption>The level sweep costs more total work — it visits nodes a depth-first descent would have pruned — and still usually wins, because uniform lanes at full occupancy beat a smarter algorithm that leaves most of the wavefront idle.</figcaption>
</figure>

| Parameter | Typical value | Guidance |
| --- | --- | --- |
| `batchSizes` | 500 → 500k, geometric | Space multiplicatively (×2 or ×5); a linear sweep wastes reps far from the crossover. |
| `reps` | 10–20 | Median over enough runs to reject GC and scheduler spikes; fewer is noisy near $Q^{*}$. |
| Query box size | ~2% of extent | Result count $k$ drives $t_{cpu}$; match it to your real query selectivity. |
| Feature count $N$ | your dataset | Larger $N$ raises CPU $\log N$ slightly but mostly raises $k$; keep it realistic. |
| Warm-up batch | 1024 | Runs both paths once before timing so JIT and pipeline compile stay out of medians. |
| `@workgroup_size` | 64 | Query lanes diverge on cell counts; 64 keeps partially-idle workgroups cheap. |
| Result payload | count (`u32`) per query | A count keeps $t_{down}$ minimal; full id lists inflate readback and move $Q^{*}$ right. |
| `dataInVram` shortcut | boolean | If queries are GPU-generated, skip the sweep — offload wins; $t_{up}$ is zero. |

The query box size is the parameter that most often makes a measured $Q^{*}$ mislead: sweep with tiny boxes that return few candidates and the CPU looks unbeatable; sweep with large boxes that return thousands each and $t_{cpu}$ balloons, pulling $Q^{*}$ down. Match the selectivity to production, or measure a range of box sizes and store a $Q^{*}$ per selectivity band.

## Failure modes

<figure>
<svg viewBox="0 0 564 234" role="img" aria-labelledby="rt-fail-t rt-fail-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="rt-fail-t">Offload failures and what they really indicate</title>
  <desc id="rt-fail-d">A table of three failure signatures with cause and response. A GPU path slower than the CPU at every size usually means the batch is too small for the fixed dispatch cost to amortise, and the response is to batch more queries or stay on the CPU. A GPU path that is fast but produces a stuttering map means results are being read back inside the frame, and the response is to move the readback to a ring read two frames later. A GPU path returning slightly different results from the CPU means the bounds comparison used a different epsilon or a different inclusivity at the edges, and the response is to define the predicate once and port it exactly.</desc>
  <defs>
    <marker id="rt-fail-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="564" height="234" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">OFFLOAD FAILURE · CAUSE · RESPONSE</text>
  <text x="258" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Cause</text>
  <text x="432" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Response</text>
  <line x1="24" y1="70" x2="518" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">slower at every size</text>
  <rect x="178" y="81" width="161" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="258" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">batch too small</text>
  <rect x="351" y="81" width="161" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="432" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">batch more, or stay on CPU</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">fast but stuttering</text>
  <rect x="178" y="123" width="161" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="258" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">readback inside the frame</text>
  <rect x="351" y="123" width="161" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="432" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">read from a ring, later</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">results differ slightly</text>
  <rect x="178" y="165" width="161" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="258" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">edge inclusivity differs</text>
  <rect x="351" y="165" width="161" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="432" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">one predicate, ported exactly</text>
  <text x="24" y="224" font-size="10.5" fill="currentColor" opacity="0.78">Half-open intervals on both sides is the convention worth standardising on — pick one and write it down.</text>
</svg>
<figcaption>The third row deserves a test rather than a fix. Run both implementations over the same fixture in CI and compare the result sets exactly; a boundary disagreement that shows up as three features in a million is impossible to find by inspection and trivial to find by assertion.</figcaption>
</figure>

- **Timing that hides the readback.** Timing only `dispatchWorkgroups` and not the `mapAsync` readback measures a GPU cost the CPU path never has to beat, making offload look free. Detection: measured $Q^{*}$ is implausibly small and offload underperforms in production. Fix: time the full upload-dispatch-readback span as the harness does; that span is exactly what the CPU alternative avoids.
- **Dead-code-eliminated CPU baseline.** A JIT that proves the `flatbush.search` results are unused can delete the loop, reporting a near-zero CPU time and a false $Q^{*}$ of zero. Detection: `cpuMs` is orders of magnitude below a hand check. Fix: accumulate a value derived from every result — the `sink` sum here — and reference it after the loop so the work cannot be elided.
- **Warm-up folded into the median.** Without the warm-up call, the first sweep entries carry JIT and pipeline-compilation cost and distort the crossover. Detection: the smallest batch sizes are anomalously slow on one path. Fix: run both paths once before the timed sweep and take medians over `reps`, never a single sample.
- **Crossover outside the swept range.** If the sweep tops out below the real $Q^{*}$, the harness reports `null` and you wrongly conclude offload never helps. Detection: `qStar` is null while GPU time is still falling relative to CPU at the largest batch. Fix: extend `batchSizes` upward, or recognize that for this selectivity the CPU genuinely wins across your operating range and keep queries on the CPU.

## Backend and Python interop note

When the feature boxes originate server-side, the break-even shifts in your favour if the backend ships them in a layout the GPU grid can consume without repacking. Emit bounding boxes as a contiguous, C-ordered `float32` array of `[minX, minY, maxX, maxY]` rows so a single `writeBuffer` lands them in the grid-build buffer, and pre-sort features by a coarse cell key so the on-GPU grid build does less scatter work:

```python
import numpy as np
import geopandas as gpd

gdf = gpd.read_parquet("features_z12.parquet")          # pre-projected, Web Mercator metres
bounds = gdf.geometry.bounds                            # minx, miny, maxx, maxy columns

boxes = np.empty((len(gdf), 4), dtype=np.float32)
boxes[:, 0] = bounds["minx"].to_numpy()
boxes[:, 1] = bounds["miny"].to_numpy()
boxes[:, 2] = bounds["maxx"].to_numpy()
boxes[:, 3] = bounds["maxy"].to_numpy()

# Coarse cell key for locality; a pre-sorted feed cuts GPU grid-build scatter.
cell = (np.floor(boxes[:, 1] / 1000.0).astype(np.int64) << 20) | \
        np.floor(boxes[:, 0] / 1000.0).astype(np.int64)
order = np.argsort(cell, kind="stable")
payload = np.ascontiguousarray(boxes[order]).tobytes()  # ships straight into the grid buffer
```

Projecting on the server matters as much for offload as it does for aggregation: a grid cell index is only stable when every box is in one linear space, so mixing geographic degrees with metres corrupts the index on both the CPU and the GPU regardless of how the break-even lands.

## Related

- [Compute Shader vs CPU Spatial Indexing](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/compute-shader-vs-cpu-spatial-indexing/) — the break-even model, decision matrix, and grid-query kernel this harness measures.
- [Performance Tuning & Profiling for WebGPU Spatial Pipelines](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/) — the profiling context these timings feed into.
- [WGSL Spatial Algorithms on the GPU](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/) — building the GPU-resident grid the offload path queries.
- [Benchmarking WebGPU and WebGL 2.0 Point Rendering](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/webgpu-vs-webgl2-for-spatial-workloads/benchmarking-webgpu-and-webgl2-point-rendering/) — the sibling harness that applies the same fair-timing discipline to rendering.

Up: [Compute Shader vs CPU Spatial Indexing](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/compute-shader-vs-cpu-spatial-indexing/)
