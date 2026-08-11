---
title: "Reducing GPU Memory Fragmentation During Spatial Aggregation"
description: "Keep VRAM predictable while aggregating spatial data in WebGPU: a size-bucketed buffer pool, ring-buffered staging, aligned sub-allocation, and compaction passes."
slug: reducing-gpu-memory-fragmentation-during-spatial-aggregation
type: article
breadcrumb: "Reducing Memory Fragmentation"
datePublished: 2025-10-03
dateModified: 2026-06-26
---

# Reducing GPU Memory Fragmentation During Spatial Aggregation

The exact sub-problem here is allocator churn: a density-grid or centroid pipeline that calls `createBuffer` and `destroy` every time the map zooms, the viewport extent changes, or a new tile batch streams in. Each zoom level wants a differently sized grid — a 512×512 grid at zoom 6, a 4096×4096 grid at zoom 12 — and each variable-length point batch wants a differently sized input buffer. When those allocations are created and freed at the natural cadence of panning, the WebGPU driver's heap accumulates non-contiguous free regions between still-live buffers. The visible symptoms are a creeping rise in `createBuffer` latency, a fragmentation index (allocated bytes over the sum of requested sizes) that climbs past 0.35, and eventually a `GPUDevice.lost` event mid-dispatch when a large grid can no longer find a contiguous span even though total free VRAM looks sufficient. This page is the buffer-lifetime companion to [spatial aggregation in GPU memory](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/): the aggregation math stays the same, but the buffers backing it are pooled, recycled, and sub-allocated instead of being created and thrown away each frame.

The fix is to stop letting the driver allocator see your churn at all. Allocate a small set of long-lived `GPUBuffer` objects once, size them to the worst case for each role, and sub-allocate aggregation regions out of them with explicit alignment. A density grid is independent of point count — it scales with resolution, not data volume — so the maximum grid for the deepest zoom can be reserved up front and reused at every shallower level. Variable-length point batches are absorbed by a ring of fixed-capacity staging buffers rather than a fresh allocation per batch.

## Runnable reference implementation

The pool below manages two buffer classes: a fixed set of grid buffers sized to power-of-two cell counts, and a ring of staging buffers for streamed point batches. Both recycle their backing `GPUBuffer` across frames, so the driver allocator is touched only at startup. Sub-allocation enforces 256-byte alignment because that is the `minStorageBufferOffsetAlignment` floor that bind-group offsets must satisfy; the [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) reference covers why a misaligned offset silently shifts every cell off its stride.

```typescript
// Round a byte length up to the next multiple of `align` (power of two).
const alignUp = (n: number, align: number): number => (n + align - 1) & ~(align - 1);

interface GridSlot {
  buffer: GPUBuffer;   // long-lived backing buffer for this resolution bucket
  cells: number;       // capacity in u32 cells
  inUse: boolean;
}

class AggregationPool {
  private grids: GridSlot[] = [];
  private staging: GPUBuffer[] = [];     // ring of fixed-capacity point buffers
  private ringHead = 0;
  // 256-byte alignment satisfies minStorageBufferOffsetAlignment on all tiers.
  private readonly OFFSET_ALIGN = 256;

  constructor(
    private device: GPUDevice,
    gridBuckets: number[],               // e.g. [512*512, 1024*1024, 4096*4096]
    private stagingBytes: number,        // worst-case point batch, e.g. 96 MiB
    ringDepth: number,                   // in-flight batches (commonly 2-3)
  ) {
    // Reserve one grid buffer per resolution bucket, largest first so the
    // biggest contiguous span is claimed before the heap fragments.
    for (const cells of [...gridBuckets].sort((a, b) => b - a)) {
      this.grids.push({
        buffer: device.createBuffer({
          size: alignUp(cells * 4, this.OFFSET_ALIGN),
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
        }),
        cells,
        inUse: false,
      });
    }
    // A ring of identical staging buffers absorbs variable-length batches
    // without ever calling createBuffer at frame cadence.
    for (let i = 0; i < ringDepth; i++) {
      this.staging.push(device.createBuffer({
        size: alignUp(stagingBytes, this.OFFSET_ALIGN),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      }));
    }
  }

  // Claim the smallest grid that fits the requested cell count for this zoom.
  acquireGrid(cellCount: number): GridSlot {
    let best: GridSlot | undefined;
    for (const slot of this.grids) {
      if (!slot.inUse && slot.cells >= cellCount &&
          (!best || slot.cells < best.cells)) {
        best = slot;
      }
    }
    if (!best) throw new Error(`no grid bucket fits ${cellCount} cells`);
    best.inUse = true;
    return best;
  }

  releaseGrid(slot: GridSlot): void {
    slot.inUse = false;               // return to pool; never destroy()
  }

  // Hand out the next staging buffer in the ring. Depth must exceed the
  // number of batches the GPU can have in flight, or a batch overwrites
  // data the GPU is still reading.
  nextStaging(): GPUBuffer {
    const buf = this.staging[this.ringHead];
    this.ringHead = (this.ringHead + 1) % this.staging.length;
    return buf;
  }

  // Fragmentation index: requested bytes vs. reserved bytes. Stays flat
  // because nothing is ever freed mid-session.
  fragmentationIndex(requestedBytes: number): number {
    const reserved = this.grids.reduce((s, g) => s + g.buffer.size, 0) +
                     this.staging.reduce((s, b) => s + b.size, 0);
    return reserved > 0 ? 1 - requestedBytes / reserved : 0;
  }

  destroy(): void {
    for (const g of this.grids) g.buffer.destroy();
    for (const b of this.staging) b.destroy();
  }
}
```

Driving aggregation through the pool replaces every per-frame `createBuffer`/`destroy` pair with an acquire/release against pre-reserved memory. The grid is cleared with `clearBuffer`, not reallocated, between frames:

```typescript
function aggregateFrame(
  device: GPUDevice,
  pool: AggregationPool,
  points: Float32Array,    // packed vec2<f32> positions for this batch
  gridW: number,
  gridH: number,
  pipeline: GPUComputePipeline,
  bindFor: (grid: GPUBuffer, src: GPUBuffer) => GPUBindGroup,
): GridSlot {
  const grid = pool.acquireGrid(gridW * gridH);
  const src = pool.nextStaging();

  // Upload into the recycled staging buffer; no allocation occurs here.
  device.queue.writeBuffer(src, 0, points);

  const enc = device.createCommandEncoder();
  enc.clearBuffer(grid.buffer);                 // zero reused cells, do not realloc
  const pass = enc.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, bindFor(grid.buffer, src));
  pass.dispatchWorkgroups(Math.ceil(points.length / 2 / 256));
  pass.end();
  device.queue.submit([enc.finish()]);

  return grid; // caller binds it to a render pass, then calls pool.releaseGrid()
}
```

For transient scratch buffers whose initial contents you control — a prefix-sum table or a compaction counter array — skip the separate `writeBuffer` by mapping at creation. This avoids a second staging allocation purely to zero-initialize:

```typescript
const counters = device.createBuffer({
  size: alignUp(cellCount * 4, 256),
  usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  mappedAtCreation: true,            // write initial values without writeBuffer
});
new Uint32Array(counters.getMappedRange()).fill(0);
counters.unmap();
```

When fragmentation does build up inside a single long-lived buffer — survivors from [geometry filtering with WGSL compute shaders](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/) leave gaps after some cells empty out on pan — run a compaction pass rather than reallocating. A WGSL kernel with an `atomicAdd` write pointer packs the live cells into a contiguous prefix of the same buffer, so the allocation never moves:

```wgsl
@group(0) @binding(0) var<storage, read>       cells:    array<u32>;        // sparse, with gaps
@group(0) @binding(1) var<storage, read_write> packed:   array<u32>;        // contiguous output
@group(0) @binding(2) var<storage, read_write> writePos: atomic<u32>;       // shared cursor

@compute @workgroup_size(256)
fn compact(@builtin(global_invocation_id) gid: vec3<u32>) {
    let i = gid.x;
    if (i >= arrayLength(&cells)) { return; }   // guard the ragged tail
    let v = cells[i];
    if (v == 0u) { return; }                    // skip empty cells, no gap retained
    let dst = atomicAdd(&writePos, 1u);         // claim a contiguous slot
    packed[dst] = v;                            // pack survivors front-to-back
}
```

This is a render-independent compute program, so it stays off the draw path; the distinction matters when scheduling it, and the [compute versus render pipeline fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) reference explains why a compute pass can run while the renderer keeps painting. Sequencing compaction so it never blocks a frame is the job of the [async dispatch patterns for spatial clustering](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/async-dispatch-patterns-for-spatial-clustering/).

<svg viewBox="0 0 920 400" role="img" aria-labelledby="frag-t frag-d" xmlns="http://www.w3.org/2000/svg" style="max-width:900px;margin:1.5rem auto;display:block;font-family:inherit">
  <title id="frag-t">VRAM heap layout: per-frame allocator churn versus a pooled, compacted allocator</title>
  <desc id="frag-d">Top: a VRAM heap under per-frame createBuffer and destroy. Live grid buffers (gold) and live point buffers (teal) are separated by free fragments scattered across the address space, so the largest contiguous free span is smaller than a requested 4096-squared 64-mebibyte grid; the fragmentation index sits at 0.38 and createBuffer stalls, eventually losing the device. Bottom: the same heap with the pool. Buffers are reserved once at startup largest-first as a contiguous run — a 4096-squared 64-mebibyte grid bucket, then 1024-squared and 512-squared grid buckets, then a three-deep ring of staging buffers, then reserved headroom — and acquire and release never call destroy, so the fragmentation index stays flat below 0.30. Below that, an in-buffer compaction pass uses an atomicAdd cursor to pack live cells (coral) from a sparse buffer with gaps into a contiguous prefix of the same allocation, which never moves.</desc>
  <defs>
    <marker id="frag-arr" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
    <pattern id="frag-free" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
      <line x1="0" y1="0" x2="0" y2="7" stroke="currentColor" stroke-width="1" stroke-opacity="0.16"/>
    </pattern>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="920" height="400" fill="var(--canvas,#fbf8f2)"/>
  <!-- ============ TOP: fragmented heap ============ -->
  <text x="30" y="22" font-size="13" font-weight="600" fill="currentColor">Per-frame createBuffer / destroy — heap fragments</text>
  <text x="890" y="22" text-anchor="end" font-size="11" fill="var(--coral,#e0644d)" font-weight="600">fragmentation index 0.38</text>
  <!-- ghost request that cannot find a contiguous span -->
  <rect x="735" y="38" width="150" height="22" rx="5" fill="var(--coral,#e0644d)" fill-opacity="0.12" stroke="var(--coral,#e0644d)" stroke-dasharray="4 3"/>
  <text x="810" y="53" text-anchor="middle" font-size="9.5" fill="currentColor">request 4096² · 64 MiB</text>
  <line x1="810" y1="60" x2="812" y2="72" stroke="var(--coral,#e0644d)" stroke-width="1.6" marker-end="url(#frag-arr)"/>
  <text x="845" y="69" font-size="12" font-weight="700" fill="var(--coral,#e0644d)">✗</text>
  <!-- heap bar: alternating live blocks and free gaps -->
  <g text-anchor="middle">
    <!-- live A grid --><rect x="30"  y="72" width="120" height="46" rx="3" fill="var(--gold,#d99b27)" fill-opacity="0.18" stroke="var(--gold,#d99b27)"/><text x="90"  y="100" font-size="10" fill="currentColor">grid</text>
    <!-- gap --><rect x="150" y="72" width="60"  height="46" rx="3" fill="url(#frag-free)" stroke="currentColor" stroke-opacity="0.22"/><text x="180" y="100" font-size="8.5" font-style="italic" fill="currentColor" opacity="0.6">free</text>
    <!-- live points --><rect x="210" y="72" width="100" height="46" rx="3" fill="var(--teal,#156a73)" fill-opacity="0.18" stroke="var(--teal,#156a73)"/><text x="260" y="100" font-size="10" fill="currentColor">points</text>
    <!-- gap --><rect x="310" y="72" width="55"  height="46" rx="3" fill="url(#frag-free)" stroke="currentColor" stroke-opacity="0.22"/><text x="337" y="100" font-size="8.5" font-style="italic" fill="currentColor" opacity="0.6">free</text>
    <!-- live B grid --><rect x="365" y="72" width="140" height="46" rx="3" fill="var(--gold,#d99b27)" fill-opacity="0.18" stroke="var(--gold,#d99b27)"/><text x="435" y="100" font-size="10" fill="currentColor">grid</text>
    <!-- gap --><rect x="505" y="72" width="70"  height="46" rx="3" fill="url(#frag-free)" stroke="currentColor" stroke-opacity="0.22"/><text x="540" y="100" font-size="8.5" font-style="italic" fill="currentColor" opacity="0.6">free</text>
    <!-- live points --><rect x="575" y="72" width="80"  height="46" rx="3" fill="var(--teal,#156a73)" fill-opacity="0.18" stroke="var(--teal,#156a73)"/><text x="615" y="100" font-size="10" fill="currentColor">points</text>
    <!-- gap --><rect x="655" y="72" width="60"  height="46" rx="3" fill="url(#frag-free)" stroke="currentColor" stroke-opacity="0.22"/><text x="685" y="100" font-size="8.5" font-style="italic" fill="currentColor" opacity="0.6">free</text>
    <!-- live small grid --><rect x="715" y="72" width="60"  height="46" rx="3" fill="var(--gold,#d99b27)" fill-opacity="0.18" stroke="var(--gold,#d99b27)"/><text x="745" y="100" font-size="9" fill="currentColor">grid</text>
    <!-- gap (largest) --><rect x="775" y="72" width="75"  height="46" rx="3" fill="url(#frag-free)" stroke="currentColor" stroke-opacity="0.22"/><text x="812" y="100" font-size="8.5" font-style="italic" fill="currentColor" opacity="0.6">free</text>
    <!-- live tiny points --><rect x="850" y="72" width="40"  height="46" rx="3" fill="var(--teal,#156a73)" fill-opacity="0.18" stroke="var(--teal,#156a73)"/>
  </g>
  <text x="460" y="138" text-anchor="middle" font-size="10" font-style="italic" fill="currentColor" opacity="0.78">Largest contiguous free span &lt; requested grid → createBuffer latency climbs, then GPUDevice.lost</text>
  <!-- ============ BOTTOM: pooled heap ============ -->
  <text x="30" y="180" font-size="13" font-weight="600" fill="currentColor">Pooled, reserved once at startup — contiguous run</text>
  <text x="890" y="180" text-anchor="end" font-size="11" fill="var(--teal,#156a73)" font-weight="600">fragmentation index &lt; 0.30 (flat)</text>
  <g text-anchor="middle">
    <!-- 4096 grid bucket --><rect x="30"  y="200" width="280" height="46" rx="3" fill="var(--gold,#d99b27)" fill-opacity="0.20" stroke="var(--gold,#d99b27)"/><text x="170" y="221" font-size="10.5" font-weight="600" fill="currentColor">grid bucket · 4096²</text><text x="170" y="236" font-size="9" fill="currentColor" opacity="0.8">64 MiB · largest first</text>
    <!-- 1024 --><rect x="310" y="200" width="110" height="46" rx="3" fill="var(--gold,#d99b27)" fill-opacity="0.14" stroke="var(--gold,#d99b27)"/><text x="365" y="227" font-size="10" fill="currentColor">1024²</text>
    <!-- 512 --><rect x="420" y="200" width="65"  height="46" rx="3" fill="var(--gold,#d99b27)" fill-opacity="0.10" stroke="var(--gold,#d99b27)"/><text x="452" y="227" font-size="9.5" fill="currentColor">512²</text>
    <!-- staging ring --><rect x="485" y="200" width="80" height="46" rx="3" fill="var(--teal,#156a73)" fill-opacity="0.18" stroke="var(--teal,#156a73)"/><text x="525" y="227" font-size="9.5" fill="currentColor">ring 0</text>
    <rect x="565" y="200" width="80" height="46" rx="3" fill="var(--teal,#156a73)" fill-opacity="0.18" stroke="var(--teal,#156a73)"/><text x="605" y="227" font-size="9.5" fill="currentColor">ring 1</text>
    <rect x="645" y="200" width="80" height="46" rx="3" fill="var(--teal,#156a73)" fill-opacity="0.18" stroke="var(--teal,#156a73)"/><text x="685" y="227" font-size="9.5" fill="currentColor">ring 2</text>
    <!-- headroom --><rect x="725" y="200" width="165" height="46" rx="3" fill="currentColor" fill-opacity="0.04" stroke="currentColor" stroke-opacity="0.25" stroke-dasharray="4 3"/><text x="807" y="227" font-size="9" font-style="italic" fill="currentColor" opacity="0.7">reserved headroom</text>
  </g>
  <text x="460" y="266" text-anchor="middle" font-size="10" font-style="italic" fill="currentColor" opacity="0.78">acquire / release flips an inUse flag — destroy() is never called at frame cadence</text>
  <!-- ============ compaction inset ============ -->
  <text x="30" y="306" font-size="12" font-weight="600" fill="currentColor">In-buffer compaction — same allocation, survivors packed to the front</text>
  <g text-anchor="middle">
    <!-- before: sparse buffer -->
    <g>
      <rect x="30"  y="322" width="30" height="30" rx="2" fill="var(--coral,#e0644d)" fill-opacity="0.22" stroke="currentColor" stroke-opacity="0.3"/>
      <rect x="60"  y="322" width="30" height="30" rx="2" fill="url(#frag-free)" stroke="currentColor" stroke-opacity="0.25"/>
      <rect x="90"  y="322" width="30" height="30" rx="2" fill="var(--coral,#e0644d)" fill-opacity="0.22" stroke="currentColor" stroke-opacity="0.3"/>
      <rect x="120" y="322" width="30" height="30" rx="2" fill="var(--coral,#e0644d)" fill-opacity="0.22" stroke="currentColor" stroke-opacity="0.3"/>
      <rect x="150" y="322" width="30" height="30" rx="2" fill="url(#frag-free)" stroke="currentColor" stroke-opacity="0.25"/>
      <rect x="180" y="322" width="30" height="30" rx="2" fill="var(--coral,#e0644d)" fill-opacity="0.22" stroke="currentColor" stroke-opacity="0.3"/>
      <rect x="210" y="322" width="30" height="30" rx="2" fill="url(#frag-free)" stroke="currentColor" stroke-opacity="0.25"/>
      <rect x="240" y="322" width="30" height="30" rx="2" fill="url(#frag-free)" stroke="currentColor" stroke-opacity="0.25"/>
      <rect x="270" y="322" width="30" height="30" rx="2" fill="var(--coral,#e0644d)" fill-opacity="0.22" stroke="currentColor" stroke-opacity="0.3"/>
      <rect x="300" y="322" width="30" height="30" rx="2" fill="url(#frag-free)" stroke="currentColor" stroke-opacity="0.25"/>
      <rect x="330" y="322" width="30" height="30" rx="2" fill="var(--coral,#e0644d)" fill-opacity="0.22" stroke="currentColor" stroke-opacity="0.3"/>
      <rect x="360" y="322" width="30" height="30" rx="2" fill="url(#frag-free)" stroke="currentColor" stroke-opacity="0.25"/>
    </g>
    <text x="225" y="380" font-size="9.5" font-style="italic" fill="currentColor" opacity="0.75">sparse: empty cells after pan</text>
    <!-- arrow -->
    <line x1="400" y1="337" x2="455" y2="337" stroke="currentColor" stroke-width="1.8" marker-end="url(#frag-arr)"/>
    <text x="427" y="330" font-size="9" fill="currentColor" opacity="0.85">atomicAdd</text>
    <!-- after: packed prefix -->
    <g>
      <rect x="470" y="322" width="30" height="30" rx="2" fill="var(--coral,#e0644d)" fill-opacity="0.22" stroke="currentColor" stroke-opacity="0.3"/>
      <rect x="500" y="322" width="30" height="30" rx="2" fill="var(--coral,#e0644d)" fill-opacity="0.22" stroke="currentColor" stroke-opacity="0.3"/>
      <rect x="530" y="322" width="30" height="30" rx="2" fill="var(--coral,#e0644d)" fill-opacity="0.22" stroke="currentColor" stroke-opacity="0.3"/>
      <rect x="560" y="322" width="30" height="30" rx="2" fill="var(--coral,#e0644d)" fill-opacity="0.22" stroke="currentColor" stroke-opacity="0.3"/>
      <rect x="590" y="322" width="30" height="30" rx="2" fill="var(--coral,#e0644d)" fill-opacity="0.22" stroke="currentColor" stroke-opacity="0.3"/>
      <rect x="620" y="322" width="30" height="30" rx="2" fill="var(--coral,#e0644d)" fill-opacity="0.22" stroke="currentColor" stroke-opacity="0.3"/>
      <rect x="650" y="322" width="180" height="30" rx="2" fill="currentColor" fill-opacity="0.04" stroke="currentColor" stroke-opacity="0.25" stroke-dasharray="4 3"/>
      <text x="740" y="341" font-size="9" font-style="italic" fill="currentColor" opacity="0.7">free tail (contiguous)</text>
    </g>
    <text x="650" y="380" font-size="9.5" font-style="italic" fill="currentColor" opacity="0.75">packed prefix · allocation never moves</text>
  </g>
</svg>

## Parameter and configuration reference

<figure>
<svg viewBox="0 0 1015 278" role="img" aria-labelledby="frag-pool-t frag-pool-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="frag-pool-t">A fragmented arena against a size-class pool</title>
  <desc id="frag-pool-d">Two strips represent the same 64-unit arena. The fragmented arena shows six live allocations of differing sizes separated by five free gaps of four, two, six, three and eight units; the largest single free run is eight units, so a twelve-unit request fails even though 23 units are free. The pooled arena divides the same space into fixed size classes: four blocks of eight units and four of four units, all either fully used or fully free, so any request rounds up to a class and either succeeds immediately or fails honestly.</desc>
  <defs>
    <marker id="frag-pool-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="1015" height="278" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">BYTE OFFSET</text>
  <text x="154" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">0</text>
  <text x="206" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">4</text>
  <text x="258" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">8</text>
  <text x="310" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">12</text>
  <text x="362" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">16</text>
  <text x="414" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">20</text>
  <text x="466" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">24</text>
  <text x="518" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">28</text>
  <text x="570" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">32</text>
  <text x="622" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">36</text>
  <text x="674" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">40</text>
  <text x="726" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">44</text>
  <text x="778" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">48</text>
  <text x="830" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">52</text>
  <text x="882" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">56</text>
  <text x="934" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">60</text>
  <text x="986" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">64</text>
  <rect x="154" y="62" width="78" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="193" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">live</text>
  <rect x="232" y="62" width="52" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="258" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">free</text>
  <rect x="284" y="62" width="104" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="336" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">live</text>
  <rect x="388" y="62" width="26" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="401" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">free</text>
  <rect x="414" y="62" width="130" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="479" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">live</text>
  <rect x="544" y="62" width="78" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="583" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">free</text>
  <rect x="622" y="62" width="91" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="668" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">live</text>
  <rect x="713" y="62" width="39" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="732" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">free</text>
  <rect x="752" y="62" width="130" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="817" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">live</text>
  <rect x="882" y="62" width="104" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="934" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">free</text>
  <text x="24" y="80" font-size="12" font-weight="700" fill="currentColor">Fragmented</text>
  <text x="24" y="97" font-size="10.5" fill="currentColor" opacity="0.8">23 free, max run 8</text>
  <text x="154" y="138" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">a 12-unit request fails with 23 units free — no run is long enough</text>
  <rect x="154" y="172" width="104" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="206" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">class A</text>
  <rect x="258" y="172" width="104" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="310" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">class A</text>
  <rect x="362" y="172" width="104" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="414" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">free A</text>
  <rect x="466" y="172" width="104" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="518" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">class A</text>
  <rect x="570" y="172" width="52" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="596" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">B</text>
  <rect x="622" y="172" width="52" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="648" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">B</text>
  <rect x="674" y="172" width="52" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="700" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">free</text>
  <rect x="726" y="172" width="52" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="752" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">B</text>
  <rect x="778" y="172" width="208" height="52" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="882" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">reserve</text>
  <text x="24" y="190" font-size="12" font-weight="700" fill="currentColor">Size-class pool</text>
  <text x="24" y="207" font-size="10.5" fill="currentColor" opacity="0.8">no partial blocks</text>
  <text x="154" y="248" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">every request rounds to a class — allocation cannot fail for want of a run</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.75">Size the classes from the actual distribution of aggregation buffers, not from powers of two by reflex.</text>
</svg>
<figcaption>Pooling wastes space on purpose. The rounding loss is bounded and predictable, which is worth far more in a long-running map than a fragmented arena that reports plenty of free memory and still cannot serve a tile.</figcaption>
</figure>

Every tunable value in the implementation above, with guidance for geospatial workloads. These tables scroll horizontally on narrow viewports.

| Parameter | Typical value | Spatial-workload guidance |
| --- | --- | --- |
| `gridBuckets` | `[512², 1024², 4096²]` | One power-of-two bucket per zoom band you render; the deepest zoom sets the largest reservation. A 4096² `u32` grid is 64 MiB. |
| `stagingBytes` | 80–96 MiB | Worst-case point batch: 10 M `vec2<f32>` positions is 80 MiB. Size to the densest tile, not the average. |
| `ringDepth` | 2–3 | Must exceed concurrent in-flight batches or a staging buffer is overwritten while the GPU still reads it. |
| `OFFSET_ALIGN` | 256 | `minStorageBufferOffsetAlignment` floor; bind-group offsets must be a multiple. Query `device.limits` to confirm. |
| `@workgroup_size` | 256 | Multiple of warp/wavefront width (32 NVIDIA, 64 AMD). Cap at `maxComputeWorkgroupSizeX`. |
| Fragmentation index target | < 0.30 | `1 − requestedBytes / reservedBytes`. Over 0.35 means buckets are oversized or zoom bands too coarse. |
| `maxStorageBufferBindingSize` | ≥ 128 MiB | A single 4096² grid plus a smoothed copy can approach this; request a higher limit or tile the grid. |
| Compaction trigger | gap ratio > 0.4 | Run `compact` when more than ~40% of a buffer's cells are empty, not every frame. |

The 256-byte sub-allocation alignment is the constraint that bites first: a bind group whose buffer offset is not a multiple of `minStorageBufferOffsetAlignment` raises a `GPUValidationError` at bind time, so `alignUp` must wrap every offset, not just buffer sizes. For authoritative wording on offset alignment and buffer usage flags, consult the [W3C WebGPU specification](https://www.w3.org/TR/webgpu/).

## Failure modes specific to fragmentation control

<figure>
<svg viewBox="0 0 522 335" role="img" aria-labelledby="frag-life-t frag-life-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="frag-life-t">The allocation discipline that keeps an arena defragmented</title>
  <desc id="frag-life-d">Three rules in order. First, allocate every aggregation buffer at its worst-case size at start-up rather than at the size the current frame needs, so a buffer never has to grow. Second, round every request up to a fixed size class so freed blocks are interchangeable and a free block always fits some future request. Third, free in reverse order of allocation within a frame where possible, which keeps the live region contiguous and leaves the tail free rather than punching holes in the middle.</desc>
  <defs>
    <marker id="frag-life-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="522" height="335" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">ALLOCATION DISCIPLINE · THREE RULES</text>
  <circle cx="36" cy="78" r="12" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.6"/>
  <text x="36" y="82" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">1</text>
  <rect x="58" y="44" width="222" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="169" y="70" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Allocate at worst case, once</text>
  <text x="169" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">size from the largest tile</text>
  <text x="306" y="82" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">a buffer that never grows never moves</text>
  <circle cx="36" cy="174" r="12" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.6"/>
  <text x="36" y="178" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">2</text>
  <rect x="58" y="139" width="222" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="169" y="165" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Round to a size class</text>
  <text x="169" y="187" text-anchor="middle" font-size="10.5" fill="var(--ink)">freed blocks stay interchangeable</text>
  <text x="306" y="178" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">bounded, predictable waste</text>
  <line x1="169" y1="115" x2="169" y2="133" stroke="currentColor" stroke-width="2" marker-end="url(#frag-life-a)"/>
  <circle cx="36" cy="268" r="12" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.6"/>
  <text x="36" y="272" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">3</text>
  <rect x="58" y="234" width="222" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="169" y="260" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Free in reverse within a frame</text>
  <text x="169" y="282" text-anchor="middle" font-size="10.5" fill="var(--ink)">keeps the live region contiguous</text>
  <text x="306" y="272" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">holes go to the tail, not the middle</text>
  <line x1="169" y1="210" x2="169" y2="228" stroke="currentColor" stroke-width="2" marker-end="url(#frag-life-a)"/>
  <text x="24" y="323" font-size="10.5" fill="currentColor" opacity="0.78">Track the largest free run, not the total free bytes — the total is the number that lies to you.</text>
</svg>
<figcaption>None of this is exotic allocator theory; it is the observation that WebGPU gives you no compaction primitive. Because a buffer cannot be moved once created, the only defence against fragmentation is not creating the fragments.</figcaption>
</figure>

- **Heap exhaustion despite free VRAM.** Per-frame `createBuffer`/`destroy` across zoom levels leaves the heap riddled with gaps; a large grid request then fails to find a contiguous span even though total free memory exceeds it. Detection: `createBuffer` latency climbs frame over frame and the fragmentation index passes 0.35. Fix: route all grid and point allocations through the pool so nothing is freed mid-session.
- **Ring buffer overwrite (stale reads).** A `ringDepth` smaller than the number of in-flight batches lets `nextStaging` hand back a buffer the GPU is still reading from the previous submission, corrupting the new frame's input. Detection: intermittent garbage cells that vanish when panning slows. Fix: raise `ringDepth` above the in-flight batch count and gate new batches on `queue.onSubmittedWorkDone()`.
- **Misaligned sub-allocation offset.** Packing a region at an offset that is not a multiple of 256 bytes raises `GPUValidationError: Offset ... is not a multiple of minStorageBufferOffsetAlignment` at bind time. Detection: synchronous validation error on `setBindGroup`. Fix: apply `alignUp(offset, OFFSET_ALIGN)` to every sub-allocated offset, padding the preceding region.
- **Oversized bucket inflating the fragmentation index.** Reserving a 4096² grid for a session that never zooms past 1024² wastes 60 MiB and pushes the index up even though there is zero churn. Detection: high fragmentation index with flat `createBuffer` latency. Fix: trim `gridBuckets` to the zoom bands actually rendered, or reserve the largest bucket lazily on first deep-zoom.
- **Device lost on an oversized compaction.** A compaction dispatch over a 64 MiB grid can trip the driver's TDR watchdog, invalidating every pooled buffer at once. Detection: `device.lost` resolves mid-pan. Fix: cap per-dispatch work and re-acquire the device through the [browser support fallback routing strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/), rebuilding the pool against the fresh device created during [WebGPU device initialization for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/).

## Backend and Python interop note

The pool only stays fragmentation-free if the Python side produces batches that fit the reserved `stagingBytes` without re-sizing it. Pre-tile the dataset server-side so no single batch exceeds the staging capacity, and emit positions as a contiguous, C-ordered `float32` array — a packed `vec2<f32>` layout — so a `writeBuffer` lands directly in the recycled buffer with no client-side repacking:

```python
import geopandas as gpd
import numpy as np
import pyarrow.parquet as pq

# Read pre-projected points (Web Mercator metres) from a GeoParquet tile.
gdf = gpd.read_parquet("tile_z12_x655_y1583.parquet")

# Pack as interleaved x,y float32 — contiguous vec2<f32> for the GPU staging buffer.
xy = np.empty((len(gdf), 2), dtype=np.float32)
xy[:, 0] = gdf.geometry.x.to_numpy()
xy[:, 1] = gdf.geometry.y.to_numpy()
xy = np.ascontiguousarray(xy)            # guarantee a gap-free row-major buffer

assert xy.nbytes <= 96 * 1024 * 1024, "batch exceeds reserved stagingBytes"
payload = xy.tobytes()                    # ships straight into nextStaging()
```

Two backend-side rules keep the GPU pool stable. First, project on the server — aggregation hashes in a single linear space, and mixing geographic degrees with metres corrupts cell indices regardless of how clean the buffer layout is. Second, cap each GeoParquet tile's point count to the `stagingBytes` budget so the ring never needs a larger buffer; if a dense tile would overflow, split it into sub-tiles rather than growing the reservation. Tuning the dispatch that consumes these batches — workgroup occupancy, indirect dispatch, timestamp profiling — is covered in [optimization flags for compute dispatches](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/optimization-flags-for-compute-dispatches/). For Python-hosted rendering servers, the `wgpu-py` bindings expose the same `createBuffer` and `writeBuffer` surface, so this pool ports directly to a headless backend.

## Related

- [Spatial Aggregation in GPU Memory](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/) — the binning and centroid passes whose buffers this pool keeps fragmentation-free.
- [Geometry Filtering with WGSL Compute Shaders](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/) — the compaction pattern that leaves gaps this page reclaims.
- [Async Dispatch Patterns for Spatial Clustering](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/async-dispatch-patterns-for-spatial-clustering/) — scheduling compaction and recycling off the render-blocking path.
- [Optimization Flags for Compute Dispatches](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/optimization-flags-for-compute-dispatches/) — workgroup sizing that compounds with the pool's reuse.
- [Memory Alignment for Spatial Data Buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) — the alignment rules behind sub-allocation offsets.

Up: [Spatial Aggregation in GPU Memory](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/)
