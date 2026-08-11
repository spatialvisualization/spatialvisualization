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

<figure>
<svg viewBox="0 0 818 540" role="img" aria-labelledby="wg-sweep-t wg-sweep-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="wg-sweep-t">A workgroup-size sweep over the same filter kernel</title>
  <desc id="wg-sweep-d">A bar chart of dispatch duration in microseconds against workgroup size for one filter kernel over two million primitives. At 32 invocations per workgroup the dispatch takes about 760 microseconds because too few workgroups are resident to hide memory latency. At 64 it falls to 540, at 128 to 470, and at 256 it reaches its minimum of about 448. At 512 it rises again to 505 as register pressure cuts the number of resident workgroups, and at 1024 it rises further to 690.</desc>
  <defs>
    <marker id="wg-sweep-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="818" height="540" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">DISPATCH DURATION BY WORKGROUP SIZE · µs</text>
  <rect x="88.0" y="58" width="608.0" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="24" y="76" font-size="11.5" font-weight="700" fill="currentColor">32</text>
  <text x="706" y="83" font-size="11" fill="currentColor" opacity="0.9">760 µs</text>
  <rect x="88.0" y="126" width="432.0" height="42" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="24" y="144" font-size="11.5" font-weight="700" fill="currentColor">64</text>
  <text x="530" y="151" font-size="11" fill="currentColor" opacity="0.9">540 µs</text>
  <rect x="88.0" y="194" width="376.0" height="42" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="24" y="212" font-size="11.5" font-weight="700" fill="currentColor">128</text>
  <text x="474" y="219" font-size="11" fill="currentColor" opacity="0.9">470 µs</text>
  <rect x="88.0" y="262" width="358.4" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="280" font-size="11.5" font-weight="700" fill="currentColor">256</text>
  <text x="456" y="287" font-size="11" fill="currentColor" opacity="0.9">448 µs — best</text>
  <rect x="88.0" y="330" width="404.0" height="42" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="24" y="348" font-size="11.5" font-weight="700" fill="currentColor">512</text>
  <text x="502" y="355" font-size="11" fill="currentColor" opacity="0.9">505 µs</text>
  <rect x="88.0" y="398" width="552.0" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="24" y="416" font-size="11.5" font-weight="700" fill="currentColor">1024</text>
  <text x="650" y="423" font-size="11" fill="currentColor" opacity="0.9">690 µs</text>
  <line x1="88" y1="460" x2="728" y2="460" stroke="currentColor" stroke-width="1.2" opacity="0.5"/>
  <text x="88" y="478" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">0</text>
  <text x="248" y="478" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">200</text>
  <text x="408" y="478" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">400</text>
  <text x="568" y="478" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">600</text>
  <text x="728" y="478" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">800 µs</text>
  <rect x="88" y="499" width="11" height="11" rx="2" fill="var(--moss-soft)" stroke="var(--moss)"/>
  <text x="105" y="508" font-size="10" fill="currentColor" opacity="0.85">best</text>
  <rect x="156" y="499" width="11" height="11" rx="2" fill="var(--teal-soft)" stroke="var(--teal)"/>
  <text x="173" y="508" font-size="10" fill="currentColor" opacity="0.85">near-optimal</text>
  <rect x="263" y="499" width="11" height="11" rx="2" fill="var(--gold-soft)" stroke="var(--gold)"/>
  <text x="280" y="508" font-size="10" fill="currentColor" opacity="0.85">acceptable</text>
  <rect x="362" y="499" width="11" height="11" rx="2" fill="var(--coral-soft)" stroke="var(--coral)"/>
  <text x="379" y="508" font-size="10" fill="currentColor" opacity="0.85">poor</text>
  <text x="24" y="534" font-size="10.5" fill="currentColor" opacity="0.78">Re-run the sweep per GPU family — the band shifts with wavefront width and register file size.</text>
</svg>
<figcaption>The curve is shallow between 128 and 512 and steep outside it, which is the practically useful fact: any size in the middle band is fine, and the sizes worth avoiding are the extremes. Sweeping tells you where the band is on your hardware, not a single magic number.</figcaption>
</figure>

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
  <rect data-canvas="true" x="0" y="0" width="760" height="470" fill="var(--canvas,#fbf8f2)"/>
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

<figure>
<svg viewBox="0 0 585 234" role="img" aria-labelledby="wg-occupancy-t wg-occupancy-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="wg-occupancy-t">What each end of the sweep is actually limited by</title>
  <desc id="wg-occupancy-d">A table of three workgroup-size regimes against what limits them and what to change. A size that is too small leaves latency unhidden because too few wavefronts are resident, and the fix is to raise the size until memory stalls overlap. A size in the middle band is bandwidth-bound, which is the healthy state, and further gains come from the data layout rather than the size. A size that is too large is limited by register pressure, because each workgroup needs more registers than the file can supply at full occupancy, and the fix is to shrink the size or reduce live variables in the kernel.</desc>
  <defs>
    <marker id="wg-occupancy-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="585" height="234" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">WHAT LIMITS EACH REGIME</text>
  <text x="249" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Limited by</text>
  <text x="405" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">What to change</text>
  <line x1="24" y1="70" x2="483" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">Too small (≤64)</text>
  <rect x="177" y="81" width="144" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="249" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">unhidden memory latency</text>
  <rect x="333" y="81" width="144" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="405" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">raise the size</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">The band (128–512)</text>
  <rect x="177" y="123" width="144" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="249" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">memory bandwidth</text>
  <rect x="333" y="123" width="144" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="405" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">change the layout</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">Too large (≥1024)</text>
  <rect x="177" y="165" width="144" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="249" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">register pressure</text>
  <rect x="333" y="165" width="144" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="405" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">shrink, or spill less</text>
  <text x="24" y="224" font-size="10.5" fill="currentColor" opacity="0.78">Keep the size a multiple of the wavefront width — 32 on NVIDIA, 64 on AMD — or lanes idle by construction.</text>
</svg>
<figcaption>Being bandwidth-bound is the goal, not a problem. Once the middle row is where you are, the workgroup size has stopped being the lever and the buffer layout has become one.</figcaption>
</figure>

**Atomic contention collapse.** When most primitives pass the predicate, every invocation hits the same `atomicAdd(&out_count, …)`, serializing wavefronts and cutting effective throughput by up to ~70%. *Detection:* the sweep shows duration barely improving (or worsening) as size grows, despite more parallelism. *Fix:* replace the global atomic with a workgroup-local counter plus a single `atomicAdd` per workgroup, or move to a prefix-sum (scan) compaction for high-pass-rate datasets.

**Register-file exhaustion on mobile.** A size of 256 that wins on desktop can run *slower* on an Adreno or Mali part because the predicate's live registers exceed the per-lane file, forcing the scheduler to launch fewer workgroups. *Detection:* the per-vendor sweep shows the median climbing past 128 on mobile keys. *Fix:* never ship one global constant — honour the cached per-vendor winner; cap mobile candidates at 128.

**Uncoalesced reads from interleaved layout.** Packing geometry as Array-of-Structures (`{x,y,z,attr}` interleaved) means lane *i* and lane *i+1* read addresses a full struct apart, scattering the cache-line fetch. *Detection:* throughput stays far below the device's memory bandwidth regardless of workgroup size. *Fix:* repack as Structure-of-Arrays so the coordinate each lane needs is contiguous.

**Out-of-bounds on the padded tail.** Ceiling division always over-dispatches the final workgroup; omitting the `if (i >= arrayLength(&bounds)) return;` guard reads past the buffer and yields a `GPUValidationError` or garbage survivors. *Detection:* survivor count fluctuates run-to-run for a static dataset. *Fix:* keep the bounds guard as the first statement of the entry point.

A note on how to store what the sweep finds. Do not bake the winning size into the shader source as a literal and forget it. Emit it as a WGSL override constant or a compile-time template value, keep the sweep harness in the repository next to the kernel, and re-run it whenever the kernel's register usage changes materially — adding a couple of live variables can move the optimum a whole size class, and a number chosen against a kernel that no longer exists is worse than no number at all.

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

One caveat about sweeping on a laptop: results measured while a discrete GPU is under thermal or power management can differ substantially from the same hardware at steady state. Run the sweep twice, discard the first run, and prefer the median of several dispatches at each size over a single reading — otherwise the winning size is really just the size that happened to be measured while the clocks were high.

## Related

- [Geometry Filtering with WGSL Compute Shaders](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/) — the filter pass whose dispatch this page tunes
- [Using workgroup_id for Parallel Tile Processing](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/optimization-flags-for-compute-dispatches/using-workgroup_id-for-parallel-tile-processing/) — mapping the chosen workgroup geometry onto tiled spatial work
- [Reducing GPU Memory Fragmentation During Spatial Aggregation](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/reducing-gpu-memory-fragmentation-during-spatial-aggregation/) — where the compacted survivors flow next
- [Memory Alignment for Spatial Data Buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) — the 16-byte stride rules that make coalescing real
- [Browser Support & Fallback Routing Strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/) — CPU/WebGL paths for devices without a usable timestamp-query or WebGPU

Up: [Geometry Filtering with WGSL Compute Shaders](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/)
