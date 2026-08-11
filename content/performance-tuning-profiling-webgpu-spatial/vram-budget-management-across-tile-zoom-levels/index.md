---
title: "VRAM Budget Management Across Tile Zoom Levels"
description: "Cap WebGPU VRAM on a tiled map: estimate per-tile buffer cost, hold a working set, evict least-recently-used tiles, and pool buffers instead of reallocating."
slug: vram-budget-management-across-tile-zoom-levels
type: guide
breadcrumb: "VRAM Budget Management"
datePublished: 2026-07-14
dateModified: 2026-07-14
---

# VRAM Budget Management Across Tile Zoom Levels

A tiled basemap is a memory amplifier. Each web-map zoom level holds four times as many tiles as the level above it, and a single interaction — a pinch-zoom that crosses a level boundary, or a flick-pan across a dense metro — asks the renderer to make dozens of new tile buffers resident within one frame while the old level's buffers are still live. Left unmanaged, the GPU-side working set grows without bound: the device holds vertex, index, and attribute buffers for every tile the camera has ever touched, `createBuffer` latency creeps upward as the driver heap fills, and eventually a large allocation trips a `GPUDevice.lost` event mid-pan even though the tile data itself is only a few hundred megabytes. The work this area covers is putting a hard ceiling on that growth: estimating what one tile costs in VRAM, defining a working-set budget in bytes, evicting the least-recently-used tiles when the budget is exceeded, timing `GPUBuffer.destroy()` so it never races an in-flight pass, and recycling buffer allocations through a pool so the driver allocator never sees the churn.

This is one stage of [Performance Tuning & Profiling for WebGPU Spatial Pipelines](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/). Budgeting sits alongside profiling: you cannot cap what you have not measured, so the per-tile cost model here is calibrated against the same GPU timings you gather in [frame profiling with timestamp queries](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/frame-profiling-with-timestamp-queries/). The eviction and pooling machinery assumes buffers laid out to the stride rules in [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/), and it reuses the size-bucketed allocation idea proven for density grids in [spatial aggregation in GPU memory](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/). Two deeper guides finish the job: a runnable cache for the eviction policy, and a footprint calculator for the budget itself.

<figure class="diagram">
<svg viewBox="0 0 940 420" role="img" aria-labelledby="vbm-t vbm-d" xmlns="http://www.w3.org/2000/svg" style="max-width:920px;margin:1.5rem auto;display:block;font-family:inherit">
  <title id="vbm-t">From the zoom pyramid to a resident working set, LRU eviction, and a fixed VRAM budget ceiling</title>
  <desc id="vbm-d">A left-to-right pipeline in four stages. Stage one is the tile zoom pyramid: zoom level 4 holds a handful of tiles, zoom 5 holds four times as many, zoom 6 four times more again, so tile count multiplies by four per level. Stage two is the resident working set: only the tiles inside the viewport plus a one-tile prefetch ring are made resident as GPUBuffers in VRAM; distant pyramid tiles are never uploaded. Stage three is the least-recently-used list: resident tiles are ordered from most-recently-used at the head to least-recently-used at the tail, and when the budget is exceeded the tail tile is destroyed and its buffer returned to a pool. Stage four is the budget ceiling: a vertical VRAM bar shows used bytes filling toward a hard ceiling, with a low watermark where eviction stops and a high watermark where eviction starts; staying between the watermarks keeps the footprint bounded and predictable across zoom changes.</desc>
  <defs>
    <marker id="vbm-arr" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="940" height="420" fill="var(--canvas,#fbf8f2)"/>
  <!-- stage connectors -->
  <g stroke="currentColor" stroke-width="2" fill="none" marker-end="url(#vbm-arr)">
    <line x1="228" y1="210" x2="256" y2="210"/>
    <line x1="470" y1="210" x2="498" y2="210"/>
    <line x1="700" y1="210" x2="728" y2="210"/>
  </g>
  <!-- ============ Stage 1: zoom pyramid ============ -->
  <text x="120" y="30" text-anchor="middle" font-size="12.5" font-weight="600" fill="currentColor">zoom pyramid</text>
  <text x="120" y="46" text-anchor="middle" font-size="9.5" font-style="italic" fill="currentColor" opacity="0.75">×4 tiles per level</text>
  <g text-anchor="middle">
    <!-- z4 row -->
    <rect x="96" y="60" width="48" height="26" rx="3" fill="var(--teal,#156a73)" fill-opacity="0.14" stroke="var(--teal,#156a73)"/>
    <text x="120" y="77" font-size="10" fill="currentColor">z4</text>
    <!-- z5 row -->
    <rect x="72" y="98" width="30" height="26" rx="3" fill="var(--teal,#156a73)" fill-opacity="0.14" stroke="var(--teal,#156a73)"/>
    <rect x="105" y="98" width="30" height="26" rx="3" fill="var(--teal,#156a73)" fill-opacity="0.14" stroke="var(--teal,#156a73)"/>
    <rect x="138" y="98" width="30" height="26" rx="3" fill="var(--teal,#156a73)" fill-opacity="0.14" stroke="var(--teal,#156a73)"/>
    <text x="120" y="140" font-size="9.5" fill="currentColor" opacity="0.8">z5</text>
    <!-- z6 row -->
    <g fill="var(--teal,#156a73)" fill-opacity="0.14" stroke="var(--teal,#156a73)">
      <rect x="60"  y="156" width="20" height="24" rx="2"/>
      <rect x="83"  y="156" width="20" height="24" rx="2"/>
      <rect x="106" y="156" width="20" height="24" rx="2"/>
      <rect x="129" y="156" width="20" height="24" rx="2"/>
      <rect x="152" y="156" width="20" height="24" rx="2"/>
    </g>
    <text x="120" y="196" font-size="9.5" fill="currentColor" opacity="0.8">z6 — count balloons</text>
  </g>
  <!-- ============ Stage 2: resident working set ============ -->
  <text x="363" y="30" text-anchor="middle" font-size="12.5" font-weight="600" fill="currentColor">resident working set</text>
  <text x="363" y="46" text-anchor="middle" font-size="9.5" font-style="italic" fill="currentColor" opacity="0.75">viewport + prefetch ring</text>
  <!-- prefetch ring (dashed) -->
  <rect x="284" y="70" width="158" height="158" rx="6" fill="var(--gold,#d99b27)" fill-opacity="0.06" stroke="var(--gold,#d99b27)" stroke-dasharray="5 3"/>
  <text x="363" y="86" text-anchor="middle" font-size="8.5" font-style="italic" fill="currentColor" opacity="0.7">prefetch ring</text>
  <!-- viewport tiles (violet, resident) -->
  <g text-anchor="middle" fill="var(--violet,#6a4a9c)" fill-opacity="0.16" stroke="var(--violet,#6a4a9c)">
    <rect x="312" y="98"  width="44" height="44" rx="3"/>
    <rect x="360" y="98"  width="44" height="44" rx="3"/>
    <rect x="312" y="146" width="44" height="44" rx="3"/>
    <rect x="360" y="146" width="44" height="44" rx="3"/>
  </g>
  <text x="363" y="214" text-anchor="middle" font-size="9" fill="currentColor" opacity="0.85">GPUBuffers in VRAM</text>
  <!-- ============ Stage 3: LRU list ============ -->
  <text x="600" y="30" text-anchor="middle" font-size="12.5" font-weight="600" fill="currentColor">recency order</text>
  <text x="600" y="46" text-anchor="middle" font-size="9.5" font-style="italic" fill="currentColor" opacity="0.75">evict the tail</text>
  <g text-anchor="middle">
    <rect x="512" y="62"  width="176" height="24" rx="4" fill="var(--coral,#e0644d)" fill-opacity="0.10" stroke="var(--coral,#e0644d)"/>
    <text x="600" y="78" font-size="9.5" fill="currentColor">head — most recently used</text>
    <rect x="512" y="92"  width="176" height="22" rx="4" fill="var(--coral,#e0644d)" fill-opacity="0.10" stroke="var(--coral,#e0644d)" stroke-opacity="0.7"/>
    <text x="600" y="107" font-size="9" fill="currentColor" opacity="0.9">tile 5/16/11</text>
    <rect x="512" y="120" width="176" height="22" rx="4" fill="var(--coral,#e0644d)" fill-opacity="0.10" stroke="var(--coral,#e0644d)" stroke-opacity="0.55"/>
    <text x="600" y="135" font-size="9" fill="currentColor" opacity="0.9">tile 5/15/11</text>
    <rect x="512" y="148" width="176" height="22" rx="4" fill="var(--coral,#e0644d)" fill-opacity="0.10" stroke="var(--coral,#e0644d)" stroke-opacity="0.4"/>
    <text x="600" y="163" font-size="9" fill="currentColor" opacity="0.8">tile 5/14/10</text>
    <!-- tail to evict -->
    <rect x="512" y="178" width="176" height="26" rx="4" fill="var(--coral,#e0644d)" fill-opacity="0.22" stroke="var(--coral,#e0644d)" stroke-dasharray="4 3"/>
    <text x="600" y="195" font-size="9.5" font-weight="600" fill="currentColor">tail — LRU → destroy()</text>
  </g>
  <text x="600" y="222" text-anchor="middle" font-size="9" font-style="italic" fill="currentColor" opacity="0.78">buffer returned to pool</text>
  <!-- ============ Stage 4: budget ceiling ============ -->
  <text x="838" y="30" text-anchor="middle" font-size="12.5" font-weight="600" fill="currentColor">VRAM budget</text>
  <text x="838" y="46" text-anchor="middle" font-size="9.5" font-style="italic" fill="currentColor" opacity="0.75">hard ceiling</text>
  <!-- bar frame -->
  <rect x="800" y="62" width="76" height="150" rx="5" fill="currentColor" fill-opacity="0.03" stroke="currentColor" stroke-opacity="0.3"/>
  <!-- used fill (from bottom) -->
  <rect x="800" y="122" width="76" height="90" rx="5" fill="var(--teal,#156a73)" fill-opacity="0.20" stroke="var(--teal,#156a73)" stroke-opacity="0.5"/>
  <text x="838" y="172" text-anchor="middle" font-size="9" fill="currentColor">used</text>
  <!-- ceiling line -->
  <line x1="796" y1="62" x2="880" y2="62" stroke="var(--coral,#e0644d)" stroke-width="2"/>
  <text x="838" y="58" text-anchor="middle" font-size="8.5" font-weight="600" fill="var(--coral,#e0644d)">ceiling</text>
  <!-- high watermark -->
  <line x1="800" y1="98" x2="876" y2="98" stroke="var(--gold,#d99b27)" stroke-width="1.4" stroke-dasharray="4 3"/>
  <text x="884" y="101" font-size="8" fill="currentColor" opacity="0.8">high</text>
  <!-- low watermark -->
  <line x1="800" y1="140" x2="876" y2="140" stroke="var(--gold,#d99b27)" stroke-width="1.4" stroke-dasharray="4 3"/>
  <text x="884" y="143" font-size="8" fill="currentColor" opacity="0.8">low</text>
  <!-- ============ caption band ============ -->
  <rect x="20" y="250" width="900" height="150" rx="10" fill="currentColor" fill-opacity="0.02" stroke="currentColor" stroke-opacity="0.16" stroke-dasharray="5 4"/>
  <text x="470" y="272" text-anchor="middle" font-size="11" letter-spacing="0.6" fill="currentColor" opacity="0.7">WORKING-SET LOOP · MAKE RESIDENT ON DEMAND · EVICT LRU WHEN OVER HIGH WATERMARK · RECYCLE VIA POOL</text>
  <g text-anchor="middle" font-size="10" fill="currentColor" opacity="0.9">
    <text x="130" y="308" font-weight="600">1 · estimate</text>
    <text x="130" y="326">per-tile bytes ×</text>
    <text x="130" y="342">tiles-in-view</text>
    <text x="370" y="308" font-weight="600">2 · admit</text>
    <text x="370" y="326">upload only visible</text>
    <text x="370" y="342">+ ring; touch = MRU</text>
    <text x="610" y="308" font-weight="600">3 · evict</text>
    <text x="610" y="326">over high → destroy</text>
    <text x="610" y="342">tail until low</text>
    <text x="838" y="308" font-weight="600">4 · recycle</text>
    <text x="838" y="326">pool the freed</text>
    <text x="838" y="342">buffer, no realloc</text>
  </g>
  <text x="470" y="384" text-anchor="middle" font-size="9.5" font-style="italic" fill="currentColor" opacity="0.72">Footprint stays bounded by the ceiling regardless of how far the camera pans or zooms.</text>
</svg>
<figcaption>The tile pyramid multiplies visible tiles per zoom level; a working-set budget with LRU eviction and buffer pooling holds VRAM under a fixed ceiling.</figcaption>
</figure>

## Prerequisites

Before wiring a budget into a tiled renderer, you should have:

1. **A valid `GPUDevice`** whose `limits` you have already read — in particular `maxBufferSize` and `maxStorageBufferBindingSize`, which cap any single tile allocation. Adapter negotiation is covered in [WebGPU device initialization for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/).
2. **A stable tile identity.** Every tile needs a canonical key — the `z/x/y` triple is the natural one — so the cache can look a tile up, mark it recently used, and evict it. Two code paths that build the same tile must produce the same key or the cache double-allocates.
3. **A per-tile buffer layout with known strides.** The footprint model multiplies a tile's vertex, index, and attribute byte counts; those counts are only stable if the buffers are packed to fixed strides, which is the subject of [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/).
4. **A measured frame cost per tile.** A budget expressed only in bytes ignores the upload and draw time each resident tile adds; calibrate the byte ceiling against the GPU timings from [frame profiling with timestamp queries](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/frame-profiling-with-timestamp-queries/) so the working set fits the frame, not only the heap.
5. **A viewport-to-tiles function.** Given the camera centre, zoom, and canvas size you must be able to enumerate the tiles currently in view; that set is the floor the cache may never evict below.

## API and limits reference

The fields and limits below govern every buffer the tile cache holds and every eviction decision it makes. The device limits are the constraints that bite first when a deep zoom balloons the working set.

| Field / rule | Value | Why it matters for a tile budget |
| --- | --- | --- |
| `maxBufferSize` | ≥ 256 MiB (default) | Caps one tile's largest buffer. A single dense vector tile's vertex buffer must stay under this or `createBuffer` throws; split oversized tiles. |
| `maxStorageBufferBindingSize` | ≥ 128 MiB (default) | Caps a storage buffer bound in one bind group. A merged multi-tile buffer can approach it; request a higher limit or bind per tile. |
| `GPUBufferUsage` per tile | `VERTEX \| INDEX \| COPY_DST` | `COPY_DST` receives the upload; add `STORAGE` only if a compute pass reads the tile. Fewer usages let the driver place the buffer more freely. |
| `GPUBuffer.destroy()` | frees VRAM at call | The only way to release a tile's memory; must be called after the last submit that reads the buffer resolves, never during an in-flight pass. |
| `queue.onSubmittedWorkDone()` | `Promise<void>` | Resolves when queued work finishes; gate `destroy()` on it so eviction never races a draw reading the evicted tile. |
| `minStorageBufferOffsetAlignment` | 256 (default) | Sub-allocation offsets inside a pooled buffer must be a multiple; misalignment raises `GPUValidationError` at bind time. |
| Working-set ceiling | device-dependent | Not a WebGPU limit — a self-imposed byte budget, typically 40–60% of estimated VRAM, leaving headroom for textures and the swap chain. |
| High / low watermark | e.g. 0.9 / 0.7 of ceiling | Eviction starts at the high watermark and runs until the low one, so the cache does not thrash one tile at a time on every admit. |

These tables scroll horizontally on narrow viewports. For authoritative wording on buffer limits, usage flags, and the destroy lifecycle, consult the [W3C WebGPU specification](https://www.w3.org/TR/webgpu/) and the [`GPUBuffer.destroy()` reference on MDN](https://developer.mozilla.org/en-US/docs/Web/API/GPUBuffer/destroy).

## Implementation walkthrough

<figure>
<svg viewBox="0 0 840 472" role="img" aria-labelledby="vb-pyramid-t vb-pyramid-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="vb-pyramid-t">Resident bytes per zoom level for one viewport</title>
  <desc id="vb-pyramid-d">A bar chart in mebibytes showing what each zoom level contributes to resident video memory for one viewport of a vector basemap plus an overlay. Zoom 10 holds 6 tiles at 34 mebibytes, zoom 11 holds 12 tiles at 61, zoom 12 holds 20 tiles at 96, zoom 13 holds 36 tiles at 158, and zoom 14 holds 64 tiles at 271. A dashed marker at 512 mebibytes marks the budget; keeping five levels resident already commits 620 mebibytes and exceeds it.</desc>
  <defs>
    <marker id="vb-pyramid-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="840" height="472" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">RESIDENT MiB BY ZOOM LEVEL</text>
  <line x1="695" y1="40" x2="695" y2="384" stroke="var(--coral)" stroke-width="1.8" stroke-dasharray="5 4"/>
  <text x="695" y="32" text-anchor="middle" font-size="10.5" fill="currentColor" opacity="0.85">VRAM budget</text>
  <rect x="110.0" y="58" width="38.9" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="76" font-size="11.5" font-weight="700" fill="currentColor">Zoom 10</text>
  <text x="24" y="92" font-size="11.5" font-weight="700" fill="currentColor">6 tiles</text>
  <text x="159" y="83" font-size="11" fill="currentColor" opacity="0.9">34 MiB</text>
  <rect x="110.0" y="126" width="69.7" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="144" font-size="11.5" font-weight="700" fill="currentColor">Zoom 11</text>
  <text x="24" y="160" font-size="11.5" font-weight="700" fill="currentColor">12 tiles</text>
  <text x="190" y="151" font-size="11" fill="currentColor" opacity="0.9">61 MiB</text>
  <rect x="110.0" y="194" width="109.7" height="42" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="24" y="212" font-size="11.5" font-weight="700" fill="currentColor">Zoom 12</text>
  <text x="24" y="228" font-size="11.5" font-weight="700" fill="currentColor">20 tiles</text>
  <text x="230" y="219" font-size="11" fill="currentColor" opacity="0.9">96 MiB</text>
  <rect x="110.0" y="262" width="180.6" height="42" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="24" y="280" font-size="11.5" font-weight="700" fill="currentColor">Zoom 13</text>
  <text x="24" y="296" font-size="11.5" font-weight="700" fill="currentColor">36 tiles</text>
  <text x="301" y="287" font-size="11" fill="currentColor" opacity="0.9">158 MiB</text>
  <rect x="110.0" y="330" width="309.7" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="24" y="348" font-size="11.5" font-weight="700" fill="currentColor">Zoom 14</text>
  <text x="24" y="364" font-size="11.5" font-weight="700" fill="currentColor">64 tiles</text>
  <text x="430" y="355" font-size="11" fill="currentColor" opacity="0.9">271 MiB</text>
  <line x1="110" y1="392" x2="750" y2="392" stroke="currentColor" stroke-width="1.2" opacity="0.5"/>
  <text x="110" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">0</text>
  <text x="201" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">80</text>
  <text x="293" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">160</text>
  <text x="384" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">240</text>
  <text x="476" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">320</text>
  <text x="567" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">400</text>
  <text x="659" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">480</text>
  <text x="750" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">560 MiB</text>
  <rect x="110" y="431" width="11" height="11" rx="2" fill="var(--moss-soft)" stroke="var(--moss)"/>
  <text x="127" y="440" font-size="10" fill="currentColor" opacity="0.85">cheap to keep</text>
  <rect x="224" y="431" width="11" height="11" rx="2" fill="var(--teal-soft)" stroke="var(--teal)"/>
  <text x="241" y="440" font-size="10" fill="currentColor" opacity="0.85">worth keeping</text>
  <rect x="337" y="431" width="11" height="11" rx="2" fill="var(--gold-soft)" stroke="var(--gold)"/>
  <text x="354" y="440" font-size="10" fill="currentColor" opacity="0.85">keep one</text>
  <rect x="427" y="431" width="11" height="11" rx="2" fill="var(--coral-soft)" stroke="var(--coral)"/>
  <text x="444" y="440" font-size="10" fill="currentColor" opacity="0.85">evict first</text>
  <text x="24" y="466" font-size="10.5" fill="currentColor" opacity="0.78">Coarse levels are cheap insurance; the deepest level is where eviction has to happen.</text>
</svg>
<figcaption>The cost roughly doubles per level, so the deepest level resident dominates every shallower one combined. That is the argument for keeping the coarse levels — they are nearly free and they are what the map falls back to during a zoom-out.</figcaption>
</figure>

The budget is a loop wrapped around ordinary tile rendering: estimate the ceiling once, admit tiles on demand as the camera moves, mark each drawn tile as recently used, and when the resident total crosses the high watermark evict from the least-recently-used end until it drops below the low watermark. Freed buffers are recycled through a pool rather than destroyed and reallocated at pan cadence.

### Step 1 — Fix a byte ceiling and per-tile cost

The ceiling is a single number derived from the device, not a guess per frame. Estimate available VRAM conservatively, take a fraction of it for tiles, and precompute the byte cost of one tile from its buffer strides. Deriving the full per-zoom footprint from these primitives is the subject of [estimating VRAM footprint per zoom level](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/vram-budget-management-across-tile-zoom-levels/estimating-vram-footprint-per-zoom-level/); here we only need the ceiling and the single-tile cost.

```typescript
interface TileCost {
  vertexBytes: number;   // positions + attributes, aligned to their stride
  indexBytes: number;    // triangle or line indices
  uniformBytes: number;  // per-tile transform / style, 256-byte aligned
}

// One tile's resident footprint, rounded up to the allocation granularity so
// the estimate matches what the driver actually reserves.
function tileFootprint(c: TileCost, allocGranularity = 256): number {
  const align = (n: number) => Math.ceil(n / allocGranularity) * allocGranularity;
  return align(c.vertexBytes) + align(c.indexBytes) + align(c.uniformBytes);
}

// A conservative ceiling: a fraction of estimated VRAM, leaving headroom for
// textures, the swap chain, and driver overhead we cannot see from WebGPU.
function vramCeiling(estimatedVramBytes: number, tileFraction = 0.5): number {
  return Math.floor(estimatedVramBytes * tileFraction);
}
```

Rounding each buffer up to the allocation granularity is the spatial-data-specific correction: a tile whose index buffer is 300 bytes still consumes a full aligned block, and ignoring that undercounts a deep-zoom working set by tens of megabytes.

### Step 2 — Enumerate the resident working set

The floor of the budget is the set of tiles in view plus a prefetch ring one tile wide, so a pan does not stall waiting for uploads. This set may never be evicted; only tiles outside it are eviction candidates.

```typescript
interface TileId { z: number; x: number; y: number; }

const keyOf = (t: TileId): string => `${t.z}/${t.x}/${t.y}`;

// Tiles covering the viewport at the current zoom, expanded by a one-tile ring.
function workingSet(
  center: TileId,
  cols: number,     // viewport width in tiles, rounded up
  rows: number,     // viewport height in tiles, rounded up
  ring = 1,
): TileId[] {
  const out: TileId[] = [];
  const half = { x: Math.ceil(cols / 2), y: Math.ceil(rows / 2) };
  const span = 1 << center.z;   // tiles per axis at this zoom
  for (let dx = -half.x - ring; dx <= half.x + ring; dx++) {
    for (let dy = -half.y - ring; dy <= half.y + ring; dy++) {
      const x = center.x + dx;
      const y = center.y + dy;
      if (x < 0 || y < 0 || x >= span || y >= span) continue; // clamp to world bounds
      out.push({ z: center.z, x, y });
    }
  }
  return out;
}
```

Clamping to `1 << z` world bounds rather than wrapping is the map-specific choice: emitting a negative or out-of-range tile key admits a tile that will never draw, silently wasting a cache slot on every pan near the antimeridian or a pole.

### Step 3 — Admit tiles and mark recency

Every frame, ensure the working set is resident and touch each tile so the recency order reflects what the camera is actually looking at. Admission uploads a tile's buffers once; a subsequent touch is O(1) and only reorders the list. The full data structure — a map plus a doubly linked recency list — lives in [building an LRU VRAM cache for tile buffers](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/vram-budget-management-across-tile-zoom-levels/building-an-lru-vram-cache-for-tile-buffers/); this step shows the admit path.

```typescript
interface ResidentTile {
  buffers: { vertex: GPUBuffer; index: GPUBuffer; uniform: GPUBuffer };
  bytes: number;      // tileFootprint() for this tile
  lastUsed: number;   // monotonic tick, bumped on every touch
}

class WorkingSetCache {
  private resident = new Map<string, ResidentTile>();
  private residentBytes = 0;
  private tick = 0;

  constructor(private device: GPUDevice, private ceiling: number) {}

  // Make a tile resident if absent, and mark it most-recently-used either way.
  admit(id: TileId, build: () => ResidentTile): ResidentTile {
    const key = keyOf(id);
    let t = this.resident.get(key);
    if (!t) {
      t = build();                       // uploads buffers via writeBuffer
      this.resident.set(key, t);
      this.residentBytes += t.bytes;     // account before any eviction check
    }
    t.lastUsed = ++this.tick;            // touch: newest recency stamp
    return t;
  }
}
```

Accounting `residentBytes` at admit time — before the eviction check in Step 4 — is what keeps the ceiling honest: if you subtract on evict but forget to add on admit, the counter drifts and the budget silently stops binding.

### Step 4 — Evict least-recently-used past the high watermark

When the resident total crosses the high watermark, evict the oldest tiles that are not in the current working set until the total drops below the low watermark. Evicting to the low mark rather than to exactly the ceiling prevents thrashing, where a single admit forces a single evict every frame.

```typescript
class WorkingSetCache {
  // ... fields from Step 3 ...

  evictToBudget(protectedKeys: Set<string>, high = 0.9, low = 0.7): void {
    if (this.residentBytes <= this.ceiling * high) return;   // under pressure? do nothing
    const target = this.ceiling * low;

    // Oldest first, skipping the protected working set that must stay resident.
    const candidates = [...this.resident.entries()]
      .filter(([k]) => !protectedKeys.has(k))
      .sort((a, b) => a[1].lastUsed - b[1].lastUsed);

    for (const [key, t] of candidates) {
      if (this.residentBytes <= target) break;
      this.resident.delete(key);
      this.residentBytes -= t.bytes;
      // destroy() is deferred to Step 5, never called inline here.
      this.retire(t);
    }
  }

  private retire(_t: ResidentTile): void { /* Step 5 */ }
}
```

Filtering out the protected working set before sorting is the correctness guard: an aggressive low watermark could otherwise evict a tile the camera is currently drawing, producing a one-frame hole in the map exactly where the user is looking.

### Step 5 — Time destroy() and recycle the allocation

`GPUBuffer.destroy()` frees VRAM immediately, so calling it on a buffer a queued pass still reads is a use-after-free the validator reports as a destroyed-resource error. Defer destruction behind `queue.onSubmittedWorkDone()`, and rather than destroying at all, return the buffer to a size-bucketed pool so the next tile of the same size reuses it — the recycling pattern proven for density grids in [reducing GPU memory fragmentation during spatial aggregation](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/reducing-gpu-memory-fragmentation-during-spatial-aggregation/).

```typescript
class WorkingSetCache {
  private pool = new Map<number, GPUBuffer[]>();   // keyed by aligned byte size
  private pendingRetire: ResidentTile[] = [];

  private retire(t: ResidentTile): void {
    this.pendingRetire.push(t);   // hold until the GPU is done with it
  }

  // Call once per frame after submit: safe point to recycle evicted buffers.
  async reclaim(): Promise<void> {
    if (this.pendingRetire.length === 0) return;
    const batch = this.pendingRetire;
    this.pendingRetire = [];
    await this.device.queue.onSubmittedWorkDone();   // no pass still reads these
    for (const t of batch) {
      for (const buf of [t.buffers.vertex, t.buffers.index, t.buffers.uniform]) {
        const bucket = this.pool.get(buf.size) ?? [];
        bucket.push(buf);            // recycle instead of destroy()
        this.pool.set(buf.size, bucket);
      }
    }
  }

  // Reuse a pooled buffer of the right size, or allocate once if none free.
  private take(size: number, usage: GPUBufferUsageFlags): GPUBuffer {
    const bucket = this.pool.get(size);
    return bucket?.pop() ?? this.device.createBuffer({ size, usage });
  }
}
```

Gating reclamation on `onSubmittedWorkDone` is the timing that makes eviction safe: it guarantees no in-flight submission still references the buffer before it is either reused or destroyed, which is the difference between a smooth pan and an intermittent device loss.

## Memory and performance implications

The whole point of the budget is that VRAM scales with the viewport, not with the camera's history. A working set of the visible tiles plus a one-tile ring is roughly `(cols + 2)(rows + 2)` tiles regardless of zoom; at a 1600×1200 canvas over 256-pixel tiles that is about `9 × 7 = 63` tiles, so a 400 KiB tile costs about 25 MiB resident. Without eviction, a two-minute pan session across a city can touch several thousand tiles and hold every one, crossing 1 GiB and losing the device; with it, the footprint stays flat at that 25 MiB plus whatever slack the low watermark leaves. Because each web-map level holds four times the tiles of the one above, the danger is concentrated at zoom transitions: crossing from `z` to `z+1` momentarily wants both levels resident, so size the ceiling to hold at least the union of two adjacent levels' working sets or the transition frame will thrash.

The dominant runtime cost is upload, not eviction bookkeeping. Making a tile resident copies its vertex and index buffers across the bus with `writeBuffer`; at 400 KiB per tile and a dozen new tiles on a fast flick, that is several megabytes per frame competing with the render for bus bandwidth. Two levers control it: the prefetch ring amortizes the cost by admitting a tile a frame before it is needed, and buffer pooling removes the allocation half of the cost entirely, since `createBuffer` on a fresh allocation is materially slower than popping a recycled one off the pool. Recycling also keeps the driver heap from fragmenting across zoom levels, the failure the [fragmentation reference](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/reducing-gpu-memory-fragmentation-during-spatial-aggregation/) covers in depth. Whether a given tile's draw actually fits the frame — as opposed to merely fitting the byte budget — is a question only measurement answers, which is why the ceiling should be calibrated against the pass durations from [frame profiling with timestamp queries](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/frame-profiling-with-timestamp-queries/).

The eviction policy's own cost is a sort over the resident set when the high watermark is crossed. At sixty-odd resident tiles that sort is negligible, but a naive re-sort every frame is wasteful; the doubly linked recency list in [building an LRU VRAM cache for tile buffers](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/vram-budget-management-across-tile-zoom-levels/building-an-lru-vram-cache-for-tile-buffers/) makes both touch and evict O(1) so the policy never shows up in a frame profile.

## Failure modes and diagnostics

<figure>
<svg viewBox="0 0 546 326" role="img" aria-labelledby="vb-evict-t vb-evict-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="vb-evict-t">Which tiles a distance-and-zoom eviction policy keeps</title>
  <desc id="vb-evict-d">A seven by five grid of tiles around a viewport. Six tiles inside the viewport are marked as pinned and never evicted. Ten tiles in the ring immediately around it are marked as kept, because a small pan will need them. The remaining nineteen tiles, further away, are marked as evictable and are released first when the budget is exceeded. Eviction proceeds outward from the viewport and, within a ring, from the deepest zoom level first.</desc>
  <defs>
    <marker id="vb-evict-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="546" height="326" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">EVICTION ORDER · OUTWARD FROM THE VIEWPORT</text>
  <rect x="24" y="46" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="68" y="46" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="112" y="46" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="156" y="46" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="200" y="46" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="244" y="46" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="288" y="46" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="24" y="90" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="68" y="90" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="112" y="90" width="44" height="44" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <rect x="156" y="90" width="44" height="44" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <rect x="200" y="90" width="44" height="44" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <rect x="244" y="90" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="288" y="90" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="24" y="134" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="68" y="134" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="112" y="134" width="44" height="44" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <rect x="156" y="134" width="44" height="44" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <rect x="200" y="134" width="44" height="44" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <rect x="244" y="134" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="288" y="134" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="24" y="178" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="68" y="178" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="112" y="178" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="156" y="178" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="200" y="178" width="44" height="44" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <rect x="244" y="178" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="288" y="178" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="24" y="222" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="68" y="222" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="112" y="222" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="156" y="222" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="200" y="222" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="244" y="222" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="288" y="222" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <text x="362" y="66" font-size="10.5" fill="currentColor" opacity="0.85">6 tiles pinned (visible)</text>
  <text x="362" y="88" font-size="10.5" fill="currentColor" opacity="0.85">10 tiles kept (one ring)</text>
  <text x="362" y="110" font-size="10.5" fill="currentColor" opacity="0.85">19 tiles evictable</text>
  <text x="362" y="132" font-size="10.5" fill="currentColor" opacity="0.85">within a ring: deepest zoom first</text>
  <rect x="24" y="287" width="11" height="11" rx="2" fill="var(--moss-soft)" stroke="var(--moss)"/>
  <text x="41" y="296" font-size="10" fill="currentColor" opacity="0.85">visible — pinned</text>
  <rect x="145" y="287" width="11" height="11" rx="2" fill="var(--teal-soft)" stroke="var(--teal)"/>
  <text x="162" y="296" font-size="10" fill="currentColor" opacity="0.85">one ring out — kept</text>
  <rect x="281" y="287" width="11" height="11" rx="2" fill="var(--None-soft)" stroke="var(--None)"/>
  <text x="298" y="296" font-size="10" fill="currentColor" opacity="0.85">evictable</text>
  <text x="24" y="316" font-size="10.5" fill="currentColor" opacity="0.78">Combine the two keys: distance first, then recency as the tiebreak inside a ring.</text>
</svg>
<figcaption>Distance from the viewport is a better eviction key than recency alone, because a tile that was used a second ago and is now four screens away will not be needed again before a tile that has never been used and is one pan away.</figcaption>
</figure>

- **Out of memory on a large tile allocation.** A dense vector tile whose vertex buffer exceeds `maxBufferSize`, or a resident set that crosses the ceiling because eviction never ran, makes `createBuffer` throw a range error or the driver reject the allocation. Detection: the throw is synchronous at `createBuffer`, or `residentBytes` climbs past the ceiling in your own accounting. Fix: split oversized tiles into multiple buffers, and run `evictToBudget` on every admit, not only on zoom change.
- **Device lost from a TDR watchdog.** Letting the working set grow unbounded eventually forces the driver to spill or fails a large allocation mid-pan, and an oversized upload or draw can trip the OS timeout-detection-and-recovery watchdog, invalidating every buffer and pipeline at once. Detection: `device.lost` resolves with a reason string. Fix: enforce the ceiling so the resident set never balloons, cap per-frame upload volume, and recreate the device and rebuild the pool through the [browser support fallback routing strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/).
- **Use-after-destroy on an evicted tile.** Calling `GPUBuffer.destroy()` inline in the eviction loop frees a buffer a still-queued render pass reads, and the validator reports a destroyed-resource error on the next submit. Detection: a `GPUValidationError` naming a destroyed buffer, often one frame after a fast pan. Fix: defer destruction behind `queue.onSubmittedWorkDone()` as in Step 5, and never destroy a tile still in the current working set.
- **Heap fragmentation from realloc churn.** Destroying and recreating differently sized tile buffers every zoom level leaves the driver heap pocked with gaps, so `createBuffer` latency climbs even though total free VRAM looks sufficient. Detection: rising allocation latency frame over frame with stable resident bytes. Fix: recycle through the size-bucketed pool instead of destroy/recreate, following [reducing GPU memory fragmentation during spatial aggregation](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/reducing-gpu-memory-fragmentation-during-spatial-aggregation/).
- **Eviction thrash at the ceiling.** Evicting to exactly the ceiling instead of down to a low watermark forces one evict per admit, destroying and reuploading the same border tiles every frame during a steady pan. Detection: a sawtooth in resident bytes and a spike in per-frame `writeBuffer` volume. Fix: evict to the low watermark so each eviction pass reclaims a batch, leaving slack before the next one triggers.
- **Silently wrong footprint from stride drift.** Estimating a tile's cost from logical vertex count rather than the aligned buffer stride undercounts VRAM, so the ceiling admits more tiles than fit. Detection: real VRAM use exceeds the accounted `residentBytes`. Fix: derive `tileFootprint` from the actual aligned strides per [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/), and round every buffer up to the allocation granularity.

## Continue in this section

- [Building an LRU VRAM Cache for Tile Buffers](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/vram-budget-management-across-tile-zoom-levels/building-an-lru-vram-cache-for-tile-buffers/) — a complete, runnable cache keyed by tile id that holds `GPUBuffer`s, tracks recency in O(1), and evicts and destroys the least-recently-used tile under watermark pressure.
- [Estimating VRAM Footprint Per Zoom Level](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/vram-budget-management-across-tile-zoom-levels/estimating-vram-footprint-per-zoom-level/) — the formulas and TypeScript that turn tiles-in-view and per-tile buffer sizes into an expected resident-bytes number for every zoom band.
- [Compressing Vertex Attributes to Halve Tile VRAM](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/vram-budget-management-across-tile-zoom-levels/compressing-vertex-attributes-to-halve-tile-vram/) — normalised integer formats that store more precision than the source carries, in a third of the bytes.

## Related

- [Performance Tuning & Profiling for WebGPU Spatial Pipelines](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/) — the wider set of profiling and tuning guides this budgeting work belongs to.
- [Frame Profiling with Timestamp Queries](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/frame-profiling-with-timestamp-queries/) — the GPU timings that calibrate the byte ceiling against the frame it must fit.
- [Reducing GPU Memory Fragmentation During Spatial Aggregation](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/reducing-gpu-memory-fragmentation-during-spatial-aggregation/) — the size-bucketed pool that recycles evicted tile buffers without fragmenting the heap.
- [Spatial Aggregation in GPU Memory](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/) — resolution-scaled VRAM budgeting for density grids, the sibling pattern to per-tile budgeting.
- [Memory Alignment for Spatial Data Buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) — the stride rules that make a per-tile footprint estimate match real VRAM use.

Up: [Performance Tuning & Profiling for WebGPU Spatial Pipelines](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/)
