---
title: "WebGPU Architecture for Spatial Visualization"
description: "How WebGPU's explicit device, pipeline, and memory model reshapes production GIS rendering: device negotiation, compute/render separation, alignment, and fallback."
slug: webgpu-architecture-for-spatial-visualization
type: overview
breadcrumb: "WebGPU Architecture"
datePublished: 2025-09-15
dateModified: 2026-06-26
---

# WebGPU Architecture for Spatial Visualization

WebGPU is a deliberate break from the implicit, global state machine of WebGL: instead of a single driver-managed context that hides allocation, synchronization, and scheduling, it exposes an explicit, low-level graphics-and-compute API where the application owns device negotiation, command submission, and memory layout. For spatial visualization workloads — real-time LiDAR point clouds, dynamic choropleth mapping, vector tile rasterization, on-GPU coordinate reprojection — that explicitness converts directly into deterministic frame times, lower CPU overhead, and predictable VRAM footprints. This guide maps the full architecture an engineering team needs to put WebGPU into production GIS: how a device is acquired and validated against continental dataset scales, how compute and rasterization stages are kept separate yet synchronized inside one command buffer, how spatial buffers are laid out to satisfy the hardware memory model, and how a deployment survives uneven browser and driver maturity. Each section ends by pointing to the detailed reference page that owns that topic, so this page works as both an architectural overview and the entry point into the rest of the section.

## Architecture overview

A spatial WebGPU application is a directed flow from CPU-side data preparation through GPU compute transformation into a render pass, with an explicit fallback branch when the platform cannot supply a conformant device. The stages below are the load-bearing ones; every later section drills into one of them.

<figure>
<svg viewBox="0 0 1200 380" role="img" aria-labelledby="arch-title arch-desc" xmlns="http://www.w3.org/2000/svg" style="max-width:100%;height:auto;font-family:var(--font-sans,system-ui,sans-serif)">
  <title id="arch-title">WebGPU spatial rendering pipeline with fallback branch</title>
  <desc id="arch-desc">Data flows left to right through six stages: CPU data prep decodes GeoParquet or Arrow and packs typed arrays; device negotiation calls requestAdapter and requestDevice with capability limits; GPU buffers move data from staging to storage over PCIe; a compute pass reprojects, indexes and culls features into a storage buffer; a render pass does vertex and fragment work with a depth test; and the canvas presents the frame. A branch from device negotiation, taken when navigator.gpu is missing or validation fails, diverts to a WebGL 2.0 then Canvas 2D fallback path that targets the same canvas.</desc>
  <defs>
    <marker id="arch-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0,0 L10,5 L0,10 z" fill="currentColor"></path>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="1200" height="380" fill="var(--canvas,#fbf8f2)"/>
  <!-- connecting arrows (drawn under boxes) -->
  <g fill="none" stroke="currentColor" stroke-width="2" marker-end="url(#arch-arrow)" opacity="0.7">
    <line x1="194" y1="98" x2="214" y2="98"></line>
    <line x1="390" y1="98" x2="410" y2="98"></line>
    <line x1="586" y1="98" x2="606" y2="98"></line>
    <line x1="782" y1="98" x2="802" y2="98"></line>
    <line x1="978" y1="98" x2="998" y2="98"></line>
  </g>
  <!-- fallback branch arrow -->
  <g fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray="5 4" marker-end="url(#arch-arrow)" opacity="0.7">
    <path d="M303,150 L303,250"></path>
  </g>
  <text x="315" y="196" font-size="11" fill="currentColor" opacity="0.85">no navigator.gpu /</text>
  <text x="315" y="210" font-size="11" fill="currentColor" opacity="0.85">validation fail</text>
  <!-- Stage 1: CPU data prep (violet) -->
  <g>
    <rect x="22" y="46" width="170" height="104" rx="10" fill="#6a4a9c" fill-opacity="0.07" stroke="currentColor" stroke-opacity="0.22"></rect>
    <rect x="30" y="56" width="4" height="84" rx="2" fill="#6a4a9c"></rect>
    <text x="44" y="80" font-size="13" font-weight="600" fill="currentColor">CPU data prep</text>
    <text x="44" y="104" font-size="10.5" fill="currentColor" opacity="0.78">GeoParquet / Arrow</text>
    <text x="44" y="120" font-size="10.5" fill="currentColor" opacity="0.78">typed-array packing</text>
  </g>
  <!-- Stage 2: Device negotiation (gold) -->
  <g>
    <rect x="218" y="46" width="170" height="104" rx="10" fill="#d99b27" fill-opacity="0.09" stroke="currentColor" stroke-opacity="0.22"></rect>
    <rect x="226" y="56" width="4" height="84" rx="2" fill="#d99b27"></rect>
    <text x="240" y="80" font-size="13" font-weight="600" fill="currentColor">Device negotiation</text>
    <text x="240" y="104" font-size="10.5" fill="currentColor" opacity="0.78">requestAdapter /</text>
    <text x="240" y="120" font-size="10.5" fill="currentColor" opacity="0.78">requestDevice + limits</text>
  </g>
  <!-- Stage 3: GPU buffers (teal) -->
  <g>
    <rect x="414" y="46" width="170" height="104" rx="10" fill="#156a73" fill-opacity="0.08" stroke="currentColor" stroke-opacity="0.22"></rect>
    <rect x="422" y="56" width="4" height="84" rx="2" fill="#156a73"></rect>
    <text x="436" y="80" font-size="13" font-weight="600" fill="currentColor">GPU buffers</text>
    <text x="436" y="104" font-size="10.5" fill="currentColor" opacity="0.78">staging &#8594; storage</text>
    <text x="436" y="120" font-size="10.5" fill="currentColor" opacity="0.78">upload over PCIe</text>
  </g>
  <!-- Stage 4: Compute pass (moss) -->
  <g>
    <rect x="610" y="46" width="170" height="104" rx="10" fill="#4b8b6a" fill-opacity="0.09" stroke="currentColor" stroke-opacity="0.22"></rect>
    <rect x="618" y="56" width="4" height="84" rx="2" fill="#4b8b6a"></rect>
    <text x="632" y="80" font-size="13" font-weight="600" fill="currentColor">Compute pass</text>
    <text x="632" y="104" font-size="10.5" fill="currentColor" opacity="0.78">reproject &#183; index &#183; cull</text>
    <text x="632" y="120" font-size="10.5" fill="currentColor" opacity="0.78">&#8594; storage buffer</text>
  </g>
  <!-- Stage 5: Render pass (coral) -->
  <g>
    <rect x="806" y="46" width="170" height="104" rx="10" fill="#e0644d" fill-opacity="0.09" stroke="currentColor" stroke-opacity="0.22"></rect>
    <rect x="814" y="56" width="4" height="84" rx="2" fill="#e0644d"></rect>
    <text x="828" y="80" font-size="13" font-weight="600" fill="currentColor">Render pass</text>
    <text x="828" y="104" font-size="10.5" fill="currentColor" opacity="0.78">vertex &#183; fragment</text>
    <text x="828" y="120" font-size="10.5" fill="currentColor" opacity="0.78">depth test</text>
  </g>
  <!-- Stage 6: Canvas (ink) -->
  <g>
    <rect x="1002" y="46" width="170" height="104" rx="10" fill="currentColor" fill-opacity="0.05" stroke="currentColor" stroke-opacity="0.30"></rect>
    <rect x="1010" y="56" width="4" height="84" rx="2" fill="currentColor"></rect>
    <text x="1024" y="80" font-size="13" font-weight="600" fill="currentColor">Canvas</text>
    <text x="1024" y="104" font-size="10.5" fill="currentColor" opacity="0.78">presented frame</text>
  </g>
  <!-- Fallback box -->
  <g>
    <rect x="210" y="250" width="430" height="70" rx="10" fill="#d99b27" fill-opacity="0.06" stroke="currentColor" stroke-opacity="0.22" stroke-dasharray="5 4"></rect>
    <text x="226" y="280" font-size="13" font-weight="600" fill="currentColor">Fallback path (unified render interface)</text>
    <text x="226" y="302" font-size="11" fill="currentColor" opacity="0.82">WebGL 2.0 &#8594; Canvas 2D &#8594; same canvas</text>
  </g>
  <!-- Legend -->
  <g font-size="10.5" fill="currentColor">
    <rect x="22" y="348" width="11" height="11" rx="2" fill="#6a4a9c"></rect><text x="39" y="357" opacity="0.85">CPU prep</text>
    <rect x="142" y="348" width="11" height="11" rx="2" fill="#d99b27"></rect><text x="159" y="357" opacity="0.85">Negotiation</text>
    <rect x="282" y="348" width="11" height="11" rx="2" fill="#156a73"></rect><text x="299" y="357" opacity="0.85">GPU storage</text>
    <rect x="422" y="348" width="11" height="11" rx="2" fill="#4b8b6a"></rect><text x="439" y="357" opacity="0.85">Compute</text>
    <rect x="542" y="348" width="11" height="11" rx="2" fill="#e0644d"></rect><text x="559" y="357" opacity="0.85">Render</text>
  </g>
</svg>
<figcaption>The production WebGPU spatial pipeline: a left-to-right flow from CPU data prep through device negotiation, GPU buffers, the compute pass, the render pass, and the canvas, with a dashed branch from device negotiation to a WebGL 2.0 / Canvas 2D fallback when no conformant device is available.</figcaption>
</figure>

The arrows in that flow are not free. Each CPU→GPU transition is a copy across the PCIe boundary; each compute→render handoff is a synchronization point the application must reason about explicitly. The remainder of this guide treats those transitions as the real engineering surface, because at continental data scale they — not raw shader arithmetic — determine whether a map holds its frame budget.

## Core concept A: explicit device initialization and capability negotiation

Every WebGPU spatial pipeline begins with adapter selection and device creation, and unlike WebGL's single-context model the application must negotiate hardware capabilities, queue behavior, and resource limits up front. `navigator.gpu.requestAdapter()` returns a `GPUAdapter` describing the physical GPU; `adapter.requestDevice()` then produces the logical `GPUDevice` through which all work is issued. For GIS workloads that process continental-scale datasets, the decisive step happens between those two calls: you inspect `adapter.limits` and request a device whose limits are large enough for your coordinate arrays, spatial indices, and transformation matrices, rather than accepting the conservative defaults the spec guarantees on every device.

The limits that matter most for spatial data are the ones that bound how much geometry a single buffer or dispatch can touch.

| Limit / feature | Spec default (guaranteed) | Why it matters for spatial data |
| --- | --- | --- |
| `maxBufferSize` | 268,435,456 bytes (256 MiB) | Caps a single coordinate or vertex buffer; large GeoJSON/point-cloud tiles exceed it and must be split or have the limit raised. |
| `maxStorageBufferBindingSize` | 134,217,728 bytes (128 MiB) | Bounds how much of a storage buffer a compute pass can bind at once for reprojection or indexing. |
| `maxComputeWorkgroupsPerDimension` | 65,535 | Limits how many workgroups one `dispatchWorkgroups` call can launch — relevant when one invocation handles one feature. |
| `maxComputeInvocationsPerWorkgroup` | 256 | Caps `@workgroup_size` totals for spatial kernels. |
| `timestamp-query` (feature) | optional | Enables frame-level GPU profiling; request it explicitly or it is unavailable. |
| `float32-filterable` (feature) | optional | Allows linear filtering of f32 textures for high-precision elevation/raster sampling. |

Because devices differ, initialization is a validation sequence, not a fixed recipe: query the adapter, compare its limits against the scale of the dataset you intend to load, request exactly the limits and optional features you need, and fail loudly if they are unavailable before you allocate a single buffer. The pattern below is the minimum viable negotiation.

```typescript
async function acquireSpatialDevice(): Promise<GPUDevice> {
  if (!navigator.gpu) {
    throw new Error("WebGPU unavailable: route to fallback renderer");
  }

  const adapter = await navigator.gpu.requestAdapter({
    powerPreference: "high-performance", // prefer discrete GPU for large tiles
  });
  if (!adapter) {
    throw new Error("No adapter: route to fallback renderer");
  }

  // Size requirements against the largest tile we intend to stream.
  const requiredStorage = 192 * 1024 * 1024; // 192 MiB coordinate buffer
  if (adapter.limits.maxStorageBufferBindingSize < requiredStorage) {
    throw new Error("Adapter cannot bind the working coordinate buffer");
  }

  const wantTimestamps = adapter.features.has("timestamp-query");

  return adapter.requestDevice({
    requiredLimits: {
      maxStorageBufferBindingSize: requiredStorage,
      maxBufferSize: requiredStorage,
    },
    requiredFeatures: wantTimestamps ? ["timestamp-query"] : [],
  });
}
```

Requesting a limit you do not actually need is not free — the implementation may select a less efficient memory tier — so size requests to the real working set. Failing to align device limits with spatial data volumes produces some of the most confusing bugs in the stack: silent buffer truncation, pipeline compilation failures, or an unhandled `GPUValidationError` raised asynchronously from a later submission. The full validation workflow, including how to probe limits progressively and degrade dataset resolution when an adapter falls short, is the subject of [initializing WebGPU devices for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/). Device acquisition can also stall under driver load, which is why long-running map apps lean on a [device polling and re-acquisition loop](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/setting-up-webgpu-device-polling-for-gis-apps/) rather than a one-shot request. The [W3C WebGPU specification](https://www.w3.org/TR/webgpu/) is the authoritative reference for limit defaults and feature flags.

## Core concept B: pipeline separation and the command submission model

WebGPU's most consequential architectural decision for spatial work is the hard separation between general-purpose computation and rasterized output. WebGL forced developers to abuse fragment shaders and framebuffer feedback loops to do anything compute-like; WebGPU instead provides a dedicated [compute pipeline](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) that runs independently of the rendering context. The architectural payoff is a clean division of labor: compute pipelines handle the heavy spatial transformations — coordinate projection, on-GPU spatial indexing such as quadtree or grid-bucket generation, attribute interpolation, viewport culling — while render pipelines consume the already-transformed buffers for vertex assembly, depth testing, and fragment shading. Neither stage pays for the other's fixed-function state.

A compute pipeline is comparatively cheap to describe: an entry point and a bind group layout. A render pipeline is heavier, demanding vertex buffer layouts, primitive topology, multisample state, and color/depth attachment formats. The decisive efficiency, though, comes from how the two are submitted. A single `GPUCommandEncoder` records both a compute pass and a render pass into one `GPUCommandBuffer`, and within that buffer WebGPU guarantees ordering: every compute pass completes before a later render pass in the same submission reads its outputs. That lets a transformed storage buffer become a vertex source with no CPU round-trip and no manual fence.

<figure>
<svg viewBox="0 0 860 300" role="img" aria-labelledby="cmdbuf-t cmdbuf-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="cmdbuf-t">Compute and render passes recorded into one command buffer</title>
  <desc id="cmdbuf-d">A dashed container labelled "one GPUCommandBuffer, one submission" holds a compute pass on the left and a render pass on the right. The compute pass reprojects, indexes and culls features and writes a storage buffer; an arrow labelled "ordering guaranteed" runs from the compute pass to the render pass, which pulls that same buffer as vertex input with no readback and no fence. Below both, a shared box named features_out shows the storage buffer staying resident in VRAM, with an arrow in from the compute pass and an arrow out to the render pass. A caption line underneath reads that queue.submit of the finished encoder gives the GPU one ordered stream.</desc>
  <defs>
    <marker id="cb-arr" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="860" height="300" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="26" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">ONE GPUCommandBuffer · ONE SUBMISSION</text>
  <rect x="24" y="40" width="812" height="210" rx="14" fill="none" stroke="var(--teal)" stroke-width="1.6" stroke-dasharray="6 5" opacity="0.75"/>
  <g stroke="currentColor" stroke-width="2" fill="none" marker-end="url(#cb-arr)">
    <line x1="360" y1="124" x2="498" y2="124"/>
    <path d="M206 176 L206 214 L274 214"/>
    <path d="M586 214 L654 214 L654 182"/>
  </g>
  <g font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8" text-anchor="middle">
    <text x="430" y="100">ordering</text>
    <text x="430" y="114">guaranteed</text>
  </g>
  <rect x="56" y="72" width="300" height="104" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="206" y="102" text-anchor="middle" font-size="13.5" font-weight="700" fill="var(--ink)">Compute pass</text>
  <text x="206" y="126" text-anchor="middle" font-size="11" fill="var(--ink)">reproject · index · cull</text>
  <text x="206" y="148" text-anchor="middle" font-size="11" fill="var(--ink-soft)">writes the storage buffer</text>
  <rect x="504" y="72" width="300" height="104" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="654" y="102" text-anchor="middle" font-size="13.5" font-weight="700" fill="var(--ink)">Render pass</text>
  <text x="654" y="126" text-anchor="middle" font-size="11" fill="var(--ink)">pulls the same buffer</text>
  <text x="654" y="148" text-anchor="middle" font-size="11" fill="var(--ink-soft)">no readback · no fence</text>
  <rect x="280" y="190" width="300" height="48" rx="9" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="430" y="211" text-anchor="middle" font-size="11.5" font-weight="700" fill="var(--ink)">features_out — storage buffer</text>
  <text x="430" y="229" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">stays resident in VRAM</text>
  <text x="430" y="274" text-anchor="middle" font-size="11" fill="currentColor" opacity="0.8">queue.submit([encoder.finish()]) — the GPU receives one ordered stream</text>
</svg>
<figcaption>Both passes are recorded into a single command buffer, so the compute pass is guaranteed to retire before the render pass reads its output. The transformed features never leave VRAM, and the application writes no fence of its own.</figcaption>
</figure>

```typescript
function encodeFrame(
  device: GPUDevice,
  computePipeline: GPUComputePipeline,
  renderPipeline: GPURenderPipeline,
  computeBind: GPUBindGroup,
  renderBind: GPUBindGroup,
  view: GPUTextureView,
  featureCount: number,
): void {
  const encoder = device.createCommandEncoder();

  // Compute pass: reproject + cull every feature into a storage buffer.
  const cpass = encoder.beginComputePass();
  cpass.setPipeline(computePipeline);
  cpass.setBindGroup(0, computeBind);
  // 256 invocations per workgroup -> ceil(features / 256) workgroups.
  cpass.dispatchWorkgroups(Math.ceil(featureCount / 256));
  cpass.end();

  // Render pass: read the SAME storage buffer as vertex input — no readback.
  const rpass = encoder.beginRenderPass({
    colorAttachments: [{
      view,
      loadOp: "clear",
      storeOp: "store",
      clearValue: { r: 0, g: 0, b: 0, a: 1 },
    }],
  });
  rpass.setPipeline(renderPipeline);
  rpass.setBindGroup(0, renderBind);
  rpass.draw(featureCount);
  rpass.end();

  device.queue.submit([encoder.finish()]); // one submission, ordered
}
```

The performance implication at geospatial scale is large. Reprojecting a few million points on the CPU and re-uploading them every frame saturates the upload bandwidth and blows the frame budget; doing it in a compute pass that writes a storage buffer the render pass reads in place keeps the data resident in VRAM and eliminates the per-frame copy entirely. The workgroup size in the dispatch above (256) is the same value declared in the kernel's `@workgroup_size`, and tuning it to the GPU's occupancy characteristics is where much of the real throughput is won. Choosing when to route geometry through compute versus leaning on fixed-function rasterization, where to place synchronization, and how to size the dispatch are covered in depth in [WebGPU compute vs render pipeline fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/), and the related problem of raising adapter limits so a single dispatch can cover [large GeoJSON datasets](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/how-to-configure-webgpu-adapter-limits-for-large-geojson/) has its own reference. The broader catalogue of GPU-side spatial algorithms — clustering, filtering, tile-parallel kernels — lives under [spatial compute shaders and geometry pipelines](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/).

## Core concept C: memory architecture and spatial data layout

Once data is resident on the GPU, access patterns govern spatial rendering performance more than raw arithmetic throughput. WebGPU exposes explicit control over buffer allocation, which means the application — not a driver heuristic — decides the layout, and that layout decides whether memory reads coalesce or thrash. Unstructured spatial data is especially sensitive: point clouds and irregular mesh grids stored as an array-of-structures force each thread to stride across interleaved fields, whereas a structure-of-arrays (SoA) layout lets a workgroup read one attribute contiguously, coalescing memory transactions and easing register pressure during vertex processing.

The second half of the memory model is alignment. WGSL imposes strict alignment and size rules on uniform and storage buffers, and they do not match the naive C-style packing most developers expect — a `vec3<f32>` aligns to 16 bytes, not 12, and a struct's stride is rounded up to its largest member's alignment. Getting this wrong on a buffer that interleaves longitude/latitude, elevation, and attribute metadata does not silently misread; it raises a validation error or, worse, shifts every field by a few bytes so the map renders subtly wrong. The rules below are the ones spatial buffers hit most often.

| WGSL type | Alignment (bytes) | Size (bytes) | Spatial-data note |
| --- | --- | --- | --- |
| `f32`, `i32`, `u32` | 4 | 4 | A single scalar attribute (e.g. a class id). |
| `vec2<f32>` | 8 | 8 | A packed 2D coordinate — the densest useful unit. |
| `vec3<f32>` | 16 | 12 | Elevation-bearing points waste 4 bytes of padding per vertex. |
| `vec4<f32>` | 16 | 16 | Often preferred over `vec3` precisely to avoid surprise padding. |
| `mat4x4<f32>` | 16 | 64 | One projection/model transform in a uniform block. |
| struct | max member align | round up to align | Stride must be padded; `array<Struct>` inherits the padded stride. |

Because of these rules, packing geographic coordinates densely is a design decision with real cost: storing `(lon, lat)` as a `vec2<f32>` is tight, but adding elevation as a third float in a `vec3` quietly inflates each record by 33% through padding, which across tens of millions of points is hundreds of megabytes of wasted VRAM.

<figure>
<svg viewBox="0 0 880 330" role="img" aria-labelledby="bytes-t bytes-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="bytes-t">Byte layout of a declared versus a packed spatial record</title>
  <desc id="bytes-d">Two byte strips share a ruler marked every four bytes from zero to thirty-two. The upper strip, labelled "as declared", lays out a struct of vec3 f32 position followed by vec2 f32 metadata: four bytes each for pos.x, pos.y and pos.z, then four bytes of padding, then meta.x and meta.y, then eight further bytes of padding to reach the 32-byte struct stride. Twelve of its thirty-two bytes are padding, or 37.5 percent of the buffer. The lower strip, labelled "packed", stores the same five values as two vec2 f32 fields: xy.x, xy.y, zm.x and zm.y fill sixteen bytes with no padding at all, and the record ends at byte sixteen — half the stride, so twice as many points fit per mebibyte of video memory.</desc>
  <rect data-canvas="true" x="0" y="0" width="880" height="330" fill="var(--canvas,#fbf8f2)"/>
  <g font-size="9.5" fill="currentColor" opacity="0.65" text-anchor="middle">
    <text x="200" y="60">0</text><text x="280" y="60">4</text><text x="360" y="60">8</text>
    <text x="440" y="60">12</text><text x="520" y="60">16</text><text x="600" y="60">20</text>
    <text x="680" y="60">24</text><text x="760" y="60">28</text><text x="840" y="60">32</text>
  </g>
  <text x="24" y="60" font-size="9.5" letter-spacing="1" fill="currentColor" opacity="0.6">BYTE OFFSET</text>
  <g stroke-width="1.5">
    <rect x="200" y="76" width="80" height="52" fill="var(--teal-soft)" stroke="var(--teal)"/>
    <rect x="280" y="76" width="80" height="52" fill="var(--teal-soft)" stroke="var(--teal)"/>
    <rect x="360" y="76" width="80" height="52" fill="var(--teal-soft)" stroke="var(--teal)"/>
    <rect x="440" y="76" width="80" height="52" fill="var(--gold-soft)" stroke="var(--gold)"/>
    <rect x="520" y="76" width="80" height="52" fill="var(--moss-soft)" stroke="var(--moss)"/>
    <rect x="600" y="76" width="80" height="52" fill="var(--moss-soft)" stroke="var(--moss)"/>
    <rect x="680" y="76" width="160" height="52" fill="var(--gold-soft)" stroke="var(--gold)"/>
  </g>
  <g font-size="10.5" text-anchor="middle" fill="var(--ink)">
    <text x="240" y="107">pos.x</text><text x="320" y="107">pos.y</text><text x="400" y="107">pos.z</text>
    <text x="480" y="107">pad 4 B</text><text x="560" y="107">meta.x</text><text x="640" y="107">meta.y</text>
    <text x="760" y="107">pad 8 B</text>
  </g>
  <text x="24" y="94" font-size="12" font-weight="700" fill="currentColor">As declared</text>
  <text x="24" y="112" font-size="10.5" fill="currentColor" opacity="0.85" font-family="ui-monospace,Menlo,Consolas,monospace">vec3 + vec2</text>
  <text x="24" y="128" font-size="10" fill="currentColor" opacity="0.7">32-byte stride</text>
  <text x="200" y="152" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">12 of 32 bytes are padding — 37.5% of the buffer is never read</text>
  <g stroke-width="1.5">
    <rect x="200" y="186" width="80" height="52" fill="var(--teal-soft)" stroke="var(--teal)"/>
    <rect x="280" y="186" width="80" height="52" fill="var(--teal-soft)" stroke="var(--teal)"/>
    <rect x="360" y="186" width="80" height="52" fill="var(--moss-soft)" stroke="var(--moss)"/>
    <rect x="440" y="186" width="80" height="52" fill="var(--moss-soft)" stroke="var(--moss)"/>
  </g>
  <g font-size="10.5" text-anchor="middle" fill="var(--ink)">
    <text x="240" y="217">xy.x</text><text x="320" y="217">xy.y</text><text x="400" y="217">zm.x</text><text x="480" y="217">zm.y</text>
  </g>
  <line x1="520" y1="178" x2="520" y2="248" stroke="var(--coral)" stroke-width="1.8" stroke-dasharray="4 4"/>
  <text x="532" y="217" font-size="10.5" fill="currentColor" opacity="0.85">record ends at 16 B</text>
  <text x="24" y="204" font-size="12" font-weight="700" fill="currentColor">Packed</text>
  <text x="24" y="222" font-size="10.5" fill="currentColor" opacity="0.85" font-family="ui-monospace,Menlo,Consolas,monospace">vec2 + vec2</text>
  <text x="24" y="238" font-size="10" fill="currentColor" opacity="0.7">16-byte stride</text>
  <text x="200" y="262" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">zero padding — twice as many points per MiB of VRAM</text>
  <text x="24" y="300" font-size="10.5" fill="currentColor" opacity="0.75">WGSL aligns vec3&lt;f32&gt; to 16 bytes, so the fourth float you never declared is still paid for.</text>
</svg>
<figcaption>The same five floats, laid out two ways. Declaring elevation as the third component of a <code>vec3</code> costs 12 bytes of padding per record; splitting the record into two <code>vec2</code> fields removes every padding byte and halves the stride.</figcaption>
</figure>

The discipline of choosing layouts that satisfy WGSL while staying dense is the subject of [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/), and the narrower task of laying out the per-frame transform block is covered in [structuring uniform buffers for coordinate alignment](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/structuring-uniform-buffers-for-coordinate-alignment/). This is also where the backend meets the GPU: aligning Python-generated GeoParquet or Arrow record batches to GPU memory boundaries before upload eliminates a costly CPU-side repack, a concern that bridges into [framework integration and backend synchronization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/). The [W3C WebGPU editor's draft](https://gpuweb.github.io/gpuweb/) details the full memory model and alignment grammar.

Layout is only half of the memory story; the other half is what the bytes can still represent once they are on the device. WGSL's default float type is `f32`, and a single-precision float carries roughly seven decimal digits. A Web Mercator metre coordinate near the antimeridian needs eight or nine before it is unambiguous, so uploading raw projected coordinates as `f32` quantises vertices onto a grid coarse enough to see: buildings shear, road centrelines stair-step, and the error grows with distance from the origin rather than being uniform across the map. The fix is not a wider type — WGSL has no `f64` — but a change of origin, subtracting a per-tile or per-camera anchor on the CPU in double precision and uploading only the small residual. That technique, and the projection maths that goes with it, is covered under [coordinate precision and projection on the GPU](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/coordinate-precision-and-projection-on-the-gpu/). Raster data has a parallel concern — how tiles are packed into texture arrays and sampled without bleeding across tile seams — which is the subject of [texture and tile atlas management in WebGPU](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/texture-and-tile-atlas-management-in-webgpu/).

Memory and pipelines also share a third, cross-cutting concern: validation and error handling. WebGPU surfaces three failure channels that a spatial app must treat distinctly. `GPUValidationError`, raised through `device.pushErrorScope("validation")`, catches misconfigured descriptors and alignment mistakes — most layout bugs surface here. `GPUOutOfMemoryError` signals that an allocation (a large tile buffer) exceeded what the device can supply and is the trigger for shedding resolution or evicting cached tiles. Device loss, delivered through the `device.lost` promise, fires when a driver resets or the GPU is reclaimed; a long-running map must treat it as recoverable and rebuild its resources rather than crash. Wrapping resource creation in error scopes during development turns silent corruption into a precise, attributable message.

## Production deployment considerations

Moving from a working prototype to a deployed spatial application introduces constraints that the architecture so far only hints at: a hard frame budget, a finite VRAM envelope, and platforms that do not all support WebGPU.

**Frame budget.** A 60 fps map has roughly 16.6 ms per frame for everything — input handling, layout, compute, and render. Treat that as a strict budget split across CPU encoding and GPU execution. The `timestamp-query` feature, requested during device negotiation, lets you bracket compute and render passes and measure GPU time directly rather than inferring it from wall-clock jitter. The practical rule is to keep per-frame compute work bounded by the visible tile set, not the whole dataset, so the budget scales with the viewport rather than the corpus.

<figure>
<svg viewBox="0 0 860 300" role="img" aria-labelledby="budget-t budget-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="budget-t">Modelled frame cost: CPU reprojection against a GPU compute pass</title>
  <desc id="budget-d">Two horizontal stacked bars are drawn against a millisecond axis running from zero to twenty-four, with a dashed line marking the 16.6 millisecond budget of a 60 frames-per-second map. The upper bar, CPU reproject plus re-upload, is built from 11.4 milliseconds of CPU transform, 6.2 milliseconds of PCIe upload and 2.1 milliseconds of render, totalling 19.7 milliseconds and overrunning the budget line. The lower bar, the GPU compute pass, is built from 3.2 milliseconds of encode and compute plus the same 2.1 milliseconds of render, totalling 5.3 milliseconds and finishing well inside the budget. The figure is a model of where the time goes, not a benchmark of a particular device.</desc>
  <rect data-canvas="true" x="0" y="0" width="860" height="300" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="26" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">MODELLED FRAME COST · 2.4 M POINTS</text>
  <line x1="633" y1="56" x2="633" y2="214" stroke="var(--coral)" stroke-width="1.8" stroke-dasharray="5 4"/>
  <text x="633" y="48" text-anchor="middle" font-size="10.5" fill="currentColor" opacity="0.85">16.6 ms — 60 fps budget</text>
  <g stroke-width="1.5">
    <rect x="190" y="76" width="304" height="42" fill="var(--violet-soft)" stroke="var(--violet)"/>
    <rect x="494" y="76" width="165" height="42" fill="var(--gold-soft)" stroke="var(--gold)"/>
    <rect x="659" y="76" width="56" height="42" fill="var(--coral-soft)" stroke="var(--coral)"/>
    <rect x="190" y="144" width="85" height="42" fill="var(--teal-soft)" stroke="var(--teal)"/>
    <rect x="275" y="144" width="56" height="42" fill="var(--coral-soft)" stroke="var(--coral)"/>
  </g>
  <text x="24" y="94" font-size="11.5" font-weight="700" fill="currentColor">CPU reproject</text>
  <text x="24" y="110" font-size="11.5" font-weight="700" fill="currentColor">+ re-upload</text>
  <text x="725" y="103" font-size="11" fill="currentColor" opacity="0.9">19.7 ms</text>
  <text x="24" y="162" font-size="11.5" font-weight="700" fill="currentColor">GPU compute</text>
  <text x="24" y="178" font-size="11.5" font-weight="700" fill="currentColor">pass</text>
  <text x="341" y="171" font-size="11" fill="currentColor" opacity="0.9">5.3 ms</text>
  <line x1="190" y1="222" x2="830" y2="222" stroke="currentColor" stroke-width="1.2" opacity="0.5"/>
  <g font-size="9.5" fill="currentColor" opacity="0.7" text-anchor="middle">
    <text x="190" y="240">0</text><text x="297" y="240">4</text><text x="403" y="240">8</text>
    <text x="510" y="240">12</text><text x="617" y="240">16</text><text x="723" y="240">20</text><text x="830" y="240">24 ms</text>
  </g>
  <g font-size="10" fill="currentColor" opacity="0.85">
    <rect x="190" y="266" width="11" height="11" rx="2" fill="var(--violet-soft)" stroke="var(--violet)"/><text x="207" y="276">CPU transform</text>
    <rect x="350" y="266" width="11" height="11" rx="2" fill="var(--gold-soft)" stroke="var(--gold)"/><text x="367" y="276">PCIe upload</text>
    <rect x="520" y="266" width="11" height="11" rx="2" fill="var(--teal-soft)" stroke="var(--teal)"/><text x="537" y="276">GPU compute pass</text>
    <rect x="700" y="266" width="11" height="11" rx="2" fill="var(--coral-soft)" stroke="var(--coral)"/><text x="717" y="276">render pass</text>
  </g>
</svg>
<figcaption>A model of where a frame goes, not a benchmark: the point is the shape. Transforming on the CPU spends most of the budget before rasterization begins, and the upload segment scales with the dataset, so the bar grows with the corpus. The compute-pass frame scales with the visible tile set instead.</figcaption>
</figure>

**VRAM envelope.** GPU memory is the scarcest resource in a map that streams tiles across zoom levels. Resident tile buffers, spatial indices, and the render target all draw from the same pool, and exceeding it triggers `GPUOutOfMemoryError` rather than graceful spillover. A workable budget treats VRAM like a tile cache with explicit eviction: cap resident bytes, evict by distance from the viewport and zoom delta, and prefer dense buffer layouts (per the alignment rules above) to fit more geometry per megabyte.

**CPU/GPU synchronization at scale.** The single-command-buffer ordering guarantee handles intra-frame dependencies, but cross-frame data movement — streaming a new tile while the current frame renders — needs explicit staging. Map a staging buffer, write new coordinates, and copy into the resident storage buffer with `copyBufferToBuffer` inside the next encoder so the GPU never reads a half-written buffer. `device.queue.onSubmittedWorkDone()` lets the application know when a submission has retired before it recycles a staging buffer, avoiding the read-after-write hazards that produce flickering geometry.

**Submission cadence and backpressure.** A subtler production failure is submitting faster than the GPU retires. Because `queue.submit()` returns immediately, an application that encodes on every `requestAnimationFrame` callback without watching completion can queue several frames of work ahead of the device. The visible symptom is not a dropped frame but latency: the map keeps painting at 60 fps while responding to a pan gesture three frames late, because the frame the user is looking at was encoded 50 ms ago. The remedy is to bound the number of in-flight submissions — typically to two — by tracking `device.queue.onSubmittedWorkDone()` per frame and skipping encode work when the previous frame has not retired. The same counter doubles as an adaptive quality signal: when the in-flight depth stays pinned, shed a level of detail or reduce the resident tile radius rather than letting the queue grow.

**Shader compilation is a load-time cost, not a frame cost.** `createRenderPipelineAsync()` and `createComputePipelineAsync()` exist because pipeline creation can block for tens of milliseconds while the driver compiles WGSL to native ISA. Creating a pipeline lazily on the first frame that needs it — a common pattern when layers are toggled on demand — turns a layer toggle into a visible stall. Build the pipeline set during application start-up, or at least off the critical path, and treat the async variants as the default. Shader modules themselves are cheap to keep around: a `GPUShaderModule` can back several pipelines that differ only in their vertex layout or blend state.

**Cross-browser reality.** WebGPU support is real but uneven across browsers, operating systems, and driver versions, so a production deployment cannot assume a conformant device. The architecture must include a [fallback routing](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/) layer: detect `navigator.gpu`, attempt device acquisition with capability checks, and when either fails, route to a WebGL 2.0 path — or Canvas 2D as a last resort — behind a unified rendering interface so the rest of the application is unaware of which backend is live. The mechanics of building that interface and a concrete [WebGL 2.0 fallback when WebGPU fails](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/implementing-webgl2-fallbacks-when-webgpu-fails/) are documented in that section. The [MDN WebGPU API reference](https://developer.mozilla.org/en-US/docs/Web/API/WebGPU_API) tracks current browser support.

## Reading the architecture end to end

It helps to trace one concrete frame through everything above, because the four concerns — device, pipelines, memory, and fallback — are not independent layers so much as four views of the same object.

A user pans a map showing a 2.4 million point LiDAR set. The viewport change invalidates the visible tile list, so the application asks its tile cache for the newly exposed tiles. Two are already resident in VRAM; one must be fetched. The fetch returns a GeoParquet chunk, which the Python service has already packed to the same field order and stride the WGSL struct declares, so the browser writes it into a mapped staging buffer with no per-record repack. That stride was decided by the alignment rules, and the fact that the staging buffer is 256-byte aligned was decided by the copy rules — two constraints set at design time that now cost nothing at run time.

The frame's encoder then records one compute pass and one render pass. The compute pass reprojects and culls every resident point against the new view matrix, writing survivors into a storage buffer; the render pass binds that same buffer as vertex input. The dispatch size comes from the feature count divided by the workgroup size, and the fact that a single dispatch can cover the whole tile set was guaranteed by the limits requested at device creation. The copy of the newly fetched tile is recorded into the same encoder ahead of the compute pass, so the ordering guarantee — not an application fence — is what stops the compute pass reading a half-written buffer.

Finally, the whole path has an escape hatch. If `navigator.gpu` was absent when the application started, none of the above ran: the same tile cache and the same view matrix drove a WebGL 2.0 renderer behind an identical interface, at lower throughput and with CPU-side culling. That is the architectural test worth applying to any design here — can the layer above tell which backend is live? If it can, the fallback will rot.

## Where to go next in this section

This overview is the entry point to six detailed reference areas. Each one owns a stage of the architecture above.

- **[Initializing WebGPU devices for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/)** — adapter selection, limit probing, optional-feature negotiation, and the [device polling loop](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/setting-up-webgpu-device-polling-for-gis-apps/) that keeps long-running maps alive under driver churn.
- **[WebGPU compute vs render pipeline fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/)** — when to transform geometry in a compute pass versus the rasterizer, bind-group topology, intra-frame synchronization, and [configuring adapter limits for large GeoJSON](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/how-to-configure-webgpu-adapter-limits-for-large-geojson/).
- **[Memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/)** — WGSL alignment and padding rules, SoA layouts for point clouds, and [structuring uniform buffers for coordinate alignment](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/structuring-uniform-buffers-for-coordinate-alignment/).
- **[Browser support and fallback routing strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/)** — feature detection, capability-based routing, graceful degradation, and [implementing WebGL 2.0 fallbacks when WebGPU fails](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/implementing-webgl2-fallbacks-when-webgpu-fails/).
- **[Texture and tile atlas management in WebGPU](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/texture-and-tile-atlas-management-in-webgpu/)** — array layers over a packed atlas, mipmap generation without a `generateMipmap` call, sampler choice at tile seams, and eviction that never stalls the queue.
- **[Coordinate precision and projection on the GPU](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/coordinate-precision-and-projection-on-the-gpu/)** — why `f32` runs out at Web Mercator scale, the relative-to-eye encoding that fixes it, and where the projection itself belongs.

## Conclusion

WebGPU's explicit, low-level architecture redefines how spatial visualization is built and tuned. By decoupling compute transformations from rasterization, forcing the application to negotiate device capabilities up front, and exposing the buffer memory model directly, the API turns a graphics interface into a scalable spatial computation engine. The engineering work is concentrated at the transitions — CPU to GPU, compute to render, frame to frame — and mastering device negotiation, pipeline synchronization, and memory alignment is what lets a map hold its frame budget on hardware ranging from integrated laptop GPUs to discrete workstation cards.

## Related

- [Spatial compute shaders and geometry pipelines](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/) — the GPU-side algorithm catalogue (clustering, geometry filtering, tile-parallel kernels) that runs inside the compute pass described here.
- [WebGPU framework integration and backend synchronization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/) — wiring these pipelines into deck.gl and Cesium, and streaming aligned data from a Python backend.
- [WebGPU compute vs render pipeline fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) — the pipeline-separation reference for this section.
- [Memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) — the buffer-layout reference for this section.

Up: [Home](https://www.spatialvisualization.org/)
