---
title: "Polygon Triangulation Handoff Between CPU and GPU"
description: "Triangulation is sequential and belongs off the GPU. This is where the boundary sits, what crosses it, and how to cache the result so a polygon is triangulated once."
slug: polygon-triangulation-handoff-between-cpu-and-gpu
type: article
breadcrumb: "Triangulation Handoff"
datePublished: 2026-08-11
dateModified: 2026-08-11
---

# Polygon Triangulation Handoff Between CPU and GPU

Ear clipping — the algorithm every practical polygon triangulator is built on — walks a vertex ring removing one triangle at a time, and each removal changes the ring the next step examines. That data dependency makes it fundamentally sequential, which is the one shape of problem a GPU has nothing to offer. So triangulation stays on the CPU, and the interesting engineering question is not how to parallelise it but where exactly the boundary sits, what crosses it, and how to arrange things so a given polygon is triangulated once rather than once per frame. This page answers those three. It is one stage of [geometry filtering with WGSL compute shaders](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/).

<figure>
<svg viewBox="0 0 642 268" role="img" aria-labelledby="tri-boundary-t tri-boundary-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="tri-boundary-t">Which half of polygon work goes where</title>
  <desc id="tri-boundary-d">Two lanes divide polygon processing between the CPU and the GPU. The CPU lane holds the sequential work: parsing rings, checking winding order and ear-clipping into triangles, all of which depend on the result of the previous step and none of which parallelise. The GPU lane holds the parallel work: computing per-polygon bounding boxes as a reduction, culling whole polygons against the viewport with one test each, and drawing the surviving index ranges. A cache sits between the two so the sequential half runs once per polygon rather than once per frame.</desc>
  <defs>
    <marker id="tri-boundary-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="642" height="268" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">POLYGON WORK · SEQUENTIAL vs PARALLEL</text>
  <rect x="24" y="38" width="594" height="85" rx="10" fill="none" stroke="currentColor" stroke-width="1.2" opacity="0.28"/>
  <text x="34" y="84" font-size="11.5" font-weight="700" fill="currentColor" opacity="0.85">CPU (worker)</text>
  <rect x="24" y="137" width="594" height="85" rx="10" fill="none" stroke="currentColor" stroke-width="1.2" opacity="0.28"/>
  <text x="34" y="184" font-size="11.5" font-weight="700" fill="currentColor" opacity="0.85">GPU</text>
  <rect x="127" y="46" width="141" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="198" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Parse rings</text>
  <text x="198" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">outer + holes</text>
  <rect x="302" y="46" width="141" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="372" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Check winding</text>
  <text x="372" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">signed area per ring</text>
  <rect x="477" y="46" width="141" height="69" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="548" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Ear clip</text>
  <text x="548" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">sequential by nature</text>
  <rect x="127" y="145" width="141" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="198" y="170" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Bounding boxes</text>
  <text x="198" y="192" text-anchor="middle" font-size="10" fill="var(--ink)">a reduction per polygon</text>
  <rect x="302" y="145" width="141" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="372" y="170" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Cull polygons</text>
  <text x="372" y="192" text-anchor="middle" font-size="10" fill="var(--ink)">one test each</text>
  <rect x="477" y="145" width="141" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="548" y="170" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Draw index ranges</text>
  <text x="548" y="192" text-anchor="middle" font-size="10" fill="var(--ink)">survivors only</text>
  <line x1="272" y1="80" x2="296" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#tri-boundary-a)"/>
  <line x1="447" y1="80" x2="471" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#tri-boundary-a)"/>
  <line x1="272" y1="180" x2="296" y2="180" stroke="currentColor" stroke-width="2" marker-end="url(#tri-boundary-a)"/>
  <line x1="447" y1="180" x2="471" y2="180" stroke="currentColor" stroke-width="2" marker-end="url(#tri-boundary-a)"/>
  <text x="24" y="260" font-size="10.5" fill="currentColor" opacity="0.8">A cache between the lanes is what keeps the sequential half from running per frame.</text>
</svg>
<figcaption>The boundary is not arbitrary. Every box in the upper lane depends on the result of the box before it; every box in the lower lane is independent per element. That difference, not any property of the data, is what decides where the work belongs.</figcaption>
</figure>

## Runnable reference implementation

The boundary is a cache keyed on polygon identity, not on geometry. A triangulation is expensive to compute, cheap to store, and valid for the life of the polygon — so it belongs in a worker, behind a key, and its output crosses to the GPU as two buffers.

```typescript
/** Triangulated output: what actually crosses to the GPU. */
interface Triangulated {
  vertices: Float32Array;   // interleaved x, y — tile-local residuals
  indices: Uint32Array;     // 3 per triangle, into `vertices`
}

const cache = new Map<string, Triangulated>();

/** Runs in a worker. `earcut` is the usual choice; any ear-clipper works. */
function triangulate(rings: number[][], holeStarts: number[]): Triangulated {
  const flat = rings.flat();
  const indices = earcut(flat, holeStarts, 2);   // 2 = dimensions per vertex
  return {
    vertices: new Float32Array(flat),
    indices: new Uint32Array(indices),
  };
}

/** Main thread: one triangulation per polygon, ever. */
async function getTriangulation(key: string, poly: PolygonSource): Promise<Triangulated> {
  const hit = cache.get(key);
  if (hit) return hit;
  const result = await runInWorker(poly);        // structured-clone the arrays back
  cache.set(key, result);
  return result;
}
```

The GPU side never sees a ring. It receives a vertex buffer and an index buffer and draws indexed triangles, and every subsequent operation — culling, filtering, styling — happens on triangles rather than on polygon topology.

```wgsl
// The compute filter operates on per-polygon records, not per triangle.
// Each record names a contiguous index range, so culling a polygon means
// dropping a range rather than testing its triangles individually.
struct PolyRecord {
  bounds      : vec4<f32>,   // min_x, min_y, max_x, max_y
  index_start : u32,
  index_count : u32,
};
@group(0) @binding(0) var<storage, read>       polys   : array<PolyRecord>;
@group(0) @binding(1) var<storage, read_write> draws   : array<u32>;
@group(0) @binding(2) var<storage, read_write> draw_n  : atomic<u32>;
@group(0) @binding(3) var<uniform>             view    : vec4<f32>;

@compute @workgroup_size(256)
fn cull_polys(@builtin(global_invocation_id) gid : vec3<u32>) {
  let i = gid.x;
  if (i >= arrayLength(&polys)) { return; }
  let b = polys[i].bounds;
  // One bounding-box test per polygon, not per triangle.
  let visible = !(b.z < view.x || b.x > view.z || b.w < view.y || b.y > view.w);
  if (visible) { draws[atomicAdd(&draw_n, 1u)] = i; }
}
```

## Parameter reference

| Value | Setting here | Guidance |
| --- | --- | --- |
| Cache key | polygon id + version | Never the geometry itself; hashing a ring costs more than the lookup saves. |
| Worker count | 2–4 | Triangulation is CPU-bound; more workers than physical cores adds scheduling noise, not throughput. |
| Vertex format | tile-local `f32` residuals | The origin subtraction from [coordinate precision](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/coordinate-precision-and-projection-on-the-gpu/) happens before triangulation, not after. |
| Index width | `u32` | `u16` caps a polygon at 65 535 vertices, which real coastlines exceed. |
| Cull granularity | per polygon | One bounding-box test per polygon beats one per triangle by the triangle count. |

<figure>
<svg viewBox="0 0 875 336" role="img" aria-labelledby="tri-cost-t tri-cost-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="tri-cost-t">Triangulating a complex polygon, by where it runs</title>
  <desc id="tri-cost-d">A bar chart in milliseconds of the cost of triangulating a coastline polygon with about 24 000 vertices. Running on the main thread costs about 41 milliseconds, which drops two and a half frames. Running in a worker costs the same 41 milliseconds of CPU time but none of it on the main thread, so the frame budget is untouched. Reading a pre-triangulated result from the server costs about 2 milliseconds, which is the buffer upload and nothing else.</desc>
  <defs>
    <marker id="tri-cost-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="875" height="336" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">TRIANGULATING 24 K VERTICES · ms</text>
  <line x1="362" y1="40" x2="362" y2="248" stroke="var(--coral)" stroke-width="1.8" stroke-dasharray="5 4"/>
  <text x="362" y="32" text-anchor="middle" font-size="10.5" fill="currentColor" opacity="0.85">frame budget</text>
  <rect x="126.0" y="58" width="583.1" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="24" y="76" font-size="11.5" font-weight="700" fill="currentColor">Main thread</text>
  <text x="719" y="83" font-size="11" fill="currentColor" opacity="0.9">41 ms — drops frames</text>
  <rect x="126.0" y="126" width="583.1" height="42" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="24" y="144" font-size="11.5" font-weight="700" fill="currentColor">In a worker</text>
  <text x="719" y="151" font-size="11" fill="currentColor" opacity="0.9">41 ms, off the frame path</text>
  <rect x="126.0" y="194" width="28.4" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="212" font-size="11.5" font-weight="700" fill="currentColor">Server-side</text>
  <text x="164" y="219" font-size="11" fill="currentColor" opacity="0.9">2 ms — upload only</text>
  <line x1="126" y1="256" x2="766" y2="256" stroke="currentColor" stroke-width="1.2" opacity="0.5"/>
  <text x="126" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">0</text>
  <text x="254" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">9</text>
  <text x="382" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">18</text>
  <text x="510" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">27</text>
  <text x="638" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">36</text>
  <text x="766" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">45 ms</text>
  <rect x="126" y="295" width="11" height="11" rx="2" fill="var(--coral-soft)" stroke="var(--coral)"/>
  <text x="143" y="304" font-size="10" fill="currentColor" opacity="0.85">blocks the frame</text>
  <rect x="253" y="295" width="11" height="11" rx="2" fill="var(--gold-soft)" stroke="var(--gold)"/>
  <text x="270" y="304" font-size="10" fill="currentColor" opacity="0.85">same work, no stall</text>
  <rect x="392" y="295" width="11" height="11" rx="2" fill="var(--moss-soft)" stroke="var(--moss)"/>
  <text x="409" y="304" font-size="10" fill="currentColor" opacity="0.85">upload only</text>
  <text x="24" y="330" font-size="10.5" fill="currentColor" opacity="0.78">Modelled proportions; the ratio between the first two is exact, since it is the same computation.</text>
</svg>
<figcaption>The middle bar is the same work as the first and costs nothing visible, which is the whole argument for the worker. The third bar is the same work done once for every client that will ever ask for that tile.</figcaption>
</figure>

## What the GPU should do instead

Triangulation being sequential does not mean the GPU has nothing to contribute to polygon work. Three things around it parallelise well and are worth moving.

**Bounding boxes.** Computing a per-polygon extent is a reduction over its vertices, which is a compute pass, and having the extents on the GPU is what makes per-polygon culling possible without a readback.

**Winding and orientation checks.** Determining whether a ring is clockwise is a signed-area sum — one multiply-add per edge, perfectly parallel — and getting orientation wrong is the most common cause of holes rendering as solid. Doing it on the GPU at load, and storing a flag, avoids repeating it.

**Simplification.** Reducing vertex count before triangulation makes the sequential part faster, and simplification itself parallelises reasonably well; that is the subject of [simplifying line geometry with a compute pass](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/simplifying-line-geometry-with-a-compute-pass/), and it applies to polygon rings equally.

The shape that emerges is a division of labour rather than a location: sequential topology on the CPU, parallel arithmetic on the GPU, and a cache in between so the sequential half runs once.

## Keeping the cache honest

A triangulation cache is only useful if its entries stay valid, and validity here has a narrower definition than it first appears.

A triangulation depends on the ring geometry and on nothing else. It does not depend on the camera, the zoom, the style, or the viewport — so none of those belong in the key. It does depend on the simplification tolerance, if simplification runs before triangulation, which means a pipeline that changes tolerance with zoom has one triangulation per polygon *per tolerance*, and the key has to say so.

That is the usual reason a cache underperforms: keying on polygon id alone while quietly re-simplifying at each zoom produces a stream of cache hits returning geometry simplified for a different zoom, which renders subtly wrong, or a stream of misses if the key does include zoom. The honest fix is to make tolerance discrete — a small set of levels rather than a continuous function of zoom — and put the level in the key. Four or five levels covers a full zoom range and gives each one a real hit rate.

Eviction is the other half. Triangulated output is larger than the source ring, so a cache with no bound grows with every polygon the user has ever panned past. A byte-budgeted least-recently-used cache is the right structure, sized against host memory rather than VRAM, and the eviction cost is genuinely low: a re-triangulation is tens of milliseconds in a worker, off the frame path, and only for polygons that have come back into view.

## Failure modes

- **Frame time spikes when a complex polygon enters the view.** Triangulation is happening on the main thread. Move it to a worker; the spike is the whole reason the boundary exists.
- **Holes render as solid fill.** Hole rings have the same winding as the outer ring. Ear clippers expect opposite windings; the check is a signed-area sum per ring.
- **A polygon flickers between frames.** The cache key includes something that changes per frame — a style value, or the camera. Key on identity and version only.
- **The index buffer overflows at 65 535.** `u16` indices on a polygon with more vertices than that. Coastlines and administrative boundaries routinely exceed it.
- **Triangulation output is subtly wrong near tile edges.** The origin subtraction happened after triangulation, so the ear clipper worked on full-magnitude coordinates and its area comparisons lost precision. Subtract first.

<figure>
<svg viewBox="0 0 553 276" role="img" aria-labelledby="tri-fail-t tri-fail-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="tri-fail-t">Triangulation failures and where they come from</title>
  <desc id="tri-fail-d">A table of four triangulation failures with cause and fix. Frame spikes when a complex polygon enters the view mean triangulation is running on the main thread. Holes rendering as solid fill mean the hole rings share the outer ring winding. A polygon flickering between frames means the cache key includes something that changes per frame. An index overflow past 65 535 means u16 indices on a polygon with more vertices than that.</desc>
  <defs>
    <marker id="tri-fail-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="553" height="276" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">TRIANGULATION FAILURE · CAUSE · FIX</text>
  <text x="266" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Cause</text>
  <text x="442" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Fix</text>
  <line x1="24" y1="70" x2="529" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">frame spikes on entry</text>
  <rect x="185" y="81" width="163" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="266" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">running on the main thread</text>
  <rect x="360" y="81" width="163" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="442" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">move to a worker</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">holes fill solid</text>
  <rect x="185" y="123" width="163" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="266" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">same winding as the outer</text>
  <rect x="360" y="123" width="163" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="442" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">signed-area check</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">polygon flickers</text>
  <rect x="185" y="165" width="163" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="266" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">cache key changes per frame</text>
  <rect x="360" y="165" width="163" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="442" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">key on id + version</text>
  <text x="24" y="227" font-size="11.5" font-weight="700" fill="currentColor">index overflow</text>
  <rect x="185" y="207" width="163" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="266" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">u16 indices</text>
  <rect x="360" y="207" width="163" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="442" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">use u32</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.78">Check winding once at load and store a flag — recomputing it per frame is pure waste.</text>
</svg>
<figcaption>The winding row is the one that produces the most confusing output, because a hole rendered as fill looks like a data problem rather than a topology one and gets reported against the source.</figcaption>
</figure>

## Backend / Python interop note

The strongest version of this pipeline moves triangulation off the client entirely. A tile server that triangulates once, caches the result, and ships vertices and indices removes the CPU cost from every client that ever requests that tile — which for a popular basemap is a very large multiplier.

```python
import numpy as np
from shapely.geometry import Polygon
import mapbox_earcut as earcut

def triangulate(poly: Polygon) -> tuple[np.ndarray, np.ndarray]:
    """Return interleaved f32 vertices and u32 indices for one polygon."""
    rings = [np.asarray(poly.exterior.coords)[:-1]]
    rings += [np.asarray(r.coords)[:-1] for r in poly.interiors]
    verts = np.concatenate(rings).astype(np.float32)
    ring_ends = np.cumsum([len(r) for r in rings]).astype(np.uint32)
    return verts, earcut.triangulate_float32(verts, ring_ends)
```

The output fits an Arrow schema naturally — a vertex column, an index column, and a per-polygon record of index start and count — which means it travels over the same [Arrow transport](https://www.spatialvisualization.org/framework-integration-backend-synchronization/python-to-gpu-streaming-with-arrow-geoparquet/) as everything else and lands in a GPU buffer with no client-side parse. It also compresses well, because indices into a spatially coherent vertex array are numerically close.

One further server-side benefit is worth naming: a triangulation computed once can be checked once. Degenerate rings, self-intersections and unclosed geometry all cause an ear clipper to produce garbage rather than an error, and catching them in a build pipeline where the failure can be logged against a feature id is far more useful than catching them in a browser where the only symptom is a polygon that renders as a spray of thin slivers.

The trade is tile size: triangulated output is larger than the ring representation it replaces, typically by around a third once indices are included. For a vector basemap served to many clients that is a good trade; for a one-off analysis layer downloaded once and viewed by one person, triangulating in a worker is simpler and the bytes are better spent elsewhere.

## Related

- [Geometry filtering with WGSL compute shaders](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/) — the topic this page belongs to.
- [Simplifying line geometry with a compute pass](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/simplifying-line-geometry-with-a-compute-pass/) — reducing vertices before the sequential step.
- [On-GPU viewport culling for vector tiles](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/on-gpu-viewport-culling-for-vector-tiles/) — what the per-polygon records feed.
- [Python to GPU streaming with Arrow and GeoParquet](https://www.spatialvisualization.org/framework-integration-backend-synchronization/python-to-gpu-streaming-with-arrow-geoparquet/) — the transport for server-side triangulation.
- [Coordinate precision and projection on the GPU](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/coordinate-precision-and-projection-on-the-gpu/) — why the origin subtraction comes first.
