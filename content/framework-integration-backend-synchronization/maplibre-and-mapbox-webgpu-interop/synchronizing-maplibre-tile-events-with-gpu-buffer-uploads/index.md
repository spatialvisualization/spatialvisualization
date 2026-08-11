---
title: "Synchronizing MapLibre Tile Events with GPU Buffer Uploads"
description: "Treat the host tile events as invalidation signals, drain them inside render, and bound the uploads per frame — the pattern that keeps an overlay in step without hitching."
slug: synchronizing-maplibre-tile-events-with-gpu-buffer-uploads
type: article
breadcrumb: "Syncing Tile Events"
datePublished: 2026-08-11
dateModified: 2026-08-11
---

# Synchronizing MapLibre Tile Events with GPU Buffer Uploads

The overlay is aligned and its data lags. A pan brings new tiles into view, the host renders them, and the overlay's geometry for those tiles appears a frame or two later — or, worse, appears in a burst that drops a frame. Both come from the same mistake: doing GPU work in the event handler that fired, rather than marking state dirty and draining it inside the frame the host controls. This page is that pattern — which events matter, what the invalidation set holds, and how many uploads a frame should take — plus the cache interaction that decides how much of this work happens at all. It is one stage of [MapLibre and Mapbox WebGPU interop](https://www.spatialvisualization.org/framework-integration-backend-synchronization/maplibre-and-mapbox-webgpu-interop/).

<figure>
<svg viewBox="0 0 664 268" role="img" aria-labelledby="sy-drain-t sy-drain-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="sy-drain-t">Marking dirty against uploading in the handler</title>
  <desc id="sy-drain-d">Two lanes compare two arrangements. In the handler arrangement a tile finishes loading, the event handler immediately calls writeBuffer, and whether that upload is visible to the frame about to be recorded depends on network timing — so the tile appears late on a slow connection and on time on a fast one. In the drain arrangement the handler only adds a key to a dirty set, the custom layer render callback drains a bounded number of keys inside the host frame, and every upload is visible to exactly the frame that drained it.</desc>
  <defs>
    <marker id="sy-drain-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="664" height="268" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">UPLOAD IN THE HANDLER vs DRAIN IN THE FRAME</text>
  <rect x="24" y="38" width="616" height="85" rx="10" fill="none" stroke="currentColor" stroke-width="1.2" opacity="0.28"/>
  <text x="34" y="84" font-size="11.5" font-weight="700" fill="currentColor" opacity="0.85">In the handler</text>
  <rect x="24" y="137" width="616" height="85" rx="10" fill="none" stroke="currentColor" stroke-width="1.2" opacity="0.28"/>
  <text x="34" y="184" font-size="11.5" font-weight="700" fill="currentColor" opacity="0.85">Drained</text>
  <rect x="128" y="46" width="148" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="202" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Tile loads</text>
  <text x="202" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">sourcedata fires</text>
  <rect x="310" y="46" width="148" height="69" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="384" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">writeBuffer now</text>
  <text x="384" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">between frames</text>
  <rect x="492" y="46" width="148" height="69" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="566" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Visible… sometimes</text>
  <text x="566" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">depends on timing</text>
  <rect x="128" y="145" width="148" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="202" y="170" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Tile loads</text>
  <text x="202" y="192" text-anchor="middle" font-size="10" fill="var(--ink)">mark the key dirty</text>
  <rect x="310" y="145" width="148" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="384" y="170" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">render() drains</text>
  <text x="384" y="192" text-anchor="middle" font-size="10" fill="var(--ink)">bounded per frame</text>
  <rect x="492" y="145" width="148" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="566" y="170" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Visible this frame</text>
  <text x="566" y="192" text-anchor="middle" font-size="10" fill="var(--ink)">deterministic</text>
  <line x1="280" y1="80" x2="304" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#sy-drain-a)"/>
  <line x1="462" y1="80" x2="486" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#sy-drain-a)"/>
  <line x1="280" y1="180" x2="304" y2="180" stroke="currentColor" stroke-width="2" marker-end="url(#sy-drain-a)"/>
  <line x1="462" y1="180" x2="486" y2="180" stroke="currentColor" stroke-width="2" marker-end="url(#sy-drain-a)"/>
  <text x="24" y="260" font-size="10.5" fill="currentColor" opacity="0.8">The dirty set also gives the natural place to bound how much work one frame takes.</text>
</svg>
<figcaption>The lower lane is deterministic because it puts every GPU operation at a point the host defines. The upper one is correct on a fast connection and intermittently wrong on a slow one, which is the worst kind of correct.</figcaption>
</figure>

## Runnable reference implementation

Events mark tiles dirty. The `render` callback drains the set. Nothing touches the GPU outside `render`.

```typescript
class OverlayData {
  private readonly dirty = new Set<string>();
  private readonly resident = new Map<string, GPUBuffer>();
  private readonly UPLOADS_PER_FRAME = 4;

  attach(map: maplibregl.Map): void {
    // A tile finished loading in the host. Mark it; do not touch the GPU.
    map.on("sourcedata", (e) => {
      if (e.sourceId !== "basemap" || !e.tile) return;
      if (e.isSourceLoaded) this.dirty.add(keyOf(e.tile.tileID));
    });
    // The camera settled: recompute which tiles we want at all.
    map.on("moveend", () => this.reconcile(map));
  }

  /** Called from the custom layer's render(), inside the host frame. */
  drain(device: GPUDevice): void {
    let budget = this.UPLOADS_PER_FRAME;
    for (const key of this.dirty) {
      if (budget-- <= 0) break;              // the rest wait for the next frame
      this.dirty.delete(key);
      const bytes = this.decoded.get(key);
      if (!bytes) continue;                  // still fetching; it will be re-marked
      const buffer = this.resident.get(key) ?? this.allocate(device, key, bytes.byteLength);
      device.queue.writeBuffer(buffer, 0, bytes);
    }
  }
}
```

The four-uploads-per-frame budget is the load-bearing detail. A pan that crosses several tile boundaries can mark a dozen tiles dirty in one frame, and uploading all of them costs more than the frame has — while uploading four spreads the cost over three frames during which the missing tiles simply render at the coarser zoom below them, which nobody notices.

## Parameter reference

| Value | Setting here | Guidance |
| --- | --- | --- |
| Uploads per frame | 4 | At ~1 MiB per tile that is a few milliseconds. Raise it if tiles are small, lower it if the host frame is already tight. |
| Events listened to | `sourcedata`, `moveend` | `sourcedata` fires often; filter on `isSourceLoaded` or the handler runs dozens of times per tile. |
| Drain location | inside `render` | The only place where the host's encoder and the frame's timing are both known. |
| Dirty set | keys, not payloads | Holding decoded bytes in the set couples invalidation to memory; keep them in a separate cache. |
| Reconcile trigger | `moveend`, not `move` | `move` fires continuously during a drag; reconciling per event does the same work dozens of times. |

<figure>
<svg viewBox="0 0 854 404" role="img" aria-labelledby="sy-budget-t sy-budget-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="sy-budget-t">Frame cost against uploads drained per frame</title>
  <desc id="sy-budget-d">A bar chart in milliseconds of the added frame cost for different per-frame upload budgets, at roughly one mebibyte per tile. Draining two tiles adds about 1.4 milliseconds. Four adds about 2.7. Eight adds about 5.4. Draining everything, which during a fast pan can be a dozen tiles, adds about 8.1 milliseconds on top of whatever the host frame already costs, which is enough to overrun the budget on a busy basemap.</desc>
  <defs>
    <marker id="sy-budget-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="854" height="404" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">ADDED FRAME COST BY DRAIN BUDGET · ms</text>
  <rect x="124.0" y="58" width="99.6" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="76" font-size="11.5" font-weight="700" fill="currentColor">2 per frame</text>
  <text x="234" y="83" font-size="11" fill="currentColor" opacity="0.9">1.4 ms</text>
  <rect x="124.0" y="126" width="192.0" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="144" font-size="11.5" font-weight="700" fill="currentColor">4 per frame</text>
  <text x="326" y="151" font-size="11" fill="currentColor" opacity="0.9">2.7 ms — default</text>
  <rect x="124.0" y="194" width="384.0" height="42" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="24" y="212" font-size="11.5" font-weight="700" fill="currentColor">8 per frame</text>
  <text x="518" y="219" font-size="11" fill="currentColor" opacity="0.9">5.4 ms</text>
  <rect x="124.0" y="262" width="576.0" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="24" y="280" font-size="11.5" font-weight="700" fill="currentColor">Unbounded</text>
  <text x="710" y="287" font-size="11" fill="currentColor" opacity="0.9">8.1 ms in a burst</text>
  <line x1="124" y1="324" x2="764" y2="324" stroke="currentColor" stroke-width="1.2" opacity="0.5"/>
  <text x="124" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">0</text>
  <text x="337" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">3</text>
  <text x="551" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">6</text>
  <text x="764" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">9 ms</text>
  <rect x="124" y="363" width="11" height="11" rx="2" fill="var(--moss-soft)" stroke="var(--moss)"/>
  <text x="141" y="372" font-size="10" fill="currentColor" opacity="0.85">comfortable</text>
  <rect x="228" y="363" width="11" height="11" rx="2" fill="var(--gold-soft)" stroke="var(--gold)"/>
  <text x="245" y="372" font-size="10" fill="currentColor" opacity="0.85">watch the host budget</text>
  <rect x="380" y="363" width="11" height="11" rx="2" fill="var(--coral-soft)" stroke="var(--coral)"/>
  <text x="397" y="372" font-size="10" fill="currentColor" opacity="0.85">hitches on a pan</text>
  <text x="24" y="398" font-size="10.5" fill="currentColor" opacity="0.78">Tiles not drained this frame render at the coarser zoom below them, which is invisible.</text>
</svg>
<figcaption>The overlay shares the host frame, so this cost lands on top of whatever the basemap already spends. Four is a default rather than a rule — a busy vector basemap may only afford two.</figcaption>
</figure>

## Why the event handler is the wrong place

Doing the upload where the event fires looks simpler and produces three problems, each of which is intermittent enough to be hard to attribute.

The first is timing. Queue operations issued between the host's `submit` and its next frame are ordered against submissions but are not part of one, so whether a given upload is visible to the frame that is about to be recorded depends on when the network happened to deliver the tile. That produces a tile that appears one frame late on a slow connection and on time on a fast one — a bug that never reproduces on the developer's machine.

The second is burstiness. Several tiles resolving in the same tick means several uploads in the same tick, with no opportunity to spread them. A drain point gives one, for free.

The third is ordering against the host. The overlay's data for a tile should become visible in the same frame the host's own version of that tile does, and only the host knows when that is. Draining inside `render` gets that alignment automatically; an event handler is guessing.

## Reconciling, and what "wanted" means

The dirty set says what has changed; the reconcile says what the overlay wants at all, and the two are different questions with different triggers.

The wanted set is a function of the camera: the tiles covering the viewport at the current zoom, plus a ring of margin so a small pan does not expose an empty area. Recomputing it is cheap — a few dozen key computations — but doing it on every `move` event during a drag does it dozens of times a second for an answer that only changes when the viewport crosses a tile boundary. `moveend` is the right trigger for the full reconcile, with an optional cheap check on `move` that only recomputes when the tile bounds actually change.

Reconciling has two outputs. Tiles in the wanted set that are not resident become fetch requests, and tiles resident but no longer wanted become eviction candidates — passed to the LRU cache rather than freed immediately, because a pan that reverses will want them again within a second.

The subtlety is that "wanted" should be computed against the host's tile set rather than independently. The host has already decided which zoom level to show, including the hysteresis it applies during a zoom gesture so the level does not flap, and an overlay that computes its own level from `map.getZoom()` will disagree during exactly that gesture — showing overlay geometry at one zoom over a basemap at another for as long as the transition lasts.

## Failure modes

- **Overlay geometry appears a frame after the basemap tile.** The upload happened in the event handler, after the frame that would have shown it was already recorded.
- **A hitch every time the user pans quickly.** No per-frame upload budget, so a dozen tiles uploaded in one frame.
- **`sourcedata` fires hundreds of times.** It is emitted for many kinds of source state change, not only tile completion. Filter on `isSourceLoaded` and on the source id.
- **The overlay keeps buffers for tiles the map has evicted.** Only `sourcedata` was handled and nothing listens for removal. Reconcile against the host's current tile set on `moveend` rather than relying on a removal event.
- **Overlay and basemap show different zoom levels during a pinch.** The overlay computed its level from `map.getZoom()` rather than following the host's tile set, so it missed the hysteresis the host applies during the gesture.
- **The map stops updating the overlay while idle.** Correct behaviour: the host only redraws when it thinks something changed. Call `triggerRepaint` when the drain leaves work outstanding.

<figure>
<svg viewBox="0 0 458 276" role="img" aria-labelledby="sy-events-t sy-events-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="sy-events-t">Which host events are worth listening to</title>
  <desc id="sy-events-d">A table of four MapLibre events with when each fires and what the overlay should do. The sourcedata event fires on many kinds of source state change including tile completion, and the overlay should filter it and mark keys dirty. The moveend event fires when the camera settles, and the overlay should reconcile its wanted tile set against the host. The move event fires continuously during a drag and the overlay should ignore it. The idle event fires when the host has finished all pending work, and the overlay can use it to do optional prefetching.</desc>
  <defs>
    <marker id="sy-events-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="458" height="276" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">EVENT · WHEN · WHAT TO DO</text>
  <text x="182" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Fires</text>
  <text x="312" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Overlay response</text>
  <line x1="24" y1="70" x2="376" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">sourcedata</text>
  <rect x="124" y="81" width="117" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="182" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">often, many causes</text>
  <rect x="253" y="81" width="117" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="312" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">filter, mark dirty</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">moveend</text>
  <rect x="124" y="123" width="117" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="182" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">camera settles</text>
  <rect x="253" y="123" width="117" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="312" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">reconcile the tile set</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">move</text>
  <rect x="124" y="165" width="117" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="182" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">continuously</text>
  <rect x="253" y="165" width="117" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="312" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">ignore it</text>
  <text x="24" y="227" font-size="11.5" font-weight="700" fill="currentColor">idle</text>
  <rect x="124" y="207" width="117" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="182" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">all work done</text>
  <rect x="253" y="207" width="117" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="312" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">optional prefetch</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.78">None of these should touch the GPU — every one of them only updates plain state.</text>
</svg>
<figcaption>The third row is where most of the wasted work goes. Reconciling on every `move` event during a drag does the same set computation dozens of times a second for an answer that only matters once.</figcaption>
</figure>

## Backend / Python interop note

The overlay usually fetches its own data rather than reading the host's parsed tiles, which means the same tile key is requested twice — once by the host for the basemap, once by the overlay for its geometry. Two properties on the server side make that cheap.

The first is aligning the tile schemes. If the overlay's endpoint uses the same `(z, x, y)` scheme as the basemap, the overlay's invalidation set can be exactly the host's tile set, with no remapping and no partial coverage. An endpoint on a different grid forces the overlay to compute which of its tiles a host tile overlaps, which is both extra work and a source of gaps at boundaries.

The second is cache friendliness, for the same reasons as everywhere else: immutable URLs with a version in the path, a long `max-age`, and an `ETag`. A pan that returns to a previously visited area then costs no network at all, and the drain becomes a decode and an upload rather than a round trip.

There is a third consideration that decides how much of this machinery is needed at all: whether the overlay's data is tiled in the first place. A layer of a few thousand features — a set of monitoring stations, a delivery network, a study area — is not tiled and does not need any of this. It is fetched once, uploaded once, and drawn every frame with a viewport cull. The invalidation machinery on this page exists for datasets too large to hold at once, and applying it to a small layer adds complexity that buys nothing.

Where the overlay's data is derived rather than raw — an aggregate, a filtered subset — the derivation belongs on the server for the usual reason: it is a vectorised column operation there and a per-record loop in the browser. Shipping it through the same [Arrow transport](https://www.spatialvisualization.org/framework-integration-backend-synchronization/python-to-gpu-streaming-with-arrow-geoparquet/) as everything else keeps the decode out of the frame entirely.

## Related

- [MapLibre and Mapbox WebGPU interop](https://www.spatialvisualization.org/framework-integration-backend-synchronization/maplibre-and-mapbox-webgpu-interop/) — the topic this page belongs to.
- [Rendering a WebGPU overlay aligned to a MapLibre camera](https://www.spatialvisualization.org/framework-integration-backend-synchronization/maplibre-and-mapbox-webgpu-interop/rendering-a-webgpu-overlay-aligned-to-a-maplibre-camera/) — getting the geometry in the right place first.
- [Streaming GeoParquet columns into WebGPU buffers](https://www.spatialvisualization.org/framework-integration-backend-synchronization/python-to-gpu-streaming-with-arrow-geoparquet/streaming-geoparquet-columns-into-webgpu-buffers/) — the upload path the drain calls into.
- [Building an LRU VRAM cache for tile buffers](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/vram-budget-management-across-tile-zoom-levels/building-an-lru-vram-cache-for-tile-buffers/) — what holds the resident buffers.
- [Framework integration and backend synchronization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/) — the section this sits in.
