---
title: "Spatial Compute Shaders & Geometry Pipelines"
description: "Production WebGPU architecture for spatial compute shaders: buffer layout, WGSL geometry filtering, atomic indexing, GPU aggregation, and cross-browser deployment."
slug: spatial-compute-shaders-geometry-pipelines
type: overview
breadcrumb: "Spatial Compute Shaders"
datePublished: 2025-09-12
dateModified: 2026-06-26
---

# Spatial Compute Shaders & Geometry Pipelines: A Production Architecture for WebGPU

The migration of spatial workloads from CPU-bound JavaScript to GPU-accelerated compute pipelines represents a fundamental shift in how geographic information systems render, analyze, and transform coordinate data. Traditional GIS architectures rely on synchronous JavaScript execution, GEOS bindings, or server-side Python pipelines that introduce latency, memory fragmentation, and main-thread contention. WebGPU compute shaders eliminate these bottlenecks by executing geometry transformations, spatial indexing, and attribute aggregation directly on the GPU, with deterministic memory layouts and explicit synchronization boundaries. This guide establishes the foundational architecture for spatial compute pipelines and is the entry point to a connected set of in-depth references — geometry filtering, asynchronous clustering, in-memory aggregation, and dispatch tuning — that each take one stage of the pipeline to production depth.

The architecture targets four overlapping roles: frontend GIS developers who own the browser pipeline, WebGL/WebGPU engineers porting existing renderers, visualization specialists who consume compute output as vertex data, and Python backend teams responsible for binary serialization and pipeline orchestration. Throughout, a compute shader is treated as a distinct GPU program type — separate from vertex and fragment stages — and understanding where it sits relative to the rest of the GPU is covered in the [compute versus render pipeline fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) reference. Device acquisition, adapter feature negotiation, and limit inspection are handled upstream during [WebGPU device initialization for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/), and this article assumes a valid `GPUDevice` is already in hand.

## Architecture Overview

A spatial compute pipeline is a directed flow of typed buffers: a Python backend serializes geometry into binary Structure-of-Arrays payloads, the browser uploads them into storage buffers, a chain of compute passes filters and aggregates the data in place, and the final compacted buffer is bound directly as vertex input to a render pass — without a round trip back to the CPU. The diagram below labels each stage and the buffer-usage transitions between them.

<svg viewBox="0 0 720 740" role="img" aria-labelledby="scs-arch-t scs-arch-d" xmlns="http://www.w3.org/2000/svg" style="max-width:560px;margin:1.5rem auto;font-family:inherit">
  <title id="scs-arch-t">Spatial compute pipeline architecture</title>
  <desc id="scs-arch-d">A vertical data flow: a Python backend serializes a spatial dataset into a binary Structure-of-Arrays payload, sent over WebSocket or HTTP2 into a MAP_WRITE staging GPUBuffer, copied into a STORAGE storage buffer, processed by a predicate-filter compute pass and an aggregate or cluster compute pass, compacted into a STORAGE plus VERTEX output buffer, bound zero-copy into a render pass, and drawn to the canvas framebuffer. Right-side labels show the buffer-usage flags at each stage; left-side labels show the transport, copy, and zero-copy transitions.</desc>
  <defs>
    <marker id="scs-arr" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="720" height="740" fill="var(--canvas,#fbf8f2)"/>
  <!-- lane labels -->
  <text x="20" y="22" font-size="12" letter-spacing="1.5" fill="currentColor" opacity="0.6">PYTHON BACKEND</text>
  <text x="20" y="112" font-size="12" letter-spacing="1.5" fill="currentColor" opacity="0.6">BROWSER FRONTEND · GPU</text>
  <!-- connectors -->
  <g stroke="currentColor" stroke-width="2" marker-end="url(#scs-arr)" fill="none">
    <line x1="360" y1="86" x2="360" y2="118"/>
    <line x1="360" y1="176" x2="360" y2="208"/>
    <line x1="360" y1="266" x2="360" y2="298"/>
    <line x1="360" y1="356" x2="360" y2="388"/>
    <line x1="360" y1="446" x2="360" y2="478"/>
    <line x1="360" y1="536" x2="360" y2="568"/>
    <line x1="360" y1="626" x2="360" y2="658"/>
  </g>
  <!-- transition labels (left) -->
  <g font-size="12" font-style="italic" fill="currentColor" opacity="0.75" text-anchor="end">
    <text x="338" y="106">binary · WebSocket / HTTP2</text>
    <text x="338" y="196">copyBufferToBuffer</text>
    <text x="338" y="466">zero-copy vertex bind</text>
  </g>
  <!-- usage-flag labels (right) -->
  <g font-size="12" fill="currentColor" opacity="0.7" text-anchor="start" font-family="ui-monospace,Menlo,Consolas,monospace">
    <text x="524" y="152">MAP_WRITE | COPY_SRC</text>
    <text x="524" y="242">STORAGE | COPY_DST</text>
    <text x="524" y="332">atomic stream compaction</text>
    <text x="524" y="422">shared-mem reduction</text>
    <text x="524" y="512">STORAGE | VERTEX</text>
    <text x="524" y="602">@vertex · @fragment</text>
  </g>
  <!-- boxes -->
  <g stroke-width="2" text-anchor="middle">
    <!-- backend (gold) -->
    <rect x="210" y="30" width="300" height="56" rx="9" fill="var(--gold,#d99b27)" fill-opacity="0.13" stroke="var(--gold,#d99b27)"/>
    <text x="360" y="52" font-size="14" font-weight="600" fill="currentColor">Python backend</text>
    <text x="360" y="70" font-size="11" fill="currentColor" opacity="0.85">GeoParquet / PostGIS → SoA arrays</text>
    <!-- staging (teal) -->
    <rect x="210" y="120" width="300" height="56" rx="9" fill="var(--teal,#156a73)" fill-opacity="0.12" stroke="var(--teal,#156a73)"/>
    <text x="360" y="153" font-size="14" font-weight="600" fill="currentColor">Staging GPUBuffer</text>
    <!-- storage (teal) -->
    <rect x="210" y="210" width="300" height="56" rx="9" fill="var(--teal,#156a73)" fill-opacity="0.12" stroke="var(--teal,#156a73)"/>
    <text x="360" y="243" font-size="14" font-weight="600" fill="currentColor">Storage GPUBuffer</text>
    <!-- filter (coral) -->
    <rect x="210" y="300" width="300" height="56" rx="9" fill="var(--coral,#e0644d)" fill-opacity="0.13" stroke="var(--coral,#e0644d)"/>
    <text x="360" y="326" font-size="14" font-weight="600" fill="currentColor">Predicate filter</text>
    <text x="360" y="344" font-size="11" fill="currentColor" opacity="0.85">@compute @workgroup_size(256)</text>
    <!-- aggregate (coral) -->
    <rect x="210" y="390" width="300" height="56" rx="9" fill="var(--coral,#e0644d)" fill-opacity="0.13" stroke="var(--coral,#e0644d)"/>
    <text x="360" y="416" font-size="14" font-weight="600" fill="currentColor">Aggregate / cluster</text>
    <text x="360" y="434" font-size="11" fill="currentColor" opacity="0.85">@compute parallel reduction</text>
    <!-- output (teal) -->
    <rect x="210" y="480" width="300" height="56" rx="9" fill="var(--teal,#156a73)" fill-opacity="0.12" stroke="var(--teal,#156a73)"/>
    <text x="360" y="513" font-size="14" font-weight="600" fill="currentColor">Compacted output buffer</text>
    <!-- render (violet) -->
    <rect x="210" y="570" width="300" height="56" rx="9" fill="var(--violet,#6a4a9c)" fill-opacity="0.14" stroke="var(--violet,#6a4a9c)"/>
    <text x="360" y="603" font-size="14" font-weight="600" fill="currentColor">Render pass</text>
    <!-- framebuffer (violet) -->
    <rect x="210" y="660" width="300" height="56" rx="9" fill="var(--violet,#6a4a9c)" fill-opacity="0.14" stroke="var(--violet,#6a4a9c)"/>
    <text x="360" y="693" font-size="14" font-weight="600" fill="currentColor">Canvas framebuffer</text>
  </g>
</svg>

The remainder of this article walks each stage in dependency order: first the buffer and memory model that everything else is built on, then the compute-driven geometry work, then the validation and cross-browser concerns that determine whether the pipeline survives contact with real hardware, and finally the deployment budgets that govern production behavior.

## Core Concept A: Pipeline Boundaries & Memory Layout

<figure>
<svg viewBox="0 0 866 278" role="img" aria-labelledby="sc-layout-t sc-layout-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="sc-layout-t">Interleaved versus split buffers for a filter kernel</title>
  <desc id="sc-layout-d">Two byte strips share a ruler from zero to thirty-two bytes. The interleaved array-of-structures layout puts one primitive record in thirty-two contiguous bytes: minimum x, minimum y, maximum x, maximum y as four f32 values, then a packed u32 attribute word, a u32 feature id, and eight bytes of trailing padding. A predicate kernel that only reads the attribute word touches four useful bytes out of every thirty-two it pulls through the cache. The split structure-of-arrays layout gives the bounds their own sixteen-byte record and the attributes their own four-byte record in a separate buffer, so the same kernel streams attributes contiguously and reads nothing it does not need.</desc>
  <defs>
    <marker id="sc-layout-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="866" height="278" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">BYTE OFFSET</text>
  <text x="133" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">0</text>
  <text x="221" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">4</text>
  <text x="309" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">8</text>
  <text x="397" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">12</text>
  <text x="485" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">16</text>
  <text x="573" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">20</text>
  <text x="661" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">24</text>
  <text x="749" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">28</text>
  <text x="837" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">32</text>
  <rect x="133" y="62" width="88" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="177" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">min_x</text>
  <rect x="221" y="62" width="88" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="265" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">min_y</text>
  <rect x="309" y="62" width="88" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="353" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">max_x</text>
  <rect x="397" y="62" width="88" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="441" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">max_y</text>
  <rect x="485" y="62" width="88" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="529" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">attrs</text>
  <rect x="573" y="62" width="88" height="52" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="617" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">f_id</text>
  <rect x="661" y="62" width="176" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="749" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">pad 8 B</text>
  <text x="24" y="80" font-size="12" font-weight="700" fill="currentColor">Interleaved</text>
  <text x="24" y="97" font-size="10.5" fill="currentColor" opacity="0.8">32 B · 1 buffer</text>
  <text x="133" y="138" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">an attribute-only kernel drags 32 bytes through cache to use 4</text>
  <rect x="133" y="172" width="88" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="177" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">min_x</text>
  <rect x="221" y="172" width="88" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="265" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">min_y</text>
  <rect x="309" y="172" width="88" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="353" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">max_x</text>
  <rect x="397" y="172" width="88" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="441" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">max_y</text>
  <rect x="485" y="172" width="88" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="529" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">attrs</text>
  <text x="24" y="190" font-size="12" font-weight="700" fill="currentColor">Split</text>
  <text x="24" y="207" font-size="10.5" fill="currentColor" opacity="0.8">16 B + 4 B</text>
  <text x="133" y="248" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">bounds and attributes live in separate buffers — each read is coalesced</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.75">Bandwidth, not arithmetic, is what a spatial filter is usually short of.</text>
</svg>
<figcaption>The split layout is not automatically better; it is better for the kernels that read one field. A pass that tests bounds and attributes together reads both buffers anyway, and then the interleaved record wins on locality. Choose per kernel, and be willing to keep both.</figcaption>
</figure>

A production-grade spatial compute pipeline begins with strict separation between data staging, compute execution, and rendering. WebGPU enforces this through explicit `GPUBuffer` usage flags and pipeline state objects. Geometry payloads must be serialized into tightly packed, [aligned](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) structures before upload, because WGSL storage buffers impose strict rules on element stride and base offset that do not match the loose packing of typical JSON or AoS records.

The buffer-usage flags determine where a buffer can travel in the pipeline and which operations are legal against it. Choosing them wrongly is the most common source of `GPUValidationError` during pipeline bring-up. The table below summarizes the usage combinations that matter for spatial data.

| Buffer role | Usage flags | Spatial-data purpose |
|---|---|---|
| Staging upload | `MAP_WRITE \| COPY_SRC` | Receive a binary coordinate payload from the backend, then copy into a storage buffer |
| Coordinate / attribute store | `STORAGE \| COPY_DST` | Hold packed `vec4<f32>` extents and `u32` attribute flags for compute access |
| Scratch / intermediate | `STORAGE \| COPY_SRC` | Per-pass working space that may be copied to a readback buffer for diagnostics |
| Atomic counters | `STORAGE` | Hold `atomic<u32>` write pointers for stream compaction |
| Compute → render handoff | `STORAGE \| VERTEX` | Bind compacted geometry directly as vertex input with no CPU copy |
| Readback (export only) | `COPY_DST \| MAP_READ` | Final, explicit map for export, never inside an animation frame |

Coordinate arrays, bounding box extents, and attribute tables are uploaded to `STORAGE | COPY_DST` buffers, while intermediate scratch space is allocated with `STORAGE | COPY_SRC`. Python backend teams should export spatial datasets as contiguous `Float32Array` or `Uint32Array` buffers using SoA (Structure of Arrays) layouts rather than AoS, minimizing stride penalties during parallel evaluation. For optimal binary packing, Python's native [array module](https://docs.python.org/3/library/array.html) or PyArrow ensures zero-overhead serialization before GPU transfer.

The buffer creation surface on the browser side is small but exacting. The following TypeScript shows the canonical allocation for a coordinate store and its compaction counter:

```typescript
// Pack bounding-box extents as vec4<f32>: (minX, minY, maxX, maxY) per feature.
// SoA keeps each component contiguous so the GPU can coalesce reads across a workgroup.
function createSpatialBuffers(device: GPUDevice, featureCount: number) {
  const bounds = device.createBuffer({
    label: "feature-bounds",
    size: featureCount * 4 * Float32Array.BYTES_PER_ELEMENT, // 16 bytes / feature
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });

  // Compacted index output: one u32 slot per feature in the worst case.
  const validIndices = device.createBuffer({
    label: "valid-indices",
    size: featureCount * Uint32Array.BYTES_PER_ELEMENT,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX,
  });

  // Single atomic counter; minimum buffer size is 4 bytes (one u32).
  const counter = device.createBuffer({
    label: "valid-count",
    size: Uint32Array.BYTES_PER_ELEMENT,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
  });

  return { bounds, validIndices, counter };
}
```

Frontend GIS developers must avoid implicit synchronization points such as `buffer.mapAsync()` inside animation frames. Instead, pipelines should operate entirely on the GPU until final read-back is explicitly required for export or UI overlay. Visualization specialists benefit from this architecture by binding compute output buffers directly to render pipelines via `vertex` or `instance` bindings, enabling zero-copy geometry streaming. The compute-to-render boundary is enforced through `GPUCommandEncoder` pass ordering: within a single command buffer submission, compute dispatches complete before render passes consume the same storage buffers. This ordering guarantee is defined by the [WebGPU specification](https://www.w3.org/TR/webgpu/) and requires no explicit barrier on the developer's part.

<svg viewBox="0 0 900 340" role="img" aria-labelledby="scs-soa-t scs-soa-d" xmlns="http://www.w3.org/2000/svg" style="max-width:760px;margin:1.5rem auto;font-family:inherit">
  <title id="scs-soa-t">AoS versus SoA memory layout for feature bounding boxes</title>
  <desc id="scs-soa-d">Two memory rows for the same three features, each a vec4 bounding box of minX, minY, maxX, maxY. In the Array-of-Structures row the four components of each feature are interleaved, so a workgroup reading every feature's minX must jump 16 bytes between elements — a strided, uncoalesced access. In the Structure-of-Arrays row all minX values are stored contiguously, so the same reads form one adjacent, coalesced burst.</desc>
  <defs>
    <marker id="scs-tick" viewBox="0 0 10 10" refX="5" refY="9" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M5 0 L5 9" stroke="currentColor" stroke-width="2" fill="none"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="900" height="340" fill="var(--canvas,#fbf8f2)"/>
  <!-- ===== AoS ===== -->
  <text x="120" y="36" font-size="14" font-weight="600" fill="currentColor">Array of Structures (AoS) — interleaved</text>
  <g font-size="9" text-anchor="middle">
    <!-- 12 cells: minX minY maxX maxY repeated x3 -->
    <!-- f0 -->
    <g><rect x="120" y="50" width="52" height="38" rx="3" fill="var(--teal,#156a73)" fill-opacity="0.16" stroke="var(--teal,#156a73)" stroke-width="2"/><text x="146" y="66" fill="currentColor">minX</text><text x="146" y="79" fill="currentColor" opacity="0.7">f0</text></g>
    <g><rect x="174" y="50" width="52" height="38" rx="3" fill="var(--moss,#4b8b6a)" fill-opacity="0.16" stroke="var(--moss,#4b8b6a)" stroke-width="1.3"/><text x="200" y="66" fill="currentColor">minY</text><text x="200" y="79" fill="currentColor" opacity="0.7">f0</text></g>
    <g><rect x="228" y="50" width="52" height="38" rx="3" fill="var(--coral,#e0644d)" fill-opacity="0.16" stroke="var(--coral,#e0644d)" stroke-width="1.3"/><text x="254" y="66" fill="currentColor">maxX</text><text x="254" y="79" fill="currentColor" opacity="0.7">f0</text></g>
    <g><rect x="282" y="50" width="52" height="38" rx="3" fill="var(--violet,#6a4a9c)" fill-opacity="0.16" stroke="var(--violet,#6a4a9c)" stroke-width="1.3"/><text x="308" y="66" fill="currentColor">maxY</text><text x="308" y="79" fill="currentColor" opacity="0.7">f0</text></g>
    <!-- f1 -->
    <g><rect x="336" y="50" width="52" height="38" rx="3" fill="var(--teal,#156a73)" fill-opacity="0.16" stroke="var(--teal,#156a73)" stroke-width="2"/><text x="362" y="66" fill="currentColor">minX</text><text x="362" y="79" fill="currentColor" opacity="0.7">f1</text></g>
    <g><rect x="390" y="50" width="52" height="38" rx="3" fill="var(--moss,#4b8b6a)" fill-opacity="0.16" stroke="var(--moss,#4b8b6a)" stroke-width="1.3"/><text x="416" y="66" fill="currentColor">minY</text><text x="416" y="79" fill="currentColor" opacity="0.7">f1</text></g>
    <g><rect x="444" y="50" width="52" height="38" rx="3" fill="var(--coral,#e0644d)" fill-opacity="0.16" stroke="var(--coral,#e0644d)" stroke-width="1.3"/><text x="470" y="66" fill="currentColor">maxX</text><text x="470" y="79" fill="currentColor" opacity="0.7">f1</text></g>
    <g><rect x="498" y="50" width="52" height="38" rx="3" fill="var(--violet,#6a4a9c)" fill-opacity="0.16" stroke="var(--violet,#6a4a9c)" stroke-width="1.3"/><text x="524" y="66" fill="currentColor">maxY</text><text x="524" y="79" fill="currentColor" opacity="0.7">f1</text></g>
    <!-- f2 -->
    <g><rect x="552" y="50" width="52" height="38" rx="3" fill="var(--teal,#156a73)" fill-opacity="0.16" stroke="var(--teal,#156a73)" stroke-width="2"/><text x="578" y="66" fill="currentColor">minX</text><text x="578" y="79" fill="currentColor" opacity="0.7">f2</text></g>
    <g><rect x="606" y="50" width="52" height="38" rx="3" fill="var(--moss,#4b8b6a)" fill-opacity="0.16" stroke="var(--moss,#4b8b6a)" stroke-width="1.3"/><text x="632" y="66" fill="currentColor">minY</text><text x="632" y="79" fill="currentColor" opacity="0.7">f2</text></g>
    <g><rect x="660" y="50" width="52" height="38" rx="3" fill="var(--coral,#e0644d)" fill-opacity="0.16" stroke="var(--coral,#e0644d)" stroke-width="1.3"/><text x="686" y="66" fill="currentColor">maxX</text><text x="686" y="79" fill="currentColor" opacity="0.7">f2</text></g>
    <g><rect x="714" y="50" width="52" height="38" rx="3" fill="var(--violet,#6a4a9c)" fill-opacity="0.16" stroke="var(--violet,#6a4a9c)" stroke-width="1.3"/><text x="740" y="66" fill="currentColor">maxY</text><text x="740" y="79" fill="currentColor" opacity="0.7">f2</text></g>
  </g>
  <!-- AoS access bracket on the three minX cells (146, 362, 578) -->
  <g stroke="currentColor" stroke-width="2" fill="none" opacity="0.9">
    <path d="M146 92 V104 H578 V92" marker-start="url(#scs-tick)" marker-end="url(#scs-tick)"/>
    <line x1="362" y1="104" x2="362" y2="92"/>
  </g>
  <text x="362" y="124" font-size="12" text-anchor="middle" fill="currentColor" opacity="0.85">workgroup reads minX → 16-byte stride · uncoalesced</text>
  <!-- ===== SoA ===== -->
  <text x="120" y="190" font-size="14" font-weight="600" fill="currentColor">Structure of Arrays (SoA) — component-contiguous</text>
  <g font-size="9" text-anchor="middle">
    <!-- minX f0 f1 f2 (teal) -->
    <g><rect x="120" y="204" width="52" height="38" rx="3" fill="var(--teal,#156a73)" fill-opacity="0.16" stroke="var(--teal,#156a73)" stroke-width="2"/><text x="146" y="220" fill="currentColor">minX</text><text x="146" y="233" fill="currentColor" opacity="0.7">f0</text></g>
    <g><rect x="174" y="204" width="52" height="38" rx="3" fill="var(--teal,#156a73)" fill-opacity="0.16" stroke="var(--teal,#156a73)" stroke-width="2"/><text x="200" y="220" fill="currentColor">minX</text><text x="200" y="233" fill="currentColor" opacity="0.7">f1</text></g>
    <g><rect x="228" y="204" width="52" height="38" rx="3" fill="var(--teal,#156a73)" fill-opacity="0.16" stroke="var(--teal,#156a73)" stroke-width="2"/><text x="254" y="220" fill="currentColor">minX</text><text x="254" y="233" fill="currentColor" opacity="0.7">f2</text></g>
    <!-- minY (moss) -->
    <g><rect x="282" y="204" width="52" height="38" rx="3" fill="var(--moss,#4b8b6a)" fill-opacity="0.16" stroke="var(--moss,#4b8b6a)" stroke-width="1.3"/><text x="308" y="220" fill="currentColor">minY</text><text x="308" y="233" fill="currentColor" opacity="0.7">f0–2</text></g>
    <g><rect x="336" y="204" width="52" height="38" rx="3" fill="var(--moss,#4b8b6a)" fill-opacity="0.16" stroke="var(--moss,#4b8b6a)" stroke-width="1.3"/><text x="362" y="225" fill="currentColor" opacity="0.7">⋯</text></g>
    <!-- maxX (coral) -->
    <g><rect x="390" y="204" width="52" height="38" rx="3" fill="var(--coral,#e0644d)" fill-opacity="0.16" stroke="var(--coral,#e0644d)" stroke-width="1.3"/><text x="416" y="220" fill="currentColor">maxX</text><text x="416" y="233" fill="currentColor" opacity="0.7">f0–2</text></g>
    <g><rect x="444" y="204" width="52" height="38" rx="3" fill="var(--coral,#e0644d)" fill-opacity="0.16" stroke="var(--coral,#e0644d)" stroke-width="1.3"/><text x="470" y="225" fill="currentColor" opacity="0.7">⋯</text></g>
    <!-- maxY (violet) -->
    <g><rect x="498" y="204" width="52" height="38" rx="3" fill="var(--violet,#6a4a9c)" fill-opacity="0.16" stroke="var(--violet,#6a4a9c)" stroke-width="1.3"/><text x="524" y="220" fill="currentColor">maxY</text><text x="524" y="233" fill="currentColor" opacity="0.7">f0–2</text></g>
    <g><rect x="552" y="204" width="52" height="38" rx="3" fill="var(--violet,#6a4a9c)" fill-opacity="0.16" stroke="var(--violet,#6a4a9c)" stroke-width="1.3"/><text x="578" y="225" fill="currentColor" opacity="0.7">⋯</text></g>
  </g>
  <!-- SoA access bracket on adjacent minX cells (146,200,254) -->
  <g stroke="currentColor" stroke-width="2" fill="none" opacity="0.9">
    <path d="M146 246 V258 H254 V246" marker-start="url(#scs-tick)" marker-end="url(#scs-tick)"/>
    <line x1="200" y1="258" x2="200" y2="246"/>
  </g>
  <text x="200" y="278" font-size="12" text-anchor="middle" fill="currentColor" opacity="0.85">adjacent reads · single coalesced burst</text>
</svg>

## Core Concept B: Compute-Driven Geometry Processing

<figure>
<svg viewBox="0 0 868 164" role="img" aria-labelledby="sc-stages-t sc-stages-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="sc-stages-t">The four compute stages a vector tile passes through</title>
  <desc id="sc-stages-d">Four stages run left to right. A cull pass tests each primitive against the view frustum and writes a pass or fail mask. A compact pass turns that sparse mask into a dense index list using an atomic counter. An aggregate pass bins the survivors into a density grid or accumulates centroids. A draw stage binds the compacted index list as vertex input, so the rasterizer never sees a culled primitive.</desc>
  <defs>
    <marker id="sc-stages-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="868" height="164" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">ONE TILE · FOUR COMPUTE STAGES</text>
  <rect x="24" y="44" width="172" height="86" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="110" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">Cull</text>
  <text x="110" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">frustum test per primitive</text>
  <text x="110" y="109" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">writes a pass/fail mask</text>
  <rect x="240" y="44" width="172" height="86" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="326" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">Compact</text>
  <text x="326" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">atomicAdd claims a slot</text>
  <text x="326" y="109" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">sparse mask → dense list</text>
  <line x1="200" y1="87" x2="234" y2="87" stroke="currentColor" stroke-width="2" marker-end="url(#sc-stages-a)"/>
  <rect x="456" y="44" width="172" height="86" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="542" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">Aggregate</text>
  <text x="542" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">density grid · centroids</text>
  <text x="542" y="109" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">optional per layer</text>
  <line x1="416" y1="87" x2="450" y2="87" stroke="currentColor" stroke-width="2" marker-end="url(#sc-stages-a)"/>
  <rect x="672" y="44" width="172" height="86" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="758" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">Draw</text>
  <text x="758" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">compacted list as vertices</text>
  <text x="758" y="109" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">culled work never rasterizes</text>
  <line x1="632" y1="87" x2="666" y2="87" stroke="currentColor" stroke-width="2" marker-end="url(#sc-stages-a)"/>
  <text x="24" y="156" font-size="10.5" fill="currentColor" opacity="0.8">All four are recorded into one command buffer; only the draw needs a render pass.</text>
</svg>
<figcaption>Every stage after the first reads only what the previous one kept, which is why the order matters more than the individual kernels: culling first is what makes the compaction cheap, and compacting second is what makes the draw call small.</figcaption>
</figure>

With buffers in place, the pipeline replaces JavaScript array operations with parallel WGSL evaluation. Instead of iterating over millions of features to apply bounding box culling, distance thresholds, or topological predicates, compute shaders evaluate conditions across workgroups simultaneously. The [geometry filtering reference](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/) develops this stage in full, showing how to implement compacted output buffers using atomic write pointers so that only valid features proceed to rasterization. By partitioning datasets with `@workgroup_size` and `global_invocation_id`, developers map spatial tiles onto the GPU's execution grid, reducing memory bandwidth pressure during heavy predicate evaluation.

A representative filter kernel evaluates a viewport bounding box against per-feature extents and uses an atomic counter to compact survivors into a dense output array:

```wgsl
@group(0) @binding(0) var<storage, read>       bounds: array<vec4<f32>>;
@group(0) @binding(1) var<storage, read_write> valid_indices: array<u32>;
@group(0) @binding(2) var<storage, read_write> count: atomic<u32>;
@group(0) @binding(3) var<uniform>             viewport: vec4<f32>; // (minX,minY,maxX,maxY)

@compute @workgroup_size(256)
fn cull(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  if (idx >= arrayLength(&bounds)) { return; } // guard the ragged final workgroup

  let b = bounds[idx];
  let overlaps = b.x <= viewport.z && b.z >= viewport.x &&
                 b.y <= viewport.w && b.w >= viewport.y;

  if (overlaps) {
    let slot = atomicAdd(&count, 1u); // lock-free stream compaction
    valid_indices[slot] = idx;
  }
}
```

The performance and memory implications scale directly with dataset size. A workgroup size of 256 is a safe default that keeps occupancy high on most desktop GPUs while staying within the `maxComputeInvocationsPerWorkgroup` limit; the dispatch count is `ceil(featureCount / 256)`. Memory cost is dominated by the `bounds` buffer at 16 bytes per feature, so a 10-million-feature layer occupies roughly 160 MB of VRAM for extents alone — well within desktop budgets but a real constraint on integrated GPUs, where tiled streaming becomes necessary. The atomic compaction pattern avoids allocating a worst-case output the size of the input on the CPU and keeps the survivors dense, which matters because the compacted buffer feeds straight into the vertex stage.

When processing complex geometries such as multi-polygons or dense LiDAR point clouds, workload distribution becomes critical. Offloading buffer preparation and command submission to dedicated Web Workers prevents main-thread jank during large-scale dataset ingestion, letting the UI stay responsive while the GPU pipeline processes megabyte-scale coordinate streams.

### Spatial Indexing & Atomic Coordination

Efficient spatial querying on the GPU requires deterministic indexing structures that map cleanly to compute workgroups. Traditional CPU-side quadtrees or R-trees do not translate efficiently to parallel execution without careful atomic management. WGSL provides `atomicAdd` and `atomicCompareExchangeWeak` operations that allow pipelines to construct dynamic spatial partitions without serializing workgroup execution. By leveraging these primitives, lock-free spatial hash grids and atomic counter buffers can safely aggregate overlapping feature extents across concurrent invocations.

For time-series or streaming spatial data, asynchronous dispatch patterns prevent pipeline stalls. The [async dispatch patterns for spatial clustering](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/async-dispatch-patterns-for-spatial-clustering/) reference details how to chain compute passes using `GPUQueue.onSubmittedWorkDone()` and timestamp queries, enabling progressive clustering algorithms that refine centroids and density thresholds across multiple frames. This approach is particularly valuable for real-time heatmaps, kernel density estimation, and dynamic feature generalization, where a single synchronous dispatch would blow the frame budget.

### GPU-Side Aggregation

Moving aggregation logic to the GPU drastically reduces network roundtrips and client-side computation overhead. The [spatial aggregation in GPU memory](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/) reference explains how to implement parallel reduction passes for zonal statistics, attribute summation, and spatial joins. By staging intermediate results in `workgroup`-shared memory before writing to global storage buffers, pipelines achieve near-linear scaling across GPU cores and cut global-memory traffic by an order of magnitude. This is essential for dashboard-level analytics where sub-second response times are required across millions of spatial records.

<svg viewBox="0 0 900 400" role="img" aria-labelledby="scs-red-t scs-red-d" xmlns="http://www.w3.org/2000/svg" style="max-width:760px;margin:1.5rem auto;font-family:inherit">
  <title id="scs-red-t">Two-level parallel reduction for GPU aggregation</title>
  <desc id="scs-red-d">Per-feature input values are split across two workgroups. Inside each workgroup a binary tree reduces eight inputs to four, then to a single partial sum held in shared memory, with a workgroupBarrier between each level so all invocations finish their writes before the next read. The two workgroup partial sums are then combined across workgroups, via atomicAdd into a global result buffer, in a final Level 2 pass.</desc>
  <defs>
    <marker id="scs-rarr" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="900" height="400" fill="var(--canvas,#fbf8f2)"/>
  <!-- workgroup containers -->
  <g fill="var(--teal,#156a73)" fill-opacity="0.05" stroke="currentColor" stroke-opacity="0.4" stroke-width="1.3" stroke-dasharray="5 4">
    <rect x="64" y="96" width="346" height="270" rx="10"/>
    <rect x="484" y="96" width="346" height="270" rx="10"/>
  </g>
  <text x="80" y="116" font-size="11" letter-spacing="0.5" fill="currentColor" opacity="0.7">Workgroup 0 · shared memory</text>
  <text x="500" y="116" font-size="11" letter-spacing="0.5" fill="currentColor" opacity="0.7">Workgroup 1 · shared memory</text>
  <!-- connectors -->
  <g stroke="currentColor" stroke-width="1.8" fill="none" marker-end="url(#scs-rarr)">
    <!-- inputs -> level1 (A) -->
    <line x1="122" y1="298" x2="166" y2="252"/><line x1="202" y1="298" x2="176" y2="252"/>
    <line x1="282" y1="298" x2="306" y2="252"/><line x1="362" y1="298" x2="316" y2="252"/>
    <!-- inputs -> level1 (B) -->
    <line x1="542" y1="298" x2="586" y2="252"/><line x1="622" y1="298" x2="596" y2="252"/>
    <line x1="702" y1="298" x2="726" y2="252"/><line x1="782" y1="298" x2="736" y2="252"/>
    <!-- level1 -> partial (A) -->
    <line x1="172" y1="208" x2="222" y2="166"/><line x1="312" y1="208" x2="262" y2="166"/>
    <!-- level1 -> partial (B) -->
    <line x1="592" y1="208" x2="642" y2="166"/><line x1="732" y1="208" x2="682" y2="166"/>
    <!-- partials -> global -->
    <line x1="242" y1="120" x2="412" y2="78"/><line x1="662" y1="120" x2="492" y2="78"/>
  </g>
  <!-- barrier lines -->
  <g stroke="currentColor" stroke-width="1.4" stroke-dasharray="3 3" opacity="0.55">
    <line x1="74" y1="272" x2="400" y2="272"/><line x1="494" y1="272" x2="820" y2="272"/>
    <line x1="74" y1="182" x2="400" y2="182"/><line x1="494" y1="182" x2="820" y2="182"/>
  </g>
  <g font-size="9.5" font-style="italic" fill="currentColor" opacity="0.7" font-family="ui-monospace,Menlo,Consolas,monospace">
    <text x="404" y="269" text-anchor="end">workgroupBarrier()</text>
    <text x="824" y="269" text-anchor="end">workgroupBarrier()</text>
    <text x="404" y="179" text-anchor="end">workgroupBarrier()</text>
    <text x="824" y="179" text-anchor="end">workgroupBarrier()</text>
  </g>
  <!-- input boxes -->
  <g text-anchor="middle" font-size="11" stroke-width="1.5">
    <g fill="var(--teal,#156a73)" fill-opacity="0.12" stroke="var(--teal,#156a73)">
      <rect x="90" y="300" width="64" height="40" rx="5"/><rect x="170" y="300" width="64" height="40" rx="5"/>
      <rect x="250" y="300" width="64" height="40" rx="5"/><rect x="330" y="300" width="64" height="40" rx="5"/>
      <rect x="510" y="300" width="64" height="40" rx="5"/><rect x="590" y="300" width="64" height="40" rx="5"/>
      <rect x="670" y="300" width="64" height="40" rx="5"/><rect x="750" y="300" width="64" height="40" rx="5"/>
    </g>
    <g fill="currentColor">
      <text x="122" y="324">v0</text><text x="202" y="324">v1</text><text x="282" y="324">v2</text><text x="362" y="324">v3</text>
      <text x="542" y="324">v4</text><text x="622" y="324">v5</text><text x="702" y="324">v6</text><text x="782" y="324">v7</text>
    </g>
    <!-- level1 boxes (coral) -->
    <g fill="var(--coral,#e0644d)" fill-opacity="0.13" stroke="var(--coral,#e0644d)">
      <rect x="140" y="210" width="64" height="40" rx="5"/><rect x="280" y="210" width="64" height="40" rx="5"/>
      <rect x="560" y="210" width="64" height="40" rx="5"/><rect x="700" y="210" width="64" height="40" rx="5"/>
    </g>
    <g fill="currentColor" font-size="10">
      <text x="172" y="234">v0+v1</text><text x="312" y="234">v2+v3</text>
      <text x="592" y="234">v4+v5</text><text x="732" y="234">v6+v7</text>
    </g>
    <!-- partial boxes (gold) -->
    <g fill="var(--gold,#d99b27)" fill-opacity="0.15" stroke="var(--gold,#d99b27)">
      <rect x="184" y="122" width="116" height="42" rx="6"/><rect x="604" y="122" width="116" height="42" rx="6"/>
    </g>
    <g fill="currentColor"><text x="242" y="148">partial₀</text><text x="662" y="148">partial₁</text></g>
    <!-- global box (violet) -->
    <rect x="362" y="34" width="176" height="44" rx="7" fill="var(--violet,#6a4a9c)" fill-opacity="0.15" stroke="var(--violet,#6a4a9c)" stroke-width="2"/>
    <text x="450" y="54" fill="currentColor" font-weight="600" font-size="12">Global result</text>
    <text x="450" y="69" fill="currentColor" font-size="10" opacity="0.85" font-family="ui-monospace,Menlo,Consolas,monospace">atomicAdd → storage</text>
  </g>
  <!-- level captions -->
  <g font-size="11" fill="currentColor" opacity="0.65" text-anchor="start">
    <text x="20" y="328">inputs</text>
    <text x="20" y="146" font-weight="600" fill="currentColor" opacity="0.8">Level 1</text>
    <text x="20" y="160">in-WG tree</text>
    <text x="20" y="58" font-weight="600" fill="currentColor" opacity="0.8">Level 2</text>
    <text x="20" y="72">cross-WG</text>
  </g>
</svg>

## Core Concept C: Validation, Error Handling & Cross-Browser Behavior

Compute pipelines fail differently from CPU code: errors surface asynchronously through the validation and device-loss channels rather than as synchronous exceptions. A production pipeline must scope these explicitly. Wrapping buffer and pipeline creation in `pushErrorScope`/`popErrorScope` converts silent validation failures into actionable diagnostics, while a `device.lost` handler distinguishes a recoverable context teardown (tab backgrounded, driver reset) from an unrecoverable one.

```typescript
async function buildPipelineSafely(device: GPUDevice, module: GPUShaderModule) {
  device.pushErrorScope("validation");

  const pipeline = device.createComputePipeline({
    label: "geometry-cull",
    layout: "auto",
    compute: { module, entryPoint: "cull" },
  });

  const error = await device.popErrorScope();
  if (error) {
    // Surface the exact WGSL/layout mismatch instead of a blank canvas.
    throw new Error(`Compute pipeline validation failed: ${error.message}`);
  }

  // Driver resets and GPU process crashes arrive here, not as thrown errors.
  device.lost.then((info) => {
    if (info.reason !== "destroyed") {
      console.warn(`GPUDevice lost (${info.reason}); re-initializing.`);
      // Re-acquire adapter + device and rebuild all GPU resources.
    }
  });

  return pipeline;
}
```

Cross-browser behavior is the other half of robustness. Adapter limits differ widely — `maxStorageBufferBindingSize`, `maxComputeWorkgroupStorageSize`, and `maxBufferSize` are routinely lower on mobile and on integrated GPUs than on discrete desktop hardware — so a pipeline that assumes desktop limits will throw validation errors on phones. Query the adapter's reported limits at startup and size buffers and workgroups against the real numbers rather than constants. Where WebGPU is unavailable entirely or compute support is too limited, the pipeline must degrade gracefully; the [browser support and fallback routing](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/) reference covers the detection logic and the WebGL 2.0 fallback path for environments without a usable compute queue. Feature gating with `navigator.gpu.requestAdapter()` capability checks lets a single build target both first-class and degraded clients.

## Production Deployment Considerations

## Choosing a primitive before choosing a kernel

Most spatial work on the GPU decomposes into a very small set of parallel primitives, and picking the right one up front saves more time than tuning the kernel afterwards. A *map* applies the same arithmetic to every element independently — reprojection, predicate evaluation, colour ramp lookup — and is the easiest case, because there is no communication between invocations at all. A *reduction* collapses many elements into few, which is what a bounding-box computation or a total count is. A *scan*, or prefix sum, produces a running total and is the primitive that turns a sparse pass/fail mask into dense output. A *sort* imposes an ordering, and on spatial data that ordering is almost always a space-filling curve.

The practical consequence is that a CPU algorithm rarely ports directly. A CPU quadtree build walks a tree and allocates nodes; the GPU version sorts Morton keys and then finds boundaries, which is a sort followed by a map and looks nothing like the original code. Recognising that a problem is "a sort followed by a scan" is what makes it tractable, and searching for the GPU version of a specific data structure usually is not.

The cost ordering between the four is worth memorising, because it decides which passes are worth avoiding. A map costs roughly one memory read plus arithmetic per element and is bandwidth-bound. A reduction and a scan both cost a logarithmic number of passes over the data, or one pass with workgroup-level cooperation, and in practice run at a small multiple of a map. A sort is the expensive one — a radix sort over 32-bit keys is several passes over the whole array — which is why a pipeline that sorts once and reuses the ordering for several frames tends to beat one that re-sorts per frame.

## Where the compute stage sits in a frame

A production frame does not run compute in isolation; it interleaves it with uploads and rasterization, and the ordering constraints are what make the frame either tight or full of bubbles. The general shape that works is: record every buffer copy for newly arrived tiles first, then every compute pass, then the render passes, all into one command encoder and one submission.

Putting the copies first matters because a copy recorded after a compute pass that reads the destination buffer is a read-after-write hazard the ordering guarantee will resolve in the wrong direction — the compute pass reads the old bytes, which is correct by the rules and wrong for the application. Putting all the compute passes together matters less for correctness and more for the driver: consecutive compute passes avoid the state thrash of switching between compute and raster pipelines several times in a frame.

The one thing that must not appear anywhere in that sequence is a buffer map. `mapAsync` resolves when the GPU has finished with the buffer, so awaiting it inside the frame turns the whole pipeline synchronous. Results that the CPU genuinely needs — a picked feature id, a cluster count for a legend — should be read from a ring of readback buffers written two or three frames earlier, which costs staleness the user cannot perceive and saves a stall they can.

## Validation while a kernel is under development

Spatial compute kernels fail quietly more often than they fail loudly, because out-of-bounds reads return zero and out-of-bounds writes are dropped. Three habits catch most of it before it reaches a map.

The first is to keep a small CPU reference implementation of every kernel and a fixture of a few thousand records, and to compare the two outputs element by element in a test. It is slow and it does not need to be fast; it needs to run in CI. The second is to write the element count into the output buffer alongside the data, so a mismatch between what the kernel thinks it processed and what the host thinks it dispatched shows up as a number rather than as missing geometry. The third is to run development builds inside `device.pushErrorScope("validation")` around every resource creation and submission, and to log the scope's result — a validation error names the binding and the reason, which is the difference between a five-minute fix and an afternoon.

Error scopes are cheap enough to leave enabled in a staging build and expensive enough to remove in production, so gate them on a build flag rather than deleting them once a kernel works.

Deploying spatial compute pipelines at scale is governed by three budgets: frame time, VRAM, and CPU/GPU synchronization. For interactive maps targeting 60 fps, the entire compute-plus-render cycle must complete within roughly 16 ms; compute-heavy passes such as clustering should therefore be amortized across frames using the asynchronous dispatch patterns above rather than run to completion in a single frame. Timestamp queries (where the `timestamp-query` feature is available) give per-pass GPU timings so the budget can be measured rather than guessed.

VRAM is the hard ceiling on dataset size. Tracking buffer allocations against the adapter's `maxBufferSize` and total VRAM, and tiling large layers by viewport or zoom level, keeps a session from triggering an out-of-memory device loss. The dispatch-tuning details — workgroup occupancy, 16-byte offset alignment, and minimizing divergent branching — are collected in the [optimization flags for compute dispatches](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/optimization-flags-for-compute-dispatches/) reference, and a well-tuned pipeline commonly reaches 2–5× the throughput of a naive one on sparse or irregularly distributed features.

Synchronization is the subtlest budget. Read-back via `mapAsync` stalls the pipeline whenever it is awaited inside a frame; confine it to explicit export actions, double-buffer any buffer that must be both written by compute and read by the CPU, and rely on intra-submission pass ordering for the compute-to-render handoff instead of manual fences. As browser vendors converge on next-generation graphics APIs and the WebGPU specification stabilizes subgroup operations and larger storage limits, pipelines built around strict memory alignment, explicit synchronization, and modular WGSL composition will remain performant and portable across the evolving ecosystem.

## What does not belong on the GPU

It is worth closing with the negative space, because a section like this can read as an argument that everything should move to a compute pass. Three categories genuinely should not.

Anything inherently sequential is the first. Label placement with collision resolution, route finding along a network, and topology repair all depend on the result of the previous decision, and a GPU that can run ten thousand lanes in parallel has nothing to offer a problem that can only run one. The GPU version of these is usually a reformulation rather than a port, and if the reformulation is not obvious the CPU version is the right answer.

Anything whose result the CPU needs immediately is the second. A hit test under the cursor, a feature id for a tooltip, a count for a legend the user is watching — each of these costs a readback, and a readback inside the frame is a synchronisation point that costs more than any amount of parallel arithmetic saved. If the answer must be known this frame, compute it on the CPU on the subset that matters.

Anything small is the third, and it is the one people get wrong most often. A dispatch has fixed overhead in the tens of microseconds, so a kernel over four hundred elements spends nearly all its time on the pass rather than the work. The threshold moves with hardware, but the shape of the rule does not: below a few thousand elements, measure before assuming the GPU wins.

## Explore the Geometry Pipeline References

Each stage of the pipeline above has a dedicated, implementation-level reference:

- [Geometry Filtering with WGSL Compute Shaders](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/) — buffer layout, predicate kernels, and atomic stream compaction for culling millions of features per frame.
- [Async Dispatch Patterns for Spatial Clustering](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/async-dispatch-patterns-for-spatial-clustering/) — chaining compute passes with `onSubmittedWorkDone()` and timestamp queries to refine clusters across frames without dropping the frame budget.
- [Spatial Aggregation in GPU Memory](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/) — parallel reduction passes for zonal statistics, attribute summation, and spatial joins using workgroup-shared memory.
- [Optimization Flags for Compute Dispatches](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/optimization-flags-for-compute-dispatches/) — pipeline descriptor tuning, offset alignment, workgroup occupancy, and branch-divergence control for measurable throughput gains.
- [WGSL Spatial Algorithms on the GPU](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/) — parallel quadtree construction, on-GPU viewport culling, and stream-compaction LOD built as WGSL compute kernels.
- **[GPU sorting and prefix sums for spatial data](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/gpu-sorting-and-prefix-sums-for-spatial-data/)** — the scan that turns a mask into offsets and the Morton sort that turns scattered points into locality; almost every algorithm here is built from the two.

## Related

- [WebGPU Architecture for Spatial Visualization](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/) — device initialization, compute-vs-render fundamentals, buffer alignment, and fallback routing that this pipeline builds on.
- [WebGPU Compute vs Render Pipeline Fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) — where compute shaders sit relative to vertex and fragment stages.
- [Memory Alignment for Spatial Data Buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) — the WGSL stride and offset rules that govern every buffer above.
- [Framework Integration & Backend Synchronization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/) — wiring this pipeline into deck.gl, Cesium, React, and a Python streaming backend.
- [Performance Tuning & Profiling for WebGPU Spatial Pipelines](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/) — timestamp-query profiling and workgroup occupancy tuning for the kernels above.

Up: [Spatial Visualization & WebGPU home](https://www.spatialvisualization.org/)
