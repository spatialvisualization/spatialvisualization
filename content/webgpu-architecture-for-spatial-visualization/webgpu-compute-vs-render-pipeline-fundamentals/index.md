---
title: "WebGPU Compute vs Render Pipeline Fundamentals"
description: "How WebGPU separates compute from rasterization for spatial workloads: pipeline creation, shared bind groups, zero-copy hand-off, and validation errors at scale."
slug: webgpu-compute-vs-render-pipeline-fundamentals
type: guide
breadcrumb: "Compute vs Render Pipelines"
datePublished: 2025-09-15
dateModified: 2026-06-26
---

# WebGPU Compute vs Render Pipeline Fundamentals for Spatial Workloads

A common breaking point in production GIS rendering is the moment a coordinate array needs both *transformation* and *display* in the same frame: a continental vector tile must be reprojected, culled, and indexed, then drawn — at 60 fps, without copying millions of vertices back to the CPU between steps. WebGPU resolves this by explicitly decoupling general-purpose GPU computation from rasterized output. Where WebGL forced developers to abuse fragment shaders for compute via framebuffer feedback loops, WebGPU exposes dedicated compute pipelines that run independently of any rendering context. A compute pipeline executes arbitrary data transformations — coordinate reprojection, spatial indexing, viewport culling, tile generation — without rasterization overhead; a render pipeline is optimized for vertex assembly, primitive clipping, and fragment shading, making it the right stage for final map rendering, heatmap compositing, and vector overlay draws. Getting the boundary between the two right is what lets a spatial engine hand a freshly transformed buffer straight from a compute pass into a draw call with zero round-trips. This page is part of the broader [WebGPU Architecture for Spatial Visualization](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/) reference.

<svg viewBox="0 0 800 400" role="img" aria-label="Data-flow diagram showing a spatial dataset uploaded from the CPU into GPU buffers, transformed by a compute pass, then handed zero-copy to a render pass that draws to the canvas framebuffer." xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;max-width:800px;font-family:inherit">
  <title>WebGPU compute-to-render data flow for spatial buffers</title>
  <desc>Top row, left to right: a spatial dataset (coords and attributes) is uploaded to a staging GPUBuffer on the CPU side, copied via copyBufferToBuffer into a storage GPUBuffer on the GPU, then read by an @compute pass that reprojects, culls and indexes it. The compute pass writes a transformed storage buffer, which is bound zero-copy as vertex input to a @vertex/@fragment render pass that outputs to the canvas framebuffer.</desc>
  <defs>
    <marker id="wgArrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0,0 L10,5 L0,10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="800" height="400" fill="var(--canvas,#fbf8f2)"/>
  <!-- Top row: CPU upload then GPU storage -->
  <!-- DS -->
  <g>
    <rect x="16" y="54" width="168" height="64" rx="7" fill="currentColor" fill-opacity="0.05" stroke="currentColor" stroke-opacity="0.35"/>
    <rect x="16" y="54" width="168" height="5" rx="2.5" fill="#d99b27"/>
    <text x="100" y="84" text-anchor="middle" fill="currentColor" font-size="14" font-weight="600">Spatial dataset</text>
    <text x="100" y="103" text-anchor="middle" fill="currentColor" fill-opacity="0.75" font-size="11.5">coords · attributes</text>
  </g>
  <!-- STG -->
  <g>
    <rect x="204" y="54" width="168" height="64" rx="7" fill="currentColor" fill-opacity="0.05" stroke="currentColor" stroke-opacity="0.35"/>
    <rect x="204" y="54" width="168" height="5" rx="2.5" fill="#d99b27"/>
    <text x="288" y="84" text-anchor="middle" fill="currentColor" font-size="14" font-weight="600">Staging</text>
    <text x="288" y="103" text-anchor="middle" fill="currentColor" fill-opacity="0.75" font-size="11.5">GPUBuffer</text>
  </g>
  <!-- ST -->
  <g>
    <rect x="392" y="54" width="168" height="64" rx="7" fill="currentColor" fill-opacity="0.05" stroke="currentColor" stroke-opacity="0.35"/>
    <rect x="392" y="54" width="168" height="5" rx="2.5" fill="#156a73"/>
    <text x="476" y="84" text-anchor="middle" fill="currentColor" font-size="14" font-weight="600">Storage</text>
    <text x="476" y="103" text-anchor="middle" fill="currentColor" fill-opacity="0.75" font-size="11.5">GPUBuffer</text>
  </g>
  <!-- CP -->
  <g>
    <rect x="580" y="54" width="168" height="64" rx="7" fill="currentColor" fill-opacity="0.05" stroke="currentColor" stroke-opacity="0.35"/>
    <rect x="580" y="54" width="168" height="5" rx="2.5" fill="#e0644d"/>
    <text x="664" y="84" text-anchor="middle" fill="currentColor" font-size="14" font-weight="600">@compute</text>
    <text x="664" y="103" text-anchor="middle" fill="currentColor" fill-opacity="0.75" font-size="11.5">reproject · cull · index</text>
  </g>
  <!-- Bottom row: transformed buffer to render -->
  <!-- SBO -->
  <g>
    <rect x="580" y="240" width="168" height="64" rx="7" fill="currentColor" fill-opacity="0.05" stroke="currentColor" stroke-opacity="0.35"/>
    <rect x="580" y="240" width="168" height="5" rx="2.5" fill="#156a73"/>
    <text x="664" y="270" text-anchor="middle" fill="currentColor" font-size="14" font-weight="600">Storage buffer</text>
    <text x="664" y="289" text-anchor="middle" fill="currentColor" fill-opacity="0.75" font-size="11.5">(transformed)</text>
  </g>
  <!-- RP -->
  <g>
    <rect x="392" y="240" width="168" height="64" rx="7" fill="currentColor" fill-opacity="0.05" stroke="currentColor" stroke-opacity="0.35"/>
    <rect x="392" y="240" width="168" height="5" rx="2.5" fill="#6a4a9c"/>
    <text x="476" y="270" text-anchor="middle" fill="currentColor" font-size="14" font-weight="600">@vertex / @fragment</text>
    <text x="476" y="289" text-anchor="middle" fill="currentColor" fill-opacity="0.75" font-size="11.5">render pass</text>
  </g>
  <!-- FB -->
  <g>
    <rect x="204" y="240" width="168" height="64" rx="7" fill="currentColor" fill-opacity="0.05" stroke="currentColor" stroke-opacity="0.35"/>
    <rect x="204" y="240" width="168" height="5" rx="2.5" fill="#6a4a9c"/>
    <text x="288" y="270" text-anchor="middle" fill="currentColor" font-size="14" font-weight="600">Canvas</text>
    <text x="288" y="289" text-anchor="middle" fill="currentColor" fill-opacity="0.75" font-size="11.5">framebuffer</text>
  </g>
  <!-- Edges -->
  <g stroke="currentColor" stroke-width="1.6" fill="none">
    <line x1="184" y1="86" x2="200" y2="86" marker-end="url(#wgArrow)"/>
    <line x1="372" y1="86" x2="388" y2="86" marker-end="url(#wgArrow)"/>
    <line x1="560" y1="86" x2="576" y2="86" marker-end="url(#wgArrow)"/>
    <line x1="664" y1="118" x2="664" y2="236" marker-end="url(#wgArrow)"/>
    <line x1="392" y1="272" x2="372" y2="272" marker-end="url(#wgArrow)"/>
  </g>
  <!-- Zero-copy hand-off, emphasised dashed -->
  <line x1="580" y1="272" x2="564" y2="272" stroke="currentColor" stroke-width="2" stroke-dasharray="5 4" fill="none" marker-end="url(#wgArrow)"/>
  <!-- Edge labels -->
  <text x="382" y="44" text-anchor="middle" fill="currentColor" fill-opacity="0.8" font-size="10.5" font-style="italic">copyBufferToBuffer</text>
  <text x="572" y="230" text-anchor="middle" fill="currentColor" fill-opacity="0.85" font-size="10.5" font-weight="600">zero-copy vertex bind</text>
  <!-- Legend -->
  <g font-size="11.5">
    <rect x="40" y="358" width="14" height="14" rx="3" fill="#d99b27"/>
    <text x="60" y="369" fill="currentColor" fill-opacity="0.8">CPU upload</text>
    <rect x="200" y="358" width="14" height="14" rx="3" fill="#156a73"/>
    <text x="220" y="369" fill="currentColor" fill-opacity="0.8">GPU storage</text>
    <rect x="370" y="358" width="14" height="14" rx="3" fill="#e0644d"/>
    <text x="390" y="369" fill="currentColor" fill-opacity="0.8">Compute pass</text>
    <rect x="540" y="358" width="14" height="14" rx="3" fill="#6a4a9c"/>
    <text x="560" y="369" fill="currentColor" fill-opacity="0.8">Render pass</text>
  </g>
</svg>

## Prerequisites

This page assumes you can already stand up a device and submit a frame. Before working through the implementation below, you should have:

1. **A working device handle.** You can call `navigator.gpu.requestAdapter()` and `adapter.requestDevice()` and hold a valid `GPUDevice`. If acquisition is flaky under driver load, set that up first via [Initializing WebGPU Devices for GIS Workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/) and the retry orchestration in [Setting Up WebGPU Device Polling for GIS Apps](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/setting-up-webgpu-device-polling-for-gis-apps/).
2. **A browser with a conformant implementation.** Chrome/Edge 113+ or any Chromium with WebGPU enabled; Firefox 141+ and Safari 18+ ship it but with differing limits. Sessions that cannot supply a conformant device need [Browser Support & Fallback Routing Strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/).
3. **WGSL fluency at the entry-point level.** You can read a `@compute` and a `@vertex`/`@fragment` shader and know what `@group`/`@binding` mean.
4. **Data already in a typed array.** Coordinates arrive as a `Float32Array` (or are decoded from GeoParquet/Arrow on the backend) — this page covers what happens once those bytes are GPU-resident, not the decode step.
5. **Familiarity with WGSL memory rules.** Buffer interop below relies on the alignment constraints detailed in [Memory Alignment for Spatial Data Buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/).

## Pipeline descriptor reference

The lifecycle divergence between the two pipeline kinds begins at creation. A compute pipeline needs only a compute stage and a bind group layout; a render pipeline demands full vertex state, primitive topology, multisample configuration, and color/depth attachment formats. The table below summarizes the descriptor surface that matters for spatial data.

| Concern | Compute pipeline | Render pipeline |
| --- | --- | --- |
| Descriptor | `GPUComputePipelineDescriptor` | `GPURenderPipelineDescriptor` |
| Required stage(s) | `compute.entryPoint` | `vertex.entryPoint` (+ usually `fragment`) |
| Topology / attachments | none | `primitive.topology`, `targets[]`, `depthStencil` |
| Buffer usage flags | `STORAGE` (+ `COPY_DST`/`COPY_SRC`) | `VERTEX` / `INDEX` / `UNIFORM` (often `STORAGE \| VERTEX` shared) |
| Work launch call | `pass.dispatchWorkgroups(x, y, z)` | `pass.draw()` / `pass.drawIndexed()` |
| Key adapter limit | `maxComputeWorkgroupSizeX`, `maxComputeInvocationsPerWorkgroup`, `maxStorageBufferBindingSize` | `maxVertexBuffers`, `maxVertexAttributes`, `maxColorAttachments` |
| Spatial use | reprojection, culling, spatial hash/quadtree build | tile rasterization, vector overlays, heatmaps |

For GIS workloads the load-bearing line in that table is the shared usage flag: a buffer created with `GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX` is written by a compute pass and then bound directly as vertex input, eliminating the CPU round-trip that dominates large-dataset frame time. Adapter limits in the final row decide whether continental data fits at all — see [How to Configure WebGPU Adapter Limits for Large GeoJSON](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/how-to-configure-webgpu-adapter-limits-for-large-geojson/) for negotiating elevated ceilings.

<figure>
<svg viewBox="0 0 457 360" role="img" aria-labelledby="cvr-desc-t cvr-desc-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="cvr-desc-t">What each pipeline kind demands at creation time</title>
  <desc id="cvr-desc-d">A two-column comparison of the compute and render pipeline descriptors. Shader stages: a compute pipeline declares a compute entry point only, a render pipeline declares vertex and fragment. Vertex buffer layout, primitive state and attachment formats are not applicable to a compute pipeline and required for a render pipeline. Both require a bind group layout. Creation cost is low for a compute pipeline and high for a render pipeline because the driver compiles and links the full raster state.</desc>
  <defs>
    <marker id="cvr-desc-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="457" height="360" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">DESCRIPTOR SURFACE · COMPUTE vs RENDER</text>
  <text x="235" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Compute pipeline</text>
  <text x="367" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Render pipeline</text>
  <line x1="24" y1="70" x2="433" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">Shader stages</text>
  <rect x="175" y="81" width="120" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="235" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">compute entry point</text>
  <rect x="307" y="81" width="120" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="367" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">vertex + fragment</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">Vertex layout</text>
  <text x="235" y="143" text-anchor="middle" font-size="10.5" fill="currentColor">not applicable</text>
  <rect x="307" y="123" width="120" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="367" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">required</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">Primitive state</text>
  <text x="235" y="185" text-anchor="middle" font-size="10.5" fill="currentColor">not applicable</text>
  <rect x="307" y="165" width="120" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="367" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">topology + cull</text>
  <text x="24" y="227" font-size="11.5" font-weight="700" fill="currentColor">Attachment formats</text>
  <text x="235" y="227" text-anchor="middle" font-size="10.5" fill="currentColor">not applicable</text>
  <rect x="307" y="207" width="120" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="367" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">colour + depth</text>
  <text x="24" y="269" font-size="11.5" font-weight="700" fill="currentColor">Bind group layout</text>
  <rect x="175" y="249" width="120" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="235" y="269" text-anchor="middle" font-size="10.5" fill="var(--ink)">required</text>
  <rect x="307" y="249" width="120" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="367" y="269" text-anchor="middle" font-size="10.5" fill="var(--ink)">required</text>
  <text x="24" y="311" font-size="11.5" font-weight="700" fill="currentColor">Creation cost</text>
  <rect x="175" y="291" width="120" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="235" y="311" text-anchor="middle" font-size="10.5" fill="var(--ink)">low</text>
  <rect x="307" y="291" width="120" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="367" y="311" text-anchor="middle" font-size="10.5" fill="var(--ink)">high — compile + link</text>
  <text x="24" y="350" font-size="10.5" fill="currentColor" opacity="0.78">One bind group layout serves both when the same buffer is bound twice.</text>
</svg>
<figcaption>The asymmetry is the practical point: a compute pipeline is cheap enough to create per layer, while a render pipeline carries the whole fixed-function raster state and should be built once during start-up and reused.</figcaption>
</figure>

## Implementation walkthrough

<figure>
<svg viewBox="0 0 537 386" role="img" aria-labelledby="cvr-steps-t cvr-steps-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="cvr-steps-t">The three decisions that make the hand-off zero-copy</title>
  <desc id="cvr-steps-d">Three numbered steps flow downward. Step one reprojects coordinates in a compute pass at workgroup size 256, writing the coordinates in place, with a bounds guard on the tail of the dataset. Step two binds that same buffer as vertex input, which is only possible because the buffer was created with both STORAGE and VERTEX usage, so there is no copy and no readback. Step three records both passes into a single command encoder, compute first and render second, so WebGPU resolves the data dependency without an application barrier.</desc>
  <defs>
    <marker id="cvr-steps-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="537" height="386" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">ZERO-COPY HAND-OFF · THREE DECISIONS</text>
  <circle cx="36" cy="87" r="12" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.6"/>
  <text x="36" y="91" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">1</text>
  <rect x="58" y="44" width="261" height="86" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="188" y="70" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Reproject in a compute pass</text>
  <text x="188" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">@workgroup_size(256)</text>
  <text x="188" y="109" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">writes the coordinates in place</text>
  <text x="345" y="91" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">bounds guard on the tail</text>
  <circle cx="36" cy="199" r="12" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.6"/>
  <text x="36" y="203" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">2</text>
  <rect x="58" y="156" width="261" height="86" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="188" y="182" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Bind the same buffer as vertex input</text>
  <text x="188" y="204" text-anchor="middle" font-size="10.5" fill="var(--ink)">STORAGE | VERTEX usage</text>
  <text x="188" y="221" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">no copy, no readback</text>
  <text x="345" y="203" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">usage flags are fixed at creation</text>
  <line x1="188" y1="132" x2="188" y2="150" stroke="currentColor" stroke-width="2" marker-end="url(#cvr-steps-a)"/>
  <circle cx="36" cy="311" r="12" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.6"/>
  <text x="36" y="315" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">3</text>
  <rect x="58" y="268" width="261" height="86" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="188" y="294" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Record both passes in one encoder</text>
  <text x="188" y="316" text-anchor="middle" font-size="10.5" fill="var(--ink)">compute pass recorded first</text>
  <text x="188" y="333" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">render pass recorded second</text>
  <text x="345" y="315" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">ordering resolves the dependency</text>
  <line x1="188" y1="244" x2="188" y2="262" stroke="currentColor" stroke-width="2" marker-end="url(#cvr-steps-a)"/>
  <text x="24" y="374" font-size="10.5" fill="currentColor" opacity="0.78">Get the order wrong and nothing errors — the render pass simply draws last frame’s coordinates.</text>
</svg>
<figcaption>Each step constrains the next. The usage flags chosen in step two have to be declared when the buffer is created, before step one ever runs, which is why the layout of this hand-off is an allocation-time decision rather than a per-frame one.</figcaption>
</figure>

### Step 1 — Reproject coordinates in a compute pass

The compute shader transforms an array of coordinate pairs in place. The `@workgroup_size(256)` matches a common occupancy sweet spot, and the bounds guard handles datasets whose length is not a multiple of the workgroup size — routine for arbitrary GeoJSON feature counts.

```wgsl
// Compute: spatial reprojection in place
@group(0) @binding(0) var<storage, read_write> coords: array<vec2<f32>>;
@group(0) @binding(1) var<uniform> transform: TransformParams;

@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
    let idx = id.x;
    if (idx >= arrayLength(&coords)) { return; } // ragged tail guard
    coords[idx] = apply_projection(coords[idx], transform);
}
```

### Step 2 — Bind the *same* buffer as vertex input

The render pipeline reads the transformed buffer with no copy. Because the storage buffer was created with both `STORAGE` and `VERTEX` usage, the bytes the compute pass just wrote are the bytes the vertex shader reads.

```wgsl
// Render: vector overlay reads the transformed buffer
@group(0) @binding(0) var<storage, read> coords: array<vec2<f32>>;

@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4<f32> {
    let pos = coords[idx];
    return vec4<f32>(pos, 0.0, 1.0);
}
```

### Step 3 — Allocate the shared buffer and record both passes

The crucial choices on the TypeScript side are the combined usage flags and the *ordering* of the two passes inside one command encoder. Recording the compute pass before the render pass in a single submission is what lets WebGPU resolve the data dependency for you.

```ts
// One buffer, two roles: compute writes it, render reads it as vertices.
const coordBuffer = device.createBuffer({
  size: featureCount * 2 * Float32Array.BYTES_PER_ELEMENT, // vec2<f32> per point
  usage: GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
});
device.queue.writeBuffer(coordBuffer, 0, sourceCoords); // typed array from decode step

const encoder = device.createCommandEncoder();

// --- Compute pass: reproject in place ---
const cpass = encoder.beginComputePass();
cpass.setPipeline(computePipeline);
cpass.setBindGroup(0, computeBindGroup);
cpass.dispatchWorkgroups(Math.ceil(featureCount / 256)); // one invocation per point
cpass.end();

// --- Render pass: draw the transformed buffer, same submission ---
const rpass = encoder.beginRenderPass(renderPassDescriptor);
rpass.setPipeline(renderPipeline);
rpass.setBindGroup(0, renderBindGroup);   // binds coordBuffer as read-only storage
rpass.draw(featureCount);
rpass.end();

device.queue.submit([encoder.finish()]);
```

Bind group reuse across the two passes eliminates redundant descriptor updates and the associated CPU-side driver overhead. WebGPU guarantees that compute passes recorded before a render pass in the same submission complete before the render pass reads their outputs — no explicit barrier call is required within a single command buffer. That guarantee is the entire reason the hand-off above is safe.

## Memory and performance implications

## When the compute pass is the wrong answer

The zero-copy hand-off is compelling enough that it is easy to route everything through a compute pass, and that is a mistake worth naming. A compute dispatch has fixed overhead — the pass begin and end, the bind group set, the pipeline switch — that is measured in tens of microseconds. For a layer of four hundred labels, that overhead is the entire cost of the work, and doing the transform on the CPU during the same tick the labels changed is both simpler and faster.

The threshold is not a feature count so much as a ratio. Compute wins when the arithmetic per element is small but the element count is large, because the GPU is being paid for parallel width. It loses when the element count is small, when the work per element branches heavily on data (divergent lanes leave most of a wavefront idle), or when the result is needed on the CPU in the same frame — that last case pays for a readback, and a readback is a synchronisation point that costs more than the dispatch saved.

Three concrete cases usually belong on the CPU. Label collision resolution, because it is inherently sequential and touches few elements. Picking a single feature under the cursor, because reading one result back costs a full round trip. And any transform whose output feeds a network request rather than the rasterizer, because the data has to come back across the bus regardless.

## Bind group topology at scale

The descriptor table above says both pipeline kinds need a bind group layout, which understates how much layout design matters once a map has a dozen layers. Bind groups are set per pass, and every `setBindGroup` call is CPU-side driver work; a frame that sets four groups per layer across twelve layers is doing forty-eight of them before a single triangle is drawn.

The pattern that scales is to sort bindings by how often they change. Group 0 holds per-frame data — the view and projection matrices, the viewport size, the current time — and is set once per pass. Group 1 holds per-layer data: the layer's storage buffers, its style uniforms, its textures. Group 2, if it exists at all, holds per-draw data, and the goal is to have nothing in it, because a per-draw group defeats instancing.

That grouping has a second benefit at the pipeline level. Two pipelines that share a group-0 layout can share the bind group object itself, so switching from the vector layer's pipeline to the raster layer's pipeline does not invalidate the frame uniforms. WebGPU is explicit that changing a pipeline invalidates bind groups whose layouts are not compatible, so designing group 0 to be identical across every pipeline in the application is what keeps that invalidation from happening.

## Dispatch sizing and the tail

`dispatchWorkgroups(Math.ceil(featureCount / 256))` is the right call and it has a consequence that shows up as corrupted geometry if it is ignored: the last workgroup is almost never full. With 1,000 features and a workgroup size of 256, four workgroups launch and 1,024 invocations run — twenty-four of them addressing indices past the end of the buffer.

WGSL will not crash on that. An out-of-bounds read on a storage buffer returns zero and an out-of-bounds write is discarded, so the symptom is not an error but a cluster of features rendered at the origin — twenty-four points sitting at (0, 0) in the Gulf of Guinea, which is the classic sign of a missing tail guard. The fix is one line at the top of the kernel comparing the global invocation id against `arrayLength(&features)` and returning early, and it belongs in every spatial kernel by default.

Sizing the dispatch also interacts with the adapter limit on workgroups per dimension. The default 65,535 combined with a workgroup size of 256 covers roughly 16.7 million elements in one dispatch; past that the dataset must be split into several dispatches, or the dispatch made two-dimensional so the count spreads across x and y. For continental point clouds this is a real ceiling rather than a theoretical one, and it is cheaper to design the chunking in from the start than to retrofit it when a dataset crosses the line.

The `@workgroup_size` chosen in Step 1 dictates thread distribution across the dataset. For large vector and point-cloud data, partitioning into fixed chunks (256 or 512 invocations) maximizes occupancy while keeping any single dispatch short enough to avoid the watchdog timeouts that kill long-running kernels. Render pipelines then consume those partitioned buffers via indexed or instanced draws.

Three quantities govern whether a frame fits:

- **VRAM footprint.** A single `vec2<f32>` coordinate buffer costs `featureCount * 8` bytes. Five million points is ~40 MB for position alone; add per-vertex attributes (elevation, category, timestamp) and a copy for double-buffered streaming, and a single zoom level can approach `maxStorageBufferBindingSize`. Reusing one `STORAGE | VERTEX` buffer instead of a separate compute output plus a vertex copy halves that footprint.
- **Transfer cost.** The zero-copy hand-off removes the most expensive operation in the naive design — a `copyBufferToBuffer` back to a mappable buffer plus a CPU read. For a 40 MB buffer that round-trip alone can exceed a frame budget; eliminating it is usually the single largest win.
- **Dispatch sizing.** Workgroup count is `ceil(featureCount / workgroup_size)`. Keep `workgroup_size` a multiple of the hardware warp/wave width (32 or 64) so trailing invocations do not idle a partially filled wave. The ragged-tail guard in Step 1 lets you pick a clean power of two regardless of feature count.

Adapter limits constrain all three. Exceeding `maxBufferSize`, `maxStorageBufferBindingSize`, or the compute dispatch dimensions causes pipeline-creation or runtime validation failure, so query `adapter.limits` and implement chunking for continental-scale datasets rather than assuming defaults. The exact negotiation and chunking patterns live in [How to Configure WebGPU Adapter Limits for Large GeoJSON](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/how-to-configure-webgpu-adapter-limits-for-large-geojson/). Layout decisions interact with cache behavior too: 16-byte-aligned structs enable coalesced fetches, covered in [Memory Alignment for Spatial Data Buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/).

## Failure modes and diagnostics

Most compute/render boundary bugs surface as one of a small set of named errors. Detecting which one — and where it fires — tells you the cause.

- **`GPUValidationError` at bind group or pipeline creation.** The most common spatial-data cause is a buffer missing a usage flag — e.g. you bind a buffer as vertex input but created it with `STORAGE` only, omitting `VERTEX`. It also fires when a struct's `@align`/`@size` differs between the compute and render WGSL modules sharing a bind group. Wrap creation in `device.pushErrorScope('validation')` / `popErrorScope()` to capture the exact message instead of a console warning.
- **`OperationError` from buffer mapping.** Raised if you call `mapAsync()` on a buffer still in use by an in-flight submission, or one lacking `MAP_READ`. This appears when debugging — reading back a compute result — not in the steady-state zero-copy path. Await `queue.onSubmittedWorkDone()` before mapping.
- **Device lost (`device.lost`).** A dispatch that runs too long, or a buffer allocation past physical VRAM, can trigger a TDR-style reset; the promise resolves with `reason: 'unknown'` or `'destroyed'`. The spatial cause is almost always an unchunked dispatch over a continental dataset. Recovery means re-acquiring a device and re-uploading buffers — implement it through the polling page above so the re-upload path is idempotent.
- **Silent geometry tearing, no error.** A mismatch in stride or field order between how the compute pass writes and how the vertex shader reads produces no exception — features simply land in the wrong place. This belongs in CI: snapshot a known tile and diff against a reference render. The defense is deriving both layouts from one shared struct definition.

For cross-submission work — where a later command buffer must wait on results from an earlier one — the automatic intra-submission ordering does not apply; the CPU must await `queue.onSubmittedWorkDone()` before recording the dependent submission. The [WebGPU Specification](https://www.w3.org/TR/webgpu/) defines the precise execution-ordering guarantees, and the [MDN WebGPU Documentation](https://developer.mozilla.org/en-US/docs/Web/API/WebGPU_API) gives worked examples of error scopes and device-lost handling.

Finally, keep the two pipelines' shader modules in one WGSL file when they share structures. The compute kernel and the vertex shader both need the definition of the feature record, and duplicating that struct across two files is the same drift problem the host-side packer has — with the same silent failure mode, since a mismatched struct between two shaders produces a valid pipeline that reads the wrong bytes. One module with two entry points, `@compute fn transform` and `@vertex fn draw`, keeps the layout defined exactly once and lets `createShaderModule` be called a single time for both pipelines.

## In this section

- [How to Configure WebGPU Adapter Limits for Large GeoJSON](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/how-to-configure-webgpu-adapter-limits-for-large-geojson/) — negotiating `requiredLimits`, clamping against physical ceilings, and chunking topology preprocessing so continental payloads clear `maxStorageBufferBindingSize` and `maxBufferSize`.

One closing caveat on the shared buffer. A buffer created with `STORAGE | VERTEX` can be written by compute and read as vertex input, but it cannot be mapped for reading without also carrying `MAP_READ`, and `MAP_READ` may not be combined with most other usages. If a debugging session needs to inspect what the compute pass actually wrote, add a second, small buffer with `COPY_DST | MAP_READ` and copy a slice into it — do not widen the usage flags on the hot buffer, because the allocation may move to a slower memory tier for the rest of the session.

## Related

- [Memory Alignment for Spatial Data Buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) — the WGSL alignment rules the shared compute/render buffer must satisfy on both sides.
- [Structuring Uniform Buffers for Coordinate Alignment](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/structuring-uniform-buffers-for-coordinate-alignment/) — laying out the `TransformParams` uniform the reprojection kernel reads.
- [Initializing WebGPU Devices for GIS Workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/) — acquiring the device and limits these pipelines are built against.
- [Browser Support & Fallback Routing Strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/) — what to render when no conformant device is available for the compute path.

Up: [WebGPU Architecture for Spatial Visualization](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/)
