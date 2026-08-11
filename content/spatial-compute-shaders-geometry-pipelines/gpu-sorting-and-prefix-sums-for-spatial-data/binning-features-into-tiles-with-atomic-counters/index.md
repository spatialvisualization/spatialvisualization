---
title: "Binning Features into Tiles with Atomic Counters"
description: "The cheap alternative to a sort: a two-pass count-then-scatter that groups features by tile in one third the time, and the cases where its arbitrary order is fine."
slug: binning-features-into-tiles-with-atomic-counters
type: article
breadcrumb: "Binning with Atomic Counters"
datePublished: 2026-08-11
dateModified: 2026-08-11
---

# Binning Features into Tiles with Atomic Counters

Grouping features by the tile they fall in does not always need a sort. When the number of tiles is small and known — a viewport is rarely more than a few hundred — a two-pass count-then-scatter with atomic counters produces exactly the same grouping in roughly a third of the time, at the cost of an arbitrary order within each tile. For rendering, aggregation and culling that order never matters, which makes this the right default and the sort the exception. This page is the two passes, the buffer layout they produce, and the honest account of what the arbitrary order costs. It is one stage of [GPU sorting and prefix sums for spatial data](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/gpu-sorting-and-prefix-sums-for-spatial-data/).

<figure>
<svg viewBox="0 0 831 278" role="img" aria-labelledby="bn-layout-t bn-layout-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="bn-layout-t">What the two passes produce</title>
  <desc id="bn-layout-d">Two strips. The upper strip is the start-and-count table, one entry per tile: tile zero starts at slot zero with three features, tile one at slot three with two, tile two at slot five with four, and tile three at slot nine with two. The lower strip is the dense output array of eleven feature indices, divided into the four contiguous ranges those entries describe. Within each range the indices appear in whatever order the atomic handed out.</desc>
  <defs>
    <marker id="bn-layout-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="831" height="278" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">SLOT</text>
  <text x="120" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">0</text>
  <text x="182" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">1</text>
  <text x="244" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">2</text>
  <text x="306" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">3</text>
  <text x="368" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">4</text>
  <text x="430" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">5</text>
  <text x="492" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">6</text>
  <text x="554" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">7</text>
  <text x="616" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">8</text>
  <text x="678" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">9</text>
  <text x="740" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">10</text>
  <text x="802" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">11</text>
  <rect x="120" y="62" width="186" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="213" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">tile 0 · 0,3</text>
  <rect x="306" y="62" width="124" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="368" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">tile 1 · 3,2</text>
  <rect x="430" y="62" width="248" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="554" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">tile 2 · 5,4</text>
  <rect x="678" y="62" width="124" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="740" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">tile 3 · 9,2</text>
  <text x="24" y="80" font-size="12" font-weight="700" fill="currentColor">Table</text>
  <text x="24" y="97" font-size="10.5" fill="currentColor" opacity="0.8">start + count</text>
  <text x="120" y="138" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">one entry per tile — this is what a later pass indexes with</text>
  <rect x="120" y="172" width="186" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="213" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">tile 0 range</text>
  <rect x="306" y="172" width="124" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="368" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">tile 1</text>
  <rect x="430" y="172" width="248" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="554" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">tile 2 range</text>
  <rect x="678" y="172" width="124" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="740" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">tile 3</text>
  <text x="24" y="190" font-size="12" font-weight="700" fill="currentColor">Array</text>
  <text x="24" y="207" font-size="10.5" fill="currentColor" opacity="0.8">11 features</text>
  <text x="120" y="248" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">contiguous per tile; the order inside each range is arbitrary</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.75">A later pass reads exactly `count` entries from `start` — never to the end of the array.</text>
</svg>
<figcaption>The shape is identical to what a sort produces. The only difference is the order inside each range, which is why this is the right default for anything that treats a tile as a set.</figcaption>
</figure>

## Runnable reference implementation

Pass one counts how many features fall in each tile. Pass two scans those counts into starting offsets on the host or in a third small pass, then scatters each feature into its tile's range.

```wgsl
struct Grid {
  origin   : vec2<f32>,
  inv_size : vec2<f32>,      // 1 / tile size, in the same units as the features
  dims     : vec2<u32>,      // tiles across, tiles down
};
@group(0) @binding(0) var<uniform> grid : Grid;
@group(0) @binding(1) var<storage, read>       centroids : array<vec2<f32>>;
@group(0) @binding(2) var<storage, read_write> counts    : array<atomic<u32>>;

fn tile_of(p : vec2<f32>) -> u32 {
  let c = clamp(vec2<u32>((p - grid.origin) * grid.inv_size),
                vec2<u32>(0u), grid.dims - vec2<u32>(1u));
  return c.y * grid.dims.x + c.x;
}

@compute @workgroup_size(256)
fn count(@builtin(global_invocation_id) gid : vec3<u32>) {
  let i = gid.x;
  if (i >= arrayLength(&centroids)) { return; }
  atomicAdd(&counts[tile_of(centroids[i])], 1u);
}
```

```wgsl
@group(0) @binding(0) var<uniform> grid : Grid;
@group(0) @binding(1) var<storage, read>       centroids : array<vec2<f32>>;
@group(0) @binding(2) var<storage, read>       starts    : array<u32>;   // scanned counts
@group(0) @binding(3) var<storage, read_write> cursor    : array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> binned    : array<u32>;

@compute @workgroup_size(256)
fn scatter(@builtin(global_invocation_id) gid : vec3<u32>) {
  let i = gid.x;
  if (i >= arrayLength(&centroids)) { return; }
  let tile = tile_of(centroids[i]);
  // The atomic hands out a slot within this tile's range. Which slot is
  // arbitrary; that it is inside the right range is guaranteed.
  let slot = atomicAdd(&cursor[tile], 1u);
  binned[starts[tile] + slot] = i;
}
```

The output is one dense array plus a start-and-count table — the same shape a sort would produce, arrived at in two passes rather than four, with the elements within each tile in whatever order the hardware happened to schedule them.

## Parameter reference

| Value | Setting here | Guidance |
| --- | --- | --- |
| Tile count | ≤ ~4096 | Counts and cursors are one `u32` each; the arrays stay small. Past a few thousand tiles, contention falls and a sort's fixed cost starts to look reasonable. |
| Passes | 2 (+1 small scan) | Against four for a 32-bit radix sort. |
| Scratch | counts + cursor + output | `2 × tiles` words plus one word per feature. No ping-pong pair — the scatter reads and writes different buffers. |
| Cursor reset | every frame | A stale cursor writes past a tile's range and corrupts its neighbour. |
| Clamp in `tile_of` | required | A centroid outside the grid otherwise indexes past the counts array. |

<figure>
<svg viewBox="0 0 887 336" role="img" aria-labelledby="bn-cost-t bn-cost-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="bn-cost-t">Binning against sorting, over four million features</title>
  <desc id="bn-cost-d">A bar chart of relative cost, expressed as multiples of a single streaming pass over the data. A count-then-scatter binning pass costs about 2.4, made up of a count pass, a small scan and a scatter. A deterministic scan-based compaction costs about 2.1 but produces a single group rather than many. A four-pass radix sort costs about 9.2. Binning therefore does the same grouping as a sort at roughly a quarter of the cost, giving up only the order within each group.</desc>
  <defs>
    <marker id="bn-cost-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="887" height="336" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">RELATIVE COST · 4 M FEATURES</text>
  <rect x="157.0" y="58" width="153.6" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="76" font-size="11.5" font-weight="700" fill="currentColor">Count + scatter</text>
  <text x="321" y="83" font-size="11" fill="currentColor" opacity="0.9">2.4×</text>
  <rect x="157.0" y="126" width="134.4" height="42" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="24" y="144" font-size="11.5" font-weight="700" fill="currentColor">Scan compaction</text>
  <text x="301" y="151" font-size="11" fill="currentColor" opacity="0.9">2.1× — one group</text>
  <rect x="157.0" y="194" width="588.8" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="24" y="212" font-size="11.5" font-weight="700" fill="currentColor">Radix sort</text>
  <text x="756" y="219" font-size="11" fill="currentColor" opacity="0.9">9.2×</text>
  <line x1="157" y1="256" x2="797" y2="256" stroke="currentColor" stroke-width="1.2" opacity="0.5"/>
  <text x="157" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">0</text>
  <text x="285" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">2</text>
  <text x="413" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">4</text>
  <text x="541" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">6</text>
  <text x="669" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">8</text>
  <text x="797" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">10 ×</text>
  <rect x="157" y="295" width="11" height="11" rx="2" fill="var(--moss-soft)" stroke="var(--moss)"/>
  <text x="174" y="304" font-size="10" fill="currentColor" opacity="0.85">binning</text>
  <rect x="238" y="295" width="11" height="11" rx="2" fill="var(--teal-soft)" stroke="var(--teal)"/>
  <text x="255" y="304" font-size="10" fill="currentColor" opacity="0.85">deterministic, single group</text>
  <rect x="411" y="295" width="11" height="11" rx="2" fill="var(--coral-soft)" stroke="var(--coral)"/>
  <text x="428" y="304" font-size="10" fill="currentColor" opacity="0.85">full spatial order</text>
  <text x="24" y="330" font-size="10.5" fill="currentColor" opacity="0.78">Add the histogram privatisation from the aggregation pages when the tile count is small.</text>
</svg>
<figcaption>Four times cheaper for the same grouping is a large enough margin that a sort should have to justify itself. The justification is spatial order across tiles, which binning does not provide and most passes do not need.</figcaption>
</figure>

## What the arbitrary order actually costs

Within a tile, the order is whatever the atomic happened to hand out, and it differs run to run. Three consequences follow, and only one of them is usually a problem.

Rendering is unaffected. A tile's features are drawn as a set, and the rasterizer does not care in which order opaque geometry arrives; where blending makes order matter, it matters globally rather than within a tile, and a per-tile sort would not have helped anyway.

Aggregation is unaffected. Sums, counts, centroids and density grids are all commutative, so the order in which contributions arrive changes nothing but the floating-point rounding — and even that is only visible at the last bit or two.

Reproducibility is affected, and this is the real cost. A binned array cannot be compared against a stored fixture, because the order will differ. Debugging becomes harder for the same reason: two runs of the same input produce two different arrays, so a diff is uninformative. Where those properties are needed, the answer is the deterministic scan rather than a sort — the scan is two passes as well, and it is the middle option between this page and a full radix sort.

## Sizing the grid

The tile grid is a parameter rather than a given, and the two failure modes sit at opposite ends of it.

Too few tiles and the atomics contend. Every feature in a tile increments the same address, so a viewport divided into sixteen cells with two hundred thousand features per cell serialises heavily — the hardware handles the contention correctly and slowly. The symptom is a binning pass whose cost is wildly out of proportion to the number of features, and it gets worse as the data gets denser, which is exactly the wrong direction.

Too many tiles and the tables grow while the benefit disappears. Ten thousand tiles is ten thousand counts and ten thousand cursors, a scan over ten thousand entries, and — more importantly — an average of a few features per tile, at which point the grouping has stopped being useful for anything that wanted a tile's worth of work.

The band that works is roughly one to four thousand tiles for a viewport, which for a typical window is a grid somewhere between 32 by 32 and 64 by 64. Within that band the contention is spread thinly enough not to matter and each tile still holds enough features to be a useful unit of work.

Two refinements are worth knowing. Privatising the counts per workgroup, exactly as a histogram does, removes contention almost entirely and makes the low end of the range viable again. And matching the binning grid to the *rendering* tile grid, where one exists, means the binned ranges can be consumed directly by a tile-parallel pass with no remapping.

## Failure modes

- **A tile's features leak into its neighbour.** The cursor was not reset between frames, so the scatter wrote past the tile's range. This is the single most common bug here and it produces plausible-looking geometry in the wrong tile.
- **Some features are missing.** The count pass and the scatter pass used different `tile_of` implementations — usually because one clamped and the other did not, so a boundary feature was counted in one tile and scattered into another.
- **Throughput collapses at low zoom.** A viewport with few tiles means few atomic addresses and heavy contention. Fix: raise the tile count, or privatise the counts per workgroup exactly as a histogram does.
- **`binned` has stale entries from the previous frame.** The array is written per frame but never cleared, and a tile whose count shrank leaves old indices past its new end. Fix: always read exactly `count` entries, never scan to the end of the array.
- **Counts disagree with the total feature count.** Something is being dropped — usually a missing tail guard, or a centroid that is NaN and therefore fails every comparison in the clamp.

<figure>
<svg viewBox="0 0 383 276" role="img" aria-labelledby="bn-when-t bn-when-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="bn-when-t">Does the order inside a tile matter?</title>
  <desc id="bn-when-d">A table of four consumers of a binned array and whether the arbitrary within-tile order affects them. Rendering opaque geometry is unaffected because the rasterizer treats a tile as a set. Aggregation is unaffected because sums and counts are commutative. A picking index is affected, because a hit test must return the same feature every run. A regression test is affected, because a stored fixture cannot match an array whose order changes.</desc>
  <defs>
    <marker id="bn-when-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="383" height="276" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">ARBITRARY ORDER · WHO CARES?</text>
  <text x="254" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Affected?</text>
  <line x1="24" y1="70" x2="295" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">Rendering opaque geometry</text>
  <rect x="220" y="81" width="69" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="254" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">no</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">Aggregation and density</text>
  <rect x="220" y="123" width="69" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="254" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">no</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">Picking index</text>
  <rect x="220" y="165" width="69" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="254" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">yes</text>
  <text x="24" y="227" font-size="11.5" font-weight="700" fill="currentColor">Regression fixture</text>
  <rect x="220" y="207" width="69" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="254" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">yes</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.78">If the answer to all four is "no", binning is simply the correct choice.</text>
</svg>
<figcaption>Two of four, and both are cases where a deterministic scan — not a sort — is the right upgrade. Reaching for a full radix sort to fix a reproducibility problem is paying four times over for a property a scan provides.</figcaption>
</figure>

## Backend / Python interop note

The grid definition is the one thing that has to agree between client and server, and it is worth transmitting rather than deriving.

A tile grid is an origin, a cell size and a pair of dimensions. If the server computes an aggregate per tile — a count for a legend, a density for a choropleth — and the client bins the same features against a grid it derived independently, the two will disagree at boundaries whenever a floating-point comparison lands differently. Sending the grid as four numbers in the response metadata, and having the client use exactly those, removes the disagreement.

There is a related consistency point about the tile assignment itself. A feature is binned by its centroid here, which is cheap and unambiguous, but a polygon whose centroid falls in one tile can extend well into three others. Whether that matters depends entirely on what consumes the bins: a density aggregate is happy with centroids, while a per-tile draw that clips to the tile boundary will drop geometry that should have been visible. Where the extent matters, the fix is to bin by bounding box and accept that a feature appears in several tiles — which changes the counting pass from one increment per feature to one per overlapped tile, and makes the output array longer than the input.

The other server-side note is about what to send when the grid is coarse. A binning pass over four million features to produce a 32-by-32 density grid is a large amount of GPU work for 1024 numbers, and if the same aggregate is needed every frame regardless of the camera, computing it once in `pandas` or `duckdb` and shipping the grid directly is both cheaper and simpler. The GPU pass earns its place when the binning depends on the current view — which, for anything interactive, it usually does.

## Related

- [GPU sorting and prefix sums for spatial data](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/gpu-sorting-and-prefix-sums-for-spatial-data/) — the topic this page belongs to.
- [Implementing a workgroup prefix sum for stream compaction](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/gpu-sorting-and-prefix-sums-for-spatial-data/implementing-a-workgroup-prefix-sum-for-stream-compaction/) — the deterministic middle option.
- [Radix sorting point clouds on the GPU](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/gpu-sorting-and-prefix-sums-for-spatial-data/radix-sorting-point-clouds-on-the-gpu/) — when the ordering genuinely has to be spatial.
- [Parallel histogram binning for GPU heatmaps](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/parallel-histogram-binning-for-gpu-heatmaps/) — the privatisation trick that fixes contention here too.
- [Using workgroup_id for parallel tile processing](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/optimization-flags-for-compute-dispatches/using-workgroup_id-for-parallel-tile-processing/) — how the binned ranges are consumed.
