---
title: "Geometry Filtering with WGSL Compute Shaders"
description: "Filter multi-million-feature spatial datasets on the GPU with WGSL compute shaders: SoA buffer layout, atomic stream compaction, predicates, and readback."
slug: geometry-filtering-with-wgsl-compute-shaders
type: guide
breadcrumb: "Geometry Filtering"
datePublished: 2025-09-19
dateModified: 2026-06-26
---

# Geometry Filtering with WGSL Compute Shaders

Picture a vector tile server that hands the browser a 4-million-feature road network and a viewport that changes every animation frame. The classic answer — walk an R-tree on the main thread, push the survivors into a typed array, and re-upload — collapses the moment the coordinate array exceeds the default `maxBufferSize` or the predicate has to combine a spatial bound with an attribute filter (road class, year built, traffic volume). CPU-side spatial indexing cannot hold a 16 ms frame budget at that scale, and the JavaScript thread that owns the index is the same thread that owns rendering. The work this page addresses is moving the entire filter — predicate evaluation *and* the compaction that turns a sparse pass/fail mask into a dense list of survivors — onto the GPU as a WGSL compute pass, so the survivors never leave VRAM before they are drawn or aggregated.

This is one stage of [Spatial Compute Shaders & Geometry Pipelines](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/). Filtering sits at the front of that flow: it ingests the raw uploaded geometry and emits a compacted index buffer that downstream passes consume. Because a compute pass is a distinct GPU program — not a fragment shader masquerading as one — the mental model here builds directly on the [compute versus render pipeline fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/), and it assumes you have already negotiated a `GPUDevice` during [WebGPU device initialization for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/).

<svg viewBox="0 0 812 392" role="img" aria-labelledby="gf-flow-t gf-flow-d" xmlns="http://www.w3.org/2000/svg" style="max-width:792px;margin:1.5rem auto;display:block;font-family:inherit">
  <title id="gf-flow-t">GPU geometry-filter data flow with no CPU round-trip</title>
  <desc id="gf-flow-d">Two Structure-of-Arrays input buffers — a bounds buffer of vec4 float32 extents and an attrs buffer of packed u32 flags — feed a single WGSL compute pass running at workgroup size 256. The pass evaluates a bounding-box overlap test and an attribute-bit test per primitive; survivors call atomicAdd on a count buffer to claim a unique slot and scatter their original index into a compacted valid_indices buffer. The compacted buffer branches with no CPU round-trip into a render pass that binds it as zero-copy vertex input and an aggregation pass for density grids and centroids; only the atomic count is optionally copied back to the CPU as a diagnostic.</desc>
  <defs>
    <marker id="gf-arr" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="812" height="392" fill="var(--canvas,#fbf8f2)"/>
  <!-- lane labels -->
  <text x="24" y="26" font-size="12" letter-spacing="1.5" fill="currentColor" opacity="0.6">INPUT · STRUCTURE-OF-ARRAYS</text>
  <text x="590" y="26" font-size="12" letter-spacing="1.5" fill="currentColor" opacity="0.6">COMPACTION STATE</text>
  <!-- connectors -->
  <g stroke="currentColor" stroke-width="2" fill="none" marker-end="url(#gf-arr)">
    <line x1="208" y1="92" x2="274" y2="112"/>
    <line x1="208" y1="168" x2="274" y2="152"/>
    <line x1="492" y1="104" x2="588" y2="78"/>
    <line x1="492" y1="174" x2="588" y2="174"/>
    <path d="M689 206 L689 234 L520 234 L520 270"/>
    <path d="M689 234 L722 234 L722 270"/>
  </g>
  <!-- diagnostic dashed branch -->
  <g stroke="currentColor" stroke-width="1.5" fill="none" stroke-dasharray="4 4" opacity="0.7" marker-end="url(#gf-arr)">
    <line x1="689" y1="58" x2="689" y2="40"/>
  </g>
  <text x="689" y="34" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.7" text-anchor="middle">optional: copy count → CPU (diagnostic only)</text>
  <!-- edge labels -->
  <g font-size="11" font-style="italic" fill="currentColor" opacity="0.78">
    <text x="540" y="64" text-anchor="middle">atomicAdd</text>
    <text x="540" y="76" text-anchor="middle">→ slot</text>
    <text x="540" y="156" text-anchor="middle">scatter</text>
    <text x="540" y="168" text-anchor="middle">index</text>
  </g>
  <!-- boxes -->
  <g stroke-width="2" text-anchor="middle">
    <!-- inputs (teal) -->
    <rect x="24" y="64" width="184" height="52" rx="9" fill="var(--teal,#156a73)" fill-opacity="0.12" stroke="var(--teal,#156a73)"/>
    <text x="116" y="86" font-size="13" font-weight="600" fill="currentColor">bounds</text>
    <text x="116" y="104" font-size="10.5" fill="currentColor" opacity="0.85" font-family="ui-monospace,Menlo,Consolas,monospace">array&lt;vec4&lt;f32&gt;&gt;</text>
    <rect x="24" y="140" width="184" height="52" rx="9" fill="var(--teal,#156a73)" fill-opacity="0.12" stroke="var(--teal,#156a73)"/>
    <text x="116" y="162" font-size="13" font-weight="600" fill="currentColor">attrs</text>
    <text x="116" y="180" font-size="10.5" fill="currentColor" opacity="0.85" font-family="ui-monospace,Menlo,Consolas,monospace">array&lt;u32&gt;</text>
    <text x="116" y="214" font-size="11" font-style="italic" fill="currentColor" opacity="0.7">16-byte stride · coalesced</text>
    <!-- compute (coral) -->
    <rect x="274" y="58" width="218" height="158" rx="10" fill="var(--coral,#e0644d)" fill-opacity="0.13" stroke="var(--coral,#e0644d)"/>
    <text x="383" y="82" font-size="13.5" font-weight="600" fill="currentColor">WGSL compute pass</text>
    <text x="383" y="100" font-size="10.5" fill="currentColor" opacity="0.85" font-family="ui-monospace,Menlo,Consolas,monospace">@workgroup_size(256)</text>
    <line x1="294" y1="110" x2="472" y2="110" stroke="currentColor" stroke-width="1" opacity="0.25"/>
    <g font-size="11" fill="currentColor" opacity="0.9">
      <text x="383" y="130">1 invocation / primitive</text>
      <text x="383" y="150">intersects = bbox overlap</text>
      <text x="383" y="170">attr_ok = attrs[i] &amp; MASK</text>
      <text x="383" y="194" font-weight="600" opacity="1">if (pass) → claim slot</text>
    </g>
    <!-- counter (gold) -->
    <rect x="590" y="58" width="198" height="52" rx="9" fill="var(--gold,#d99b27)" fill-opacity="0.14" stroke="var(--gold,#d99b27)"/>
    <text x="689" y="80" font-size="12.5" font-weight="600" fill="currentColor" font-family="ui-monospace,Menlo,Consolas,monospace">count: atomic&lt;u32&gt;</text>
    <text x="689" y="98" font-size="10.5" fill="currentColor" opacity="0.85">unique write slot</text>
    <!-- compacted (teal) -->
    <rect x="590" y="140" width="198" height="66" rx="9" fill="var(--teal,#156a73)" fill-opacity="0.12" stroke="var(--teal,#156a73)"/>
    <text x="689" y="166" font-size="13" font-weight="600" fill="currentColor">valid_indices</text>
    <text x="689" y="186" font-size="10.5" fill="currentColor" opacity="0.85" font-family="ui-monospace,Menlo,Consolas,monospace">array&lt;u32&gt; · compacted</text>
    <!-- outputs -->
    <text x="620" y="262" font-size="11" font-style="italic" fill="currentColor" opacity="0.78">no CPU round-trip — survivors stay in VRAM</text>
    <rect x="440" y="270" width="160" height="64" rx="9" fill="var(--violet,#6a4a9c)" fill-opacity="0.14" stroke="var(--violet,#6a4a9c)"/>
    <text x="520" y="298" font-size="12.5" font-weight="600" fill="currentColor">Render pass</text>
    <text x="520" y="316" font-size="10.5" fill="currentColor" opacity="0.85">vertex input · zero-copy</text>
    <rect x="644" y="270" width="156" height="64" rx="9" fill="var(--coral,#e0644d)" fill-opacity="0.13" stroke="var(--coral,#e0644d)"/>
    <text x="722" y="298" font-size="12.5" font-weight="600" fill="currentColor">Aggregation</text>
    <text x="722" y="316" font-size="10.5" fill="currentColor" opacity="0.85">density grid · centroids</text>
  </g>
</svg>

## Prerequisites

Before implementing the filter described below, confirm the following are in place:

1. **WebGPU device in hand.** A resolved `GPUDevice` and its `GPUQueue`, acquired with appropriate `requiredLimits`. Filtering large datasets routinely pushes `maxStorageBufferBindingSize` and `maxBufferSize`, both of which must be requested up front because the defaults (128 MiB and 256 MiB respectively) are conservative.
2. **Browser support.** Chrome/Edge 113+ on desktop ship WebGPU by default; Chrome on Android 121+ and Safari 18 (macOS/iOS 18) provide production-grade support. For everything else you need a graceful degradation path — wire this filter behind the [browser support and fallback routing strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/) so unsupported clients drop back to a CPU spatial index.
3. **A grasp of storage buffer alignment.** WGSL aligns `vec4<f32>` to 16 bytes and `u32` to 4 bytes; mismatched host-side packing silently corrupts predicate reads. The rules are covered in depth under [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/).
4. **Data format assumptions.** Geometry has been reduced to per-primitive axis-aligned bounding boxes (`min_x, min_y, max_x, max_y`) plus a packed `u32` attribute word, serialized as Structure-of-Arrays. Coarse bbox filtering is the first stage; exact tests (point-in-polygon, winding number) run on the survivors.

## API and alignment reference

The fields below are the ones that govern whether a filter pass is even constructible at GIS dataset sizes. Request the limits at device creation, then size every buffer against them.

<div style="overflow-x:auto">

| Field / descriptor | Where it lives | Default | Spatial-filter relevance |
| --- | --- | --- | --- |
| `maxBufferSize` | `GPUSupportedLimits` | 256 MiB | A 4 M-feature `vec4<f32>` bounds buffer is 64 MiB; the index buffer adds more. Request the ceiling. |
| `maxStorageBufferBindingSize` | `GPUSupportedLimits` | 128 MiB | Caps a single `var<storage>` binding. Split oversize datasets into chunked dispatches if exceeded. |
| `maxComputeInvocationsPerWorkgroup` | `GPUSupportedLimits` | 256 | Upper bound on `@workgroup_size` product. 256 is the safe portable value. |
| `maxComputeWorkgroupSizeX` | `GPUSupportedLimits` | 256 | Per-dimension cap on a 1-D filter dispatch. |
| `usage: STORAGE` | `GPUBufferDescriptor` | — | Required for read/write compute access to bounds, attrs, and the index buffer. |
| `usage: COPY_SRC` | `GPUBufferDescriptor` | — | Lets the atomic count buffer be copied to a `MAP_READ` staging buffer for readback. |
| `@align(16)` | WGSL attribute | type rule | Forces `vec4<f32>` storage elements onto 16-byte strides; coalesces loads into one transaction. |
| `atomic<u32>` | WGSL type | — | The compaction counter; guarantees a unique write slot per surviving primitive. |

</div>

WGSL storage buffers use runtime-sized arrays (`array<vec4<f32>>`), so the survivor count is read back rather than known at compile time. That single fact drives the architecture: you cannot pre-allocate an exactly-sized output, so you over-allocate the index buffer and track the real length in an atomic counter.

## Implementation walkthrough

### Step 1 — Lay out the data as Structure-of-Arrays

Serialize spatial data into Structure-of-Arrays (SoA) rather than Array-of-Structures so that one thread's read of `bounds[idx]` and its neighbour's read of `bounds[idx+1]` touch adjacent memory — the access pattern the GPU coalesces into a single transaction. Each primitive contributes one `vec4<f32>` of extents and one `u32` of packed attribute flags, held in separate buffers. Python backend teams producing these payloads should emit the coordinate columns tightly packed so a `Float32Array` view maps straight onto the GPU layout with no client-side reshaping.

```typescript
// Host-side: build the SoA payload and create storage buffers.
// boundsData holds [min_x, min_y, max_x, max_y] per primitive, contiguous.
const featureCount = boundsData.length / 4;

const boundsBuffer = device.createBuffer({
  size: boundsData.byteLength, // 16 bytes * featureCount, already 16-aligned
  usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
});
device.queue.writeBuffer(boundsBuffer, 0, boundsData);

const attrsBuffer = device.createBuffer({
  size: attrsData.byteLength, // 4 bytes * featureCount
  usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
});
device.queue.writeBuffer(attrsBuffer, 0, attrsData);
```

Keep `vec4<f32>` arrays on 16-byte strides — the buffer above is naturally aligned because each element is exactly 16 bytes. The instant you interleave a stray `f32` into the same struct you invite implicit padding that inflates VRAM and breaks index arithmetic; that is precisely why bounds and attributes live in separate bindings here.

### Step 2 — Allocate the compacted output and atomic counter

Because the survivor count is unknown until the pass runs, allocate the index buffer at the worst case (`featureCount` entries) and a separate four-byte buffer for the atomic counter. The counter buffer needs `COPY_SRC` so its value can be copied to a mappable staging buffer after the dispatch.

```typescript
const validIndices = device.createBuffer({
  size: featureCount * 4, // u32 per potential survivor, worst case = all pass
  usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
});

const countBuffer = device.createBuffer({
  size: 4, // single atomic<u32>
  usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
});

const filterUniform = device.createBuffer({
  size: 16, // vec4<f32> filter bbox: min_x, min_y, max_x, max_y
  usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
});
```

### Step 3 — Write the WGSL filter kernel

The kernel runs one invocation per primitive. Every thread evaluates the predicate — there is no early branch around the expensive work, which keeps execution uniform across the wavefront — and only the *write* is conditional. Survivors claim a unique slot with `atomicAdd`, which returns the pre-increment value and so doubles as a scatter address. This is stream compaction: a sparse pass/fail mask collapses into a dense prefix of survivor indices.

```wgsl
// Storage buffers use runtime-sized arrays; fixed lengths in a struct field
// would require compile-time constants, so each array is its own top-level binding.
@group(0) @binding(0) var<storage, read>       bounds: array<vec4<f32>>;
@group(0) @binding(1) var<storage, read>       attrs: array<u32>;
@group(0) @binding(2) var<storage, read_write> valid_indices: array<u32>;
@group(0) @binding(3) var<storage, read_write> count: atomic<u32>;
@group(0) @binding(4) var<uniform>             filter_bbox: vec4<f32>;

// Attribute mask: keep only features whose class bit is set.
const CLASS_MASK: u32 = 0x0000000fu;

@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    let idx = gid.x;
    if (idx >= arrayLength(&bounds)) { return; } // guard the tail workgroup

    let b = bounds[idx];                 // (min_x, min_y, max_x, max_y)
    let f = filter_bbox;                 // viewport extent

    // Axis-aligned overlap test: cheap, branch-free, evaluated by every thread.
    let intersects = (b.x <= f.z) && (b.z >= f.x) &&
                     (b.y <= f.w) && (b.w >= f.y);

    // Compound predicate: spatial bound AND an attribute bit, single pass.
    let attr_ok = (attrs[idx] & CLASS_MASK) != 0u;

    if (intersects && attr_ok) {
        let write_pos = atomicAdd(&count, 1u); // unique, monotonically-increasing slot
        valid_indices[write_pos] = idx;        // scatter the survivor's original index
    }
}
```

Combining the spatial and attribute predicates in one pass is the point: bit-packing categorical flags into a `u32` and testing them with `&` costs a single ALU op and avoids a second dispatch over the data. For predicates heavier than a bbox test — exact point-in-polygon, radial distance — this kernel is the coarse first stage and the survivors feed a precise second kernel. Atomic ordering across drivers follows the rules in the [WGSL Specification](https://www.w3.org/TR/WGSL/), so concurrent `atomicAdd` results are unique even under maximum contention.

<svg viewBox="0 0 720 300" role="img" aria-labelledby="gf-comp-t gf-comp-d" xmlns="http://www.w3.org/2000/svg" style="max-width:720px;margin:1.5rem auto;display:block;font-family:inherit">
  <title id="gf-comp-t">Atomic stream compaction: sparse pass/fail mask to dense survivor list</title>
  <desc id="gf-comp-d">Eight primitives indexed zero to seven each produce a pass-or-fail bit from the predicate: primitives 0, 2, 3 and 6 pass while 1, 4, 5 and 7 fail. Each surviving primitive calls atomicAdd on a shared counter, which returns a monotonically increasing slot, and writes its original index into that slot of the output buffer. The result is a dense prefix — slots 0 to 3 hold the indices 0, 2, 3, 6 — while the buffer is allocated for the worst case of eight, leaving the trailing slots unused. The atomic count reads 4.</desc>
  <defs>
    <marker id="gf-cmarr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="720" height="300" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="30" font-size="12" letter-spacing="1.2" fill="currentColor" opacity="0.6">PER-PRIMITIVE PREDICATE (sparse)</text>
  <!-- input cells: 8 primitives -->
  <g text-anchor="middle" stroke-width="1.8">
    <!-- pass = 0,2,3,6 -->
    <!-- cell 0 PASS -->
    <rect x="24" y="44" width="78" height="46" rx="6" fill="var(--teal,#156a73)" fill-opacity="0.15" stroke="var(--teal,#156a73)"/>
    <text x="63" y="65" font-size="12" font-weight="600" fill="currentColor">idx 0</text>
    <text x="63" y="82" font-size="10.5" fill="currentColor" opacity="0.85">pass · 1</text>
    <!-- cell 1 FAIL -->
    <rect x="108" y="44" width="78" height="46" rx="6" fill="currentColor" fill-opacity="0.05" stroke="currentColor" stroke-opacity="0.35" stroke-dasharray="4 3"/>
    <text x="147" y="65" font-size="12" fill="currentColor" opacity="0.55">idx 1</text>
    <text x="147" y="82" font-size="10.5" fill="currentColor" opacity="0.5">fail · 0</text>
    <!-- cell 2 PASS -->
    <rect x="192" y="44" width="78" height="46" rx="6" fill="var(--teal,#156a73)" fill-opacity="0.15" stroke="var(--teal,#156a73)"/>
    <text x="231" y="65" font-size="12" font-weight="600" fill="currentColor">idx 2</text>
    <text x="231" y="82" font-size="10.5" fill="currentColor" opacity="0.85">pass · 1</text>
    <!-- cell 3 PASS -->
    <rect x="276" y="44" width="78" height="46" rx="6" fill="var(--teal,#156a73)" fill-opacity="0.15" stroke="var(--teal,#156a73)"/>
    <text x="315" y="65" font-size="12" font-weight="600" fill="currentColor">idx 3</text>
    <text x="315" y="82" font-size="10.5" fill="currentColor" opacity="0.85">pass · 1</text>
    <!-- cell 4 FAIL -->
    <rect x="360" y="44" width="78" height="46" rx="6" fill="currentColor" fill-opacity="0.05" stroke="currentColor" stroke-opacity="0.35" stroke-dasharray="4 3"/>
    <text x="399" y="65" font-size="12" fill="currentColor" opacity="0.55">idx 4</text>
    <text x="399" y="82" font-size="10.5" fill="currentColor" opacity="0.5">fail · 0</text>
    <!-- cell 5 FAIL -->
    <rect x="444" y="44" width="78" height="46" rx="6" fill="currentColor" fill-opacity="0.05" stroke="currentColor" stroke-opacity="0.35" stroke-dasharray="4 3"/>
    <text x="483" y="65" font-size="12" fill="currentColor" opacity="0.55">idx 5</text>
    <text x="483" y="82" font-size="10.5" fill="currentColor" opacity="0.5">fail · 0</text>
    <!-- cell 6 PASS -->
    <rect x="528" y="44" width="78" height="46" rx="6" fill="var(--teal,#156a73)" fill-opacity="0.15" stroke="var(--teal,#156a73)"/>
    <text x="567" y="65" font-size="12" font-weight="600" fill="currentColor">idx 6</text>
    <text x="567" y="82" font-size="10.5" fill="currentColor" opacity="0.85">pass · 1</text>
    <!-- cell 7 FAIL -->
    <rect x="612" y="44" width="78" height="46" rx="6" fill="currentColor" fill-opacity="0.05" stroke="currentColor" stroke-opacity="0.35" stroke-dasharray="4 3"/>
    <text x="651" y="65" font-size="12" fill="currentColor" opacity="0.55">idx 7</text>
    <text x="651" y="82" font-size="10.5" fill="currentColor" opacity="0.5">fail · 0</text>
  </g>
  <!-- atomicAdd scatter arrows from survivors to dense slots -->
  <g stroke="currentColor" stroke-width="1.6" fill="none" opacity="0.75" marker-end="url(#gf-cmarr)">
    <path d="M63 90 C63 150 63 150 63 198"/>
    <path d="M231 90 C231 150 147 150 147 198"/>
    <path d="M315 90 C315 150 231 150 231 198"/>
    <path d="M567 90 C567 150 315 150 315 198"/>
  </g>
  <text x="408" y="142" font-size="11" font-style="italic" fill="currentColor" opacity="0.78" text-anchor="middle">atomicAdd(&amp;count, 1u) returns each survivor's slot</text>
  <text x="24" y="190" font-size="12" letter-spacing="1.2" fill="currentColor" opacity="0.6">valid_indices (dense prefix)</text>
  <!-- output cells -->
  <g text-anchor="middle" stroke-width="1.8">
    <rect x="24" y="200" width="78" height="46" rx="6" fill="var(--gold,#d99b27)" fill-opacity="0.16" stroke="var(--gold,#d99b27)"/>
    <text x="63" y="222" font-size="10" fill="currentColor" opacity="0.7">slot 0</text>
    <text x="63" y="238" font-size="12" font-weight="600" fill="currentColor">0</text>
    <rect x="108" y="200" width="78" height="46" rx="6" fill="var(--gold,#d99b27)" fill-opacity="0.16" stroke="var(--gold,#d99b27)"/>
    <text x="147" y="222" font-size="10" fill="currentColor" opacity="0.7">slot 1</text>
    <text x="147" y="238" font-size="12" font-weight="600" fill="currentColor">2</text>
    <rect x="192" y="200" width="78" height="46" rx="6" fill="var(--gold,#d99b27)" fill-opacity="0.16" stroke="var(--gold,#d99b27)"/>
    <text x="231" y="222" font-size="10" fill="currentColor" opacity="0.7">slot 2</text>
    <text x="231" y="238" font-size="12" font-weight="600" fill="currentColor">3</text>
    <rect x="276" y="200" width="78" height="46" rx="6" fill="var(--gold,#d99b27)" fill-opacity="0.16" stroke="var(--gold,#d99b27)"/>
    <text x="315" y="222" font-size="10" fill="currentColor" opacity="0.7">slot 3</text>
    <text x="315" y="238" font-size="12" font-weight="600" fill="currentColor">6</text>
    <!-- unused trailing slots -->
    <rect x="360" y="200" width="246" height="46" rx="6" fill="currentColor" fill-opacity="0.04" stroke="currentColor" stroke-opacity="0.3" stroke-dasharray="4 3"/>
    <text x="483" y="227" font-size="11" fill="currentColor" opacity="0.6">slots 4–7 · allocated worst case, unused</text>
  </g>
  <text x="651" y="231" font-size="12" font-weight="600" fill="currentColor" text-anchor="middle">count = 4</text>
  <text x="651" y="282" font-size="11" fill="currentColor" opacity="0.7" text-anchor="middle">survivors = 4 / 8</text>
</svg>

### Step 4 — Build the pipeline and bind group

```typescript
const module = device.createShaderModule({ code: WGSL_FILTER_SOURCE });
const pipeline = device.createComputePipeline({
  layout: "auto",
  compute: { module, entryPoint: "main" },
});

const bindGroup = device.createBindGroup({
  layout: pipeline.getBindGroupLayout(0),
  entries: [
    { binding: 0, resource: { buffer: boundsBuffer } },
    { binding: 1, resource: { buffer: attrsBuffer } },
    { binding: 2, resource: { buffer: validIndices } },
    { binding: 3, resource: { buffer: countBuffer } },
    { binding: 4, resource: { buffer: filterUniform } },
  ],
});
```

### Step 5 — Dispatch, reset the counter, and read back

Reset the atomic counter to zero before every dispatch — a stale count corrupts the next frame's compaction. Then size the dispatch by dividing the feature count by the workgroup size, rounding up, and let the in-kernel `arrayLength` guard absorb the ragged final workgroup.

```typescript
function runFilter(filterBbox: Float32Array): void {
  device.queue.writeBuffer(filterUniform, 0, filterBbox);
  device.queue.writeBuffer(countBuffer, 0, new Uint32Array([0])); // reset per dispatch

  const encoder = device.createCommandEncoder();
  const pass = encoder.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, bindGroup);
  const workgroups = Math.ceil(featureCount / 256); // matches @workgroup_size(256)
  pass.dispatchWorkgroups(workgroups);
  pass.end();

  // Stage the count for readback; never map a STORAGE buffer directly.
  encoder.copyBufferToBuffer(countBuffer, 0, countStaging, 0, 4);
  device.queue.submit([encoder.finish()]);
}

async function readSurvivorCount(): Promise<number> {
  await device.queue.onSubmittedWorkDone();   // await GPU completion, not a CPU timer
  await countStaging.mapAsync(GPUMapMode.READ);
  const n = new Uint32Array(countStaging.getMappedRange())[0];
  countStaging.unmap();
  return n;
}
```

The choice of `onSubmittedWorkDone()` over polling matters: it resolves exactly when the queue drains, so you map the staging buffer at the earliest valid moment without spinning the main thread. Whenever practical, skip the readback entirely — bind `validIndices` straight as vertex input for a render pass, or route it into [spatial aggregation in GPU memory](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/) for density grids and clustered centroids, so the survivors are consumed without a CPU round-trip. If the survivor count *is* needed on the CPU (to size an indirect draw, say), prefer `drawIndexedIndirect` fed from the count buffer over a synchronous read.

### Step 6 — Stream incremental updates

For datasets that grow or pan, avoid reallocating buffers mid-frame. Pre-allocate at the worst case and stream new geometry chunks into the existing storage with `copyBufferToBuffer`, recycling allocations across frames.

```typescript
function appendChunk(srcChunk: GPUBuffer, dstOffsetBytes: number, byteLength: number): void {
  const encoder = device.createCommandEncoder();
  encoder.copyBufferToBuffer(srcChunk, 0, boundsBuffer, dstOffsetBytes, byteLength);
  device.queue.submit([encoder.finish()]);
}
```

## Memory and performance implications

<figure>
<svg viewBox="0 0 884 472" role="img" aria-labelledby="gf-mem-t gf-mem-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="gf-mem-t">Where the time goes in one filter dispatch</title>
  <desc id="gf-mem-d">A bar chart in microseconds for a single filter dispatch over two million primitives, split by cost centre. Reading the bounds buffer takes about 310 microseconds and is bandwidth-bound. Reading the attribute buffer takes about 78 microseconds. Evaluating the two predicates costs roughly 44 microseconds of arithmetic. The atomic slot claim and the scatter write together cost about 96 microseconds, and that cost rises with the survivor rate rather than the input size. Pass overhead is about 20 microseconds regardless.</desc>
  <defs>
    <marker id="gf-mem-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="884" height="472" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">ONE DISPATCH · 2 M PRIMITIVES · µs</text>
  <rect x="154.0" y="58" width="551.1" height="42" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="24" y="76" font-size="11.5" font-weight="700" fill="currentColor">Read bounds</text>
  <text x="715" y="83" font-size="11" fill="currentColor" opacity="0.9">310 µs</text>
  <rect x="154.0" y="126" width="138.7" height="42" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="24" y="144" font-size="11.5" font-weight="700" fill="currentColor">Read attributes</text>
  <text x="303" y="151" font-size="11" fill="currentColor" opacity="0.9">78 µs</text>
  <rect x="154.0" y="194" width="78.2" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="212" font-size="11.5" font-weight="700" fill="currentColor">Predicates</text>
  <text x="242" y="219" font-size="11" fill="currentColor" opacity="0.9">44 µs</text>
  <rect x="154.0" y="262" width="170.7" height="42" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="24" y="280" font-size="11.5" font-weight="700" fill="currentColor">Atomic + scatter</text>
  <text x="335" y="287" font-size="11" fill="currentColor" opacity="0.9">96 µs</text>
  <rect x="154.0" y="330" width="35.6" height="42" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="24" y="348" font-size="11.5" font-weight="700" fill="currentColor">Pass overhead</text>
  <text x="200" y="355" font-size="11" fill="currentColor" opacity="0.9">20 µs</text>
  <line x1="154" y1="392" x2="794" y2="392" stroke="currentColor" stroke-width="1.2" opacity="0.5"/>
  <text x="154" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">0</text>
  <text x="261" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">60</text>
  <text x="367" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">120</text>
  <text x="474" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">180</text>
  <text x="581" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">240</text>
  <text x="687" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">300</text>
  <text x="794" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">360 µs</text>
  <rect x="154" y="431" width="11" height="11" rx="2" fill="var(--teal-soft)" stroke="var(--teal)"/>
  <text x="171" y="440" font-size="10" fill="currentColor" opacity="0.85">memory reads</text>
  <rect x="270" y="431" width="11" height="11" rx="2" fill="var(--moss-soft)" stroke="var(--moss)"/>
  <text x="287" y="440" font-size="10" fill="currentColor" opacity="0.85">arithmetic</text>
  <rect x="365" y="431" width="11" height="11" rx="2" fill="var(--violet-soft)" stroke="var(--violet)"/>
  <text x="382" y="440" font-size="10" fill="currentColor" opacity="0.85">atomics + writes</text>
  <rect x="491" y="431" width="11" height="11" rx="2" fill="var(--gold-soft)" stroke="var(--gold)"/>
  <text x="508" y="440" font-size="10" fill="currentColor" opacity="0.85">fixed overhead</text>
  <text x="24" y="466" font-size="10.5" fill="currentColor" opacity="0.78">A model of the proportions on a mid-range discrete GPU, not a benchmark of a specific device.</text>
</svg>
<figcaption>Arithmetic is the smallest bar. That is the shape of nearly every spatial filter: the predicate is a handful of comparisons and the cost is getting the bytes to it, which is why layout decisions move this chart far more than shader micro-optimisation does.</figcaption>
</figure>

A `vec4<f32>` bounds buffer costs 16 bytes per feature: 16 MiB per million features, 64 MiB at 4 M. The attribute buffer adds 4 bytes each, and the worst-case index buffer matches the bounds count in `u32` slots — budget roughly 24 bytes per feature for the full filter set, before any downstream aggregation buffers. At 4 M features that is ~96 MiB resident, which is why `maxStorageBufferBindingSize` and `maxBufferSize` must be requested above their defaults and why oversize datasets get chunked into multiple dispatches.

`@workgroup_size(256)` is the portable default: it hits the `maxComputeInvocationsPerWorkgroup` floor that every conformant device guarantees, and it maps cleanly onto AMD wavefronts (64) and NVIDIA warps (32) without remainder. It is rarely optimal, though — atomic contention on the single counter rises with occupancy, and the right size depends on the survivor ratio and device class. The full occupancy and divergence analysis, including how to profile with `timestamp-query`, lives in [optimizing workgroup sizes for vector geometry filtering](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/optimizing-workgroup-sizes-for-vector-geometry-filtering/).

Transfer cost is the other half of the budget. A `writeBuffer` of 64 MiB is not free; for incremental updates, copying only the changed chunk with `copyBufferToBuffer` keeps the per-frame transfer proportional to the delta, not the dataset. Keeping survivors on the GPU — bound directly as vertex input or aggregation source — removes the largest single cost, the readback of the index buffer over the PCIe bus.

A useful mental model for the atomic counter is the prefix it produces. With $N$ features and a survival probability $p$, the expected survivor count is $E[s] = pN$, and the index buffer is densely packed in $[0, E[s])$ while allocated for $N$ — so a low survival ratio means most of the allocation is dead space you pay VRAM for but a tight frame budget to fill. That asymmetry is what makes coarse-then-precise staging worthwhile: the cheap bbox pass shrinks $p$ for the expensive pass.

## Failure modes and diagnostics

- **`GPUValidationError` on dispatch — buffer too small.** The index buffer was sized below `featureCount`, or `maxStorageBufferBindingSize` was exceeded by a single binding. Detection: the error surfaces synchronously at `submit`. Fix: size `validIndices` at the worst case and split the dataset into chunked dispatches when one binding crosses the limit.
- **Counter overflow / out-of-bounds scatter.** If every feature passes and the index buffer was under-allocated, `atomicAdd` returns slots past the array end. WGSL clamps the out-of-bounds write (silently dropping survivors) rather than crashing, so the symptom is *missing* features, not an error. Detection: read back the count and compare against the buffer capacity. Fix: allocate at worst case, or add an explicit `if (write_pos < arrayLength(&valid_indices))` guard and treat a saturated counter as an overflow batch processed in a follow-up dispatch.
- **Stale survivors across frames.** Forgetting to reset `countBuffer` to zero before a dispatch leaves the prior frame's count, so new survivors scatter past the live region. Detection: survivor count grows monotonically frame over frame. Fix: zero the counter every dispatch (Step 5).
- **`OperationError` on `mapAsync`.** Mapping a buffer that lacks `MAP_READ`, or one still in use by an in-flight submission. Detection: the returned promise rejects. Fix: read back through a dedicated `MAP_READ | COPY_DST` staging buffer and await `onSubmittedWorkDone()` first.
- **Device lost mid-dispatch.** A driver reset or a TDR timeout from an oversized dispatch invalidates every buffer and pipeline. Detection: `device.lost` resolves with a reason. Fix: recreate the device and re-upload, gated through the [fallback routing strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/), and cap per-dispatch work so a single pass stays well inside the watchdog window.
- **Silently wrong predicate from misalignment.** A host-side struct that interleaves an `f32` with the `vec4<f32>` bounds shifts every element off its 16-byte stride, so the shader reads garbage extents and the filter returns nonsense without erroring. Detection: visually wrong survivor set with no validation message. Fix: keep bounds in their own tightly packed buffer and verify strides against [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/).

One last note on where this pass belongs in a frame. A geometry filter is almost always the first compute pass of the frame, because everything downstream — aggregation, level-of-detail selection, the draw call itself — gets cheaper when it runs on survivors rather than on the whole tile. The exception is a filter whose predicate depends on a value another pass computes, such as a screen-space density that has to be binned first; in that case the filter moves after the binning pass and the binning pass runs on everything. That is the one case where doing more work earlier is correct, and it is worth recognising rather than reordering by reflex.

## Continue in this section

- [Optimizing Workgroup Sizes for Vector Geometry Filtering](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/optimizing-workgroup-sizes-for-vector-geometry-filtering/) — profiling occupancy, atomic contention, and divergence to pick the dispatch dimensions for your device class and survival ratio.
- [Polygon Triangulation Handoff Between CPU and GPU](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/polygon-triangulation-handoff-between-cpu-and-gpu/) — where the sequential half of polygon work belongs, and the cache that makes it run once.
- [Simplifying Line Geometry with a Compute Pass](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/simplifying-line-geometry-with-a-compute-pass/) — a per-vertex perpendicular test in place of a recursive algorithm, and what it costs in fidelity.

Finally, keep the predicate itself in one place. A filter whose bounding-box test lives in the WGSL kernel and whose equivalent CPU-side test lives in the tile loader will drift, and the symptom — a tile that loads geometry the shader then discards, every frame, forever — looks like a performance problem rather than the correctness problem it is. Deriving both from one description of the predicate, or at minimum testing them against each other on a fixture, keeps the two ends of the pipeline agreeing about what "visible" means.

## Related

- [Spatial Aggregation in GPU Memory](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/) — consume filtered survivors as input to density grids and clustered centroids without leaving VRAM.
- [Async Dispatch Patterns for Spatial Clustering](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/async-dispatch-patterns-for-spatial-clustering/) — keep filter and clustering passes off the render-blocking path.
- [Optimization Flags for Compute Dispatches](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/optimization-flags-for-compute-dispatches/) — pipeline and dispatch tuning that compounds with workgroup sizing.
- [Memory Alignment for Spatial Data Buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) — the alignment rules that keep SoA bounds buffers correct and coalesced.
- [WebGPU Compute vs Render Pipeline Fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) — where a filter pass sits relative to the rest of the GPU.

Up: [Spatial Compute Shaders & Geometry Pipelines](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/)
