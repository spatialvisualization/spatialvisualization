---
title: "Spatial Aggregation in GPU Memory"
description: "Aggregate millions of spatial points into density grids and centroids in VRAM with WebGPU: atomic binning, two-pass normalization, and readback-free hand-off."
slug: spatial-aggregation-in-gpu-memory
type: guide
breadcrumb: "Spatial Aggregation"
datePublished: 2025-09-26
dateModified: 2026-06-26
---

# Spatial Aggregation in GPU Memory

A choropleth or heatmap that re-bins on every pan is the canonical case where CPU aggregation falls apart. Take ten million GPS pings and a 1024×1024 density grid: the classic loop walks each point, hashes it to a cell, and increments a counter — an `O(N)` scatter that the JavaScript thread cannot finish inside a 16 ms frame, and that competes for the same thread as rendering. The moment the coordinate array exceeds the default `maxBufferSize`, even the upload stalls. The work this page covers is moving the whole reduction — the spatial hash, the atomic accumulation into bins, the normalization and kernel smoothing — onto the GPU as a chain of WGSL compute passes, so the binned grid is built in VRAM and bound straight to a render pass without ever materializing the per-point intermediate on the CPU.

This is one stage of [Spatial Compute Shaders & Geometry Pipelines](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/). Aggregation sits downstream of filtering: it ingests the compacted survivors emitted by [geometry filtering with WGSL compute shaders](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/) and emits a dense grid or centroid table that the renderer draws directly. Because a compute pass is a distinct GPU program rather than a fragment shader pressed into service, the model here builds on the [compute versus render pipeline fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/), and it assumes you have already negotiated a `GPUDevice` during [WebGPU device initialization for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/).

<svg viewBox="0 0 940 360" role="img" aria-labelledby="agg-flow-t agg-flow-d" xmlns="http://www.w3.org/2000/svg" style="max-width:920px;margin:1.5rem auto;display:block;font-family:inherit">
  <title id="agg-flow-t">Two-pass GPU spatial aggregation data flow, resident in VRAM</title>
  <desc id="agg-flow-d">A packed positions buffer of vec2 float32 and a weights buffer of float32 feed Pass 1, the scatter pass running at workgroup size 256: it spatial-hashes each point to a cell, accumulates into workgroup-local scratch, and flushes with atomicAdd of a fixed-point amount into a flat grid that is an array of atomic u32 cell accumulators, 1024 squared cells in row-major order. Pass 2, running at workgroup size 16 by 16, reads that grid, divides out the weight scale, applies a separable Gaussian kernel, and writes a smoothed density texture. The density texture binds directly into a render pass as a sampled, zero-copy input. A separate optional centroid pass consumes the same positions to accumulate sum_x, sum_y and counts as atomic i32, divides them into a centroids list of vec2 float32 plus weight that binds as render instance attributes. The entire chain stays in GPU VRAM with no CPU round-trip; only an optional readback for cluster labels or a legend scale leaves the GPU.</desc>
  <defs>
    <marker id="agg-arr" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="940" height="360" fill="var(--canvas,#fbf8f2)"/>
  <!-- VRAM container -->
  <rect x="10" y="46" width="918" height="254" rx="12" fill="currentColor" fill-opacity="0.03" stroke="currentColor" stroke-opacity="0.28" stroke-dasharray="5 4"/>
  <text x="470" y="64" text-anchor="middle" font-size="12" letter-spacing="1.4" fill="currentColor" opacity="0.6">GPU VRAM · TWO COMPUTE PASSES · NO CPU ROUND-TRIP</text>
  <!-- main-flow connectors -->
  <g stroke="currentColor" stroke-width="2" fill="none" marker-end="url(#agg-arr)">
    <line x1="150" y1="100" x2="170" y2="104"/>
    <line x1="150" y1="154" x2="170" y2="150"/>
    <line x1="322" y1="126" x2="342" y2="126"/>
    <line x1="462" y1="126" x2="482" y2="126"/>
    <line x1="634" y1="126" x2="654" y2="126"/>
    <line x1="786" y1="126" x2="806" y2="126"/>
  </g>
  <!-- optional / centroid branch connectors (dashed) -->
  <g stroke="currentColor" stroke-width="1.6" fill="none" stroke-dasharray="4 4" opacity="0.75" marker-end="url(#agg-arr)">
    <line x1="85" y1="176" x2="85" y2="232"/>
    <line x1="170" y1="262" x2="202" y2="262"/>
    <path d="M354 250 H868 V156"/>
    <line x1="279" y1="290" x2="279" y2="314"/>
  </g>
  <text x="585" y="244" text-anchor="middle" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.78">binds as render instance attributes</text>
  <text x="279" y="330" text-anchor="middle" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.75">optional readback → CPU (labels / legend)</text>
  <!-- boxes -->
  <g stroke-width="2" text-anchor="middle">
    <!-- inputs (teal) -->
    <rect x="20" y="78" width="130" height="44" rx="8" fill="var(--teal,#156a73)" fill-opacity="0.12" stroke="var(--teal,#156a73)"/>
    <text x="85" y="98" font-size="12" font-weight="600" fill="currentColor">positions</text>
    <text x="85" y="114" font-size="9" fill="currentColor" opacity="0.85" font-family="ui-monospace,Menlo,Consolas,monospace">array&lt;vec2&lt;f32&gt;&gt;</text>
    <rect x="20" y="132" width="130" height="44" rx="8" fill="var(--teal,#156a73)" fill-opacity="0.12" stroke="var(--teal,#156a73)"/>
    <text x="85" y="152" font-size="12" font-weight="600" fill="currentColor">weights</text>
    <text x="85" y="168" font-size="9" fill="currentColor" opacity="0.85" font-family="ui-monospace,Menlo,Consolas,monospace">array&lt;f32&gt;</text>
    <!-- pass 1 (coral) -->
    <rect x="172" y="72" width="150" height="112" rx="10" fill="var(--coral,#e0644d)" fill-opacity="0.13" stroke="var(--coral,#e0644d)"/>
    <text x="247" y="92" font-size="12.5" font-weight="600" fill="currentColor">Pass 1 · scatter</text>
    <text x="247" y="108" font-size="9" fill="currentColor" opacity="0.85" font-family="ui-monospace,Menlo,Consolas,monospace">@workgroup_size(256)</text>
    <line x1="184" y1="116" x2="310" y2="116" stroke="currentColor" stroke-width="1" opacity="0.25"/>
    <g font-size="10.5" fill="currentColor" opacity="0.9">
      <text x="247" y="134">spatial hash → cell</text>
      <text x="247" y="152">workgroup scratch</text>
      <text x="247" y="170" font-weight="600" opacity="1">atomicAdd · fixed-pt</text>
    </g>
    <!-- grid (gold) -->
    <rect x="344" y="98" width="118" height="56" rx="9" fill="var(--gold,#d99b27)" fill-opacity="0.15" stroke="var(--gold,#d99b27)"/>
    <text x="403" y="120" font-size="13" font-weight="600" fill="currentColor">grid</text>
    <text x="403" y="138" font-size="9" fill="currentColor" opacity="0.85" font-family="ui-monospace,Menlo,Consolas,monospace">array&lt;atomic&lt;u32&gt;&gt;</text>
    <text x="403" y="172" font-size="10" font-style="italic" fill="currentColor" opacity="0.7">1024² cells · row-major</text>
    <!-- pass 2 (coral) -->
    <rect x="484" y="72" width="150" height="112" rx="10" fill="var(--coral,#e0644d)" fill-opacity="0.13" stroke="var(--coral,#e0644d)"/>
    <text x="559" y="92" font-size="12.5" font-weight="600" fill="currentColor">Pass 2 · smooth</text>
    <text x="559" y="108" font-size="9" fill="currentColor" opacity="0.85" font-family="ui-monospace,Menlo,Consolas,monospace">@workgroup_size(16,16)</text>
    <line x1="496" y1="116" x2="622" y2="116" stroke="currentColor" stroke-width="1" opacity="0.25"/>
    <g font-size="10.5" fill="currentColor" opacity="0.9">
      <text x="559" y="134">÷ WEIGHT_SCALE</text>
      <text x="559" y="152">separable Gaussian</text>
      <text x="559" y="170" font-weight="600" opacity="1">→ density field</text>
    </g>
    <!-- density texture (violet) -->
    <rect x="656" y="98" width="130" height="56" rx="9" fill="var(--violet,#6a4a9c)" fill-opacity="0.14" stroke="var(--violet,#6a4a9c)"/>
    <text x="721" y="120" font-size="12" font-weight="600" fill="currentColor">density texture</text>
    <text x="721" y="138" font-size="9" fill="currentColor" opacity="0.85">smoothed · in VRAM</text>
    <!-- render pass (violet) -->
    <rect x="808" y="98" width="120" height="56" rx="9" fill="var(--violet,#6a4a9c)" fill-opacity="0.14" stroke="var(--violet,#6a4a9c)"/>
    <text x="868" y="120" font-size="12" font-weight="600" fill="currentColor">Render pass</text>
    <text x="868" y="138" font-size="8.5" fill="currentColor" opacity="0.85">sampled · zero-copy</text>
    <!-- centroid pass (coral, dashed = optional) -->
    <rect x="20" y="234" width="150" height="56" rx="9" fill="var(--coral,#e0644d)" fill-opacity="0.1" stroke="var(--coral,#e0644d)" stroke-dasharray="5 3"/>
    <text x="95" y="254" font-size="11" font-weight="600" fill="currentColor">Centroid pass (opt.)</text>
    <text x="95" y="270" font-size="8.5" fill="currentColor" opacity="0.85" font-family="ui-monospace,Menlo,Consolas,monospace">sum_x · sum_y · counts</text>
    <text x="95" y="285" font-size="9" fill="currentColor" opacity="0.85">atomic&lt;i32&gt; → divide</text>
    <!-- centroid list (teal) -->
    <rect x="204" y="234" width="150" height="56" rx="9" fill="var(--teal,#156a73)" fill-opacity="0.12" stroke="var(--teal,#156a73)"/>
    <text x="279" y="258" font-size="12" font-weight="600" fill="currentColor">centroids</text>
    <text x="279" y="276" font-size="9" fill="currentColor" opacity="0.85" font-family="ui-monospace,Menlo,Consolas,monospace">vec2&lt;f32&gt; + weight</text>
  </g>
</svg>

## Prerequisites

Before implementing the patterns below, you should have:

1. **A valid `GPUDevice`** with `maxStorageBufferBindingSize` and `maxComputeWorkgroupStorageSize` inspected against your grid dimensions — adapter negotiation is covered in [initializing WebGPU devices for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/).
2. **Working knowledge of WGSL `atomic<T>` types** — only `atomic<u32>` and `atomic<i32>` exist; there is no atomic float, which dictates the fixed-point encoding shown later.
3. **A Structure-of-Arrays input layout.** Aggregation consumes a tightly packed `array<vec2<f32>>` of positions (plus an optional `array<f32>` of weights), not an interleaved struct — the [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) reference explains why interleaving shifts every element off its 16-byte stride.
4. **A browser that ships WebGPU** — Chrome/Edge 113+, or Safari 18+ / Firefox behind their respective flags. Anything older must route through the [browser support fallback strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/).
5. **Coordinates already projected** into a single linear space (Web Mercator metres or normalized tile space). Aggregation hashes in projected space; mixing geographic degrees with metres corrupts the cell index.

## API and alignment reference

The fields and rules below govern every aggregation buffer. Atomic counters and the grid backing store are the constraints that bite first at GIS scale.

| Field / rule | Value | Why it matters for aggregation |
| --- | --- | --- |
| `GPUBufferUsage` for the grid | `STORAGE \| COPY_SRC \| COPY_DST` | `COPY_DST` clears the grid to zero each frame; `COPY_SRC` stages counts or centroids for optional readback. |
| WGSL `atomic<T>` | `u32` / `i32` only | No atomic float — accumulate weighted density as fixed-point `i32` and rescale on read. |
| `vec2<f32>` alignment | 8-byte align, 8-byte size | A packed `array<vec2<f32>>` of positions stays coalesced; never pad it to `vec4`. |
| `f32` / `u32` alignment | 4-byte align, 4-byte size | Per-cell counters in a flat `array<atomic<u32>>` pack with no implicit padding. |
| `var<workgroup>` budget | `maxComputeWorkgroupStorageSize` (≥ 16 KiB) | Bounds the size of a workgroup-local scratch grid used to absorb atomic contention. |
| `maxStorageBufferBindingSize` | ≥ 128 MiB (default) | A 4096×4096 `u32` grid is 64 MiB — request a higher limit before exceeding it in one binding. |
| `@workgroup_size` | ≤ `maxComputeInvocationsPerWorkgroup` (≥ 256) | 256 is the portable default for the point-scatter pass; the grid passes tile by cell. |
| `maxBufferSize` | ≥ 256 MiB (default) | Ten million `vec2<f32>` points is 80 MiB — past the default it must be requested or chunked. |

These tables scroll horizontally on narrow viewports. For authoritative wording on storage access and atomic ordering, consult the [W3C WebGPU specification](https://www.w3.org/TR/webgpu/) and the [WGSL specification](https://www.w3.org/TR/WGSL/).

## Implementation walkthrough

<figure>
<svg viewBox="0 0 851 268" role="img" aria-labelledby="ag-priv-t ag-priv-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="ag-priv-t">Global atomics versus workgroup-private histograms</title>
  <desc id="ag-priv-d">Two lanes compare two ways of accumulating a density histogram. In the global arrangement every invocation calls atomicAdd directly on the shared output bins, so all 256 lanes in a workgroup contend for the same few addresses and the hardware serialises them. In the privatized arrangement each workgroup first accumulates into its own copy of the bins in fast workgroup memory, synchronises once at a barrier, and then performs one atomicAdd per bin into the global output — turning hundreds of contended atomics into a handful.</desc>
  <defs>
    <marker id="ag-priv-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="851" height="268" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">HISTOGRAM ACCUMULATION · TWO STRATEGIES</text>
  <rect x="24" y="38" width="803" height="85" rx="10" fill="none" stroke="currentColor" stroke-width="1.2" opacity="0.28"/>
  <text x="34" y="84" font-size="11.5" font-weight="700" fill="currentColor" opacity="0.85">Global atomics</text>
  <rect x="24" y="137" width="803" height="85" rx="10" fill="none" stroke="currentColor" stroke-width="1.2" opacity="0.28"/>
  <text x="34" y="184" font-size="11.5" font-weight="700" fill="currentColor" opacity="0.85">Privatized</text>
  <rect x="135" y="46" width="208" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="239" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">256 lanes read points</text>
  <text x="239" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">one point per invocation</text>
  <rect x="377" y="46" width="208" height="69" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="481" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">atomicAdd on global bins</text>
  <text x="481" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">heavy address contention</text>
  <rect x="619" y="46" width="208" height="69" rx="10" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="2"/>
  <text x="723" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Hardware serialises</text>
  <text x="723" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">throughput collapses on hot bins</text>
  <rect x="135" y="145" width="208" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="239" y="170" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">256 lanes read points</text>
  <text x="239" y="192" text-anchor="middle" font-size="10" fill="var(--ink)">one point per invocation</text>
  <rect x="377" y="145" width="208" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="481" y="170" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">atomicAdd on workgroup bins</text>
  <text x="481" y="192" text-anchor="middle" font-size="10" fill="var(--ink)">var&lt;workgroup&gt; · fast memory</text>
  <rect x="619" y="145" width="208" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="723" y="170" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">One merge per bin</text>
  <text x="723" y="192" text-anchor="middle" font-size="10" fill="var(--ink)">after workgroupBarrier()</text>
  <line x1="347" y1="80" x2="371" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#ag-priv-a)"/>
  <line x1="589" y1="80" x2="613" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#ag-priv-a)"/>
  <line x1="347" y1="180" x2="371" y2="180" stroke="currentColor" stroke-width="2" marker-end="url(#ag-priv-a)"/>
  <line x1="589" y1="180" x2="613" y2="180" stroke="currentColor" stroke-width="2" marker-end="url(#ag-priv-a)"/>
  <text x="24" y="260" font-size="10.5" fill="currentColor" opacity="0.8">Workgroup storage is limited (16 KiB is a common floor), which caps how many bins a workgroup can privatize.</text>
</svg>
<figcaption>Privatization does not remove the atomics, it moves them. The contended ones run against workgroup memory, which is fast and local, and only the merge touches global memory — once per bin per workgroup rather than once per point.</figcaption>
</figure>

The pipeline is two passes over one shared grid buffer: pass one scatters points into per-cell accumulators with atomics; pass two reads the raw grid, normalizes it, and applies kernel smoothing into the output the renderer samples. Everything stays resident in VRAM.

### Step 1 — Allocate the grid and clear it per frame

The grid is a flat `array<atomic<u32>>` of `gridW * gridH` cells. Allocate it once at the worst case and zero it each frame with `clearBuffer` rather than reallocating — mid-frame `createBuffer` calls are what fragment VRAM across zoom levels.

```typescript
const gridW = 1024;
const gridH = 1024;
const cellCount = gridW * gridH;

// One u32 accumulator per cell; flat row-major layout.
const gridBuffer = device.createBuffer({
  size: cellCount * 4,
  usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
});

// Grid extent in projected space, fed to the hash. vec4: min_x, min_y, max_x, max_y.
const extentUniform = device.createBuffer({
  size: 16,
  usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
});

function clearGrid(encoder: GPUCommandEncoder): void {
  encoder.clearBuffer(gridBuffer); // zero every cell before scatter; stale counts corrupt the frame
}
```

### Step 2 — Hash points into cells and accumulate atomically

The scatter kernel runs one invocation per point. It maps a `vec2<f32>` position to a cell via a linear spatial hash, then claims the cell with `atomicAdd`. Because there is no atomic float, weighted density is encoded as fixed-point: multiply the weight by a fixed scale and add as `u32` (or `i32` when weights can be negative).

```wgsl
@group(0) @binding(0) var<storage, read>       positions: array<vec2<f32>>;
@group(0) @binding(1) var<storage, read>       weights:   array<f32>;
@group(0) @binding(2) var<storage, read_write> grid:      array<atomic<u32>>;
@group(0) @binding(3) var<uniform>             extent:    vec4<f32>; // min_x,min_y,max_x,max_y

const GRID_W: u32 = 1024u;
const GRID_H: u32 = 1024u;
const WEIGHT_SCALE: f32 = 256.0; // fixed-point factor: encode f32 weight as u32

@compute @workgroup_size(256)
fn scatter(@builtin(global_invocation_id) gid: vec3<u32>) {
    let i = gid.x;
    if (i >= arrayLength(&positions)) { return; } // guard the ragged tail workgroup

    let p = positions[i];
    let span = vec2<f32>(extent.z - extent.x, extent.w - extent.y);

    // Normalize to [0,1) then scale to cell coordinates. Points outside the
    // extent are dropped, not clamped, so the border bins are not inflated.
    let n = (p - extent.xy) / span;
    if (n.x < 0.0 || n.x >= 1.0 || n.y < 0.0 || n.y >= 1.0) { return; }

    let cx = u32(n.x * f32(GRID_W));
    let cy = u32(n.y * f32(GRID_H));
    let cell = cy * GRID_W + cx;                 // row-major flatten

    let amount = u32(weights[i] * WEIGHT_SCALE); // fixed-point weighted contribution
    atomicAdd(&grid[cell], amount);              // lock-free parallel accumulation
}
```

Dropping out-of-bounds points rather than clamping them is the spatial-data-specific choice: clamping piles every off-grid ping onto the edge cells and produces a bright false rim around the heatmap.

### Step 3 — Cut atomic contention with workgroup-local scratch

At high density, thousands of points landing in the same cell serialize on one global atomic. For grids small enough to fit `maxComputeWorkgroupStorageSize`, accumulate into a `var<workgroup>` scratch grid first, `workgroupBarrier()`, then flush each cell to global memory with a single atomic per workgroup. This trades many contended global atomics for many cheap local ones plus one global flush.

```wgsl
const TILE: u32 = 64u; // 64*64 u32 scratch = 16 KiB, within the guaranteed budget
var<workgroup> scratch: array<atomic<u32>, TILE * TILE>;

@compute @workgroup_size(256)
fn scatter_tiled(@builtin(global_invocation_id) gid: vec3<u32>,
                 @builtin(local_invocation_index) lid: u32) {
    // Zero the local scratch cooperatively before any thread accumulates.
    for (var s = lid; s < TILE * TILE; s += 256u) {
        atomicStore(&scratch[s], 0u);
    }
    workgroupBarrier(); // all scratch cells zeroed before scatter begins

    let i = gid.x;
    if (i < arrayLength(&positions)) {
        // ... hash to a tile-local cell index `local_cell` (same hash as Step 2,
        //     restricted to this workgroup's spatial tile) ...
        let local_cell = hash_local(positions[i]);
        atomicAdd(&scratch[local_cell], u32(weights[i] * WEIGHT_SCALE));
    }
    workgroupBarrier(); // every local accumulation visible before the flush

    // Flush local sums to the global grid: one global atomic per non-empty cell.
    for (var s = lid; s < TILE * TILE; s += 256u) {
        let v = atomicLoad(&scratch[s]);
        if (v != 0u) {
            atomicAdd(&grid[global_index(s)], v);
        }
    }
}
```

The two barriers are load-bearing: the first guarantees the scratch is zeroed before any thread writes, the second guarantees every local add is visible before the flush reads it. Skipping either yields nondeterministic undercounts. Atomic ordering across drivers follows the [WGSL specification](https://www.w3.org/TR/WGSL/), so the flush is correct under maximum contention.

### Step 4 — Normalize and smooth in a second pass

The raw grid holds fixed-point sums. A second pass, dispatched one invocation per cell, divides out `WEIGHT_SCALE`, applies a separable Gaussian to spread point mass into a continuous density field, and writes the result to the buffer or storage texture the renderer samples. A Gaussian kernel at radius $r$ weights neighbour cell $(dx, dy)$ by

$$ w(dx, dy) = \exp\!\left(-\frac{dx^2 + dy^2}{2\sigma^2}\right) $$

normalized so the weights sum to one. Running it separably — horizontal then vertical — drops the cost from $O(r^2)$ to $O(r)$ per cell.

```wgsl
@group(0) @binding(0) var<storage, read>       grid_in:  array<u32>;
@group(0) @binding(1) var<storage, read_write> grid_out: array<f32>;

const GRID_W: u32 = 1024u;
const GRID_H: u32 = 1024u;
const WEIGHT_SCALE: f32 = 256.0;
const RADIUS: i32 = 4;
const SIGMA: f32 = 2.0;

@compute @workgroup_size(16, 16)
fn smooth(@builtin(global_invocation_id) gid: vec3<u32>) {
    if (gid.x >= GRID_W || gid.y >= GRID_H) { return; } // guard the grid border

    var acc: f32 = 0.0;
    var norm: f32 = 0.0;
    let cx = i32(gid.x);
    let cy = i32(gid.y);

    for (var dy = -RADIUS; dy <= RADIUS; dy++) {
        for (var dx = -RADIUS; dx <= RADIUS; dx++) {
            let sx = cx + dx;
            let sy = cy + dy;
            if (sx < 0 || sx >= i32(GRID_W) || sy < 0 || sy >= i32(GRID_H)) { continue; }
            let w = exp(-f32(dx * dx + dy * dy) / (2.0 * SIGMA * SIGMA));
            let raw = f32(grid_in[u32(sy) * GRID_W + u32(sx)]) / WEIGHT_SCALE;
            acc += raw * w;
            norm += w;
        }
    }
    grid_out[gid.y * GRID_W + gid.x] = acc / max(norm, 1e-6); // guard divide-by-zero on empty cells
}
```

A 2D dispatch (`@workgroup_size(16, 16)`) is the natural fit for a grid pass: each invocation owns one cell and reads a local neighbourhood, which keeps the per-workgroup texture reads coalesced. For production, split the symmetric kernel into two separable 1D passes over a scratch grid.

### Step 5 — Reduce to clustered centroids (optional)

When the output is points rather than a field — clustered markers on a map — accumulate a weighted position sum and a count per cell, then divide. Because there is no atomic float, encode each coordinate sum as fixed-point `i32` so it survives `atomicAdd`. The weighted centroid of cell $c$ is

$$ \bar{\mathbf{x}}_c = \frac{\sum_{i \in c} w_i \, \mathbf{x}_i}{\sum_{i \in c} w_i} $$

```wgsl
@group(0) @binding(0) var<storage, read>       positions: array<vec2<f32>>;
@group(0) @binding(1) var<storage, read_write> sum_x:     array<atomic<i32>>;
@group(0) @binding(2) var<storage, read_write> sum_y:     array<atomic<i32>>;
@group(0) @binding(3) var<storage, read_write> counts:    array<atomic<u32>>;

const COORD_SCALE: f32 = 1000.0; // fixed-point: sub-metre precision in i32 metres

@compute @workgroup_size(256)
fn accumulate_centroids(@builtin(global_invocation_id) gid: vec3<u32>) {
    let i = gid.x;
    if (i >= arrayLength(&positions)) { return; }
    let p = positions[i];
    let cell = hash_cell(p);                          // same hash as the density pass
    atomicAdd(&sum_x[cell], i32(p.x * COORD_SCALE));  // fixed-point coordinate sum
    atomicAdd(&sum_y[cell], i32(p.y * COORD_SCALE));
    atomicAdd(&counts[cell], 1u);
}
```

A final divide pass turns the three buffers into a compact list of `vec2<f32>` centroids plus weights, which binds directly as instance attributes. The asynchronous orchestration that keeps this chain off the render-blocking path lives in [async dispatch patterns for spatial clustering](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/async-dispatch-patterns-for-spatial-clustering/).

### Step 6 — Hand off without a readback

The smoothed grid is already in VRAM, so bind it straight as a sampled texture or storage buffer for the render pass — never copy it to the CPU just to upload it again. Only read back when the CPU genuinely needs the values (cluster labels, a legend scale), and then through a dedicated staging buffer.

```typescript
function aggregate(extent: Float32Array): void {
  device.queue.writeBuffer(extentUniform, 0, extent);

  const encoder = device.createCommandEncoder();
  clearGrid(encoder); // Step 1: zero before scatter

  const scatter = encoder.beginComputePass();
  scatter.setPipeline(scatterPipeline);
  scatter.setBindGroup(0, scatterBindGroup);
  scatter.dispatchWorkgroups(Math.ceil(pointCount / 256));
  scatter.end();

  const smooth = encoder.beginComputePass();
  smooth.setPipeline(smoothPipeline);
  smooth.setBindGroup(0, smoothBindGroup);
  smooth.dispatchWorkgroups(Math.ceil(gridW / 16), Math.ceil(gridH / 16));
  smooth.end();

  device.queue.submit([encoder.finish()]);
  // grid_out is now bindable as render input — no readback, no PCIe round-trip.
}
```

Recording both passes into one command encoder lets the driver schedule the scatter and the smooth back to back; the buffer dependency between them is honored without an explicit barrier in WebGPU's submission model.

## Memory and performance implications

<figure>
<svg viewBox="0 0 871 404" role="img" aria-labelledby="ag-bins-t ag-bins-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="ag-bins-t">What privatization does to a skewed histogram</title>
  <desc id="ag-bins-d">A bar chart in microseconds for accumulating four million points into a 256-bin density grid, under two distributions. With a uniform distribution, global atomics take about 620 microseconds and the privatized version about 240. With a skewed distribution where a third of the points fall into one bin, global atomics take about 3100 microseconds because that bin serialises, while the privatized version takes about 300 — nearly unchanged, because the contention is absorbed inside each workgroup.</desc>
  <defs>
    <marker id="ag-bins-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="871" height="404" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">FOUR MILLION POINTS · 256 BINS · µs</text>
  <rect x="141.0" y="58" width="124.0" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="24" y="76" font-size="11.5" font-weight="700" fill="currentColor">Uniform</text>
  <text x="24" y="92" font-size="11.5" font-weight="700" fill="currentColor">global atomics</text>
  <text x="275" y="83" font-size="11" fill="currentColor" opacity="0.9">620 µs</text>
  <rect x="141.0" y="126" width="48.0" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="144" font-size="11.5" font-weight="700" fill="currentColor">Uniform</text>
  <text x="24" y="160" font-size="11.5" font-weight="700" fill="currentColor">privatized</text>
  <text x="199" y="151" font-size="11" fill="currentColor" opacity="0.9">240 µs</text>
  <rect x="141.0" y="194" width="620.0" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="24" y="212" font-size="11.5" font-weight="700" fill="currentColor">Skewed</text>
  <text x="24" y="228" font-size="11.5" font-weight="700" fill="currentColor">global atomics</text>
  <text x="771" y="219" font-size="11" fill="currentColor" opacity="0.9">3100 µs</text>
  <rect x="141.0" y="262" width="60.0" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="280" font-size="11.5" font-weight="700" fill="currentColor">Skewed</text>
  <text x="24" y="296" font-size="11.5" font-weight="700" fill="currentColor">privatized</text>
  <text x="211" y="287" font-size="11" fill="currentColor" opacity="0.9">300 µs</text>
  <line x1="141" y1="324" x2="781" y2="324" stroke="currentColor" stroke-width="1.2" opacity="0.5"/>
  <text x="141" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">0</text>
  <text x="301" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">800</text>
  <text x="461" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">1600</text>
  <text x="621" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">2400</text>
  <text x="781" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">3200 µs</text>
  <rect x="141" y="363" width="11" height="11" rx="2" fill="var(--coral-soft)" stroke="var(--coral)"/>
  <text x="158" y="372" font-size="10" fill="currentColor" opacity="0.85">global atomics</text>
  <rect x="257" y="363" width="11" height="11" rx="2" fill="var(--moss-soft)" stroke="var(--moss)"/>
  <text x="274" y="372" font-size="10" fill="currentColor" opacity="0.85">workgroup-private</text>
  <text x="24" y="398" font-size="10.5" fill="currentColor" opacity="0.78">Modelled proportions. The ratio matters, not the absolute numbers, and the skew ratio is what drives it.</text>
</svg>
<figcaption>Uniform data hides the problem. Real geographic data is never uniform — population, traffic and sensor readings all pile into a few cells — so the skewed row is the one that predicts production behaviour, and it is where privatization stops being an optimisation and becomes a requirement.</figcaption>
</figure>

A `vec2<f32>` position costs 8 bytes per point: 80 MiB at ten million points, before the optional 4-byte weight. The grid is independent of point count — a 1024×1024 `u32` grid is 4 MiB, a 4096×4096 grid is 64 MiB — so VRAM scales with resolution, not data volume, which is what makes GPU aggregation cheap on the output side even for huge inputs. Budget a second grid of equal size for the smoothed output and, for centroids, three accumulator buffers of `cellCount` entries each.

The dominant cost is atomic contention, not arithmetic. With $N$ points over a grid of $C$ cells, the expected points per cell is $N/C$; when a few hot cells absorb a disproportionate share — a dense city centre against a sparse rural extent — those cells serialize and dictate the pass time. The workgroup-local scratch of Step 3 is the lever: it converts $k$ contended global atomics on a hot cell into $k$ local atomics plus one global flush, and the gain grows with the skew of the distribution. `@workgroup_size(256)` is the portable default for the scatter pass; the `16×16` two-dimensional shape fits the grid passes. Picking the size that actually maximizes occupancy for your survival ratio and device class is the subject of the dispatch-tuning work in [optimization flags for compute dispatches](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/optimization-flags-for-compute-dispatches/).

Transfer cost is the other half. Uploading 80 MiB of points with `writeBuffer` is not free; for streaming feeds, append only the changed chunk with `copyBufferToBuffer` and recycle the allocation across frames rather than reuploading the whole set. Keeping the grid on the GPU — sampled directly by the renderer — removes the single largest cost, the readback of the grid over the PCIe bus. When repeated reallocation across zoom levels does start fragmenting VRAM, the ring-buffer and compaction strategy in [reducing GPU memory fragmentation during spatial aggregation](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/reducing-gpu-memory-fragmentation-during-spatial-aggregation/) keeps the footprint predictable.

## Failure modes and diagnostics

- **`GPUValidationError` on dispatch — grid binding too large.** A 4096×4096 `u32` grid is 64 MiB; two of them plus accumulators can cross `maxStorageBufferBindingSize` in one binding. Detection: the error surfaces synchronously at `submit`. Fix: request a higher limit at device creation, or tile the grid into multiple bindings and dispatch per tile.
- **Stale density across frames.** Forgetting `clearBuffer` on the grid leaves the previous frame's counts, so the heatmap only ever brightens. Detection: density grows monotonically and never decays on pan. Fix: zero the grid every frame before the scatter pass (Step 1).
- **Atomic counter overflow.** Fixed-point weights times a hot cell's point count can exceed `u32` range, wrapping the accumulator to a near-zero value — the hottest cell reads as cold. Detection: the densest region shows a dark hole. Fix: lower `WEIGHT_SCALE`, or accumulate into `atomic<u32>` with a saturating check, or pre-aggregate with the workgroup scratch so the global add is a partial sum.
- **Bright false rim around the grid.** Clamping out-of-bounds points to the nearest edge cell instead of dropping them piles every off-extent ping onto the border. Detection: a hot frame around an otherwise sparse map. Fix: drop points outside `[0,1)` in normalized space (Step 2), never clamp.
- **Nondeterministic undercounts.** A missing `workgroupBarrier()` between scratch-zero and scatter, or between scatter and flush, lets some adds race the read. Detection: cell totals differ run to run for identical input. Fix: keep both barriers in the tiled scatter (Step 3).
- **Silently wrong bins from misalignment.** Interleaving an `f32` weight into the position buffer shifts every `vec2<f32>` off its 8-byte stride, so the hash reads garbage coordinates and bins points into the wrong cells without erroring. Detection: a plausible-looking but spatially scrambled heatmap. Fix: keep positions and weights in separate tightly packed buffers and verify strides against [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/).
- **Device lost mid-dispatch.** An oversized grid pass can trip a driver TDR watchdog, invalidating every buffer and pipeline. Detection: `device.lost` resolves with a reason. Fix: recreate the device and re-upload through the [fallback routing strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/), and cap per-dispatch work so a single pass stays inside the watchdog window.

## Continue in this section

- [Reducing GPU Memory Fragmentation During Spatial Aggregation](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/reducing-gpu-memory-fragmentation-during-spatial-aggregation/) — ring buffers, compaction passes, and `GPUBuffer` lifetime management that keep VRAM predictable as grids resize across zoom levels.
- [Parallel Histogram Binning for GPU Heatmaps](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/parallel-histogram-binning-for-gpu-heatmaps/) — privatized workgroup-local bins flushed to a global histogram, cutting atomic contention on dense heatmap cells.
- [Computing Kernel Density Estimates on the GPU](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/computing-kernel-density-estimates-on-the-gpu/) — a separable blur over a binned grid, and whether the bandwidth is measured in pixels or in metres.

## Related

- [Geometry Filtering with WGSL Compute Shaders](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/) — the filtering stage that feeds compacted survivors into the aggregation passes here.
- [Async Dispatch Patterns for Spatial Clustering](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/async-dispatch-patterns-for-spatial-clustering/) — keep the scatter, normalize, and centroid passes off the render-blocking path.
- [Optimization Flags for Compute Dispatches](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/optimization-flags-for-compute-dispatches/) — dispatch and pipeline tuning that compounds with the workgroup sizing chosen here.
- [Memory Alignment for Spatial Data Buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) — the alignment rules that keep packed position and weight buffers correct and coalesced.
- [deck.gl Layer Integration with WebGPU](https://www.spatialvisualization.org/framework-integration-backend-synchronization/deckgl-layer-integration-with-webgpu/) — binding aggregated grids and centroids as layer data without leaving VRAM.

Up: [Spatial Compute Shaders & Geometry Pipelines](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/)
