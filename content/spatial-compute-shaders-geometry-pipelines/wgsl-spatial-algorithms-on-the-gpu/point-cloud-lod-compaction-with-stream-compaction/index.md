---
title: "Point-Cloud LOD Compaction with Stream Compaction"
description: "Thin a point cloud to a level-of-detail subset in WGSL: flag survivors per point, prefix-sum the flags into offsets, and scatter into a dense buffer."
slug: point-cloud-lod-compaction-with-stream-compaction
type: article
breadcrumb: "Point-Cloud LOD Compaction"
datePublished: 2026-07-14
dateModified: 2026-07-14
---

# Point-Cloud LOD Compaction with Stream Compaction

Rendering a hundred-million-point LiDAR cloud at every zoom level wastes bandwidth: most points project to the same pixel and cost fill rate for nothing. The fix is a level-of-detail subset — keep one point per screen-space cell, or every $k$-th point along a Morton curve — but that subset has to be *dense* in a buffer for the draw to be efficient, and it must be rebuilt whenever the view changes. Stream compaction is the primitive that turns a sparse per-point keep-flag into a gap-free survivor buffer in two GPU passes: an exclusive prefix sum assigns each survivor a unique output slot, then a scatter writes it there. Unlike an atomic-counter cull, the prefix-sum scatter is race-free and **order-preserving**, so the thinned cloud keeps its spatial ordering and stays coherent for a following pass. This page gives the complete WGSL and TypeScript, the order-preserving counterpart to the atomic compaction in [on-GPU viewport culling for vector tiles](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/on-gpu-viewport-culling-for-vector-tiles/) and a concrete case of the compaction skeleton in [WGSL spatial algorithms on the GPU](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/).

The core is the exclusive prefix sum. Given a flag array $f$ where $f_i \in \{0,1\}$ marks whether point $i$ survives, the output slot for a survivor is the count of survivors strictly before it:

$$ \text{offset}_i = \sum_{j=0}^{i-1} f_j $$

and the total survivor count is $\text{offset}_{N-1} + f_{N-1}$. Because each survivor's offset is unique, the scatter `dst[offset_i] = src[i]` never collides — no atomic is needed once the scan is correct.

## Runnable reference implementation

<figure>
<svg viewBox="0 0 896 278" role="img" aria-labelledby="lod-compact-t lod-compact-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="lod-compact-t">A sparse survivor mask collapsing into a dense prefix</title>
  <desc id="lod-compact-d">Two strips of sixteen slots each. The upper strip is the survivor mask after the level-of-detail predicate: slots 0, 2, 3, 6, 9, 12 and 13 are marked keep and the other nine are marked drop. The lower strip is the compacted output: the seven surviving indices have been written into slots 0 through 6 in their original order, and slots 7 through 15 are unused capacity that was allocated for the worst case. The draw call reads only the dense prefix, so nine ninths of the dropped work never reaches the rasterizer.</desc>
  <defs>
    <marker id="lod-compact-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="896" height="278" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">SLOT</text>
  <text x="131" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">0</text>
  <text x="223" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">2</text>
  <text x="315" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">4</text>
  <text x="407" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">6</text>
  <text x="499" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">8</text>
  <text x="591" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">10</text>
  <text x="683" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">12</text>
  <text x="775" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">14</text>
  <text x="867" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">16</text>
  <rect x="131" y="62" width="46" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="154" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">0</text>
  <rect x="177" y="62" width="46" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="200" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">·</text>
  <rect x="223" y="62" width="46" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="246" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">2</text>
  <rect x="269" y="62" width="46" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="292" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">3</text>
  <rect x="315" y="62" width="46" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="338" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">·</text>
  <rect x="361" y="62" width="46" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="384" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">·</text>
  <rect x="407" y="62" width="46" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="430" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">6</text>
  <rect x="453" y="62" width="46" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="476" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">·</text>
  <rect x="499" y="62" width="46" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="522" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">·</text>
  <rect x="545" y="62" width="46" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="568" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">9</text>
  <rect x="591" y="62" width="46" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="614" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">·</text>
  <rect x="637" y="62" width="46" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="660" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">·</text>
  <rect x="683" y="62" width="46" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="706" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">12</text>
  <rect x="729" y="62" width="46" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="752" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">13</text>
  <rect x="775" y="62" width="46" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="798" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">·</text>
  <rect x="821" y="62" width="46" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="844" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">·</text>
  <text x="24" y="80" font-size="12" font-weight="700" fill="currentColor">Survivor mask</text>
  <text x="24" y="97" font-size="10.5" fill="currentColor" opacity="0.8">7 of 16 kept</text>
  <text x="131" y="138" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">the predicate is evaluated for every point — only the write is conditional</text>
  <rect x="131" y="172" width="46" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="154" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">0</text>
  <rect x="177" y="172" width="46" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="200" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">2</text>
  <rect x="223" y="172" width="46" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="246" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">3</text>
  <rect x="269" y="172" width="46" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="292" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">6</text>
  <rect x="315" y="172" width="46" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="338" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">9</text>
  <rect x="361" y="172" width="46" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="384" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">12</text>
  <rect x="407" y="172" width="46" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="430" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">13</text>
  <rect x="453" y="172" width="414" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="660" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">unused capacity — allocated for the worst case</text>
  <text x="24" y="190" font-size="12" font-weight="700" fill="currentColor">Compacted</text>
  <text x="24" y="207" font-size="10.5" fill="currentColor" opacity="0.8">dense prefix</text>
  <text x="131" y="248" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">the draw call reads the prefix only; the tail is never touched</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.75">The atomic counter that hands out prefix slots is also the draw call’s vertex count — write it to the indirect buffer.</text>
</svg>
<figcaption>The buffer is allocated for the worst case and used for the actual case, which is what lets the whole operation run without a CPU round trip: nothing has to know the survivor count until the indirect draw reads it.</figcaption>
</figure>

Three WGSL entry points. `flag_lod` marks survivors: it keeps the first point that lands in each screen-space cell, which decimates dense regions while preserving sparse detail. `scan_block` is the work-efficient Blelloch prefix sum over a block, emitting per-point offsets and a per-block total. `scatter_lod` then adds each block's base (itself the prefix over block totals) and writes survivors densely.

```wgsl
// ---- Pass 1: flag one survivor per screen-space cell ----
@group(0) @binding(0) var<storage, read>       points:   array<vec4<f32>>;   // xyz + intensity
@group(0) @binding(1) var<storage, read_write> flags:    array<u32>;
@group(0) @binding(2) var<storage, read_write> occupied: array<atomic<u32>>; // one flag per cell
@group(0) @binding(3) var<uniform>             lod:      vec4<f32>;           // min_x,min_y,span,cells

@compute @workgroup_size(256)
fn flag_lod(@builtin(global_invocation_id) gid: vec3<u32>) {
    let i = gid.x;
    if (i >= arrayLength(&points)) { return; }            // guard the ragged tail
    let p = points[i].xy;
    let cells = u32(lod.w);
    let n = (p - lod.xy) / lod.z;                         // normalize to [0,1)
    if (n.x < 0.0 || n.x >= 1.0 || n.y < 0.0 || n.y >= 1.0) { flags[i] = 0u; return; }
    let cx = u32(n.x * f32(cells));
    let cy = u32(n.y * f32(cells));
    let cell = cy * cells + cx;
    // First writer of this cell wins; the rest are decimated. exchange returns the old value.
    let prev = atomicExchange(&occupied[cell], 1u);
    flags[i] = select(1u, 0u, prev != 0u);               // 1 only if this thread claimed the cell
}

// ---- Pass 2: exclusive Blelloch scan over a 512-element block ----
const BLOCK: u32 = 256u;                                  // 2*BLOCK = 512 elements per block
var<workgroup> temp: array<u32, BLOCK * 2u>;

@group(0) @binding(0) var<storage, read>       flags:      array<u32>;
@group(0) @binding(1) var<storage, read_write> offsets:    array<u32>;
@group(0) @binding(2) var<storage, read_write> blockTotal: array<u32>;

@compute @workgroup_size(BLOCK)
fn scan_block(@builtin(local_invocation_index) lid: u32,
              @builtin(workgroup_id) wg: vec3<u32>) {
    let base = wg.x * BLOCK * 2u;
    temp[2u * lid]      = flags[base + 2u * lid];
    temp[2u * lid + 1u] = flags[base + 2u * lid + 1u];

    var off = 1u;
    for (var d = BLOCK; d > 0u; d >>= 1u) {               // up-sweep
        workgroupBarrier();
        if (lid < d) {
            let ai = off * (2u * lid + 1u) - 1u;
            let bi = off * (2u * lid + 2u) - 1u;
            temp[bi] += temp[ai];
        }
        off <<= 1u;
    }
    if (lid == 0u) {
        blockTotal[wg.x] = temp[BLOCK * 2u - 1u];         // this block's survivor count
        temp[BLOCK * 2u - 1u] = 0u;                       // seed the down-sweep
    }
    for (var d = 1u; d < BLOCK * 2u; d <<= 1u) {          // down-sweep
        off >>= 1u;
        workgroupBarrier();
        if (lid < d) {
            let ai = off * (2u * lid + 1u) - 1u;
            let bi = off * (2u * lid + 2u) - 1u;
            let t = temp[ai];
            temp[ai] = temp[bi];
            temp[bi] += t;
        }
    }
    workgroupBarrier();
    offsets[base + 2u * lid]      = temp[2u * lid];       // exclusive per-point offset
    offsets[base + 2u * lid + 1u] = temp[2u * lid + 1u];
}

// ---- Pass 3: scatter survivors into a dense, order-preserving buffer ----
@group(0) @binding(0) var<storage, read>       flags:     array<u32>;
@group(0) @binding(1) var<storage, read>       offsets:   array<u32>;
@group(0) @binding(2) var<storage, read>       blockBase: array<u32>;        // prefix over blockTotal
@group(0) @binding(3) var<storage, read>       points:    array<vec4<f32>>;
@group(0) @binding(4) var<storage, read_write> lodPoints: array<vec4<f32>>;

const BLOCK: u32 = 256u;

@compute @workgroup_size(BLOCK * 2u)
fn scatter_lod(@builtin(global_invocation_id) gid: vec3<u32>) {
    let i = gid.x;
    if (i >= arrayLength(&flags)) { return; }
    if (flags[i] == 0u) { return; }                       // decimated point
    let slot = blockBase[i / (BLOCK * 2u)] + offsets[i];  // unique, collision-free slot
    lodPoints[slot] = points[i];                          // preserves input order
}
```

The TypeScript driver clears the per-cell occupancy grid each frame, runs flag, scan, a short prefix over the block totals, then scatter. The `blockBase` prefix is a single small scan over `blockTotal` — for up to a few thousand blocks a one-workgroup scan covers it.

```typescript
function buildLod(
  device: GPUDevice,
  pipelines: {
    flag: GPUComputePipeline; scan: GPUComputePipeline;
    blockScan: GPUComputePipeline; scatter: GPUComputePipeline;
  },
  binds: {
    flag: GPUBindGroup; scan: GPUBindGroup;
    blockScan: GPUBindGroup; scatter: GPUBindGroup;
  },
  occupied: GPUBuffer,
  lod: Float32Array,           // [min_x, min_y, span, cellsPerAxis]
  lodUbo: GPUBuffer,
  pointCount: number,
): void {
  device.queue.writeBuffer(lodUbo, 0, lod);
  const groups = Math.ceil(pointCount / 512);            // 512 elements per scan block

  const enc = device.createCommandEncoder();
  enc.clearBuffer(occupied);                             // reset cell claims; stale claims drop points

  const p1 = enc.beginComputePass();
  p1.setPipeline(pipelines.flag); p1.setBindGroup(0, binds.flag);
  p1.dispatchWorkgroups(Math.ceil(pointCount / 256)); p1.end();

  const p2 = enc.beginComputePass();
  p2.setPipeline(pipelines.scan); p2.setBindGroup(0, binds.scan);
  p2.dispatchWorkgroups(groups); p2.end();               // per-block offsets + block totals

  const p3 = enc.beginComputePass();
  p3.setPipeline(pipelines.blockScan); p3.setBindGroup(0, binds.blockScan);
  p3.dispatchWorkgroups(1); p3.end();                    // prefix over block totals → blockBase

  const p4 = enc.beginComputePass();
  p4.setPipeline(pipelines.scatter); p4.setBindGroup(0, binds.scatter);
  p4.dispatchWorkgroups(groups); p4.end();               // dense, ordered survivors

  device.queue.submit([enc.finish()]);
  // lodPoints is now bindable as vertex data — no readback of the survivor count.
}
```

## Parameter reference

<figure>
<svg viewBox="0 0 840 404" role="img" aria-labelledby="lod-ratio-t lod-ratio-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="lod-ratio-t">Points surviving each level of detail at four zoom levels</title>
  <desc id="lod-ratio-d">A bar chart in millions of points showing how many of a twelve million point cloud survive the level-of-detail predicate at four zoom levels. At zoom 8 the predicate keeps about 0.4 million points, at zoom 11 about 1.9 million, at zoom 14 about 5.6 million, and at zoom 17, where the viewport covers a small area at full density, about 11.2 million of the resident points survive but the viewport itself holds far fewer.</desc>
  <defs>
    <marker id="lod-ratio-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="840" height="404" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">SURVIVORS BY ZOOM · MILLIONS OF POINTS</text>
  <rect x="110.0" y="58" width="21.3" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="76" font-size="11.5" font-weight="700" fill="currentColor">Zoom 8</text>
  <text x="141" y="83" font-size="11" fill="currentColor" opacity="0.9">0.4 M</text>
  <rect x="110.0" y="126" width="101.3" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="144" font-size="11.5" font-weight="700" fill="currentColor">Zoom 11</text>
  <text x="221" y="151" font-size="11" fill="currentColor" opacity="0.9">1.9 M</text>
  <rect x="110.0" y="194" width="298.7" height="42" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="24" y="212" font-size="11.5" font-weight="700" fill="currentColor">Zoom 14</text>
  <text x="419" y="219" font-size="11" fill="currentColor" opacity="0.9">5.6 M</text>
  <rect x="110.0" y="262" width="597.3" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="24" y="280" font-size="11.5" font-weight="700" fill="currentColor">Zoom 17</text>
  <text x="717" y="287" font-size="11" fill="currentColor" opacity="0.9">11.2 M</text>
  <line x1="110" y1="324" x2="750" y2="324" stroke="currentColor" stroke-width="1.2" opacity="0.5"/>
  <text x="110" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">0</text>
  <text x="217" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">2</text>
  <text x="323" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">4</text>
  <text x="430" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">6</text>
  <text x="537" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">8</text>
  <text x="643" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">10</text>
  <text x="750" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">12 M</text>
  <rect x="110" y="363" width="11" height="11" rx="2" fill="var(--moss-soft)" stroke="var(--moss)"/>
  <text x="127" y="372" font-size="10" fill="currentColor" opacity="0.85">comfortable</text>
  <rect x="214" y="363" width="11" height="11" rx="2" fill="var(--teal-soft)" stroke="var(--teal)"/>
  <text x="231" y="372" font-size="10" fill="currentColor" opacity="0.85">watch the budget</text>
  <rect x="343" y="363" width="11" height="11" rx="2" fill="var(--coral-soft)" stroke="var(--coral)"/>
  <text x="360" y="372" font-size="10" fill="currentColor" opacity="0.85">needs viewport culling too</text>
  <text x="24" y="398" font-size="10.5" fill="currentColor" opacity="0.78">Chain the two passes: cull to the viewport, then compact by level of detail on the survivors.</text>
</svg>
<figcaption>Compaction alone stops helping at high zoom, because the predicate keeps nearly everything. That is the point at which the viewport cull has to run first, so the compaction is deciding detail among visible points rather than among all of them.</figcaption>
</figure>

Every tunable value in the implementation above. These tables scroll horizontally on narrow viewports.

| Parameter | Typical value | Guidance |
| --- | --- | --- |
| `cellsPerAxis` | 256–2048 | Screen-space decimation grid. More cells keep more points; match it to viewport pixels over point radius. |
| `BLOCK` | 256 (512 elements) | Scan block half-width. Must be a power of two; the shared `temp` array is `2 × BLOCK` `u32` = 2 KiB. |
| `occupied` size | `cellsPerAxis²` `u32` | One atomic flag per cell. A 1024² grid is 4 MiB and independent of point count. |
| `@workgroup_size` (scan) | 256 | Fixed by `BLOCK`; the scatter uses `2 × BLOCK` = 512 to cover a full block per workgroup. |
| `point` stride | 16 bytes | `vec4<f32>` (xyz + intensity). Keep it 16-byte aligned; a `vec3` payload still pads to 16. |
| `blockBase` scan | 1 workgroup | Valid while `blocks ≤ 2 × workgroup_size`; beyond that, recurse the block scan. |
| `lodPoints` capacity | ≈ `cellsPerAxis²` | At most one survivor per cell, so the output never exceeds the cell count. |

## Failure modes

<figure>
<svg viewBox="0 0 540 234" role="img" aria-labelledby="lod-fail-t lod-fail-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="lod-fail-t">Compaction bugs and the artefact each one produces</title>
  <desc id="lod-fail-d">A table of three compaction defects with cause and fix. Points disappearing at high density mean the atomic counter saturated past the buffer capacity and the out-of-bounds writes were silently discarded, and the fix is to allocate for the worst case or guard the write. A visibly shuffled point order means the scatter used the counter value without accounting for the fact that atomic order is not deterministic, and the fix is to accept unordered output or use a prefix sum instead. A draw call rendering stale geometry means the indirect buffer was written after the draw was recorded, and the fix is to write it in the same encoder before the render pass.</desc>
  <defs>
    <marker id="lod-fail-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="540" height="234" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">COMPACTION DEFECT · CAUSE · FIX</text>
  <text x="268" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Cause</text>
  <text x="422" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Fix</text>
  <line x1="24" y1="70" x2="500" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">points vanish at density</text>
  <rect x="196" y="81" width="143" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="268" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">counter past capacity</text>
  <rect x="351" y="81" width="143" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="422" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">allocate worst case</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">point order shuffles</text>
  <rect x="196" y="123" width="143" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="268" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">atomic order is not stable</text>
  <rect x="351" y="123" width="143" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="422" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">use a prefix sum</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">stale geometry drawn</text>
  <rect x="196" y="165" width="143" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="268" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">indirect written too late</text>
  <rect x="351" y="165" width="143" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="422" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">write before the pass</text>
  <text x="24" y="224" font-size="10.5" fill="currentColor" opacity="0.78">Read the counter back once per second in development and compare it against the buffer capacity.</text>
</svg>
<figcaption>The middle row is worth accepting rather than fixing in most cases. Point clouds rarely care about ordering, and a prefix sum costs a pass that the atomic counter did not.</figcaption>
</figure>

- **Colliding offsets, lost points.** A `scan_block` missing a `workgroupBarrier()` between up-sweep and down-sweep emits repeated offsets, so two survivors scatter to the same slot and one is overwritten. Detection: `lodPoints` has duplicates and stale entries even though the survivor count looks right. Fix: keep both barrier phases; verify the exclusive scan of `[1,0,1,1]` gives `[0,1,1,2]`.
- **Dropped survivors past the first block.** Skipping the `blockBase` prefix, or scanning more than `2 × workgroup_size` in one workgroup, leaves every block writing from offset 0, so blocks overwrite each other. Detection: only the first ~512 survivors appear. Fix: run the block-totals prefix (Pass 3) and add `blockBase[block]` in the scatter.
- **Stale decimation across frames.** Not clearing `occupied` leaves last frame's cell claims, so every cell reads as already taken and `flag_lod` keeps nothing. Detection: the thinned cloud is empty after the first frame. Fix: `clearBuffer(occupied)` before the flag pass.
- **Device lost on a huge scan.** A single dispatch over a hundred million points can exceed `maxComputeWorkgroupsPerDimension` or trip the TDR watchdog. Detection: `device.lost` resolves, or the dispatch is silently clamped. Fix: cap points per dispatch and recover via the [browser support fallback routing strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/); size dispatches against the limits negotiated during [WebGPU device initialization for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/).

Worth stating plainly before the failure modes: the output buffer here is sized for the worst case and used for the actual case, so its allocated length and its meaningful length are different numbers that live in different places. The length is in the atomic counter; the capacity is in the buffer descriptor. Nearly every bug on this page comes from code that read one and meant the other.

## Backend / Python interop note

The point payload must arrive as a contiguous `vec4<f32>` array so the scatter writes and the downstream draw read the same 16-byte stride; a packed xyz-only `vec3` layout drifts off alignment and corrupts the compacted output, the failure the [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) reference details. Pre-sort the cloud into Morton order server-side so that even before compaction, points that land in the same screen cell are contiguous in the buffer — the `flag_lod` first-writer rule then keeps a spatially representative point per cell rather than an arbitrary one, and the resulting subset is coherent for streaming. Cap each streamed batch to the reserved staging size using the ring-buffer discipline in [reducing GPU memory fragmentation during spatial aggregation](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/reducing-gpu-memory-fragmentation-during-spatial-aggregation/).

## Related

- [WGSL Spatial Algorithms on the GPU](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/) — the build-scan-compact skeleton this LOD pass specializes.
- [On-GPU Viewport Culling for Vector Tiles](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/on-gpu-viewport-culling-for-vector-tiles/) — the atomic-counter compaction alternative when order does not matter.
- [Reducing Register Pressure in WGSL Spatial Kernels](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/workgroup-occupancy-optimization-for-spatial-kernels/reducing-register-pressure-in-wgsl-spatial-kernels/) — keeping the scan's shared-memory and register budget within occupancy limits.
- [Measuring Compute Pass Duration with Timestamp Query](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/frame-profiling-with-timestamp-queries/measuring-compute-pass-duration-with-timestamp-query/) — timing the scan pass that dominates this pipeline.

Up: [WGSL Spatial Algorithms on the GPU](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/)
