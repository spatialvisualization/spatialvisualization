---
title: "Managing WebGPU Device Lifecycle in Vue Composables"
description: "A useWebGPUDevice Vue composable that acquires the device with onMounted, tears down with onScopeDispose, and transparently re-acquires after device loss."
slug: managing-webgpu-device-lifecycle-in-vue-composables
type: article
breadcrumb: "WebGPU Device Lifecycle in Composables"
datePublished: 2026-07-14
dateModified: 2026-07-14
---

# Managing WebGPU Device Lifecycle in Vue Composables

The exact sub-problem here is owning a `GPUDevice` across the full span of a Vue component's life — acquired asynchronously during setup, held outside the reactivity graph while the map renders, torn down deterministically on unmount, and silently rebuilt when the driver drops it mid-session — without ever leaking a handle or submitting to a dead one. A device is not a value you fetch once and forget. `requestAdapter()` and `requestDevice()` are both asynchronous, so a fast route change can unmount the component before the device resolves; the device can be lost at any moment when the GPU resets, the tab is backgrounded, or VRAM is exhausted, invalidating every buffer and pipeline built from it; and Vue's Composition API offers lifecycle hooks whose timing must bracket all of this precisely. Get the ownership wrong and the symptoms are familiar to any spatial dashboard: a `<SpatialMap>` that keeps a render loop submitting into an orphaned queue after the user navigates away, a `device.lost` that turns the canvas black with no recovery, or a devtools memory graph that climbs across every panel toggle.

The composable below concentrates that lifecycle into one reusable surface. It holds the device and queue in `shallowRef` so Vue tracks *whether* a device exists without proxying the handle — the central reactivity boundary established in the parent [Vue wrapper patterns for spatial components](https://www.spatialvisualization.org/framework-integration-backend-synchronization/vue-wrapper-patterns-for-spatial-components/) reference. It acquires inside `onMounted`, tears down inside `onScopeDispose` so cleanup fires whether the composable runs in a component or a detached `effectScope`, and it subscribes to `device.lost` to re-acquire transparently. This is the Vue-side counterpart to the React teardown discipline in [avoiding GPU buffer leaks in React Strict Mode](https://www.spatialvisualization.org/framework-integration-backend-synchronization/react-state-hydration-for-gpu-contexts/avoiding-gpu-buffer-leaks-in-react-strict-mode/): the same asymmetric-teardown hazard, solved with the Composition API's scope primitives instead of an effect's cleanup return.

## Runnable reference implementation

The composable exposes read-only `shallowRef` handles plus a `status` state machine, and keeps all imperative control — the disposed flag, the retry counter, the lost-device subscription — private. `onScopeDispose` is chosen over `onUnmounted` deliberately: it fires for *any* reactive scope teardown, so the composable works unchanged inside a component's `setup()`, inside a `<script setup>` block, or nested in a manually created `effectScope()` that a spatial engine might use to group several composables. The `disposed` flag is checked after every `await` because the scope can dispose at any suspension point, and it also distinguishes a genuine device loss (worth retrying) from an intentional `destroy()` during teardown (never retried).

```typescript
// useWebGPUDevice.ts
import { shallowRef, readonly, onMounted, onScopeDispose } from "vue";

export type DeviceStatus =
  | "idle" | "acquiring" | "ready" | "lost" | "unsupported";

interface Options {
  descriptor?: GPUDeviceDescriptor;   // requiredFeatures / requiredLimits
  onReady?: (device: GPUDevice) => void;
  maxRetries?: number;                // re-acquire attempts after a loss
}

export function useWebGPUDevice(options: Options = {}) {
  // shallowRef: Vue tracks reassignment of .value, never walks the handle.
  const device = shallowRef<GPUDevice | null>(null);
  const queue = shallowRef<GPUQueue | null>(null);
  const status = shallowRef<DeviceStatus>("idle");

  const maxRetries = options.maxRetries ?? 3;
  let disposed = false;   // set by onScopeDispose; gates every async branch
  let attempt = 0;

  async function acquire(): Promise<void> {
    if (disposed) return;
    if (!navigator.gpu) { status.value = "unsupported"; return; }
    status.value = "acquiring";

    const adapter = await navigator.gpu.requestAdapter({
      powerPreference: "high-performance",
    });
    if (disposed) return;                       // scope torn down mid-request
    if (!adapter) { status.value = "unsupported"; return; }

    const dev = await adapter.requestDevice(options.descriptor);
    if (disposed) { dev.destroy(); return; }    // late arrival: destroy, no leak

    device.value = dev;
    queue.value = dev.queue;
    status.value = "ready";
    attempt = 0;                                // reset backoff on success
    options.onReady?.(dev);

    // A lost device invalidates every buffer and pipeline built from it.
    void dev.lost.then((info: GPUDeviceLostInfo) => {
      if (disposed) return;                     // normal teardown, not a fault
      device.value = null;
      queue.value = null;
      status.value = "lost";
      // reason "destroyed" means we called destroy() ourselves — do not resurrect.
      if (info.reason !== "destroyed" && attempt < maxRetries) {
        attempt += 1;
        void acquire();                         // transparent re-init
      }
    });
  }

  // Acquire once the component is mounted; onScopeDispose guarantees teardown.
  onMounted(() => { void acquire(); });

  onScopeDispose(() => {
    disposed = true;                            // stop retries and async writes
    device.value?.destroy();                    // fires lost("destroyed"), ignored
    device.value = null;
    queue.value = null;
    status.value = "idle";
  });

  // Manual re-acquire for a UI "retry" button after maxRetries is exhausted.
  function retry(): void {
    if (disposed || status.value === "ready" || status.value === "acquiring") return;
    attempt = 0;
    void acquire();
  }

  return {
    device: readonly(device),
    queue: readonly(queue),
    status: readonly(status),
    retry,
  };
}
```

A consuming component treats the device as a value that may not exist yet and may vanish and return. Because `device` is a read-only `shallowRef`, a `watch` on it can allocate GPU resources the moment the handle appears and release them when it goes null, which is exactly the seam a lost-and-recovered device needs: the render loop pauses while `status` is `"lost"`, then rebuilds its buffers against the fresh device on the next `"ready"`.

```typescript
// SpatialMap.vue — <script setup>
import { watch } from "vue";
import { useWebGPUDevice } from "./useWebGPUDevice";

const { device, queue, status } = useWebGPUDevice({
  descriptor: { requiredLimits: { maxStorageBufferBindingSize: 128 * 1024 * 1024 } },
});

let pointBuffer: GPUBuffer | null = null;

// Rebuild GPU resources every time a fresh device arrives (initial or post-loss).
watch(device, (dev) => {
  pointBuffer?.destroy();          // release resources from the previous device
  pointBuffer = null;
  if (!dev) return;                // "lost": leave the render loop idle
  pointBuffer = dev.createBuffer({
    label: "spatial-points",
    size: 4 * 1024 * 1024,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  // ... rebuild pipelines and bind groups against `dev` here ...
});
</script>
```

The correctness of the whole arrangement rests on the interaction between `disposed` and `device.lost`. When the component unmounts, `onScopeDispose` sets `disposed = true` and calls `dev.destroy()`; that destroy resolves the `lost` promise with reason `"destroyed"`, but the subscription's first line returns early because `disposed` is set, so no retry storm is triggered. When the *driver* drops the device, `disposed` is false and the reason is not `"destroyed"`, so the subscription nulls the refs and calls `acquire()` again up to `maxRetries` times. The two paths never cross, which is what makes teardown deterministic and recovery automatic from the same handler.

<figure class="diagram">
<svg viewBox="16 16 717 323" role="img" aria-labelledby="vdl-t vdl-d" xmlns="http://www.w3.org/2000/svg" style="max-width:760px;margin:1.5rem auto;display:block;font-family:inherit">
  <title id="vdl-t">Device lifecycle state machine driven by onMounted, device.lost, and onScopeDispose</title>
  <desc id="vdl-d">The composable starts in idle. onMounted triggers a transition to acquiring, which requests an adapter and device. On success it moves to ready, where the queue accepts submissions. If navigator.gpu is missing or no adapter is returned, it moves to unsupported. From ready, a driver-side device.lost with a reason other than destroyed moves to lost, which loops back to acquiring for a transparent retry up to the retry limit. From any state, onScopeDispose calls destroy and returns to idle; because the disposed flag is set first, the destroyed loss reason does not trigger a retry. This separates intentional teardown from genuine device loss.</desc>
  <defs>
    <marker id="vdl-arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="16" y="16" width="717" height="323" fill="var(--canvas,#fbf8f2)"/>
  <!-- states -->
  <rect x="40" y="130" width="110" height="46" rx="10" fill="currentColor" fill-opacity="0.05" stroke="currentColor" stroke-width="1.5"/>
  <text x="95" y="158" text-anchor="middle" font-size="12.5" font-weight="600" fill="currentColor">idle</text>
  <rect x="240" y="130" width="130" height="46" rx="10" fill="var(--gold,#d99b27)" fill-opacity="0.14" stroke="var(--gold,#d99b27)" stroke-width="1.5"/>
  <text x="305" y="158" text-anchor="middle" font-size="12.5" font-weight="600" fill="currentColor">acquiring</text>
  <rect x="470" y="130" width="120" height="46" rx="10" fill="var(--teal,#156a73)" fill-opacity="0.16" stroke="var(--teal,#156a73)" stroke-width="1.5"/>
  <text x="530" y="158" text-anchor="middle" font-size="12.5" font-weight="700" fill="currentColor">ready</text>
  <rect x="470" y="250" width="120" height="46" rx="10" fill="var(--coral,#e0644d)" fill-opacity="0.14" stroke="var(--coral,#e0644d)" stroke-width="1.5"/>
  <text x="530" y="278" text-anchor="middle" font-size="12.5" font-weight="600" fill="currentColor">lost</text>
  <rect x="240" y="40" width="130" height="46" rx="10" fill="currentColor" fill-opacity="0.05" stroke="currentColor" stroke-width="1.5" stroke-dasharray="5 4"/>
  <text x="305" y="68" text-anchor="middle" font-size="12" font-weight="600" fill="currentColor">unsupported</text>
  <!-- idle -> acquiring -->
  <line x1="150" y1="153" x2="238" y2="153" stroke="currentColor" stroke-width="1.5" marker-end="url(#vdl-arr)"/>
  <text x="194" y="145" text-anchor="middle" font-size="10.5" fill="currentColor">onMounted</text>
  <!-- acquiring -> ready -->
  <line x1="370" y1="153" x2="468" y2="153" stroke="currentColor" stroke-width="1.5" marker-end="url(#vdl-arr)"/>
  <text x="419" y="145" text-anchor="middle" font-size="10.5" fill="currentColor">device</text>
  <!-- acquiring -> unsupported -->
  <line x1="305" y1="130" x2="305" y2="88" stroke="currentColor" stroke-width="1.4" marker-end="url(#vdl-arr)"/>
  <text x="315" y="112" font-size="10" fill="currentColor">no gpu / adapter</text>
  <!-- ready -> lost -->
  <line x1="530" y1="176" x2="530" y2="248" stroke="var(--coral,#e0644d)" stroke-width="1.6" marker-end="url(#vdl-arr)"/>
  <text x="540" y="216" font-size="10" fill="currentColor">lost, reason ≠ destroyed</text>
  <!-- lost -> acquiring (retry) -->
  <path d="M470 273 C 340 273, 305 210, 305 178" fill="none" stroke="var(--coral,#e0644d)" stroke-width="1.6" marker-end="url(#vdl-arr)"/>
  <text x="330" y="240" font-size="10" fill="currentColor">retry &lt; maxRetries</text>
  <!-- ready -> idle (dispose) -->
  <path d="M475 138 C 300 96, 150 110, 108 130" fill="none" stroke="currentColor" stroke-width="1.4" stroke-dasharray="5 4" marker-end="url(#vdl-arr)"/>
  <text x="250" y="104" text-anchor="middle" font-size="10" fill="currentColor">onScopeDispose · destroy()</text>
  <text x="450" y="320" text-anchor="middle" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">The disposed flag is set before destroy(), so the "destroyed" loss reason is filtered out and never retries.</text>
</svg>
<figcaption>One state machine handles first acquisition, transparent post-loss recovery, and deterministic teardown; the disposed flag is what separates an intentional destroy from a driver-side loss.</figcaption>
</figure>

## Parameter reference

<figure>
<svg viewBox="0 0 464 276" role="img" aria-labelledby="vdl-share-t vdl-share-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="vdl-share-t">One device per app, or one per component?</title>
  <desc id="vdl-share-d">A comparison of two device-ownership models across four consequences. A shared device held by a provider means buffers can be shared between map components, VRAM is counted once, a device loss is handled in one place, and components must not destroy it. A device per component means no sharing is possible, VRAM scales with the number of maps, each component duplicates loss handling, and each owns its own cleanup — simpler in isolation and wrong at scale.</desc>
  <defs>
    <marker id="vdl-share-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="464" height="276" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">DEVICE OWNERSHIP MODELS</text>
  <text x="238" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Shared provider</text>
  <text x="352" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Per component</text>
  <line x1="24" y1="70" x2="410" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">Buffer sharing</text>
  <rect x="186" y="81" width="103" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="238" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">possible</text>
  <rect x="301" y="81" width="103" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="352" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">impossible</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">VRAM for N maps</text>
  <rect x="186" y="123" width="103" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="238" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">counted once</text>
  <rect x="301" y="123" width="103" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="352" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">N times</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">Device-loss handling</text>
  <rect x="186" y="165" width="103" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="238" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">one place</text>
  <rect x="301" y="165" width="103" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="352" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">N places</text>
  <text x="24" y="227" font-size="11.5" font-weight="700" fill="currentColor">Cleanup responsibility</text>
  <rect x="186" y="207" width="103" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="238" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">the provider only</text>
  <rect x="301" y="207" width="103" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="352" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">each component</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.78">Provide the device with Vue’s provide/inject and let components inject it read-only.</text>
</svg>
<figcaption>The per-component model is easier to write and harder to live with. Two maps on one page showing the same dataset will hold two copies of it in VRAM, and neither component has any way to discover the other.</figcaption>
</figure>

Every tunable and structural choice in the composable, with guidance for Vue-hosted spatial components. These tables scroll horizontally on narrow viewports.

| Parameter / choice | Value | Guidance |
| --- | --- | --- |
| `device` / `queue` primitive | `shallowRef` | Never `ref`/`reactive` — deep-proxying a `GPUDevice` breaks identity checks and taxes every `.queue` access. |
| `descriptor.requiredLimits` | e.g. `maxStorageBufferBindingSize: 128 MiB` | Request the ceilings your largest tile needs; unmet limits reject `requestDevice()` rather than failing later. |
| `maxRetries` | 2–3 | Bounds the re-acquire loop after a loss. Too high spins on an unrecoverable adapter; expose `retry()` for a manual button past the cap. |
| Teardown hook | `onScopeDispose` | Fires for components and detached `effectScope` alike; prefer it over `onUnmounted` for reusable composables. |
| Acquire hook | `onMounted` | Defers acquisition to mount so SSR never touches `navigator.gpu`; the `disposed` guard covers an unmount during the async gap. |
| `disposed` checks | after every `await` | One after `requestAdapter()` and one after `requestDevice()`; the second destroys the late device to avoid an orphan. |
| Lost-reason filter | `info.reason !== "destroyed"` | Distinguishes a driver loss (retry) from our own `destroy()` (stop). Without it, teardown triggers an acquire storm. |
| `powerPreference` | `"high-performance"` | Selects the discrete GPU on multi-adapter laptops; drop to default for battery-sensitive views. |

The `onScopeDispose` versus `onUnmounted` choice is the one that bites first: a composable pulled into a shared `effectScope` (common when a spatial engine groups device, layer, and stream composables) never receives `onUnmounted`, so a device acquired there would leak on scope teardown. For the authoritative semantics of `GPUDevice.lost` and its `reason` values, consult the [MDN GPUDevice.lost reference](https://developer.mozilla.org/en-US/docs/Web/API/GPUDevice/lost) and the [W3C WebGPU specification](https://www.w3.org/TR/webgpu/).

## Failure modes

<figure>
<svg viewBox="0 0 720 254" role="img" aria-labelledby="vdl-recover-t vdl-recover-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="vdl-recover-t">What a composable does when the device is lost</title>
  <desc id="vdl-recover-d">A decision diagram for device loss inside a composable. The question asks whether the loss reason was destroyed, meaning the application called destroy deliberately, or unknown, meaning the driver reset. On the destroyed branch the composable treats the loss as intentional, tears down and does not re-acquire, because re-acquiring would resurrect a map the application meant to dispose. On the unknown branch it clears the resource registry, re-acquires a device through the shared provider, and rebuilds pipelines and buffers from the capability record.</desc>
  <defs>
    <marker id="vdl-recover-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="720" height="254" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">DEVICE LOST · TWO REASONS, TWO RESPONSES</text>
  <rect x="24" y="100" width="196" height="69" rx="10" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="2"/>
  <text x="122" y="126" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">device.lost reason</text>
  <text x="122" y="148" text-anchor="middle" font-size="10.5" fill="var(--ink)">"destroyed" or "unknown"</text>
  <rect x="262" y="46" width="196" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="360" y="72" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">destroyed — intentional</text>
  <text x="360" y="94" text-anchor="middle" font-size="10.5" fill="var(--ink)">tear down, do not re-acquire</text>
  <path d="M224 135 L241 135 L241 80" fill="none" stroke="currentColor" stroke-width="2" marker-end="url(#vdl-recover-a)"/>
  <line x1="241" y1="80" x2="256" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#vdl-recover-a)"/>
  <text x="228" y="72" font-size="10" font-style="italic" fill="currentColor" opacity="0.85">yes</text>
  <rect x="500" y="46" width="196" height="69" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="598" y="72" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Leave the scope disposed</text>
  <text x="598" y="94" text-anchor="middle" font-size="10.5" fill="var(--ink)">the app meant this</text>
  <line x1="462" y1="80" x2="494" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#vdl-recover-a)"/>
  <rect x="262" y="155" width="196" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="360" y="181" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">unknown — driver reset</text>
  <text x="360" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">clear the registry</text>
  <path d="M224 135 L241 135 L241 190" fill="none" stroke="currentColor" stroke-width="2" marker-end="url(#vdl-recover-a)"/>
  <line x1="241" y1="190" x2="256" y2="190" stroke="currentColor" stroke-width="2" marker-end="url(#vdl-recover-a)"/>
  <text x="228" y="182" font-size="10" font-style="italic" fill="currentColor" opacity="0.85">no</text>
  <rect x="500" y="155" width="196" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="598" y="181" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Re-acquire and rebuild</text>
  <text x="598" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">from the capability record</text>
  <line x1="462" y1="190" x2="494" y2="190" stroke="currentColor" stroke-width="2" marker-end="url(#vdl-recover-a)"/>
  <text x="24" y="244" font-size="10.5" fill="currentColor" opacity="0.78">The lost promise resolves once and never rejects — treat it as a one-shot signal, not an event stream.</text>
</svg>
<figcaption>Branching on the reason is what stops a recovery loop from fighting a deliberate teardown. A composable that always re-acquires will resurrect a map the moment the application disposes it, and the symptom is a device count that only ever grows.</figcaption>
</figure>

- **Orphaned device from unmount during acquisition.** The component unmounts while `requestDevice()` is still pending, so the resolved device is never destroyed. Detection: device count in `about:gpu` climbs by one on every quick route change through the map view. Fix: set `disposed` in `onScopeDispose` and check it after each `await`, destroying the late device inline — exactly the `if (disposed) { dev.destroy(); return; }` branch above.
- **Retry storm on intentional teardown.** Calling `device.destroy()` resolves `device.lost`; if the handler does not filter reason `"destroyed"`, it re-acquires a device the component no longer wants, sometimes recursively. Detection: `status` flickers to `"acquiring"` immediately after navigating away, and a new device appears post-unmount. Fix: gate the handler on `disposed` first and on `info.reason !== "destroyed"` second.
- **Rendering into a lost device.** A render loop keeps calling `queue.submit()` after a loss, raising `GPUValidationError: Queue of destroyed device` every frame. Detection: the console fills with per-frame validation errors and the canvas freezes on the last good frame. Fix: pause the loop while `status.value !== "ready"` and rebuild resources in a `watch(device, ...)` so submission resumes only against a live device. Where re-acquisition keeps failing, hand off to the [browser support and fallback routing strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/) and the WebGL2 path.
- **Stale buffers after recovery.** After a loss and successful re-acquire, buffers and pipelines from the old device are bound to the new one, which rejects them because resources are device-scoped. Detection: `GPUValidationError: Bind group ... created from a different device`. Fix: destroy and reallocate every resource inside the `watch(device, ...)` callback; treat a new device handle as a full rebuild, laying out uniforms per [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) and re-creating the [compute and render pipelines](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) from scratch.

## Related

- [Vue Wrapper Patterns for Spatial Components](https://www.spatialvisualization.org/framework-integration-backend-synchronization/vue-wrapper-patterns-for-spatial-components/) — the `shallowRef` reactivity boundary this composable enforces.
- [Avoiding GPU Buffer Leaks in React Strict Mode](https://www.spatialvisualization.org/framework-integration-backend-synchronization/react-state-hydration-for-gpu-contexts/avoiding-gpu-buffer-leaks-in-react-strict-mode/) — the same asymmetric-teardown hazard on the React side.
- [Initializing WebGPU Devices for GIS Workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/) — the adapter and limit negotiation this composable wraps.
- [Performance Tuning & Profiling for WebGPU Spatial Pipelines](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/) — keeping the acquire-to-first-frame budget and post-loss recovery fast.

Up: [Vue Wrapper Patterns for Spatial Components](https://www.spatialvisualization.org/framework-integration-backend-synchronization/vue-wrapper-patterns-for-spatial-components/)
