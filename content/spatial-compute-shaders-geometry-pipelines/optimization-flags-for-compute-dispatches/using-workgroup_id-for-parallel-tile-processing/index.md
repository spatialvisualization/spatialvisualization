---
title: "Using @workgroup_id for Parallel Tile Processing"
description: "Map @workgroup_id to disjoint spatial tiles in WebGPU: a WGSL kernel, a grid-sizing table, the modes that corrupt tiles, and GeoParquet alignment."
slug: using-workgroup_id-for-parallel-tile-processing
type: article
breadcrumb: "Parallel Tile Processing"
datePublished: 2025-09-26
dateModified: 2026-06-26
---

# Using `@workgroup_id` for Parallel Tile Processing in WebGPU Spatial Pipelines

When a continent-scale point cloud is partitioned into a regular tile grid and handed to a single compute dispatch, the one mapping that decides whether the pass scales or corrupts its output is how each workgroup discovers *which tile it owns*. WebGPU gives every workgroup a read-only `@builtin(workgroup_id)` — a `vec3<u32>` index into the dispatch grid — and the entire correctness of parallel tile processing rests on turning that index into a deterministic, non-overlapping slice of the spatial dataset. Get the offset arithmetic right and a thousand workgroups read disjoint tile buffers with no synchronisation; get it wrong and you produce double-counted features, visible seams between tiles, and atomic contention that serialises the whole pass. This page shows the exact `@workgroup_id` → tile-offset derivation, the values you must tune around it, and the spatial-data-specific ways it fails.

This is one technique within [Optimization Flags for Compute Dispatches](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/optimization-flags-for-compute-dispatches/), and it assumes you already understand why a [compute pass is scheduled differently from a render pass](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/).

## The sub-problem: deterministic tile ownership

A 2D dispatch launches `(groupCountX, groupCountY)` workgroups. WebGPU guarantees each one receives a unique `workgroup_id` in that range but makes **no guarantee about execution order or concurrency**. That means a tile partition is only safe if every workgroup writes to memory derived solely from its own `workgroup_id` — no shared cursor, no overlapping ranges. The job is to convert the 2D logical index into a flat tile offset, fetch that tile's bounds and primitive range, and process only those primitives. Reserve `workgroup_id.z` for an orthogonal axis (LOD level, time step, or spectral band) so a single dispatch can sweep a 3D problem without re-encoding.

<svg viewBox="0 0 960 472" role="img" aria-labelledby="wgid-t wgid-d" xmlns="http://www.w3.org/2000/svg" style="max-width:940px;margin:1.5rem auto;display:block;font-family:inherit">
  <title id="wgid-t">Deriving a disjoint primitive slice from @workgroup_id</title>
  <desc id="wgid-d">A 4 by 3 dispatch grid of workgroups, each labelled with its workgroup_id.x and workgroup_id.y. The workgroup at (2,1) is highlighted. A flatten step computes tile_index = wg_id.x + wg_id.y times grid_width = 2 + 1 times 4 = 6. That index reads tile_bounds[6], used for an AABB viewport cull, and tile_ranges[6] = start 412, count 37. The range selects tile 6's contiguous, non-overlapping slice [412, 449) of the sorted primitive buffer, where every other tile owns its own disjoint segment so no two workgroups touch the same memory.</desc>
  <defs>
    <marker id="wgid-arr" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="960" height="472" fill="var(--canvas,#fbf8f2)"/>
  <!-- Stage 1: dispatch grid -->
  <rect x="14" y="50" width="280" height="250" rx="12" fill="currentColor" fill-opacity="0.03" stroke="currentColor" stroke-opacity="0.28" stroke-dasharray="5 4"/>
  <text x="154" y="38" text-anchor="middle" font-size="12.5" font-weight="600" fill="currentColor">Dispatch grid</text>
  <text x="154" y="70" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.8" font-family="ui-monospace,Menlo,Consolas,monospace">dispatchWorkgroups(4, 3, 1)</text>
  <text x="170" y="92" text-anchor="middle" font-size="10" fill="currentColor" opacity="0.7">workgroup_id.x →</text>
  <text x="34" y="200" text-anchor="middle" font-size="10" fill="currentColor" opacity="0.7" transform="rotate(-90 34 200)">workgroup_id.y →</text>
  <g font-size="11" text-anchor="middle">
    <!-- row 0 -->
    <rect x="62" y="104" width="50" height="50" rx="6" fill="var(--teal,#156a73)" fill-opacity="0.10" stroke="var(--teal,#156a73)" stroke-width="1.5"/><text x="87" y="133" fill="currentColor" opacity="0.8">0,0</text>
    <rect x="114" y="104" width="50" height="50" rx="6" fill="var(--teal,#156a73)" fill-opacity="0.10" stroke="var(--teal,#156a73)" stroke-width="1.5"/><text x="139" y="133" fill="currentColor" opacity="0.8">1,0</text>
    <rect x="166" y="104" width="50" height="50" rx="6" fill="var(--teal,#156a73)" fill-opacity="0.10" stroke="var(--teal,#156a73)" stroke-width="1.5"/><text x="191" y="133" fill="currentColor" opacity="0.8">2,0</text>
    <rect x="218" y="104" width="50" height="50" rx="6" fill="var(--teal,#156a73)" fill-opacity="0.10" stroke="var(--teal,#156a73)" stroke-width="1.5"/><text x="243" y="133" fill="currentColor" opacity="0.8">3,0</text>
    <!-- row 1 -->
    <rect x="62" y="156" width="50" height="50" rx="6" fill="var(--teal,#156a73)" fill-opacity="0.10" stroke="var(--teal,#156a73)" stroke-width="1.5"/><text x="87" y="185" fill="currentColor" opacity="0.8">0,1</text>
    <rect x="114" y="156" width="50" height="50" rx="6" fill="var(--teal,#156a73)" fill-opacity="0.10" stroke="var(--teal,#156a73)" stroke-width="1.5"/><text x="139" y="185" fill="currentColor" opacity="0.8">1,1</text>
    <rect x="166" y="156" width="50" height="50" rx="6" fill="var(--coral,#e0644d)" fill-opacity="0.22" stroke="var(--coral,#e0644d)" stroke-width="2.2"/><text x="191" y="185" fill="currentColor" font-weight="700">2,1</text>
    <rect x="218" y="156" width="50" height="50" rx="6" fill="var(--teal,#156a73)" fill-opacity="0.10" stroke="var(--teal,#156a73)" stroke-width="1.5"/><text x="243" y="185" fill="currentColor" opacity="0.8">3,1</text>
    <!-- row 2 -->
    <rect x="62" y="208" width="50" height="50" rx="6" fill="var(--teal,#156a73)" fill-opacity="0.10" stroke="var(--teal,#156a73)" stroke-width="1.5"/><text x="87" y="237" fill="currentColor" opacity="0.8">0,2</text>
    <rect x="114" y="208" width="50" height="50" rx="6" fill="var(--teal,#156a73)" fill-opacity="0.10" stroke="var(--teal,#156a73)" stroke-width="1.5"/><text x="139" y="237" fill="currentColor" opacity="0.8">1,2</text>
    <rect x="166" y="208" width="50" height="50" rx="6" fill="var(--teal,#156a73)" fill-opacity="0.10" stroke="var(--teal,#156a73)" stroke-width="1.5"/><text x="191" y="237" fill="currentColor" opacity="0.8">2,2</text>
    <rect x="218" y="208" width="50" height="50" rx="6" fill="var(--teal,#156a73)" fill-opacity="0.10" stroke="var(--teal,#156a73)" stroke-width="1.5"/><text x="243" y="237" fill="currentColor" opacity="0.8">3,2</text>
  </g>
  <text x="154" y="284" text-anchor="middle" font-size="9.5" font-style="italic" fill="currentColor" opacity="0.7">unique id, no guaranteed order</text>
  <!-- arrow grid -> flatten -->
  <line x1="270" y1="181" x2="320" y2="181" stroke="currentColor" stroke-width="2" marker-end="url(#wgid-arr)"/>
  <!-- Stage 2: flatten -->
  <rect x="322" y="138" width="206" height="86" rx="10" fill="var(--gold,#d99b27)" fill-opacity="0.13" stroke="var(--gold,#d99b27)" stroke-width="2"/>
  <text x="425" y="161" text-anchor="middle" font-size="12" font-weight="600" fill="currentColor">flatten (row-major)</text>
  <text x="425" y="184" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.9" font-family="ui-monospace,Menlo,Consolas,monospace">tile_index = x + y * grid_width</text>
  <text x="425" y="206" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">= 2 + 1 × 4 = 6</text>
  <!-- arrow flatten -> metadata -->
  <line x1="528" y1="181" x2="560" y2="181" stroke="currentColor" stroke-width="2" marker-end="url(#wgid-arr)"/>
  <!-- Stage 3: tile metadata lookup -->
  <rect x="562" y="118" width="184" height="56" rx="9" fill="var(--teal,#156a73)" fill-opacity="0.12" stroke="var(--teal,#156a73)" stroke-width="1.8"/>
  <text x="654" y="139" text-anchor="middle" font-size="11" font-weight="600" fill="currentColor">tile_bounds[6]</text>
  <text x="654" y="157" text-anchor="middle" font-size="9" fill="currentColor" opacity="0.85" font-family="ui-monospace,Menlo,Consolas,monospace">AABB → viewport cull</text>
  <rect x="562" y="188" width="184" height="56" rx="9" fill="var(--coral,#e0644d)" fill-opacity="0.13" stroke="var(--coral,#e0644d)" stroke-width="1.8"/>
  <text x="654" y="209" text-anchor="middle" font-size="11" font-weight="600" fill="currentColor">tile_ranges[6]</text>
  <text x="654" y="227" text-anchor="middle" font-size="9" fill="currentColor" opacity="0.9" font-family="ui-monospace,Menlo,Consolas,monospace">start 412 · count 37</text>
  <!-- dashed arrow ranges -> buffer slice -->
  <path d="M682 244 V300 H682" fill="none" stroke="currentColor" stroke-width="1.6" stroke-dasharray="4 4" opacity="0.8" marker-end="url(#wgid-arr)"/>
  <text x="762" y="276" text-anchor="middle" font-size="9.5" font-style="italic" fill="currentColor" opacity="0.7">selects [412, 449)</text>
  <!-- Stage 4: sorted primitive buffer -->
  <rect x="14" y="318" width="932" height="138" rx="12" fill="currentColor" fill-opacity="0.03" stroke="currentColor" stroke-opacity="0.28" stroke-dasharray="5 4"/>
  <text x="480" y="340" text-anchor="middle" font-size="12" font-weight="600" fill="currentColor">Sorted primitive buffer — each tile owns one contiguous, non-overlapping slice</text>
  <g font-size="10" text-anchor="middle">
    <rect x="40" y="360" width="100" height="40" rx="5" fill="var(--teal,#156a73)" fill-opacity="0.10" stroke="var(--teal,#156a73)" stroke-width="1.4"/><text x="90" y="384" fill="currentColor" opacity="0.8">tile 0</text>
    <rect x="140" y="360" width="90" height="40" rx="5" fill="var(--teal,#156a73)" fill-opacity="0.10" stroke="var(--teal,#156a73)" stroke-width="1.4"/><text x="185" y="384" fill="currentColor" opacity="0.8">tile 1</text>
    <rect x="230" y="360" width="130" height="40" rx="5" fill="var(--teal,#156a73)" fill-opacity="0.10" stroke="var(--teal,#156a73)" stroke-width="1.4"/><text x="295" y="384" fill="currentColor" opacity="0.8">tile 2</text>
    <rect x="360" y="360" width="80" height="40" rx="5" fill="var(--teal,#156a73)" fill-opacity="0.10" stroke="var(--teal,#156a73)" stroke-width="1.4"/><text x="400" y="384" fill="currentColor" opacity="0.8">tile 3</text>
    <rect x="440" y="360" width="110" height="40" rx="5" fill="var(--teal,#156a73)" fill-opacity="0.10" stroke="var(--teal,#156a73)" stroke-width="1.4"/><text x="495" y="384" fill="currentColor" opacity="0.8">tile 4</text>
    <rect x="550" y="360" width="70" height="40" rx="5" fill="var(--teal,#156a73)" fill-opacity="0.10" stroke="var(--teal,#156a73)" stroke-width="1.4"/><text x="585" y="384" fill="currentColor" opacity="0.8">tile 5</text>
    <rect x="620" y="360" width="124" height="40" rx="5" fill="var(--coral,#e0644d)" fill-opacity="0.22" stroke="var(--coral,#e0644d)" stroke-width="2.2"/><text x="682" y="380" fill="currentColor" font-weight="700">tile 6</text><text x="682" y="394" fill="currentColor" opacity="0.85" font-size="8.5" font-family="ui-monospace,Menlo,Consolas,monospace">[412,449)</text>
    <rect x="744" y="360" width="160" height="40" rx="5" fill="var(--teal,#156a73)" fill-opacity="0.10" stroke="var(--teal,#156a73)" stroke-width="1.4"/><text x="824" y="384" fill="currentColor" opacity="0.8">tile 7</text>
  </g>
  <text x="480" y="430" text-anchor="middle" font-size="9.5" font-style="italic" fill="currentColor" opacity="0.7">64 invocations stride the slice · atomicAdd compacts survivors · no two workgroups share memory</text>
</svg>

## Runnable reference implementation

<figure>
<svg viewBox="0 0 539 282" role="img" aria-labelledby="wid-map-t wid-map-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="wid-map-t">A 2D workgroup grid mapped onto a tile pyramid level</title>
  <desc id="wid-map-d">A six by four grid of map tiles, each owned by exactly one workgroup addressed by its workgroup_id x and y components. Six tiles are shaded to mark the ones intersecting the current viewport; the rest are outside it. Because ownership is derived from the built-in workgroup id rather than a counter, every tile is claimed exactly once with no atomics and no coordination between workgroups, and the tiles outside the viewport exit on their first instruction.</desc>
  <defs>
    <marker id="wid-map-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="539" height="282" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">workgroup_id.xy → TILE OWNERSHIP</text>
  <rect x="24" y="46" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="68" y="46" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="112" y="46" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="156" y="46" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="200" y="46" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="244" y="46" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="24" y="90" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="68" y="90" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="112" y="90" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="156" y="90" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="200" y="90" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="244" y="90" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="24" y="134" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="68" y="134" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="112" y="134" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="156" y="134" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="200" y="134" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="244" y="134" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="24" y="178" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="68" y="178" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="112" y="178" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="156" y="178" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="200" y="178" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="244" y="178" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <text x="318" y="66" font-size="10.5" fill="currentColor" opacity="0.85">dispatchWorkgroups(6, 4, 1)</text>
  <text x="318" y="88" font-size="10.5" fill="currentColor" opacity="0.85">one workgroup owns one tile</text>
  <text x="318" y="110" font-size="10.5" fill="currentColor" opacity="0.85">no atomics, no work queue</text>
  <text x="318" y="132" font-size="10.5" fill="currentColor" opacity="0.85">off-screen tiles exit at once</text>
  <rect x="24" y="243" width="11" height="11" rx="2" fill="var(--teal-soft)" stroke="var(--teal)"/>
  <text x="41" y="252" font-size="10" fill="currentColor" opacity="0.85">inside the viewport</text>
  <rect x="159" y="243" width="11" height="11" rx="2" fill="var(--None-soft)" stroke="var(--None)"/>
  <text x="176" y="252" font-size="10" fill="currentColor" opacity="0.85">outside — exits immediately</text>
  <text x="24" y="272" font-size="10.5" fill="currentColor" opacity="0.78">Dispatch the full grid and let non-visible tiles return early — it beats building a compacted work list.</text>
</svg>
<figcaption>Deriving ownership from <code>workgroup_id</code> makes the mapping total and disjoint by construction: every tile has exactly one owner, no two workgroups contend, and no atomic is needed to hand out work.</figcaption>
</figure>

The kernel below takes a grid of pre-partitioned tiles, derives the owning tile from `@workgroup_id`, early-exits tiles outside the viewport, and compacts surviving primitives into a contiguous output buffer. Each invocation within the workgroup handles one primitive of the tile.

```wgsl
// Tile metadata: xy = min corner, zw = max corner (world units), one entry per tile.
@group(0) @binding(0) var<storage, read>       tile_bounds: array<vec4<f32>>;
// Flat list of every tile's first primitive index + primitive count: x = start, y = count.
@group(0) @binding(1) var<storage, read>       tile_ranges: array<vec2<u32>>;
// Source primitives, Structure-of-Arrays friendly: xy = position, zw = packed attributes.
@group(0) @binding(2) var<storage, read>       primitives:  array<vec4<f32>>;
// Compacted survivors written here; out_count tracks the running write head.
@group(0) @binding(3) var<storage, read_write> filtered:    array<vec4<f32>>;
@group(0) @binding(4) var<storage, read_write> out_count:   atomic<u32>;
// Dispatch + view uniforms passed from the host every frame.
@group(0) @binding(5) var<uniform>             view: Uniforms;

struct Uniforms {
    grid_width:  u32,        // tiles across — used to flatten workgroup_id.xy
    grid_height: u32,
    viewport:    vec4<f32>,  // current visible AABB in world units
};

const TILE_THREADS: u32 = 64u; // must equal @workgroup_size product

fn aabb_overlaps(a: vec4<f32>, b: vec4<f32>) -> bool {
    return a.x <= b.z && a.z >= b.x && a.y <= b.w && a.w >= b.y;
}

@compute @workgroup_size(64, 1, 1)
fn process_tile(
    @builtin(workgroup_id)            wg_id: vec3<u32>,
    @builtin(local_invocation_index)  lid:   u32,
) {
    // 1. Flatten the 2D tile index. Row-major must match the host's tile layout.
    let tile_index = wg_id.x + wg_id.y * view.grid_width;

    // 2. Guard the padded tail: ceil division over-launches the last row/column.
    if (tile_index >= view.grid_width * view.grid_height) { return; }

    // 3. Cull the whole workgroup before touching primitive data.
    let bounds = tile_bounds[tile_index];
    if (!aabb_overlaps(bounds, view.viewport)) { return; }

    // 4. Each invocation strides across the tile's primitive range.
    let range = tile_ranges[tile_index];   // x = start offset, y = count
    var i = lid;
    while (i < range.y) {
        let prim = primitives[range.x + i];
        // Per-primitive predicate (point-in-viewport shown; swap for clip/LOD tests).
        if (prim.x >= view.viewport.x && prim.x <= view.viewport.z &&
            prim.y >= view.viewport.y && prim.y <= view.viewport.w) {
            // 5. Atomic compaction yields a packed output, no CPU defrag needed.
            let slot = atomicAdd(&out_count, 1u);
            filtered[slot] = prim;
        }
        i = i + TILE_THREADS;
    }
}
```

Host side, the dispatch grid is derived from the tile grid with ceiling division so partial edge tiles are never dropped:

```typescript
// tileGrid was produced by the data-prep step; one workgroup per tile.
const groupCountX = tileGrid.cols; // grid is already tile-granular, not pixel-granular
const groupCountY = tileGrid.rows;

device.queue.writeBuffer(uniformBuffer, 0, new Uint32Array([
  tileGrid.cols,
  tileGrid.rows,
]));

const pass = encoder.beginComputePass();
pass.setPipeline(tilePipeline);
pass.setBindGroup(0, tileBindGroup);
pass.dispatchWorkgroups(groupCountX, groupCountY, 1);
pass.end();
```

Because the host launches exactly one workgroup per tile, `workgroup_id.xy` *is* the tile coordinate — no per-thread offset multiply is needed at the grid level, and the in-shader stride loop in step 4 handles tiles whose primitive count exceeds the 64-thread workgroup. The compaction write head uses a single global atomic; when tile density is high, replace it with a workgroup-local count plus one `atomicAdd` per workgroup, exactly as covered in [Optimization Flags for Compute Dispatches](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/optimization-flags-for-compute-dispatches/).

## Parameter and configuration reference

Every tunable in the code above, with guidance for geospatial workloads:

| Value | Where | Spatial-workload guidance |
| --- | --- | --- |
| `@workgroup_size(64, 1, 1)` | WGSL entry point | Match a divisor-friendly multiple of the warp/wavefront width (32 NVIDIA, 64 AMD). 64 is the safe default for irregular vector tiles; drop to 32 on mobile SoCs to avoid register spills. |
| `TILE_THREADS` | WGSL const | Must equal the product of `@workgroup_size`. The stride loop reads it; a mismatch silently skips or re-reads primitives. |
| `grid_width` / `grid_height` | uniform | Tiles across/down. Must be `ceil(extent / tileSize)`; pad so no primitive falls outside the grid. Pass as a uniform, never hard-code, so viewport zoom can re-tile at runtime. |
| `workgroup_id.z` | dispatch | Reserve for LOD level, time step, or spectral band. Leave at depth 1 for a flat tile sweep. |
| Tile size (world units) | data-prep | Target ~256–4096 primitives per tile. Too small wastes a whole workgroup on a near-empty tile; too large overruns the stride loop and starves occupancy. Align to your backend's quadtree/H3 cell size. |
| `tile_bounds` stride | buffer layout | One `vec4<f32>` (16 bytes) per tile satisfies the std430 alignment rules described in [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/). |
| `out_count` atomic | buffer | Single global counter is simplest; switch to per-workgroup reduction when feature density per tile climbs past a few thousand. |

The wasted-lane cost of the padded tail is worth stating precisely. For a grid of $N$ tiles dispatched as $\lceil N / W \rceil$ workgroups of width $W$, the idle invocations in the final block number $W\lceil N/W \rceil - N$, which is why a tile count that is a clean multiple of the workgroup width gives the tightest occupancy.

## Failure modes specific to tile mapping

<figure>
<svg viewBox="0 0 546 234" role="img" aria-labelledby="wid-fail-t wid-fail-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="wid-fail-t">Three ways a tile mapping goes wrong</title>
  <desc id="wid-fail-d">A table of three tile-mapping mistakes with their symptom and their fix. Using local invocation id where workgroup id was meant makes every workgroup process tile zero, so the map shows one tile repeated. Dispatching a grid smaller than the tile extent silently drops the tiles past the edge, so the map is missing a strip on one side. Deriving the tile index by multiplying without clamping to the level extent lets edge workgroups address tiles that do not exist, which reads zeroed memory and renders an empty tile in a valid position.</desc>
  <defs>
    <marker id="wid-fail-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="546" height="234" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">TILE MAPPING · SYMPTOM · FIX</text>
  <text x="266" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Symptom</text>
  <text x="412" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Fix</text>
  <line x1="24" y1="70" x2="484" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">local_invocation_id used</text>
  <rect x="200" y="81" width="133" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="266" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">one tile, repeated</text>
  <rect x="345" y="81" width="133" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="412" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">use workgroup_id.xy</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">dispatch grid too small</text>
  <rect x="200" y="123" width="133" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="266" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">a missing strip</text>
  <rect x="345" y="123" width="133" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="412" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">ceil on both axes</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">index not clamped</text>
  <rect x="200" y="165" width="133" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="266" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">blank tiles in valid slots</text>
  <rect x="345" y="165" width="133" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="412" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">clamp to level extent</text>
  <text x="24" y="224" font-size="10.5" fill="currentColor" opacity="0.78">Assert the dispatch dimensions against the level extent on the CPU side — it costs one comparison.</text>
</svg>
<figcaption>The first two are visible immediately; the third is not, because a blank tile in a plausible position looks like missing data rather than a bug. Clamp and return early rather than trusting the dispatch grid to be exact.</figcaption>
</figure>

- **Row-major / column-major mismatch.** The shader flattens with `wg_id.x + wg_id.y * grid_width`, but the host packed `tile_bounds` column-major. *Detection:* output looks transposed or features land in the wrong region; a single-tile test grid (1×N) renders correctly while a 2D grid scrambles. *Fix:* make the host packing order and the in-shader flatten use the identical convention — pick row-major everywhere.
- **Overlapping tile ranges (double counting).** Two `tile_ranges` entries share primitive indices because the partition step rounded boundaries inconsistently. *Detection:* `out_count` exceeds the input cardinality; the same feature appears twice in `filtered`. *Fix:* generate half-open `[start, start+count)` ranges in the data-prep pass and assert they tile the buffer with no gaps or overlaps.
- **Dropped tail tiles.** Using `floor` instead of `ceil` for `grid_width`/`grid_height` omits the partial edge row, leaving a strip of geometry unprocessed. *Detection:* a clean missing band on the right/bottom edge of the map. *Fix:* `Math.ceil(extent / tileSize)` and keep the `tile_index >= grid_width * grid_height` guard for the over-launched tail.
- **Atomic-contention collapse on dense tiles.** Every workgroup writing one global `out_count` serialises on dense urban tiles — correct results, but frame time tracks feature density instead of algorithm cost. *Detection:* a timestamp query pins the time inside this pass on dense viewports only. *Fix:* accumulate survivors in `var<workgroup>` and emit one `atomicAdd` per workgroup; pair shared writes with `workgroupBarrier()`. Devices without compute support should fall through the [browser support fallback routing strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/).

## Backend / Python interop note

The dispatch grid is only correct if the Python data-prep step produces tiles whose count, order, and bounds match the uniforms the host uploads. When exporting from GeoPandas to GeoParquet, partition geometries into the same grid the shader will sweep and serialise the per-tile primitive ranges so the GPU never recomputes them:

```python
import geopandas as gpd
import numpy as np

gdf = gpd.read_parquet("features.parquet")
minx, miny, maxx, maxy = gdf.total_bounds

tile_size = 2048.0  # world units; must match the host uniform
cols = int(np.ceil((maxx - minx) / tile_size))
rows = int(np.ceil((maxy - miny) / tile_size))

# Row-major tile id — identical convention to the WGSL flatten.
cx = ((gdf.geometry.x - minx) // tile_size).astype("int32").clip(0, cols - 1)
cy = ((gdf.geometry.y - miny) // tile_size).astype("int32").clip(0, rows - 1)
gdf["tile_id"] = cy * cols + cx

# Sort by tile so each tile's primitives are contiguous -> coalesced GPU reads.
gdf = gdf.sort_values("tile_id").reset_index(drop=True)

# Build the [start, count] ranges the shader binds as tile_ranges.
counts = gdf.groupby("tile_id").size().reindex(range(cols * rows), fill_value=0)
starts = np.concatenate([[0], np.cumsum(counts.values)[:-1]])
tile_ranges = np.stack([starts, counts.values], axis=1).astype("uint32")
```

Three alignment rules carry across the boundary: the `tile_size`, `cols`, and `rows` here must equal the host uniform; the row-major `tile_id` must match the in-shader flatten; and sorting features by `tile_id` is what makes each tile's primitives contiguous in the buffer, which is what lets the stride loop read coalesced memory rather than scattering across VRAM. Write the sorted positions and the `tile_ranges` array as separate columns so the upload stays Structure-of-Arrays, satisfying the same 16-byte alignment the GPU side expects.

## Related

- [Optimization Flags for Compute Dispatches](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/optimization-flags-for-compute-dispatches/) — the workgroup-sizing, atomic-routing, and indirect-dispatch flags this tile mapping plugs into.
- [Geometry Filtering with WGSL Compute Shaders](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/) — the per-primitive predicates that run inside each tile's stride loop.
- [Spatial Aggregation in GPU Memory](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/) — accumulating per-tile densities once features are partitioned.
- [Async Dispatch Patterns for Spatial Clustering](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/async-dispatch-patterns-for-spatial-clustering/) — chaining tile passes without CPU-GPU stalls.
- [Memory Alignment for Spatial Data Buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) — the layout rules behind tile-bounds and range buffers.

Up: [Optimization Flags for Compute Dispatches](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/optimization-flags-for-compute-dispatches/)
