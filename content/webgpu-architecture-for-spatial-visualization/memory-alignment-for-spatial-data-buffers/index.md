---
title: "Memory Alignment for Spatial Data Buffers"
description: "WGSL alignment and padding rules for WebGPU spatial buffers: struct stride math, structure-of-arrays point-cloud layouts, parity, and Python serialization."
slug: memory-alignment-for-spatial-data-buffers
type: guide
breadcrumb: "Memory Alignment"
datePublished: 2025-09-15
dateModified: 2026-06-26
---

# Memory Alignment for Spatial Data Buffers in WebGPU

A point cloud of forty million LiDAR returns, packed three floats to a point, looks like 480 MB of geometry. Upload it to a WebGPU storage buffer under the naive assumption that `vec3<f32>` occupies twelve contiguous bytes and the rasterizer reads garbage: every record after the first is shifted, coordinates fold into each other, and the validation layer may never complain because nothing about the buffer is technically illegal — it is just laid out for a memory model the GPU does not use. WebGPU replaces WebGL's driver-dependent padding heuristics with a deterministic, specification-defined layout derived from the WGSL type system, and that determinism is the whole point: get the alignment math right once and the same bytes are read identically across every conformant adapter. This reference covers the alignment and stride rules that govern uniform and storage buffers of spatial data, the structure-of-arrays layouts that keep dense geographic records dense, the layout parity required between a [compute pipeline](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) and the render pass that consumes its output, and the Python-side serialization that must produce byte-identical records before upload. It sits within the broader [WebGPU Architecture for Spatial Visualization](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/) section, which frames where buffer layout fits in the full device-to-canvas pipeline.

## Prerequisites

This reference assumes you are comfortable with the explicit WebGPU resource model and are debugging or designing a real spatial layout, not learning the API from scratch. Before working through it you should have:

1. A WebGPU device successfully acquired and validated — adapter selection, limit probing, and optional-feature negotiation are covered in [initializing WebGPU devices for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/). The alignment rules here are independent of which adapter you got, but the `maxStorageBufferBindingSize` and `maxBufferSize` limits that bound your buffers come from device negotiation.
2. A current implementation: Chrome/Edge 113+ on Windows/macOS/ChromeOS, or Chrome 121+ on Linux behind a flag; Safari 18+ (macOS Sequoia, iOS 18); Firefox 141+. Behaviour described here follows the stable W3C WebGPU and WGSL specifications, not vendor extensions. Where a target platform cannot supply a device at all, layout is moot — route through [fallback routing strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/) instead.
3. Working knowledge of WGSL scalar and vector types (`f32`, `u32`, `i32`, `vec2`/`vec3`/`vec4`, `mat4x4`) and the difference between `var<uniform>` and `var<storage>` address spaces, which carry different layout constraints.
4. Spatial data already in typed arrays or convertible to them: `Float32Array`/`Uint32Array` views over an `ArrayBuffer`, or a Python pipeline emitting `numpy` structured arrays, GeoParquet, or Arrow record batches that you control the schema of.

## WGSL alignment and stride reference

Every layout decision reduces to four rules from the WGSL specification: each type has an `AlignOf` and a `SizeOf`; a member's byte offset is rounded up to its alignment; a struct's own alignment is the largest alignment of its members; and a struct's size is its last member's end offset rounded up to the struct alignment. The `uniform` address space adds a stricter constraint — array element stride and the struct stride of array elements must be a multiple of 16 bytes — which is why uniform buffers waste more space than storage buffers for the same data. The table below is the working subset you need for spatial records.

| WGSL type | Align (bytes) | Size (bytes) | Spatial-layout note |
|---|---|---|---|
| `f32`, `u32`, `i32` | 4 | 4 | A single elevation, feature id, or LOD index. |
| `vec2<f32>` | 8 | 8 | A planar `(lon, lat)` or `(x, y)` pair — packs tightly. |
| `vec3<f32>` | 16 | 12 | A 3D position; **4 bytes of trailing pad** to the next 16. |
| `vec4<f32>` | 16 | 16 | A position+1, colour, or padded 3-vector — no waste. |
| `mat4x4<f32>` | 16 | 64 | One projection/view/model transform. |
| `array<T, N>` (storage) | align(T) | N × roundUp(align(T), size(T)) | Stride = element size rounded to its own align. |
| `array<T, N>` (uniform) | 16 | N × roundUp(16, size(T)) | Element stride **forced to a multiple of 16**. |
| `struct` | max member align | last offset + size, rounded to struct align | Stride padded; `array<Struct>` inherits the padded stride. |

The single rule that causes the most silent corruption is the `vec3<f32>` one: it is the only common spatial type whose size (12) is smaller than its alignment (16). Any host code that assumes a three-float position is twelve packed bytes will desynchronize from the GPU on the second element. The standard fixes are to promote it to `vec4<f32>` and carry a useful value (intensity, classification, timestamp) in the fourth lane, or to split the components across a structure-of-arrays layout where each axis is its own tightly packed `array<f32>`.

<figure>
<svg viewBox="0 0 1040 270" role="img" aria-labelledby="tile-title tile-desc" xmlns="http://www.w3.org/2000/svg" style="max-width:100%;height:auto;font-family:var(--font-sans,system-ui,sans-serif)">
  <title id="tile-title">Byte layout of the 32-byte SpatialTile WGSL struct</title>
  <desc id="tile-desc">A horizontal ruler from byte 0 to byte 32 divided into five cells matching the SpatialTile struct. min_coord (vec2 float) occupies bytes 0 to 7; max_coord occupies bytes 8 to 15; elevation_range occupies bytes 16 to 23; tile_level (u32) occupies bytes 24 to 27; and an explicit _padding u32, shaded as padding, occupies bytes 28 to 31. Dashed tick marks fall on the 16-byte alignment boundaries at byte 0, 16 and 32. The total element stride is 32 bytes and the struct alignment is 8.</desc>
  <defs>
    <pattern id="tile-pad" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
      <line x1="0" y1="0" x2="0" y2="8" stroke="#e0644d" stroke-width="2" stroke-opacity="0.5"></line>
    </pattern>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="1040" height="270" fill="var(--canvas,#fbf8f2)"/>
  <!-- 16-byte alignment boundaries -->
  <g stroke="currentColor" stroke-width="1.5" stroke-dasharray="4 4" opacity="0.55">
    <line x1="40" y1="44" x2="40" y2="208"></line>
    <line x1="520" y1="44" x2="520" y2="208"></line>
    <line x1="1000" y1="44" x2="1000" y2="208"></line>
  </g>
  <g font-size="11" fill="currentColor" opacity="0.75" text-anchor="middle">
    <text x="40" y="36" text-anchor="start">16-byte boundary</text>
    <text x="520" y="36">16-byte boundary</text>
    <text x="1000" y="36" text-anchor="end">16-byte boundary</text>
  </g>
  <!-- field cells -->
  <g stroke="currentColor" stroke-opacity="0.3">
    <rect x="40"  y="58" width="240" height="86" rx="6" fill="#156a73" fill-opacity="0.10"></rect>
    <rect x="280" y="58" width="240" height="86" rx="6" fill="#4b8b6a" fill-opacity="0.10"></rect>
    <rect x="520" y="58" width="240" height="86" rx="6" fill="#6a4a9c" fill-opacity="0.10"></rect>
    <rect x="760" y="58" width="120" height="86" rx="6" fill="#d99b27" fill-opacity="0.13"></rect>
    <rect x="880" y="58" width="120" height="86" rx="6" fill="#e0644d" fill-opacity="0.10"></rect>
    <rect x="880" y="58" width="120" height="86" rx="6" fill="url(#tile-pad)" stroke="none"></rect>
  </g>
  <!-- colour spine per field -->
  <g>
    <rect x="48"  y="66" width="4" height="70" rx="2" fill="#156a73"></rect>
    <rect x="288" y="66" width="4" height="70" rx="2" fill="#4b8b6a"></rect>
    <rect x="528" y="66" width="4" height="70" rx="2" fill="#6a4a9c"></rect>
    <rect x="768" y="66" width="4" height="70" rx="2" fill="#d99b27"></rect>
    <rect x="888" y="66" width="4" height="70" rx="2" fill="#e0644d"></rect>
  </g>
  <!-- field labels -->
  <g fill="currentColor" text-anchor="middle">
    <text x="162" y="92"  font-size="14" font-weight="600">min_coord</text>
    <text x="162" y="112" font-size="11.5" opacity="0.78">vec2&lt;f32&gt;</text>
    <text x="402" y="92"  font-size="14" font-weight="600">max_coord</text>
    <text x="402" y="112" font-size="11.5" opacity="0.78">vec2&lt;f32&gt;</text>
    <text x="642" y="92"  font-size="14" font-weight="600">elevation_range</text>
    <text x="642" y="112" font-size="11.5" opacity="0.78">vec2&lt;f32&gt;</text>
    <text x="820" y="92"  font-size="13" font-weight="600">tile_level</text>
    <text x="820" y="112" font-size="11.5" opacity="0.78">u32</text>
    <text x="940" y="92"  font-size="13" font-weight="600">_padding</text>
    <text x="940" y="112" font-size="11.5" opacity="0.78">u32 (pad)</text>
  </g>
  <!-- byte ruler -->
  <g stroke="currentColor" stroke-width="1.5" opacity="0.6">
    <line x1="40" y1="156" x2="1000" y2="156"></line>
    <line x1="40"   y1="156" x2="40"   y2="168"></line>
    <line x1="160"  y1="156" x2="160"  y2="164"></line>
    <line x1="280"  y1="156" x2="280"  y2="168"></line>
    <line x1="400"  y1="156" x2="400"  y2="164"></line>
    <line x1="520"  y1="156" x2="520"  y2="168"></line>
    <line x1="640"  y1="156" x2="640"  y2="164"></line>
    <line x1="760"  y1="156" x2="760"  y2="168"></line>
    <line x1="880"  y1="156" x2="880"  y2="164"></line>
    <line x1="1000" y1="156" x2="1000" y2="168"></line>
  </g>
  <g font-size="11" fill="currentColor" opacity="0.85" text-anchor="middle">
    <text x="40"   y="184">0</text>
    <text x="280"  y="184">8</text>
    <text x="520"  y="184">16</text>
    <text x="760"  y="184">24</text>
    <text x="880"  y="184">28</text>
    <text x="1000" y="184">32</text>
  </g>
  <text x="520" y="206" font-size="10.5" fill="currentColor" opacity="0.6" text-anchor="middle">byte offset</text>
  <!-- stride bracket -->
  <g stroke="currentColor" stroke-width="1.5" opacity="0.7" fill="none">
    <path d="M40,234 L40,242 L1000,242 L1000,234"></path>
  </g>
  <text x="520" y="262" font-size="12.5" font-weight="600" fill="currentColor" text-anchor="middle">Total stride = 32 bytes &#160;&#183;&#160; AlignOf = 8 &#160;&#183;&#160; SizeOf = 32</text>
</svg>
</figure>

## Implementation walkthrough

### Step 1 — Lay out the struct with explicit offsets

<figure>
<svg viewBox="0 0 907 278" role="img" aria-labelledby="align-offsets-t align-offsets-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="align-offsets-t">The same four fields, declared in two orders</title>
  <desc id="align-offsets-d">Two byte strips share a ruler running from zero to forty-eight bytes. The upper strip declares position as a vec3 of f32 first, then elevation, then a vec2 uv pair and a u32 feature id: position occupies bytes zero to twelve, elevation drops into the trailing pad at twelve to sixteen, uv runs sixteen to twenty-four, the feature id twenty-four to twenty-eight, and four bytes of tail padding round the struct to a 32-byte stride. The lower strip declares elevation first: it takes bytes zero to four, twelve bytes of padding follow because vec3 must start on a sixteen-byte boundary, position runs sixteen to twenty-eight, four more padding bytes follow, uv runs thirty-two to forty, the feature id forty to forty-four, and four bytes of tail padding push the stride to forty-eight. Field order alone has cost fifty percent more memory.</desc>
  <defs>
    <marker id="align-offsets-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="907" height="278" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">BYTE OFFSET</text>
  <text x="110" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">0</text>
  <text x="174" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">4</text>
  <text x="238" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">8</text>
  <text x="302" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">12</text>
  <text x="366" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">16</text>
  <text x="430" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">20</text>
  <text x="494" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">24</text>
  <text x="558" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">28</text>
  <text x="622" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">32</text>
  <text x="686" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">36</text>
  <text x="750" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">40</text>
  <text x="814" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">44</text>
  <text x="878" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">48</text>
  <rect x="110" y="62" width="64" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="142" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">pos.x</text>
  <rect x="174" y="62" width="64" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="206" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">pos.y</text>
  <rect x="238" y="62" width="64" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="270" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">pos.z</text>
  <rect x="302" y="62" width="64" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="334" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">elev</text>
  <rect x="366" y="62" width="64" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="398" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">uv.x</text>
  <rect x="430" y="62" width="64" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="462" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">uv.y</text>
  <rect x="494" y="62" width="64" height="52" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="526" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">f_id</text>
  <rect x="558" y="62" width="64" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="590" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">pad</text>
  <text x="24" y="80" font-size="12" font-weight="700" fill="currentColor">Ordered</text>
  <text x="24" y="97" font-size="10.5" fill="currentColor" opacity="0.8">32 B stride</text>
  <text x="110" y="138" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">elevation slots into the vec3 trailing pad — it costs nothing</text>
  <rect x="110" y="172" width="64" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="142" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">elev</text>
  <rect x="174" y="172" width="192" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="270" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">pad 12 B</text>
  <rect x="366" y="172" width="64" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="398" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">pos.x</text>
  <rect x="430" y="172" width="64" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="462" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">pos.y</text>
  <rect x="494" y="172" width="64" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="526" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">pos.z</text>
  <rect x="558" y="172" width="64" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="590" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">pad</text>
  <rect x="622" y="172" width="64" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="654" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">uv.x</text>
  <rect x="686" y="172" width="64" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="718" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">uv.y</text>
  <rect x="750" y="172" width="64" height="52" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="782" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">f_id</text>
  <rect x="814" y="172" width="64" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="846" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">pad</text>
  <text x="24" y="190" font-size="12" font-weight="700" fill="currentColor">Naive</text>
  <text x="24" y="207" font-size="10.5" fill="currentColor" opacity="0.8">48 B stride</text>
  <text x="110" y="248" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">a scalar declared before a vec3 forces 12 bytes of alignment padding</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.75">Write the offsets down as constants and derive both the WGSL struct and the host-side packer from them.</text>
</svg>
<figcaption>Declaration order is a memory decision. Putting the scalar after the vector lets it occupy padding the alignment rule was going to reserve anyway; putting it first buys twelve bytes of nothing on every vertex in the buffer.</figcaption>
</figure>

Start from the data, not the shader. A tile-index record needs two corners, an elevation range, and a level. Written as a WGSL struct with the byte offsets computed by hand, the padding requirement becomes visible rather than implicit.

```wgsl
struct SpatialTile {
    // Three vec2<f32> pairs pack contiguously at 8-byte alignment.
    min_coord:       vec2<f32>, // offset  0, size 8
    max_coord:       vec2<f32>, // offset  8, size 8
    elevation_range: vec2<f32>, // offset 16, size 8
    tile_level:      u32,       // offset 24, size 4
    // Explicit pad makes the 32-byte stride a deliberate choice, not an
    // accident the compiler inserts where you cannot see it.
    _padding:        u32,       // offset 28, size 4
};                              // AlignOf = 8, SizeOf = 32

@group(0) @binding(0) var<storage, read> tiles: array<SpatialTile>;
```

The struct's alignment is 8 (the largest member alignment, from the `vec2<f32>`s), and its size rounds to 32. Because every member offset is already a multiple of its own alignment, the compiler inserts nothing implicitly — what you see is the exact stride. That property is what lets the Python and TypeScript sides reproduce the layout without guessing.

### Step 2 — Size and create the buffer from the stride, not a literal

Never hard-code a byte count. Derive the buffer size from the element stride and the record count so a later field change cannot silently desynchronize the allocation.

```typescript
const TILE_STRIDE = 32;             // bytes per SpatialTile, matches WGSL SizeOf
const tileCount = tiles.length;

const tileBuffer = device.createBuffer({
  // Storage stride need only respect the struct's own alignment (8 here),
  // so 32 is already valid without rounding to 16.
  size: TILE_STRIDE * tileCount,
  usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
});
```

For a `var<uniform>` block the calculation differs: array element stride is forced to a multiple of 16, so a 32-byte struct is already conformant but a 24-byte one would be padded to 32 by the rules above. When in doubt, compute `roundUp(16, sizeof)` for uniform arrays and `roundUp(alignof, sizeof)` for storage arrays.

### Step 3 — Pack the typed array against the same offsets

On the JavaScript side, write into a single `ArrayBuffer` using a `DataView` (or strided typed-array views) at exactly the offsets the WGSL struct declares. A `DataView` makes the offsets explicit and lets you pin little-endian order defensively.

```typescript
function packTiles(records: TileRecord[]): ArrayBuffer {
  const buffer = new ArrayBuffer(TILE_STRIDE * records.length);
  const view = new DataView(buffer);
  records.forEach((r, i) => {
    const base = i * TILE_STRIDE;
    view.setFloat32(base + 0,  r.minX,   true); // little-endian
    view.setFloat32(base + 4,  r.minY,   true);
    view.setFloat32(base + 8,  r.maxX,   true);
    view.setFloat32(base + 12, r.maxY,   true);
    view.setFloat32(base + 16, r.minZ,   true);
    view.setFloat32(base + 20, r.maxZ,   true);
    view.setUint32 (base + 24, r.level,  true);
    // bytes 28-31 left zero — the explicit _padding lane.
  });
  return buffer;
}

device.queue.writeBuffer(tileBuffer, 0, packTiles(records));
```

### Step 4 — Choose structure-of-arrays for large point clouds

For uniform per-record structs the array-of-structures layout above is fine. For million-point clouds where the bottleneck is vertex-fetch bandwidth, a structure-of-arrays (SoA) layout is almost always faster: store every X in one tightly packed `array<f32>`, every Y in another, and so on. Each array is dense (no per-element padding, because `f32` size equals its alignment), and a compute or vertex shader reading only the coordinates it needs touches fewer cache lines.

```wgsl
// SoA: each attribute is its own dense buffer, indexed by point id.
@group(0) @binding(0) var<storage, read> xs:         array<f32>;
@group(0) @binding(1) var<storage, read> ys:         array<f32>;
@group(0) @binding(2) var<storage, read> zs:         array<f32>;
@group(0) @binding(3) var<storage, read> intensity:  array<u32>;

@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
    let p = vec3<f32>(xs[i], ys[i], zs[i]);
    // ...apply transform; intensity sampled only in the fragment stage.
    return vec4<f32>(p, 1.0);
}
```

The trade-off is binding-slot pressure (each attribute consumes a `@binding`) against bandwidth: a heatmap pass that needs only `xs`/`ys` never pages in `zs` or `intensity`, which array-of-structures cannot avoid because the fields are interleaved within each cache line.

### Step 5 — Keep compute and render layouts identical

When a compute pass transforms geometry that a later render pass draws, both stages must agree on the struct byte-for-byte. The struct definition belongs in a shared WGSL module imported by both pipelines, and the buffer is created once with both usage flags. Detail on when to split work across the two pipeline kinds lives in the [compute vs render pipeline fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) reference; the alignment-specific rule is simply that a divergent field order or pad between the two modules produces either a `GPUValidationError` at bind-group creation or, worse, silent misreads.

```typescript
const transformed = device.createBuffer({
  size: TILE_STRIDE * tileCount,
  // One buffer, both stages: the compute pass writes, the render pass reads.
  usage:
    GPUBufferUsage.STORAGE |
    GPUBufferUsage.VERTEX  |
    GPUBufferUsage.COPY_SRC,
});
```

## Memory and performance implications

<figure>
<svg viewBox="0 0 872 336" role="img" aria-labelledby="align-vram-t align-vram-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="align-vram-t">What a layout choice costs across forty million points</title>
  <desc id="align-vram-d">A bar chart in mebibytes showing resident video memory for a forty million point cloud under three layouts. An array of vec3 f32 uses a sixteen byte stride: 480 mebibytes of coordinate payload plus 160 mebibytes of pure padding, 640 in total. A structure-of-arrays layout holding three separate f32 arrays uses twelve bytes per point with no padding, 480 mebibytes. Dropping elevation entirely and storing an array of vec2 f32 uses eight bytes per point, 320 mebibytes. A dashed marker at 512 mebibytes marks a common integrated-GPU budget: only the last two layouts fit under it.</desc>
  <defs>
    <marker id="align-vram-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="872" height="336" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">FORTY MILLION POINTS · RESIDENT MiB</text>
  <line x1="597" y1="40" x2="597" y2="248" stroke="var(--coral)" stroke-width="1.8" stroke-dasharray="5 4"/>
  <text x="597" y="32" text-anchor="middle" font-size="10.5" fill="currentColor" opacity="0.85">integrated GPU budget</text>
  <rect x="142.0" y="58" width="426.7" height="42" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <rect x="568.7" y="58" width="142.2" height="42" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="24" y="76" font-size="11.5" font-weight="700" fill="currentColor">vec3 f32 array</text>
  <text x="24" y="92" font-size="11.5" font-weight="700" fill="currentColor">16 B stride</text>
  <text x="721" y="83" font-size="11" fill="currentColor" opacity="0.9">640 MiB</text>
  <rect x="142.0" y="126" width="426.7" height="42" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="24" y="144" font-size="11.5" font-weight="700" fill="currentColor">3 × f32 arrays</text>
  <text x="24" y="160" font-size="11.5" font-weight="700" fill="currentColor">12 B stride</text>
  <text x="579" y="151" font-size="11" fill="currentColor" opacity="0.9">480 MiB</text>
  <rect x="142.0" y="194" width="284.4" height="42" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="24" y="212" font-size="11.5" font-weight="700" fill="currentColor">vec2 f32 array</text>
  <text x="24" y="228" font-size="11.5" font-weight="700" fill="currentColor">8 B stride</text>
  <text x="436" y="219" font-size="11" fill="currentColor" opacity="0.9">320 MiB</text>
  <line x1="142" y1="256" x2="782" y2="256" stroke="currentColor" stroke-width="1.2" opacity="0.5"/>
  <text x="142" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">0</text>
  <text x="249" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">120</text>
  <text x="355" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">240</text>
  <text x="462" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">360</text>
  <text x="569" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">480</text>
  <text x="675" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">600</text>
  <text x="782" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">720 MiB</text>
  <rect x="142" y="295" width="11" height="11" rx="2" fill="var(--teal-soft)" stroke="var(--teal)"/>
  <text x="159" y="304" font-size="10" fill="currentColor" opacity="0.85">coordinate payload</text>
  <rect x="279" y="295" width="11" height="11" rx="2" fill="var(--gold-soft)" stroke="var(--gold)"/>
  <text x="296" y="304" font-size="10" fill="currentColor" opacity="0.85">alignment padding</text>
  <text x="24" y="330" font-size="10.5" fill="currentColor" opacity="0.78">Structure-of-arrays also reads better: one workgroup streams one attribute contiguously.</text>
</svg>
<figcaption>The padding bar is the whole argument. A hundred and sixty mebibytes buys nothing — no extra precision, no extra attribute — and it is the difference between fitting inside a modest VRAM budget and not.</figcaption>
</figure>

Alignment is not only a correctness rule; it sets the VRAM cost and the bandwidth ceiling of a spatial application. The decisive number is how many useful bytes survive per record after padding.

- **The `vec3` tax.** Storing `(lon, lat, elevation)` as a `vec3<f32>` in an array consumes 16 bytes per point but carries only 12 of payload — a 33% inflation. Across forty million points that is 160 MB of VRAM spent on padding alone. Promoting to `vec4<f32>` and filling the fourth lane with intensity or classification recovers the waste as data; SoA eliminates it entirely.
- **Uniform vs storage cost.** The uniform address space rounds array element stride up to 16 bytes, so an `array<f32>` in a uniform block costs 16 bytes per element — four times the storage-buffer cost. Per-frame transform blocks belong in uniforms (small, frequently updated); bulk geometry belongs in storage buffers where the dense stride applies. The narrower task of laying out that per-frame transform block is covered in [structuring uniform buffers for coordinate alignment](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/structuring-uniform-buffers-for-coordinate-alignment/).
- **Cache-line coalescing.** GPUs fetch memory in 32- or 64-byte lines. A 16-byte-aligned, densely packed struct lets adjacent invocations read adjacent records without straddling lines; a misaligned or sparsely padded layout forces partial reads and inflates effective bandwidth. In point-cloud streaming, packing attributes into aligned structs (or dense SoA arrays) typically cuts vertex-fetch latency by 15–30% over tightly packed but unaligned layouts.
- **Transfer cost.** `queue.writeBuffer()` copies host bytes verbatim — there is no host-side repack on the GPU. If the host array is already in GPU layout (the goal of the serialization section below), upload is a straight memcpy; if it is not, you pay a CPU pass to repack before every upload, which dominates the cost for streaming workloads.
- **Workgroup sizing.** A compute pass that initializes or transforms these buffers should size its workgroup to a multiple of the hardware subgroup width (commonly 32 or 64) so that aligned, coalesced reads map onto full waves. Dispatch `ceil(tileCount / workgroupSize)` workgroups and bounds-check the tail invocation against the record count.

## Failure modes and diagnostics

- **`GPUValidationError` at `createBindGroup` / `createComputePipeline`.** The struct declared in the shader disagrees with the binding's expectations — a wrong field order, a missing pad, or a buffer too small for the declared array. Wrap resource creation in `device.pushErrorScope('validation')` … `await device.popErrorScope()` during development so the message names the offending binding. This is the *good* failure: it catches layout bugs before any draw.
- **Silent coordinate drift (no error).** The most dangerous mode. Host offsets and WGSL offsets diverge — typically the `vec3` pad omitted on the host, or a `u32` written where the struct expects padding. Nothing is illegal, so no error fires; the symptom is geometry that shifts progressively along the array. Detect it by reading the buffer back: stage into a `MAP_READ | COPY_DST` buffer with `copyBufferToBuffer`, `await buffer.mapAsync(GPUMapMode.READ)`, and compare the mapped bytes against the expected offsets of a known record.
- **`GPUOutOfMemoryError` on allocation.** A padded layout pushed a large tile or point buffer past `maxStorageBufferBindingSize` or `maxBufferSize`. Recover by switching to a denser layout (SoA or `vec4` packing), splitting the buffer across multiple bindings, or shedding resolution. Probe the limits during [device initialization](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/) rather than discovering them at allocation time.
- **Device lost during a long upload.** A driver reset or GPU reclamation rejects the `device.lost` promise mid-stream. Treat it as recoverable: rebuild the device and re-upload from the host arrays, which is cheap precisely because they are already in GPU layout.

A durable guard against the silent-drift mode is a single canonical schema shared across WGSL, TypeScript, and the backend, plus a CI check that parses the WGSL source for declared offsets and compares them against the backend `dtype` and the TypeScript packer. An assertion as small as the one below catches the common stride mistakes before they reach the rasterizer.

```typescript
console.assert(
  TILE_STRIDE % 8 === 0,                 // struct AlignOf for SpatialTile
  'Tile stride violates struct alignment',
);
console.assert(
  tileBuffer.size === TILE_STRIDE * tileCount,
  'Buffer size desynchronized from record count',
);
```

## Backend serialization parity

Python backends emitting spatial arrays must produce bytes that match the WGSL layout exactly, because `queue.writeBuffer()` performs no translation. NumPy's default contiguous layout does not insert the WGSL pad, so declare a structured `dtype` whose fields mirror the struct offset-for-offset and verify `itemsize` equals the WGSL `SizeOf` before upload.

```python
import numpy as np

# Mirror of the WGSL SpatialTile: vec2f, vec2f, vec2f, u32, u32(pad) = 32 bytes.
tile_dtype = np.dtype([
    ("min_coord",       "<f4", (2,)),  # offset  0  (little-endian f32)
    ("max_coord",       "<f4", (2,)),  # offset  8
    ("elevation_range", "<f4", (2,)),  # offset 16
    ("tile_level",      "<u4"),        # offset 24
    ("_padding",        "<u4"),        # offset 28 -> stride 32
])
assert tile_dtype.itemsize == 32, "dtype stride must equal WGSL SizeOf"

tiles = np.zeros(1_000_000, dtype=tile_dtype)
# ...populate from GeoParquet / Arrow record batches...
gpu_bytes = tiles.tobytes()  # straight memcpy target for queue.writeBuffer()
```

The explicit `<f4`/`<u4` little-endian codes are defensive: every current WebGPU target is little-endian, but pinning byte order removes one variable from cross-platform GIS pipelines that may pre-serialize on heterogeneous workers. When the source is GeoParquet or an Arrow `RecordBatch`, align the Arrow schema's field order and types to this `dtype` so the conversion is a zero-copy view rather than a column-by-column repack — the same byte-parity discipline that lets the GPU read the upload without a host-side rebuild.

## Continue in this section

- **[Structuring uniform buffers for coordinate alignment](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/structuring-uniform-buffers-for-coordinate-alignment/)** — the per-frame transform block: `mat4x4<f32>` layout, dynamic-offset ring buffers, `f32` precision and relative-to-center offsets, and the binding-overhead budget for interactive pan/zoom.
- **[Packing vec3 attributes without wasted padding](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/packing-vec3-attributes-without-wasted-padding/)** — why `vec3<f32>` rounds to 16 bytes and how to lay out lon/lat/elevation triplets so a point cloud does not silently grow by a third.

## Related

- [WebGPU compute vs render pipeline fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) — why compute and render stages must share a struct definition, and when to transform geometry in each.
- [Initializing WebGPU devices for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/) — probing the buffer-size and binding limits that bound these layouts.
- [Browser support and fallback routing strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/) — what to do where no conformant device exists to upload these buffers to.
- [Spatial compute shaders and geometry pipelines](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/) — the kernels that read and write the aligned buffers described here.
- [WebGPU framework integration and backend synchronization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/) — streaming aligned GeoParquet/Arrow data from a Python backend into deck.gl and Cesium.

Up: [WebGPU Architecture for Spatial Visualization](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/)
