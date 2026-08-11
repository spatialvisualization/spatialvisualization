---
title: "Binding WebGPU Render Passes to deck.gl Custom Layers"
description: "Drive a native WebGPU GPURenderPassEncoder inside a deck.gl custom layer: command-encoder scoping, attachment reuse, frame fencing, and timestamp profiling."
slug: binding-webgpu-render-passes-to-deckgl-custom-layers
type: article
breadcrumb: "Binding WebGPU Render Passes"
datePublished: 2025-11-24
dateModified: 2026-06-26
---

# Binding WebGPU Render Passes to deck.gl Custom Layers

The precise sub-problem here is narrow but unforgiving: deck.gl owns the `requestAnimationFrame` loop and the canvas, but a custom layer that needs its own `GPURenderPassEncoder` must encode and submit native commands inside the framework's `draw(...)` callback without recreating the swap-chain attachment, without recompiling its pipeline on every pan, and without letting an asynchronous `queue.submit()` race the next frame's buffer writes. Get the command-encoder scope or the attachment reuse wrong and you pay a full context switch per frame; get the fencing wrong and you tear or drop frames on a moving viewport. This page is the implementation reference for that binding boundary. It assumes you have already wired attributes to buffers and run any WGSL preprocessing as described in the parent [deck.gl Layer Integration with WebGPU](https://www.spatialvisualization.org/framework-integration-backend-synchronization/deckgl-layer-integration-with-webgpu/) reference, and that you have a validated device from [initializing WebGPU devices for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/). What follows is the `draw`-time render-pass logic that sits on top of that groundwork.

The governing rule: deck.gl's `LayerManager` schedules *when* you draw; your layer owns *how* the commands reach the queue. Bind to deck.gl's existing canvas texture rather than allocating your own, scope the encoder to a single frame, and gate buffer mutation on the previous frame's completion.

<svg viewBox="0 0 940 580" role="img" aria-labelledby="rp-seq-t rp-seq-d" xmlns="http://www.w3.org/2000/svg">
  <title id="rp-seq-t">Per-frame render-pass binding sequence inside a deck.gl custom layer draw call</title>
  <desc id="rp-seq-d">deck.gl's requestAnimationFrame tick invokes layer.draw(parameters), which calls queue.writeBuffer to push the frame's uniforms. Inside a single GPUCommandEncoder scoped to this frame, the layer runs createCommandEncoder, then beginRenderPass against a fresh getCurrentTexture().createView(), then setPipeline and setBindGroup pulled from a cache built once in initializeState and reused every frame, then draw(vertexCount) and end, then queue.submit. After submit, onSubmittedWorkDone() returns a frame fence; that fence gates the next frame's writeBuffer so a buffer write never races the GPU still reading this frame's vertices. The pipeline and bind group persist across frames and are never recompiled.</desc>
  <defs>
    <marker id="rp-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="940" height="580" fill="var(--canvas,#fbf8f2)"/>
  <!-- persistent cache -->
  <rect x="300" y="24" width="360" height="66" rx="12" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2" stroke-dasharray="6 4"/>
  <text x="480" y="50" text-anchor="middle" font-size="13.5" font-weight="700" fill="var(--violet)">Cache · built once in initializeState</text>
  <text x="480" y="72" text-anchor="middle" font-size="12" fill="var(--ink-soft)">GPURenderPipeline + GPUBindGroup — reused every frame</text>
  <!-- tier 1: frame entry -->
  <rect x="40" y="110" width="180" height="56" rx="11" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="130" y="135" text-anchor="middle" font-size="13" font-weight="700" fill="var(--violet)">deck.gl rAF tick</text>
  <text x="130" y="153" text-anchor="middle" font-size="11" fill="var(--ink-soft)">LayerManager schedules</text>
  <rect x="270" y="110" width="190" height="56" rx="11" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="365" y="135" text-anchor="middle" font-size="13" font-weight="700" fill="var(--violet)">layer.draw(parameters)</text>
  <text x="365" y="153" text-anchor="middle" font-size="11" fill="var(--ink-soft)">live viewport state</text>
  <rect x="560" y="110" width="320" height="56" rx="11" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="720" y="135" text-anchor="middle" font-size="13" font-weight="700" fill="var(--teal)">queue.writeBuffer(uniforms)</text>
  <text x="720" y="153" text-anchor="middle" font-size="11" fill="var(--ink-soft)">view · projection matrices, 64 B</text>
  <g stroke="var(--teal-deep)" stroke-width="2" fill="none" marker-end="url(#rp-arrow)">
    <line x1="220" y1="138" x2="270" y2="138"/>
    <line x1="460" y1="138" x2="560" y2="138"/>
  </g>
  <!-- cache feed -->
  <line x1="480" y1="90" x2="471" y2="258" stroke="var(--violet)" stroke-width="1.6" stroke-dasharray="5 4" fill="none" marker-end="url(#rp-arrow)"/>
  <text x="500" y="200" text-anchor="start" font-size="10.5" fill="var(--ink-soft)">cached objects</text>
  <!-- writeBuffer -> encoder -->
  <line x1="720" y1="166" x2="811" y2="258" stroke="var(--teal-deep)" stroke-width="2" fill="none" marker-end="url(#rp-arrow)"/>
  <!-- encoder scope -->
  <rect x="40" y="210" width="860" height="170" rx="12" fill="none" stroke="var(--teal)" stroke-width="2" stroke-dasharray="5 4"/>
  <text x="470" y="234" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--teal)">Single GPUCommandEncoder — scoped to this frame, one submit()</text>
  <!-- encoder steps (flow right to left) -->
  <rect x="736" y="258" width="150" height="92" rx="9" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="811" y="298" text-anchor="middle" font-size="11.5" font-weight="700" fill="var(--teal)">create</text>
  <text x="811" y="316" text-anchor="middle" font-size="11.5" font-weight="700" fill="var(--teal)">CommandEncoder</text>
  <rect x="566" y="258" width="150" height="92" rx="9" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="641" y="290" text-anchor="middle" font-size="11.5" font-weight="700" fill="var(--teal)">beginRenderPass</text>
  <text x="641" y="310" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">getCurrentTexture()</text>
  <text x="641" y="326" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">.createView() · load</text>
  <rect x="396" y="258" width="150" height="92" rx="9" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="471" y="290" text-anchor="middle" font-size="11.5" font-weight="700" fill="var(--violet)">setPipeline</text>
  <text x="471" y="310" text-anchor="middle" font-size="11.5" font-weight="700" fill="var(--violet)">setBindGroup</text>
  <text x="471" y="328" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">from cache</text>
  <rect x="226" y="258" width="150" height="92" rx="9" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="301" y="298" text-anchor="middle" font-size="11.5" font-weight="700" fill="var(--teal)">draw(vertexCount)</text>
  <text x="301" y="316" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">pass.end()</text>
  <rect x="56" y="258" width="150" height="92" rx="9" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="131" y="308" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">queue.submit</text>
  <g stroke="currentColor" stroke-width="1.6" fill="none" marker-end="url(#rp-arrow)">
    <line x1="736" y1="304" x2="716" y2="304"/>
    <line x1="566" y1="304" x2="546" y2="304"/>
    <line x1="396" y1="304" x2="376" y2="304"/>
    <line x1="226" y1="304" x2="206" y2="304"/>
  </g>
  <!-- fence -->
  <rect x="40" y="420" width="360" height="58" rx="11" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="2"/>
  <text x="220" y="446" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">onSubmittedWorkDone() · frame fence</text>
  <text x="220" y="465" text-anchor="middle" font-size="11" fill="var(--ink-soft)">held until the GPU drains this frame</text>
  <line x1="131" y1="350" x2="131" y2="420" stroke="var(--teal-deep)" stroke-width="2" fill="none" marker-end="url(#rp-arrow)"/>
  <!-- fence gates next frame's writeBuffer -->
  <path d="M400 449 L420 449 L420 545 L912 545 L912 92 L720 92 L720 110" fill="none" stroke="var(--gold)" stroke-width="2" stroke-dasharray="6 4" marker-end="url(#rp-arrow)"/>
  <text x="666" y="538" text-anchor="middle" font-size="11" fill="var(--ink-soft)">fence gates the next frame's writeBuffer — no write-while-read</text>
</svg>

## Runnable Reference Implementation

The layer below subclasses deck.gl's `Layer`, acquires the native device in `initializeState`, builds the [compute-versus-render](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) render pipeline and bind group exactly once, and drives a single render pass per `draw`. Every spatial-specific choice is annotated inline. The pipeline and bind group are cached on the layer's `state` so the framework's reactive re-renders never trigger a shader recompile.

```typescript
import { Layer, type LayerContext, type UpdateParameters } from "@deck.gl/core";

// The native handles deck.gl exposes when the WebGPU backend is active.
interface WebGPUContext extends LayerContext {
  device: GPUDevice;
  queue: GPUQueue;
  // luma.gl surfaces the canvas-backed context; getCurrentTexture() returns
  // the SAME swap-chain texture deck.gl rasterizes into this frame.
  gpuCanvasContext: GPUCanvasContext;
  depthTexture: GPUTexture; // deck.gl's shared depth attachment
}

interface RenderState {
  pipeline: GPURenderPipeline;
  bindGroup: GPUBindGroup;
  vertexBuffer: GPUBuffer;     // packed position data, 16-byte aligned
  uniformBuffer: GPUBuffer;    // view/projection matrices, 256-byte sized
  vertexCount: number;
  frameInFlight: Promise<undefined> | null; // the previous frame's fence
}

export class WebGPULayer extends Layer {
  static layerName = "WebGPULayer";
  declare state: RenderState;

  initializeState(context: LayerContext): void {
    const { device } = context as WebGPUContext;

    // Pre-validate the limits a large spatial tile grid will hit, BEFORE any
    // pipeline creation — a failed pipeline throws an opaque error otherwise.
    const required = this.props.tileBufferBytes as number;
    if (device.limits.maxStorageBufferBindingSize < required) {
      throw new Error("maxStorageBufferBindingSize too small for tile grid");
    }

    const pipeline = this.buildPipeline(device);

    // Allocate once. Per-frame createBuffer() is the top cause of allocator jank.
    const vertexBuffer = device.createBuffer({
      size: required,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    // 256 bytes covers two mat4x4<f32> (view + projection) at the dynamic-uniform
    // offset granularity WebGPU enforces; see memory-alignment reference.
    const uniformBuffer = device.createBuffer({
      size: 256,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    const bindGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
    });

    this.setState({
      pipeline,
      bindGroup,
      vertexBuffer,
      uniformBuffer,
      vertexCount: 0,
      frameInFlight: null,
    });
  }

  // deck.gl calls draw() once per rAF tick with the live viewport state.
  draw({ uniforms, context }: { uniforms: Record<string, unknown>; context: LayerContext }): void {
    const { device, queue, gpuCanvasContext, depthTexture } = context as WebGPUContext;
    const { pipeline, bindGroup, vertexBuffer, uniformBuffer, vertexCount } = this.state;
    if (vertexCount === 0) return;

    // Push the frame's view/projection matrices. writeBuffer is non-blocking and
    // the right channel for a <256 KB per-frame uniform on a moving viewport.
    const viewProjection = uniforms.viewProjectionMatrix as Float32Array;
    queue.writeBuffer(uniformBuffer, 0, viewProjection.buffer, viewProjection.byteOffset, 64);

    // Scope the encoder to THIS frame only — never reuse across rAF ticks.
    const encoder = device.createCommandEncoder({ label: "spatial-layer-frame" });

    // Reuse deck.gl's own swap-chain + depth attachment. Allocating a private
    // colour target here would force a full-screen blit and a context switch.
    const pass = encoder.beginRenderPass({
      colorAttachments: [{
        view: gpuCanvasContext.getCurrentTexture().createView(),
        loadOp: "load",   // 'load', not 'clear' — deck.gl already cleared the frame
        storeOp: "store",
      }],
      depthStencilAttachment: {
        view: depthTexture.createView(),
        depthLoadOp: "load",
        depthStoreOp: "store",
      },
    });

    pass.setPipeline(pipeline);              // cached — no recompile on pan/zoom
    pass.setBindGroup(0, bindGroup);         // cached — static layout
    pass.setVertexBuffer(0, vertexBuffer);
    pass.draw(vertexCount);
    pass.end();

    queue.submit([encoder.finish()]);

    // Fence: hold a handle to this frame's completion so the next buffer mutation
    // can wait on it rather than racing the GPU still reading these vertices.
    this.state.frameInFlight = queue.onSubmittedWorkDone();
  }

  // Stream new geometry only after the in-flight frame has drained.
  async updateGeometry(data: Float32Array): Promise<void> {
    const { queue, frameInFlight, vertexBuffer } = this.state;
    if (frameInFlight) await frameInFlight; // avoid write-while-read corruption
    queue.writeBuffer(vertexBuffer, 0, data.buffer, data.byteOffset, data.byteLength);
    this.setState({ vertexCount: data.length / 4 }); // vec4<f32> stride
  }

  finalizeState(): void {
    // Release native handles on unmount / hot-reload to prevent VRAM leaks.
    this.state.vertexBuffer?.destroy();
    this.state.uniformBuffer?.destroy();
  }

  private buildPipeline(device: GPUDevice): GPURenderPipeline {
    const module = device.createShaderModule({ code: this.props.wgsl as string });
    return device.createRenderPipeline({
      layout: "auto",
      vertex: {
        module,
        entryPoint: "vs_main",
        buffers: [{
          arrayStride: 16, // vec4<f32>: lon, lat, elevation, attribute
          attributes: [{ shaderLocation: 0, offset: 0, format: "float32x4" }],
        }],
      },
      fragment: { module, entryPoint: "fs_main", targets: [{ format: navigator.gpu.getPreferredCanvasFormat() }] },
      primitive: { topology: "point-list" },
      depthStencil: { format: "depth24plus", depthWriteEnabled: true, depthCompare: "less-equal" },
    });
  }
}
```

The whole binding hinges on three decisions that are easy to get wrong: `loadOp: "load"` (not `"clear"`) so your pass composites onto deck.gl's already-rendered frame instead of erasing it; reusing `gpuCanvasContext.getCurrentTexture()` so there is no separate target to blit; and stashing `onSubmittedWorkDone()` so `updateGeometry` cannot overwrite vertices the GPU is mid-read on.

## Parameter and Configuration Reference

<figure>
<svg viewBox="0 0 592 276" role="img" aria-labelledby="dgb-state-t dgb-state-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="dgb-state-t">Render state the overlay pass must match, and what happens if it does not</title>
  <desc id="dgb-state-d">A table of four pieces of render state that a WebGPU overlay pass shares with the host renderer. The colour attachment format must match the swap chain format or pipeline creation fails outright. The depth attachment format and its compare function must match or the overlay z-fights with the basemap. The loadOp must be load rather than clear or the overlay erases everything drawn before it. The blend state must be premultiplied alpha to match how the host composited its own layers, or the overlay looks washed out over transparent basemap tiles.</desc>
  <defs>
    <marker id="dgb-state-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="592" height="276" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">SHARED RENDER STATE · MISMATCH SYMPTOMS</text>
  <text x="276" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Must be</text>
  <text x="442" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">If it is not</text>
  <line x1="24" y1="70" x2="525" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">Colour format</text>
  <rect x="199" y="81" width="154" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="276" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">the swap chain format</text>
  <rect x="365" y="81" width="154" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="442" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">pipeline creation fails</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">Depth format + compare</text>
  <rect x="199" y="123" width="154" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="276" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">identical to the host</text>
  <rect x="365" y="123" width="154" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="442" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">z-fighting with the basemap</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">loadOp</text>
  <rect x="199" y="165" width="154" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="276" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">"load"</text>
  <rect x="365" y="165" width="154" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="442" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">the overlay clears the map</text>
  <text x="24" y="227" font-size="11.5" font-weight="700" fill="currentColor">Blend</text>
  <rect x="199" y="207" width="154" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="276" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">premultiplied alpha</text>
  <rect x="365" y="207" width="154" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="442" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">washed-out edges</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.78">Read the formats from the host renderer at runtime — hard-coding them survives exactly one library upgrade.</text>
</svg>
<figcaption>Only the first of these fails loudly. The other three produce a map that renders and looks wrong, which is why they are worth checking deliberately rather than discovering by screenshot comparison.</figcaption>
</figure>

Every tunable referenced above, with guidance for typical spatial workloads.

<div style="overflow-x:auto">

| Parameter | Value used | Spatial-workload guidance |
|---|---|---|
| Vertex `arrayStride` | `16` bytes | One `vec4<f32>` per point (lon, lat, elevation, attribute). Promote `vec3` positions to `vec4` so stride matches the GPU's 16-byte vector alignment rather than a packed 12. |
| Uniform buffer size | `256` bytes | Two `mat4x4<f32>` fit in 128; round to 256 to satisfy the dynamic-uniform offset granularity if you later batch per-tile uniforms. |
| `writeBuffer` payload | 64 bytes (one matrix) | Use `writeBuffer` for per-frame uniforms under ~256 KB; switch to a mapped staging buffer above that to dodge `mapAsync` stalls. |
| Buffer alignment | 16-byte multiples | Unaligned strides silently double bandwidth on AMD/NVIDIA. Pad records to 16 even when 12 would "fit." |
| `colorAttachment.loadOp` | `"load"` | `"load"` to composite onto deck.gl's frame; `"clear"` only if your layer owns the entire canvas. |
| `depthCompare` | `"less-equal"` | `less-equal` lets coincident geometry (stacked tiles at one zoom) draw without z-fighting flicker. |
| `primitive.topology` | `"point-list"` | For point clouds / scatter. Use `"triangle-list"` for filled polygons; the binding logic is identical. |
| In-flight frames | 1 (single fence) | Hold one `onSubmittedWorkDone()` handle. Allow at most two before the queue over-subscribes and latency climbs on a moving map. |
| GPU frame budget | < 2 ms | Target sub-2 ms pass execution to leave headroom for deck.gl's own layers inside a 16.6 ms (60 FPS) frame. |

</div>

### Timestamp profiling

To confirm the sub-2 ms budget, attach a `GPUQuerySet` to the pass rather than wrapping it in `performance.mark()`, which only measures CPU-side submission, not shader execution.

```typescript
const querySet = device.createQuerySet({ type: "timestamp", count: 2 });
const resolveBuffer = device.createBuffer({
  size: 16, // 2 timestamps × 8 bytes (uint64)
  usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
});
const readBuffer = device.createBuffer({
  size: 16,
  usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
});

// Declare timestamp writes on the pass descriptor (modern path).
const pass = encoder.beginRenderPass({
  ...renderPassDescriptor,
  timestampWrites: { querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
});
// ... setPipeline / draw / end ...

// resolveQuerySet lives on the command encoder, NOT the pass encoder.
encoder.resolveQuerySet(querySet, 0, 2, resolveBuffer, 0);
encoder.copyBufferToBuffer(resolveBuffer, 0, readBuffer, 0, 16);
queue.submit([encoder.finish()]);

await queue.onSubmittedWorkDone();
await readBuffer.mapAsync(GPUMapMode.READ);
const ts = new BigUint64Array(readBuffer.getMappedRange());
const durationMs = Number(ts[1] - ts[0]) / 1e6; // nanoseconds -> ms
readBuffer.unmap();
```

The `timestamp-query` feature must be requested at device creation; on adapters that lack it, fall back to CPU marks and treat the number as an upper bound.

## Failure Modes Specific to This Binding

<figure>
<svg viewBox="0 0 876 254" role="img" aria-labelledby="dgb-fail-t dgb-fail-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="dgb-fail-t">Deciding whether the overlay owns the pass or joins one</title>
  <desc id="dgb-fail-d">A decision diagram. The question asks whether the host renderer exposes its command encoder and render pass to a custom layer. On the yes branch the overlay records into the host pass, which means it shares the depth buffer and composites correctly with no extra attachment, and it must not call submit. On the no branch the overlay opens its own render pass against the same texture with loadOp set to load, which preserves what the host drew but gives up the shared depth buffer, so the overlay has to be drawn strictly after everything it should appear above.</desc>
  <defs>
    <marker id="dgb-fail-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="876" height="254" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">OWN THE PASS, OR JOIN ONE?</text>
  <rect x="24" y="100" width="248" height="69" rx="10" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="2"/>
  <text x="148" y="126" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Does the host expose its encoder?</text>
  <text x="148" y="148" text-anchor="middle" font-size="10.5" fill="var(--ink)">a custom layer draw hook</text>
  <rect x="314" y="46" width="248" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="438" y="72" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Record into the host pass</text>
  <text x="438" y="94" text-anchor="middle" font-size="10.5" fill="var(--ink)">shared depth, correct blending</text>
  <path d="M276 135 L293 135 L293 80" fill="none" stroke="currentColor" stroke-width="2" marker-end="url(#dgb-fail-a)"/>
  <line x1="293" y1="80" x2="308" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#dgb-fail-a)"/>
  <text x="280" y="72" font-size="10" font-style="italic" fill="currentColor" opacity="0.85">yes</text>
  <rect x="604" y="46" width="248" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="728" y="72" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Never call submit</text>
  <text x="728" y="94" text-anchor="middle" font-size="10.5" fill="var(--ink)">the host owns the submission</text>
  <line x1="566" y1="80" x2="598" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#dgb-fail-a)"/>
  <rect x="314" y="155" width="248" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="438" y="181" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Open a pass with loadOp "load"</text>
  <text x="438" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">same texture, preserved contents</text>
  <path d="M276 135 L293 135 L293 190" fill="none" stroke="currentColor" stroke-width="2" marker-end="url(#dgb-fail-a)"/>
  <line x1="293" y1="190" x2="308" y2="190" stroke="currentColor" stroke-width="2" marker-end="url(#dgb-fail-a)"/>
  <text x="280" y="182" font-size="10" font-style="italic" fill="currentColor" opacity="0.85">no</text>
  <rect x="604" y="155" width="248" height="69" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="728" y="181" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Draw strictly last</text>
  <text x="728" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">no shared depth to sort with</text>
  <line x1="566" y1="190" x2="598" y2="190" stroke="currentColor" stroke-width="2" marker-end="url(#dgb-fail-a)"/>
  <text x="24" y="244" font-size="10.5" fill="currentColor" opacity="0.78">If both paths are available, take the shared pass — the depth buffer is worth more than the isolation.</text>
</svg>
<figcaption>Calling <code>submit</code> from inside a host-driven draw hook is the single most common way to break this integration: the host has already recorded work into that encoder, and submitting early splits the frame into two submissions that no longer share ordering.</figcaption>
</figure>

**Cleared frame — your layer erases deck.gl's other layers.** Symptom: every layer drawn before yours vanishes, leaving only your geometry on a transparent canvas. Cause: `loadOp: "clear"` on the colour attachment. Fix: use `loadOp: "load"` so the pass composites onto the existing frame. If you genuinely need a clear, you have ordered the layer wrong — it must be the first to draw.

**Pipeline recompile stutter on pan/zoom.** Symptom: a frame-time spike every time the viewport changes. Cause: building the `GPURenderPipeline` or `GPUBindGroup` inside `draw` or `updateState` instead of caching it; deck.gl's reactive cycle re-invokes those on every prop change. Fix: build pipeline and bind group once in `initializeState`, store them on `state`, and only mutate buffer *contents* per frame. Confirm with `device.pushErrorScope("validation")` that no new pipeline objects are created mid-stream.

**Geometry corruption during streaming.** Symptom: points smear or flicker for one frame after a data update. Cause: `writeBuffer`/`mapAsync` overwriting a vertex buffer the GPU is still reading for the in-flight frame. Fix: `await this.state.frameInFlight` before mutating, as in `updateGeometry`; or double-buffer the vertex storage so writes target the idle buffer.

**Stale swap-chain view — `GPUValidationError` on submit.** Symptom: an "attachment texture not from current frame" validation error after a canvas resize. Cause: caching the texture view from `getCurrentTexture()` across frames. Fix: call `gpuCanvasContext.getCurrentTexture().createView()` fresh inside every `draw`; the swap-chain texture is only valid for the frame it was acquired in.

**Device lost mid-stream — silent no-op submits.** Symptom: rendering simply stops, no error. Cause: a driver reset or backgrounded tab fired `device.lost`, invalidating every buffer and pipeline. Fix: subscribe to `device.lost`, tear down via `finalizeState`, re-run device initialization, and degrade to the WebGL2 backend through [browser-support fallback routing](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/) when re-acquisition repeatedly fails. For resilient re-acquisition under driver load, reuse the [device polling](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/setting-up-webgpu-device-polling-for-gis-apps/) pattern.

## Backend / Python Interop Note

The vertex buffer this pass binds expects a 16-byte stride (`vec4<f32>`), and the Python side that produces the stream must emit byte-identical records or the rasterizer reads shifted coordinates. With `pyarrow`, build a fixed-size-list column of four `float32` lanes — `pa.list_(pa.float32(), 4)` — so each record is exactly 16 bytes with no Arrow-level padding between rows, then ship the raw buffer over a binary WebSocket. With `geopandas`, extract coordinates with `geometry.get_coordinates()`, stack lon/lat/elevation/attribute into a C-contiguous `numpy` array of `dtype=np.float32` and shape `(n, 4)`, and call `.tobytes()` — the resulting bytes drop straight into `queue.writeBuffer` with no reparse. The fourth lane is never wasted: carry intensity, classification, or a timestamp there so the promotion from `vec3` to `vec4` pays for itself. The 256-byte uniform sizing on the GPU side mirrors what the matrix-alignment rules in [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) require; if the backend also emits view/projection matrices, serialize them column-major to match WGSL's `mat4x4<f32>` expectation. Delta-encode coordinates between frames where the viewport moves incrementally and batch them into a single `writeBuffer` per frame to keep the main thread free for interaction handlers. Authoritative byte-layout rules are in the [W3C WebGPU specification](https://www.w3.org/TR/webgpu/).

## Related

- [deck.gl Layer Integration with WebGPU](https://www.spatialvisualization.org/framework-integration-backend-synchronization/deckgl-layer-integration-with-webgpu/) — parent reference for attribute-to-buffer mapping and WGSL preprocessing
- [React state hydration for GPU contexts](https://www.spatialvisualization.org/framework-integration-backend-synchronization/react-state-hydration-for-gpu-contexts/) — keeping the control plane out of the per-frame byte path that feeds this pass
- [CesiumJS mapping pipeline optimization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/cesiumjs-mapping-pipeline-optimization/) — the same render-pass binding applied to a 3D Tiles host engine
- [Memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) — the 16-byte and 256-byte rules the buffers above depend on
- [WebGPU compute vs render pipeline fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) — when a preprocessing compute pass should feed this render pass

Up one level: [deck.gl Layer Integration with WebGPU](https://www.spatialvisualization.org/framework-integration-backend-synchronization/deckgl-layer-integration-with-webgpu/).
