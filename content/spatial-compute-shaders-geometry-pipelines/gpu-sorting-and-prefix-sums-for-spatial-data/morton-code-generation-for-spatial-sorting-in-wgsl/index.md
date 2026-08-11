---
title: "Morton Code Generation for Spatial Sorting in WGSL"
description: "The bit-interleave that turns two coordinates into one sortable integer, the quantisation extent it depends on, and why the top bits of the key are a quadtree path."
slug: morton-code-generation-for-spatial-sorting-in-wgsl
type: article
breadcrumb: "Morton Code Generation"
datePublished: 2026-08-11
dateModified: 2026-08-11
---

# Morton Code Generation for Spatial Sorting in WGSL

A Morton code — a Z-order curve index — interleaves the bits of two quantised coordinates into a single integer with one useful property: numerically close keys are spatially close. That single property is what lets a plain linear radix sort produce spatial locality, what makes a quadtree node a contiguous range of a sorted array, and what turns a range query into a pair of binary searches. Generating one is a branch-free ladder of shifts and masks costing a handful of ALU operations. This page is that ladder, the quantisation it depends on, the 64-bit variant, and the two mistakes that silently destroy the locality it exists to create. It is one stage of [GPU sorting and prefix sums for spatial data](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/gpu-sorting-and-prefix-sums-for-spatial-data/).

<figure>
<svg viewBox="0 0 829 168" role="img" aria-labelledby="mc-interleave-t mc-interleave-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="mc-interleave-t">Two 8-bit coordinates becoming one 16-bit key</title>
  <desc id="mc-interleave-d">A single strip of sixteen bit positions showing the interleave. Reading from the most significant bit down, the positions alternate between the y coordinate and the x coordinate: y7, x7, y6, x6, y5, x5 and so on to y0, x0. Because the bits alternate, the top two bits of the key identify a quadrant of the extent, the top four identify a quadrant of that quadrant, and in general the top two times k bits are the quadtree path to depth k.</desc>
  <defs>
    <marker id="mc-interleave-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="829" height="168" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">BIT POSITION</text>
  <text x="128" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">0</text>
  <text x="212" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">2</text>
  <text x="296" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">4</text>
  <text x="380" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">6</text>
  <text x="464" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">8</text>
  <text x="548" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">10</text>
  <text x="632" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">12</text>
  <text x="716" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">14</text>
  <text x="800" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">16</text>
  <rect x="128" y="62" width="42" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="149" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">y7</text>
  <rect x="170" y="62" width="42" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="191" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">x7</text>
  <rect x="212" y="62" width="42" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="233" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">y6</text>
  <rect x="254" y="62" width="42" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="275" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">x6</text>
  <rect x="296" y="62" width="42" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="317" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">y5</text>
  <rect x="338" y="62" width="42" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="359" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">x5</text>
  <rect x="380" y="62" width="42" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="401" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">y4</text>
  <rect x="422" y="62" width="42" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="443" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">x4</text>
  <rect x="464" y="62" width="42" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="485" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">y3</text>
  <rect x="506" y="62" width="42" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="527" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">x3</text>
  <rect x="548" y="62" width="42" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="569" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">y2</text>
  <rect x="590" y="62" width="42" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="611" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">x2</text>
  <rect x="632" y="62" width="42" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="653" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">y1</text>
  <rect x="674" y="62" width="42" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="695" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">x1</text>
  <rect x="716" y="62" width="42" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="737" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">y0</text>
  <rect x="758" y="62" width="42" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="779" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">x0</text>
  <text x="24" y="80" font-size="12" font-weight="700" fill="currentColor">16-bit key</text>
  <text x="24" y="97" font-size="10.5" fill="currentColor" opacity="0.8">from 8-bit x, y</text>
  <text x="128" y="138" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">the top 2k bits are exactly the quadtree path to depth k</text>
  <text x="24" y="156" font-size="10.5" fill="currentColor" opacity="0.75">A 32-bit key takes 16 bits per axis; a 64-bit key takes 32 and doubles the sort passes.</text>
</svg>
<figcaption>The alternation is the whole design. It is what makes a numeric comparison between two keys equivalent to a comparison of their positions on a Z-order curve, and what makes a subtree a contiguous range.</figcaption>
</figure>

## Runnable reference implementation

The interleave works by spreading each coordinate's bits apart — inserting a zero between every pair — and then shifting one of them left by one and combining. The spreading is the classic magic-number ladder, which is branch-free and constant-time.

```wgsl
/// Spread the low 16 bits of v so each occupies an even position:
/// abcd efgh ijkl mnop -> 0a0b 0c0d 0e0f 0g0h 0i0j 0k0l 0m0n 0o0p
fn spread_bits_16(value : u32) -> u32 {
  var v = value & 0x0000FFFFu;
  v = (v | (v << 8u))  & 0x00FF00FFu;
  v = (v | (v << 4u))  & 0x0F0F0F0Fu;
  v = (v | (v << 2u))  & 0x33333333u;
  v = (v | (v << 1u))  & 0x55555555u;
  return v;
}

/// 32-bit Morton code from two 16-bit quantised coordinates.
/// y occupies the odd bit positions, x the even ones.
fn morton_2d(qx : u32, qy : u32) -> u32 {
  return (spread_bits_16(qy) << 1u) | spread_bits_16(qx);
}
```

The quantisation is the part that carries the spatial meaning, and it has to use the same extent for every point in the sort or the ordering is meaningless.

```wgsl
struct Extent {
  min_xy : vec2<f32>,
  inv_span : vec2<f32>,     // 1 / (max - min), precomputed on the host
};
@group(0) @binding(0) var<uniform> extent : Extent;
@group(0) @binding(1) var<storage, read>       points : array<vec2<f32>>;
@group(0) @binding(2) var<storage, read_write> keys   : array<u32>;

@compute @workgroup_size(256)
fn build_keys(@builtin(global_invocation_id) gid : vec3<u32>) {
  let i = gid.x;
  if (i >= arrayLength(&points)) { return; }          // tail guard

  // Normalise into [0, 1] against the SHARED extent, then quantise to 16 bits.
  let n = clamp((points[i] - extent.min_xy) * extent.inv_span,
                vec2<f32>(0.0), vec2<f32>(1.0));
  let q = vec2<u32>(n * 65535.0);
  keys[i] = morton_2d(q.x, q.y);
}
```

The `clamp` matters. A point marginally outside the extent — a coordinate that arrived from a neighbouring tile, or a rounding artefact at a boundary — produces a quantised value above 65535, whose high bits corrupt the interleave and land the point somewhere arbitrary in the ordering. Clamping puts it on the edge of the grid, which is both correct and boring.

## Parameter reference

| Value | Setting here | Guidance |
| --- | --- | --- |
| Bits per axis | 16 | Gives a 32-bit key and a four-pass radix sort. At a 40 km extent that is 0.6 m of resolution. |
| Key width | `u32` | 64-bit keys need eight sort passes; use them only when 16 bits per axis is genuinely too coarse. |
| Extent | shared, per sort | Every point in one sort must be quantised against the same extent, or the ordering means nothing. |
| Extent source | the tile key | Derive it from the tile, never from the data bounds — data-derived extents change when the data does. |
| Clamp | required | An out-of-extent point otherwise corrupts the interleave rather than landing at an edge. |

<figure>
<svg viewBox="0 0 591 458" role="img" aria-labelledby="mc-zorder-t mc-zorder-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="mc-zorder-t">The order a Z curve visits an 8×8 grid</title>
  <desc id="mc-zorder-d">An eight by eight grid of cells with sixteen cells shaded to show the first quarter of the Z-order traversal. The curve fills the bottom-left four by four block completely before moving to the bottom-right block, then the top-left, then the top-right, and within each block it recurses in the same order. The shaded region is therefore one contiguous run of keys and one quadtree node, which is the property the sort exploits.</desc>
  <defs>
    <marker id="mc-zorder-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="591" height="458" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">Z-ORDER · FIRST QUADRANT SHADED</text>
  <rect x="24" y="46" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="68" y="46" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="112" y="46" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="156" y="46" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="200" y="46" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="244" y="46" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="288" y="46" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="332" y="46" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="24" y="90" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="68" y="90" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="112" y="90" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="156" y="90" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="200" y="90" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="244" y="90" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="288" y="90" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="332" y="90" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="24" y="134" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="68" y="134" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="112" y="134" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="156" y="134" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="200" y="134" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="244" y="134" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="288" y="134" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="332" y="134" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="24" y="178" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="68" y="178" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="112" y="178" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="156" y="178" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="200" y="178" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="244" y="178" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="288" y="178" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="332" y="178" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="24" y="222" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="68" y="222" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="112" y="222" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="156" y="222" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="200" y="222" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="244" y="222" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="288" y="222" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="332" y="222" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="24" y="266" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="68" y="266" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="112" y="266" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="156" y="266" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="200" y="266" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="244" y="266" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="288" y="266" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="332" y="266" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="24" y="310" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="68" y="310" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="112" y="310" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="156" y="310" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="200" y="310" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="244" y="310" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="288" y="310" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="332" y="310" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="24" y="354" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="68" y="354" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="112" y="354" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="156" y="354" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="200" y="354" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="244" y="354" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="288" y="354" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="332" y="354" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <text x="406" y="66" font-size="10.5" fill="currentColor" opacity="0.85">a quadrant is a key range</text>
  <text x="406" y="88" font-size="10.5" fill="currentColor" opacity="0.85">recursion is bit prefixes</text>
  <text x="406" y="110" font-size="10.5" fill="currentColor" opacity="0.85">a range query is a few searches</text>
  <text x="406" y="132" font-size="10.5" fill="currentColor" opacity="0.85">candidates still need a bbox test</text>
  <rect x="24" y="419" width="11" height="11" rx="2" fill="var(--teal-soft)" stroke="var(--teal)"/>
  <text x="41" y="428" font-size="10" fill="currentColor" opacity="0.85">keys 0–15: one quadtree node</text>
  <rect x="212" y="419" width="11" height="11" rx="2" fill="var(--None-soft)" stroke="var(--None)"/>
  <text x="229" y="428" font-size="10" fill="currentColor" opacity="0.85">later quadrants</text>
  <text x="24" y="448" font-size="10.5" fill="currentColor" opacity="0.78">The Z curve jumps between quadrants, so a rectangle maps to several ranges, not one.</text>
</svg>
<figcaption>Every quadrant is a contiguous run of keys, at every depth. That is what turns a tree traversal into a range lookup and a pointer chase into a binary search.</figcaption>
</figure>

## Why the top bits are a quadtree path

The interleave has a structural consequence that is easy to miss and is the reason Morton codes are used rather than any other space-filling curve that is cheaper to compute.

Take the top two bits of the key. One came from the top bit of `y` and one from the top bit of `x`, so together they say which quadrant of the extent the point falls in: `00` is the bottom-left, `01` the bottom-right, `10` the top-left, `11` the top-right. The next two bits say which quadrant *of that quadrant* — and so on down.

The top `2k` bits of a Morton key are therefore exactly the path from the root of a quadtree to the node containing that point at depth `k`. Which means that after a sort, every node at every depth is a contiguous range of the array, and finding it is a matter of comparing prefixes rather than following pointers. That is the whole of GPU quadtree construction: sort, then scan for prefix changes.

It also gives range queries a cheap first approximation. A rectangle in space maps to a set of key ranges, and while that set is conservative — the Z curve jumps, so a rectangle is not one contiguous range — a small number of ranges covers it, and a binary search finds each one. The candidates then need a real bounding-box test, because the key range is a superset, never an exact match.

## Choosing how many bits per axis

The bit budget is the one real tuning decision, and it trades sort cost against spatial resolution.

Sixteen bits per axis gives a 32-bit key, a four-pass radix sort, and 65 536 cells along each axis of the extent. Over a 40-kilometre extent that is 0.6 metres per cell, which is finer than most vector tile sources carry and comfortably finer than a viewport-scale query needs. It is the right default.

Thirty-two bits per axis gives a 64-bit key, an eight-pass sort — twice the most expensive primitive in the pipeline — and resolution nobody has data for at map scale. It earns its place only in survey or point-cloud work where the extent is small and the source data genuinely resolves millimetres, and even then it is worth checking whether shrinking the extent would have been the cheaper answer.

Below sixteen bits, keys start colliding. Two points in the same cell get the same key, the sort puts them in arbitrary relative order, and any structure built on the ordering treats them as interchangeable. For clustering and level-of-detail work that is often fine — points in the same cell are exactly the ones the algorithm wants to merge — but for a picking index it is not, and the failure looks like a hit test returning the wrong feature from a pair.

The useful reframing is that bits per axis is a resolution decision expressed in a strange unit. Pick the ground resolution the application needs, divide the extent by it, take the base-two logarithm, and round up.

## Failure modes

- **The sort is correct but neighbouring entries are far apart.** `x` and `y` were spread and then combined without the shift, so both occupy the same bit positions and the key is a bitwise OR rather than an interleave. Detection: keys collide far more often than they should.
- **Points from different tiles interleave wrongly.** Two extents were used in one sort. The extent must be shared across everything being sorted together.
- **A few points land at arbitrary positions.** No clamp, and a coordinate outside the extent overflowed 16 bits into the neighbouring axis's bit positions.
- **The locality is right but the quadtree nodes overlap.** The boundary scan compared the wrong number of top bits: it must be `2 × depth`, not `depth`.
- **Everything degrades as the dataset grows.** 16 bits per axis is 65 536 cells; past a few million points in a small extent, many points share a key and the ordering within a cell is arbitrary. Fix: more bits, and accept the extra sort passes.

<figure>
<svg viewBox="0 0 559 276" role="img" aria-labelledby="mc-fail-t mc-fail-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="mc-fail-t">Morton key mistakes and what each destroys</title>
  <desc id="mc-fail-d">A table of four Morton key mistakes with their symptom and fix. Omitting the shift when combining the two spread values makes the key a bitwise OR rather than an interleave, so keys collide and locality is lost. Using two different quantisation extents in one sort makes the ordering meaningless across the boundary. Omitting the clamp lets an out-of-extent coordinate overflow into the neighbouring axis bits. Comparing depth bits rather than two times depth bits when scanning for node boundaries produces overlapping nodes.</desc>
  <defs>
    <marker id="mc-fail-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="559" height="276" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">KEY MISTAKE · SYMPTOM · FIX</text>
  <text x="254" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Symptom</text>
  <text x="392" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Fix</text>
  <line x1="24" y1="70" x2="461" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">no shift on combine</text>
  <rect x="191" y="81" width="126" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="254" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">keys collide</text>
  <rect x="329" y="81" width="126" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="392" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">shift y left by 1</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">two extents in one sort</text>
  <rect x="191" y="123" width="126" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="254" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">order is meaningless</text>
  <rect x="329" y="123" width="126" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="392" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">share the extent</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">no clamp</text>
  <rect x="191" y="165" width="126" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="254" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">stray points scattered</text>
  <rect x="329" y="165" width="126" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="392" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">clamp to [0,1]</text>
  <text x="24" y="227" font-size="11.5" font-weight="700" fill="currentColor">wrong prefix width</text>
  <rect x="191" y="207" width="126" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="254" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">nodes overlap</text>
  <rect x="329" y="207" width="126" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="392" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">use 2 × depth bits</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.78">A quick check: sample 100 sorted pairs and confirm the median distance between neighbours is small.</text>
</svg>
<figcaption>None of these raises an error — every one produces a key that sorts fine and means the wrong thing. Checking that sorted neighbours are spatially close is the assertion worth writing.</figcaption>
</figure>

## Backend / Python interop note

Keys can be generated server-side, and there is a real argument for doing so: a tile whose points arrive already sorted by Morton code needs no sort on the client at all, and the ordering compresses better than the original because neighbouring rows now share high bits.

```python
import numpy as np

def spread_bits_16(v: np.ndarray) -> np.ndarray:
    v = v.astype(np.uint32) & 0x0000FFFF
    v = (v | (v << 8)) & 0x00FF00FF
    v = (v | (v << 4)) & 0x0F0F0F0F
    v = (v | (v << 2)) & 0x33333333
    v = (v | (v << 1)) & 0x55555555
    return v

def morton_2d(qx: np.ndarray, qy: np.ndarray) -> np.ndarray:
    return (spread_bits_16(qy) << 1) | spread_bits_16(qx)
```

Two cautions. The extent used for quantisation has to travel with the data — in the record batch metadata, alongside the origin from [relative-to-eye encoding](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/coordinate-precision-and-projection-on-the-gpu/) — because a client that re-derives it from the data it received will get a different extent from the one the server used and every key will be wrong. And `numpy`'s default integer type is platform-dependent; the explicit `uint32` casts above are load-bearing, and omitting them produces 64-bit intermediates whose shifts overflow differently.

## Related

- [GPU sorting and prefix sums for spatial data](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/gpu-sorting-and-prefix-sums-for-spatial-data/) — the topic this page belongs to.
- [Radix sorting point clouds on the GPU](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/gpu-sorting-and-prefix-sums-for-spatial-data/radix-sorting-point-clouds-on-the-gpu/) — the sort these keys feed.
- [Generating a quadtree on the GPU with WGSL](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/generating-a-quadtree-on-the-gpu-with-wgsl/) — what the sorted keys become.
- [Coordinate precision and projection on the GPU](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/coordinate-precision-and-projection-on-the-gpu/) — the extent and origin this quantisation depends on.
- [Memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) — how the key and payload buffers are laid out.
