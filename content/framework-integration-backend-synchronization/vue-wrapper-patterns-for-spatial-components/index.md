---
title: "Vue Wrapper Patterns for Spatial Components"
description: "Wrap WebGPU/WebGL spatial engines in Vue 3 without leaking GPU handles into reactivity: shallowRef context, Composition API render loops, and bind-group caching."
slug: vue-wrapper-patterns-for-spatial-components
type: guide
breadcrumb: "Vue Wrapper Patterns for Spatial Components"
datePublished: 2025-09-22
dateModified: 2026-06-26
---

# Vue Wrapper Patterns for Spatial Components: Composition API Bridges to WebGPU

A Vue spatial component has to reconcile two clocks that do not agree. Vue's reactivity graph decides *when* effects run, based on dependency tracking through `Proxy` traps; WebGPU expects work to be encoded and submitted exactly once per frame, aligned to `requestAnimationFrame`. Bind a `GPUBuffer`, a device handle, or a five-million-element coordinate array directly to `reactive()` and every property access pays a proxy `get` tax, every mutation schedules a re-render, and a camera drag at 120 Hz turns into a reactivity storm that stalls the main thread and thrashes GPU memory. This page establishes a deterministic wrapper boundary so that Vue orchestrates *what* the spatial scene should contain while raw GPU bytes stay completely outside the reactive system. It is a core building block of [Framework Integration & Backend Synchronization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/), where component state must mirror real-time backend streams without dropping frames.

The governing principle mirrors the one used on the [React state hydration](https://www.spatialvisualization.org/framework-integration-backend-synchronization/react-state-hydration-for-gpu-contexts/) side: **the Composition API is the control plane, the GPU context is the data plane.** Composables decide intent; they never carry the bytes.

<svg viewBox="0 0 920 480" role="img" aria-labelledby="vue-arch-t vue-arch-d" xmlns="http://www.w3.org/2000/svg">
  <title id="vue-arch-t">Vue Composition API control plane and the WebGPU data plane, joined only by the useRenderLoop rAF tick</title>
  <desc id="vue-arch-d">On the left, Vue's reactive graph is the control plane: declarative layer props flow into ref and reactive camera state, then into a computed projection extent, then into a watch with flush set to post that diffs intent. It decides what the scene contains but never carries the bytes. A thin dashed intent arrow tells the shallowRef-held WebGPU context what to render. On the right the data plane holds a GPUDevice, its GPUQueue, a 16-byte uniform buffer, and a large storage buffer of attributes — all held in shallowRef so Vue never proxies the handles. The only path that actually moves bytes is the useRenderLoop requestAnimationFrame tick, which reads the latest snapshot and performs one queue.writeBuffer and one submit per painted frame.</desc>
  <defs>
    <marker id="vue-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="920" height="480" fill="var(--canvas,#fbf8f2)"/>
  <!-- control-plane panel -->
  <rect x="16" y="44" width="300" height="318" rx="12" fill="none" stroke="var(--violet)" stroke-width="2" stroke-dasharray="5 4"/>
  <text x="166" y="68" text-anchor="middle" font-size="14" font-weight="700" fill="var(--violet)">Vue Composition API — control plane</text>
  <g fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5">
    <rect x="36" y="82" width="260" height="44" rx="8"/>
    <rect x="36" y="142" width="260" height="44" rx="8"/>
    <rect x="36" y="202" width="260" height="44" rx="8"/>
    <rect x="36" y="262" width="260" height="50" rx="8"/>
  </g>
  <g stroke="currentColor" stroke-width="1.5" marker-end="url(#vue-arrow)">
    <line x1="166" y1="126" x2="166" y2="142"/>
    <line x1="166" y1="186" x2="166" y2="202"/>
    <line x1="166" y1="246" x2="166" y2="262"/>
  </g>
  <g fill="var(--ink)" text-anchor="middle" font-size="13">
    <text x="166" y="109">layer props (LayerDesc[])</text>
    <text x="166" y="169">ref / reactive — camera, zoom</text>
    <text x="166" y="229">computed — projection extent</text>
    <text x="166" y="284">watch(flush: 'post')<tspan x="166" dy="15" font-size="11">diffs intent → add / remove deltas</tspan></text>
  </g>
  <text x="166" y="338" text-anchor="middle" font-size="11.5" fill="var(--ink-soft)">Decides <tspan font-style="italic">what</tspan> the scene contains</text>
  <text x="166" y="354" text-anchor="middle" font-size="11.5" fill="var(--ink-soft)">— never carries the bytes</text>
  <!-- data-plane panel -->
  <rect x="560" y="44" width="344" height="318" rx="12" fill="none" stroke="var(--teal)" stroke-width="2" stroke-dasharray="5 4"/>
  <text x="732" y="68" text-anchor="middle" font-size="14" font-weight="700" fill="var(--teal)">WebGPU context · shallowRef — data plane</text>
  <g fill="var(--bg-tint)" stroke="var(--teal)" stroke-width="1.5">
    <rect x="580" y="82" width="304" height="40" rx="8"/>
    <rect x="580" y="142" width="304" height="42" rx="8"/>
    <rect x="580" y="216" width="145" height="66" rx="8"/>
    <rect x="739" y="216" width="145" height="66" rx="8"/>
  </g>
  <g fill="var(--ink)" text-anchor="middle" font-size="13">
    <text x="732" y="107">GPUDevice</text>
    <text x="732" y="168">GPUQueue</text>
    <text x="652" y="244">uniform buffer<tspan x="652" dy="15" font-size="11">struct · 16 B</tspan></text>
    <text x="811" y="244">storage buffer<tspan x="811" dy="15" font-size="11">attributes · MB</tspan></text>
  </g>
  <text x="732" y="312" text-anchor="middle" font-size="11.5" fill="var(--ink-soft)">Handles never proxied · survive every re-render</text>
  <!-- thin intent arrow -->
  <line x1="316" y1="104" x2="580" y2="100" stroke="var(--violet)" stroke-width="1.5" stroke-dasharray="4 4" marker-end="url(#vue-arrow)" fill="none"/>
  <text x="448" y="92" text-anchor="middle" font-size="12" fill="var(--violet)">intent — what to render</text>
  <!-- rAF write loop band -->
  <rect x="300" y="402" width="320" height="60" rx="10" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="2"/>
  <text x="460" y="427" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">useRenderLoop · requestAnimationFrame</text>
  <text x="460" y="445" text-anchor="middle" font-size="11" fill="var(--ink-soft)">one writeBuffer · one submit per frame</text>
  <!-- snapshot -> rAF -->
  <polyline points="166,312 166,432 300,432" fill="none" stroke="currentColor" stroke-width="1.5" marker-end="url(#vue-arrow)"/>
  <text x="186" y="378" font-size="11" fill="var(--ink-soft)">latest snapshot</text>
  <!-- rAF -> buffers (the only bytes) -->
  <polyline points="620,432 838,432 838,284" fill="none" stroke="var(--teal-deep)" stroke-width="3" marker-end="url(#vue-arrow)"/>
  <text x="838" y="372" text-anchor="middle" font-size="12" font-weight="700" fill="var(--teal-deep)">queue.writeBuffer</text>
  <text x="838" y="388" text-anchor="middle" font-size="11" fill="var(--ink-soft)">the only path that moves bytes</text>
</svg>

## Prerequisites

Before applying these patterns, you should be comfortable with:

1. **WebGPU device acquisition** — the `navigator.gpu.requestAdapter()` / `requestDevice()` handshake and its lifecycle, covered in [initializing WebGPU devices for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/). This page assumes a `GPUDevice` already exists and is owned by a composable.
2. **The compute and render paths** — see [WebGPU compute vs render pipeline fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/). Spatial wrappers usually drive both: a compute pass to cluster or cull, then a render pass to draw.
3. **Buffer alignment rules** — typed-array packing must respect WGSL's [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/), especially the 16-byte rule for `vec3`/`vec4` and the 256-byte rule for dynamic uniform offsets.
4. **Vue 3.4+** — the Composition API, the distinction between `ref`/`reactive` (deep proxies) and `shallowRef`/`shallowReactive` (one-level tracking), `computed`, `watch`/`watchEffect` with explicit flush timing, and the `onMounted`/`onUnmounted`/`onBeforeUnmount` lifecycle hooks.
5. **Browsers** — Chrome/Edge 113+ or any Chromium with WebGPU enabled. For environments without it, the wrapper must degrade gracefully through [browser support and fallback routing](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/) rather than throwing during `setup()`.
6. **Data assumptions** — spatial state reaching the GPU is expressible as flat typed arrays (`Float32Array`, `Uint32Array`). Reactive objects describing layers and camera are fine; the *payloads* they reference must be packed before they touch a buffer.

## Reactivity Boundaries: API Reference

<figure>
<svg viewBox="0 0 577 276" role="img" aria-labelledby="vu-reactivity-t vu-reactivity-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="vu-reactivity-t">Which Vue primitive each piece of map state needs</title>
  <desc id="vu-reactivity-d">A table matching four kinds of map state to the Vue primitive that suits it. Camera parameters that change every frame need shallowRef, so the object identity changes without Vue walking into it. GPU handles need markRaw, which tells Vue never to make the object reactive at all. Layer configuration objects that a template renders need a normal ref, because deep reactivity is what makes the template update. Derived values such as a visible layer count need computed, which caches until its inputs change.</desc>
  <defs>
    <marker id="vu-reactivity-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="577" height="276" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">MAP STATE · VUE PRIMITIVE</text>
  <text x="264" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Primitive</text>
  <text x="456" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Why</text>
  <line x1="24" y1="70" x2="553" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">Camera, per frame</text>
  <rect x="173" y="81" width="181" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="264" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">shallowRef</text>
  <rect x="366" y="81" width="181" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="456" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">identity changes, no deep walk</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">GPUDevice, buffers</text>
  <rect x="173" y="123" width="181" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="264" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">markRaw</text>
  <rect x="366" y="123" width="181" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="456" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">never proxy a GPU handle</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">Layer configuration</text>
  <rect x="173" y="165" width="181" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="264" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">ref</text>
  <rect x="366" y="165" width="181" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="456" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">the template needs deep updates</text>
  <text x="24" y="227" font-size="11.5" font-weight="700" fill="currentColor">Derived counts</text>
  <rect x="173" y="207" width="181" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="264" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">computed</text>
  <rect x="366" y="207" width="181" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="456" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">cached until inputs change</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.78">markRaw at the point of creation, not at the point of use — a handle only has to be proxied once.</text>
</svg>
<figcaption>The second row is the one that bites. Vue will happily wrap a <code>GPUBuffer</code> in a reactive proxy, nothing will error, and every property read from then on goes through a getter — which is both slower and, when the proxy is passed back into a WebGPU call, sometimes rejected outright.</figcaption>
</figure>

There is no single rule for "make it reactive." The correct wrapper picks a reactivity primitive per value based on whether Vue needs to track it, how often it changes, and whether it is a GPU handle that must never be proxied. Choosing wrong is the most common cause of frame-time spikes during interaction.

<div style="overflow-x:auto">

| Value | Primitive | Why | Trap to avoid |
|---|---|---|---|
| `GPUDevice`, `GPUQueue`, `GPUBuffer`, `GPUTexture` | `shallowRef` | Stored as opaque handles; Vue must hold the reference but never walk into it | `ref()`/`reactive()` deep-proxies the handle, breaking identity checks and adding `get` overhead |
| Active layer id set | `shallowReactive(new Set())` or `ref<Set>` | One-level membership changes drive declarative diffing | Deep reactivity on a Set of thousands of feature ids |
| Camera, zoom, projection inputs | `ref` / small `reactive` | Cheap scalars Vue should track to trigger uniform writes | None — these are genuinely reactive |
| Derived extent / projection matrix | `computed` | Recompute only when camera deps change; memoized | Recomputing inside the render loop every frame |
| Large coordinate / attribute arrays | plain variable held by `shallowRef` to the *buffer*, array kept non-reactive | The bytes belong to the data plane | Wrapping a 40 MB `Float32Array` in `reactive()` |
| Per-frame write side effects | `watch(src, fn, { flush: 'post' })` | Run after DOM flush, before the next paint | `flush: 'sync'` firing mid-mutation; `pre` racing layout |

</div>

The single most important entry: **device handles and buffers live in `shallowRef`, never `ref`.** `shallowRef` tracks reassignment of `.value` but does not proxy the object it points to, so `device.value.queue` is the raw `GPUQueue` and not a reactive wrapper around it. For the precise semantics of shallow versus deep reactivity, the authoritative reference is the [Vue Reactivity Core API](https://vuejs.org/api/reactivity-core.html).

## Implementation Walkthrough

### 1. Own the context outside the reactivity graph

A `useSpatialContext` composable initializes the adapter, device, and queue, and exposes only a controlled surface. The handles sit in `shallowRef` so component code can react to *whether* a device exists without paying to proxy it. `readonly` prevents callers from reassigning the handles from outside.

```ts
// useSpatialContext.ts
import { shallowRef, readonly } from 'vue';

export function useSpatialContext() {
  const device = shallowRef<GPUDevice | null>(null);
  const queue = shallowRef<GPUQueue | null>(null);

  async function init() {
    if (!navigator.gpu) throw new Error('WebGPU unavailable — engage fallback routing');
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error('No WebGPU adapter');
    const dev = await adapter.requestDevice();
    // Assign once; shallowRef tracks the reassignment, not the handle internals.
    device.value = dev;
    queue.value = dev.queue;
  }

  // Direct, non-blocking path for small frequent payloads (camera, zoom, time).
  function syncToGPU(buffer: GPUBuffer, offset: number, data: ArrayBuffer) {
    // offset and byteLength must both be multiples of 4 (WebGPU validation).
    queue.value?.writeBuffer(buffer, offset, data);
  }

  return { device: readonly(device), queue: readonly(queue), init, syncToGPU };
}
```

The reason `syncToGPU` exists at all is to keep `queue.writeBuffer` out of component code, where a reactive coordinate array could otherwise be passed straight in and trigger proxy interception on every element read during the copy.

### 2. Drive a deterministic frame from the Composition API

Vue's lifecycle hooks must bracket the render loop, not *be* the render loop. `useRenderLoop` abstracts `requestAnimationFrame` into a single tick and tears it down on unmount so a removed map view never leaves an orphaned loop submitting commands to a dead device.

```ts
// useRenderLoop.ts
import { ref, onMounted, onUnmounted } from 'vue';

export function useRenderLoop(onFrame: (dtMs: number) => void) {
  const rafId = ref<number | null>(null);
  let last = 0;

  function tick(now: number) {
    onFrame(now - last);
    last = now;
    rafId.value = requestAnimationFrame(tick);
  }

  onMounted(() => {
    last = performance.now();
    rafId.value = requestAnimationFrame(tick);
  });

  onUnmounted(() => {
    if (rafId.value !== null) cancelAnimationFrame(rafId.value);
  });

  return { isRunning: () => rafId.value !== null };
}
```

The `onFrame` callback is where the frame is encoded: hydrate dirty uniforms, encode compute and render passes, and call `queue.submit()` exactly once. Keeping submission single-shot per frame is what makes GPU/CPU synchronization predictable.

### 3. Diff declarative layers into incremental passes

Spatial components expose layers as declarative props — a list of layer descriptors the user toggles and reorders. Recreating pipelines on every prop change recompiles shaders and stalls. A `useLayerRegistry` keeps a shallow set of active layer ids; a `watch` diffs incoming props against it and emits only the add/remove deltas, so the engine runs an incremental compute pass instead of rebuilding the world.

```ts
// useLayerRegistry.ts
import { shallowReactive, watch, type Ref } from 'vue';

interface LayerDesc { id: string; visible: boolean }

export function useLayerRegistry(
  props: Ref<LayerDesc[]>,
  onAdd: (id: string) => void,    // allocate GPUBuffer/GPUTexture for the layer
  onRemove: (id: string) => void, // destroy() that layer's resources
) {
  const active = shallowReactive(new Set<string>());

  watch(props, (next) => {
    const wanted = new Set(next.filter(l => l.visible).map(l => l.id));
    for (const id of wanted) if (!active.has(id)) { active.add(id); onAdd(id); }
    for (const id of [...active]) if (!wanted.has(id)) { active.delete(id); onRemove(id); }
  }, { deep: true, flush: 'post' });

  return { active };
}
```

This is the same declarative-to-imperative compilation used for [deck.gl layer integration with WebGPU](https://www.spatialvisualization.org/framework-integration-backend-synchronization/deckgl-layer-integration-with-webgpu/), where layer props become compute passes without redundant context recreation. The wrapper's job is to make `onAdd`/`onRemove` the *only* place GPU resources are created or destroyed.

### 4. Cache bind groups and uniforms across frames

Compute shaders for spatial work — point clustering, raster resampling, geodesic distance fields, vector-field interpolation — need a stable bind-group layout and tight uniform packing. WGSL enforces alignment that the JavaScript-side buffer descriptor must mirror exactly; the struct below is ordered so it sums to a single 16-byte uniform block with no explicit padding.

```wgsl
// spatial_cluster.wgsl
// Field order is chosen so the struct sums to exactly 16 bytes
// (the minimum uniform-buffer block size). No explicit padding required.
struct Uniforms {
  grid_resolution: vec2<f32>, // offset 0,  size 8,  align 8
  cell_size:       f32,       // offset 8,  size 4,  align 4
  point_count:     u32,       // offset 12, size 4,  align 4
};                            // total 16 bytes, aligned to 16

@group(0) @binding(0) var<uniform> uniforms: Uniforms;
@group(0) @binding(1) var<storage, read> input_points: array<vec2<f32>>;
@group(0) @binding(2) var<storage, read_write> cluster_indices: array<u32>;

@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  if (idx >= uniforms.point_count) { return; }

  let pos = input_points[idx];
  let grid_x = u32(floor(pos.x / uniforms.cell_size));
  let grid_y = u32(floor(pos.y / uniforms.cell_size));
  cluster_indices[idx] = grid_y * u32(uniforms.grid_resolution.x) + grid_x;
}
```

A `GPUBindGroup` is expensive to create relative to a frame budget, so the wrapper caches it and invalidates only when a bound resource changes — a resized storage buffer, a new texture atlas, or a layer add/remove. A `computed` is the wrong tool here (it would rebuild the bind group on any tracked read); instead, key the cache on the buffer handles themselves and rebuild only when those identities change.

```ts
// useBindGroupCache.ts — rebuild only when bound resources change identity
import { shallowRef } from 'vue';

export function useBindGroupCache(device: GPUDevice, layout: GPUBindGroupLayout) {
  const cache = shallowRef<GPUBindGroup | null>(null);
  let key: GPUBuffer[] = [];

  function get(uniforms: GPUBuffer, points: GPUBuffer, out: GPUBuffer) {
    const next = [uniforms, points, out];
    const stale = next.some((b, i) => b !== key[i]);
    if (stale || !cache.value) {
      cache.value = device.createBindGroup({
        layout,
        entries: [
          { binding: 0, resource: { buffer: uniforms } },
          { binding: 1, resource: { buffer: points } },
          { binding: 2, resource: { buffer: out } },
        ],
      });
      key = next;
    }
    return cache.value;
  }
  return { get };
}
```

### 5. Pace backend streams to the frame, not the socket

Spatial payloads from Python backends arrive over WebSockets or HTTP/2 as compact binary (`msgpack`, or raw `Float32Array` chunks). Decode off the main thread in a Web Worker, hand the typed array back through a transferable, and write the freshest snapshot once per frame inside `onFrame`. Gating by a monotonic generation counter discards late frames that would otherwise overwrite newer state.

```ts
// inside useRenderLoop's onFrame
let appliedGen = -1;

function onFrame(_dt: number) {
  const snap = stream.latest();          // { gen: number, packed: Float32Array }
  if (snap && snap.gen > appliedGen) {
    queue.value!.writeBuffer(pointBuffer, 0, snap.packed); // dirty-range upload
    appliedGen = snap.gen;
  }
  // encode compute + render here, then submit exactly once:
  queue.value!.submit([encoder.finish()]);
}
```

For binary tile ingest at scale, the staging-buffer path documented in [CesiumJS mapping pipeline optimization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/cesiumjs-mapping-pipeline-optimization/) carries these chunks into GPU memory without a JSON parse step.

## Memory and Performance Implications

- **VRAM footprint.** Per-frame uniforms are trivial (the struct above is 16 bytes). Cost lives in attribute buffers: a 5M-point cloud at `vec2<f32>` is 40 MB, doubled to 80 MB if double-buffered. Reserve double-buffering for state that genuinely changes every frame; stream large geometry into one buffer and mutate only the dirty range.
- **Proxy overhead.** A deep `reactive()` around a coordinate array adds a `Proxy` `get` on every element access. During a `writeBuffer` copy of a few million points, that is millions of trap invocations per frame. `shallowRef` to the buffer, with the array kept non-reactive, removes the tax entirely — this is the central performance reason for the wrapper boundary.
- **Transfer cost.** `queue.writeBuffer` copies into a driver-managed staging area, so a 16-byte uniform write is effectively free while a 40 MB whole-buffer rewrite per frame saturates the PCIe bus. Upload dirty-rectangle slices keyed to changed feature ids instead.
- **Bind-group churn.** Recreating a `GPUBindGroup` every frame shows up as steady CPU time in the profiler. The cache in step 4 collapses it to near-zero on steady-state frames; rebuilds happen only on layer or buffer-identity changes.
- **Workgroup sizing.** The clustering kernel uses `@workgroup_size(256)`; dispatch `Math.ceil(pointCount / 256)` workgroups. 64 is the safe cross-vendor default (NVIDIA warp 32, AMD/Intel wavefront 64); 256 raises occupancy for large point sets but tune only after profiling with timestamp queries.
- **Frame budget.** Target the full hydrate → compute → render chain under 16 ms (60 Hz) or 8 ms (120 Hz). Uniform hydration should consume well under 1 ms; if it does not, a reactive value has leaked into the render path.

## Failure Modes and Diagnostics

<figure>
<svg viewBox="0 0 571 386" role="img" aria-labelledby="vu-lifecycle-t vu-lifecycle-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="vu-lifecycle-t">Where a composable’s work belongs in the Vue lifecycle</title>
  <desc id="vu-lifecycle-d">Three lifecycle positions. Device acquisition and pipeline creation belong in onMounted, because they are asynchronous and must not block setup. Watchers on the camera and on layer props belong in the composable body, registered once, and they write uniforms rather than triggering re-renders. Resource destruction belongs in onScopeDispose rather than onUnmounted, because a composable used inside another composable may be disposed without its host component unmounting.</desc>
  <defs>
    <marker id="vu-lifecycle-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="571" height="386" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">COMPOSABLE LIFECYCLE · THREE POSITIONS</text>
  <circle cx="36" cy="87" r="12" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.6"/>
  <text x="36" y="91" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">1</text>
  <rect x="58" y="44" width="157" height="86" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="136" y="70" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">onMounted</text>
  <text x="136" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">acquire the device</text>
  <text x="136" y="109" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">build pipelines</text>
  <text x="241" y="91" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">async, must not block setup</text>
  <circle cx="36" cy="199" r="12" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.6"/>
  <text x="36" y="203" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">2</text>
  <rect x="58" y="156" width="157" height="86" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="136" y="182" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Composable body</text>
  <text x="136" y="204" text-anchor="middle" font-size="10.5" fill="var(--ink)">watch camera and props</text>
  <text x="136" y="221" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">write uniforms, not state</text>
  <text x="241" y="203" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">registered exactly once</text>
  <line x1="136" y1="132" x2="136" y2="150" stroke="currentColor" stroke-width="2" marker-end="url(#vu-lifecycle-a)"/>
  <circle cx="36" cy="311" r="12" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.6"/>
  <text x="36" y="315" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">3</text>
  <rect x="58" y="268" width="157" height="86" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="136" y="294" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">onScopeDispose</text>
  <text x="136" y="316" text-anchor="middle" font-size="10.5" fill="var(--ink)">destroy every resource</text>
  <text x="241" y="315" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">fires even without an unmount</text>
  <line x1="136" y1="244" x2="136" y2="262" stroke="currentColor" stroke-width="2" marker-end="url(#vu-lifecycle-a)"/>
  <text x="24" y="374" font-size="10.5" fill="currentColor" opacity="0.78">A composable that is only ever used directly in a component sees no difference — until someone nests it.</text>
</svg>
<figcaption>The third position is the Vue-specific trap. <code>onUnmounted</code> is tied to a component; <code>onScopeDispose</code> is tied to the reactive scope, which is what a composable actually lives in, and using the wrong one leaks whenever a composable is disposed independently of its host.</figcaption>
</figure>

- **`GPUValidationError` on `writeBuffer`** — offset or size is not a multiple of 4, or the write exceeds the buffer's allocated size. Cause: a typed-array layout that ignored alignment, or a buffer sized for the wrong vector type. Fix: recheck packing against the [memory alignment](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) rules and assert `data.byteLength + offset <= buffer.size`. Wrap suspect regions in `device.pushErrorScope('validation')` / `popErrorScope()` during development to surface the exact call.
- **Reactivity stall during camera drag** — frame time spikes whenever the user pans. Cause: a `GPUBuffer` or coordinate array bound to `ref`/`reactive`, so each access hits a proxy trap and each mutation schedules a re-render. Detect with the Vue DevTools timeline (renders firing on pointermove); fix by moving the handle to `shallowRef` and keeping the array non-reactive.
- **`OperationError` on `mapAsync`** — `mapAsync` was called on a buffer still in use by an unsubmitted or in-flight command. Cause: mapping a per-frame uniform instead of using `queue.writeBuffer`, or remapping before `onSubmittedWorkDone()` resolved. Fix: route small frequent writes through the queue; for staged uploads, await the previous frame's work-done fence before remapping.
- **Device lost** — `device.lost` resolves (GPU reset, driver crash, tab backgrounded). Every `shallowRef`-held handle is now invalid. Fix: `await device.value.lost`, mark the context dead, and re-run `init()`; never keep submitting into orphaned handles. If reacquisition fails, engage [fallback routing](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/).
- **Orphaned render loop after unmount** — a removed `<SpatialMap>` keeps submitting commands. Cause: `requestAnimationFrame` started in `setup()` without an `onUnmounted` `cancelAnimationFrame`. Fix: own the loop in `useRenderLoop` so teardown is guaranteed, and `destroy()` every buffer and texture in the same hook.
- **Out-of-order backend frames** — late stream frames overwrite newer state. Fix: stamp each hydration with a monotonic generation counter, discard any frame older than the last applied one, and double-buffer so the GPU never reads the buffer being written.

## Backend Synchronization

Real-time streams from a Python backend must be paced to the hydration cycle, not the network. Pack tightly on the backend so the bytes map straight onto the GPU buffer layout with no client-side reshaping — the same packing the [React state hydration](https://www.spatialvisualization.org/framework-integration-backend-synchronization/react-state-hydration-for-gpu-contexts/) path relies on:

```python
import struct

# One point = lon(f32) + lat(f32). Matches vec2<f32> on the GPU side,
# so the client copies the payload into the storage buffer with no reshape.
POINT_FORMAT = "<2f"

def pack_points(points):
    return b"".join(struct.pack(POINT_FORMAT, lon, lat) for lon, lat in points)
```

On the client, decode in a Web Worker, transfer the typed array back, and let `onFrame` apply only the freshest generation. Teardown is non-negotiable: an unmounting view must call `buffer.destroy()` and `device.destroy()` so GPU memory does not accumulate across a long-running session such as a kiosk dashboard.

## Continue in this section

- **[Managing WebGPU device lifecycle in Vue composables](https://www.spatialvisualization.org/framework-integration-backend-synchronization/vue-wrapper-patterns-for-spatial-components/managing-webgpu-device-lifecycle-in-vue-composables/)** — a `useWebGPUDevice` composable that acquires the device in `onMounted`, releases it in `onScopeDispose`, and recovers from a lost device.

## Where to Go Next

- **[React state hydration for GPU contexts](https://www.spatialvisualization.org/framework-integration-backend-synchronization/react-state-hydration-for-gpu-contexts/)** — the same control-plane/data-plane split expressed with refs and `useSyncExternalStore`.
- **[deck.gl layer integration with WebGPU](https://www.spatialvisualization.org/framework-integration-backend-synchronization/deckgl-layer-integration-with-webgpu/)** — binding wrapped buffers into custom layer render passes.
- **[CesiumJS mapping pipeline optimization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/cesiumjs-mapping-pipeline-optimization/)** — tile streaming and LOD hydration without a JSON parse step.

## Conclusion

A Vue spatial wrapper succeeds by keeping the Composition API on the control plane and the GPU context entirely off the reactivity graph. Hold the device, queue, and buffers in `shallowRef`; derive camera-driven values with `computed`; diff declarative layer props into incremental passes; cache bind groups on buffer identity; submit once per frame; and gate backend streams by generation counter. Built this way, a GIS dashboard or large mapping surface holds sub-16 ms frames under heavy spatial load — and Vue never re-renders to move a single byte.

## Related

- [Framework Integration & Backend Synchronization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/) — parent section
- [React State Hydration for GPU Contexts](https://www.spatialvisualization.org/framework-integration-backend-synchronization/react-state-hydration-for-gpu-contexts/)
- [deck.gl Layer Integration with WebGPU](https://www.spatialvisualization.org/framework-integration-backend-synchronization/deckgl-layer-integration-with-webgpu/)
- [CesiumJS Mapping Pipeline Optimization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/cesiumjs-mapping-pipeline-optimization/)
- [WebGPU Compute vs Render Pipeline Fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/)

Up: [Framework Integration & Backend Synchronization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/)
