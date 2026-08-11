---
title: "Compute Shader vs CPU Spatial Indexing"
description: "Decide when to offload index queries to a GPU compute shader versus keeping rbush or flatbush on the CPU: break-even batch size, transfer cost, latency."
slug: compute-shader-vs-cpu-spatial-indexing
type: guide
breadcrumb: "Compute vs CPU Indexing"
datePublished: 2026-07-14
dateModified: 2026-07-14
---

# Compute Shader vs CPU Spatial Indexing

A CPU spatial index is astonishingly good at what it was built for: `flatbush` answers a single bounding-box query against a million rectangles in microseconds, and `rbush` handles interactive hover-and-pick without ever troubling the GPU. The trouble starts when the query pattern inverts — hundreds of thousands of range queries per frame for viewport culling, or a nearest-neighbour lookup for every point in a streaming batch. At that point the per-query CPU cost, tiny as it is, multiplies into a frame-killer on a single thread, and a GPU compute shader that runs every query in parallel becomes the faster answer despite the cost of shipping the data across the bus. This reference gives you the break-even model that decides between them: the transfer and dispatch overhead the GPU pays up front, the per-query cost each side charges, and the batch size at which parallelism finally pays for the round-trip.

This is one area of [Performance Tuning & Profiling for WebGPU Spatial Pipelines](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/), and it is the query-side companion to the transform-side decision in [WebGPU vs WebGL 2.0 for spatial workloads](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/webgpu-vs-webgl2-for-spatial-workloads/). The GPU-resident indexes it discusses — uniform grids and quadtrees built in WGSL — are the subject of [WGSL spatial algorithms on the GPU](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/), and the queries feed the same downstream stages as [geometry filtering with WGSL compute shaders](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/) and [spatial aggregation in GPU memory](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/).

## When to offload and when not to

The decision hinges on three quantities: the **query batch size** $Q$ (how many index queries you issue at once), the **residency** of the data (already in VRAM, or sitting in a CPU typed array), and whether you are optimizing **latency** (one query, answer now) or **throughput** (a flood of queries, answer them all soon). The CPU wins decisively on latency and small batches because it has zero transfer overhead and a mature, cache-friendly tree. The GPU wins on throughput once the batch is large enough to amortize the upload, dispatch, and readback across thousands of parallel lanes — and it wins earlier still when the points to query are already resident in VRAM from a prior pass, because then the largest cost, the transfer, is already paid.

| Workload | Keep on CPU (rbush / flatbush) | Offload to GPU compute | Deciding factor |
| --- | --- | --- | --- |
| Single hover / click pick | Yes | No | Latency: one query, no batch to amortize transfer. |
| Interactive tooltip range query | Yes | No | Small $Q$; CPU tree answers in microseconds. |
| Viewport culling, millions of features/frame | No | Yes | Large $Q$ every frame; parallelism dominates. |
| Per-point nearest-neighbour over a streaming batch | No | Yes | $Q$ equals batch size; throughput-bound. |
| Points already produced by a prior compute pass | No | Yes | Data resident in VRAM; transfer cost already paid. |
| Index rebuilt every frame from tiny CPU data | Yes | No | Build cost dwarfs query savings at small $N$. |
| Bulk join: every point vs every polygon | No | Yes | $Q \times$ candidates is huge; GPU absorbs it in parallel. |
| One-off query against a static CPU dataset | Yes | No | No reuse to amortize a device upload. |
| Latency-critical single query on hot path | Yes | No | Readback latency alone exceeds a CPU tree walk. |

<figure class="diagram">
<svg viewBox="0 0 920 400" role="img" aria-labelledby="be-t be-d" xmlns="http://www.w3.org/2000/svg" style="max-width:920px;margin:1.5rem auto;display:block;font-family:inherit">
  <title id="be-t">Break-even chart of CPU versus GPU spatial-index query cost against batch size</title>
  <desc id="be-d">A cost-versus-batch-size chart. The horizontal axis is query batch size Q, increasing to the right; the vertical axis is total time. A teal CPU line rises steeply from the origin, because CPU cost is Q multiplied by a per-query cost with no fixed overhead. A violet GPU line starts partway up the vertical axis at a fixed offset, the upload plus dispatch plus readback overhead, and rises with a shallow slope because each additional query costs little once spread across thousands of parallel lanes. The two lines cross at the break-even batch size Q-star, marked by a dashed vertical line. Left of Q-star the CPU line is lower and the region is shaded teal, labeled keep on CPU with rbush or flatbush. Right of Q-star the GPU line is lower and the region is shaded violet, labeled offload to GPU compute. The crossover moves left when the data already lives in VRAM, because the fixed GPU offset shrinks.</desc>
  <defs>
    <marker id="be-arr" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="920" height="400" fill="var(--canvas,#fbf8f2)"/>
  <!-- region shading -->
  <rect x="90" y="50" width="495" height="290" fill="var(--teal,#156a73)" fill-opacity="0.06"/>
  <rect x="585" y="50" width="275" height="290" fill="var(--violet,#6a4a9c)" fill-opacity="0.07"/>
  <!-- axes -->
  <g stroke="currentColor" stroke-width="1.6" fill="none" marker-end="url(#be-arr)">
    <line x1="90" y1="340" x2="878" y2="340"/>
    <line x1="90" y1="340" x2="90" y2="40"/>
  </g>
  <text x="480" y="384" text-anchor="middle" font-size="12" fill="currentColor">query batch size  Q  &#8594;</text>
  <text x="30" y="60" font-size="12" fill="currentColor">time</text>
  <!-- CPU line: from origin, steep -->
  <line x1="90" y1="340" x2="860" y2="90" stroke="var(--teal,#156a73)" stroke-width="2.6"/>
  <text x="700" y="118" font-size="11.5" font-weight="600" fill="var(--teal,#156a73)">CPU:  Q · t_cpu</text>
  <!-- GPU line: fixed offset, shallow -->
  <line x1="90" y1="250" x2="860" y2="140" stroke="var(--violet,#6a4a9c)" stroke-width="2.6"/>
  <text x="590" y="132" font-size="11.5" font-weight="600" fill="var(--violet,#6a4a9c)">GPU:  t_up + t_down + Q · t_gpu</text>
  <!-- fixed-offset bracket -->
  <line x1="90" y1="340" x2="90" y2="250" stroke="var(--gold,#d99b27)" stroke-width="3"/>
  <text x="98" y="300" font-size="10" fill="var(--gold,#d99b27)" font-weight="600">fixed</text>
  <text x="98" y="313" font-size="10" fill="var(--gold,#d99b27)" font-weight="600">overhead</text>
  <!-- break-even marker -->
  <line x1="585" y1="340" x2="585" y2="179" stroke="currentColor" stroke-width="1.4" stroke-dasharray="5 4"/>
  <circle cx="585" cy="179" r="4.5" fill="var(--coral,#e0644d)" stroke="currentColor" stroke-width="1"/>
  <text x="585" y="358" text-anchor="middle" font-size="12" font-weight="700" fill="var(--coral,#e0644d)">Q*</text>
  <!-- region labels -->
  <text x="330" y="80" text-anchor="middle" font-size="12" font-weight="600" fill="var(--teal,#156a73)">keep on CPU</text>
  <text x="330" y="98" text-anchor="middle" font-size="10" fill="currentColor" opacity="0.8">rbush / flatbush</text>
  <text x="730" y="300" text-anchor="middle" font-size="12" font-weight="600" fill="var(--violet,#6a4a9c)">offload to GPU compute</text>
  <text x="730" y="318" text-anchor="middle" font-size="10" fill="currentColor" opacity="0.8">parallel over Q lanes</text>
</svg>
<figcaption>The GPU's fixed upload-and-readback overhead sets the intercept; the crossover Q* falls as that overhead shrinks — most sharply when the data is already resident in VRAM.</figcaption>
</figure>

The chart formalizes into an inequality. Let $t_{cpu}$ be the per-query CPU cost, $t_{gpu}$ the effective per-query GPU cost after parallelism, and $t_{up} + t_{down}$ the fixed upload plus readback overhead. The GPU is faster exactly when

$$ t_{up} + t_{down} + Q \cdot t_{gpu} \;<\; Q \cdot t_{cpu} $$

which rearranges to a break-even batch size

$$ Q^{*} = \frac{t_{up} + t_{down}}{t_{cpu} - t_{gpu}}, \qquad \text{GPU wins for } Q > Q^{*} \text{ (assuming } t_{cpu} > t_{gpu}). $$

When the query points already live in VRAM, $t_{up} \to 0$ and $Q^{*}$ collapses toward zero — offload almost always wins. The concrete measurement of $Q^{*}$ on real hardware is the subject of the guide on [deciding when to offload R-tree queries to the GPU](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/compute-shader-vs-cpu-spatial-indexing/deciding-when-to-offload-rtree-queries-to-the-gpu/).

## Prerequisites

Before wiring an offload path, you should have:

1. **A working CPU baseline** — an `rbush` or `flatbush` index you can time per query, so the break-even model has a real $t_{cpu}$ rather than a guess. Never offload without the number you are trying to beat.
2. **A negotiated `GPUDevice`** with `maxStorageBufferBindingSize` checked against your index and query buffers — device and limit negotiation is covered in [initializing WebGPU devices for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/).
3. **A GPU-friendly index structure.** A uniform grid or a flattened quadtree maps to `array<u32>` cleanly; a pointer-chasing R-tree does not, which is why GPU offload usually rebuilds the index as a grid — see [WGSL spatial algorithms on the GPU](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/).
4. **Coordinates in one projected linear space** (Web Mercator metres or normalized tile space) so a grid cell index is a stable integer on both the CPU and the GPU.
5. **A timing method** — GPU timestamp queries for the dispatch and readback, and `performance.now()` around the CPU tree walk — so the terms of the break-even inequality are measured, not assumed.

## Index and query cost reference

<figure>
<svg viewBox="0 0 889 404" role="img" aria-labelledby="ci-crossover-t ci-crossover-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="ci-crossover-t">Where a GPU spatial index overtakes a CPU R-tree</title>
  <desc id="ci-crossover-d">A bar chart in milliseconds comparing a CPU R-tree query against a GPU brute-force scan at four dataset sizes, for a batch of one thousand window queries. At fifty thousand features the R-tree takes about 1.1 milliseconds and the GPU scan about 3.4, so the CPU wins. At two hundred thousand they are close, 3.9 against 4.1. At one million the R-tree takes 21.5 and the GPU 6.2. At five million the R-tree takes 118 and the GPU 19.4, an order of magnitude apart.</desc>
  <defs>
    <marker id="ci-crossover-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="889" height="404" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">ONE THOUSAND WINDOW QUERIES · ms</text>
  <rect x="144.0" y="58" width="5.0" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <rect x="149.0" y="58" width="15.5" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="24" y="76" font-size="11.5" font-weight="700" fill="currentColor">50 K features</text>
  <text x="175" y="83" font-size="11" fill="currentColor" opacity="0.9">CPU wins</text>
  <rect x="144.0" y="126" width="17.8" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <rect x="161.8" y="126" width="18.7" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="24" y="144" font-size="11.5" font-weight="700" fill="currentColor">200 K features</text>
  <text x="191" y="151" font-size="11" fill="currentColor" opacity="0.9">crossover</text>
  <rect x="144.0" y="194" width="98.3" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <rect x="242.3" y="194" width="28.3" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="24" y="212" font-size="11.5" font-weight="700" fill="currentColor">1 M features</text>
  <text x="281" y="219" font-size="11" fill="currentColor" opacity="0.9">GPU wins</text>
  <rect x="144.0" y="262" width="539.4" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <rect x="683.4" y="262" width="88.7" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="24" y="280" font-size="11.5" font-weight="700" fill="currentColor">5 M features</text>
  <text x="782" y="287" font-size="11" fill="currentColor" opacity="0.9">GPU wins by 6×</text>
  <line x1="144" y1="324" x2="784" y2="324" stroke="currentColor" stroke-width="1.2" opacity="0.5"/>
  <text x="144" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">0</text>
  <text x="235" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">20</text>
  <text x="327" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">40</text>
  <text x="418" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">60</text>
  <text x="510" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">80</text>
  <text x="601" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">100</text>
  <text x="693" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">120</text>
  <text x="784" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">140 ms</text>
  <rect x="144" y="363" width="11" height="11" rx="2" fill="var(--moss-soft)" stroke="var(--moss)"/>
  <text x="161" y="372" font-size="10" fill="currentColor" opacity="0.85">CPU R-tree</text>
  <rect x="245" y="363" width="11" height="11" rx="2" fill="var(--coral-soft)" stroke="var(--coral)"/>
  <text x="262" y="372" font-size="10" fill="currentColor" opacity="0.85">GPU scan</text>
  <text x="24" y="398" font-size="10.5" fill="currentColor" opacity="0.78">Modelled proportions. Measure your own crossover — it moves with query selectivity and batch size.</text>
</svg>
<figcaption>The crossover is not a property of the hardware so much as of the batch. One query against five million features still favours the tree; a thousand queries against the same data favours the scan, because the GPU amortises its fixed cost across the batch and the tree does not.</figcaption>
</figure>

The values below are the terms of the break-even model and the constraints that bound them. Per-query costs are order-of-magnitude, not device-exact; measure yours.

| Term / rule | Typical value | Why it matters for the decision |
| --- | --- | --- |
| $t_{cpu}$ (flatbush range query) | ~0.1–1 µs | The number to beat; grows with result count $k$, not just $\log N$. |
| $t_{gpu}$ (grid query, per lane) | ~1–10 ns effective | Per-query cost after spreading across a workgroup; tiny once resident. |
| $t_{up}$ (upload queries) | ~0.1–2 ms | `writeBuffer` of the query buffer; dominates $Q^{*}$ for CPU-resident data. |
| $t_{down}$ (readback results) | ~0.2–1 ms | `mapAsync` round-trip latency; often the single largest fixed cost. |
| Grid buffer usage | `STORAGE \| COPY_DST` | The GPU index is a read-only storage buffer for the query kernel. |
| Result buffer usage | `STORAGE \| COPY_SRC` | Query outputs stage through `COPY_SRC` for the readback. |
| `@workgroup_size` | 64–256 | One invocation per query; 64 suits divergent grid walks, 256 uniform scans. |
| `maxStorageBufferBindingSize` | ≥ 128 MiB | A grid over millions of features plus its cell lists can approach this. |
| Break-even $Q^{*}$ (CPU-resident) | ~10k–100k queries | Below it, stay on CPU; above it, offload. Falls sharply when data is VRAM-resident. |

For authoritative wording on storage buffers, dispatch, and readback, consult the [W3C WebGPU specification](https://www.w3.org/TR/webgpu/) and the [WGSL specification](https://www.w3.org/TR/WGSL/).

## Implementation walkthrough

The pipeline contrasts one range-query batch answered two ways: a CPU tree walk, and a GPU grid kernel with one invocation per query. Each step names the cost term it drives.

### Step 1 — Build the index on each side

The CPU side builds a static `flatbush` R-tree; the GPU side builds a uniform grid — a flat `array<u32>` of cell start offsets plus a sorted feature list. The grid is chosen over an R-tree because it maps to storage buffers with no pointer chasing, which is what keeps $t_{gpu}$ low.

```typescript
import Flatbush from "flatbush";

// CPU index: pack N bounding boxes into a static R-tree once.
function buildCpuIndex(boxes: Float32Array /* [minX,minY,maxX,maxY]*N */): Flatbush {
  const n = boxes.length / 4;
  const index = new Flatbush(n);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    index.add(boxes[o], boxes[o + 1], boxes[o + 2], boxes[o + 3]);
  }
  index.finish();                        // builds the packed Hilbert R-tree
  return index;
}
```

Building the equivalent GPU grid — bucket counts, a prefix sum, and a scatter of feature ids into cell lists — is a compute job in its own right, detailed in [WGSL spatial algorithms on the GPU](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/). Here we assume `cellStart: array<u32>` and `cellItems: array<u32>` already reside in VRAM.

### Step 2 — Answer a query batch on the CPU

The CPU baseline loops the batch and walks the tree per query. This is the code path whose total time is $Q \cdot t_{cpu}$ — fast per query, linear in $Q$, single-threaded.

```typescript
// For each query box, collect the ids of features whose boxes intersect it.
function queryCpuBatch(index: Flatbush, queries: Float32Array /* [minX,minY,maxX,maxY]*Q */): number[][] {
  const results: number[][] = [];
  for (let q = 0; q * 4 < queries.length; q++) {
    const o = q * 4;
    // flatbush.search returns candidate indices; O(log N + k) per query.
    results.push(index.search(queries[o], queries[o + 1], queries[o + 2], queries[o + 3]));
  }
  return results;                        // total cost ~ Q * t_cpu, one thread
}
```

At a few hundred queries this finishes inside a frame with room to spare. At a few hundred thousand — one per visible feature for culling — the linear term dominates and the frame budget is gone.

### Step 3 — Answer the same batch as a WGSL grid kernel

The GPU kernel runs one invocation per query. Each invocation maps its query box to the grid cells it overlaps and tests the features in those cells, writing a hit count (or a compacted id list) to an output buffer. Every query runs in parallel, so the effective per-query cost is $t_{gpu}$, far below $t_{cpu}$.

```wgsl
@group(0) @binding(0) var<storage, read>       queries:   array<vec4<f32>>;  // Q query boxes
@group(0) @binding(1) var<storage, read>       featBoxes: array<vec4<f32>>;  // feature boxes
@group(0) @binding(2) var<storage, read>       cellStart: array<u32>;        // grid offsets
@group(0) @binding(3) var<storage, read>       cellItems: array<u32>;        // feature ids per cell
@group(0) @binding(4) var<storage, read_write> hits:      array<atomic<u32>>;// per-query hit count
@group(0) @binding(5) var<uniform>             gridInfo:  vec4<f32>;          // originX,originY,cellSize,gridW

@compute @workgroup_size(64)
fn query(@builtin(global_invocation_id) gid: vec3<u32>) {
    let q = gid.x;
    if (q >= arrayLength(&queries)) { return; }          // guard the ragged tail
    let box = queries[q];
    let cs = gridInfo.z;
    let gw = u32(gridInfo.w);
    // Grid cell range the query box overlaps.
    let x0 = u32(max(0.0, floor((box.x - gridInfo.x) / cs)));
    let y0 = u32(max(0.0, floor((box.y - gridInfo.y) / cs)));
    let x1 = u32(max(0.0, floor((box.z - gridInfo.x) / cs)));
    let y1 = u32(max(0.0, floor((box.w - gridInfo.y) / cs)));

    var count: u32 = 0u;
    for (var cy = y0; cy <= y1; cy++) {
        for (var cx = x0; cx <= x1; cx++) {
            let cell = cy * gw + cx;
            let start = cellStart[cell];
            let end = cellStart[cell + 1u];              // sentinel-terminated
            for (var k = start; k < end; k++) {
                let f = featBoxes[cellItems[k]];
                // Axis-aligned box overlap test.
                if (f.x <= box.z && f.z >= box.x && f.y <= box.w && f.w >= box.y) {
                    count += 1u;
                }
            }
        }
    }
    atomicStore(&hits[q], count);                        // one result per query lane
}
```

The double `cellStart[cell]` / `cellStart[cell + 1u]` read is the grid's answer to R-tree pointer chasing: a contiguous slice per cell, no tree descent, which is why the kernel stays coalesced and $t_{gpu}$ stays flat as $Q$ grows. Storing only a count keeps the output small; a full id list needs a prefix-sum compaction pass like the ones in [geometry filtering with WGSL compute shaders](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/).

### Step 4 — Account for transfer and readback

The offload is only worth it if the fixed cost is amortized. The upload of the query batch and the readback of results are the $t_{up}$ and $t_{down}$ terms; measure them, because for CPU-resident data they set $Q^{*}$ almost single-handedly.

```typescript
async function queryGpuBatch(
  device: GPUDevice, pipeline: GPUComputePipeline, bind: GPUBindGroup,
  queryBuf: GPUBuffer, queries: Float32Array, hitsBuf: GPUBuffer, readback: GPUBuffer, Q: number,
): Promise<Uint32Array> {
  device.queue.writeBuffer(queryBuf, 0, queries);        // t_up: upload the batch
  const enc = device.createCommandEncoder();
  const pass = enc.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, bind);
  pass.dispatchWorkgroups(Math.ceil(Q / 64));            // one lane per query
  pass.end();
  enc.copyBufferToBuffer(hitsBuf, 0, readback, 0, Q * 4);
  device.queue.submit([enc.finish()]);

  await readback.mapAsync(GPUMapMode.READ);              // t_down: readback latency
  const out = new Uint32Array(readback.getMappedRange().slice(0));
  readback.unmap();
  return out;
}
```

When the queries are *generated on the GPU* — for instance, the culling of features a prior pass produced — the `writeBuffer` disappears and the result never leaves VRAM if the next stage consumes it directly. That is the residency case where offload wins at almost any batch size.

### Step 5 — Choose the path per frame

With the terms measured, the runtime picks a side from the break-even batch size, not a hunch. Route small batches to the CPU and large ones to the GPU, and treat VRAM-resident queries as always-offload.

```typescript
function chooseIndexPath(Q: number, dataInVram: boolean, qStar: number): "cpu" | "gpu" {
  if (dataInVram) return "gpu";          // t_up ~ 0, so Q* collapses toward zero
  return Q > qStar ? "gpu" : "cpu";      // above break-even, parallelism pays
}
```

Recomputing $Q^{*}$ periodically from live timings keeps the router honest across device classes, since a phone's transfer cost and a workstation's are not the same number.

## Memory and performance implications

The break-even model makes the trade explicit, but two second-order effects decide whether a real pipeline lands where the model predicts. The first is **build amortization**: a GPU grid must be built before it can be queried, and if the underlying features change every frame the build cost joins the fixed overhead and pushes $Q^{*}$ up. Offload pays off when the index is built once and queried many times — static basemap features culled against a moving viewport are the ideal case, because the grid is built once and the query batch is enormous and repeated. The second is **result size**: storing a per-query count is cheap, but materializing full candidate lists means a compaction pass and a larger readback, inflating $t_{down}$. Keep the GPU output as small as the downstream stage allows, and prefer to consume results on the GPU — feeding them straight into [spatial aggregation in GPU memory](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/) — so the readback never happens.

On the CPU side, the cost that surprises teams is not the tree walk but garbage: `flatbush.search` returning fresh arrays per query allocates under a large batch and triggers GC pauses that the per-query microbenchmark never shows. A GPU kernel writing into a pre-allocated buffer has no such tail. And on the latency axis, the readback is a hard floor: `mapAsync` cannot resolve faster than a submit-to-map round-trip, so for a single interactive query the CPU answers before the GPU has even finished uploading — which is why the decision matrix keeps every single-query, latency-bound workload on the CPU regardless of how fast the kernel is. Workgroup sizing for the query kernel follows the same occupancy logic as any spatial dispatch; the tuning levers are covered under the broader [performance work](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/).

## Failure modes and diagnostics

<figure>
<svg viewBox="0 0 897 254" role="img" aria-labelledby="ci-decide-t ci-decide-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="ci-decide-t">The two questions that decide where an index belongs</title>
  <desc id="ci-decide-d">A decision diagram. The question asks whether the queries arrive in large batches and whether their results stay on the GPU. On the yes branch the work belongs in a compute pass: the fixed dispatch cost is amortised across the batch and the survivor list feeds the render pass directly with no readback. On the no branch — single queries, or results the CPU needs immediately, such as a hit test under the cursor — the work belongs in a CPU R-tree, because a readback costs more than the tree traversal it would replace.</desc>
  <defs>
    <marker id="ci-decide-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="897" height="254" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">BATCHED, AND STAYS ON THE GPU?</text>
  <rect x="24" y="100" width="255" height="69" rx="10" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="2"/>
  <text x="152" y="126" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Batched queries, GPU-side results?</text>
  <text x="152" y="148" text-anchor="middle" font-size="10.5" fill="var(--ink)">both must be true</text>
  <rect x="321" y="46" width="255" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="448" y="72" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Compute pass</text>
  <text x="448" y="94" text-anchor="middle" font-size="10.5" fill="var(--ink)">fixed cost amortised</text>
  <path d="M283 135 L300 135 L300 80" fill="none" stroke="currentColor" stroke-width="2" marker-end="url(#ci-decide-a)"/>
  <line x1="300" y1="80" x2="315" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#ci-decide-a)"/>
  <text x="287" y="72" font-size="10" font-style="italic" fill="currentColor" opacity="0.85">yes</text>
  <rect x="618" y="46" width="255" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="746" y="72" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Survivors feed the draw</text>
  <text x="746" y="94" text-anchor="middle" font-size="10.5" fill="var(--ink)">no readback at all</text>
  <line x1="580" y1="80" x2="612" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#ci-decide-a)"/>
  <rect x="321" y="155" width="255" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="448" y="181" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">CPU R-tree</text>
  <text x="448" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">single or interactive queries</text>
  <path d="M283 135 L300 135 L300 190" fill="none" stroke="currentColor" stroke-width="2" marker-end="url(#ci-decide-a)"/>
  <line x1="300" y1="190" x2="315" y2="190" stroke="currentColor" stroke-width="2" marker-end="url(#ci-decide-a)"/>
  <text x="287" y="182" font-size="10" font-style="italic" fill="currentColor" opacity="0.85">no</text>
  <rect x="618" y="155" width="255" height="69" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="746" y="181" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Answer available now</text>
  <text x="746" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">no round trip to wait on</text>
  <line x1="580" y1="190" x2="612" y2="190" stroke="currentColor" stroke-width="2" marker-end="url(#ci-decide-a)"/>
  <text x="24" y="244" font-size="10.5" fill="currentColor" opacity="0.78">Hit-testing under a cursor is the canonical CPU case — one query, answer needed this frame.</text>
</svg>
<figcaption>Both conditions have to hold. A batched query whose results the CPU reads back has paid the dispatch cost and the readback cost, and will lose to the tree at almost any size.</figcaption>
</figure>

- **Offloading below break-even.** Moving a small query batch to the GPU pays $t_{up} + t_{down}$ for savings smaller than the overhead, so the "optimization" is slower. Detection: measured GPU total exceeds the CPU baseline for the batch. Fix: compute $Q^{*}$ and route batches under it to the CPU; only offload above it or when data is VRAM-resident.
- **Readback stall on the hot path.** Awaiting `mapAsync` blocks the result until a full round-trip completes, adding milliseconds of latency to an interactive query. Detection: input-to-response lag spikes even though the kernel is fast. Fix: keep single, latency-critical queries on the CPU; for batches, consume results on the GPU without a readback.
- **`GPUValidationError` — result buffer too small.** Sizing the hits buffer for the wrong $Q$, or forgetting the `cellStart` sentinel, overruns the binding. Detection: synchronous validation error at `submit`, or a kernel reading `cellStart[cell + 1u]` out of bounds. Fix: allocate `hits` for the maximum $Q$ and append a trailing sentinel entry to `cellStart`.
- **Grid degeneracy under skew.** A uniform grid with a cell size tuned for average density piles a dense city block into one cell, so a few query lanes scan thousands of features while the rest idle. Detection: kernel time dominated by a handful of workgroups; timestamp variance is huge. Fix: size cells to the dense region, or switch to a GPU quadtree from [WGSL spatial algorithms on the GPU](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/).
- **Stale index after data change.** Querying a GPU grid built from a previous frame's features returns wrong hits when the features moved. Detection: query results lag the visible data by a frame. Fix: rebuild or incrementally update the grid before querying, and fold the build cost into the break-even calculation so offload is only chosen when it still wins.
- **Device lost on an oversized query dispatch.** A batch large enough to run the kernel past the driver's TDR watchdog invalidates every buffer. Detection: `device.lost` resolves mid-frame. Fix: chunk the batch across dispatches and fall back to the CPU path through the [browser support fallback routing strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/).

## Continue in this section

- [Deciding When to Offload R-tree Queries to the GPU](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/compute-shader-vs-cpu-spatial-indexing/deciding-when-to-offload-rtree-queries-to-the-gpu/) — a runnable model that measures the break-even batch size on your own hardware and picks the path from live timings.
- [Measuring the Crossover Point for GPU Spatial Joins](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/compute-shader-vs-cpu-spatial-indexing/measuring-the-crossover-point-for-gpu-spatial-joins/) — the four-parameter sweep that turns a general question into a rule your application can evaluate.

## Related

- [Performance Tuning & Profiling for WebGPU Spatial Pipelines](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/) — the profiling practices that turn the break-even terms into measured numbers.
- [WebGPU vs WebGL 2.0 for Spatial Workloads](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/webgpu-vs-webgl2-for-spatial-workloads/) — the transform-side API decision this query-side one runs parallel to.
- [WGSL Spatial Algorithms on the GPU](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/) — how to build the GPU-resident grids and quadtrees this offload queries.
- [Geometry Filtering with WGSL Compute Shaders](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/) — the compaction pattern for turning per-query counts into candidate id lists.
- [Spatial Aggregation in GPU Memory](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/) — a downstream stage that consumes query results without a readback.

Up: [Performance Tuning & Profiling for WebGPU Spatial Pipelines](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/)
