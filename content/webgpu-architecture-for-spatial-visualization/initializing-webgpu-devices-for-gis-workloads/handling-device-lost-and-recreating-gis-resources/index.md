---
title: "Handling Device Lost and Recreating GIS Resources"
description: "A lost device invalidates every buffer, texture and pipeline. This is the recovery path: reading the loss reason, rebuilding from a capability record, and what must not be retried."
slug: handling-device-lost-and-recreating-gis-resources
type: article
breadcrumb: "Handling Device Lost"
datePublished: 2026-08-11
dateModified: 2026-08-11
---

# Handling Device Lost and Recreating GIS Resources

A `GPUDevice` can be lost at any moment — a driver reset, a background tab discarded under memory pressure, an external GPU unplugged, or the application's own call to `destroy()`. When it happens, every buffer, texture, pipeline and bind group created from that device becomes invalid at once, and a map that treats the loss as a crash simply disappears. Recovery is mechanical if the application was built for it and close to impossible if it was not, because it requires knowing what to rebuild and in what order. This page is that recovery path, the one loss reason that must *not* be retried, and the resource registry that makes rebuilding a single function. It is one stage of [initializing WebGPU devices for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/).

<figure>
<svg viewBox="0 0 675 254" role="img" aria-labelledby="dl-reason-t dl-reason-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="dl-reason-t">The branch that stops a recovery loop</title>
  <desc id="dl-reason-d">A decision diagram on the reason a device was lost. When the reason is destroyed, the application asked for the teardown, so the correct response is to leave it torn down and re-acquire nothing. When the reason is unknown — a driver reset, a discarded tab, a GPU removed — the correct response is to re-acquire a device once, rebuild the capability record from the new adapter, and then run every registered rebuilder in order.</desc>
  <defs>
    <marker id="dl-reason-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="675" height="254" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">DEVICE LOST · READ THE REASON</text>
  <rect x="24" y="100" width="181" height="69" rx="10" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="2"/>
  <text x="114" y="126" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">device.lost reason</text>
  <text x="114" y="148" text-anchor="middle" font-size="10.5" fill="var(--ink)">resolves once, never rejects</text>
  <rect x="247" y="46" width="181" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="338" y="72" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">destroyed — we asked</text>
  <text x="338" y="94" text-anchor="middle" font-size="10.5" fill="var(--ink)">leave it torn down</text>
  <path d="M209 135 L226 135 L226 80" fill="none" stroke="currentColor" stroke-width="2" marker-end="url(#dl-reason-a)"/>
  <line x1="226" y1="80" x2="241" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#dl-reason-a)"/>
  <text x="213" y="72" font-size="10" font-style="italic" fill="currentColor" opacity="0.85">yes</text>
  <rect x="470" y="46" width="181" height="69" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="560" y="72" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Re-acquire nothing</text>
  <text x="560" y="94" text-anchor="middle" font-size="10.5" fill="var(--ink)">retrying fights the app</text>
  <line x1="432" y1="80" x2="464" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#dl-reason-a)"/>
  <rect x="247" y="155" width="181" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="338" y="181" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">unknown — involuntary</text>
  <text x="338" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">driver reset or discard</text>
  <path d="M209 135 L226 135 L226 190" fill="none" stroke="currentColor" stroke-width="2" marker-end="url(#dl-reason-a)"/>
  <line x1="226" y1="190" x2="241" y2="190" stroke="currentColor" stroke-width="2" marker-end="url(#dl-reason-a)"/>
  <text x="213" y="182" font-size="10" font-style="italic" fill="currentColor" opacity="0.85">no</text>
  <rect x="470" y="155" width="181" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="560" y="181" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Re-acquire, then rebuild</text>
  <text x="560" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">capability record first</text>
  <line x1="432" y1="190" x2="464" y2="190" stroke="currentColor" stroke-width="2" marker-end="url(#dl-reason-a)"/>
  <text x="24" y="244" font-size="10.5" fill="currentColor" opacity="0.78">A guard flag keeps several subsystems from each starting their own recovery.</text>
</svg>
<figcaption>Both branches are one line of code and the difference between them is a map that recovers and a map that spawns devices until the tab dies.</figcaption>
</figure>

## Runnable reference implementation

`device.lost` is a promise that resolves — never rejects — exactly once. The reason distinguishes a deliberate teardown from an involuntary one, and the two need opposite responses.

```typescript
type Rebuild = (device: GPUDevice) => void | Promise<void>;

class DeviceHost {
  private device: GPUDevice | null = null;
  private readonly rebuilders: Rebuild[] = [];
  private reacquiring = false;

  /** Every subsystem registers how to rebuild itself, once, at start-up. */
  onRebuild(fn: Rebuild): void {
    this.rebuilders.push(fn);
  }

  async acquire(): Promise<GPUDevice> {
    const adapter = await navigator.gpu?.requestAdapter({
      powerPreference: "high-performance",
    });
    if (!adapter) throw new Error("no adapter — route to the fallback renderer");

    const device = await adapter.requestDevice({
      label: "spatial-device",
      requiredLimits: { maxBufferSize: 256 * 1024 * 1024 },
    });
    this.device = device;

    void device.lost.then((info) => {
      // "destroyed" means we asked for this. Re-acquiring would resurrect a
      // map the application deliberately tore down.
      if (info.reason === "destroyed") return;
      void this.reacquire();
    });

    return device;
  }

  private async reacquire(): Promise<void> {
    if (this.reacquiring) return;          // one recovery at a time
    this.reacquiring = true;
    try {
      const device = await this.acquire();
      for (const rebuild of this.rebuilders) await rebuild(device);
    } finally {
      this.reacquiring = false;
    }
  }
}
```

Every subsystem — the tile cache, the layer renderers, the profiler — registers one rebuild function and nothing else. That is what keeps recovery to a single code path: the host does not know what a tile cache is, and the tile cache does not know that a device was lost, only that it has been handed a new one and must rebuild against it.

## Parameter reference

| Value | Setting here | Guidance |
| --- | --- | --- |
| Re-acquire on `"destroyed"` | never | The application asked for the teardown. Retrying fights it, and the symptom is a device count that only grows. |
| Re-acquire on `"unknown"` | yes, once | Driver reset or tab discard. A single attempt, then the fallback path if it fails. |
| Concurrent recoveries | one | A guard flag; several subsystems noticing the loss must not each start a recovery. |
| Rebuild order | registration order | Register the device-level resources first so later rebuilders can depend on them. |
| Backoff before re-acquiring | 500 ms | A driver that has just reset may not be ready; the [polling loop](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/setting-up-webgpu-device-polling-for-gis-apps/) already implements the schedule. |

<figure>
<svg viewBox="0 0 522 360" role="img" aria-labelledby="dl-survive-t dl-survive-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="dl-survive-t">What a device loss takes with it</title>
  <desc id="dl-survive-d">A table of six kinds of state and whether each survives a device loss. Buffers and textures do not survive. Pipelines and bind groups do not survive. The capability record does not survive in the sense that it must be rebuilt, because the new adapter may report different limits. The tile cache index survives. Decoded tile bytes survive if the application kept them. Camera and layer configuration survive.</desc>
  <defs>
    <marker id="dl-survive-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="522" height="360" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">SURVIVES A DEVICE LOSS?</text>
  <text x="255" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Survives</text>
  <line x1="24" y1="70" x2="309" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">Buffers and textures</text>
  <rect x="207" y="81" width="96" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="255" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">no</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">Pipelines and bind groups</text>
  <rect x="207" y="123" width="96" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="255" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">no</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">Capability record</text>
  <rect x="207" y="165" width="96" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="255" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">rebuild it</text>
  <text x="24" y="227" font-size="11.5" font-weight="700" fill="currentColor">Tile cache index</text>
  <rect x="207" y="207" width="96" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="255" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">yes</text>
  <text x="24" y="269" font-size="11.5" font-weight="700" fill="currentColor">Decoded tile bytes</text>
  <rect x="207" y="249" width="96" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="255" y="269" text-anchor="middle" font-size="10.5" fill="var(--ink)">if you kept them</text>
  <text x="24" y="311" font-size="11.5" font-weight="700" fill="currentColor">Camera and layers</text>
  <rect x="207" y="291" width="96" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="255" y="311" text-anchor="middle" font-size="10.5" fill="var(--ink)">yes</text>
  <text x="24" y="350" font-size="10.5" fill="currentColor" opacity="0.78">Host memory is cheap relative to VRAM — this is one of the few places to spend it deliberately.</text>
</svg>
<figcaption>The fifth row is the one worth designing around. Keeping decoded bytes on the host costs ordinary memory and turns recovery from a reload into a flicker, because nothing has to be fetched again.</figcaption>
</figure>

## What survives a loss, and what does not

The distinction that makes recovery tractable is between GPU-side state, which is gone, and CPU-side state, which is not.

Gone: every `GPUBuffer`, `GPUTexture`, `GPUSampler`, `GPUBindGroup`, `GPUShaderModule`, `GPURenderPipeline` and `GPUComputePipeline`. Also the capability record, because the new device may have different limits — a laptop that switched from discrete to integrated graphics on battery hands back a materially weaker device, and every buffer size derived from the old record is now wrong.

Not gone: the tile cache's *index*, the decoded tile bytes if they were kept, the camera, the layer configuration, the fetch queue, and every piece of application state. This is the reason a good recovery is fast: the expensive part of loading a map is the network and the decode, and neither has to happen again.

The practical consequence is a rule about where decoded data lives. A pipeline that uploads a tile and immediately drops the source bytes has to refetch on recovery; one that keeps the bytes in an in-memory cache can rebuild the whole scene without a single request. Keeping them costs host memory, which is far cheaper than VRAM, and turns a device loss from a visible reload into a barely perceptible flicker.

## Testing recovery before it happens in production

Device loss is rare enough in development that a recovery path written once and never exercised is a recovery path that does not work. Two ways of provoking it deliberately are worth wiring into a development build.

The first is `device.destroy()`. It resolves `device.lost` with reason `"destroyed"`, which exercises the branch that must *not* re-acquire — the one whose failure mode is an infinite loop. Binding it to a key in a debug build takes a minute and catches the loop immediately.

The second is harder and more valuable: exercising the `"unknown"` branch. There is no standard way to force it, but the practical substitute is a fault-injection flag in the `DeviceHost` that synthesises the same recovery — tear down the current device, acquire a new one, run every rebuilder — without waiting for the driver to cooperate. It is not a perfect simulation, because a real loss also invalidates objects the application may still be holding, but it exercises the rebuild order and catches the two most common bugs: a rebuilder that captured the old device in a closure, and a layer that never registered one at all.

Both belong behind a flag rather than in tests, because the assertion that matters is visual. The map should come back with the same tiles, the same camera and no visible gap, and that is something a person confirms in a second and a test suite struggles to express.

## Failure modes

- **The map disappears and never returns.** Nothing listened to `device.lost`. Detection: the console shows validation errors referencing a destroyed device, and they stop when the tab is reloaded.
- **Two devices exist after a recovery.** Several subsystems each started a recovery. Fix: the guard flag, and one owner for the device.
- **Recovery loops forever.** The application called `destroy()` and the handler re-acquired, which produced a device that was then destroyed again. Fix: branch on `reason === "destroyed"`.
- **The map returns but is missing a layer.** That layer registered no rebuilder, or registered one that captured the old device in a closure. Fix: rebuilders take the new device as a parameter and must never reference the outer one.
- **Buffer sizes fail on the rebuilt device.** The capability record was reused rather than rebuilt, and the new adapter is weaker. Fix: rebuild the record first and derive every size from it.

<figure>
<svg viewBox="0 0 468 430" role="img" aria-labelledby="dl-rebuild-t dl-rebuild-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="dl-rebuild-t">The order a recovery rebuilds in</title>
  <desc id="dl-rebuild-d">Four ordered stages. First a new device is acquired and the capability record is rebuilt from the new adapter, because every size downstream is derived from it. Second the pipelines and shader modules are recreated, since they are device-scoped and everything else binds against their layouts. Third the buffers and textures are recreated at sizes derived from the fresh record, and refilled from host-side bytes where those were kept. Fourth the bind groups are rebuilt last, because they reference both the layouts and the resources created in the two previous stages.</desc>
  <defs>
    <marker id="dl-rebuild-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="468" height="430" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">RECOVERY ORDER · FOUR STAGES</text>
  <circle cx="36" cy="78" r="12" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.6"/>
  <text x="36" y="82" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">1</text>
  <rect x="58" y="44" width="221" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="168" y="70" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Device and capability record</text>
  <text x="168" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">limits may have changed</text>
  <text x="305" y="82" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">every size derives from this</text>
  <circle cx="36" cy="174" r="12" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.6"/>
  <text x="36" y="178" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">2</text>
  <rect x="58" y="139" width="221" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="168" y="165" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Pipelines and shader modules</text>
  <text x="168" y="187" text-anchor="middle" font-size="10.5" fill="var(--ink)">device-scoped, rebuilt fresh</text>
  <text x="305" y="178" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">layouts come from here</text>
  <line x1="168" y1="115" x2="168" y2="133" stroke="currentColor" stroke-width="2" marker-end="url(#dl-rebuild-a)"/>
  <circle cx="36" cy="268" r="12" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.6"/>
  <text x="36" y="272" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">3</text>
  <rect x="58" y="234" width="221" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="168" y="260" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Buffers and textures</text>
  <text x="168" y="282" text-anchor="middle" font-size="10.5" fill="var(--ink)">refill from host-side bytes</text>
  <text x="305" y="272" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">no refetch if they were kept</text>
  <line x1="168" y1="210" x2="168" y2="228" stroke="currentColor" stroke-width="2" marker-end="url(#dl-rebuild-a)"/>
  <circle cx="36" cy="364" r="12" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.6"/>
  <text x="36" y="368" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">4</text>
  <rect x="58" y="329" width="221" height="69" rx="10" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="2"/>
  <text x="168" y="355" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Bind groups last</text>
  <text x="168" y="377" text-anchor="middle" font-size="10.5" fill="var(--ink)">reference layouts + resources</text>
  <text x="305" y="368" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">they depend on both above</text>
  <line x1="168" y1="305" x2="168" y2="323" stroke="currentColor" stroke-width="2" marker-end="url(#dl-rebuild-a)"/>
  <text x="24" y="418" font-size="10.5" fill="currentColor" opacity="0.78">Register rebuilders in this order and the recovery is one loop over a list.</text>
</svg>
<figcaption>The order is forced by the dependency graph rather than chosen. A rebuilder that creates a bind group before its pipeline exists fails, and the failure is attributed to the bind group rather than to the ordering.</figcaption>
</figure>

## What the user should see

Recovery is also a user-interface decision, and the default — say nothing and rebuild — is usually right.

A device loss that recovers in a few hundred milliseconds is best handled silently. The map goes blank for a frame or two and comes back with the same view; showing an error toast for that is worse than showing nothing, because it draws attention to a fault the user would otherwise not have registered. Log it, count it, and move on.

A recovery that takes longer — because tiles have to be refetched, or because the driver is slow to hand back a device — deserves the same treatment a slow initial load gets: keep the last frame on screen rather than clearing to blank, and let the tiles fill in as they arrive. That is a matter of not destroying the canvas contents, which is the default behaviour, and of not clearing application state that the recovery does not need to discard.

A recovery that fails, twice, is the case that needs telling. At that point the honest response is the fallback renderer described under [browser support and fallback routing](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/), with a one-line note that hardware acceleration is unavailable — because the map the user then sees is genuinely a different, more limited thing, and pretending otherwise makes its limits look like bugs.

## Backend / Python interop note

Device loss is a client-side event, but it has one server-side consequence worth planning for: a recovery that has to refetch will do so as a burst, and a burst from many clients at once — a driver update rolling out across a fleet, for instance — looks exactly like a traffic spike.

Two things make that harmless. The first is idempotent, cacheable tile URLs, so a refetch after recovery is served from the browser's HTTP cache rather than from the origin; the same property that makes VRAM eviction cheap makes device recovery cheap. The second is to keep decoded bytes on the host, which removes the refetch entirely for anything already loaded.

For a Python tile service the practical guidance is unchanged from ordinary caching hygiene — immutable URLs with a version in the path, long `max-age`, and an `ETag` — but it is worth noting that this is the case where it matters most, because it converts a fleet-wide recovery event from a thundering herd into a no-op.

## Related

- [Initializing WebGPU devices for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/) — the topic this page belongs to.
- [Setting up WebGPU device polling for GIS apps](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/setting-up-webgpu-device-polling-for-gis-apps/) — the retry schedule the re-acquire path reuses.
- [Requesting optional features for spatial workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/requesting-optional-features-for-spatial-workloads/) — what the rebuilt capability record has to re-negotiate.
- [Avoiding GPU buffer leaks in React strict mode](https://www.spatialvisualization.org/framework-integration-backend-synchronization/react-state-hydration-for-gpu-contexts/avoiding-gpu-buffer-leaks-in-react-strict-mode/) — the same registry idea, applied to a component lifecycle.
- [Managing WebGPU device lifecycle in Vue composables](https://www.spatialvisualization.org/framework-integration-backend-synchronization/vue-wrapper-patterns-for-spatial-components/managing-webgpu-device-lifecycle-in-vue-composables/) — the same branch on the loss reason, in a composable.
