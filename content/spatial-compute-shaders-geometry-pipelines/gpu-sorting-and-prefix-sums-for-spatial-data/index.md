---
title: "GPU Sorting and Prefix Sums for Spatial Data"
description: "The two primitives most spatial algorithms are built from: a prefix sum that turns a mask into offsets, and a radix sort over Morton keys that turns scattered points into locality."
slug: gpu-sorting-and-prefix-sums-for-spatial-data
type: guide
breadcrumb: "GPU Sorting & Prefix Sums"
datePublished: 2026-08-11
dateModified: 2026-08-11
---

# GPU Sorting and Prefix Sums for Spatial Data

Almost every non-trivial spatial algorithm on a GPU decomposes into two primitives that have nothing spatial about them. A **prefix sum** turns a per-element pass/fail mask into a per-element output offset, which is what makes stream compaction, bucket construction and variable-length output possible at all. A **sort** imposes an ordering, and on spatial data that ordering is a space-filling curve, which turns scattered points into contiguous runs that share cache lines and bound the same subtree. Quadtree construction, tile binning, level-of-detail compaction and nearest-neighbour search are all compositions of these two. This page covers what each primitive does, the WGSL shapes they take, how they compose, and where their cost lands. It sits under [spatial compute shaders and geometry pipelines](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/).

## Prerequisites

1. **A compute pipeline and a storage buffer.** Everything here is a compute pass writing storage buffers; the descriptor surface is covered under [compute vs render pipeline fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/).
2. **Workgroup storage.** Both primitives use `var<workgroup>` arrays and barriers, which are subject to `maxComputeWorkgroupStorageSize` — 16 KiB is the guaranteed floor.
3. **A tail guard habit.** Both primitives run over arrays whose length is rarely a multiple of the workgroup size, and both corrupt silently without one.
4. **Morton keys, for the spatial half.** Interleaving two coordinates into one integer is the encoding that makes a linear sort spatially meaningful.

<figure>
<svg viewBox="0 0 846 278" role="img" aria-labelledby="gs-scan-t gs-scan-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="gs-scan-t">A pass/fail mask, and the offsets a scan derives from it</title>
  <desc id="gs-scan-d">Two strips of twelve slots. The upper strip is a per-element predicate result: elements 0, 2, 3, 6, 8 and 11 pass and the rest fail. The lower strip is the exclusive prefix sum of that mask, giving each element the count of passing elements before it — which for a passing element is exactly the slot it should be written to. Element 0 goes to slot 0, element 2 to slot 1, element 3 to slot 2, element 6 to slot 3, element 8 to slot 4 and element 11 to slot 5, with no contention and no atomic operations anywhere.</desc>
  <defs>
    <marker id="gs-scan-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="846" height="278" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">ELEMENT</text>
  <text x="145" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">0</text>
  <text x="257" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">2</text>
  <text x="369" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">4</text>
  <text x="481" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">6</text>
  <text x="593" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">8</text>
  <text x="705" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">10</text>
  <text x="817" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">12</text>
  <rect x="145" y="62" width="56" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="173" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">1</text>
  <rect x="201" y="62" width="56" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="229" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">0</text>
  <rect x="257" y="62" width="56" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="285" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">1</text>
  <rect x="313" y="62" width="56" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="341" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">1</text>
  <rect x="369" y="62" width="56" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="397" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">0</text>
  <rect x="425" y="62" width="56" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="453" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">0</text>
  <rect x="481" y="62" width="56" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="509" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">1</text>
  <rect x="537" y="62" width="56" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="565" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">0</text>
  <rect x="593" y="62" width="56" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="621" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">1</text>
  <rect x="649" y="62" width="56" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="677" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">0</text>
  <rect x="705" y="62" width="56" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="733" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">0</text>
  <rect x="761" y="62" width="56" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="789" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">1</text>
  <text x="24" y="80" font-size="12" font-weight="700" fill="currentColor">Mask</text>
  <text x="24" y="97" font-size="10.5" fill="currentColor" opacity="0.8">6 of 12 pass</text>
  <text x="145" y="138" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">one predicate evaluation per element — no communication yet</text>
  <rect x="145" y="172" width="56" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="173" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">0</text>
  <rect x="201" y="172" width="56" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="229" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">1</text>
  <rect x="257" y="172" width="56" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="285" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">1</text>
  <rect x="313" y="172" width="56" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="341" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">2</text>
  <rect x="369" y="172" width="56" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="397" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">3</text>
  <rect x="425" y="172" width="56" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="453" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">3</text>
  <rect x="481" y="172" width="56" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="509" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">3</text>
  <rect x="537" y="172" width="56" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="565" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">4</text>
  <rect x="593" y="172" width="56" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="621" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">4</text>
  <rect x="649" y="172" width="56" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="677" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">5</text>
  <rect x="705" y="172" width="56" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="733" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">5</text>
  <rect x="761" y="172" width="56" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="789" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">5</text>
  <text x="24" y="190" font-size="12" font-weight="700" fill="currentColor">Offsets</text>
  <text x="24" y="207" font-size="10.5" fill="currentColor" opacity="0.8">where each goes</text>
  <text x="145" y="248" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">a passing element writes to its own offset — deterministic, contention-free</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.75">An atomic counter gives a unique slot; a scan gives the same slot every run.</text>
</svg>
<figcaption>The scan is what makes variable-length output possible without atomics. Every element learns where it belongs by looking at what came before it, and no two elements ever contend for the same slot.</figcaption>
</figure>

## The prefix sum, and what it is for

An exclusive prefix sum over `[1, 0, 1, 1, 0, 1]` is `[0, 1, 1, 2, 3, 3]`: each element holds the total of everything before it. Applied to a pass/fail mask, that total *is* the output index — element three passed, and two elements before it passed, so it belongs at output slot two. One pass produces every output offset at once, with no contention and no atomics.

That is the difference between a prefix sum and the atomic counter used in simpler compaction. An atomic gives each survivor *a* unique slot; a prefix sum gives each survivor *its* slot, deterministically, in input order. For point clouds the order rarely matters and the atomic is simpler. For anything where the output has to be reproducible run to run — a test fixture, a picking index, a bucket structure another pass will binary-search — the prefix sum is required.

The workgroup-level form is a Hillis–Steele scan: log₂(n) rounds of "add the value from `n` lanes back", separated by barriers.

```wgsl
const WG : u32 = 256u;
var<workgroup> scratch : array<u32, WG>;

@group(0) @binding(0) var<storage, read>       flags : array<u32>;
@group(0) @binding(1) var<storage, read_write> offsets : array<u32>;

@compute @workgroup_size(256)
fn scan(@builtin(global_invocation_id) gid : vec3<u32>,
        @builtin(local_invocation_id)  lid : vec3<u32>) {
  let i = gid.x;
  let t = lid.x;
  scratch[t] = select(0u, flags[i], i < arrayLength(&flags));
  workgroupBarrier();

  // Hillis-Steele: log2(WG) rounds, each reading a value the previous round wrote.
  for (var stride : u32 = 1u; stride < WG; stride = stride << 1u) {
    var add : u32 = 0u;
    if (t >= stride) { add = scratch[t - stride]; }
    workgroupBarrier();                 // everyone has read before anyone writes
    scratch[t] = scratch[t] + add;
    workgroupBarrier();                 // everyone has written before the next read
  }

  // Convert the inclusive result to exclusive: subtract this element's own flag.
  if (i < arrayLength(&offsets)) {
    offsets[i] = scratch[t] - select(0u, flags[i], i < arrayLength(&flags));
  }
}
```

The two barriers inside the loop are both required and are the most common thing to get wrong. Without the first, a lane may write `scratch[t]` while another is still reading it; without the second, a lane may read the next round's value before it exists. A single-barrier version passes on some hardware and produces wrong offsets on others, which is the worst possible failure profile.

## Scanning an array larger than one workgroup

A workgroup scan handles 256 elements. Scanning millions takes three passes, and the structure is worth knowing because it recurs in every GPU library that implements it.

The first pass scans each block of 256 independently and writes both the per-element offsets within the block and the block's total. The second pass scans the array of block totals — which is `n / 256` elements, small enough for a single workgroup at moderate sizes, or recursively scanned when it is not. The third pass adds each block's scanned total back into every element of that block, producing global offsets.

The cost is three passes over the data rather than one, which sounds worse than it is: passes two and three are bandwidth-bound and the middle one touches a four-hundredth of the array. In practice a full scan over four million elements costs a small multiple of a single pass.

<figure>
<svg viewBox="0 0 766 164" role="img" aria-labelledby="gs-blocks-t gs-blocks-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="gs-blocks-t">Scanning an array larger than one workgroup</title>
  <desc id="gs-blocks-d">Three passes left to right. The first pass scans each block of 256 elements independently in workgroup memory and writes both the within-block offsets and that block sum. The second pass scans the array of block sums, which is a four-hundredth the size and often fits in a single workgroup. The third pass adds each scanned block sum back into every element of its block, turning the within-block offsets into global ones.</desc>
  <defs>
    <marker id="gs-blocks-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="766" height="164" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">MULTI-BLOCK SCAN · THREE PASSES</text>
  <rect x="24" y="44" width="210" height="86" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="129" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">Scan each block</text>
  <text x="129" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">256 elements in workgroup memory</text>
  <text x="129" y="109" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">writes a block sum</text>
  <rect x="278" y="44" width="210" height="86" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="383" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">Scan the block sums</text>
  <text x="383" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">n / 256 elements</text>
  <text x="383" y="109" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">often one workgroup</text>
  <line x1="238" y1="87" x2="272" y2="87" stroke="currentColor" stroke-width="2" marker-end="url(#gs-blocks-a)"/>
  <rect x="532" y="44" width="210" height="86" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="637" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">Add the offsets back</text>
  <text x="637" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">block sum + local offset</text>
  <text x="637" y="109" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">global offsets</text>
  <line x1="492" y1="87" x2="526" y2="87" stroke="currentColor" stroke-width="2" marker-end="url(#gs-blocks-a)"/>
  <text x="24" y="156" font-size="10.5" fill="currentColor" opacity="0.8">Every GPU scan library has this shape — recognising it makes the code far easier to read.</text>
</svg>
<figcaption>The middle pass touches a four-hundredth of the data, so three passes cost far less than three times one. Recursing on the middle pass extends the same structure to any array size.</figcaption>
</figure>

## The sort, and why it is a Morton sort

Sorting on a GPU means a radix sort: several passes, each stable, each sorting on a few bits of the key using — unsurprisingly — a prefix sum to compute output positions. Four passes of eight bits sorts a 32-bit key. It is the expensive primitive on this page, and everything that uses it is designed to sort once and reuse the ordering.

What makes it spatial is the key. Interleaving the bits of a quantised x and y produces a Morton code, and Morton codes have the property that numerically adjacent values are spatially adjacent. Sorting by that key therefore produces an array where neighbouring entries are neighbouring points — which is exactly what makes a quadtree node a contiguous range, a tile's features a contiguous range, and a cache line worth fetching.

| Property | Prefix sum | Radix sort |
| --- | --- | --- |
| Passes over the data | 3 for a large array | 4 per 32-bit key, each a scan |
| Uses atomics | no | no |
| Deterministic output | yes | yes (stable) |
| Typical cost, 4 M elements | ~1.4× a single pass | ~9× a single pass |
| What it enables | compaction, offsets, buckets | locality, quadtrees, spatial joins |

The last row is the reason both belong in the same page: nearly every spatial structure is a sort followed by a scan, and knowing that is more useful than knowing either algorithm in isolation.

## Where the cost lands

Both primitives are bandwidth-bound rather than arithmetic-bound, which has three practical consequences.

The first is that key width matters more than element count. A 64-bit Morton key needs eight radix passes rather than four, so halving the key — by quantising coordinates to 16 bits per axis rather than 32 — halves the sort. For viewport-scale work, 16 bits per axis is about 0.3 metres at zoom 14, which is finer than most vector tile sources carry anyway.

The second is that the scan's workgroup size should sit in the middle of the [occupancy band](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/workgroup-occupancy-optimization-for-spatial-kernels/), because it is memory-bound and its `var<workgroup>` array grows with the size. 256 is the usual answer and 512 is worth measuring.

The third is that sorting once and reusing beats re-sorting. A point cloud whose ordering is a property of the data, not of the camera, is sorted at load and never again; a per-frame sort by depth for transparency is a different and much more expensive proposition, and is usually better replaced by an order-independent technique.

<figure>
<svg viewBox="0 0 888 404" role="img" aria-labelledby="gs-cost-t gs-cost-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="gs-cost-t">What each primitive costs, relative to one pass over the data</title>
  <desc id="gs-cost-d">A bar chart of relative cost for four operations over four million elements, expressed as multiples of a single streaming pass. A simple map over the data is the baseline at 1.0. A full multi-block prefix sum is about 1.4. A stream compaction, which is a scan followed by a scatter, is about 2.1. A four-pass radix sort over a 32-bit key is about 9.2, because each of its passes is itself a scan plus a scatter.</desc>
  <defs>
    <marker id="gs-cost-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="888" height="404" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">RELATIVE COST · 4 M ELEMENTS</text>
  <rect x="158.0" y="58" width="64.0" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="76" font-size="11.5" font-weight="700" fill="currentColor">Map</text>
  <text x="232" y="83" font-size="11" fill="currentColor" opacity="0.9">1.0× — baseline</text>
  <rect x="158.0" y="126" width="89.6" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="144" font-size="11.5" font-weight="700" fill="currentColor">Prefix sum</text>
  <text x="258" y="151" font-size="11" fill="currentColor" opacity="0.9">1.4×</text>
  <rect x="158.0" y="194" width="134.4" height="42" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="24" y="212" font-size="11.5" font-weight="700" fill="currentColor">Compaction</text>
  <text x="302" y="219" font-size="11" fill="currentColor" opacity="0.9">2.1×</text>
  <rect x="158.0" y="262" width="588.8" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="24" y="280" font-size="11.5" font-weight="700" fill="currentColor">Radix sort, 32-bit</text>
  <text x="757" y="287" font-size="11" fill="currentColor" opacity="0.9">9.2×</text>
  <line x1="158" y1="324" x2="798" y2="324" stroke="currentColor" stroke-width="1.2" opacity="0.5"/>
  <text x="158" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">0</text>
  <text x="286" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">2</text>
  <text x="414" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">4</text>
  <text x="542" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">6</text>
  <text x="670" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">8</text>
  <text x="798" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">10 ×</text>
  <rect x="158" y="363" width="11" height="11" rx="2" fill="var(--moss-soft)" stroke="var(--moss)"/>
  <text x="175" y="372" font-size="10" fill="currentColor" opacity="0.85">cheap</text>
  <rect x="234" y="363" width="11" height="11" rx="2" fill="var(--teal-soft)" stroke="var(--teal)"/>
  <text x="251" y="372" font-size="10" fill="currentColor" opacity="0.85">moderate</text>
  <rect x="326" y="363" width="11" height="11" rx="2" fill="var(--coral-soft)" stroke="var(--coral)"/>
  <text x="343" y="372" font-size="10" fill="currentColor" opacity="0.85">sort once, reuse</text>
  <text x="24" y="398" font-size="10.5" fill="currentColor" opacity="0.78">Halving the key width to 16 bits halves the sort — often enough precision for viewport work.</text>
</svg>
<figcaption>The sort is the only expensive primitive here, and it is expensive enough to be worth designing around: sort at load, keep the ordering, and let every later frame read it.</figcaption>
</figure>

## Composing the two into a spatial structure

The reason both primitives live on one page is that they are almost always used together, and the composition follows the same shape in every algorithm built on them.

**Quadtree construction** is the canonical case. Quantise each point's coordinates and interleave the bits into a Morton key; radix sort by that key; scan a flag array marking every position where the top `2k` bits change, which is where one node at depth `k` ends and the next begins; the scan's output is the node table. Three primitives, no tree, no pointer, no allocation — and the resulting structure is a sorted array plus an index, which is far friendlier to a GPU than a pointer graph would be.

**Tile binning** is the same shape with a different key. Replace the Morton code with a tile index, sort, and scan for boundaries; the result is, for each tile, a contiguous range of the sorted array. A pass that then processes tiles in parallel reads a range per workgroup with perfect coalescing.

**Deterministic compaction** is the scan alone. A predicate produces a mask, the scan turns the mask into offsets, and a scatter writes survivors to their offsets. This is where the scan earns its cost over an atomic counter: the output order matches the input order exactly, every run.

**Nearest-neighbour search** uses both indirectly — it wants the sorted order for locality and the node table from the boundary scan to bound its search — which is why it is usually built on top of the quadtree rather than from the primitives directly.

The pattern worth extracting is that neither primitive is spatial. The spatial content is entirely in the *key*, and choosing the key is where the design work is. Everything after it is the same two passes regardless of whether the data is points, polygon centroids, or tile addresses.

## Buffer budgeting for the two primitives

Both primitives need scratch space, and sizing it is a decision that has to be made at allocation time rather than discovered at dispatch time.

A multi-block scan needs one buffer of block sums — the element count divided by the workgroup size, so four million elements at 256 per block is 15 625 `u32` values, about 62 kilobytes. That is small enough to allocate once at start-up for the largest array the pipeline will ever scan and forget about. If the scan recurses, each level needs its own, but the sizes fall by a factor of the workgroup size each time, so the whole chain is a rounding error on the first level.

A radix sort needs considerably more: a second key buffer and a second payload buffer of the same size as the originals, because each pass reads from one and writes to the other. Sorting four million points with a 32-bit key and a 32-bit payload therefore needs 32 megabytes of working space on top of the 32 megabytes the data occupies. Budgeting for one buffer and discovering the need for two mid-implementation is a common and avoidable surprise.

Both scratch allocations should live in the same pool as everything else and be counted in the same byte budget. The temptation is to treat them as transient — allocated per sort, freed after — and that is exactly the churn that fragments an allocator over a long session. Allocate once for the worst case, reuse, and never free until the pipeline is torn down.

## Failure modes and diagnostics

- **Offsets are wrong on one machine and right on another.** A missing barrier in the scan loop. Both barriers are required; hardware that happens to execute a workgroup in lockstep hides the bug.
- **The last partial workgroup corrupts the output.** No tail guard. Out-of-bounds reads return zero, which silently contributes a zero to the scan and shifts every later offset.
- **The sort is correct but the locality is not.** The key interleaved the bits in the wrong order, or quantised x and y over different extents. Detection: sorted neighbours are spatially far apart.
- **A sort over floats produces nonsense.** Radix sort operates on unsigned integers; negative floats compare backwards under a bit-pattern sort. Fix: flip the sign bit for positives and invert entirely for negatives before sorting.
- **Memory use spikes during the sort.** A radix sort needs a second buffer of the same size to ping-pong between. Budget for two, not one.

## When not to reach for either

Both primitives are general enough to be over-applied, and two cases are worth naming.

The first is a small array. A scan over four hundred elements is one workgroup and a handful of microseconds, but so is the dispatch overhead around it, and a CPU loop over four hundred elements finishes before the command buffer is submitted. The threshold moves with hardware; below a few thousand elements it is worth measuring rather than assuming.

The second is a case where an atomic counter is genuinely sufficient. Compaction whose output order does not matter — point clouds, particle survivors, anything the renderer draws as an unordered set — is exactly what an atomic is for, and it is one pass rather than three. The scan earns its extra cost only when the output has to be reproducible or when the offsets are needed as data by a later pass, and paying it by reflex is a real waste on a hot path.

There is also a third case that looks like a job for these primitives and is not: sorting for transparency. Depth-sorting translucent geometry per frame is a full radix sort every frame, which is the most expensive thing on this page applied at the highest possible frequency. Order-independent transparency techniques exist precisely to avoid it, and on a map with translucent overlays they are almost always the better answer.

## Verifying a scan or a sort

Both primitives are easy to get subtly wrong and easy to verify exactly, which is an unusually good combination and worth exploiting.

A scan has a single global invariant: the last output plus the last input equals the sum of all inputs. Reading back three numbers — the final offset, the final flag and a separately computed total — is enough to catch every off-by-one and every missing barrier that affects the result. It costs one small readback in a development build and can run every frame without being noticed.

A sort has an equally simple one: the output is a permutation of the input, and it is non-decreasing. Checking non-decreasing is a single pass with a comparison per element; checking permutation is a checksum — sum the keys before and after, and compare. Together they catch the two failure modes that matter, a comparison that sorts backwards and a scatter that drops or duplicates elements.

Both checks belong behind a flag rather than in production, and both are worth running against a fixture in continuous integration with a CPU reference implementation for comparison. A few thousand elements is enough; the bugs in these primitives are structural rather than scale-dependent, and a small fixture finds them just as reliably as a large one while running in milliseconds.

## Continue in this section

- **[Morton code generation for spatial sorting in WGSL](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/gpu-sorting-and-prefix-sums-for-spatial-data/morton-code-generation-for-spatial-sorting-in-wgsl/)** — the bit interleave, its quantisation, and the extent it depends on.
- **[Implementing a workgroup prefix sum for stream compaction](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/gpu-sorting-and-prefix-sums-for-spatial-data/implementing-a-workgroup-prefix-sum-for-stream-compaction/)** — the scan in full, including the multi-block form.
- **[Radix sorting point clouds on the GPU](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/gpu-sorting-and-prefix-sums-for-spatial-data/radix-sorting-point-clouds-on-the-gpu/)** — the four-pass sort, the ping-pong buffers, and float key handling.
- **[Binning features into tiles with atomic counters](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/gpu-sorting-and-prefix-sums-for-spatial-data/binning-features-into-tiles-with-atomic-counters/)** — the cheaper alternative when order does not matter.

## Related

- [Spatial compute shaders and geometry pipelines](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/) — the section this topic belongs to.
- [WGSL spatial algorithms on the GPU](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/) — the algorithms these primitives compose into.
- [Generating a quadtree on the GPU with WGSL](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/generating-a-quadtree-on-the-gpu-with-wgsl/) — a sort followed by a scan, in one page.
- [Point cloud LOD compaction with stream compaction](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/point-cloud-lod-compaction-with-stream-compaction/) — the compaction the scan makes deterministic.
- [Workgroup occupancy optimization for spatial kernels](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/workgroup-occupancy-optimization-for-spatial-kernels/) — how to size the scan's workgroup.
