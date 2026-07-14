---
title: "Optimizing Workgroup Sizes for Vector Geometry Filtering"
description: "Tune @workgroup_size for WGSL geometry-filter passes: a timestamp-query sweep harness, occupancy and cache-line guidance, atomic contention, and SoA packing rules."
slug: optimizing-workgroup-sizes-for-vector-geometry-filtering
type: article
breadcrumb: "Workgroup Sizes"
datePublished: 2025-09-22
dateModified: 2026-06-26
---

# Optimizing Workgroup Sizes for Vector Geometry Filtering

A vector geometry filter that evaluates a bounding-box or winding-number predicate over millions of primitives is almost always memory-bound, not ALU-bound — which means the single `@workgroup_size` constant you hard-code into the WGSL entry point decides whether the pass runs at memory bandwidth or stalls at a fraction of it. Pick a size that under-fills the hardware wavefront and ALUs sit idle waiting on storage reads; pick one that over-subscribes the register file or workgroup memory and the scheduler launches fewer concurrent workgroups, collapsing latency hiding. The exact sub-problem this page solves is choosing `local_size_x` (and, for grid-indexed data, the 2D split) empirically per target GPU tier, rather than copying a number from a desktop NVIDIA tutorial that quietly halves throughput on an Adreno or Apple GPU. The work happens inside the filter pass described in [geometry filtering with WGSL compute shaders](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/); here we tune its dispatch geometry.

## Runnable reference: a timestamp-query sweep harness

The only defensible way to size a workgroup is to measure the actual pass on the actual silicon. The harness below builds one filter pipeline per candidate size, runs each through a warmed `GPUQuerySet` of type `'timestamp'`, and returns the median dispatch duration so you can pick the winner. Because a compute pass is a distinct GPU program built on the [compute versus render pipeline fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/), each size needs its own compiled pipeline — `@workgroup_size` is a pipeline-creation constant, not a dispatch argument.

```typescript
// Sweep candidate workgroup sizes for a 1-D vector-geometry filter and
// return the median GPU-side duration (ns) for each. Spatial-data note:
// `bounds` is Structure-of-Arrays — one vec4<f32> AABB per primitive —
// so adjacent invocations read adjacent 16-byte records (coalesced).
async function sweepWorkgroupSizes(
  device: GPUDevice,
  bounds: GPUBuffer,        // array<vec4<f32>>, primitiveCount entries
  primitiveCount: number,
  candidates: number[] = [32, 64, 128, 256],
  reps = 50,
): Promise<Map<number, number>> {
  const querySet = device.createQuerySet({ type: "timestamp", count: 2 });
  const resolve = device.createBuffer({
    size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
  });
  const readback = device.createBuffer({
    size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });

  // Output buffers the predicate writes into (sized once, reused per candidate).
  const survivors = device.createBuffer({
    size: primitiveCount * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const counter = device.createBuffer({
    size: 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });

  const results = new Map<number, number>();

  for (const size of candidates) {
    // Inject the candidate into WGSL as a compile-time literal.
    const module = device.createShaderModule({ code: filterWGSL(size) });
    const pipeline = device.createComputePipeline({
      layout: "auto",
      compute: { module, entryPoint: "filter_geometries" },
    });
    const bindGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: bounds } },
        { binding: 1, resource: { buffer: survivors } },
        { binding: 2, resource: { buffer: counter } },
      ],
    });

    // Ceiling division pads the last workgroup; the shader bounds-checks it.
    const groups = Math.ceil(primitiveCount / size);
    const samples: number[] = [];

    for (let i = 0; i < reps; i++) {
      const enc = device.createCommandEncoder();
      const pass = enc.beginComputePass({
        timestampWrites: {
          querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1,
        },
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroups(groups, 1, 1);
      pass.end();
      enc.resolveQuerySet(querySet, 0, 2, resolve, 0);
      enc.copyBufferToBuffer(resolve, 0, readback, 0, 16);
      device.queue.submit([enc.finish()]);

      await readback.mapAsync(GPUMapMode.READ);
      const ts = new BigInt64Array(readback.getMappedRange());
      samples.push(Number(ts[1] - ts[0])); // nanoseconds, GPU clock
      readback.unmap();
    }

    samples.sort((a, b) => a - b);
    results.set(size, samples[Math.floor(reps / 2)]); // median
  }
  return results;
}

// 1-D filter kernel templated on the workgroup size.
function filterWGSL(workgroupSize: number): string {
  return /* wgsl */ `
@group(0) @binding(0) var<storage, read>       bounds   : array<vec4<f32>>;
@group(0) @binding(1) var<storage, read_write> survivors: array<u32>;
@group(0) @binding(2) var<storage, read_write> out_count: atomic<u32>;

@compute @workgroup_size(${workgroupSize}, 1, 1)
fn filter_geometries(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= arrayLength(&bounds)) { return; } // padded-dispatch guard
  let b = bounds[i];                          // coalesced 16-byte read
  // Example viewport predicate (replace with your spatial test):
  let hit = b.z >= 0.0 && b.x <= 1.0 && b.w >= 0.0 && b.y <= 1.0;
  if (hit) {
    let slot = atomicAdd(&out_count, 1u);     // stream-compaction index
    survivors[slot] = i;
  }
}
`;
}
```

Run the sweep once at startup against a representative slice of the live dataset, cache the winning size in `localStorage` keyed by `adapter.info.vendor`/`architecture`, and compile the production pipeline with it. Re-run only when the cached vendor key misses.

## Parameter and configuration reference

Every tunable the harness and kernel expose, with guidance for spatial filtering workloads:

<div style="overflow-x:auto">

| Parameter | Typical value | Spatial-workload guidance |
| --- | --- | --- |
| `candidates` (sweep set) | `[32, 64, 128, 256]` | 32/64 favour mobile and integrated GPUs; 128/256 favour discrete desktop parts. Always include 64 as the safe floor — it matches one AMD wavefront / two NVIDIA warps. |
| `@workgroup_size(x)` | 128 (1-D default) | Multiples of 32 only; non-multiples waste lanes on the trailing partial warp. Start at 128 for contiguous geometry buffers. |
| 2-D split (`16×8`, `8×16`) | grid/tile data | Use only when primitives carry 2-D locality (rasterized tiles, grid-indexed partitions) so neighbour reads hit the same cache lines. |
| `reps` | 50 | First 1–2 dispatches pay shader-warmup and allocation costs; the median over ≥50 discards them. |
| AABB record stride | 16 bytes (`vec4<f32>`) | One cache line (128 B) holds 8 records, so 8 consecutive invocations share a fetch — the basis of coalescing. See [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/). |
| Workgroup count | `ceil(count / size)` | Ceiling division pads the dispatch; the in-shader `arrayLength` guard absorbs the overhang. |
| `var<workgroup>` budget | ≤ `maxComputeWorkgroupStorageSize` | Default 16 KiB; staging geometry into shared memory must leave driver headroom or workgroups spill and occupancy drops. |

</div>

The workgroup count is purely a function of primitive count and chosen size:

$$
\text{groups} = \left\lceil \frac{N_{\text{primitives}}}{\text{size}} \right\rceil
$$

Pushing storage-buffer ceilings high enough to fit the AABB and survivor arrays is a device-limits concern — raise them as shown in [configuring WebGPU adapter limits for large GeoJSON](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/how-to-configure-webgpu-adapter-limits-for-large-geojson/).

<svg viewBox="0 0 760 470" role="img" aria-labelledby="occ-t occ-d" xmlns="http://www.w3.org/2000/svg" style="max-width:720px;margin:1.5rem auto;display:block;font-family:inherit">
  <title id="occ-t">Effective throughput versus workgroup size on discrete-desktop and mobile GPUs</title>
  <desc id="occ-d">A line chart. The x-axis lists candidate @workgroup_size values 32, 64, 128 and 256, all multiples of the 32-lane warp/wavefront. The y-axis is effective throughput as a percentage of memory bandwidth. The discrete desktop GPU curve climbs steadily and peaks on a plateau at 128 to 256. The mobile and integrated GPU curve peaks at 64, then degrades past 128 as the predicate's live registers exhaust the per-lane register file and the scheduler launches fewer concurrent workgroups. A shaded band marks 64 as the safe floor — one AMD wavefront or two NVIDIA warps.</desc>
  <defs>
    <marker id="occ-arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <!-- safe-floor band around the 64 column -->
  <rect x="252" y="60" width="136" height="280" fill="var(--moss,#4b8b6a)" fill-opacity="0.10"/>
  <text x="320" y="52" font-size="10.5" fill="var(--moss,#4b8b6a)" text-anchor="middle" font-weight="600">safe floor · 1 wavefront / 2 warps</text>
  <!-- y grid + labels -->
  <g stroke="currentColor" stroke-opacity="0.18" stroke-width="1">
    <line x1="90" y1="70" x2="690" y2="70"/>
    <line x1="90" y1="138" x2="690" y2="138"/>
    <line x1="90" y1="205" x2="690" y2="205"/>
    <line x1="90" y1="273" x2="690" y2="273"/>
  </g>
  <g font-size="10" fill="currentColor" opacity="0.7" text-anchor="end">
    <text x="82" y="74">100%</text>
    <text x="82" y="142">75%</text>
    <text x="82" y="209">50%</text>
    <text x="82" y="277">25%</text>
  </g>
  <!-- axes -->
  <g stroke="currentColor" stroke-width="1.6">
    <line x1="90" y1="60" x2="90" y2="340" marker-start="url(#occ-arr)"/>
    <line x1="90" y1="340" x2="690" y2="340" marker-end="url(#occ-arr)"/>
  </g>
  <text x="36" y="200" font-size="11.5" fill="currentColor" text-anchor="middle" transform="rotate(-90 36 200)">effective throughput (% of bandwidth)</text>
  <!-- x ticks -->
  <g font-size="11.5" fill="currentColor" text-anchor="middle" font-weight="600">
    <text x="160" y="362">32</text>
    <text x="320" y="362">64</text>
    <text x="480" y="362">128</text>
    <text x="640" y="362">256</text>
  </g>
  <text x="390" y="386" font-size="11.5" fill="currentColor" text-anchor="middle">@workgroup_size (x) — all multiples of 32</text>
  <!-- discrete desktop curve: peaks at 128-256 -->
  <polyline points="160,192 320,129 480,81 640,73" fill="none" stroke="var(--teal,#156a73)" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/>
  <g fill="var(--teal,#156a73)">
    <circle cx="160" cy="192" r="4"/><circle cx="320" cy="129" r="4"/>
    <circle cx="480" cy="81" r="5.5"/><circle cx="640" cy="73" r="5.5"/>
  </g>
  <text x="500" y="74" font-size="10.5" fill="var(--teal,#156a73)" font-weight="600">peak plateau</text>
  <!-- mobile / integrated curve: peaks at 64, degrades past 128 -->
  <polyline points="160,173 320,102 480,151 640,227" fill="none" stroke="var(--coral,#e0644d)" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/>
  <g fill="var(--coral,#e0644d)">
    <circle cx="160" cy="173" r="4"/><circle cx="320" cy="102" r="5.5"/>
    <circle cx="480" cy="151" r="4"/><circle cx="640" cy="227" r="4"/>
  </g>
  <text x="320" y="92" font-size="10.5" fill="var(--coral,#e0644d)" text-anchor="middle" font-weight="600">peak</text>
  <text x="652" y="222" font-size="10" fill="var(--coral,#e0644d)" text-anchor="end">register-file exhaustion</text>
  <!-- legend -->
  <g font-size="11.5" fill="currentColor">
    <line x1="110" y1="420" x2="142" y2="420" stroke="var(--teal,#156a73)" stroke-width="2.4"/>
    <circle cx="126" cy="420" r="4" fill="var(--teal,#156a73)"/>
    <text x="150" y="424">discrete desktop GPU — favours 128 / 256</text>
    <line x1="110" y1="444" x2="142" y2="444" stroke="var(--coral,#e0644d)" stroke-width="2.4"/>
    <circle cx="126" cy="444" r="4" fill="var(--coral,#e0644d)"/>
    <text x="150" y="448">mobile / integrated GPU — favours 64, caps at 128</text>
  </g>
</svg>

## Failure modes specific to workgroup sizing

**Atomic contention collapse.** When most primitives pass the predicate, every invocation hits the same `atomicAdd(&out_count, …)`, serializing wavefronts and cutting effective throughput by up to ~70%. *Detection:* the sweep shows duration barely improving (or worsening) as size grows, despite more parallelism. *Fix:* replace the global atomic with a workgroup-local counter plus a single `atomicAdd` per workgroup, or move to a prefix-sum (scan) compaction for high-pass-rate datasets.

**Register-file exhaustion on mobile.** A size of 256 that wins on desktop can run *slower* on an Adreno or Mali part because the predicate's live registers exceed the per-lane file, forcing the scheduler to launch fewer workgroups. *Detection:* the per-vendor sweep shows the median climbing past 128 on mobile keys. *Fix:* never ship one global constant — honour the cached per-vendor winner; cap mobile candidates at 128.

**Uncoalesced reads from interleaved layout.** Packing geometry as Array-of-Structures (`{x,y,z,attr}` interleaved) means lane *i* and lane *i+1* read addresses a full struct apart, scattering the cache-line fetch. *Detection:* throughput stays far below the device's memory bandwidth regardless of workgroup size. *Fix:* repack as Structure-of-Arrays so the coordinate each lane needs is contiguous.

**Out-of-bounds on the padded tail.** Ceiling division always over-dispatches the final workgroup; omitting the `if (i >= arrayLength(&bounds)) return;` guard reads past the buffer and yields a `GPUValidationError` or garbage survivors. *Detection:* survivor count fluctuates run-to-run for a static dataset. *Fix:* keep the bounds guard as the first statement of the entry point.

## Backend / Python interop note

The coalescing the chosen workgroup size relies on is only real if the buffer arrives packed correctly from the data tier. When AABBs are precomputed in a Python pipeline, emit them as a contiguous `float32` SoA array and let the column stride match the WGSL `vec4<f32>` 16-byte stride exactly:

```python
import numpy as np
import geopandas as gpd

gdf = gpd.read_parquet("network.parquet").to_crs(3857)  # one planar CRS
b = gdf.geometry.bounds                                  # minx,miny,maxx,maxy
# Structure-of-Arrays, row = one primitive's vec4<f32> AABB.
bounds = np.ascontiguousarray(
    b[["minx", "miny", "maxx", "maxy"]].to_numpy(dtype=np.float32)
)
bounds.tofile("bounds.f32")  # -> upload straight into the storage buffer
```

Reproject to a single projected CRS before computing bounds — mixing degrees and metres corrupts the predicate — and verify `bounds.nbytes == primitiveCount * 16` so the host-side stride agrees with the shader's view of the buffer. GeoParquet read via `pyarrow`/`geopandas` preserves this contiguity; a Python list-of-tuples does not, and will silently desync the alignment.

## Related

- [Geometry Filtering with WGSL Compute Shaders](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/) — the filter pass whose dispatch this page tunes
- [Using workgroup_id for Parallel Tile Processing](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/optimization-flags-for-compute-dispatches/using-workgroup_id-for-parallel-tile-processing/) — mapping the chosen workgroup geometry onto tiled spatial work
- [Reducing GPU Memory Fragmentation During Spatial Aggregation](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/reducing-gpu-memory-fragmentation-during-spatial-aggregation/) — where the compacted survivors flow next
- [Memory Alignment for Spatial Data Buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) — the 16-byte stride rules that make coalescing real
- [Browser Support & Fallback Routing Strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/) — CPU/WebGL paths for devices without a usable timestamp-query or WebGPU

Up: [Geometry Filtering with WGSL Compute Shaders](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/)
