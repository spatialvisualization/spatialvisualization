---
title: "Avoiding GPU Buffer Leaks in React Strict Mode"
description: "React 18 and 19 StrictMode double-invokes effects and orphans GPU buffers and devices; a scope-based idempotent disposal pattern that never leaks VRAM."
slug: avoiding-gpu-buffer-leaks-in-react-strict-mode
type: article
breadcrumb: "Avoiding GPU Buffer Leaks in Strict Mode"
datePublished: 2026-07-14
dateModified: 2026-07-14
---

# Avoiding GPU Buffer Leaks in React Strict Mode

The exact sub-problem here is asymmetric teardown under React's development-only double-invoke. In React 18 and 19, `<StrictMode>` deliberately runs every effect twice on mount — setup, cleanup, setup — to surface effects that are not resilient to remounting. For a component that allocates a `GPUBuffer`, a `GPUTexture`, or an entire `GPUDevice` inside `useEffect`, that extra cycle turns a single logical allocation into two physical ones, and any handle that is created but not destroyed in the matching cleanup is now orphaned VRAM the JavaScript garbage collector cannot reclaim, because a `GPUBuffer` owns driver-side memory that only `destroy()` releases. The failure is worse than a doubled allocation. WebGPU device acquisition is asynchronous, so the common shape — `requestAdapter()` then `requestDevice()` then `createBuffer()` inside an `async` function — resolves *after* the cleanup for that effect run has already fired. The buffer lands in a ref whose cleanup has come and gone, and nothing will ever call `destroy()` on it. Over a few hot-reload cycles a map view leaks tens of megabytes; over a long-lived dashboard that mounts and unmounts panels, it exhausts the adapter's storage budget and ends in a `device.lost` event.

The naive guard — a `hasInitialized` ref that skips the second setup — makes the leak worse, not better: the first cleanup still destroys the resources, the second setup skips recreation because the guard is set, and the component is left holding dead handles that raise `GPUValidationError: Destroyed buffer used in a submit` on the next frame. The correct fix is not to suppress the double-invoke but to make allocation and disposal perfectly symmetric and idempotent, so running the cycle any number of times — twice in StrictMode, once in production, or interleaved with an async race — always ends with every allocated handle destroyed exactly once. This page is the teardown-discipline companion to [React state hydration for GPU contexts](https://www.spatialvisualization.org/framework-integration-backend-synchronization/react-state-hydration-for-gpu-contexts/), whose ref-held context is the very thing that must survive re-render yet still be reclaimed on unmount.

## Runnable reference implementation

The pattern is a *disposal scope*: a small object that collects teardown callbacks and runs them once, in reverse order, and that disposes any resource registered *after* it has already closed. That last property is what defeats the async race — when `requestDevice()` resolves after cleanup has run, registering the device destroys it on the spot instead of leaking it. The scope lives in a `useRef` so it is stable across re-renders, and the `useEffect` cleanup is the single, idempotent teardown path. GPU objects that own VRAM (`GPUBuffer`, `GPUTexture`, `GPUQuerySet`, `GPUDevice`) expose `destroy()`; pipelines and shader modules are garbage-collected and need no explicit release, so the scope also accepts a plain callback for any non-`destroy` cleanup such as unsubscribing from `device.lost`.

```typescript
// gpu-scope.ts — collects teardown, runs it once, disposes late arrivals.
interface Destroyable {
  destroy(): void;
}

export class GpuScope {
  private cleanups: Array<() => void> = [];
  private closed = false;

  // Track a VRAM-owning handle (buffer, texture, querySet, device).
  // Returns the handle so calls can wrap createBuffer() inline.
  track<T extends Destroyable>(resource: T): T {
    this.defer(() => resource.destroy());
    return resource;
  }

  // Register any teardown callback (event unsubscribe, unmap, abort).
  defer(cleanup: () => void): void {
    if (this.closed) {
      cleanup();          // late arrival after cleanup ran — dispose now
      return;
    }
    this.cleanups.push(cleanup);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  // Idempotent: safe to call from an effect cleanup that fires twice.
  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    // LIFO: destroy buffers before the device that backs them.
    for (let i = this.cleanups.length - 1; i >= 0; i--) {
      this.cleanups[i]();
    }
    this.cleanups.length = 0;
  }
}
```

The hook wires the scope into the effect lifecycle. Every `await` in the async initializer is followed by a `scope.isClosed` check, because cleanup can run at any suspension point; if the scope has closed, the initializer bails and any handle it already produced is destroyed by `track`. Nothing is stored in a render-scoped variable — the device and buffers live behind the scope, and the component reads them through a ref only after init signals readiness.

```typescript
// useSpatialGpu.ts — one device + one storage buffer, leak-free under StrictMode.
import { useEffect, useRef, useState } from "react";
import { GpuScope } from "./gpu-scope";

interface GpuContext {
  device: GPUDevice;
  pointBuffer: GPUBuffer;
}

export function useSpatialGpu(pointCapacity: number) {
  const ctxRef = useRef<GpuContext | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const scope = new GpuScope();

    const init = async () => {
      if (!navigator.gpu) return;                    // no WebGPU: caller falls back
      const adapter = await navigator.gpu.requestAdapter();
      if (!adapter || scope.isClosed) return;        // cleanup already ran

      const device = await adapter.requestDevice();
      if (scope.isClosed) {                          // race: dispose the orphan
        device.destroy();
        return;
      }
      scope.track(device);                           // device owns everything below

      // A device-lost subscription is a teardown, not a VRAM handle:
      // register it so the listener does not fire into a dead component.
      let alive = true;
      scope.defer(() => { alive = false; });
      device.lost.then((info) => {
        if (alive) console.warn(`device lost: ${info.reason}`);
      });

      // 16-byte aligned per-point vec2<f32>; storage buffer is destroyable.
      const pointBuffer = scope.track(device.createBuffer({
        label: "spatial-points",
        size: pointCapacity * 2 * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      }));

      ctxRef.current = { device, pointBuffer };
      setReady(true);
    };

    void init();

    // The ONLY teardown path. Idempotent, so StrictMode's double cleanup
    // and a real unmount both converge on exactly-once disposal.
    return () => {
      scope.dispose();
      ctxRef.current = null;
      setReady(false);
    };
  }, [pointCapacity]);

  return { ctxRef, ready };
}
```

Two invariants make this correct under every ordering. First, `dispose()` short-circuits on its `closed` flag, so the StrictMode sequence setup → cleanup → setup → (unmount) cleanup disposes each scope instance once and never touches a handle twice. Second, because each effect run constructs a *fresh* `GpuScope`, the first run's resources are destroyed by the first run's cleanup and the second run allocates its own independent set — there is no shared mutable "did we init" flag to get out of sync. In production, where the effect runs once, the same code path allocates once and disposes once on unmount. The device is tracked first and disposed last, so even a partial init (adapter obtained, device created, buffer allocation about to run when cleanup fires) tears down cleanly: destroying the device implicitly invalidates any child resource, and the explicit LIFO order handles the case where the device is shared and must outlive the buffers.

<figure class="diagram">
<svg viewBox="0 0 900 340" role="img" aria-labelledby="rsm-t rsm-d" xmlns="http://www.w3.org/2000/svg" style="max-width:900px;margin:1.5rem auto;display:block;font-family:inherit">
  <title id="rsm-t">StrictMode double-invoke timeline with a disposal scope catching the async race</title>
  <desc id="rsm-d">A development mount under React StrictMode runs three effect calls in order along a timeline: setup one constructs scope A and starts async device init, cleanup one disposes scope A and marks it closed, then setup two constructs a fresh scope B and starts its own init. When the async init started by setup one finally resolves, it calls track on the already-closed scope A, which destroys the late buffer immediately rather than leaking it. The init started by setup two resolves into the still-open scope B, whose resources stay live until unmount. The result is that every allocated handle is destroyed exactly once.</desc>
  <defs>
    <marker id="rsm-arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <!-- timeline axis -->
  <circle cx="40" cy="70" r="3.5" fill="currentColor"/>
  <line x1="40" y1="70" x2="860" y2="70" stroke="currentColor" stroke-width="1.5" marker-end="url(#rsm-arr)"/>
  <text x="40" y="52" font-size="12" font-weight="600" fill="currentColor">StrictMode dev mount — effect runs twice</text>
  <text x="860" y="52" text-anchor="end" font-size="11" fill="currentColor" opacity="0.75">time</text>
  <!-- setup 1 -->
  <rect x="60" y="80" width="150" height="46" rx="8" fill="var(--violet,#6a4a9c)" fill-opacity="0.12" stroke="var(--violet,#6a4a9c)" stroke-width="1.5"/>
  <text x="135" y="100" text-anchor="middle" font-size="11.5" font-weight="600" fill="currentColor">setup #1</text>
  <text x="135" y="116" text-anchor="middle" font-size="10" fill="currentColor">new GpuScope A · init()</text>
  <line x1="135" y1="70" x2="135" y2="80" stroke="currentColor" stroke-width="1.3"/>
  <!-- cleanup 1 -->
  <rect x="245" y="80" width="150" height="46" rx="8" fill="var(--coral,#e0644d)" fill-opacity="0.12" stroke="var(--coral,#e0644d)" stroke-width="1.5"/>
  <text x="320" y="100" text-anchor="middle" font-size="11.5" font-weight="600" fill="currentColor">cleanup #1</text>
  <text x="320" y="116" text-anchor="middle" font-size="10" fill="currentColor">scope A.dispose() · closed</text>
  <line x1="320" y1="70" x2="320" y2="80" stroke="currentColor" stroke-width="1.3"/>
  <!-- setup 2 -->
  <rect x="430" y="80" width="150" height="46" rx="8" fill="var(--teal,#156a73)" fill-opacity="0.12" stroke="var(--teal,#156a73)" stroke-width="1.5"/>
  <text x="505" y="100" text-anchor="middle" font-size="11.5" font-weight="600" fill="currentColor">setup #2</text>
  <text x="505" y="116" text-anchor="middle" font-size="10" fill="currentColor">new GpuScope B · init()</text>
  <line x1="505" y1="70" x2="505" y2="80" stroke="currentColor" stroke-width="1.3"/>
  <!-- async resolutions -->
  <text x="40" y="180" font-size="12" font-weight="600" fill="currentColor">async requestDevice() resolutions</text>
  <!-- A resolves late -->
  <rect x="245" y="196" width="230" height="52" rx="8" fill="var(--coral,#e0644d)" fill-opacity="0.10" stroke="var(--coral,#e0644d)" stroke-width="1.5" stroke-dasharray="5 4"/>
  <text x="360" y="216" text-anchor="middle" font-size="11" font-weight="600" fill="currentColor">init #1 resolves</text>
  <text x="360" y="233" text-anchor="middle" font-size="10" fill="currentColor">scope A closed → track() destroys now</text>
  <line x1="135" y1="126" x2="250" y2="205" stroke="var(--coral,#e0644d)" stroke-width="1.4" fill="none" marker-end="url(#rsm-arr)"/>
  <text x="470" y="222" font-size="13" font-weight="700" fill="var(--teal-deep,#0c4951)">✓ no leak</text>
  <!-- B resolves live -->
  <rect x="560" y="196" width="230" height="52" rx="8" fill="var(--teal,#156a73)" fill-opacity="0.10" stroke="var(--teal,#156a73)" stroke-width="1.5"/>
  <text x="675" y="216" text-anchor="middle" font-size="11" font-weight="600" fill="currentColor">init #2 resolves</text>
  <text x="675" y="233" text-anchor="middle" font-size="10" fill="currentColor">scope B open → resources stay live</text>
  <line x1="505" y1="126" x2="600" y2="196" stroke="var(--teal,#156a73)" stroke-width="1.4" fill="none" marker-end="url(#rsm-arr)"/>
  <!-- unmount -->
  <line x1="40" y1="292" x2="860" y2="292" stroke="currentColor" stroke-width="1" stroke-dasharray="3 4" opacity="0.5"/>
  <text x="40" y="284" font-size="11.5" fill="currentColor">On real unmount: scope B.dispose() runs once — every handle destroyed exactly once.</text>
  <text x="450" y="318" text-anchor="middle" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">A fresh scope per effect run means no shared "did-init" flag can desynchronize allocation from disposal.</text>
</svg>
<figcaption>Each effect run owns an independent scope; a late async resolution into a closed scope destroys its handle immediately, so neither the StrictMode double-invoke nor the async race leaks VRAM.</figcaption>
</figure>

## Parameter reference

Every tunable and structural choice in the implementation above, with guidance for spatial React apps. These tables scroll horizontally on narrow viewports.

| Parameter / choice | Value | Guidance |
| --- | --- | --- |
| `pointCapacity` | dataset-dependent | Drives `size = pointCapacity * 2 * 4` for `vec2<f32>`. Because it is in the effect dependency array, changing it disposes and reallocates — keep it stable per view, not per frame. |
| Buffer `usage` | `STORAGE \| COPY_DST` | Match the access pattern; a `VERTEX`-only buffer bound to a storage slot raises a validation error unrelated to the leak. |
| `scope.isClosed` checks | after every `await` | One immediately after `requestAdapter()` and one after `requestDevice()`. Omitting either reopens the async-race leak. |
| Disposal order | LIFO (device last) | The device is tracked first so it is destroyed last; child buffers are released before their backing device. |
| `device.lost` subscription | via `scope.defer` | Registered as a callback, not a VRAM handle. The `alive` flag stops the listener firing into an unmounted component. |
| Effect dependency array | `[pointCapacity]` | Empty `[]` for a mount-once device; include any value whose change must rebuild the context. Every dependency change is a full dispose/reallocate. |
| Handles needing `destroy()` | buffers, textures, querySets, device | Pipelines, bind groups, and shader modules are garbage-collected — do **not** call `destroy()` on them; there is no such method. |

The `isClosed` guard after each `await` is the constraint that bites first: skip it and the code passes every unit test (which does not run StrictMode's double-invoke against a real adapter) yet leaks one device per mount in the browser. For the authoritative lifecycle of `GPUDevice.destroy()` and buffer destruction semantics, consult the [W3C WebGPU specification](https://www.w3.org/TR/webgpu/) and the [MDN GPUBuffer.destroy() reference](https://developer.mozilla.org/en-US/docs/Web/API/GPUBuffer/destroy).

## Failure modes

- **Orphaned device from the async race.** `requestDevice()` resolves after the effect cleanup has fired, so the device is stored but never destroyed. Detection: the browser's `about:gpu` (or a `device.lost` cascade) shows device count climbing by one per hot reload; VRAM in the task manager rises monotonically. Fix: check `scope.isClosed` after each `await` and destroy the handle inline, exactly as the reference does — the scope's late-arrival `defer` branch handles it automatically once the resource is registered through `track`.
- **Dead-handle reuse from a `hasInitialized` guard.** A boolean ref that skips the second StrictMode setup leaves the component holding buffers the first cleanup already destroyed. Detection: `GPUValidationError: Destroyed buffer ... used in submit` on the first frame after mount, only in development. Fix: delete the guard; make disposal idempotent instead of suppressing re-initialization, so the second setup allocates a fresh, independent scope.
- **Double `destroy()` on shared resources.** Two effects (or a parent and child) both track the same device and each dispose it, raising `Cannot destroy an already-destroyed device` or silently invalidating live work. Detection: intermittent `device.lost` with reason `"destroyed"` while the UI is still mounted. Fix: give each resource exactly one owning scope; pass shared handles down as props and let only the allocating component's scope destroy them.
- **Listener leak surviving unmount.** A `device.lost.then(...)` or `queue.onSubmittedWorkDone()` callback captures component state and fires after teardown, throwing on a null ref. Detection: `Cannot read properties of null` in a promise callback seconds after navigating away. Fix: register an `alive` flag through `scope.defer` and gate every async callback on it, as shown. When reacquisition after a genuine device loss is required, route it through the [browser support and fallback routing strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/) and rebuild the context on the device from [initializing WebGPU devices for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/).

## Related

- [React State Hydration for GPU Contexts](https://www.spatialvisualization.org/framework-integration-backend-synchronization/react-state-hydration-for-gpu-contexts/) — the ref-held context whose lifecycle this disposal scope protects.
- [Managing WebGPU Device Lifecycle in Vue Composables](https://www.spatialvisualization.org/framework-integration-backend-synchronization/vue-wrapper-patterns-for-spatial-components/managing-webgpu-device-lifecycle-in-vue-composables/) — the same teardown discipline expressed with `onScopeDispose`.
- [WebGPU Compute vs Render Pipeline Fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) — why pipelines are garbage-collected while buffers need explicit `destroy()`.
- [Performance Tuning & Profiling for WebGPU Spatial Pipelines](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/) — measuring the VRAM baseline that a leak-free mount keeps flat, including an [LRU VRAM cache for tile buffers](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/vram-budget-management-across-tile-zoom-levels/building-an-lru-vram-cache-for-tile-buffers/).

Up: [React State Hydration for GPU Contexts](https://www.spatialvisualization.org/framework-integration-backend-synchronization/react-state-hydration-for-gpu-contexts/)
