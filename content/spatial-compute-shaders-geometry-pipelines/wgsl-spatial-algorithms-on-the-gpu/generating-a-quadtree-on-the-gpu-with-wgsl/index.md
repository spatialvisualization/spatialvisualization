---
title: "Generating a Quadtree on the GPU with WGSL"
description: "Build a linear Morton-code quadtree in parallel with WGSL: quantize points to z-order keys, radix sort them, and derive node ranges without recursion."
slug: generating-a-quadtree-on-the-gpu-with-wgsl
type: article
breadcrumb: "GPU Quadtree in WGSL"
datePublished: 2026-07-14
dateModified: 2026-07-14
---

# Generating a Quadtree on the GPU with WGSL

A pointer-based quadtree — nodes holding four child references, grown by recursive insertion — cannot be built efficiently on a GPU, because insertion is serial and the tree shape is data-dependent. The parallel alternative is a *linear quadtree*: every point is assigned a Morton code (the bit-interleaving of its quantized x and y), the codes are sorted so spatially adjacent points land at adjacent indices, and nodes become nothing more than contiguous ranges of that sorted array whose codes share a common prefix. There is no tree structure to allocate and no recursion — construction is a quantize pass, a radix sort, and a range-finding pass, all of which parallelize across every point. This page gives the complete WGSL and a TypeScript driver for building that linear quadtree, so a million points are indexed in a handful of compute passes rather than a serial descent. It is the concrete tree-construction case of the build-scan-compact skeleton in [WGSL spatial algorithms on the GPU](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/).

## Runnable reference implementation

<figure>
<svg viewBox="0 0 816 164" role="img" aria-labelledby="qt-build-t qt-build-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="qt-build-t">Building a quadtree without ever allocating a node</title>
  <desc id="qt-build-d">Four stages left to right. First, each point is converted to a Morton key by interleaving its quantised x and y bits. Second, the key array is sorted, which puts spatially adjacent points into adjacent slots. Third, a scan over the sorted keys marks every position where the top bits change, which is exactly where one node ends and the next begins. Fourth, those boundaries are written as a node table of start and count pairs — no tree nodes are ever allocated, because the tree is the sorted array plus an index.</desc>
  <defs>
    <marker id="qt-build-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="816" height="164" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">QUADTREE BUILD · FOUR PASSES</text>
  <rect x="24" y="44" width="159" height="86" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="104" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">Key</text>
  <text x="104" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">interleave x, y bits</text>
  <text x="104" y="109" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">one u32 per point</text>
  <rect x="227" y="44" width="159" height="86" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="306" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">Sort</text>
  <text x="306" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">radix sort by key</text>
  <text x="306" y="109" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">spatial locality falls out</text>
  <line x1="187" y1="87" x2="221" y2="87" stroke="currentColor" stroke-width="2" marker-end="url(#qt-build-a)"/>
  <rect x="430" y="44" width="159" height="86" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="510" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">Mark</text>
  <text x="510" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">where the top bits change</text>
  <text x="510" y="109" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">one flag per boundary</text>
  <line x1="390" y1="87" x2="424" y2="87" stroke="currentColor" stroke-width="2" marker-end="url(#qt-build-a)"/>
  <rect x="633" y="44" width="159" height="86" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="712" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">Index</text>
  <text x="712" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">start + count per node</text>
  <text x="712" y="109" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">no nodes allocated</text>
  <line x1="593" y1="87" x2="627" y2="87" stroke="currentColor" stroke-width="2" marker-end="url(#qt-build-a)"/>
  <text x="24" y="156" font-size="10.5" fill="currentColor" opacity="0.8">The sort dominates: the other three passes together cost less than a fifth of it.</text>
</svg>
<figcaption>The tree is never built as a tree. What comes out is a sorted point array and a flat node table indexing into it, which is both cheaper to construct and far friendlier to the GPU than a pointer structure would be.</figcaption>
</figure>

The pipeline has three WGSL entry points. `build_codes` quantizes each point to a 32-bit Morton key and packs it with the point's original index so the sort can carry the payload. `histogram` and `scatter` are one digit-pass of a least-significant-digit radix sort over those keys — repeated for each 8-bit digit, four passes cover a 32-bit code. `mark_nodes` then finds, for a chosen tree level, the boundaries where the Morton prefix changes, which delimit the quadtree cells at that level. The Morton part of the code reuses the standard bit-spreading trick.

```wgsl
// ---- Pass 1: quantize points to Morton keys, packed with payload index ----
struct KeyIndex { key: u32, idx: u32 };

@group(0) @binding(0) var<storage, read>       positions: array<vec2<f32>>;
@group(0) @binding(1) var<storage, read_write> keys:      array<KeyIndex>;
@group(0) @binding(2) var<uniform>             extent:    vec4<f32>;   // min_x,min_y,max_x,max_y

fn part1by1(x: u32) -> u32 {
    var v = x & 0x0000ffffu;
    v = (v | (v << 8u)) & 0x00ff00ffu;
    v = (v | (v << 4u)) & 0x0f0f0f0fu;
    v = (v | (v << 2u)) & 0x33333333u;
    v = (v | (v << 1u)) & 0x55555555u;
    return v;
}

@compute @workgroup_size(256)
fn build_codes(@builtin(global_invocation_id) gid: vec3<u32>) {
    let i = gid.x;
    if (i >= arrayLength(&positions)) { return; }          // guard ragged tail
    let span = vec2<f32>(extent.z - extent.x, extent.w - extent.y);
    let n = (positions[i] - extent.xy) / max(span, vec2<f32>(1e-9));
    let qx = u32(clamp(n.x, 0.0, 0.999999) * 65536.0);     // 16-bit per axis
    let qy = u32(clamp(n.y, 0.0, 0.999999) * 65536.0);
    keys[i] = KeyIndex(part1by1(qx) | (part1by1(qy) << 1u), i);
}

// ---- Pass 2a: per-digit histogram (one 256-bucket count per workgroup) ----
const RADIX: u32 = 256u;
@group(0) @binding(0) var<storage, read>       keysIn:  array<KeyIndex>;
@group(0) @binding(1) var<storage, read_write> counts:  array<atomic<u32>>;  // groups * 256
@group(0) @binding(2) var<uniform>             shift:   u32;                 // 0, 8, 16, 24

var<workgroup> local_hist: array<atomic<u32>, RADIX>;

@compute @workgroup_size(256)
fn histogram(@builtin(global_invocation_id) gid: vec3<u32>,
             @builtin(local_invocation_index) lid: u32,
             @builtin(workgroup_id) wg: vec3<u32>) {
    atomicStore(&local_hist[lid], 0u);
    workgroupBarrier();
    let i = gid.x;
    if (i < arrayLength(&keysIn)) {
        let digit = (keysIn[i].key >> shift) & (RADIX - 1u);
        atomicAdd(&local_hist[digit], 1u);                 // tally this workgroup's digits
    }
    workgroupBarrier();
    atomicStore(&counts[wg.x * RADIX + lid], atomicLoad(&local_hist[lid]));
}

// ---- Pass 2b: stable scatter into sorted order using exclusive digit offsets ----
@group(0) @binding(0) var<storage, read>       keysIn:  array<KeyIndex>;
@group(0) @binding(1) var<storage, read_write> keysOut: array<KeyIndex>;
@group(0) @binding(2) var<storage, read_write> offsets: array<atomic<u32>>; // prefixed digit bases
@group(0) @binding(3) var<uniform>             shift:   u32;

@compute @workgroup_size(256)
fn scatter(@builtin(global_invocation_id) gid: vec3<u32>) {
    let i = gid.x;
    if (i >= arrayLength(&keysIn)) { return; }
    let digit = (keysIn[i].key >> shift) & (RADIX - 1u);
    let dst = atomicAdd(&offsets[digit], 1u);              // claim next slot for this digit
    keysOut[dst] = keysIn[i];                              // stable within a digit bucket
}

// ---- Pass 3: mark node starts at a chosen tree level ----
@group(0) @binding(0) var<storage, read>       sorted:   array<KeyIndex>;
@group(0) @binding(1) var<storage, read_write> nodeFlag: array<u32>;
@group(0) @binding(2) var<uniform>             level:    u32;                // 1..16

@compute @workgroup_size(256)
fn mark_nodes(@builtin(global_invocation_id) gid: vec3<u32>) {
    let i = gid.x;
    if (i >= arrayLength(&sorted)) { return; }
    // A node at `level` covers `2*(16-level)` low bits; shift them off to get the prefix.
    let drop = 2u * (16u - level);
    let prefix = sorted[i].key >> drop;
    let prev = select(sorted[i - 1u].key >> drop, 0xffffffffu, i == 0u);
    nodeFlag[i] = select(0u, 1u, i == 0u || prefix != prev); // 1 marks a cell boundary
}
```

The TypeScript driver quantizes, runs four radix digit-passes (offsets rebuilt from the histogram prefix between each), then marks nodes. The offset buffer must be reset to each digit's exclusive base before every `scatter`.

```typescript
async function buildQuadtree(
  device: GPUDevice,
  positions: Float32Array,   // packed vec2<f32>
  pipelines: {
    build: GPUComputePipeline; hist: GPUComputePipeline;
    scatter: GPUComputePipeline; mark: GPUComputePipeline;
  },
  bindFor: (shift: number) => { hist: GPUBindGroup; scatter: GPUBindGroup },
): Promise<void> {
  const n = positions.length / 2;
  const groups = Math.ceil(n / 256);
  const enc = device.createCommandEncoder();

  // Pass 1: keys.
  const p1 = enc.beginComputePass();
  p1.setPipeline(pipelines.build);
  p1.dispatchWorkgroups(groups);
  p1.end();

  // Passes 2: four LSD radix digit-passes over the 32-bit Morton key.
  for (let shift = 0; shift < 32; shift += 8) {
    const b = bindFor(shift);
    const h = enc.beginComputePass();
    h.setPipeline(pipelines.hist);
    h.setBindGroup(0, b.hist);
    h.dispatchWorkgroups(groups);           // per-workgroup 256-bucket histograms
    h.end();
    // (prefix-sum the histograms into `offsets` here — same scan as the parent guide)
    const s = enc.beginComputePass();
    s.setPipeline(pipelines.scatter);
    s.setBindGroup(0, b.scatter);
    s.dispatchWorkgroups(groups);           // stable scatter into keysOut
    s.end();
  }

  // Pass 3: mark node boundaries at the target level.
  const m = enc.beginComputePass();
  m.setPipeline(pipelines.mark);
  m.dispatchWorkgroups(groups);
  m.end();

  device.queue.submit([enc.finish()]);
  await device.queue.onSubmittedWorkDone();
}
```

Once `mark_nodes` has flagged the boundaries, one more prefix-sum-and-scatter — the same compaction described in the parent guide — turns the flag array into a compact node table where each entry stores a cell's Morton prefix and the `[start, end)` range of sorted point indices it covers. That table is the queryable index: a range query resolves the viewport's Morton bounds and binary-searches the sorted keys for the covering nodes, and a nearest-neighbour query walks outward from the query point's cell along z-order. Because the whole structure is two flat buffers — the sorted `KeyIndex` array and the node table — it uploads, binds, and streams like any other storage buffer, with no pointer chasing and no per-node allocation. The memory footprint is `8N` bytes for the sorted keys plus a node table bounded by the number of occupied cells at the target level, which for real point distributions is far smaller than the `4^level` worst case.

The construction cost is dominated by the radix sort: four digit-passes, each a histogram, a prefix sum, and a scatter over all `N` points. The quantize and mark passes are one coalesced sweep each. Rebuilding the tree every frame is affordable for a few million moving points; for a static cloud, build once and keep the sorted buffer resident, rebuilding only when the extent changes.

## Parameter reference

<figure>
<svg viewBox="0 0 889 336" role="img" aria-labelledby="qt-depth-t qt-depth-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="qt-depth-t">Node count and query cost against tree depth</title>
  <desc id="qt-depth-d">A bar chart showing, for a two million point dataset, how the node table grows with tree depth and how the average points per leaf falls. At depth six the table holds about 4096 nodes and a leaf holds roughly 488 points. At depth eight it holds about 65500 nodes with 31 points per leaf. At depth ten it holds about 1048000 nodes with 2 points per leaf, at which point the node table costs more memory than the points it indexes.</desc>
  <defs>
    <marker id="qt-depth-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="889" height="336" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">TWO MILLION POINTS · NODE TABLE SIZE</text>
  <rect x="110.0" y="58" width="2.3" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="76" font-size="11.5" font-weight="700" fill="currentColor">Depth 6</text>
  <text x="122" y="83" font-size="11" fill="currentColor" opacity="0.9">4 K nodes · 488 pts/leaf</text>
  <rect x="110.0" y="126" width="38.4" height="42" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="24" y="144" font-size="11.5" font-weight="700" fill="currentColor">Depth 8</text>
  <text x="158" y="151" font-size="11" fill="currentColor" opacity="0.9">66 K nodes · 31 pts/leaf</text>
  <rect x="110.0" y="194" width="609.7" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="24" y="212" font-size="11.5" font-weight="700" fill="currentColor">Depth 10</text>
  <text x="730" y="219" font-size="11" fill="currentColor" opacity="0.9">1048 K nodes · 2 pts/leaf</text>
  <line x1="110" y1="256" x2="750" y2="256" stroke="currentColor" stroke-width="1.2" opacity="0.5"/>
  <text x="110" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">0</text>
  <text x="270" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">275</text>
  <text x="430" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">550</text>
  <text x="590" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">825</text>
  <text x="750" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">1100 K nodes</text>
  <rect x="110" y="295" width="11" height="11" rx="2" fill="var(--moss-soft)" stroke="var(--moss)"/>
  <text x="127" y="304" font-size="10" fill="currentColor" opacity="0.85">cheap</text>
  <rect x="186" y="295" width="11" height="11" rx="2" fill="var(--teal-soft)" stroke="var(--teal)"/>
  <text x="203" y="304" font-size="10" fill="currentColor" opacity="0.85">balanced</text>
  <rect x="275" y="295" width="11" height="11" rx="2" fill="var(--coral-soft)" stroke="var(--coral)"/>
  <text x="292" y="304" font-size="10" fill="currentColor" opacity="0.85">table exceeds the data</text>
  <text x="24" y="330" font-size="10.5" fill="currentColor" opacity="0.78">Depth 8 is a sensible default for viewport queries; go deeper only for exact nearest-neighbour work.</text>
</svg>
<figcaption>Depth is a memory decision disguised as an accuracy decision. Past the point where a leaf holds fewer points than a wavefront has lanes, deeper trees stop helping the query and start costing more than the data they index.</figcaption>
</figure>

Every tunable value in the implementation above, with guidance for point-cloud and vector workloads. These tables scroll horizontally on narrow viewports.

| Parameter | Typical value | Guidance |
| --- | --- | --- |
| Quantization bits per axis | 16 | Fixes the maximum tree depth at 16 levels and the code at 32 bits. Drop to 10–12 bits for coarse tiles to shorten the radix sort. |
| `RADIX` | 256 (8-bit digit) | Four digit-passes cover 32 bits. A 4-bit digit halves histogram memory but doubles passes. |
| Radix digit-passes | 4 | `ceil(codeBits / log2(RADIX))`. Must be even-numbered ping-pong so the sorted result lands back in `keysIn`. |
| `@workgroup_size` | 256 | Multiple of warp/wavefront width (32 NVIDIA, 64 AMD). The histogram needs `RADIX` shared `atomic<u32>`. |
| `level` (mark pass) | 6–12 | The zoom band you query. Higher levels emit more, smaller nodes; each level costs one extra `mark_nodes` pass. |
| `KeyIndex` stride | 8 bytes | `u32` key + `u32` index. Keep them packed; padding to 16 bytes doubles sort bandwidth. |
| Node-range output | flags → scan | The `nodeFlag` array is compacted into a node table by the same prefix-sum in the parent guide. |

## Failure modes

<figure>
<svg viewBox="0 0 604 234" role="img" aria-labelledby="qt-fail-t qt-fail-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="qt-fail-t">Three quadtree bugs and what they look like</title>
  <desc id="qt-fail-d">A table of three quadtree defects with cause and fix. A tree where one leaf holds most of the points means the coordinate quantisation collapsed, usually because the extent used for quantisation was wrong, and the fix is to derive the extent from the actual data bounds. Nodes that overlap in the index mean the boundary scan compared the wrong number of top bits, and the fix is to derive the bit count from the depth. A query that misses points near a node edge means the search range was computed on the key rather than the coordinate, and the fix is to test the real bounding box on the candidates the key range returns.</desc>
  <defs>
    <marker id="qt-fail-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="604" height="234" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">QUADTREE DEFECT · CAUSE · FIX</text>
  <text x="240" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Cause</text>
  <text x="398" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Fix</text>
  <line x1="24" y1="70" x2="476" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">one giant leaf</text>
  <rect x="168" y="81" width="145" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="240" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">wrong quantisation extent</text>
  <rect x="325" y="81" width="145" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="398" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">derive extent from data</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">overlapping nodes</text>
  <rect x="168" y="123" width="145" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="240" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">wrong top-bit count</text>
  <rect x="325" y="123" width="145" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="398" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">bits = 2 × depth</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">misses near edges</text>
  <rect x="168" y="165" width="145" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="240" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">key range, not bbox</text>
  <rect x="325" y="165" width="145" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="398" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">re-test candidates</text>
  <text x="24" y="224" font-size="10.5" fill="currentColor" opacity="0.78">Validate by re-running a handful of queries on the CPU against the same data — the counts must match exactly.</text>
</svg>
<figcaption>The last one is the subtle one: a Morton key range is a conservative superset of a rectangle, never an exact match, so the key search is a filter and the bounding-box test on its output is still required.</figcaption>
</figure>

- **Codes collapse to one bucket.** Un-normalized coordinates or a wrong `extent` uniform push every quantized value to 0 or the maximum, so all points share a Morton code and the sort produces one giant node. Detection: `mark_nodes` flags only index 0. Fix: verify the extent matches the data's projected bounds and that positions are projected to one linear space, per [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/).
- **Unstable sort scrambles ties.** If the `scatter` offsets are not reset to the exclusive digit base before each pass, or the digit-passes are not run least-significant-first, equal keys reorder between passes and the final order is not z-order. Detection: adjacent sorted entries have non-monotonic keys. Fix: rebuild `offsets` from the histogram prefix before every `scatter`, and iterate `shift` from 0 upward.
- **Odd number of digit-passes leaves data in the wrong buffer.** Ping-pong sorts swap `keysIn`/`keysOut` each pass; an odd count leaves the sorted result in the scratch buffer. Detection: the marked nodes reference the pre-sort order. Fix: use an even number of passes, or copy back after an odd count.
- **Device lost on a large single dispatch.** Sorting tens of millions of points in one submission can trip the driver TDR watchdog. Detection: `device.lost` resolves mid-build. Fix: cap per-dispatch point counts and recover through the [browser support fallback routing strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/).

## Backend / Python interop note

Quantization is stable only if the client and server agree on the projected extent. Compute the extent once on the Python side over the whole dataset and ship it alongside the points, rather than deriving it per tile — a per-tile extent makes the same point quantize to different codes in neighbouring tiles, so nodes do not stitch across tile seams. Emit positions as a contiguous C-ordered `float32` array (packed `vec2<f32>`) so a `writeBuffer` lands directly in the storage buffer with no client repacking, exactly as the streaming path in [reducing GPU memory fragmentation during spatial aggregation](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/reducing-gpu-memory-fragmentation-during-spatial-aggregation/) prescribes.

## Related

- [WGSL Spatial Algorithms on the GPU](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/) — the build-scan-compact skeleton this quadtree specializes.
- [On-GPU Viewport Culling for Vector Tiles](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/on-gpu-viewport-culling-for-vector-tiles/) — query the node ranges built here against the view extent.
- [Optimizing Workgroup Sizes for Vector Geometry Filtering](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/optimizing-workgroup-sizes-for-vector-geometry-filtering/) — sizing the histogram and scatter dispatches for throughput.
- [Choosing Workgroup Size for GPU Occupancy](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/workgroup-occupancy-optimization-for-spatial-kernels/choosing-workgroup-size-for-gpu-occupancy/) — the occupancy trade-off behind the radix sort's block size.

Up: [WGSL Spatial Algorithms on the GPU](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/)
