---
title: "Computing Kernel Density Estimates on the GPU"
description: "A scatter-with-falloff pass that turns points into a smooth density field: kernel choice, bandwidth in pixels versus metres, and the separable blur that makes it affordable."
slug: computing-kernel-density-estimates-on-the-gpu
type: article
breadcrumb: "Kernel Density on the GPU"
datePublished: 2026-08-11
dateModified: 2026-08-11
---

# Computing Kernel Density Estimates on the GPU

A histogram counts points into cells and produces a blocky field; a kernel density estimate spreads each point over a neighbourhood with a falloff function and produces a smooth one. The difference matters for the map because a KDE reads as a continuous surface rather than as a grid artefact, and it matters for the GPU because spreading a point over a neighbourhood turns one atomic increment into dozens. This page covers the two ways to compute it — direct scatter with falloff, and a histogram followed by a separable blur — the bandwidth question that decides which is right, and the numerical care the accumulation needs. It is one stage of [spatial aggregation in GPU memory](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/).

<figure>
<svg viewBox="0 0 708 164" role="img" aria-labelledby="kde-two-t kde-two-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="kde-two-t">Two routes to the same density surface</title>
  <desc id="kde-two-d">Two routes are shown as a four-stage flow. The direct route scatters each point into every cell within the kernel radius, weighting by the falloff, which for a radius of four cells means eighty-one atomic additions per point. The separable route instead bins each point into one cell with a single atomic addition, then blurs the resulting grid horizontally and vertically with a one-dimensional Gaussian, which costs eighteen taps per cell regardless of how many points there are.</desc>
  <defs>
    <marker id="kde-two-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="708" height="164" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">DENSITY SURFACE · DIRECT vs SEPARABLE</text>
  <rect x="24" y="44" width="132" height="86" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="90" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">Points</text>
  <text x="90" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">one record each</text>
  <rect x="200" y="44" width="132" height="86" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="266" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">Bin</text>
  <text x="266" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">one atomic per point</text>
  <text x="266" y="109" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">a blocky grid</text>
  <line x1="160" y1="87" x2="194" y2="87" stroke="currentColor" stroke-width="2" marker-end="url(#kde-two-a)"/>
  <rect x="376" y="44" width="132" height="86" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="442" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">Blur H</text>
  <text x="442" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">9 taps per cell</text>
  <line x1="336" y1="87" x2="370" y2="87" stroke="currentColor" stroke-width="2" marker-end="url(#kde-two-a)"/>
  <rect x="552" y="44" width="132" height="86" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="618" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">Blur V</text>
  <text x="618" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">9 more</text>
  <text x="618" y="109" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">a smooth surface</text>
  <line x1="512" y1="87" x2="546" y2="87" stroke="currentColor" stroke-width="2" marker-end="url(#kde-two-a)"/>
  <text x="24" y="156" font-size="10.5" fill="currentColor" opacity="0.8">The direct scatter is only competitive when the point count is far below the cell count.</text>
</svg>
<figcaption>The separable route decouples the cost from the point count: the blur costs the same for four million points as for four thousand, because it operates on the grid rather than on the data.</figcaption>
</figure>

## Runnable reference implementation

The separable-blur route is almost always the right one, and it is two cheap passes rather than one expensive one. First bin points into a grid exactly as in [parallel histogram binning](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/parallel-histogram-binning-for-gpu-heatmaps/); then blur that grid with a one-dimensional Gaussian, horizontally and then vertically.

```wgsl
// Pass 2a: horizontal blur. The grid is r32float; taps are precomputed on
// the host so the kernel does no transcendental work per texel.
const TAPS : u32 = 9u;                       // radius 4, odd so it is centred

struct Blur {
  weights : array<vec4<f32>, 3>,             // 9 weights padded to 12 lanes
  dims    : vec2<u32>,
  radius  : u32,
};
@group(0) @binding(0) var<uniform> blur : Blur;
@group(0) @binding(1) var<storage, read>       src : array<f32>;
@group(0) @binding(2) var<storage, read_write> dst : array<f32>;

fn weight_at(i : u32) -> f32 {
  return blur.weights[i / 4u][i % 4u];
}

@compute @workgroup_size(16, 16)
fn blur_h(@builtin(global_invocation_id) gid : vec3<u32>) {
  if (gid.x >= blur.dims.x || gid.y >= blur.dims.y) { return; }
  var total : f32 = 0.0;
  for (var t : u32 = 0u; t < TAPS; t = t + 1u) {
    // Clamp at the edges so the density does not fall off at the grid border.
    let offset = i32(t) - i32(blur.radius);
    let sx = u32(clamp(i32(gid.x) + offset, 0, i32(blur.dims.x) - 1));
    total = total + src[gid.y * blur.dims.x + sx] * weight_at(t);
  }
  dst[gid.y * blur.dims.x + gid.x] = total;
}
```

The vertical pass is the same kernel with the axes swapped. Separability is what makes this affordable: a 9×9 two-dimensional kernel is 81 taps per cell, while two 9-tap passes are 18 — and the gap widens quadratically with the radius.

```typescript
/** Gaussian taps, normalised so the blur preserves the total. */
function gaussianTaps(radius: number, sigma: number): Float32Array {
  const n = radius * 2 + 1;
  const w = new Float32Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const x = i - radius;
    w[i] = Math.exp(-(x * x) / (2 * sigma * sigma));
    sum += w[i];
  }
  for (let i = 0; i < n; i++) w[i] /= sum;   // normalise: total density preserved
  return w;
}
```

## Parameter reference

| Value | Setting here | Guidance |
| --- | --- | --- |
| Grid format | `r32float` | `r8unorm` saturates at 255 and destroys the tail of the distribution, which is where the interesting structure usually is. |
| Kernel radius | 4 cells | A Gaussian is effectively zero past about 3σ; radius `ceil(3σ)` captures the field without wasted taps. |
| σ (bandwidth) | 1.5 cells | Expressed in *cells*, so it scales with the grid rather than with the map. See the section below. |
| Normalisation | taps sum to 1 | Otherwise the blur changes the total, and the legend's numbers stop meaning anything. |
| Edge handling | clamp | Wrapping bleeds density across the antimeridian; zeroing makes the border artificially cold. |

<figure>
<svg viewBox="0 0 846 404" role="img" aria-labelledby="kde-taps-t kde-taps-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="kde-taps-t">Taps per cell, two-dimensional against separable</title>
  <desc id="kde-taps-d">A bar chart of the number of texture or buffer reads per output cell for four kernel radii, comparing a two-dimensional kernel against two separable one-dimensional passes. At radius two the two-dimensional kernel needs 25 taps and the separable pair needs 10. At radius four it is 81 against 18. At radius eight it is 289 against 34. At radius sixteen it is 1089 against 66. The two-dimensional cost grows quadratically while the separable cost grows linearly.</desc>
  <defs>
    <marker id="kde-taps-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="846" height="404" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">TAPS PER CELL</text>
  <rect x="116.0" y="58" width="13.3" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <rect x="129.3" y="58" width="5.3" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="76" font-size="11.5" font-weight="700" fill="currentColor">Radius 2</text>
  <text x="145" y="83" font-size="11" fill="currentColor" opacity="0.9">25 vs 10</text>
  <rect x="116.0" y="126" width="43.2" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <rect x="159.2" y="126" width="9.6" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="144" font-size="11.5" font-weight="700" fill="currentColor">Radius 4</text>
  <text x="179" y="151" font-size="11" fill="currentColor" opacity="0.9">81 vs 18</text>
  <rect x="116.0" y="194" width="154.1" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <rect x="270.1" y="194" width="18.1" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="212" font-size="11.5" font-weight="700" fill="currentColor">Radius 8</text>
  <text x="298" y="219" font-size="11" fill="currentColor" opacity="0.9">289 vs 34</text>
  <rect x="116.0" y="262" width="580.8" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <rect x="696.8" y="262" width="35.2" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="280" font-size="11.5" font-weight="700" fill="currentColor">Radius 16</text>
  <text x="742" y="287" font-size="11" fill="currentColor" opacity="0.9">1089 vs 66</text>
  <line x1="116" y1="324" x2="756" y2="324" stroke="currentColor" stroke-width="1.2" opacity="0.5"/>
  <text x="116" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">0</text>
  <text x="276" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">300</text>
  <text x="436" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">600</text>
  <text x="596" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">900</text>
  <text x="756" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">1200 taps</text>
  <rect x="116" y="363" width="11" height="11" rx="2" fill="var(--coral-soft)" stroke="var(--coral)"/>
  <text x="133" y="372" font-size="10" fill="currentColor" opacity="0.85">2-D kernel</text>
  <rect x="212" y="363" width="11" height="11" rx="2" fill="var(--moss-soft)" stroke="var(--moss)"/>
  <text x="229" y="372" font-size="10" fill="currentColor" opacity="0.85">two 1-D passes</text>
  <text x="24" y="398" font-size="10.5" fill="currentColor" opacity="0.78">A Gaussian is separable exactly; most other useful falloff kernels are not, which is why it wins.</text>
</svg>
<figcaption>Separability is not a small optimisation. At a radius of sixteen the two-dimensional kernel does sixteen times the work for an identical result, which is the difference between a real-time surface and a loading spinner.</figcaption>
</figure>

## Bandwidth in pixels or in metres

The single most consequential choice is what the bandwidth means, and the two answers produce visibly different maps.

**Bandwidth in screen pixels** keeps the blur the same visual size at every zoom. The density surface looks consistent as the user zooms, which is what most interactive heatmaps do, and it is achieved by keeping σ fixed in grid cells and rebuilding the grid per viewport. The consequence is that the surface is not a property of the data — zooming in reveals structure that was smoothed away, and two screenshots at different zooms are not comparable.

**Bandwidth in ground metres** makes the surface a property of the data. σ is converted to cells using the current metres-per-cell, so the blur shrinks on screen as the user zooms in and the same features stay visible at the same ground scale. It is what a statistical map needs, because the surface then means something independent of the viewer, and it is what a legend can honestly put a number on.

The rule worth applying is that anything with a legend attached should use ground metres, and anything purely illustrative can use pixels. Mixing them — a pixel bandwidth with a metres-per-cell legend — produces a map whose stated units change as it is zoomed, which is the sort of error that survives review because every individual frame looks reasonable.

## Choosing the falloff kernel

The Gaussian is the default for a reason worth understanding, because the alternatives are cheaper and occasionally better.

A Gaussian is the only common kernel that is exactly separable, which is what turns a quadratic cost into a linear one. It is also smooth to every derivative, so the resulting surface has no visible discontinuities at any zoom — no faint rings, no plateaus. Those two properties together make it the right default for anything interactive.

An Epanechnikov kernel — a simple inverted parabola, zero outside its radius — is what statisticians reach for, because it minimises the mean integrated squared error for a given bandwidth. It is not separable, so on a GPU it costs the full two-dimensional tap count, and the theoretical improvement over a Gaussian is small enough that it rarely survives the cost. Where it earns its place is in a server-side computation whose numbers will be published, and where the choice of kernel is something a reader might reasonably question.

A simple box or triangular kernel is cheap and produces visible artefacts: a box kernel gives every point a hard-edged square of influence, which reads as blocky at low densities, and a triangular one leaves faint diamond shapes. Both are separable, so if the surface is purely illustrative and the radius is large, they are defensible — but the visual saving from a Gaussian is usually larger than the arithmetic saving from anything else.

The practical advice is to use a Gaussian on the client and to record which kernel produced any surface whose values are published, because a density value without a stated kernel and bandwidth is not a number a reader can do anything with.

## Failure modes

- **The surface saturates to flat white in dense areas.** An `r8unorm` grid clipped at 255. Use `r32float` and map to colour at the end.
- **The total changes when the blur radius changes.** The taps were not normalised. Every legend value is then a function of a tuning parameter, which is worse than being wrong.
- **A cold border around the grid.** Edge samples were treated as zero rather than clamped, so cells near the border average in emptiness that is not there.
- **Density leaks across the antimeridian.** Edge handling wrapped instead of clamping. In a global grid the two edges are genuinely adjacent, which makes this the one case where wrapping is correct — for a tile grid it never is.
- **The blur is correct but slow.** A two-dimensional kernel instead of two one-dimensional passes. At radius 4 that is 81 taps against 18.

<figure>
<svg viewBox="0 0 501 276" role="img" aria-labelledby="kde-band-t kde-band-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="kde-band-t">What the bandwidth is measured in</title>
  <desc id="kde-band-d">A comparison of two bandwidth conventions across four properties. A bandwidth fixed in screen pixels keeps the blur visually constant across zoom levels, makes the surface a property of the view rather than of the data, means two screenshots at different zooms are not comparable, and cannot carry an honest legend. A bandwidth fixed in ground metres makes the blur shrink on screen as the user zooms in, makes the surface a property of the data, keeps screenshots comparable, and supports a legend with real units.</desc>
  <defs>
    <marker id="kde-band-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="501" height="276" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">BANDWIDTH CONVENTION</text>
  <text x="252" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Screen pixels</text>
  <text x="360" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Ground metres</text>
  <line x1="24" y1="70" x2="415" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">Look across zoom</text>
  <rect x="203" y="81" width="97" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="252" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">constant</text>
  <rect x="312" y="81" width="97" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="360" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">shrinks in</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">Surface is a property of</text>
  <rect x="203" y="123" width="97" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="252" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">the view</text>
  <rect x="312" y="123" width="97" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="360" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">the data</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">Screenshots comparable</text>
  <rect x="203" y="165" width="97" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="252" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">no</text>
  <rect x="312" y="165" width="97" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="360" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">yes</text>
  <text x="24" y="227" font-size="11.5" font-weight="700" fill="currentColor">Legend can state units</text>
  <rect x="203" y="207" width="97" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="252" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">no</text>
  <rect x="312" y="207" width="97" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="360" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">yes</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.78">Anything with a number beside it should use ground metres — no exceptions worth making.</text>
</svg>
<figcaption>The pixel convention is not wrong, it is illustrative. It becomes wrong the moment a legend is attached, because the units on the legend then change as the reader zooms.</figcaption>
</figure>

## Backend / Python interop note

Where the surface has to be reproducible — published statistics, a report, anything a reader might recompute — the estimate belongs on the server, where `scipy` provides a reference implementation and the parameters can be recorded alongside the output.

```python
import numpy as np
from scipy.ndimage import gaussian_filter

def kde_grid(xs, ys, extent, cells: int, sigma_metres: float) -> np.ndarray:
    """Bin then blur — the same two steps the GPU performs."""
    (x0, y0, x1, y1) = extent
    grid, _, _ = np.histogram2d(xs, ys, bins=cells,
                                range=[[x0, x1], [y0, y1]])
    metres_per_cell = (x1 - x0) / cells
    return gaussian_filter(grid, sigma=sigma_metres / metres_per_cell,
                           mode="nearest")     # "nearest" == clamp at the edges
```

Two properties are worth carrying in the output's metadata: the bandwidth in metres, and the cell size. Between them a reader can reconstruct what the surface means, and a client that renders the grid can label its legend without guessing. Recording the kernel alongside them is worth the extra field for the same reason. `mode="nearest"` matches the clamped edge handling in the shader above, and mismatching the two is a common source of client and server surfaces that agree everywhere except the border.

## Related

- [Spatial aggregation in GPU memory](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/) — the topic this page belongs to.
- [Parallel histogram binning for GPU heatmaps](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/parallel-histogram-binning-for-gpu-heatmaps/) — the binning pass this builds on.
- [Reducing GPU memory fragmentation during spatial aggregation](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/reducing-gpu-memory-fragmentation-during-spatial-aggregation/) — where the grid buffers come from.
- [Workgroup occupancy optimization for spatial kernels](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/workgroup-occupancy-optimization-for-spatial-kernels/) — sizing the two-dimensional blur workgroup.
- [GPU sorting and prefix sums for spatial data](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/gpu-sorting-and-prefix-sums-for-spatial-data/) — the primitives the binning pass is built from.
