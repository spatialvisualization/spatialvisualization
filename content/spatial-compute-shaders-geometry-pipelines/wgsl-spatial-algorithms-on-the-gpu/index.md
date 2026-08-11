---
title: "WGSL Spatial Algorithms on the GPU"
description: "Build spatial algorithms as WGSL compute shaders: parallel quadtree construction, viewport culling, and prefix-sum stream compaction for level of detail."
slug: wgsl-spatial-algorithms-on-the-gpu
type: guide
breadcrumb: "WGSL Spatial Algorithms"
datePublished: 2026-07-14
dateModified: 2026-07-14
---

# WGSL Spatial Algorithms on the GPU

The spatial index a CPU builds with a recursive descent — subdivide a node, sort points into children, recurse — is exactly the shape a GPU hates. Recursion, data-dependent branching, and a growing pointer tree are serial by construction, so a naive port stalls a single thread while thousands sit idle. Yet the algorithms themselves are embarrassingly parallel once you stop expressing them recursively: a quadtree is a sort by interleaved bit code, a viewport cull is one independent bounds test per feature, and building a level-of-detail subset is a scan followed by a scatter. This area is about rewriting the classic spatial toolbox — tree construction, culling, and compaction — as flat, index-free WGSL compute passes whose only sequential dependency is a prefix sum, so a million features are indexed or culled inside a single frame rather than across dozens of them.

These guides sit inside [Spatial Compute Shaders & Geometry Pipelines](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/) and assume you already treat a compute pass as a first-class GPU program rather than a fragment shader pressed into service — the distinction is drawn in the [compute versus render pipeline fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) reference. The algorithms here are the structural counterparts to the value-oriented passes elsewhere in this section: where [geometry filtering with WGSL compute shaders](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/) drops features by predicate and [spatial aggregation in GPU memory](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/) reduces them into grids, the passes below reorganize features into an index, a survivor list, or a thinned subset. All three lean on the same three primitives — an atomic counter, a parallel prefix sum, and an indirect dispatch — and all three are sensitive to the buffer stride rules in [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/), because a Morton code or a compaction cursor computed over a misaligned array indexes garbage.

<svg viewBox="0 0 940 340" role="img" aria-labelledby="wsa-flow-t wsa-flow-d" xmlns="http://www.w3.org/2000/svg" style="max-width:920px;margin:1.5rem auto;display:block;font-family:inherit">
  <title id="wsa-flow-t">The build, scan, compact pipeline shared by GPU spatial algorithms</title>
  <desc id="wsa-flow-d">A packed feature buffer of positions and bounds feeds a parallel build pass at workgroup size 256, which runs one independent invocation per feature to compute a per-feature key: a Morton code for quadtree construction, a keep flag for viewport culling, or a level-of-detail flag for point-cloud thinning. The keep flags feed an exclusive prefix-sum scan pass that turns the flag array into per-feature output offsets and a total survivor count. A compact pass, again at workgroup size 256, reads each feature's flag and scan offset and scatters survivors into a dense output buffer with no gaps. The survivor total is written into an indirect draw arguments buffer as the vertex or instance count, so the following render pass draws exactly the compacted survivors with dispatchWorkgroupsIndirect or drawIndirect and never reads the count back to the CPU. The entire chain stays in GPU VRAM: build, scan, and compact are three compute passes recorded into one command encoder, and only the indirect argument buffer crosses into the render pass.</desc>
  <defs>
    <marker id="wsa-arr" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="940" height="340" fill="var(--canvas,#fbf8f2)"/>
  <rect x="10" y="44" width="918" height="230" rx="12" fill="currentColor" fill-opacity="0.03" stroke="currentColor" stroke-opacity="0.28" stroke-dasharray="5 4"/>
  <text x="470" y="62" text-anchor="middle" font-size="12" letter-spacing="1.4" fill="currentColor" opacity="0.6">GPU VRAM · THREE COMPUTE PASSES · INDIRECT HAND-OFF TO RENDER</text>
  <g stroke="currentColor" stroke-width="2" fill="none" marker-end="url(#wsa-arr)">
    <line x1="150" y1="140" x2="176" y2="140"/>
    <line x1="330" y1="140" x2="356" y2="140"/>
    <line x1="510" y1="140" x2="536" y2="140"/>
    <line x1="690" y1="140" x2="716" y2="140"/>
  </g>
  <g stroke="currentColor" stroke-width="1.6" fill="none" stroke-dasharray="4 4" opacity="0.75" marker-end="url(#wsa-arr)">
    <path d="M600 176 V232 H806 V176"/>
  </g>
  <text x="600" y="252" text-anchor="middle" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.78">survivor count → indirect draw args</text>
  <g stroke-width="2" text-anchor="middle">
    <rect x="20" y="112" width="130" height="56" rx="8" fill="var(--teal,#156a73)" fill-opacity="0.12" stroke="var(--teal,#156a73)"/>
    <text x="85" y="136" font-size="12" font-weight="600" fill="currentColor">features</text>
    <text x="85" y="154" font-size="9" fill="currentColor" opacity="0.85" font-family="ui-monospace,Menlo,Consolas,monospace">pos + bounds</text>
    <rect x="178" y="102" width="152" height="76" rx="10" fill="var(--coral,#e0644d)" fill-opacity="0.13" stroke="var(--coral,#e0644d)"/>
    <text x="254" y="124" font-size="12.5" font-weight="600" fill="currentColor">Pass 1 · build</text>
    <text x="254" y="140" font-size="9" fill="currentColor" opacity="0.85" font-family="ui-monospace,Menlo,Consolas,monospace">@workgroup_size(256)</text>
    <text x="254" y="160" font-size="10.5" fill="currentColor" opacity="0.9">key: morton / flag</text>
    <rect x="358" y="102" width="152" height="76" rx="10" fill="var(--gold,#d99b27)" fill-opacity="0.15" stroke="var(--gold,#d99b27)"/>
    <text x="434" y="124" font-size="12.5" font-weight="600" fill="currentColor">Pass 2 · scan</text>
    <text x="434" y="140" font-size="9" fill="currentColor" opacity="0.85" font-family="ui-monospace,Menlo,Consolas,monospace">exclusive prefix</text>
    <text x="434" y="160" font-size="10.5" fill="currentColor" opacity="0.9">flags → offsets</text>
    <rect x="538" y="102" width="152" height="76" rx="10" fill="var(--coral,#e0644d)" fill-opacity="0.13" stroke="var(--coral,#e0644d)"/>
    <text x="614" y="124" font-size="12.5" font-weight="600" fill="currentColor">Pass 3 · compact</text>
    <text x="614" y="140" font-size="9" fill="currentColor" opacity="0.85" font-family="ui-monospace,Menlo,Consolas,monospace">@workgroup_size(256)</text>
    <text x="614" y="160" font-size="10.5" fill="currentColor" opacity="0.9">scatter survivors</text>
    <rect x="718" y="112" width="120" height="56" rx="9" fill="var(--violet,#6a4a9c)" fill-opacity="0.14" stroke="var(--violet,#6a4a9c)"/>
    <text x="778" y="136" font-size="12" font-weight="600" fill="currentColor">Render pass</text>
    <text x="778" y="154" font-size="8.5" fill="currentColor" opacity="0.85">drawIndirect</text>
    <rect x="746" y="200" width="120" height="42" rx="8" fill="var(--violet,#6a4a9c)" fill-opacity="0.1" stroke="var(--violet,#6a4a9c)" stroke-dasharray="5 3"/>
    <text x="806" y="216" font-size="10" font-weight="600" fill="currentColor">indirect args</text>
    <text x="806" y="231" font-size="8.5" fill="currentColor" opacity="0.85" font-family="ui-monospace,Menlo,Consolas,monospace">count · u32</text>
  </g>
</svg>

## Prerequisites

Before implementing the passes below, you should have:

1. **A valid `GPUDevice`** with `maxComputeInvocationsPerWorkgroup`, `maxComputeWorkgroupStorageSize`, and `maxStorageBufferBindingSize` inspected against your feature count — adapter negotiation is covered in [initializing WebGPU devices for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/).
2. **A working exclusive prefix sum.** Every algorithm here compacts, and compaction needs a scan that maps each survivor's flag to a unique output slot. A single-workgroup Blelloch scan is enough up to `2 × workgroup_size` elements; beyond that you need the block-scan-then-add pattern shown in Step 3.
3. **Understanding of WGSL `atomic<u32>`.** The order-independent variant of compaction claims output slots with `atomicAdd` on a shared cursor. Only `atomic<u32>` and `atomic<i32>` exist — there is no atomic float.
4. **Structure-of-Arrays inputs.** Positions, bounds, and keys live in separate tightly packed arrays. Interleaving them shifts every element off its stride and corrupts the Morton code; the [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) reference explains the 16-byte rule that bites here.
5. **Coordinates already projected** into one linear space (Web Mercator metres or normalized tile space). Morton codes and frustum tests both assume a single coordinate system; mixing degrees with metres scrambles the bit interleave.

## API and WGSL reference

The types and limits below govern every algorithm in this area. The prefix-sum workgroup budget and the indirect-argument layout are the two constraints that bite first at GIS scale.

| Field / rule | Value | Why it matters here |
| --- | --- | --- |
| `atomic<T>` | `u32` / `i32` only | Order-independent compaction claims slots with `atomicAdd`; no atomic float exists. |
| `var<workgroup>` scan budget | `maxComputeWorkgroupStorageSize` (≥ 16 KiB) | A single-block Blelloch scan needs `2 × workgroup_size` `u32` in shared memory. |
| `@workgroup_size` | ≤ `maxComputeInvocationsPerWorkgroup` (≥ 256) | 256 is the portable default; the scan block size must be a power of two. |
| Indirect draw args | 16 bytes (`vertexCount, instanceCount, firstVertex, firstInstance`) | `drawIndirect` reads the survivor count straight from VRAM — no readback. |
| Indirect dispatch args | 12 bytes (`x, y, z` workgroup counts) | `dispatchWorkgroupsIndirect` sizes the next pass from a GPU-computed count. |
| `GPUBufferUsage` for keys | `STORAGE \| COPY_DST` | The build pass writes Morton codes or flags a downstream scan reads. |
| Indirect buffer usage | `STORAGE \| INDIRECT \| COPY_DST` | The buffer is written by compute and consumed by `drawIndirect` / `dispatchWorkgroupsIndirect`. |
| `firstTrailingBit` / bit ops | WGSL builtins | Morton interleave and quadtree level extraction are pure bit manipulation. |

These tables scroll horizontally on narrow viewports. For authoritative wording on atomic ordering, indirect arguments, and storage access, consult the [W3C WebGPU specification](https://www.w3.org/TR/webgpu/) and the [WGSL specification](https://www.w3.org/TR/WGSL/).

## Implementation walkthrough

<figure>
<svg viewBox="0 0 524 276" role="img" aria-labelledby="wa-primitives-t wa-primitives-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="wa-primitives-t">The four primitives every spatial kernel is built from</title>
  <desc id="wa-primitives-d">A table of four GPU primitives with what each one produces and the spatial algorithm that depends on it. A parallel map produces one output per input and underlies reprojection and predicate evaluation. A prefix sum produces a running total and underlies stream compaction and bucket offsets. An atomic counter produces a unique slot per caller and underlies scatter writes and histogram binning. A sort by key produces spatially ordered data and underlies quadtree construction and nearest-neighbour queries.</desc>
  <defs>
    <marker id="wa-primitives-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="524" height="276" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">FOUR PRIMITIVES · WHAT THEY BUILD</text>
  <text x="232" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Produces</text>
  <text x="410" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Spatial algorithm it enables</text>
  <line x1="24" y1="70" x2="500" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">Parallel map</text>
  <rect x="148" y="81" width="167" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="232" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">one output per input</text>
  <rect x="327" y="81" width="167" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="410" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">reprojection · predicates</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">Prefix sum</text>
  <rect x="148" y="123" width="167" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="232" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">a running total</text>
  <rect x="327" y="123" width="167" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="410" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">stream compaction · offsets</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">Atomic counter</text>
  <rect x="148" y="165" width="167" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="232" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">a unique slot</text>
  <rect x="327" y="165" width="167" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="410" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">scatter writes · binning</text>
  <text x="24" y="227" font-size="11.5" font-weight="700" fill="currentColor">Sort by key</text>
  <rect x="148" y="207" width="167" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="232" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">spatial ordering</text>
  <rect x="327" y="207" width="167" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="410" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">quadtrees · nearest neighbour</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.78">Only the last is genuinely expensive; the first three are close to bandwidth-bound.</text>
</svg>
<figcaption>Almost every algorithm on the pages below is a composition of these four. Recognising which primitive a problem needs is usually more productive than searching for a GPU version of the CPU algorithm you already have.</figcaption>
</figure>

Every algorithm here is a variation on one skeleton: a **build** pass computes a per-feature key, a **scan** pass turns per-feature keep-flags into output offsets, and a **compact** pass scatters survivors into a dense buffer. The steps below assemble that skeleton, then specialize it for tree construction and for indirect hand-off.

### Step 1 — Compute a per-feature key in parallel

The build pass runs one invocation per feature with no cross-thread communication, so it scales linearly across the whole GPU. For a quadtree it emits a Morton code — the interleaved bits of the quantized x and y — which sorts points into z-order, the traversal that places spatially close points at adjacent indices. The same pass shape emits a single keep-flag for culling or thinning; only the body changes.

```wgsl
@group(0) @binding(0) var<storage, read>       positions: array<vec2<f32>>;
@group(0) @binding(1) var<storage, read_write> codes:     array<u32>;
@group(0) @binding(2) var<uniform>             extent:    vec4<f32>; // min_x,min_y,max_x,max_y

// Spread the low 16 bits of v into even bit positions (Morton part 1).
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
    if (i >= arrayLength(&positions)) { return; }  // guard the ragged tail workgroup

    let span = vec2<f32>(extent.z - extent.x, extent.w - extent.y);
    let n = (positions[i] - extent.xy) / span;      // normalize to [0,1)
    // Quantize to a 16-bit grid per axis, then interleave: 32-bit Morton key.
    let qx = u32(clamp(n.x, 0.0, 1.0) * 65535.0);
    let qy = u32(clamp(n.y, 0.0, 1.0) * 65535.0);
    codes[i] = part1by1(qx) | (part1by1(qy) << 1u);
}
```

The spatial-data-specific choice is quantizing to a fixed 16-bit grid per axis before interleaving: it fixes the tree's maximum depth at 16 levels and makes every code directly comparable, which is what lets the subsequent sort be a plain radix sort over `u32` rather than a geometric descent.

### Step 2 — Flag survivors with an independent predicate

Culling and level-of-detail thinning both reduce to a boolean per feature: inside the viewport, or selected for this detail level. The build pass writes a `0`/`1` flag array that the scan consumes. Keeping the flag separate from the payload means the scan touches only 4 bytes per feature, not the whole struct.

```wgsl
@group(0) @binding(0) var<storage, read>       bounds: array<vec4<f32>>; // min_x,min_y,max_x,max_y
@group(0) @binding(1) var<storage, read_write> flags:  array<u32>;
@group(0) @binding(2) var<uniform>             view:   vec4<f32>;        // viewport extent

@compute @workgroup_size(256)
fn flag_visible(@builtin(global_invocation_id) gid: vec3<u32>) {
    let i = gid.x;
    if (i >= arrayLength(&bounds)) { return; }
    let b = bounds[i];
    // Separating-axis overlap test between feature AABB and viewport AABB.
    let outside = b.z < view.x || b.x > view.z || b.w < view.y || b.y > view.w;
    flags[i] = select(1u, 0u, outside);   // 1 = keep, 0 = cull
}
```

### Step 3 — Scan the flags into output offsets

An exclusive prefix sum turns the flag array into per-feature output slots: `offset[i]` is the count of survivors strictly before `i`, and the final total is the survivor count. Small arrays scan in one workgroup; large arrays scan per block, then a second pass adds each block's base. The single-block Blelloch scan below is the reusable core.

```wgsl
const BLOCK: u32 = 256u;
var<workgroup> temp: array<u32, BLOCK * 2u>;

@group(0) @binding(0) var<storage, read>       flags:      array<u32>;
@group(0) @binding(1) var<storage, read_write> offsets:    array<u32>;
@group(0) @binding(2) var<storage, read_write> blockTotal: array<atomic<u32>>; // per-block sums

@compute @workgroup_size(BLOCK)
fn scan_block(@builtin(local_invocation_index) lid: u32,
              @builtin(workgroup_id) wg: vec3<u32>) {
    let base = wg.x * BLOCK * 2u;
    temp[2u * lid]      = flags[base + 2u * lid];
    temp[2u * lid + 1u] = flags[base + 2u * lid + 1u];

    var offset = 1u;
    for (var d = BLOCK; d > 0u; d >>= 1u) {        // up-sweep (reduce)
        workgroupBarrier();
        if (lid < d) {
            let ai = offset * (2u * lid + 1u) - 1u;
            let bi = offset * (2u * lid + 2u) - 1u;
            temp[bi] += temp[ai];
        }
        offset <<= 1u;
    }
    if (lid == 0u) {
        atomicStore(&blockTotal[wg.x], temp[BLOCK * 2u - 1u]);
        temp[BLOCK * 2u - 1u] = 0u;                // clear the last element
    }
    for (var d = 1u; d < BLOCK * 2u; d <<= 1u) {   // down-sweep
        offset >>= 1u;
        workgroupBarrier();
        if (lid < d) {
            let ai = offset * (2u * lid + 1u) - 1u;
            let bi = offset * (2u * lid + 2u) - 1u;
            let t = temp[ai];
            temp[ai] = temp[bi];
            temp[bi] += t;
        }
    }
    workgroupBarrier();
    offsets[base + 2u * lid]      = temp[2u * lid];
    offsets[base + 2u * lid + 1u] = temp[2u * lid + 1u];
}
```

The two `workgroupBarrier()` phases are load-bearing: the up-sweep must complete before the last element is cleared, and every down-sweep level must publish its writes before the next reads them. Skipping either yields offsets that collide, so two survivors scatter to the same slot and one is silently lost.

### Step 4 — Compact survivors into a dense buffer

With offsets in hand, compaction is a pure scatter: each kept feature copies its payload to `outBase + offsets[i]`. Because every survivor owns a distinct offset, the scatter is race-free without any atomic. The `outBase` is the running total of survivors in preceding blocks, added from the per-block sums the scan produced.

```wgsl
@group(0) @binding(0) var<storage, read>       flags:    array<u32>;
@group(0) @binding(1) var<storage, read>       offsets:  array<u32>;
@group(0) @binding(2) var<storage, read>       blockBase: array<u32>;    // prefix over block sums
@group(0) @binding(3) var<storage, read>       src:      array<vec4<f32>>;
@group(0) @binding(4) var<storage, read_write> dst:      array<vec4<f32>>;

const BLOCK: u32 = 256u;

@compute @workgroup_size(BLOCK * 2u)
fn compact(@builtin(global_invocation_id) gid: vec3<u32>) {
    let i = gid.x;
    if (i >= arrayLength(&flags)) { return; }
    if (flags[i] == 0u) { return; }                       // culled — nothing to write
    let slot = blockBase[i / (BLOCK * 2u)] + offsets[i];  // global output index
    dst[slot] = src[i];                                   // dense, gap-free write
}
```

### Step 5 — Size the next pass from the GPU count with indirect dispatch

The survivor total is only known on the GPU, so writing it into an indirect-argument buffer lets the render pass draw exactly the survivors — no readback, no CPU stall. A tiny pass converts the count into either draw arguments (`instanceCount`) or dispatch arguments (workgroup count for a following compute pass over the compacted set).

```wgsl
@group(0) @binding(0) var<storage, read>       blockTotal: array<u32>;   // per-block survivor sums
@group(0) @binding(1) var<storage, read_write> drawArgs:   array<u32>;   // 4 x u32 indirect args

const BLOCKS: u32 = 1024u;   // number of scan blocks dispatched

@compute @workgroup_size(1)
fn write_indirect() {
    var total = 0u;
    for (var b = 0u; b < BLOCKS; b++) { total += blockTotal[b]; }
    drawArgs[0] = 6u;        // vertexCount: 6 verts per instanced quad
    drawArgs[1] = total;     // instanceCount: one instance per survivor
    drawArgs[2] = 0u;        // firstVertex
    drawArgs[3] = 0u;        // firstInstance
}
```

The TypeScript driver records build, scan, compact, and this indirect writer into one command encoder, then the render pass consumes `drawArgs` with `pass.drawIndirect(drawArgs, 0)`. The buffer dependency chain is honored by WebGPU's submission model without an explicit barrier, so the four compute passes and the draw run back to back.

## Memory and performance implications

<figure>
<svg viewBox="0 0 854 168" role="img" aria-labelledby="wa-morton-t wa-morton-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="wa-morton-t">How a Morton key interleaves two coordinates into one</title>
  <desc id="wa-morton-d">A single strip shows a 16-bit Morton key built from two 8-bit tile coordinates. Reading left to right, the bits alternate: y7, x7, y6, x6 and so on down to y0, x0. Interleaving this way means numerically adjacent keys are also spatially adjacent, so sorting an array of Morton keys puts nearby points next to each other in memory, and a quadtree node becomes a contiguous run of that sorted array.</desc>
  <defs>
    <marker id="wa-morton-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="854" height="168" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">BIT POSITION</text>
  <text x="153" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">0</text>
  <text x="237" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">2</text>
  <text x="321" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">4</text>
  <text x="405" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">6</text>
  <text x="489" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">8</text>
  <text x="573" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">10</text>
  <text x="657" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">12</text>
  <text x="741" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">14</text>
  <text x="825" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">16</text>
  <rect x="153" y="62" width="42" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="174" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">y7</text>
  <rect x="195" y="62" width="42" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="216" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">x7</text>
  <rect x="237" y="62" width="42" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="258" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">y6</text>
  <rect x="279" y="62" width="42" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="300" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">x6</text>
  <rect x="321" y="62" width="42" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="342" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">y5</text>
  <rect x="363" y="62" width="42" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="384" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">x5</text>
  <rect x="405" y="62" width="42" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="426" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">y4</text>
  <rect x="447" y="62" width="42" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="468" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">x4</text>
  <rect x="489" y="62" width="42" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="510" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">y3</text>
  <rect x="531" y="62" width="42" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="552" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">x3</text>
  <rect x="573" y="62" width="42" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="594" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">y2</text>
  <rect x="615" y="62" width="42" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="636" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">x2</text>
  <rect x="657" y="62" width="42" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="678" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">y1</text>
  <rect x="699" y="62" width="42" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="720" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">x1</text>
  <rect x="741" y="62" width="42" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="762" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">y0</text>
  <rect x="783" y="62" width="42" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="804" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">x0</text>
  <text x="24" y="80" font-size="12" font-weight="700" fill="currentColor">16-bit key</text>
  <text x="24" y="97" font-size="10.5" fill="currentColor" opacity="0.8">from x, y in 0..255</text>
  <text x="153" y="138" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">the top 2k bits of the key are exactly the quadtree path to depth k</text>
  <text x="24" y="156" font-size="10.5" fill="currentColor" opacity="0.75">Interleave with the usual shift-and-mask ladder — it is branch-free and costs a handful of ALU ops.</text>
</svg>
<figcaption>The property that makes this worth the bit twiddling: because the high bits of the key are the quadtree path, a subtree is a contiguous range of the sorted array, and finding it is a pair of binary searches rather than a pointer chase.</figcaption>
</figure>

The scan is the only pass with a sequential dependency, and it dominates the analysis. A work-efficient Blelloch scan does $O(N)$ work in $O(\log N)$ depth, so over $N$ features the span is proportional to $\log_2 N$ — roughly 20 levels for a million features — against the naive $O(N)$ sequential prefix. The build and compact passes are each one coalesced pass over the feature array with no shared-memory traffic, so their cost is bandwidth, not arithmetic: reading $N$ `vec4<f32>` bounds is $16N$ bytes, and a compacted output the same size again. Budget two feature-sized buffers (source and compacted destination) plus the small flag, offset, and per-block arrays, which are $4N$ bytes and $4 \times \text{blocks}$ bytes respectively.

The indirect hand-off is what keeps the chain off the render-blocking path. Reading the survivor count back to the CPU to size a normal `draw` would force a queue flush and a PCIe round-trip every frame; `drawIndirect` reads the count from VRAM in the same submission, so the whole build-scan-compact-draw sequence is a single `submit`. `@workgroup_size(256)` is the portable default for the build and compact passes, and the scan block size must be a power of two so the up-sweep and down-sweep index cleanly. Picking the size that actually maximizes occupancy for your feature count and device class is the subject of [workgroup occupancy optimization for spatial kernels](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/workgroup-occupancy-optimization-for-spatial-kernels/), and confirming the scan is the bottleneck rather than the scatter is what [frame profiling with timestamp queries](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/frame-profiling-with-timestamp-queries/) measures directly. When the same feature set is rebuilt every frame, the buffer-recycling discipline from [reducing GPU memory fragmentation during spatial aggregation](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/reducing-gpu-memory-fragmentation-during-spatial-aggregation/) keeps the source and destination allocations from churning.

## Failure modes and diagnostics

- **Colliding compaction offsets.** A scan with a missing `workgroupBarrier()` between up-sweep and down-sweep produces offsets that repeat, so two survivors scatter to the same slot and one is overwritten. Detection: the compacted count is correct but the output has duplicates and holes. Fix: keep both barrier phases in `scan_block` (Step 3) and verify the exclusive scan of `[1,0,1,1]` yields `[0,1,1,2]`.
- **`GPUValidationError` — indirect buffer missing `INDIRECT` usage.** A buffer written by compute but bound to `drawIndirect` without `GPUBufferUsage.INDIRECT` fails validation at draw time. Detection: synchronous error at `drawIndirect`. Fix: create the argument buffer with `STORAGE | INDIRECT | COPY_DST`.
- **Morton codes clustered at one corner.** Feeding un-normalized or mixed-unit coordinates into `build_codes` collapses the quantized grid, so most points share a code and the tree degenerates to a list. Detection: the code histogram spikes at `0` or `0xffffffff`. Fix: project to one linear space before the build pass and confirm the extent uniform matches the data, per [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/).
- **Stale survivor count in the indirect args.** Reusing the argument buffer across frames without clearing the accumulator leaves last frame's total, so the draw renders too many or too few instances. Detection: instance count lags the view by one frame. Fix: zero `drawArgs` (or recompute `total` from scratch as in Step 5) before each submission.
- **Device lost on an oversized single-block scan.** Trying to scan more than `2 × workgroup_size` elements in one workgroup silently truncates, or a giant dispatch trips the driver TDR watchdog. Detection: `device.lost` resolves, or survivors past the first block vanish. Fix: use the block-scan-then-add pattern (Steps 3–4) and cap per-dispatch work; recover through the [browser support fallback routing strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/).

A closing word on numerical care. Every algorithm on this page quantises coordinates at some point — into Morton keys, into bin indices, into tile addresses — and every quantisation is a place where `f32` precision decides whether two nearby points land in the same cell or different ones. Quantise from a coordinate that has already had a local origin subtracted, never from a raw projected metre value, and the entire class of "points on a tile boundary behave oddly" bugs disappears before it starts.

## Continue in this section

- [Generating a Quadtree on the GPU with WGSL](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/generating-a-quadtree-on-the-gpu-with-wgsl/) — build a linear Morton-code quadtree in parallel, with a radix sort and a range-finding pass instead of a recursive descent.
- [On-GPU Viewport Culling for Vector Tiles](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/on-gpu-viewport-culling-for-vector-tiles/) — test feature bounds against the view extent and compact survivors into an indirect draw with an atomic counter.
- [Point-Cloud LOD Compaction with Stream Compaction](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/point-cloud-lod-compaction-with-stream-compaction/) — thin a point cloud to a level-of-detail subset with a prefix-sum scan and a race-free scatter.

## Related

- [Geometry Filtering with WGSL Compute Shaders](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/) — the predicate-filtering companion whose compaction pattern these algorithms generalize.
- [Spatial Aggregation in GPU Memory](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/) — the reduction-oriented passes that consume the indexes and survivor lists built here.
- [Optimization Flags for Compute Dispatches](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/optimization-flags-for-compute-dispatches/) — dispatch and pipeline tuning that compounds with the workgroup sizing chosen here.
- [Workgroup Occupancy Optimization for Spatial Kernels](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/workgroup-occupancy-optimization-for-spatial-kernels/) — choosing the scan and scatter block sizes that keep the GPU saturated.
- [Memory Alignment for Spatial Data Buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) — the stride rules that keep Morton codes and compaction offsets addressing the right elements.

Up: [Spatial Compute Shaders & Geometry Pipelines](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/)
