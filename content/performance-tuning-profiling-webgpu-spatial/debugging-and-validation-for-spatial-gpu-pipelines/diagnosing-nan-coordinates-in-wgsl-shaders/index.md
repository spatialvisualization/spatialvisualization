---
title: "Diagnosing NaN Coordinates in WGSL Shaders"
description: "A NaN vertex is silently discarded, so the symptom is geometry that vanishes with no error. Where NaN comes from in spatial maths, and how to make it announce itself."
slug: diagnosing-nan-coordinates-in-wgsl-shaders
type: article
breadcrumb: "Diagnosing NaN Coordinates"
datePublished: 2026-08-11
dateModified: 2026-08-11
---

# Diagnosing NaN Coordinates in WGSL Shaders

Geometry disappears and nothing is logged. That is the signature of a NaN, and it is the least informative failure in the whole pipeline, because a NaN clip coordinate causes the rasterizer to discard the primitive rather than draw it wrongly — and a single NaN in a transform matrix makes every vertex NaN, so an entire layer vanishes at once. Spatial maths produces NaN in a small number of specific places, all of them avoidable, and detecting one takes a deliberate test because every comparison against a NaN is false. This page is where NaN comes from in projection and geometry code, how to make it visible, and the guards that stop it propagating. It is one stage of [debugging and validation for spatial GPU pipelines](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/debugging-and-validation-for-spatial-gpu-pipelines/).

<figure>
<svg viewBox="0 0 816 147" role="img" aria-labelledby="nan-spread-t nan-spread-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="nan-spread-t">How one NaN removes a whole layer</title>
  <desc id="nan-spread-d">Four stages left to right showing propagation. A single non-finite value enters, typically from a projection at the pole or a normalise of a zero-length vector. It contaminates the matrix or the vertex it participates in, because any arithmetic involving NaN yields NaN. Every vertex transformed by that matrix becomes NaN. The rasterizer then discards every primitive with a NaN clip coordinate, silently, so an entire layer disappears with no error anywhere.</desc>
  <defs>
    <marker id="nan-spread-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="816" height="147" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">ONE NaN · WHOLE LAYER GONE</text>
  <rect x="24" y="44" width="159" height="69" rx="10" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="2"/>
  <text x="104" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">One bad value</text>
  <text x="104" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">pole, or normalize(0)</text>
  <rect x="227" y="44" width="159" height="69" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="306" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">Contaminates</text>
  <text x="306" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">any arithmetic yields NaN</text>
  <line x1="187" y1="78" x2="221" y2="78" stroke="currentColor" stroke-width="2" marker-end="url(#nan-spread-a)"/>
  <rect x="430" y="44" width="159" height="69" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="510" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">Every vertex</text>
  <text x="510" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">shared matrix</text>
  <line x1="390" y1="78" x2="424" y2="78" stroke="currentColor" stroke-width="2" marker-end="url(#nan-spread-a)"/>
  <rect x="633" y="44" width="159" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="712" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">Silently discarded</text>
  <text x="712" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">no error at all</text>
  <line x1="593" y1="78" x2="627" y2="78" stroke="currentColor" stroke-width="2" marker-end="url(#nan-spread-a)"/>
  <text x="24" y="139" font-size="10.5" fill="currentColor" opacity="0.8">Containing the value at the point it appears is what stops the third box from happening.</text>
</svg>
<figcaption>The absence of a message is the defining property. A NaN does not crash, does not warn and does not render wrongly — it renders nothing, which is why it needs a deliberate test rather than a watchful eye.</figcaption>
</figure>

## Runnable reference implementation

WGSL has no `isnan`, and the obvious substitute is unreliable because compilers may assume values are finite and optimise the comparison away. The dependable test is on the bit pattern.

```wgsl
/// True when v is NaN. Bit-pattern test: exponent all ones, mantissa non-zero.
/// A `v != v` comparison can be optimised away under fast-math assumptions.
fn is_nan(v : f32) -> bool {
  let bits = bitcast<u32>(v);
  return (bits & 0x7F800000u) == 0x7F800000u && (bits & 0x007FFFFFu) != 0u;
}

fn is_finite(v : f32) -> bool {
  return (bitcast<u32>(v) & 0x7F800000u) != 0x7F800000u;   // excludes NaN and Inf
}
```

Detection alone is not useful without somewhere to report it. A single atomic counter per pass, incremented on any non-finite output, turns a silent vanish into a number.

```wgsl
@group(0) @binding(0) var<storage, read_write> out       : array<vec2<f32>>;
@group(0) @binding(1) var<storage, read_write> bad_count : atomic<u32>;

@compute @workgroup_size(256)
fn transform(@builtin(global_invocation_id) gid : vec3<u32>) {
  let i = gid.x;
  if (i >= arrayLength(&out)) { return; }

  let p = compute_position(i);
  if (!is_finite(p.x) || !is_finite(p.y)) {
    atomicAdd(&bad_count, 1u);
    out[i] = vec2<f32>(0.0, 0.0);      // contain it: never propagate a NaN
    return;
  }
  out[i] = p;
}
```

Containing rather than propagating is the important half. Writing zero for a bad element keeps the rest of the pass meaningful, and the counter says how many were bad — which is far more actionable than a layer that disappears.

## Parameter reference

| Value | Setting here | Guidance |
| --- | --- | --- |
| NaN test | bit pattern | `v != v` may be optimised away; the bit test cannot. |
| Containment value | `0.0` or a sentinel | Off-map sentinels are better in development, since they are visible; zero is safer in production. |
| Counter | one `atomic<u32>` per pass | Read it through the same readback ring as anything else; never inline. |
| Where to guard | the outputs of each pass | Guarding inputs too doubles the cost for information the previous pass's counter already gave. |
| Build | development and staging | The bit test is a couple of instructions, so leaving it on is defensible. |

<figure>
<svg viewBox="0 0 486 318" role="img" aria-labelledby="nan-sources-t nan-sources-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="nan-sources-t">Five sources of NaN in spatial maths</title>
  <desc id="nan-sources-d">A table of five sources with the operation that produces the non-finite value and the guard that prevents it. A latitude at the pole makes the Mercator logarithm diverge, guarded by clamping to plus or minus 85.051129 degrees. Normalising a zero-length vector divides by zero, guarded by a length check. A degenerate triangle divides by a zero area, guarded by an area check. Acos of a dot product slightly above one returns NaN, guarded by clamping the argument. Reading an uninitialised buffer can return arbitrary bit patterns, guarded by clearing the buffer.</desc>
  <defs>
    <marker id="nan-sources-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="486" height="318" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">NaN SOURCE · GUARD</text>
  <text x="250" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Operation</text>
  <text x="392" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Guard</text>
  <line x1="24" y1="70" x2="462" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">Pole latitude</text>
  <rect x="186" y="81" width="129" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="250" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">log(tan(...)) diverges</text>
  <rect x="327" y="81" width="129" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="392" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">clamp to ±85.051129°</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">Zero-length normalize</text>
  <rect x="186" y="123" width="129" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="250" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">divide by zero</text>
  <rect x="327" y="123" width="129" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="392" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">length check first</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">Degenerate triangle</text>
  <rect x="186" y="165" width="129" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="250" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">divide by zero area</text>
  <rect x="327" y="165" width="129" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="392" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">area check first</text>
  <text x="24" y="227" font-size="11.5" font-weight="700" fill="currentColor">acos out of range</text>
  <rect x="186" y="207" width="129" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="250" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">|arg| slightly over 1</text>
  <rect x="327" y="207" width="129" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="392" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">clamp the argument</text>
  <text x="24" y="269" font-size="11.5" font-weight="700" fill="currentColor">Uninitialised buffer</text>
  <rect x="186" y="249" width="129" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="250" y="269" text-anchor="middle" font-size="10.5" fill="var(--ink)">arbitrary bit patterns</text>
  <rect x="327" y="249" width="129" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="392" y="269" text-anchor="middle" font-size="10.5" fill="var(--ink)">clear at allocation</text>
  <text x="24" y="308" font-size="10.5" fill="currentColor" opacity="0.78">The acos case is the sneakiest — it only fires for vectors that are very nearly parallel.</text>
</svg>
<figcaption>Every guard is one or two instructions and every one of them is skipped by default. Adding all five to a spatial codebase costs almost nothing and removes the entire category.</figcaption>
</figure>

## Where spatial maths produces NaN

Five sources account for nearly all of it, and each has a specific guard.

**A latitude at the pole.** `log(tan(π/4 + lat/2))` diverges at ±90°, producing infinity, and an infinity multiplied by a zero in the matrix produces NaN. The guard is the ±85.051129° clamp described under [Web Mercator projection](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/coordinate-precision-and-projection-on-the-gpu/web-mercator-projection-in-a-wgsl-vertex-shader/).

**A zero-length vector normalised.** `normalize(vec2(0,0))` is a division by zero. Line simplification, normal computation and direction vectors all hit this on duplicate consecutive vertices, which real data contains routinely.

**A degenerate triangle.** Barycentric coordinates and area-weighted normals both divide by an area that is zero when three vertices are collinear — again common in real geometry, particularly after simplification.

**`acos` or `asin` slightly out of range.** A dot product of two unit vectors can be 1.0000001 after rounding, and `acos` of that is NaN. Clamping the argument to [-1, 1] before the call costs one instruction and removes it entirely.

**A missing tail guard reading uninitialised memory.** Out-of-bounds reads return zero, which is safe, but reading a buffer that was never written returns whatever was there — and if that buffer was previously used for something else, it can contain bit patterns that are NaN.

## Infinity, and why it is the more useful signal

NaN gets the attention and infinity is often the earlier symptom, because most of the sources above produce an infinity first and a NaN only when that infinity meets a zero.

That ordering is useful. A guard that tests for finiteness rather than for NaN catches the problem one step upstream, at the pass that produced the divergence rather than at the pass that consumed it — and the earlier the detection, the smaller the search. `is_finite` above is deliberately the broader test for exactly this reason.

It also changes what a containment value should be. Replacing an infinity with zero is usually right; replacing it with a large finite number is occasionally better, because a vertex at a plausible-but-wrong position is *visible*, and a vertex at the origin in the Gulf of Guinea is the recognisable signature of a coordinate that was zeroed. Which to prefer depends on whether the containment is in a development build, where visibility helps, or a production one, where an off-map artefact is worse than a missing feature.

The one case where infinity is legitimate is a deliberately unbounded value — a depth clear, an initial minimum in a reduction. Those should use a large finite sentinel instead, so that the finiteness guard stays a pure error signal rather than something with exceptions.

## Failure modes

- **A whole layer disappears.** A NaN in the shared transform matrix. Every vertex became NaN and every primitive was discarded.
- **A few features are missing and the rest are fine.** Per-element NaN — usually a degenerate geometry case rather than a matrix problem.
- **`v != v` returns false for a value that is clearly NaN.** The comparison was optimised away. Use the bit test.
- **The counter reports zero and geometry is still missing.** The NaN is arising after the guarded pass — in the vertex shader, or in the matrix itself, rather than in the compute output.
- **Everything works in development and fails in production.** A guard that is compiled out with the debug flag. Containment guards belong in every build; only the counter readback needs gating.

<figure>
<svg viewBox="0 0 488 335" role="img" aria-labelledby="nan-hunt-t nan-hunt-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="nan-hunt-t">Narrowing a vanished layer to its source</title>
  <desc id="nan-hunt-d">Three checks in order. First read the per-pass non-finite counter: a non-zero count names the pass and the element count, and a zero count means the problem is downstream of the guarded pass. Second substitute an identity matrix for the transform: if the geometry reappears somewhere, the NaN is in the matrix rather than in the data. Third render the raw input positions with no transform at all: if they are missing too, the data arrived non-finite and the check belongs on the server.</desc>
  <defs>
    <marker id="nan-hunt-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="488" height="335" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">VANISHED LAYER · THREE CHECKS</text>
  <circle cx="36" cy="78" r="12" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.6"/>
  <text x="36" y="82" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">1</text>
  <rect x="58" y="44" width="212" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="164" y="70" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Read the counter</text>
  <text x="164" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">non-zero names the pass</text>
  <text x="296" y="82" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">zero means it is downstream</text>
  <circle cx="36" cy="174" r="12" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.6"/>
  <text x="36" y="178" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">2</text>
  <rect x="58" y="139" width="212" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="164" y="165" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Substitute an identity matrix</text>
  <text x="164" y="187" text-anchor="middle" font-size="10.5" fill="var(--ink)">does anything appear?</text>
  <text x="296" y="178" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">isolates matrix from data</text>
  <line x1="164" y1="115" x2="164" y2="133" stroke="currentColor" stroke-width="2" marker-end="url(#nan-hunt-a)"/>
  <circle cx="36" cy="268" r="12" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.6"/>
  <text x="36" y="272" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">3</text>
  <rect x="58" y="234" width="212" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="164" y="260" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Draw the raw inputs</text>
  <text x="164" y="282" text-anchor="middle" font-size="10.5" fill="var(--ink)">no transform at all</text>
  <text x="296" y="272" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">still missing means bad data</text>
  <line x1="164" y1="210" x2="164" y2="228" stroke="currentColor" stroke-width="2" marker-end="url(#nan-hunt-a)"/>
  <text x="24" y="323" font-size="10.5" fill="currentColor" opacity="0.78">Do them in this order — the counter is free and answers the question about half the time.</text>
</svg>
<figcaption>Three checks, a few minutes, and the answer is one of three places: the pass, the matrix, or the payload. Without them the search covers the whole pipeline.</figcaption>
</figure>

## Keeping the guards affordable

A finiteness test is two instructions, and putting one on every value in every kernel would still add up. Three placement rules keep the cost negligible while catching essentially everything.

Guard outputs, not inputs. A pass whose inputs are the outputs of a guarded pass has already been checked, and checking again doubles the cost for no new information. The exception is the first pass in a chain, whose inputs came from outside the GPU and are the most likely place for bad data to enter.

Guard the vector, not each component. `all(v == v)` style checks over a `vec2` or `vec4` cost the same as one scalar test on most hardware, so testing a whole position at once is free relative to testing its parts.

Guard once per invocation, at the end. A kernel with several intermediate values needs one test on what it writes, not a test after each step. If the counter fires, the intermediate steps can be instrumented temporarily — but the standing guard should be at the boundary.

With those three rules the overhead measures at well under one percent on a typical spatial kernel, which is cheap enough that leaving it enabled in a shipped build is a defensible default rather than a debugging concession.

## Backend / Python interop note

A surprising share of NaN arrives rather than being produced, and a server-side check catches it where the failing record can be named.

```python
import numpy as np

def assert_finite(xs: np.ndarray, ys: np.ndarray, ids: np.ndarray) -> None:
    """Fail the build, naming the offending features."""
    bad = ~(np.isfinite(xs) & np.isfinite(ys))
    if bad.any():
        raise ValueError(f"non-finite coordinates in features: {ids[bad][:10].tolist()}")
```

Two upstream sources are worth knowing about. A reprojection that fails for a coordinate outside its source CRS's area of validity returns infinity in most libraries rather than raising — `pyproj` does exactly this — so a dataset reprojected from a national grid and containing one point outside that grid arrives with an infinity in it. And a null in a coordinate column, once cast to `f32`, can become NaN depending on the null-handling of the cast.

Both are cheap to catch at build time and expensive to diagnose at render time, which is the general argument for validating a payload where the feature identifiers still exist.

## Related

- [Debugging and validation for spatial GPU pipelines](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/debugging-and-validation-for-spatial-gpu-pipelines/) — the topic this page belongs to.
- [Web Mercator projection in a WGSL vertex shader](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/coordinate-precision-and-projection-on-the-gpu/web-mercator-projection-in-a-wgsl-vertex-shader/) — the pole clamp, and why it is not optional.
- [Using error scopes to localize GPU validation failures](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/debugging-and-validation-for-spatial-gpu-pipelines/using-error-scopes-to-localize-gpu-validation-failures/) — the failures that *do* produce a message.
- [Labeling GPU objects for readable spatial pipeline errors](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/debugging-and-validation-for-spatial-gpu-pipelines/labeling-gpu-objects-for-readable-spatial-pipeline-errors/) — making the counter's report attributable.
- [Coordinate precision and projection on the GPU](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/coordinate-precision-and-projection-on-the-gpu/) — the maths that produces most of these cases.
