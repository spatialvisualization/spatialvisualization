---
title: "On-GPU Viewport Culling for Vector Tiles"
description: "Cull vector-tile features against the view extent in a WGSL compute pass, compact survivors with an atomic counter, and draw them with drawIndirect."
slug: on-gpu-viewport-culling-for-vector-tiles
type: article
breadcrumb: "On-GPU Viewport Culling"
datePublished: 2026-07-14
dateModified: 2026-07-14
---

# On-GPU Viewport Culling for Vector Tiles

Panning a dense vector basemap re-tests visibility every frame: for each feature, is its bounding box inside the current viewport? Doing that on the CPU means walking the whole feature array on the main thread and rebuilding an index buffer before the draw, an `O(N)` scan that competes with rendering for the same thread and stalls the moment a tile carries a few hundred thousand features. The GPU alternative is one independent bounds test per feature in a compute pass, a single atomic counter that packs the survivors into a dense buffer, and an indirect draw that reads the survivor count straight from VRAM — so the CPU never learns how many features passed and never touches the geometry. This page gives the complete WGSL and TypeScript for that atomic-counter cull, the order-independent variant of the compaction skeleton in [WGSL spatial algorithms on the GPU](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/).

The atomic-counter approach differs from the prefix-sum compaction used for level-of-detail work: it does not preserve input order, but it needs no scan pass, so for culling — where draw order is irrelevant for opaque instanced features — it is one pass shorter and simpler. The order-preserving alternative, [point-cloud LOD compaction with stream compaction](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/point-cloud-lod-compaction-with-stream-compaction/), is the right choice only when the survivors must stay sorted for a following pass; for a flat instanced draw, the atomic cursor wins on simplicity and on avoiding the scan's sequential dependency.

Two properties make this cheap at tile scale. First, the cull reads only each feature's 16-byte bounds box, never its geometry, so the pass streams a fraction of the tile's bytes and stays bandwidth-light. Second, because the survivor count lands in an indirect-argument buffer, the CPU issues the same `drawIndirect` call every frame regardless of how many features survive — the command buffer is identical whether one feature or a million pass, so it can be recorded once and replayed, and the driver never stalls waiting for a count. That is the structural payoff over a CPU cull, which must rebuild an index buffer and resize the draw each frame before it can submit.

## Runnable reference implementation

<figure>
<svg viewBox="0 0 562 326" role="img" aria-labelledby="cull-classes-t cull-classes-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="cull-classes-t">The three outcomes of a frustum test across a tile grid</title>
  <desc id="cull-classes-d">A seven by five grid of vector tiles is classified against a viewport. Four tiles lie fully inside the frustum and are accepted whole, with no per-primitive test needed. Eight tiles straddle the frustum boundary and are marked partial, so their primitives must be tested individually. The remaining twenty-three tiles lie entirely outside and are rejected with a single bounding-box comparison each.</desc>
  <defs>
    <marker id="cull-classes-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="562" height="326" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">FRUSTUM TEST · TILE CLASSIFICATION</text>
  <rect x="24" y="46" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="68" y="46" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="112" y="46" width="44" height="44" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <rect x="156" y="46" width="44" height="44" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <rect x="200" y="46" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="244" y="46" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="288" y="46" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="24" y="90" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="68" y="90" width="44" height="44" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <rect x="112" y="90" width="44" height="44" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <rect x="156" y="90" width="44" height="44" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <rect x="200" y="90" width="44" height="44" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <rect x="244" y="90" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="288" y="90" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="24" y="134" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="68" y="134" width="44" height="44" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <rect x="112" y="134" width="44" height="44" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <rect x="156" y="134" width="44" height="44" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <rect x="200" y="134" width="44" height="44" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <rect x="244" y="134" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="288" y="134" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="24" y="178" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="68" y="178" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="112" y="178" width="44" height="44" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <rect x="156" y="178" width="44" height="44" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <rect x="200" y="178" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="244" y="178" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="288" y="178" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="24" y="222" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="68" y="222" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="112" y="222" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="156" y="222" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="200" y="222" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="244" y="222" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <rect x="288" y="222" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3"/>
  <text x="362" y="66" font-size="10.5" fill="currentColor" opacity="0.85">4 tiles accepted whole</text>
  <text x="362" y="88" font-size="10.5" fill="currentColor" opacity="0.85">8 tiles need per-primitive tests</text>
  <text x="362" y="110" font-size="10.5" fill="currentColor" opacity="0.85">23 tiles rejected outright</text>
  <text x="362" y="132" font-size="10.5" fill="currentColor" opacity="0.85">per-primitive work: 8 of 35 tiles</text>
  <rect x="24" y="287" width="11" height="11" rx="2" fill="var(--moss-soft)" stroke="var(--moss)"/>
  <text x="41" y="296" font-size="10" fill="currentColor" opacity="0.85">fully inside — accept whole</text>
  <rect x="197" y="287" width="11" height="11" rx="2" fill="var(--gold-soft)" stroke="var(--gold)"/>
  <text x="214" y="296" font-size="10" fill="currentColor" opacity="0.85">straddles — test primitives</text>
  <rect x="369" y="287" width="11" height="11" rx="2" fill="var(--None-soft)" stroke="var(--None)"/>
  <text x="386" y="296" font-size="10" fill="currentColor" opacity="0.85">outside — one comparison</text>
  <text x="24" y="316" font-size="10.5" fill="currentColor" opacity="0.78">Test at the tile level first — a two-level cull does an order of magnitude less work than a flat one.</text>
</svg>
<figcaption>The three-way classification is what makes culling cheap. Only the amber tiles pay for a per-primitive test; the green ones are accepted wholesale and the rest are dismissed by a single box comparison each.</figcaption>
</figure>

The `cull` kernel tests each feature's axis-aligned bounds against the viewport extent with a separating-axis test, and every survivor claims the next slot in the output buffer with `atomicAdd` on a shared cursor. That same cursor, after the pass, *is* the instance count — so a one-invocation `finalize` pass copies it into the indirect draw arguments. No prefix sum, no readback.

```wgsl
// ---- Cull pass: bounds test + atomic compaction ----
struct Feature {
    bounds: vec4<f32>,   // min_x, min_y, max_x, max_y in projected space
    payload: vec2<u32>,  // e.g. feature id + style index
};

@group(0) @binding(0) var<storage, read>       features: array<Feature>;
@group(0) @binding(1) var<storage, read_write> visible:  array<Feature>;      // dense survivors
@group(0) @binding(2) var<storage, read_write> counter:  atomic<u32>;         // shared cursor
@group(0) @binding(3) var<uniform>             view:     vec4<f32>;           // viewport extent

@compute @workgroup_size(256)
fn cull(@builtin(global_invocation_id) gid: vec3<u32>) {
    let i = gid.x;
    if (i >= arrayLength(&features)) { return; }          // guard the ragged tail
    let b = features[i].bounds;

    // Separating-axis overlap: the feature AABB is culled only if it lies
    // entirely off one side of the viewport AABB. Overlap keeps it.
    let separated = b.z < view.x || b.x > view.z ||
                    b.w < view.y || b.y > view.w;
    if (separated) { return; }                            // outside — do not emit

    let slot = atomicAdd(&counter, 1u);                   // claim next dense slot
    if (slot < arrayLength(&visible)) {                   // guard the output capacity
        visible[slot] = features[i];                      // pack survivor, order not preserved
    }
}

// ---- Finalize: turn the survivor count into indirect draw arguments ----
@group(0) @binding(0) var<storage, read>       counter:  u32;                 // final survivor total
@group(0) @binding(1) var<storage, read_write> drawArgs: array<u32>;          // 4 x u32

const VERTS_PER_FEATURE: u32 = 6u;   // two triangles per instanced quad

@compute @workgroup_size(1)
fn finalize() {
    drawArgs[0] = VERTS_PER_FEATURE;                      // vertexCount
    drawArgs[1] = min(counter, arrayLength(&drawArgs));   // instanceCount (clamped to capacity)
    drawArgs[2] = 0u;                                     // firstVertex
    drawArgs[3] = 0u;                                     // firstInstance
}
```

The TypeScript driver clears the atomic counter to zero each frame (a stale cursor overcounts), records the cull and finalize passes, then draws with `drawIndirect` against the compacted buffer. The counter and the draw-arguments buffer are separate: the counter is a plain `atomic<u32>` written during the cull, and `finalize` copies it into the `INDIRECT`-usage argument buffer the render pass consumes.

```typescript
function cullAndDraw(
  device: GPUDevice,
  ctx: GPUCanvasContext,
  view: Float32Array,               // [min_x, min_y, max_x, max_y]
  buffers: { counter: GPUBuffer; viewUbo: GPUBuffer; drawArgs: GPUBuffer },
  cull: { pipeline: GPUComputePipeline; bind: GPUBindGroup },
  finalize: { pipeline: GPUComputePipeline; bind: GPUBindGroup },
  render: { pipeline: GPURenderPipeline; bind: GPUBindGroup },
  featureCount: number,
): void {
  device.queue.writeBuffer(buffers.viewUbo, 0, view);

  const enc = device.createCommandEncoder();
  enc.clearBuffer(buffers.counter);                       // reset cursor; stale count overdraws

  const c = enc.beginComputePass();
  c.setPipeline(cull.pipeline);
  c.setBindGroup(0, cull.bind);
  c.dispatchWorkgroups(Math.ceil(featureCount / 256));
  c.end();

  const f = enc.beginComputePass();
  f.setPipeline(finalize.pipeline);
  f.setBindGroup(0, finalize.bind);
  f.dispatchWorkgroups(1);
  f.end();

  const r = enc.beginRenderPass({
    colorAttachments: [{
      view: ctx.getCurrentTexture().createView(),
      loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 1 },
    }],
  });
  r.setPipeline(render.pipeline);
  r.setBindGroup(0, render.bind);                         // binds `visible` as instance data
  r.drawIndirect(buffers.drawArgs, 0);                    // instance count read from VRAM
  r.end();

  device.queue.submit([enc.finish()]);                   // one submission: cull → finalize → draw
}
```

At the scale of a whole basemap — thousands of tiles, tens of millions of features — testing every feature every frame is still wasteful when most tiles are entirely off screen. The natural extension is coarse-to-fine: cull tile bounding boxes first, then run the per-feature `cull` only over the features of tiles that survived. The node ranges produced by [generating a quadtree on the GPU with WGSL](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/generating-a-quadtree-on-the-gpu-with-wgsl/) give exactly that hierarchy for free: a node's Morton prefix bounds a spatial cell, so the same separating-axis test applied to node cells prunes whole subtrees before a single feature is touched. The compute pass shown here becomes the leaf level of that traversal, and the atomic counter still gathers the final survivors into one dense buffer for a single indirect draw.

## Parameter reference

<figure>
<svg viewBox="0 0 868 268" role="img" aria-labelledby="cull-cost-t cull-cost-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="cull-cost-t">What two-level culling removes from the primitive test</title>
  <desc id="cull-cost-d">A bar chart of primitive tests performed per frame for a scene of 35 tiles holding 12000 primitives each. A flat cull tests all 420000 primitives against the frustum. A two-level cull performs 35 tile-level box tests, then tests only the 96000 primitives inside the eight straddling tiles, because the four fully-inside tiles are accepted whole and the twenty-three outside tiles are rejected whole.</desc>
  <defs>
    <marker id="cull-cost-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="868" height="268" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">PRIMITIVE TESTS PER FRAME · THOUSANDS</text>
  <rect x="138.0" y="58" width="597.3" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="24" y="76" font-size="11.5" font-weight="700" fill="currentColor">Flat cull</text>
  <text x="745" y="83" font-size="11" fill="currentColor" opacity="0.9">420 K tests</text>
  <rect x="138.0" y="126" width="136.5" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="144" font-size="11.5" font-weight="700" fill="currentColor">Two-level cull</text>
  <text x="285" y="151" font-size="11" fill="currentColor" opacity="0.9">96 K tests + 35 box tests</text>
  <line x1="138" y1="188" x2="778" y2="188" stroke="currentColor" stroke-width="1.2" opacity="0.5"/>
  <text x="138" y="206" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">0</text>
  <text x="351" y="206" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">150</text>
  <text x="565" y="206" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">300</text>
  <text x="778" y="206" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">450 K</text>
  <rect x="138" y="227" width="11" height="11" rx="2" fill="var(--coral-soft)" stroke="var(--coral)"/>
  <text x="155" y="236" font-size="10" fill="currentColor" opacity="0.85">per-primitive tests</text>
  <rect x="273" y="227" width="11" height="11" rx="2" fill="var(--moss-soft)" stroke="var(--moss)"/>
  <text x="290" y="236" font-size="10" fill="currentColor" opacity="0.85">after tile classification</text>
  <text x="24" y="262" font-size="10.5" fill="currentColor" opacity="0.78">The four fully-inside tiles are the real saving — accepting a tile whole skips its primitives entirely.</text>
</svg>
<figcaption>Thirty-five cheap box tests remove seventy-seven percent of the expensive ones. The ratio improves as the viewport gets smaller relative to the dataset, which is exactly the case that matters when a user zooms in.</figcaption>
</figure>

Every tunable value in the implementation above. These tables scroll horizontally on narrow viewports.

| Parameter | Typical value | Guidance |
| --- | --- | --- |
| `visible` capacity | worst-case feature count | The atomic cursor is guarded against overflow; size the output to the densest tile so a full-viewport frame never drops survivors. |
| `@workgroup_size` | 256 | Multiple of warp/wavefront width. The cull is bandwidth-bound, so larger groups rarely help. |
| `Feature` stride | 32 bytes | `vec4<f32>` bounds (16 B) + `vec2<u32>` payload (8 B) + 8 B pad to 16-byte alignment. Match the TypeScript layout exactly. |
| `view` extent | frame uniform | The current viewport AABB in the same projected space as the bounds. Add a margin to pre-load features about to scroll in. |
| `drawArgs` usage | `STORAGE \| INDIRECT \| COPY_DST` | Missing `INDIRECT` fails `drawIndirect` validation. |
| `counter` usage | `STORAGE \| COPY_DST` | `COPY_DST` lets `clearBuffer` zero it each frame. |
| `VERTS_PER_FEATURE` | 6 | Two triangles per instanced quad; change with your instancing geometry. |

## Failure modes

<figure>
<svg viewBox="0 0 547 234" role="img" aria-labelledby="cull-fail-t cull-fail-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="cull-fail-t">Culling defects that only appear at the edges</title>
  <desc id="cull-fail-d">A table of three culling defects with cause and fix. Primitives popping in at the screen edge during a pan mean the frustum was tested without a margin, and the fix is to expand the test rectangle by the widest stroke or symbol on the layer. Large polygons vanishing when the camera is inside them mean only the vertices were tested, not the polygon extent, and the fix is to test the bounding box against the frustum rather than the points. A tile flickering between accepted and rejected means the tile bounds were computed in a different coordinate space from the frustum, and the fix is to compute both from the same view matrix.</desc>
  <defs>
    <marker id="cull-fail-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="547" height="234" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">CULLING DEFECT · CAUSE · FIX</text>
  <text x="256" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Cause</text>
  <text x="434" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Fix</text>
  <line x1="24" y1="70" x2="523" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">popping at the edge</text>
  <rect x="173" y="81" width="166" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="256" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">no margin on the test</text>
  <rect x="351" y="81" width="166" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="434" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">expand by stroke width</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">big polygons vanish</text>
  <rect x="173" y="123" width="166" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="256" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">vertices tested, not extent</text>
  <rect x="351" y="123" width="166" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="434" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">test the bounding box</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">a tile flickers</text>
  <rect x="173" y="165" width="166" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="256" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">mismatched coordinate space</text>
  <rect x="351" y="165" width="166" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="434" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">one view matrix for both</text>
  <text x="24" y="224" font-size="10.5" fill="currentColor" opacity="0.78">The margin has to cover half the stroke width plus any symbol anchored off-centre.</text>
</svg>
<figcaption>All three are invisible on a static screenshot and obvious in motion, which is why culling changes need to be reviewed by panning and zooming rather than by comparing frames.</figcaption>
</figure>

- **Overdraw from a stale counter.** Skipping `clearBuffer` on the atomic cursor leaves last frame's total, so the cursor starts high and the instance count grows every frame until it saturates. Detection: instance count climbs monotonically on a static view. Fix: zero the counter before every cull pass.
- **Dropped survivors past capacity.** If a full-viewport frame has more survivors than the `visible` buffer holds, the `slot < arrayLength(&visible)` guard silently discards the overflow. Detection: features vanish only when the whole tile is on screen. Fix: size `visible` to the worst-case feature count, not the average.
- **`GPUValidationError` — indirect buffer usage.** Binding `drawArgs` to `drawIndirect` without `GPUBufferUsage.INDIRECT` fails validation at draw time. Detection: synchronous error at `drawIndirect`. Fix: create `drawArgs` with `STORAGE | INDIRECT | COPY_DST`.
- **Features cull one frame late.** Writing the `view` uniform after recording the cull pass, or reusing a previous frame's extent, lags visibility by a frame and pops features at the viewport edge. Detection: a strip of missing features trails the pan direction. Fix: `writeBuffer` the current extent before `beginComputePass`, and add an extent margin to pre-load.

It is worth stating the invariant this pass has to preserve: a primitive that would have been visible must never be culled, while a primitive that is culled and should not have been is merely wasted work. Because the test is asymmetric in cost, every margin and every rounding decision in the code below errs towards keeping geometry rather than dropping it.

## Backend / Python interop note

Culling only reads bounds, so the server can ship a compact `vec4<f32>` bounds array plus a payload table, deferring the full geometry until a feature survives — the cull runs over 16 bytes per feature instead of the whole polygon. Precompute each feature's axis-aligned bounds server-side in the same projected space the client uses (Web Mercator metres or normalized tile space), because a bounds box computed in degrees will not overlap a viewport expressed in metres and every feature culls. The indirect-draw hand-off that consumes the compacted `visible` buffer in a deck.gl layer is covered in [indirect draw calls for deck.gl instanced layers](https://www.spatialvisualization.org/framework-integration-backend-synchronization/deckgl-layer-integration-with-webgpu/indirect-draw-calls-for-deckgl-instanced-layers/).

## Related

- [WGSL Spatial Algorithms on the GPU](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/) — the compaction skeleton this atomic-counter cull specializes.
- [Point-Cloud LOD Compaction with Stream Compaction](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/point-cloud-lod-compaction-with-stream-compaction/) — the order-preserving prefix-sum alternative to this atomic-counter compaction.
- [Geometry Filtering with WGSL Compute Shaders](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/) — predicate filtering that composes with the viewport test here.
- [Finding Render Pass Bottlenecks with GPU Timestamps](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/frame-profiling-with-timestamp-queries/finding-render-pass-bottlenecks-with-gpu-timestamps/) — confirming the cull, not the draw, is where a frame spends its time.

Up: [WGSL Spatial Algorithms on the GPU](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/wgsl-spatial-algorithms-on-the-gpu/)
