---
title: "MapLibre and Mapbox WebGPU Interop"
description: "Putting a WebGPU pass inside a MapLibre frame: the custom layer hook, matching the camera exactly, sharing the depth buffer, and the state the overlay must not disturb."
slug: maplibre-and-mapbox-webgpu-interop
type: guide
breadcrumb: "MapLibre & Mapbox Interop"
datePublished: 2026-08-11
dateModified: 2026-08-11
---

# MapLibre and Mapbox WebGPU Interop

MapLibre GL JS and Mapbox GL JS own their canvas, their render loop and their camera, and they expose one seam through which an application can draw its own geometry: the custom layer interface. Historically that seam handed you a WebGL context; the interesting question now is how to put a WebGPU pass through it without fighting the host for control of the frame. The answer turns on three things — getting the camera matrix from the host rather than recomputing it, deciding whether the overlay shares the host's depth buffer or draws strictly after it, and leaving every piece of render state exactly as it was found. This page covers all three, and the tile-event synchronisation that keeps GPU buffers in step with the basemap. It sits under [framework integration and backend synchronization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/).

## Prerequisites

1. **A map instance with a custom layer hook.** MapLibre's `addLayer` accepts an object with `onAdd`, `render` and `onRemove`; the shape is stable across versions even as the rendering internals change.
2. **A device acquired outside the layer.** The layer must not own the device — several layers on one map need to share it, exactly as described under [framework integration](https://www.spatialvisualization.org/framework-integration-backend-synchronization/).
3. **Tile-local coordinates.** The overlay's geometry must use the same origin convention as the basemap, which means the [coordinate precision](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/coordinate-precision-and-projection-on-the-gpu/) work has already been done.
4. **A pipeline built against the host's formats.** Colour format, depth format and sample count all have to match what the host is rendering into.

<figure>
<svg viewBox="0 0 654 268" role="img" aria-labelledby="ml-frame-t ml-frame-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="ml-frame-t">Where a custom layer sits inside the host frame</title>
  <desc id="ml-frame-d">Two lanes show one frame. The host lane runs its own sequence: it updates the camera from user input, renders the basemap tiles, then invokes each custom layer render callback in layer order, and finally submits the frame once. The overlay lane shows what the custom layer does inside that callback: it reads the matrix the host passed, drains any pending buffer uploads, and records its draw into the host encoder — and it never submits, because the submission belongs to the host.</desc>
  <defs>
    <marker id="ml-frame-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="654" height="268" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">ONE FRAME · HOST AND OVERLAY</text>
  <rect x="24" y="38" width="606" height="85" rx="10" fill="none" stroke="currentColor" stroke-width="1.2" opacity="0.28"/>
  <text x="34" y="84" font-size="11.5" font-weight="700" fill="currentColor" opacity="0.85">Host</text>
  <rect x="24" y="137" width="606" height="85" rx="10" fill="none" stroke="currentColor" stroke-width="1.2" opacity="0.28"/>
  <text x="34" y="184" font-size="11.5" font-weight="700" fill="currentColor" opacity="0.85">Overlay</text>
  <rect x="94" y="46" width="156" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="172" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Update camera</text>
  <text x="172" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">from user input</text>
  <rect x="284" y="46" width="156" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="362" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Render basemap</text>
  <text x="362" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">its own tiles</text>
  <rect x="474" y="46" width="156" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="552" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Submit once</text>
  <text x="552" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">the whole frame</text>
  <rect x="284" y="145" width="156" height="69" rx="10" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="2"/>
  <text x="362" y="170" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">render(matrix)</text>
  <text x="362" y="192" text-anchor="middle" font-size="10" fill="var(--ink)">drain uploads, record draw</text>
  <rect x="474" y="145" width="156" height="69" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="552" y="170" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Never submit</text>
  <text x="552" y="192" text-anchor="middle" font-size="10" fill="var(--ink)">the host owns it</text>
  <line x1="254" y1="80" x2="278" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#ml-frame-a)"/>
  <line x1="444" y1="80" x2="468" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#ml-frame-a)"/>
  <line x1="444" y1="180" x2="468" y2="180" stroke="currentColor" stroke-width="2" marker-end="url(#ml-frame-a)"/>
  <text x="24" y="260" font-size="10.5" fill="currentColor" opacity="0.8">A submit from inside render splits the frame and loses the ordering between host and overlay.</text>
</svg>
<figcaption>The overlay is a guest in someone else’s frame. Everything on this page follows from that: use the host’s matrix, write into the host’s attachments, and let the host decide when the work is sent.</figcaption>
</figure>

## Getting the camera exactly right

The single most common failure in this integration is an overlay that is nearly aligned with the basemap and drifts as the user zooms. It has one cause: the camera matrix was recomputed rather than read.

MapLibre passes the custom layer a matrix in its `render` callback, and that matrix is the map's own view-projection — including the pitch, the bearing, the exact Web Mercator scale factor at the current zoom, and whatever adjustments the version applies for high-DPI displays. Reconstructing it from `map.getZoom()`, `map.getCenter()` and a projection function gets close and is never exact, because the host's internal constants and rounding are not part of its public interface.

```typescript
interface CustomLayer {
  id: string;
  type: "custom";
  renderingMode?: "2d" | "3d";
  onAdd(map: maplibregl.Map, gl: WebGL2RenderingContext): void;
  render(gl: WebGL2RenderingContext, matrix: number[]): void;
  onRemove(map: maplibregl.Map, gl: WebGL2RenderingContext): void;
}

const overlay: CustomLayer = {
  id: "webgpu-overlay",
  type: "custom",
  renderingMode: "3d",          // opt into the depth buffer

  onAdd(map) {
    this.map = map;
    // Resources come from the shared device; the layer creates none of its own.
    this.renderer = createOverlayRenderer(sharedDevice, map.getCanvas());
  },

  render(_gl, matrix) {
    // `matrix` IS the host's view-projection. Use it; never rebuild it.
    this.renderer.setViewProjection(matrix);
    this.renderer.draw();
    // Ask for another frame only if the overlay is animating.
    if (this.renderer.isAnimating) this.map.triggerRepaint();
  },

  onRemove() {
    this.renderer.destroy();     // owns nothing shared — safe to tear down
  },
};

map.addLayer(overlay);
```

The matrix arrives in the host's coordinate convention, which for MapLibre is Mercator coordinates normalised to the unit square rather than metres. Feeding it tile-local metre residuals therefore needs one extra transform, composed on the host in double precision exactly as the [relative-to-eye encoding](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/coordinate-precision-and-projection-on-the-gpu/) describes.

## Sharing the depth buffer, or not

`renderingMode: "3d"` opts the layer into the host's depth buffer, and the choice has consequences in both directions.

With a shared depth buffer, the overlay's geometry sorts correctly against the basemap's — a building extrusion can be occluded by terrain, a route line can pass behind a hill. The cost is that the overlay must use the host's depth format and comparison function exactly; a mismatch produces z-fighting that looks like flickering along every shared surface.

Without it, in `"2d"` mode, the overlay draws strictly after everything the host drew, with no depth interaction at all. That is correct for anything genuinely two-dimensional — circles, labels, a heat surface — and much simpler, because the overlay's pass has no depth attachment and nothing to match.

The rule worth applying is that the mode should follow the geometry rather than the visual intent. Anything with real elevation belongs in `"3d"`; anything that is a screen-space annotation belongs in `"2d"`. Putting a 2D overlay in 3D mode costs a depth attachment for nothing and invites exactly the format-mismatch bugs above.

<figure>
<svg viewBox="0 0 972 254" role="img" aria-labelledby="ml-mode-t ml-mode-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="ml-mode-t">Choosing between 2D and 3D rendering mode</title>
  <desc id="ml-mode-d">A decision diagram. The question asks whether the overlay geometry has real elevation that should be occluded by terrain and buildings. On the yes branch the layer uses 3D rendering mode, shares the host depth buffer, and must match the host depth format and comparison function exactly or z-fighting appears along every shared surface. On the no branch the layer uses 2D rendering mode, draws strictly after everything the host drew with no depth attachment at all, and has nothing to match.</desc>
  <defs>
    <marker id="ml-mode-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="972" height="254" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">RENDERING MODE · FOLLOW THE GEOMETRY</text>
  <rect x="24" y="100" width="280" height="69" rx="10" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="2"/>
  <text x="164" y="126" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Does the geometry have real elevation?</text>
  <text x="164" y="148" text-anchor="middle" font-size="10.5" fill="var(--ink)">should terrain occlude it?</text>
  <rect x="346" y="46" width="280" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="486" y="72" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">renderingMode "3d"</text>
  <text x="486" y="94" text-anchor="middle" font-size="10.5" fill="var(--ink)">share the depth buffer</text>
  <path d="M308 135 L325 135 L325 80" fill="none" stroke="currentColor" stroke-width="2" marker-end="url(#ml-mode-a)"/>
  <line x1="325" y1="80" x2="340" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#ml-mode-a)"/>
  <text x="312" y="72" font-size="10" font-style="italic" fill="currentColor" opacity="0.85">yes</text>
  <rect x="668" y="46" width="280" height="69" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="808" y="72" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Match format exactly</text>
  <text x="808" y="94" text-anchor="middle" font-size="10.5" fill="var(--ink)">or z-fighting appears</text>
  <line x1="630" y1="80" x2="662" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#ml-mode-a)"/>
  <rect x="346" y="155" width="280" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="486" y="181" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">renderingMode "2d"</text>
  <text x="486" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">drawn strictly last</text>
  <path d="M308 135 L325 135 L325 190" fill="none" stroke="currentColor" stroke-width="2" marker-end="url(#ml-mode-a)"/>
  <line x1="325" y1="190" x2="340" y2="190" stroke="currentColor" stroke-width="2" marker-end="url(#ml-mode-a)"/>
  <text x="312" y="182" font-size="10" font-style="italic" fill="currentColor" opacity="0.85">no</text>
  <rect x="668" y="155" width="280" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="808" y="181" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">No depth attachment</text>
  <text x="808" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">nothing to match</text>
  <line x1="630" y1="190" x2="662" y2="190" stroke="currentColor" stroke-width="2" marker-end="url(#ml-mode-a)"/>
  <text x="24" y="244" font-size="10.5" fill="currentColor" opacity="0.78">A 2D overlay in 3D mode is the configuration that produces the most confusing z-fighting.</text>
</svg>
<figcaption>Choosing the mode from the geometry rather than from the visual intent avoids the common mistake of putting a screen-space annotation in 3D mode, which costs a depth attachment and invites format mismatches for no benefit.</figcaption>
</figure>

## The state contract

A custom layer runs inside the host's frame, between the host's own draw calls, and everything it changes it must change back. That is straightforward with WebGPU's explicit state model and there is one hard rule underneath it: the layer must not submit.

The host records its frame into its own encoder and submits once. A layer that calls `queue.submit()` inside `render` splits the frame into two submissions, which loses the ordering guarantee between the host's work and the overlay's, and on some paths causes the overlay to be drawn into a texture the host has already presented. The overlay's work belongs in the host's encoder where the host exposes one, and in a separate pass against the same texture with `loadOp: "load"` where it does not.

| State | Contract |
| --- | --- |
| Command submission | never from inside `render` |
| Colour attachment | the host's texture, `loadOp: "load"` |
| Depth attachment | the host's, in `"3d"` mode; none in `"2d"` |
| Blend state | premultiplied alpha, matching the host |
| Viewport and scissor | leave as found |
| Device | shared, never created by the layer |

## Keeping buffers in step with tiles

The other half of the integration is data rather than drawing. The overlay usually renders something derived from the same tiles the basemap is showing, and the host emits events as those tiles load, become idle and are removed.

The events worth listening to are `sourcedata` for tile arrival, `idle` for the moment the map has finished loading everything it wants, and `move`/`moveend` for camera changes. The pattern that works is to treat them as invalidation signals rather than as work triggers: an event marks a set of tiles dirty, and the next `render` callback drains that set and issues the uploads. That keeps every GPU operation inside the frame the host controls, which is the same discipline the [deck.gl integration](https://www.spatialvisualization.org/framework-integration-backend-synchronization/deckgl-layer-integration-with-webgpu/) follows for the same reason.

<figure>
<svg viewBox="0 0 517 360" role="img" aria-labelledby="ml-state-t ml-state-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="ml-state-t">The state contract a custom layer has to honour</title>
  <desc id="ml-state-d">A table of six pieces of state and the contract for each. Command submission must never happen from inside the render callback, because the host submits the whole frame once. The colour attachment must be the host texture with load rather than clear. The depth attachment is the host in 3D mode and absent in 2D. Blend state must be premultiplied alpha to match the host compositing. Viewport and scissor must be left as found. The device must be shared rather than created by the layer.</desc>
  <defs>
    <marker id="ml-state-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="517" height="360" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">CUSTOM LAYER · STATE CONTRACT</text>
  <text x="262" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Contract</text>
  <line x1="24" y1="70" x2="343" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">Command submission</text>
  <rect x="187" y="81" width="150" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="262" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">never from render</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">Colour attachment</text>
  <rect x="187" y="123" width="150" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="262" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">host texture, loadOp "load"</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">Depth attachment</text>
  <rect x="187" y="165" width="150" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="262" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">host in 3d, none in 2d</text>
  <text x="24" y="227" font-size="11.5" font-weight="700" fill="currentColor">Blend state</text>
  <rect x="187" y="207" width="150" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="262" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">premultiplied alpha</text>
  <text x="24" y="269" font-size="11.5" font-weight="700" fill="currentColor">Viewport and scissor</text>
  <rect x="187" y="249" width="150" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="262" y="269" text-anchor="middle" font-size="10.5" fill="var(--ink)">leave as found</text>
  <text x="24" y="311" font-size="11.5" font-weight="700" fill="currentColor">Device</text>
  <rect x="187" y="291" width="150" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="262" y="311" text-anchor="middle" font-size="10.5" fill="var(--ink)">shared, never created here</text>
  <text x="24" y="350" font-size="10.5" fill="currentColor" opacity="0.78">Read the host’s formats at run time — hard-coding them survives exactly one library upgrade.</text>
</svg>
<figcaption>Five of the six are about not disturbing the host. The first is the one that actually breaks things, and it is also the most tempting, because a standalone renderer ends every frame with a submit.</figcaption>
</figure>

## Reading the host's coordinate convention

MapLibre does not hand the custom layer a Mercator-metres matrix. It hands one that maps *normalised* Mercator coordinates — the world as a unit square, with the origin at the north-west corner and `y` increasing downwards — into clip space. Getting from tile-local metre residuals to that convention takes one composed transform, and building it wrong is the source of most "the overlay is in the right place but the wrong size" reports.

The chain is: tile-local metres, add the tile origin to get world metres, divide by the world extent to normalise, flip `y`, then apply the host matrix. Every step except the last happens on the host in double precision, and the result is a single `mat4x4` that the shader multiplies its residual by — which keeps the shader's arithmetic in the small-numbers regime the [precision work](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/coordinate-precision-and-projection-on-the-gpu/) established.

The flip is the step people miss. Mercator `y` increases northwards; the normalised tile scheme's `y` increases southwards. A pipeline that gets everything else right and omits the flip produces an overlay mirrored about the equator, which on a regional map looks like a plausible offset rather than an obvious mirror.

Mapbox GL JS uses the same convention, which is unsurprising given the shared history, but the two libraries have diverged elsewhere and it is worth verifying rather than assuming for any given version.

## Testing an overlay's alignment

Alignment bugs are the defining failure of this integration, and they are cheap to test for if the test is designed around what actually goes wrong.

The useful fixture is a graticule: draw the overlay as a grid of lines at known latitudes and longitudes, and compare against the basemap's own graticule or against a reference screenshot. A scale error shows as lines that diverge towards the edges; an offset shows as uniform displacement; a flip shows as the pattern being upside down. All three are obvious in the fixture and nearly invisible in real data, which is exactly what makes the fixture worth having.

The second useful test is a zoom sweep. Capture the fixture at half a dozen zoom levels from 2 to 18 and diff each against a stored reference. A precision problem appears only at high zoom, a scale-factor problem appears at every zoom equally, and a projection-constant problem grows with latitude — so the sweep separates three causes that look identical in a single screenshot.

Both belong in continuous integration, because the thing that breaks them is a library upgrade rather than a code change, and an upgrade is exactly the moment nobody is looking at the map closely.

## Memory and performance implications

An overlay inside a host frame shares that frame's budget, which means the overlay's compute work competes directly with the basemap's rasterization. On a busy vector basemap the host may already be using ten of the sixteen milliseconds available, leaving the overlay a much smaller allowance than a standalone renderer would have.

Two consequences follow. The overlay's per-frame work should be bounded rather than proportional to its data — cull first, and let the resident-but-invisible geometry cost nothing. And the overlay should avoid `triggerRepaint` unless it is genuinely animating: a layer that requests a repaint every frame turns a static map into a continuously rendering one, which on a laptop is the difference between an idle GPU and a warm one.

## Failure modes and diagnostics

- **The overlay drifts from the basemap as the user zooms.** The camera matrix was recomputed instead of using the one passed to `render`.
- **The overlay flickers against terrain.** Depth format or comparison mismatch in `"3d"` mode.
- **The basemap disappears when the overlay draws.** `loadOp: "clear"` instead of `"load"` on the colour attachment.
- **The overlay renders one frame and then never updates.** No `triggerRepaint`, and the map is otherwise idle. The host only redraws when it thinks something changed.
- **The overlay is mirrored about the equator.** The normalised tile scheme's `y` axis increases southwards and Mercator's increases northwards; the flip in the coordinate chain was omitted.
- **Everything breaks after a library upgrade.** The custom layer surface exposes rendering internals, and it is the part most likely to change between major versions. Pin the version and keep the integration behind a thin adapter.

## What the host does not expose

A custom layer is a narrow seam, and it is worth being clear about what is on the other side of it that the layer cannot reach.

The host's tile geometry is not available. MapLibre parses vector tiles into its own internal buffers, and there is no supported way to read them; an overlay that wants the same features has to fetch and parse them itself. That sounds wasteful and usually is not — the browser's HTTP cache serves the second request, and the overlay generally wants a different representation anyway.

The host's label placement is not available either, and this one causes real friction. An overlay that draws its own labels cannot participate in the host's collision detection, so overlay labels and basemap labels overlap. There are three responses: draw overlay labels in a reserved area the basemap does not use, turn off the basemap's labels entirely and draw all of them yourself, or accept the overlap. The middle option is what most serious integrations end up doing.

The host's render order within a frame is only partly controllable. A custom layer can be inserted before a named layer, which controls its position in the draw order, but the host reserves the right to reorder internally between versions. Anything that depends on drawing exactly between two specific basemap layers is fragile in a way that will surface at the next upgrade.

## Version drift, and how to survive it

The custom layer interface exposes rendering internals, which makes it the part of the host most likely to change. Three habits keep the cost of that low.

Keep the integration behind an adapter of your own — one file that implements the host's interface and delegates to a renderer that knows nothing about the host. When the interface changes, one file changes. The renderer, which is where the actual work lives, does not.

Pin the host version and upgrade deliberately. The failure mode of an unpinned upgrade here is not a build error; it is a renamed lifecycle method that silently stops being called, and an overlay that draws once and never again.

Assert the things the host promises. The matrix should be sixteen numbers, the canvas should have the dimensions the layer expects, and the formats should match what the pipeline was built for. Checking those at `onAdd` and throwing a clear error beats debugging a misaligned overlay three versions later.

## Several overlays on one map

A production map rarely has one custom layer, and the constraints multiply in ways worth planning for.

Every layer's `render` is called separately, in layer order, within the same host frame. That means each one records into the host's encoder independently and none of them can see the others — so shared setup work, such as writing a per-frame uniform buffer that all the overlays read, has to happen somewhere that runs once. The natural place is a `prerender`-style hook if the host offers one, or the first layer in the order acting as the owner, which is fragile enough that a small coordinator object shared between the layers is usually better.

Resources should be shared aggressively across overlays. One device, one per-frame uniform buffer, one bind group layout for group 0, and one sampler set covers most of what several layers need in common. What must not be shared is anything a layer destroys in `onRemove`: removing one overlay should never invalidate another, which means the shared objects belong to the coordinator and the per-layer objects belong to the layer.

The ordering interaction with the basemap is the last consideration. Layers inserted before a named basemap layer draw beneath it; layers appended draw above everything. A map with both — an elevation-aware overlay under the labels and an annotation overlay above them — is common and works, provided each one's rendering mode matches its position: an underneath layer that ignores depth will be painted over by terrain it should have been occluded by, which is the correct outcome but rarely the intended one.

## Continue in this section

- **[Rendering a WebGPU overlay aligned to a MapLibre camera](https://www.spatialvisualization.org/framework-integration-backend-synchronization/maplibre-and-mapbox-webgpu-interop/rendering-a-webgpu-overlay-aligned-to-a-maplibre-camera/)** — the matrix, the coordinate convention and the transform between them.
- **[Synchronizing MapLibre tile events with GPU buffer uploads](https://www.spatialvisualization.org/framework-integration-backend-synchronization/maplibre-and-mapbox-webgpu-interop/synchronizing-maplibre-tile-events-with-gpu-buffer-uploads/)** — the invalidation set and where it is drained.

## Related

- [Framework integration and backend synchronization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/) — the section this topic belongs to.
- [deck.gl layer integration with WebGPU](https://www.spatialvisualization.org/framework-integration-backend-synchronization/deckgl-layer-integration-with-webgpu/) — the same problem with a different host.
- [Binding WebGPU render passes to deck.gl custom layers](https://www.spatialvisualization.org/framework-integration-backend-synchronization/deckgl-layer-integration-with-webgpu/binding-webgpu-render-passes-to-deckgl-custom-layers/) — the pass-sharing question in detail.
- [CesiumJS mapping pipeline optimization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/cesiumjs-mapping-pipeline-optimization/) — a host that keeps its own render loop instead.
- [Coordinate precision and projection on the GPU](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/coordinate-precision-and-projection-on-the-gpu/) — what the overlay's geometry has to agree with.
