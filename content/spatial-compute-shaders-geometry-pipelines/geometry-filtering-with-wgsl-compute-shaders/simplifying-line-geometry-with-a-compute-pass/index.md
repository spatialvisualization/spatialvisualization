---
title: "Simplifying Line Geometry with a Compute Pass"
description: "Douglas-Peucker is recursive and does not fit a GPU. A per-vertex perpendicular-distance test plus a prefix-sum compaction does, and this is what it costs in fidelity."
slug: simplifying-line-geometry-with-a-compute-pass
type: article
breadcrumb: "Simplifying Line Geometry"
datePublished: 2026-08-11
dateModified: 2026-08-11
---

# Simplifying Line Geometry with a Compute Pass

Every vertex a line renderer does not have to draw is bandwidth it does not have to spend, and at low zoom a coastline carries an order of magnitude more detail than a screen pixel can show. The obvious algorithm — Douglas-Peucker — is recursive, data-dependent and sequential, which makes it exactly the wrong shape for a GPU. What does fit is a local test: for each vertex, measure its perpendicular distance from the segment joining its neighbours, drop it if that distance falls below a tolerance, and compact the survivors. This page is that kernel, the fidelity it gives up, and the iteration scheme that recovers most of it. It is one stage of [geometry filtering with WGSL compute shaders](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/).

<figure>
<svg viewBox="0 0 807 278" role="img" aria-labelledby="sl-test-t sl-test-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="sl-test-t">The per-vertex test, and what one pass removes</title>
  <desc id="sl-test-d">Two strips of eleven vertices. The upper strip shows the perpendicular distance of each interior vertex from the segment joining its two neighbours, with vertices 2, 5, 6 and 9 falling below the tolerance and the rest above it. The lower strip shows the result after compaction: the two endpoints and the five interior vertices that exceeded the tolerance survive, in their original order, and the four below it are gone.</desc>
  <defs>
    <marker id="sl-test-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="807" height="278" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">VERTEX</text>
  <text x="118" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">0</text>
  <text x="178" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">1</text>
  <text x="238" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">2</text>
  <text x="298" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">3</text>
  <text x="358" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">4</text>
  <text x="418" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">5</text>
  <text x="478" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">6</text>
  <text x="538" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">7</text>
  <text x="598" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">8</text>
  <text x="658" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">9</text>
  <text x="718" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">10</text>
  <text x="778" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">11</text>
  <rect x="118" y="62" width="60" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="148" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">end</text>
  <rect x="178" y="62" width="60" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="208" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">ok</text>
  <rect x="238" y="62" width="60" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="268" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">low</text>
  <rect x="298" y="62" width="60" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="328" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">ok</text>
  <rect x="358" y="62" width="60" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="388" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">ok</text>
  <rect x="418" y="62" width="60" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="448" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">low</text>
  <rect x="478" y="62" width="60" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="508" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">low</text>
  <rect x="538" y="62" width="60" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="568" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">ok</text>
  <rect x="598" y="62" width="60" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="628" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">ok</text>
  <rect x="658" y="62" width="60" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="688" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">low</text>
  <rect x="718" y="62" width="60" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="748" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">end</text>
  <text x="24" y="80" font-size="12" font-weight="700" fill="currentColor">Distance</text>
  <text x="24" y="97" font-size="10.5" fill="currentColor" opacity="0.8">vs tolerance</text>
  <text x="118" y="138" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">endpoints are never tested — dropping one would move the line</text>
  <rect x="118" y="172" width="60" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="148" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">end</text>
  <rect x="178" y="172" width="60" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="208" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">v1</text>
  <rect x="238" y="172" width="60" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="268" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">v3</text>
  <rect x="298" y="172" width="60" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="328" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">v4</text>
  <rect x="358" y="172" width="60" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="388" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">v7</text>
  <rect x="418" y="172" width="60" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="448" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">v8</text>
  <rect x="478" y="172" width="60" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="508" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">end</text>
  <text x="24" y="190" font-size="12" font-weight="700" fill="currentColor">Kept</text>
  <text x="24" y="207" font-size="10.5" fill="currentColor" opacity="0.8">7 of 11</text>
  <text x="118" y="248" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">compacted in input order — an atomic counter would scramble the line</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.75">Consecutive removals accumulate error — see the iteration discussion below.</text>
</svg>
<figcaption>The predicate is local and the compaction is global, which is the same two-stage shape as every filter in this section. Only the ordering requirement differs, and it is what forces the scan over an atomic.</figcaption>
</figure>

## Runnable reference implementation

The kernel is a per-vertex predicate followed by the compaction from [the prefix-sum guide](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/gpu-sorting-and-prefix-sums-for-spatial-data/implementing-a-workgroup-prefix-sum-for-stream-compaction/). Endpoints are always kept, because dropping them changes where the line starts and ends.

```wgsl
struct Params {
  tolerance : f32,          // in the same units as the coordinates
};
@group(0) @binding(0) var<uniform> params : Params;
@group(0) @binding(1) var<storage, read>       verts : array<vec2<f32>>;
@group(0) @binding(2) var<storage, read_write> keep  : array<u32>;

/// Perpendicular distance from p to the infinite line through a and b.
fn perp_distance(p : vec2<f32>, a : vec2<f32>, b : vec2<f32>) -> f32 {
  let ab = b - a;
  let len = length(ab);
  // Degenerate segment: fall back to the point distance.
  if (len < 1e-6) { return distance(p, a); }
  return abs(ab.x * (a.y - p.y) - (a.x - p.x) * ab.y) / len;
}

@compute @workgroup_size(256)
fn mark(@builtin(global_invocation_id) gid : vec3<u32>) {
  let i = gid.x;
  let n = arrayLength(&verts);
  if (i >= n) { return; }

  // Endpoints are never dropped — they define the line's extent.
  if (i == 0u || i == n - 1u) { keep[i] = 1u; return; }

  let d = perp_distance(verts[i], verts[i - 1u], verts[i + 1u]);
  keep[i] = select(0u, 1u, d >= params.tolerance);
}
```

The compaction that follows is the standard scan-and-scatter, and the deterministic version matters here: line vertices must come out in input order or the line is drawn as a scribble.

```wgsl
@group(0) @binding(0) var<storage, read>       verts   : array<vec2<f32>>;
@group(0) @binding(1) var<storage, read>       keep    : array<u32>;
@group(0) @binding(2) var<storage, read>       offsets : array<u32>;   // scanned
@group(0) @binding(3) var<storage, read_write> out     : array<vec2<f32>>;

@compute @workgroup_size(256)
fn compact(@builtin(global_invocation_id) gid : vec3<u32>) {
  let i = gid.x;
  if (i >= arrayLength(&verts)) { return; }
  if (keep[i] == 1u) { out[offsets[i]] = verts[i]; }
}
```

## Parameter reference

| Value | Setting here | Guidance |
| --- | --- | --- |
| Tolerance | ~0.5 screen pixels, in ground units | Converted per zoom: `pixels × metresPerPixel`. Below half a pixel the removed vertex is genuinely invisible. |
| Iterations | 2–3 | One pass removes isolated vertices; each further pass removes vertices the previous pass made removable. |
| Endpoint handling | always keep | Dropping an endpoint moves the line, which no tolerance justifies. |
| Compaction | prefix sum, not atomic | Order must be preserved or the line self-intersects. |
| Degenerate guard | `len < 1e-6` | Duplicate consecutive vertices are common in real data and make the distance undefined. |

<figure>
<svg viewBox="0 0 840 472" role="img" aria-labelledby="sl-reduce-t sl-reduce-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="sl-reduce-t">Vertices remaining after each iteration</title>
  <desc id="sl-reduce-d">A bar chart in thousands of vertices for a coastline of 48 000 vertices simplified at a half-pixel tolerance. The original holds 48 000. One pass leaves about 19 000. A second pass leaves about 12 500. A third leaves about 11 200, and a fourth changes almost nothing at 11 000, because the remaining vertices are all genuinely further than the tolerance from their neighbours.</desc>
  <defs>
    <marker id="sl-reduce-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="840" height="472" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">VERTICES REMAINING · THOUSANDS</text>
  <rect x="110.0" y="58" width="590.8" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="24" y="76" font-size="11.5" font-weight="700" fill="currentColor">Original</text>
  <text x="711" y="83" font-size="11" fill="currentColor" opacity="0.9">48 000</text>
  <rect x="110.0" y="126" width="233.8" height="42" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="24" y="144" font-size="11.5" font-weight="700" fill="currentColor">1 pass</text>
  <text x="354" y="151" font-size="11" fill="currentColor" opacity="0.9">19 000</text>
  <rect x="110.0" y="194" width="153.8" height="42" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="24" y="212" font-size="11.5" font-weight="700" fill="currentColor">2 passes</text>
  <text x="274" y="219" font-size="11" fill="currentColor" opacity="0.9">12 500</text>
  <rect x="110.0" y="262" width="137.8" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="280" font-size="11.5" font-weight="700" fill="currentColor">3 passes</text>
  <text x="258" y="287" font-size="11" fill="currentColor" opacity="0.9">11 200</text>
  <rect x="110.0" y="330" width="135.4" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="348" font-size="11.5" font-weight="700" fill="currentColor">4 passes</text>
  <text x="255" y="355" font-size="11" fill="currentColor" opacity="0.9">11 000 — converged</text>
  <line x1="110" y1="392" x2="750" y2="392" stroke="currentColor" stroke-width="1.2" opacity="0.5"/>
  <text x="110" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">0</text>
  <text x="270" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">13</text>
  <text x="430" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">26</text>
  <text x="590" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">39</text>
  <text x="750" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">52 K</text>
  <rect x="110" y="431" width="11" height="11" rx="2" fill="var(--coral-soft)" stroke="var(--coral)"/>
  <text x="127" y="440" font-size="10" fill="currentColor" opacity="0.85">unsimplified</text>
  <rect x="214" y="431" width="11" height="11" rx="2" fill="var(--gold-soft)" stroke="var(--gold)"/>
  <text x="231" y="440" font-size="10" fill="currentColor" opacity="0.85">partial</text>
  <rect x="291" y="431" width="11" height="11" rx="2" fill="var(--teal-soft)" stroke="var(--teal)"/>
  <text x="308" y="440" font-size="10" fill="currentColor" opacity="0.85">near-converged</text>
  <rect x="412" y="431" width="11" height="11" rx="2" fill="var(--moss-soft)" stroke="var(--moss)"/>
  <text x="429" y="440" font-size="10" fill="currentColor" opacity="0.85">converged</text>
  <text x="24" y="466" font-size="10.5" fill="currentColor" opacity="0.78">Modelled on typical coastline data; the convergence point moves with how smooth the source is.</text>
</svg>
<figcaption>The curve converges by the third pass, which is why two or three iterations is the right default. A fourth costs a full pass for a one-percent gain.</figcaption>
</figure>

## What the local test gives up

Douglas-Peucker is globally optimal for its criterion: it guarantees that no removed vertex is further than the tolerance from the *simplified* line. The local test guarantees only that no removed vertex was further than the tolerance from the segment joining its immediate neighbours, and those are different claims.

The gap shows on smooth curves. A gentle arc of many vertices, each individually within tolerance of its neighbours, gets thinned aggressively — and once several consecutive vertices are gone the remaining ones sit noticeably off the original curve, because the error accumulates across the removals that a global algorithm would have accounted for. A river meander simplified this way can drift by several times the tolerance.

Two mitigations recover most of it. The first is to run the pass more than once with the same tolerance, re-evaluating against the *survivors* each time: that is a cheap approximation to the global criterion, because each iteration measures against the line as it now stands. Two or three iterations gets close to Douglas-Peucker on typical map data. The second is to forbid consecutive removals in a single pass — keep every other candidate — which bounds the accumulated error at the cost of removing fewer vertices per pass.

For interactive rendering at half-pixel tolerances the difference is not visible, which is the case that matters here. For anything measured — a length computation, a published boundary — simplification belongs on the CPU with an algorithm whose error bound is stated.

## Where the pass belongs relative to culling

Simplification and culling both reduce the work a line renderer does, and running them in the wrong order wastes most of the benefit of each.

Culling should come first. A line entirely outside the viewport should never be simplified at all, and the cull test is one bounding-box comparison against a simplification pass that touches every vertex. Running simplification over a whole tile and then culling most of it away is the most common arrangement and also the least efficient.

The exception is that simplification changes the bounding box — slightly, and only inwards, since removing vertices can only shrink an extent. That means a cull performed on the unsimplified bounds is conservative, which is the safe direction: it may keep a line the simplified version would have culled, and it will never cull one that should have been kept.

There is also an ordering question against styling. A wide line is drawn as a triangle strip expanded perpendicular to its path, and that expansion happens after simplification — which means a simplified line with a 12-pixel stroke can extend further from its original path than the tolerance suggests, because the join geometry at a removed vertex is computed from the survivors. In practice a half-pixel tolerance is small enough that it never matters; at the multi-pixel tolerances used for very low zoom it can produce visible corner cutting on wide strokes, and lowering the tolerance for wide layers is the fix.

## Failure modes

- **The line becomes a scribble.** The compaction used an atomic counter, so survivors came out in arbitrary order. Lines need the deterministic scan.
- **A long straight run collapses to two points and looks fine — until it is styled.** Correct behaviour, but a dashed line or a chevron pattern needs vertices to place symbols on. Simplify for fill, not for symbol placement.
- **NaN appears in the output.** Two consecutive identical vertices produce a zero-length segment; without the degeneracy guard the division is by zero.
- **Simplification changes as the user pans.** The tolerance was computed from something view-dependent other than zoom. Tolerance should be a function of zoom only, so a tile's simplified form is stable while it is on screen.
- **Endpoints move.** The endpoint check was written as `i == 0 || i == n` rather than `n - 1`, so the last vertex is tested and can be dropped.

<figure>
<svg viewBox="0 0 543 276" role="img" aria-labelledby="sl-vs-dp-t sl-vs-dp-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="sl-vs-dp-t">The local test against Douglas-Peucker</title>
  <desc id="sl-vs-dp-d">A comparison across four properties. The local perpendicular test parallelises perfectly, guarantees only that each removed vertex was within tolerance of its immediate neighbours, can accumulate error across consecutive removals, and costs one compute pass per iteration. Douglas-Peucker does not parallelise, guarantees that every removed vertex is within tolerance of the final simplified line, accumulates no error, and is sequential and recursive.</desc>
  <defs>
    <marker id="sl-vs-dp-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="543" height="276" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">LOCAL TEST vs DOUGLAS-PEUCKER</text>
  <text x="228" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Local test</text>
  <text x="364" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Douglas-Peucker</text>
  <line x1="24" y1="70" x2="432" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">Parallelises</text>
  <rect x="166" y="81" width="124" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="228" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">perfectly</text>
  <rect x="302" y="81" width="124" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="364" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">not at all</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">Error bound</text>
  <rect x="166" y="123" width="124" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="228" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">vs neighbours</text>
  <rect x="302" y="123" width="124" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="364" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">vs the final line</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">Accumulates error</text>
  <rect x="166" y="165" width="124" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="228" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">yes</text>
  <rect x="302" y="165" width="124" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="364" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">no</text>
  <text x="24" y="227" font-size="11.5" font-weight="700" fill="currentColor">Cost</text>
  <rect x="166" y="207" width="124" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="228" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">one pass per iteration</text>
  <rect x="302" y="207" width="124" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="364" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">sequential recursion</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.78">Iterating the local test approximates the global bound and is usually close enough by the third pass.</text>
</svg>
<figcaption>The two disagree about what "within tolerance" means, and the difference only becomes visible on smooth curves. For half-pixel tolerances on a screen it does not; for a published boundary it does.</figcaption>
</figure>

## Backend / Python interop note

The strongest argument for simplifying server-side is that the tolerance is a function of zoom, and a tile already knows its zoom. A vector tile generator that simplifies at build time ships fewer bytes and removes the pass entirely — and can afford Douglas-Peucker, because it runs once per tile rather than once per frame.

```python
from shapely.geometry import LineString

def simplify_for_zoom(line: LineString, zoom: int, pixels: float = 0.5) -> LineString:
    """Tolerance in ground metres for a half-pixel error at this zoom."""
    metres_per_pixel = 40075016.686 / (256 * 2 ** zoom)
    # preserve_topology=True is slower and avoids self-intersections.
    return line.simplify(pixels * metres_per_pixel, preserve_topology=True)
```

`preserve_topology=True` is worth the cost for anything with fill or with neighbours: without it, simplification can make a boundary cross itself or separate from the polygon it was shared with, and adjacent administrative areas develop visible gaps. The GPU kernel above has the same weakness and no equivalent option, which is another reason to prefer the server where the geometry is shared.

It is worth checking the simplified output against the source once, at build time, with a Hausdorff distance rather than by eye: `shapely` computes it directly, and asserting that it stays under the tolerance turns "the simplification looks fine" into a number a review can disagree with.

The client-side pass still earns its place in two cases: data that arrives unsimplified because it is user-supplied or live, and pipelines where the tolerance depends on something the tile generator cannot know, such as a style-driven line width. For a static basemap, the server is the right answer and the compute pass is redundant.

## Related

- [Geometry filtering with WGSL compute shaders](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/) — the topic this page belongs to.
- [Polygon triangulation handoff between CPU and GPU](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/polygon-triangulation-handoff-between-cpu-and-gpu/) — the sequential counterpart, and why simplifying first helps it.
- [Implementing a workgroup prefix sum for stream compaction](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/gpu-sorting-and-prefix-sums-for-spatial-data/implementing-a-workgroup-prefix-sum-for-stream-compaction/) — the compaction this depends on.
- [On-GPU viewport culling for vector tiles](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/on-gpu-viewport-culling-for-vector-tiles/) — the pass that should run before this one.
- [Python to GPU streaming with Arrow and GeoParquet](https://www.spatialvisualization.org/framework-integration-backend-synchronization/python-to-gpu-streaming-with-arrow-geoparquet/) — the transport for server-simplified geometry.
