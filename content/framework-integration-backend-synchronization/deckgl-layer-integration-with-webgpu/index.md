---
title: "deck.gl Layer Integration with WebGPU: Pipeline Architecture & Shader Orchestration"
description: "Wire deck.gl custom layers to a native WebGPU backend: buffer layout mapping, WGSL compute preprocessing, render-pass orchestration, and backend-stream sync."
slug: deckgl-layer-integration-with-webgpu
type: guide
breadcrumb: "deck.gl Layer Integration"
datePublished: 2025-11-22
dateModified: 2026-06-26
---

# deck.gl Layer Integration with WebGPU: Pipeline Architecture & Shader Orchestration

deck.gl's WebGPU backend replaces WebGL's implicit, globally managed state machine with explicit resource ownership: deterministic compute dispatches, structured bind groups, and a command queue the application submits to directly. The friction appears the moment you push past deck.gl's declarative `props` and try to attach a custom layer that owns its own buffers — a `ScatterplotLayer` rendering 20M LiDAR returns, or a polygon layer that needs a GPU-side preprocessing pass before rasterization. At that scale the framework's reactive update cycle and the GPU's asynchronous resource lifecycle fall out of step: buffers are recreated on re-render, pipelines recompile on every zoom, and binary payloads arriving from a Python backend race the next draw call. This guide covers the integration boundary where deck.gl's `LayerManager` meets the native `GPUDevice` — how to map deck.gl attributes onto `GPUBuffer` layouts, run WGSL compute preprocessing, orchestrate render passes without stalling the main thread, and keep the whole pipeline synchronized with a streaming backend. It builds directly on the device-bootstrap and buffer groundwork described across the parent [Framework Integration & Backend Synchronization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/) reference.

<figure class="diagram">
<svg viewBox="0 0 900 470" role="img" aria-labelledby="dg-flow-t dg-flow-d" xmlns="http://www.w3.org/2000/svg">
  <title id="dg-flow-t">Data flow from backend and framework through a single GPU command encoder to the canvas</title>
  <desc id="dg-flow-d">Two sources feed one GPUDevice and GPUQueue: the deck.gl LayerManager control plane writes viewport deltas and uniforms via queue.writeBuffer, while the Python backend streams packed position and attribute buffers. The device drives a single GPUCommandEncoder submitted once per frame. Inside it, a WGSL compute pass projects, culls, and packs features into a compute-output buffer of array vec4f, which feeds the render pass that draws every feature to the canvas. Data crosses each boundary in one direction.</desc>
  <defs>
    <marker id="dg-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="900" height="470" fill="var(--canvas,#fbf8f2)"/>
  <!-- sources -->
  <rect x="40" y="34" width="330" height="86" rx="12" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="205" y="64" text-anchor="middle" font-size="14" font-weight="700" fill="var(--violet)">deck.gl LayerManager · control plane</text>
  <text x="205" y="88" text-anchor="middle" font-size="12.5" fill="var(--ink)">useRef state — viewport deltas, props</text>
  <text x="205" y="107" text-anchor="middle" font-size="11.5" fill="var(--ink-soft)">describes what to draw</text>
  <rect x="530" y="34" width="330" height="86" rx="12" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="2"/>
  <text x="695" y="64" text-anchor="middle" font-size="14" font-weight="700" fill="var(--ink)">Python backend · binary stream</text>
  <text x="695" y="88" text-anchor="middle" font-size="12.5" fill="var(--ink)">WebSocket / Protobuf / Arrow IPC</text>
  <text x="695" y="107" text-anchor="middle" font-size="11.5" fill="var(--ink-soft)">packed position + attribute payloads</text>
  <!-- device -->
  <rect x="290" y="176" width="320" height="72" rx="12" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="450" y="206" text-anchor="middle" font-size="14" font-weight="700" fill="var(--teal)">GPUDevice / GPUQueue</text>
  <text x="450" y="229" text-anchor="middle" font-size="12.5" fill="var(--ink)">queue.writeBuffer — one copy per delta</text>
  <!-- source -> device arrows -->
  <g stroke="var(--teal-deep)" stroke-width="2" fill="none" marker-end="url(#dg-arrow)">
    <line x1="245" y1="120" x2="345" y2="176"/>
    <line x1="655" y1="120" x2="555" y2="176"/>
  </g>
  <text x="262" y="156" text-anchor="middle" font-size="11.5" fill="var(--ink-soft)">uniforms</text>
  <text x="640" y="156" text-anchor="middle" font-size="11.5" fill="var(--ink-soft)">storage buffers</text>
  <!-- encoder panel -->
  <rect x="24" y="290" width="852" height="158" rx="12" fill="none" stroke="var(--teal)" stroke-width="2" stroke-dasharray="5 4"/>
  <text x="450" y="312" text-anchor="middle" font-size="13" font-weight="700" fill="var(--teal)">Single GPUCommandEncoder — one submit() per frame</text>
  <!-- device -> encoder -->
  <line x1="450" y1="248" x2="450" y2="290" stroke="currentColor" stroke-width="1.5" marker-end="url(#dg-arrow)"/>
  <text x="450" y="270" text-anchor="middle" font-size="11" fill="var(--ink-soft)">bind groups · dispatch</text>
  <!-- compute pass -->
  <rect x="44" y="336" width="196" height="92" rx="9" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="142" y="366" text-anchor="middle" font-size="13" font-weight="700" fill="var(--violet)">WGSL compute pass</text>
  <text x="142" y="388" text-anchor="middle" font-size="11.5" fill="var(--ink)">@workgroup_size(64)</text>
  <text x="142" y="408" text-anchor="middle" font-size="11.5" fill="var(--ink)">project · cull · pack</text>
  <!-- output buffer -->
  <rect x="296" y="350" width="178" height="64" rx="9" fill="var(--bg-tint)" stroke="var(--line)" stroke-width="1.5"/>
  <text x="385" y="378" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">compute output</text>
  <text x="385" y="398" text-anchor="middle" font-size="11.5" fill="var(--ink-soft)">array&lt;vec4f&gt; per feature</text>
  <!-- render pass -->
  <rect x="530" y="336" width="160" height="92" rx="9" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="610" y="372" text-anchor="middle" font-size="13" font-weight="700" fill="var(--teal)">render pass</text>
  <text x="610" y="394" text-anchor="middle" font-size="11.5" fill="var(--ink)">draw(featureCount)</text>
  <!-- canvas -->
  <rect x="746" y="350" width="110" height="64" rx="9" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="801" y="380" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">canvas</text>
  <text x="801" y="399" text-anchor="middle" font-size="11" fill="var(--ink-soft)">presented</text>
  <!-- intra-encoder flow -->
  <g stroke="currentColor" stroke-width="1.5" fill="none" marker-end="url(#dg-arrow)">
    <line x1="240" y1="382" x2="294" y2="382"/>
    <line x1="474" y1="382" x2="528" y2="382"/>
    <line x1="690" y1="382" x2="744" y2="382"/>
  </g>
  <text x="267" y="372" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">writes</text>
  <text x="501" y="372" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">binds</text>
</svg>
<figcaption>One-directional flow: the framework control plane and Python backend both write into the <code>GPUDevice</code>, which encodes a compute pass and render pass into a single per-frame command buffer — the compute-output buffer is what bridges the two passes.</figcaption>
</figure>

## Prerequisites

This is a backend-integration topic, not an introduction to WebGPU. Before attempting the walkthrough below you should have:

1. **A working WebGPU device for GIS workloads.** The adapter request, feature negotiation, and loss handling are covered in [initializing WebGPU devices for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/); for resilient acquisition under driver load, see the [device polling](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/setting-up-webgpu-device-polling-for-gis-apps/) pattern.
2. **Working knowledge of the two pipeline kinds.** This guide assumes you understand when work belongs in a [compute pipeline](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) versus a render pipeline, and how dispatch differs from draw.
3. **`std140`-style alignment fluency.** Buffer interop below depends on correct [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) — 16-byte vector alignment, 256-byte dynamic-uniform offsets, and `mat4x4f` column padding.
4. **deck.gl 9+ with the WebGPU backend enabled.** WebGPU support ships through luma.gl's device adapter; the `Deck` instance must be constructed with the WebGPU device type so `context.device` resolves to a `GPUDevice` rather than a `WebGL2RenderingContext`.
5. **Browser targets agreed.** WebGPU is available in current Chromium and Safari; Firefox availability varies by channel. Where coverage is incomplete you must pair this integration with a [browser-support fallback routing](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/) strategy that degrades to the WebGL2 backend.
6. **A binary backend transport.** The synchronization sections assume your spatial service emits packed binary (WebSocket frames, Protobuf, or Arrow IPC) rather than GeoJSON text. Field offsets must match the GPU-side struct layout.

## API and Specification Reference

The integration surface spans deck.gl's adapter hooks and the native WebGPU descriptors. The fields below are the ones that bite first when wiring a custom spatial layer; consult the [W3C WebGPU specification](https://www.w3.org/TR/webgpu/) for the authoritative descriptor definitions.

| Surface | Field / hook | Spatial-data role |
|---|---|---|
| `GPUBufferDescriptor` | `usage: VERTEX \| COPY_DST` | Per-vertex coordinate attributes uploaded once, patched on delta |
| `GPUBufferDescriptor` | `usage: STORAGE \| COPY_DST` | Instance transforms, feature attributes, compute scratch |
| `GPUBufferDescriptor` | `size` | Must be a multiple of 4; round storage allocations to your alignment unit |
| `GPUBindGroupLayoutEntry` | `buffer.type: "uniform"` | Camera/projection block at `@group(0) @binding(0)` |
| `GPUBindGroupLayoutEntry` | `buffer.type: "read-only-storage"` | Position and attribute arrays read by the compute pass |
| `GPUBindGroupLayoutEntry` | `buffer.hasDynamicOffset` | Reuse one bind group across tiles via 256-byte aligned offsets |
| `GPURenderPassDescriptor` | `colorAttachments[].loadOp / storeOp` | `"clear"` / `"store"` to keep depth consistent across stacked layers |
| `GPUComputePassEncoder` | `dispatchWorkgroups(x)` | `ceil(featureCount / workgroupSize)` for the preprocessing kernel |
| deck.gl `Layer` | `initializeState()` | Acquire `context.device` / `context.queue`; allocate persistent buffers here |
| deck.gl `Layer` | `updateState({changeFlags})` | Patch buffers on `dataChanged`; never reallocate per render |
| deck.gl `Layer` | `draw({uniforms})` | Encode the compute + render passes for the frame |
| deck.gl `Layer` | `finalizeState()` | Deterministic `GPUBuffer.destroy()` teardown |
| WGSL alignment | `vec3<f32>` | Aligns to 16 bytes — pad trailing scalars to avoid stride drift |

## Implementation Walkthrough

<figure>
<svg viewBox="0 0 637 498" role="img" aria-labelledby="dg-lifecycle-t dg-lifecycle-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="dg-lifecycle-t">Mapping a custom layer’s lifecycle onto GPU resources</title>
  <desc id="dg-lifecycle-d">Four lifecycle hooks map onto four resource actions. initializeState creates the pipelines, bind group layouts and any buffer whose size does not depend on the data, and it runs once per layer instance. updateState reacts to changed props: a changed data prop reallocates and rewrites the vertex buffers, while a changed style prop only writes a uniform. draw records the render pass and issues the draw call, and must allocate nothing. finalizeState destroys every buffer and texture the layer created, and is the only place that does.</desc>
  <defs>
    <marker id="dg-lifecycle-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="637" height="498" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">CUSTOM LAYER LIFECYCLE · WHAT BELONGS WHERE</text>
  <circle cx="36" cy="87" r="12" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.6"/>
  <text x="36" y="91" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">1</text>
  <rect x="58" y="44" width="191" height="86" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="154" y="70" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">initializeState</text>
  <text x="154" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">pipelines and layouts</text>
  <text x="154" y="109" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">size-independent buffers</text>
  <text x="275" y="91" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">once per layer instance</text>
  <circle cx="36" cy="199" r="12" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.6"/>
  <text x="36" y="203" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">2</text>
  <rect x="58" y="156" width="191" height="86" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="154" y="182" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">updateState</text>
  <text x="154" y="204" text-anchor="middle" font-size="10.5" fill="var(--ink)">data prop → rewrite buffers</text>
  <text x="154" y="221" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">style prop → write a uniform</text>
  <text x="275" y="203" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">branch on which prop changed</text>
  <line x1="153" y1="132" x2="153" y2="150" stroke="currentColor" stroke-width="2" marker-end="url(#dg-lifecycle-a)"/>
  <circle cx="36" cy="311" r="12" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.6"/>
  <text x="36" y="315" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">3</text>
  <rect x="58" y="268" width="191" height="86" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="154" y="294" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">draw</text>
  <text x="154" y="316" text-anchor="middle" font-size="10.5" fill="var(--ink)">record the pass, issue the draw</text>
  <text x="275" y="315" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">allocates nothing, ever</text>
  <line x1="153" y1="244" x2="153" y2="262" stroke="currentColor" stroke-width="2" marker-end="url(#dg-lifecycle-a)"/>
  <circle cx="36" cy="423" r="12" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.6"/>
  <text x="36" y="427" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">4</text>
  <rect x="58" y="380" width="191" height="86" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="154" y="406" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">finalizeState</text>
  <text x="154" y="428" text-anchor="middle" font-size="10.5" fill="var(--ink)">destroy every owned resource</text>
  <text x="275" y="427" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">the only place that destroys</text>
  <line x1="153" y1="356" x2="153" y2="374" stroke="currentColor" stroke-width="2" marker-end="url(#dg-lifecycle-a)"/>
  <text x="24" y="486" font-size="10.5" fill="currentColor" opacity="0.78">Branching in updateState on which prop actually changed is the difference between a uniform write and a full reupload.</text>
</svg>
<figcaption>Allocating inside <code>draw</code> is the mistake that makes an integration feel slow for reasons that do not show up in a profiler as a single hot function — it shows up as steadily rising memory and a garbage-collection stutter every few seconds.</figcaption>
</figure>

The integration decomposes into five ordered steps: acquire the native device from deck.gl, map attributes onto explicit buffers, run a compute preprocessing pass, orchestrate the render pass, and register the result with the `LayerManager`.

### Step 1 — Acquire the native device inside the layer

deck.gl exposes the underlying device through its luma.gl adapter. Extract `device` and `queue` during `initializeState` and validate limits immediately, because a silent limit overflow surfaces much later as an opaque validation error. Allocating buffers here — not in `draw` — is what keeps the GPU resource lifecycle decoupled from the framework's re-render cycle.

```typescript
import { Layer } from '@deck.gl/core';

class SpatialComputeLayer extends Layer {
  initializeState(): void {
    // luma.gl surfaces the native handles when Deck is created with the WebGPU backend.
    const device = this.context.device.handle as GPUDevice;
    const queue = device.queue;

    // Validate before allocating — a 20M-point cloud can exceed the default
    // 128 MiB storage binding limit on some adapters.
    const featureCount = this.props.data.length;
    const positionBytes = featureCount * 3 * 4; // vec3<f32>
    if (positionBytes > device.limits.maxStorageBufferBindingSize) {
      throw new Error(
        `Position buffer (${positionBytes} B) exceeds maxStorageBufferBindingSize ` +
        `(${device.limits.maxStorageBufferBindingSize} B); tile the dataset or raise adapter limits.`
      );
    }

    this.setState({ device, queue, featureCount });
  }
}
```

Raising those limits is itself a negotiation at adapter-request time, covered in [configuring WebGPU adapter limits for large GeoJSON](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/how-to-configure-webgpu-adapter-limits-for-large-geojson/).

### Step 2 — Map deck.gl attributes to explicit buffer layouts

WebGPU has no implicit vertex attribute pointers; you describe the layout once and reuse it. Separate concerns by usage: coordinates as `VERTEX`, everything the compute pass touches as `STORAGE`. Allocate persistently and patch with `queue.writeBuffer` on deltas rather than recreating buffers — buffer churn is the single most common cause of frame-time spikes during pan and zoom.

```typescript
createBuffers(device: GPUDevice, positions: Float32Array, attributes: Float32Array) {
  const positionBuffer = device.createBuffer({
    label: 'spatial-positions',                 // labels surface in validation messages
    size: positions.byteLength,                 // already a multiple of 4
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(positionBuffer, 0, positions);

  const attributeBuffer = device.createBuffer({
    label: 'spatial-attributes',
    size: attributes.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(attributeBuffer, 0, attributes);

  // Compute output: one vec4<f32> per feature (projected xyz + packed attribute).
  const outputBuffer = device.createBuffer({
    label: 'spatial-projected',
    size: this.state.featureCount * 4 * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_SRC,
  });

  return { positionBuffer, attributeBuffer, outputBuffer };
}
```

The uniform block carrying the projection matrices must obey `std140`-style rules; getting the column padding right is detailed in [structuring uniform buffers for coordinate alignment](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/structuring-uniform-buffers-for-coordinate-alignment/).

### Step 3 — WGSL compute preprocessing

A compute pass earns its place when it removes work from the per-vertex hot path: projecting coordinates once, culling against the viewport, or interpolating attributes before rasterization. Offloading these to compute eliminates redundant vertex-shader branching and lowers ALU pressure during the draw. Define a uniform block for camera matrices and read-only storage for the source arrays; write the projected result to a `read_write` output the render pass will consume.

```wgsl
struct Uniforms {
    projection: mat4x4f,
    view:       mat4x4f,
    model:      mat4x4f,
    time:       f32,
    _pad:       vec3f,   // pad the trailing f32 up to a 16-byte boundary
};

@group(0) @binding(0) var<uniform> uniforms: Uniforms;
@group(0) @binding(1) var<storage, read>       positions:  array<vec3f>;
@group(0) @binding(2) var<storage, read>       attributes: array<f32>;
@group(0) @binding(3) var<storage, read_write> output:     array<vec4f>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
    let idx = id.x;
    if (idx >= arrayLength(&positions)) { return; }   // guard the ragged final workgroup

    let pos  = positions[idx];
    let attr = attributes[idx];
    let mvp  = uniforms.projection * uniforms.view * uniforms.model;
    let projected = mvp * vec4f(pos, 1.0);

    // Pack projected xyz plus the scalar attribute into one vec4 for the render pass.
    output[idx] = vec4f(projected.xyz, attr);
}
```

A workgroup size of 64 is a safe default for one-dimensional feature arrays: it is a multiple of the 32-lane subgroup width on most hardware and stays within the 256-invocation `maxComputeInvocationsPerWorkgroup` floor. Dispatch with `Math.ceil(featureCount / 64)` and let the `arrayLength` guard discard the overhang in the final workgroup.

### Step 4 — Render-pass orchestration and frame synchronization

Once preprocessing completes, the render pass binds the compute output without stalling the main thread. deck.gl's render loop expects a deterministic submission order, so encode the compute pass and the render pass into the same `GPUCommandEncoder` and submit once per frame. Use explicit `loadOp: "clear"` / `storeOp: "store"` to keep depth and stencil consistent across overlapping spatial layers.

```typescript
draw({ uniforms }: { uniforms: Float32Array }): void {
  const { device, queue, computePipeline, renderPipeline, bindGroup } = this.state;
  device.queue.writeBuffer(this.state.uniformBuffer, 0, uniforms);

  const encoder = device.createCommandEncoder({ label: 'spatial-frame' });

  // Preprocess: project + cull into the output buffer.
  const compute = encoder.beginComputePass();
  compute.setPipeline(computePipeline);
  compute.setBindGroup(0, bindGroup);
  compute.dispatchWorkgroups(Math.ceil(this.state.featureCount / 64));
  compute.end();

  // Rasterize the projected features.
  const pass = encoder.beginRenderPass({
    colorAttachments: [{
      view: this.context.renderPass.colorAttachment,
      loadOp: 'clear',
      storeOp: 'store',
      clearValue: { r: 0, g: 0, b: 0, a: 0 },
    }],
  });
  pass.setPipeline(renderPipeline);
  pass.setBindGroup(0, bindGroup);
  pass.draw(this.state.featureCount);
  pass.end();

  queue.submit([encoder.finish()]);
}
```

Pipeline state objects are expensive to build, so cache `createRenderPipeline()` results keyed by layer configuration. Recompiling on every zoom level — a common mistake when basemap switches between vector tile and raster — is enough on its own to break a 16 ms frame budget.

### Step 5 — Bind-group layout and layer registration

Integrating compute output into deck.gl's render graph requires explicit bind-group layout definitions. The `LayerManager` lets you intercept the render graph and inject a custom `GPURenderPipeline`; align your `@binding` indices with deck.gl's internal attribute slots so the framework does not force a pipeline recompile during pan and zoom. The full multi-pass binding workflow — including depth-aware rasterization and occlusion — is documented in [binding WebGPU render passes to deck.gl custom layers](https://www.spatialvisualization.org/framework-integration-backend-synchronization/deckgl-layer-integration-with-webgpu/binding-webgpu-render-passes-to-deckgl-custom-layers/).

```typescript
const bindGroupLayout = device.createBindGroupLayout({
  label: 'spatial-bgl',
  entries: [
    { binding: 0, visibility: GPUShaderStage.COMPUTE | GPUShaderStage.VERTEX,
      buffer: { type: 'uniform' } },
    { binding: 1, visibility: GPUShaderStage.COMPUTE,
      buffer: { type: 'read-only-storage' } },
    { binding: 2, visibility: GPUShaderStage.COMPUTE,
      buffer: { type: 'read-only-storage' } },
    { binding: 3, visibility: GPUShaderStage.COMPUTE | GPUShaderStage.VERTEX,
      buffer: { type: 'storage' } },
  ],
});
```

## Memory and Performance Implications

<figure>
<svg viewBox="0 0 908 336" role="img" aria-labelledby="dg-perf-t dg-perf-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="dg-perf-t">Cost of a prop change, by what the layer does about it</title>
  <desc id="dg-perf-d">A bar chart in milliseconds for one prop change on a layer holding 800000 features. Rewriting every vertex buffer costs about 14.2 milliseconds, which overruns the frame budget on its own. Rewriting only the attribute that changed costs about 2.6 milliseconds. Writing a single uniform, which is what a style-only change needs, costs about 0.05 milliseconds. A dashed marker sits at the 16.6 millisecond frame budget.</desc>
  <defs>
    <marker id="dg-perf-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="908" height="336" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">ONE PROP CHANGE · 800 K FEATURES · ms</text>
  <line x1="768" y1="40" x2="768" y2="248" stroke="var(--coral)" stroke-width="1.8" stroke-dasharray="5 4"/>
  <text x="768" y="32" text-anchor="middle" font-size="10.5" fill="currentColor" opacity="0.85">frame budget</text>
  <rect x="178.0" y="58" width="504.9" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="24" y="76" font-size="11.5" font-weight="700" fill="currentColor">Rewrite all buffers</text>
  <text x="693" y="83" font-size="11" fill="currentColor" opacity="0.9">14.2 ms</text>
  <rect x="178.0" y="126" width="92.4" height="42" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="24" y="144" font-size="11.5" font-weight="700" fill="currentColor">Rewrite one attribute</text>
  <text x="280" y="151" font-size="11" fill="currentColor" opacity="0.9">2.6 ms</text>
  <rect x="178.0" y="194" width="1.8" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="212" font-size="11.5" font-weight="700" fill="currentColor">Write one uniform</text>
  <text x="190" y="219" font-size="11" fill="currentColor" opacity="0.9">0.05 ms</text>
  <line x1="178" y1="256" x2="818" y2="256" stroke="currentColor" stroke-width="1.2" opacity="0.5"/>
  <text x="178" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">0</text>
  <text x="285" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">3</text>
  <text x="391" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">6</text>
  <text x="498" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">9</text>
  <text x="605" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">12</text>
  <text x="711" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">15</text>
  <text x="818" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">18 ms</text>
  <rect x="178" y="295" width="11" height="11" rx="2" fill="var(--coral-soft)" stroke="var(--coral)"/>
  <text x="195" y="304" font-size="10" fill="currentColor" opacity="0.85">full reupload</text>
  <rect x="283" y="295" width="11" height="11" rx="2" fill="var(--gold-soft)" stroke="var(--gold)"/>
  <text x="300" y="304" font-size="10" fill="currentColor" opacity="0.85">partial reupload</text>
  <rect x="404" y="295" width="11" height="11" rx="2" fill="var(--moss-soft)" stroke="var(--moss)"/>
  <text x="421" y="304" font-size="10" fill="currentColor" opacity="0.85">uniform write</text>
  <text x="24" y="330" font-size="10.5" fill="currentColor" opacity="0.78">Modelled proportions on a mid-range discrete GPU; the ratios hold far more widely than the absolute values.</text>
</svg>
<figcaption>Three orders of magnitude separate the top and bottom rows, and the only thing that decides which one runs is how carefully <code>updateState</code> inspects the changed props. That inspection is the highest-leverage code in the whole integration.</figcaption>
</figure>

The dominant cost in a custom spatial layer is not shader arithmetic — it is buffer residency and CPU/GPU transfer. A 10M-feature point layer stored as `vec3<f32>` positions plus a `f32` attribute and a `vec4<f32>` compute output occupies roughly 120 MB + 40 MB + 160 MB = 320 MB of VRAM. That alone clears the default 128 MiB single-binding limit, which is why the layer must either tile the dataset across zoom levels or negotiate raised limits at adapter time.

- **Allocate once, patch on delta.** Persistent buffers patched with `queue.writeBuffer` cost a single bus transfer for the changed range; recreating them every frame stalls on allocation and triggers GC pressure on the JS side. State should flow through `useRef`-style references that write buffers directly rather than through React state that re-renders the component.
- **Batch uniform writes.** Coalesce per-frame matrix updates into a single `writeBuffer`. For per-tile draws, prefer one bind group with `hasDynamicOffset` and 256-byte aligned offsets over one bind group per tile.
- **Size workgroups to occupancy, not data.** 64 invocations keeps register pressure low enough for high occupancy on most desktop GPUs; 256 can help on memory-bound kernels but risks spilling. Measure before changing it.
- **Keep transfers off the critical path.** Backend payloads should land in a staging buffer mapped with `mapAsync` while the previous frame renders, then copy into the device-local storage buffer — never block `draw` on a `mapAsync` promise.

For projection itself, the per-feature transform is the matrix product

$$\mathbf{p}_{\text{clip}} = \mathbf{P}\,\mathbf{V}\,\mathbf{M}\,\begin{bmatrix} x \\ y \\ z \\ 1 \end{bmatrix}$$

computed once in the compute pass instead of redundantly per vertex, which is the throughput win that justifies the extra pass for large point and polygon datasets.

## Failure Modes and Diagnostics

Custom-layer integration fails in a small number of recognizable ways. Each has a deterministic detection signal.

- **`GPUValidationError` — buffer usage mismatch.** Binding a `VERTEX`-only buffer to a storage slot, or a storage buffer that lacks `COPY_DST`, throws at bind-group or pipeline creation. Detect with `device.pushErrorScope('validation')` around setup and resolve the matching `popErrorScope()`. Fix by auditing every `usage` flag against the [reference table](#api-and-specification-reference) above; `label` every buffer so the message names the offender.
- **`GPUValidationError` — alignment / size.** A storage `size` that is not a multiple of 4, or a uniform struct whose `mat4x4f` is not 16-byte aligned, surfaces here. The symptom is often correct-looking geometry that is sheared or offset because the stride drifted. Fix by padding trailing scalars and rounding allocations to the alignment unit.
- **`OperationError` — premature mapped access.** Reading a buffer through `getMappedRange()` before its `mapAsync` resolves, or after `unmap()`, throws `OperationError`. This typically appears when a backend frame arrives mid-render. Fix by double-buffering: ingest into buffer B while buffer A is in flight, swap on `queue.onSubmittedWorkDone()`.
- **Device lost during streaming.** Driver resets, tab backgrounding, or VRAM exhaustion fire `device.lost`. All buffers and pipelines become invalid. Detect via `device.lost.then(...)`, tear down with `finalizeState`, and re-acquire the device — degrading to the WebGL2 backend where re-acquisition fails repeatedly. This is the integration point for [browser-support fallback routing](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/).
- **Race between backend payload and draw.** A draw that reads a storage buffer still being written by `writeBuffer` produces flickering or stale frames rather than an explicit error. Guard committed-before-draw ordering with `queue.onSubmittedWorkDone()` so binary WebSocket payloads are fully resident before the next dispatch.

For closed-loop diagnostics, enable a `timestamp-query` set and stream the resolved timings to the Python backend over the same binary channel — that lets the server drive dynamic level-of-detail, shader-variant selection, and buffer-pool resizing from real GPU utilization rather than guesses. Keep compute-to-render latency under your frame budget and align the backend ingestion rate to it so the pipeline scales predictably under high-throughput geospatial load.

```python
# Backend telemetry ingestion: unpack four uint64 GPU timestamps (nanoseconds).
import struct

TS_FORMAT = '<4Q'  # 4 timestamps resolved from the GPUQuerySet

def ingest_frame_timings(payload: bytes) -> dict:
    compute_begin, compute_end, render_begin, render_end = struct.unpack(TS_FORMAT, payload)
    return {
        'compute_ms': (compute_end - compute_begin) / 1e6,
        'render_ms':  (render_end - render_begin) / 1e6,
    }
```

## Attribute updates without a full reupload

The layer lifecycle above rewards precision in `updateState`, and the mechanism that makes precision pay is partial buffer writes. `queue.writeBuffer` accepts a destination offset and a source byte range, so a change that affects a contiguous run of features — a selection highlight applied to a filtered subset, a colour ramp recomputed for one attribute — can be written as a single range update rather than a whole-buffer replacement.

Making that possible is a data-layout decision taken much earlier. If colour is interleaved with position in one vertex record, a colour-only change touches every record and there is no contiguous range to write. If colour lives in its own buffer, the same change is one write to one buffer, and the position data is never touched. This is the practical argument for structure-of-arrays in a framework integration specifically: it is not primarily about GPU read patterns, it is about which updates can be expressed as a range.

The corresponding trap is over-splitting. A layer with nine separate attribute buffers has nine bind group entries, nine potential writes per update, and a bind group that has to be recreated whenever any of them is reallocated. Three or four buffers grouped by update frequency — geometry that rarely changes, per-feature styling that changes with the filter, per-frame values in a uniform — is the shape that stays maintainable.

## Deeper Implementation References

This topic continues into focused implementation guides:

- **[Binding WebGPU render passes to deck.gl custom layers](https://www.spatialvisualization.org/framework-integration-backend-synchronization/deckgl-layer-integration-with-webgpu/binding-webgpu-render-passes-to-deckgl-custom-layers/)** — the exact bind-group workflow, multi-pass occlusion, and depth-aware rasterization for production layers.
- **[Indirect draw calls for deck.gl instanced layers](https://www.spatialvisualization.org/framework-integration-backend-synchronization/deckgl-layer-integration-with-webgpu/indirect-draw-calls-for-deckgl-instanced-layers/)** — populate an indirect args buffer from a compute pass so instance counts change without re-uploading attributes every frame.

One version-compatibility note worth carrying into any upgrade: the custom layer surface is the part of the library most likely to change between major versions, because it is where internal rendering details are necessarily exposed. Pin the version, keep the integration behind a thin adapter of your own, and read the migration notes for the layer lifecycle specifically — a rename in a lifecycle hook is a silent no-op rather than a build error, and the symptom is a layer that renders once and never updates again.

## Related

- [Framework Integration & Backend Synchronization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/) — parent reference for control-plane/data-plane separation and binary transport.
- [CesiumJS mapping pipeline optimization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/cesiumjs-mapping-pipeline-optimization/) — the same compute-offload pattern applied to 3D Tiles streaming.
- [React state hydration for GPU contexts](https://www.spatialvisualization.org/framework-integration-backend-synchronization/react-state-hydration-for-gpu-contexts/) — decoupling UI state trees from GPU command queues.
- [Vue wrapper patterns for spatial components](https://www.spatialvisualization.org/framework-integration-backend-synchronization/vue-wrapper-patterns-for-spatial-components/) — `shallowRef`-based context ownership for Vue-hosted layers.
- [WebGPU compute vs render pipeline fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) — when to choose a compute pass over the vertex stage.

Up one level: [Framework Integration & Backend Synchronization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/).
