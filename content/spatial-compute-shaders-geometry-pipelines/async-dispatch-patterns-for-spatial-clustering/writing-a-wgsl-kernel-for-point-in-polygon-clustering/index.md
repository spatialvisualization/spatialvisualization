---
title: "Writing a WGSL Kernel for Point-in-Polygon Clustering"
description: "A WGSL ray-casting kernel that bins points into irregular polygons on the GPU: memory layout, dispatch and readback, branch-divergence fixes, and GeoJSON packing."
slug: writing-a-wgsl-kernel-for-point-in-polygon-clustering
type: article
breadcrumb: "WGSL Point-in-Polygon Kernel"
datePublished: 2025-09-22
dateModified: 2026-06-26
---

# Writing a WGSL Kernel for Point-in-Polygon Clustering

When the bins you cluster into are irregular administrative boundaries — census tracts, watershed polygons, delivery zones — a regular grid is no longer enough: each point must be tested for containment against a polygon set, and at viewport scale that test runs millions of times per frame. This page takes one stage of the [asynchronous clustering pipeline](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/async-dispatch-patterns-for-spatial-clustering/) to copy-pasteable depth: a [compute pipeline](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) kernel written in WGSL that runs a parallel crossing-number (ray-casting) test, assigns each point to its containing polygon, and accumulates per-polygon counts with atomics. The hard parts are not the algorithm — it is making the algorithm fast and correct on SIMD hardware while respecting the buffer [memory alignment](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) rules WebGPU enforces.

## The Kernel: Parallel Ray-Casting in WGSL

Each invocation evaluates a single point against the polygon set, walks the polygons in order, and stops at the first containing polygon. Containment uses the standard crossing-number test: cast a ray from the point along +x and count edge crossings; an odd count means inside.

```wgsl
struct Point {
    x: f32,
    y: f32,
};

struct PolygonVertex {
    x: f32,
    y: f32,
};

@group(0) @binding(0) var<storage, read> points: array<Point>;
@group(0) @binding(1) var<storage, read> polygon_vertices: array<PolygonVertex>;
@group(0) @binding(2) var<storage, read> polygon_offsets: array<u32>;
@group(0) @binding(3) var<storage, read_write> cluster_assignments: array<u32>;
@group(0) @binding(4) var<storage, read_write> cluster_counts: array<atomic<u32>>;

fn point_in_polygon(px: f32, py: f32, poly_start: u32, poly_len: u32) -> bool {
    var inside = false;
    var j = poly_start + poly_len - 1u;            // previous vertex, wraps to last
    for (var i = poly_start; i < poly_start + poly_len; i = i + 1u) {
        let xi = polygon_vertices[i].x;
        let yi = polygon_vertices[i].y;
        let xj = polygon_vertices[j].x;
        let yj = polygon_vertices[j].y;

        // Ray-casting: does the horizontal ray at py cross edge (j -> i)?
        let intersect = ((yi > py) != (yj > py)) &&
                        (px < (xj - xi) * (py - yi) / (yj - yi) + xi);
        if (intersect) {
            inside = !inside;
        }
        j = i;
    }
    return inside;
}

@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    let idx = gid.x;
    if (idx >= arrayLength(&points)) { return; }     // guard the tail workgroup

    let p = points[idx];
    var assigned_cluster: u32 = 0xFFFFFFFFu;          // sentinel: unassigned

    // polygon_offsets stores [start, len] pairs; polygon count is half the length.
    let num_polys = arrayLength(&polygon_offsets) / 2u;
    for (var poly_idx: u32 = 0u; poly_idx < num_polys; poly_idx = poly_idx + 1u) {
        let start = polygon_offsets[poly_idx * 2u];
        let len = polygon_offsets[poly_idx * 2u + 1u];
        if (point_in_polygon(p.x, p.y, start, len)) {
            assigned_cluster = poly_idx;
            break;                                     // first-match priority
        }
    }

    if (assigned_cluster != 0xFFFFFFFFu) {
        cluster_assignments[idx] = assigned_cluster;
        atomicAdd(&cluster_counts[assigned_cluster], 1u);
    }
}
```

A few choices are load-bearing for spatial data specifically:

- **Thread mapping.** `global_invocation_id.x` maps one invocation per input point, so there is no shared-memory synchronization during the evaluation pass. The tail guard (`idx >= arrayLength(&points)`) is mandatory because the dispatch rounds point count up to a whole number of 256-wide workgroups.
- **Offset indirection.** Polygons vary in vertex count, so `polygon_offsets` carries `[start, len]` pairs that resolve a polygon's vertex span in O(1) without a separate index buffer.
- **First-match break.** The `break` assumes mutually exclusive bins. For overlapping polygons, drop the break and accumulate into a bitmask or run a second pass — see the failure modes below.

<svg viewBox="0 0 760 472" role="img" aria-labelledby="pip-ray-t pip-ray-d" xmlns="http://www.w3.org/2000/svg" style="max-width:720px;margin:1.5rem auto;display:block;font-family:inherit">
  <title id="pip-ray-t">Ray-casting crossing-number containment test against one irregular polygon</title>
  <desc id="pip-ray-d">An irregular six-sided polygon. Two test points each cast a horizontal ray toward positive x and the edges the ray crosses to the right of the point are counted. Point P, inside the polygon, casts a ray that crosses one edge; an odd count means inside. Point Q, outside the polygon to the left, casts a ray that crosses two edges; an even count means outside. The crossed edges are highlighted and each crossing is numbered. This is exactly the parity that the WGSL inside flag toggles on each intersect, matching the kernel's even-odd rule.</desc>
  <defs>
    <marker id="pip-arr" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="760" height="472" fill="var(--canvas,#fbf8f2)"/>
  <!-- polygon body -->
  <polygon points="180,120 380,90 520,180 440,300 260,340 140,240"
           fill="var(--teal,#156a73)" fill-opacity="0.10"
           stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>
  <!-- crossed edges highlighted -->
  <g stroke="var(--coral,#e0644d)" stroke-width="3" stroke-linecap="round">
    <line x1="520" y1="180" x2="440" y2="300"/><!-- edge C-D -->
    <line x1="260" y1="340" x2="140" y2="240"/><!-- edge E-F -->
  </g>
  <text x="455" y="252" font-size="10.5" fill="var(--coral,#e0644d)" text-anchor="start">crossed edge</text>
  <!-- vertices -->
  <g fill="currentColor">
    <circle cx="180" cy="120" r="2.6"/><circle cx="380" cy="90" r="2.6"/>
    <circle cx="520" cy="180" r="2.6"/><circle cx="440" cy="300" r="2.6"/>
    <circle cx="260" cy="340" r="2.6"/><circle cx="140" cy="240" r="2.6"/>
  </g>
  <!-- RAY P: inside, 1 crossing (odd) -->
  <g>
    <line x1="300" y1="200" x2="600" y2="200" stroke="var(--moss,#4b8b6a)" stroke-width="1.8" marker-end="url(#pip-arr)"/>
    <text x="606" y="195" font-size="9.5" fill="currentColor" opacity="0.7">+x</text>
    <circle cx="300" cy="200" r="5" fill="var(--teal,#156a73)" stroke="currentColor" stroke-width="1"/>
    <text x="300" y="186" font-size="12" font-weight="600" fill="currentColor" text-anchor="middle">P</text>
    <!-- crossing 1 -->
    <circle cx="506.7" cy="200" r="4.5" fill="var(--coral,#e0644d)"/>
    <text x="506.7" y="184" font-size="11" font-weight="600" fill="var(--coral,#e0644d)" text-anchor="middle">1</text>
    <rect x="618" y="186" width="134" height="28" rx="5" fill="var(--moss,#4b8b6a)" fill-opacity="0.16" stroke="var(--moss,#4b8b6a)" stroke-width="1.4"/>
    <text x="685" y="204" font-size="11.5" font-weight="600" fill="currentColor" text-anchor="middle">1 · odd → inside</text>
  </g>
  <!-- RAY Q: outside, 2 crossings (even) -->
  <g>
    <line x1="60" y1="295" x2="600" y2="295" stroke="var(--violet,#6a4a9c)" stroke-width="1.8" marker-end="url(#pip-arr)"/>
    <text x="606" y="290" font-size="9.5" fill="currentColor" opacity="0.7">+x</text>
    <circle cx="60" cy="295" r="5" fill="var(--coral,#e0644d)" stroke="currentColor" stroke-width="1"/>
    <text x="60" y="281" font-size="12" font-weight="600" fill="currentColor" text-anchor="middle">Q</text>
    <!-- crossing 1 -->
    <circle cx="200" cy="295" r="4.5" fill="var(--coral,#e0644d)"/>
    <text x="200" y="279" font-size="11" font-weight="600" fill="var(--coral,#e0644d)" text-anchor="middle">1</text>
    <!-- crossing 2 -->
    <circle cx="446.7" cy="295" r="4.5" fill="var(--coral,#e0644d)"/>
    <text x="446.7" y="279" font-size="11" font-weight="600" fill="var(--coral,#e0644d)" text-anchor="middle">2</text>
    <rect x="618" y="281" width="134" height="28" rx="5" fill="var(--coral,#e0644d)" fill-opacity="0.14" stroke="var(--coral,#e0644d)" stroke-width="1.4"/>
    <text x="685" y="299" font-size="11.5" font-weight="600" fill="currentColor" text-anchor="middle">2 · even → outside</text>
  </g>
  <!-- caption -->
  <g font-size="11" fill="currentColor">
    <text x="20" y="392" font-weight="600">Crossing-number rule</text>
    <text x="20" y="412" opacity="0.85">Count edges the +x ray crosses to the right of the point. Each crossing</text>
    <text x="20" y="430" opacity="0.85">toggles the WGSL <tspan font-style="italic">inside</tspan> flag — odd = contained, even = outside.</text>
    <text x="20" y="454" opacity="0.7" font-size="10">Crossings strictly left of the point (e.g. edge F→A under P) are not counted.</text>
  </g>
</svg>

## Reference Implementation: Dispatch and Readback

The kernel is only useful once it is wired into an asynchronous submission so the main thread never blocks on the GPU. Record the compute pass, copy the result into a mappable buffer, submit, and resolve completion through `onSubmittedWorkDone()`. (Device acquisition itself — adapter request, polling, and limit negotiation for large feature sets — is covered in [setting up WebGPU device polling for GIS apps](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/setting-up-webgpu-device-polling-for-gis-apps/).)

```javascript
const computePipeline = device.createComputePipeline({
  layout: 'auto',
  compute: { module, entryPoint: 'main' }
});

const bindGroup = device.createBindGroup({
  layout: computePipeline.getBindGroupLayout(0),
  entries: [
    { binding: 0, resource: { buffer: pointsBuffer } },
    { binding: 1, resource: { buffer: verticesBuffer } },
    { binding: 2, resource: { buffer: offsetsBuffer } },
    { binding: 3, resource: { buffer: assignmentsBuffer } },
    { binding: 4, resource: { buffer: countsBuffer } }
  ]
});

const encoder = device.createCommandEncoder();
const pass = encoder.beginComputePass();
pass.setPipeline(computePipeline);
pass.setBindGroup(0, bindGroup);
pass.dispatchWorkgroups(Math.ceil(pointCount / 256));   // one invocation per point
pass.end();

// Copy results into a MAP_READ buffer in the same submission.
const readBuffer = device.createBuffer({
  size: assignmentsBuffer.size,
  usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
});
encoder.copyBufferToBuffer(assignmentsBuffer, 0, readBuffer, 0, assignmentsBuffer.size);
device.queue.submit([encoder.finish()]);

await device.queue.onSubmittedWorkDone();               // do not block the main thread
await readBuffer.mapAsync(GPUMapMode.READ);
const results = new Uint32Array(readBuffer.getMappedRange());
readBuffer.unmap();
```

Note that `assignmentsBuffer` must be created with `GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC`, and `countsBuffer` likewise, or the `copyBufferToBuffer()` call raises a validation error at submit time. If a viewport's feature or vertex count pushes past the default storage-binding ceiling, raise it during device init as described in [configuring WebGPU adapter limits for large GeoJSON](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/how-to-configure-webgpu-adapter-limits-for-large-geojson/).

## Parameter and Configuration Reference

Every tunable in the kernel and dispatch, with spatial-workload guidance:

| Parameter | Value here | Guidance |
| --- | --- | --- |
| `@workgroup_size` | `256` | Multiple of the wavefront (32 NVIDIA / 64 AMD); 256 balances occupancy against register pressure for the scalar predicate work. Profile 64/128/256 per device. |
| Dispatch count | `ceil(pointCount / 256)` | One invocation per point; always pair with the `idx >= arrayLength` tail guard. |
| Unassigned sentinel | `0xFFFFFFFFu` | Reserve the max `u32` so a real polygon index can never collide with "not contained". |
| `polygon_offsets` stride | 2 × `u32` per polygon | `[start, len]` pairs; total polygon count is `arrayLength / 2`. |
| Vertex struct stride | 8 bytes (`2 × f32`) | Meets WebGPU's 4-byte storage-scalar alignment; pad to 16 bytes if you also store per-vertex extents as `vec4<f32>`. |
| Boundary epsilon | `1e-6` (optional) | Nudge points off exact edges to make ray-casting deterministic; size relative to coordinate units (degrees vs. meters). |
| AABB pre-filter | off by default | Append `min_x,min_y,max_x,max_y` per polygon and test before the edge loop — eliminates 60-80% of edge tests on sparse data. |

## Optimization: Branch Divergence and Bounding-Box Pre-Filtering

<figure>
<svg viewBox="0 0 892 268" role="img" aria-labelledby="pip-cost-t pip-cost-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="pip-cost-t">What a bounding-box pre-filter removes from the ray cast</title>
  <desc id="pip-cost-d">A bar chart of relative work per point for a point-in-polygon test against a polygon with 480 edges. Without a pre-filter, every point runs the full ray cast across all 480 edges. With an axis-aligned bounding-box pre-filter, roughly 86 percent of points fail the box test in four comparisons and never enter the loop, so the average work per point falls to about 71 edge tests — a bounding-box rejection plus the full cast for the 14 percent that survive.</desc>
  <defs>
    <marker id="pip-cost-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="892" height="268" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">AVERAGE EDGE TESTS PER POINT</text>
  <rect x="162.0" y="58" width="590.8" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="24" y="76" font-size="11.5" font-weight="700" fill="currentColor">No pre-filter</text>
  <text x="763" y="83" font-size="11" fill="currentColor" opacity="0.9">480 edges</text>
  <rect x="162.0" y="126" width="4.9" height="42" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <rect x="166.9" y="126" width="82.5" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="144" font-size="11.5" font-weight="700" fill="currentColor">Bounding box first</text>
  <text x="259" y="151" font-size="11" fill="currentColor" opacity="0.9">≈71 edges</text>
  <line x1="162" y1="188" x2="802" y2="188" stroke="currentColor" stroke-width="1.2" opacity="0.5"/>
  <text x="162" y="206" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">0</text>
  <text x="322" y="206" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">130</text>
  <text x="482" y="206" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">260</text>
  <text x="642" y="206" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">390</text>
  <text x="802" y="206" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">520 tests</text>
  <rect x="162" y="227" width="11" height="11" rx="2" fill="var(--teal-soft)" stroke="var(--teal)"/>
  <text x="179" y="236" font-size="10" fill="currentColor" opacity="0.85">box test</text>
  <rect x="248" y="227" width="11" height="11" rx="2" fill="var(--moss-soft)" stroke="var(--moss)"/>
  <text x="265" y="236" font-size="10" fill="currentColor" opacity="0.85">ray cast on survivors</text>
  <rect x="395" y="227" width="11" height="11" rx="2" fill="var(--coral-soft)" stroke="var(--coral)"/>
  <text x="412" y="236" font-size="10" fill="currentColor" opacity="0.85">ray cast on everything</text>
  <text x="24" y="262" font-size="10.5" fill="currentColor" opacity="0.78">Ratios depend on how much of the bounding box the polygon fills — a long diagonal river reject less.</text>
</svg>
<figcaption>The pre-filter is four comparisons and it removes most of the work, but the deeper win is uniformity: with the box test first, whole wavefronts fail together and exit together, instead of a handful of lanes dragging the rest through the edge loop.</figcaption>
</figure>

The crossing-number test is branch-heavy, and divergent branches stall SIMD lanes: within a wavefront, lanes that take the `intersect` branch wait for lanes that do not. Three mitigations matter most for polygon clustering:

- **Bounding-box pre-filter.** Store each polygon's axis-aligned bounding box alongside its offset, and reject points outside the box before entering the edge loop. For sparse point distributions this removes the large majority of expensive per-edge work and is the single highest-leverage optimization. Tuning the workgroup shape around this kind of early-out predicate is the same problem covered in [optimizing workgroup sizes for vector geometry filtering](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/optimizing-workgroup-sizes-for-vector-geometry-filtering/).
- **Shared-memory vertex caching.** For large polygon sets (>10k vertices) repeatedly read by a workgroup, stage hot vertices into `var<workgroup>` shared memory and synchronize with `workgroupBarrier()`. This cuts global-memory bandwidth at the cost of occupancy, so measure before committing.
- **Tile-parallel evaluation.** When polygons partition cleanly by tile, assign one workgroup per tile via `workgroup_id` so each group only tests the polygons that overlap its tile — see [using workgroup_id for parallel tile processing](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/optimization-flags-for-compute-dispatches/using-workgroup_id-for-parallel-tile-processing/).

## Failure Modes Specific to PIP Clustering

<figure>
<svg viewBox="0 0 573 282" role="img" aria-labelledby="pip-diverge-t pip-diverge-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="pip-diverge-t">Why lane divergence costs a whole wavefront</title>
  <desc id="pip-diverge-d">A grid of thirty-two cells arranged in four rows of eight represents one wavefront of lanes. Five scattered cells are marked as taking the long ray-cast branch while the remaining twenty-seven fail the bounding box immediately. Because a wavefront executes in lockstep, all thirty-two lanes are held for as long as the slowest branch takes, so five active lanes cost the same as thirty-two. Sorting points by tile before dispatch groups the survivors into the same wavefronts, so most wavefronts exit early together.</desc>
  <defs>
    <marker id="pip-diverge-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="573" height="282" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">ONE WAVEFRONT · 32 LANES</text>
  <rect x="24" y="46" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="68" y="46" width="44" height="44" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <rect x="112" y="46" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="156" y="46" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="200" y="46" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="244" y="46" width="44" height="44" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <rect x="288" y="46" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="332" y="46" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="24" y="90" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="68" y="90" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="112" y="90" width="44" height="44" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <rect x="156" y="90" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="200" y="90" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="244" y="90" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="288" y="90" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="332" y="90" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="24" y="134" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="68" y="134" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="112" y="134" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="156" y="134" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="200" y="134" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="244" y="134" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="288" y="134" width="44" height="44" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <rect x="332" y="134" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="24" y="178" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="68" y="178" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="112" y="178" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="156" y="178" width="44" height="44" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <rect x="200" y="178" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="244" y="178" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="288" y="178" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="332" y="178" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <text x="406" y="66" font-size="10.5" fill="currentColor" opacity="0.85">32 lanes execute in lockstep</text>
  <text x="406" y="88" font-size="10.5" fill="currentColor" opacity="0.85">5 take the long branch</text>
  <text x="406" y="110" font-size="10.5" fill="currentColor" opacity="0.85">27 wait at the barrier</text>
  <text x="406" y="132" font-size="10.5" fill="currentColor" opacity="0.85">cost = the slowest lane</text>
  <rect x="24" y="243" width="11" height="11" rx="2" fill="var(--coral-soft)" stroke="var(--coral)"/>
  <text x="41" y="252" font-size="10" fill="currentColor" opacity="0.85">inside the box — full ray cast</text>
  <rect x="205" y="243" width="11" height="11" rx="2" fill="var(--None-soft)" stroke="var(--None)"/>
  <text x="222" y="252" font-size="10" fill="currentColor" opacity="0.85">rejected in four comparisons</text>
  <text x="24" y="272" font-size="10.5" fill="currentColor" opacity="0.78">This is why a spatial sort pays for itself even when it adds a pass.</text>
</svg>
<figcaption>Five lanes doing real work hold the other twenty-seven at the barrier, so this wavefront costs a full ray cast however few points survived. Sorting points by tile before dispatch is what turns scattered survivors into clustered ones.</figcaption>
</figure>

**Boundary precision — points exactly on an edge.** A point whose `py` equals a vertex `y` makes the `(yi > py) != (yj > py)` predicate ambiguous, so containment becomes non-deterministic and a point on a shared edge may land in zero or two bins. Detect it by diffing GPU assignments against a CPU reference and looking for points whose coordinates coincide with polygon vertices. Fix by nudging with a small epsilon (`px += 1e-6`) or, for production GIS accuracy, switching to a winding-number test that handles boundaries consistently.

**Atomic counter overflow / contention.** `atomicAdd` serializes when many invocations target the same dense polygon, throttling throughput; and if a count exceeds the counter's capacity it wraps silently. Detect contention with `timestampWrites` showing the reduce stage dominating. Mitigate by accumulating into per-workgroup partial counts in shared memory and adding once per workgroup, or by deferring counts to a prefix-sum pass over `cluster_assignments`.

**Overlapping polygons mis-binned.** The first-match `break` silently assigns a point to whichever polygon appears first in the buffer when bins overlap (e.g. nested zones, or topology errors in the source data). Detect by checking for known-overlapping features in the dataset. Fix by removing the break and writing a per-point bitmask of all containing polygons, or by ordering polygons so the intended priority wins.

**Self-intersecting or unclosed rings.** GeoJSON rings that are not explicitly closed, or that self-intersect, break the even-odd assumption and produce holes or inverted containment. Detect during packing by verifying the first and last vertex coincide. Fix on the backend by closing rings and running a validity repair before upload.

## Backend / Python Interop

GPU buffers must be contiguous and aligned, so flatten hierarchical GeoJSON or Shapefile geometry on the Python side before upload. Interleave `x, y` into one `f32` array and emit matching `[start, len]` offset pairs; the same little-endian, tightly packed layout that satisfies the kernel is the layout described in [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/).

```python
# Flatten GeoJSON polygon rings for WebGPU upload.
import numpy as np

def pack_polygons(geojson_features):
    vertices = []
    offsets = []
    current_idx = 0
    for feat in geojson_features:
        ring = feat["geometry"]["coordinates"][0]   # exterior ring
        if ring[0] != ring[-1]:                      # close the ring if open
            ring = ring + [ring[0]]
        for x, y in ring:
            vertices.extend([x, y])
        offsets.extend([current_idx, len(ring)])     # [start, vertex_count]
        current_idx += len(ring)
    return (
        np.array(vertices, dtype=np.float32),        # -> verticesBuffer
        np.array(offsets, dtype=np.uint32),          # -> offsetsBuffer
    )
```

When the data originates from GeoPandas, Dask, or a GeoParquet store, reproject all features to a single planar CRS before packing — mixing geographic (degrees) and projected (meters) coordinates corrupts both the ray-casting math and the epsilon you chose for boundary handling. The per-polygon counts this kernel produces typically feed a downstream reduction; partitioning and fragmentation concerns for that stage are covered in [reducing GPU memory fragmentation during spatial aggregation](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/reducing-gpu-memory-fragmentation-during-spatial-aggregation/).

## Related

- [Async Dispatch Patterns for Spatial Clustering](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/async-dispatch-patterns-for-spatial-clustering/) — the submission graph this kernel slots into
- [Geometry Filtering with WGSL Compute Shaders](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/) — the upstream stage that compacts features before containment testing
- [Memory Alignment for Spatial Data Buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) — the packing and stride rules the vertex buffer must follow
- [Configuring WebGPU Adapter Limits for Large GeoJSON](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/how-to-configure-webgpu-adapter-limits-for-large-geojson/) — raising storage-binding ceilings for dense polygon sets
- [Browser Support & Fallback Routing Strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/) — CPU/WebGL paths when WebGPU is unavailable or the device is lost

Up: [Async Dispatch Patterns for Spatial Clustering](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/async-dispatch-patterns-for-spatial-clustering/)
