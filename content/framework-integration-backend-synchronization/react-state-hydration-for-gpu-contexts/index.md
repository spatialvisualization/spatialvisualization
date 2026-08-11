---
title: "React State Hydration for GPU Contexts"
description: "Bridge React's declarative render cycle to WebGPU's imperative buffer lifecycle: refs, double-buffered staging, useSyncExternalStore, and backend sync."
slug: react-state-hydration-for-gpu-contexts
type: guide
breadcrumb: "React State Hydration for GPU Contexts"
datePublished: 2025-09-18
dateModified: 2026-06-26
---

# React State Hydration for GPU Contexts: Implementation Patterns for Spatial Pipelines

React's declarative reconciliation model and WebGPU's imperative buffer lifecycle run on incompatible clocks. React decides *when* to re-render based on state diffs; WebGPU expects *when* you say so — once per frame, aligned to `requestAnimationFrame`. The friction surfaces hardest in spatial applications: a map view streaming camera matrices, layer visibility flags, attribute arrays, and compute parameters at 60–120 Hz. Route that state through component props and you trigger reconciliation on every mouse-wheel tick, stall the main thread, and fragment GPU memory as buffers are torn down and reallocated mid-stream. This page establishes a deterministic bridge between React's component tree and WebGPU's command queue so that spatial state reaches the GPU with minimal copies and zero render-pipeline stalls. It is a core building block of [Framework Integration & Backend Synchronization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/), where frontend state must mirror real-time backend streams without dropping frames.

The governing principle throughout: **React is the control plane, the GPU context is the data plane.** React decides *what* should be on screen; it never carries the bytes.

<svg viewBox="0 0 920 470" role="img" aria-labelledby="hydr-arch-t hydr-arch-d" xmlns="http://www.w3.org/2000/svg">
  <title id="hydr-arch-t">React control plane and the WebGPU data plane, joined only by the requestAnimationFrame write loop</title>
  <desc id="hydr-arch-d">On the left, React's control plane runs setState or store dispatch, then reconciliation, then exposes one consistent snapshot through useSyncExternalStore. It decides what is on screen but never carries the bytes. A thin dashed intent arrow tells the ref-held WebGPU context what to render. On the right the data plane holds a GPUDevice, its GPUQueue, a small uniform buffer of view parameters, and a large storage buffer of attributes. The only path that actually moves bytes is the requestAnimationFrame loop, which reads the snapshot and performs one queue.writeBuffer and one flip per painted frame.</desc>
  <defs>
    <marker id="hydr-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="920" height="470" fill="var(--canvas,#fbf8f2)"/>
  <!-- control-plane panel -->
  <rect x="16" y="40" width="290" height="300" rx="12" fill="none" stroke="var(--violet)" stroke-width="2" stroke-dasharray="5 4"/>
  <text x="161" y="64" text-anchor="middle" font-size="14" font-weight="700" fill="var(--violet)">React — control plane</text>
  <g fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5">
    <rect x="36" y="78" width="250" height="44" rx="8"/>
    <rect x="36" y="142" width="250" height="44" rx="8"/>
    <rect x="36" y="206" width="250" height="56" rx="8"/>
  </g>
  <g stroke="currentColor" stroke-width="1.5" marker-end="url(#hydr-arrow)">
    <line x1="161" y1="122" x2="161" y2="142"/>
    <line x1="161" y1="186" x2="161" y2="206"/>
  </g>
  <g fill="var(--ink)" text-anchor="middle" font-size="13">
    <text x="161" y="105">setState / store dispatch</text>
    <text x="161" y="169">reconciliation (diff)</text>
    <text x="161" y="229">consistent snapshot<tspan x="161" dy="15" font-size="11">useSyncExternalStore</tspan></text>
  </g>
  <text x="161" y="296" text-anchor="middle" font-size="11.5" fill="var(--ink-soft)">Decides <tspan font-style="italic">what</tspan> is on screen</text>
  <text x="161" y="313" text-anchor="middle" font-size="11.5" fill="var(--ink-soft)">— never carries the bytes</text>
  <!-- data-plane panel -->
  <rect x="560" y="40" width="344" height="300" rx="12" fill="none" stroke="var(--teal)" stroke-width="2" stroke-dasharray="5 4"/>
  <text x="732" y="64" text-anchor="middle" font-size="14" font-weight="700" fill="var(--teal)">WebGPU context · held in useRef — data plane</text>
  <g fill="var(--bg-tint)" stroke="var(--teal)" stroke-width="1.5">
    <rect x="580" y="78" width="304" height="40" rx="8"/>
    <rect x="580" y="138" width="304" height="42" rx="8"/>
    <rect x="580" y="210" width="145" height="66" rx="8"/>
    <rect x="739" y="210" width="145" height="66" rx="8"/>
  </g>
  <g fill="var(--ink)" text-anchor="middle" font-size="13">
    <text x="732" y="103">GPUDevice</text>
    <text x="732" y="164">GPUQueue</text>
    <text x="652" y="238">uniform buffer<tspan x="652" dy="15" font-size="11">view params · 16 B</tspan></text>
    <text x="811" y="238">storage buffer<tspan x="811" dy="15" font-size="11">attributes · MB</tspan></text>
  </g>
  <text x="732" y="306" text-anchor="middle" font-size="11.5" fill="var(--ink-soft)">Allocated once · survives every re-render</text>
  <!-- thin intent arrow -->
  <line x1="306" y1="150" x2="580" y2="98" stroke="var(--violet)" stroke-width="1.5" stroke-dasharray="4 4" marker-end="url(#hydr-arrow)" fill="none"/>
  <text x="442" y="112" text-anchor="middle" font-size="12" fill="var(--violet)">intent — what to render</text>
  <!-- rAF write loop band -->
  <rect x="300" y="388" width="320" height="58" rx="10" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="2"/>
  <text x="460" y="412" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">requestAnimationFrame loop</text>
  <text x="460" y="430" text-anchor="middle" font-size="11" fill="var(--ink-soft)">one write · one flip per painted frame</text>
  <!-- snapshot -> rAF -->
  <polyline points="161,262 161,417 300,417" fill="none" stroke="currentColor" stroke-width="1.5" marker-end="url(#hydr-arrow)"/>
  <text x="180" y="350" font-size="11" fill="var(--ink-soft)">snapshot</text>
  <!-- rAF -> buffers (the only bytes) -->
  <polyline points="620,417 838,417 838,278" fill="none" stroke="var(--teal-deep)" stroke-width="3" marker-end="url(#hydr-arrow)"/>
  <text x="838" y="360" text-anchor="middle" font-size="12" font-weight="700" fill="var(--teal-deep)">queue.writeBuffer</text>
  <text x="838" y="376" text-anchor="middle" font-size="11" fill="var(--ink-soft)">the only path that moves bytes</text>
</svg>

## Prerequisites

Before applying these patterns, you should be comfortable with:

1. **WebGPU device acquisition** — the `navigator.gpu.requestAdapter()` / `requestDevice()` handshake and its lifecycle, covered in [initializing WebGPU devices for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/). This page assumes a `GPUDevice` already exists.
2. **The difference between the compute and render paths** — see [WebGPU compute vs render pipeline fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/). Hydration feeds both, but the buffer usage flags differ.
3. **Buffer alignment rules** — typed-array packing must respect WGSL's [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/), especially the 16-byte rule for `vec3`/`vec4` and the 256-byte rule for dynamic uniform offsets.
4. **React 18+** — concurrent rendering, `useRef`, `useEffect` cleanup semantics, and `useSyncExternalStore`. Concurrent features make tearing a real concern, which is why the external-store path matters.
5. **Browsers** — Chrome/Edge 113+ or any Chromium with WebGPU enabled. For environments without it, hydration must degrade gracefully through [browser support and fallback routing](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/) rather than throwing on mount.
6. **Data assumptions** — spatial state is expressible as flat typed arrays (`Float32Array`, `Uint32Array`). Nested object graphs must be serialized to these before they touch a buffer.

## State Update Channels: API Reference

<figure>
<svg viewBox="0 0 493 276" role="img" aria-labelledby="rx-channels-t rx-channels-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="rx-channels-t">Which update channel each kind of state change belongs in</title>
  <desc id="rx-channels-d">A table routing four kinds of state change to the right update channel and naming the cost of getting it wrong. A camera change every frame belongs in a ref plus a uniform write, never in component state, because setState per frame re-renders the tree sixty times a second. A layer visibility toggle belongs in component state and costs a bind group swap. A data replacement belongs in an effect keyed on the data identity and costs a buffer reallocation. A style tweak belongs in a uniform write with no React involvement at all.</desc>
  <defs>
    <marker id="rx-channels-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="493" height="276" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">STATE CHANGE · CHANNEL · COST</text>
  <text x="233" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Channel</text>
  <text x="377" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Cost when done right</text>
  <line x1="24" y1="70" x2="449" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">Camera, per frame</text>
  <rect x="167" y="81" width="132" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="233" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">ref + uniform write</text>
  <rect x="311" y="81" width="132" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="377" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">one 64-byte write</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">Layer visibility</text>
  <rect x="167" y="123" width="132" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="233" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">component state</text>
  <rect x="311" y="123" width="132" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="377" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">a bind group swap</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">Data replaced</text>
  <rect x="167" y="165" width="132" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="233" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">effect on data identity</text>
  <rect x="311" y="165" width="132" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="377" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">one reallocation</text>
  <text x="24" y="227" font-size="11.5" font-weight="700" fill="currentColor">Style tweak</text>
  <rect x="167" y="207" width="132" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="233" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">uniform write, no React</text>
  <rect x="311" y="207" width="132" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="377" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">effectively free</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.78">If a value changes every frame, it belongs in a ref — React never needs to know it moved.</text>
</svg>
<figcaption>The first row is where most React integrations go wrong. Camera state feels like state, and putting it in <code>useState</code> turns every pan into a full reconciliation pass that the GPU work then waits behind.</figcaption>
</figure>

There is no single "upload" call in WebGPU; the right channel depends on payload size, how often it changes, and whether you need the GPU to read it back. Choosing wrong is the most common cause of frame-time spikes during camera interaction.

<div style="overflow-x:auto">

| Channel | API | Best for | Constraint | Sync cost |
|---|---|---|---|---|
| Direct queue write | `device.queue.writeBuffer(buf, offset, data)` | Per-frame uniforms (camera, zoom, time) under ~256 KB | `offset` and `size` must be multiples of 4 bytes | Non-blocking; driver stages internally |
| Mapped-at-creation | `createBuffer({ mappedAtCreation: true })` | One-time initial hydration of static geometry | Whole buffer mapped; must `unmap()` before use | None (synchronous fill) |
| Async map for write | `buffer.mapAsync(GPUMapMode.WRITE)` | Large streaming payloads (>256 KB attribute arrays) | Buffer needs `MAP_WRITE \| COPY_SRC`; awaits availability | Awaits a microtask; never call on an in-flight buffer |
| Staging + copy | `copyBufferToBuffer(staging, 0, gpuBuf, 0, n)` | Zero-copy bulk ingest of binary backend chunks | Staging buffer needs `MAP_WRITE \| COPY_SRC` | One extra GPU copy, no CPU serialization |
| Work-done fence | `device.queue.onSubmittedWorkDone()` | Knowing a frame's writes are consumed | Returns a promise that resolves after submit completes | Awaits GPU drain; use for generation gating |

</div>

The decision rule for spatial workloads: small, every-frame state (16–256 bytes of camera and view parameters) goes through `queue.writeBuffer`. Bulk attribute streams (point clouds, feature arrays measured in megabytes) go through staging buffers or `mapAsync`. Mixing them — for example, calling `mapAsync` on a 64-byte uniform every frame — forces the queue to await buffer availability and reintroduces exactly the stall you were avoiding.

## Implementation Walkthrough

### Step 1 — Own the context outside the render cycle

Encapsulate every GPU resource in a `useRef`. Refs survive re-renders without causing them, so the device and its buffers are allocated once and never participate in reconciliation. State is the control plane; the ref-held context is the data plane.

```typescript
import { useRef, useState, useEffect } from "react";

interface SpatialState {
  camera: { x: number; y: number; z: number };
  zoom: number;
}

export function useGPUState(initialState: SpatialState) {
  const deviceRef = useRef<GPUDevice | null>(null);
  const uniformBufferRef = useRef<GPUBuffer | null>(null);
  const [state, setState] = useState<SpatialState>(initialState);

  // Allocate device + persistent uniform buffer once on mount.
  useEffect(() => {
    let isMounted = true;
    const init = async () => {
      if (!navigator.gpu) throw new Error("WebGPU not supported");
      const adapter = await navigator.gpu.requestAdapter();
      if (!adapter) throw new Error("No WebGPU adapter available");
      const device = await adapter.requestDevice();
      if (!isMounted) return; // component unmounted during async init

      // 16 bytes: camera (vec3<f32>) + zoom (f32). A vec3 must start on a
      // 16-byte boundary, so one vec4-sized block is the safe minimum.
      const uniformBuffer = device.createBuffer({
        size: 16,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });

      deviceRef.current = device;
      uniformBufferRef.current = uniformBuffer;
    };
    init();

    return () => {
      isMounted = false;
      uniformBufferRef.current?.destroy();
      deviceRef.current?.destroy();
    };
  }, []);

  return { state, setState, deviceRef, uniformBufferRef };
}
```

The `isMounted` guard matters: WebGPU init is asynchronous, and in React's Strict Mode (and during fast route changes) a component can unmount before `requestDevice()` resolves. Without the guard you write into a destroyed ref or leak a device.

### Step 2 — Hydrate on change, but write through the queue

Splitting initialization from the per-change write keeps the hot path tiny. The hydration effect packs the latest state into a `Float32Array` and pushes it with `queue.writeBuffer` — the idiomatic non-blocking path for small uniforms. Note the packing order respects the alignment rule from the reference table: three position floats plus zoom fill exactly one 16-byte block.

```typescript
useEffect(() => {
  const device = deviceRef.current;
  const uniformBuffer = uniformBufferRef.current;
  if (!device || !uniformBuffer) return;

  // Pack as a single vec4-equivalent: [x, y, z, zoom].
  const uniformData = new Float32Array([
    state.camera.x,
    state.camera.y,
    state.camera.z,
    state.zoom,
  ]);
  device.queue.writeBuffer(uniformBuffer, 0, uniformData);
}, [state]);
```

For uniforms larger than a few descriptors, lay them out following [structuring uniform buffers for coordinate alignment](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/structuring-uniform-buffers-for-coordinate-alignment/) — get the byte offsets wrong and `writeBuffer` happily uploads garbage that the shader reads as NaN coordinates.

### Step 3 — Double-buffer high-frequency state

When state changes faster than a frame (a dragged camera firing dozens of `setState` calls between paints), writing directly into the buffer the GPU is currently reading risks a read/write hazard and visual tearing. Maintain two buffers and flip the bind group each frame: the GPU reads buffer *A* this frame while you write buffer *B* for the next. This is the same discipline that prevents tile-stream tearing in [CesiumJS mapping pipeline optimization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/cesiumjs-mapping-pipeline-optimization/).

```typescript
function createDoubleBuffer(device: GPUDevice, size: number) {
  const make = () =>
    device.createBuffer({
      size,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  const buffers: [GPUBuffer, GPUBuffer] = [make(), make()];
  let write = 0;

  return {
    // Write the next frame's state into the back buffer.
    hydrate(data: Float32Array) {
      device.queue.writeBuffer(buffers[write], 0, data);
    },
    // Read this frame's state from the front buffer, then flip.
    current(): GPUBuffer {
      const front = buffers[write];
      write = write ^ 1; // toggle 0 <-> 1
      return front;
    },
    destroy() {
      buffers[0].destroy();
      buffers[1].destroy();
    },
  };
}
```

<svg viewBox="0 0 900 360" role="img" aria-labelledby="hydr-db-t hydr-db-d" xmlns="http://www.w3.org/2000/svg">
  <title id="hydr-db-t">Double-buffered hydration: the GPU reads the front buffer while the CPU writes the back buffer, then the roles flip each frame</title>
  <desc id="hydr-db-d">In frame N the render pass reads buffer A as the front buffer while queue.writeBuffer fills buffer B as the back buffer, so no buffer is read and written at the same time. Calling current() toggles the write index with write XOR 1. In frame N+1 the roles flip: the GPU now reads buffer B and the CPU writes buffer A. Alternating ownership every frame removes the read or write hazard that causes visual tearing.</desc>
  <defs>
    <marker id="hydr-db-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="900" height="360" fill="var(--canvas,#fbf8f2)"/>
  <!-- frame N -->
  <text x="225" y="34" text-anchor="middle" font-size="14" font-weight="700" fill="var(--ink)">Frame N</text>
  <rect x="105" y="78" width="240" height="64" rx="9" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="225" y="104" text-anchor="middle" font-size="13" font-weight="700" fill="var(--teal-deep)">buffer A · front</text>
  <text x="225" y="123" text-anchor="middle" font-size="11" fill="var(--ink)">GPU reads</text>
  <rect x="105" y="206" width="240" height="64" rx="9" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="225" y="232" text-anchor="middle" font-size="13" font-weight="700" fill="var(--violet)">buffer B · back</text>
  <text x="225" y="251" text-anchor="middle" font-size="11" fill="var(--ink)">CPU writes next frame</text>
  <text x="225" y="62" text-anchor="middle" font-size="11.5" fill="var(--teal)">render pass</text>
  <line x1="225" y1="68" x2="225" y2="78" stroke="var(--teal)" stroke-width="1.5" marker-end="url(#hydr-db-arrow)"/>
  <text x="225" y="300" text-anchor="middle" font-size="11.5" fill="var(--violet)">queue.writeBuffer</text>
  <line x1="225" y1="290" x2="225" y2="270" stroke="var(--violet)" stroke-width="1.5" marker-end="url(#hydr-db-arrow)"/>
  <!-- flip -->
  <line x1="355" y1="174" x2="545" y2="174" stroke="var(--gold)" stroke-width="3" marker-end="url(#hydr-db-arrow)"/>
  <text x="450" y="160" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">current()</text>
  <text x="450" y="196" text-anchor="middle" font-size="11" fill="var(--ink-soft)">flip: write ^= 1</text>
  <!-- frame N+1 -->
  <text x="675" y="34" text-anchor="middle" font-size="14" font-weight="700" fill="var(--ink)">Frame N+1</text>
  <rect x="555" y="78" width="240" height="64" rx="9" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="675" y="104" text-anchor="middle" font-size="13" font-weight="700" fill="var(--violet)">buffer A · back</text>
  <text x="675" y="123" text-anchor="middle" font-size="11" fill="var(--ink)">CPU writes next frame</text>
  <rect x="555" y="206" width="240" height="64" rx="9" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="675" y="232" text-anchor="middle" font-size="13" font-weight="700" fill="var(--teal-deep)">buffer B · front</text>
  <text x="675" y="251" text-anchor="middle" font-size="11" fill="var(--ink)">GPU reads</text>
  <text x="675" y="300" text-anchor="middle" font-size="11.5" fill="var(--teal)">render pass</text>
  <line x1="675" y1="290" x2="675" y2="270" stroke="var(--teal)" stroke-width="1.5" marker-end="url(#hydr-db-arrow)"/>
  <text x="675" y="62" text-anchor="middle" font-size="11.5" fill="var(--violet)">queue.writeBuffer</text>
  <line x1="675" y1="68" x2="675" y2="78" stroke="var(--violet)" stroke-width="1.5" marker-end="url(#hydr-db-arrow)"/>
  <text x="450" y="340" text-anchor="middle" font-size="11.5" fill="var(--ink-soft)">No buffer is read and written in the same frame — the read/write hazard that causes tearing is gone.</text>
</svg>

Drive the flip from a single `requestAnimationFrame` loop, never from inside an effect — effects fire on React's schedule, not the display's, and you want exactly one write and one flip per painted frame.

### Step 4 — Offload transformation to the GPU

Rather than hydrating precomputed matrices, hydrate raw inputs and let a compute pass derive them. React uploads positions and transform parameters; a [compute pipeline](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) projects coordinates, applies LOD thresholds, and emits instance attributes in parallel. This keeps the CPU-side payload small and writes the heavy math where it belongs. The pattern mirrors modern [deck.gl layer integration with WebGPU](https://www.spatialvisualization.org/framework-integration-backend-synchronization/deckgl-layer-integration-with-webgpu/), where CPU geometry processing is replaced by GPU-native passes, and the compute output binds straight into a vertex buffer with no intermediate CPU serialization.

```wgsl
struct ViewParams {
  camera: vec3<f32>,
  zoom:   f32,
};

@group(0) @binding(0) var<uniform> view: ViewParams;
@group(0) @binding(1) var<storage, read>       raw_positions: array<vec2<f32>>;
@group(0) @binding(2) var<storage, read_write> screen_positions: array<vec2<f32>>;

@compute @workgroup_size(64)
fn project(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= arrayLength(&raw_positions)) { return; }

  // Hydrated view params drive an on-GPU projection; React never
  // recomputes per-point screen coordinates on the main thread.
  let world = raw_positions[i] - view.camera.xy;
  screen_positions[i] = world * view.zoom;
}
```

### Step 5 — Subscribe to external stores without tearing

For state shared across many components — a global camera store, a feature-selection store — `useState` causes prop drilling and redundant renders. `useSyncExternalStore` ([React reference](https://react.dev/reference/react/useSyncExternalStore)) subscribes safely under concurrent rendering and gives you a single snapshot to hydrate from, avoiding the tearing that plain external subscriptions risk.

```typescript
import { useSyncExternalStore } from "react";

function useSpatialSnapshot(store: SpatialStore, deviceRef: React.RefObject<GPUDevice>, buf: GPUBuffer) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);

  // Hydrate the consistent snapshot straight into the GPU queue.
  const device = deviceRef.current;
  if (device) {
    device.queue.writeBuffer(buf, 0, snapshot.packed); // packed: Float32Array
  }
  return snapshot;
}
```

## Memory and Performance Implications

- **VRAM footprint.** Per-frame uniforms are negligible (tens of bytes). The cost lives in attribute buffers: a 5M-point cloud at `vec2<f32>` is 40 MB, doubled to 80 MB if you double-buffer it. Reserve double-buffering for state that genuinely changes every frame (view params); stream large geometry into a single buffer and mutate only the dirty range.
- **Transfer cost.** `queue.writeBuffer` copies into a driver-managed staging area, so a 16-byte write is effectively free but a 40 MB write per frame is not — it saturates the PCIe bus. Stream large arrays in dirty-rectangle slices keyed to the changed feature IDs, not as whole-buffer rewrites.
- **Reconciliation cost.** The entire point of the ref-held context is that hydration does *not* re-render. If React DevTools shows your map component re-rendering on every camera delta, state is leaking into the render path — move it behind a ref or an external store.
- **Workgroup sizing.** The projection compute pass above uses `@workgroup_size(64)`, a safe default across NVIDIA (warp 32) and AMD/Intel (wavefront 64). Dispatch `Math.ceil(pointCount / 64)` workgroups; tune only after profiling with timestamp queries.
- **Frame budget.** Target the full hydrate → compute → render chain under 16 ms (60 Hz) or 8 ms (120 Hz). Hydration of small uniforms should consume well under 1 ms of that; if it does not, you are using the wrong update channel.

## Failure Modes and Diagnostics

<figure>
<svg viewBox="0 0 734 268" role="img" aria-labelledby="rx-strict-t rx-strict-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="rx-strict-t">What Strict Mode’s double invocation does to a GPU effect</title>
  <desc id="rx-strict-d">Two lanes compare an unguarded effect with a guarded one under React Strict Mode, which mounts, unmounts and remounts every component in development. The unguarded effect creates a device and buffers on the first mount, has its cleanup skipped or run late, then creates a second set on the remount — leaving the first set allocated and unreachable, which shows up as doubled VRAM. The guarded effect creates resources on the first mount, destroys every one of them in its cleanup, and creates a fresh set on the remount, so exactly one set is ever live.</desc>
  <defs>
    <marker id="rx-strict-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="734" height="268" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">STRICT MODE · MOUNT, UNMOUNT, REMOUNT</text>
  <rect x="24" y="38" width="686" height="85" rx="10" fill="none" stroke="currentColor" stroke-width="1.2" opacity="0.28"/>
  <text x="34" y="84" font-size="11.5" font-weight="700" fill="currentColor" opacity="0.85">Unguarded</text>
  <rect x="24" y="137" width="686" height="85" rx="10" fill="none" stroke="currentColor" stroke-width="1.2" opacity="0.28"/>
  <text x="34" y="184" font-size="11.5" font-weight="700" fill="currentColor" opacity="0.85">Guarded</text>
  <rect x="111" y="46" width="177" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="200" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Mount: create resources</text>
  <text x="200" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">device + buffers</text>
  <rect x="322" y="46" width="177" height="69" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="410" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Unmount: no cleanup</text>
  <text x="410" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">handles are dropped</text>
  <rect x="533" y="46" width="177" height="69" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="622" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Remount: create again</text>
  <text x="622" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">VRAM has doubled</text>
  <rect x="111" y="145" width="177" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="200" y="170" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Mount: create resources</text>
  <text x="200" y="192" text-anchor="middle" font-size="10" fill="var(--ink)">device + buffers</text>
  <rect x="322" y="145" width="177" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="410" y="170" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Unmount: destroy all</text>
  <text x="410" y="192" text-anchor="middle" font-size="10" fill="var(--ink)">every buffer.destroy()</text>
  <rect x="533" y="145" width="177" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="622" y="170" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Remount: one live set</text>
  <text x="622" y="192" text-anchor="middle" font-size="10" fill="var(--ink)">VRAM is flat</text>
  <line x1="292" y1="80" x2="316" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#rx-strict-a)"/>
  <line x1="503" y1="80" x2="527" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#rx-strict-a)"/>
  <line x1="292" y1="180" x2="316" y2="180" stroke="currentColor" stroke-width="2" marker-end="url(#rx-strict-a)"/>
  <line x1="503" y1="180" x2="527" y2="180" stroke="currentColor" stroke-width="2" marker-end="url(#rx-strict-a)"/>
  <text x="24" y="260" font-size="10.5" fill="currentColor" opacity="0.8">Watch the leak by logging total allocated bytes on every create and destroy — the number should return to its baseline.</text>
</svg>
<figcaption>Strict Mode is not the bug; it is the test. An effect that leaks under a double invocation leaks in production too, just more slowly — every time the component genuinely remounts.</figcaption>
</figure>

- **`GPUValidationError` on write** — `writeBuffer` offset or size is not a multiple of 4, or the write exceeds the buffer's allocated size. Cause: a typed-array layout that ignored alignment, or a buffer sized for the wrong vector type. Fix: recheck packing against the alignment rules and validate `data.byteLength + offset <= buffer.size`. Wrap dispatch regions in `device.pushErrorScope("validation")` / `popErrorScope()` during development to surface the exact call.
- **`OperationError` on `mapAsync`** — you called `mapAsync` on a buffer still in use by an unsubmitted or in-flight command. Cause: mapping a per-frame uniform instead of using `queue.writeBuffer`, or remapping before `onSubmittedWorkDone()` resolved. Fix: route small frequent writes through the queue; for staged uploads, await the previous frame's work-done fence before remapping.
- **Device lost** — `device.lost` resolves (GPU reset, driver crash, tab backgrounded). Every ref-held buffer is now invalid. Fix: subscribe to `device.lost`, mark the context dead, and re-run init; do not keep writing into orphaned handles. This is also the trigger to engage [fallback routing](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/) if reacquisition fails.
- **Out-of-order frames / tearing** — backend stream frames arrive late and overwrite newer state, or concurrent renders read a half-written buffer. Fix: stamp each hydration with a monotonic generation counter and an `AbortController`; discard any incoming frame whose generation is older than the last applied one, and use double-buffering so the GPU never reads the buffer being written.
- **Memory leak in long sessions** — VRAM climbs over hours in a kiosk dashboard. Cause: components unmount without destroying buffers, or new buffers are allocated per state change instead of reused. Fix: every `useEffect` that creates a buffer or device must `destroy()` it in cleanup; mutate existing buffers rather than reallocating.

## Backend Synchronization

Real-time spatial streams from Python backends (via WebSockets or a binary protocol) must be paced to the hydration cycle, not the network. Decode into a typed array off the main thread where possible, gate by generation counter, and write the freshest snapshot once per frame. On the backend side, pack tightly so the bytes map straight onto the GPU buffer layout with no client-side reshaping:

```python
import struct

# One point = lon(f32) + lat(f32). Matches vec2<f32> on the GPU side,
# so the client copies the payload into the storage buffer with no reshape.
POINT_FORMAT = "<2f"

def pack_points(points):
    return b"".join(struct.pack(POINT_FORMAT, lon, lat) for lon, lat in points)
```

Use `AbortController` on the client to cancel stale hydration requests, and discard frames whose generation counter is behind the last applied snapshot. Teardown is non-negotiable: an unmounting view must call `buffer.destroy()` and `device.destroy()` to avoid accumulating GPU memory across a long-running session. For binary tile ingest at scale, the staging-buffer path described in [CesiumJS mapping pipeline optimization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/cesiumjs-mapping-pipeline-optimization/) carries these chunks into GPU memory without a JSON parse step.

## Continue in this section

- **[Avoiding GPU buffer leaks in React Strict Mode](https://www.spatialvisualization.org/framework-integration-backend-synchronization/react-state-hydration-for-gpu-contexts/avoiding-gpu-buffer-leaks-in-react-strict-mode/)** — the idempotent `useEffect` cleanup that survives StrictMode's double-invoked effects without orphaning a `GPUBuffer` or pipeline.

## Keeping renders and frames independent

The deeper principle behind every pattern on this page is that a React render and a GPU frame should be able to happen without each other. A render that does not touch the GPU is free; a frame that does not re-render the tree is free; and coupling them means paying both costs whenever either one is needed.

In practice that means the render path reads no GPU state and the frame path sets no React state. A component renders a canvas, some controls and whatever chrome the map needs, and none of that depends on what the GPU is currently holding. The frame path reads a mutable staging object the controls have written to, does its uploads and its passes, and returns — without calling a setter, because a setter would schedule a render, which would schedule a frame.

The one place the two legitimately meet is when the GPU produces a value the interface has to display: a feature count for a legend, an identifier for a tooltip. Those should be read from a readback ring a frame or two late and pushed into React state at a deliberately low rate — a few times a second rather than sixty — because a legend that updates at 10 Hz is indistinguishable from one that updates at 60 Hz, and the difference in reconciliation work is fifty renders a second the map did not have to do.

## Where to Go Next

- **[Vue wrapper patterns for spatial components](https://www.spatialvisualization.org/framework-integration-backend-synchronization/vue-wrapper-patterns-for-spatial-components/)** — the same control-plane/data-plane split expressed with `shallowRef` and the Composition API.
- **[deck.gl layer integration with WebGPU](https://www.spatialvisualization.org/framework-integration-backend-synchronization/deckgl-layer-integration-with-webgpu/)** — binding hydrated buffers into custom layer render passes.
- **[Memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/)** — the packing rules every hydration write depends on.

The shortest summary of everything above: React owns what the user changes, the frame owns what the GPU does, and a plain mutable object is the only thing that crosses between them.

## Conclusion

State hydration for GPU contexts turns the impedance mismatch between a declarative UI framework and an imperative graphics API into a predictable pipeline. Keep React on the control plane, hold the device and its buffers in refs, double-buffer the state that changes every frame, push transformation into compute passes, and gate backend streams by generation counter. Done this way, a GIS dashboard, a telemetry viewer, or a large mapping surface holds sub-16 ms frames even under heavy spatial load — and React never re-renders to move a single byte.

## Related

- [Framework Integration & Backend Synchronization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/) — parent section
- [CesiumJS Mapping Pipeline Optimization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/cesiumjs-mapping-pipeline-optimization/)
- [deck.gl Layer Integration with WebGPU](https://www.spatialvisualization.org/framework-integration-backend-synchronization/deckgl-layer-integration-with-webgpu/)
- [Vue Wrapper Patterns for Spatial Components](https://www.spatialvisualization.org/framework-integration-backend-synchronization/vue-wrapper-patterns-for-spatial-components/)
- [WebGPU Compute vs Render Pipeline Fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/)
- [Memoizing GPU Pipelines Across React Renders](https://www.spatialvisualization.org/framework-integration-backend-synchronization/react-state-hydration-for-gpu-contexts/memoizing-gpu-pipelines-across-react-renders/) — the cache key a pipeline needs, and why useMemo is the wrong place to hold one.

Up: [Framework Integration & Backend Synchronization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/)
