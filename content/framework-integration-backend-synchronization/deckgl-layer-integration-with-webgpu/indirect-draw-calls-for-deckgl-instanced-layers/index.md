---
title: "Indirect Draw Calls for deck.gl Instanced Layers"
description: "Drive deck.gl instanced layers from a GPU-populated indirect buffer: a compute pass culls and writes drawIndexedIndirect args with no per-frame re-upload."
slug: indirect-draw-calls-for-deckgl-instanced-layers
type: article
breadcrumb: "Indirect Draw Calls for Instanced Layers"
datePublished: 2026-07-14
dateModified: 2026-07-14
---

# Indirect Draw Calls for deck.gl Instanced Layers

The exact sub-problem here is the per-frame attribute round-trip that deck.gl's instanced layers perform when the visible set changes. A `ScatterplotLayer` or `IconLayer` rendering millions of instances re-derives its instance count and re-packs its per-instance attributes on the CPU whenever the viewport moves, then re-uploads the changed ranges before issuing a `draw(vertexCount, instanceCount)`. During a continuous zoom or rotate that recomputation runs every frame: the CPU walks the feature array, tests each instance against the viewport, compacts the survivors into a fresh typed array, and pays a `writeBuffer` for the whole instance block — tens of megabytes for a dense point cloud — all before the GPU draws a single pixel. The instance *count* passed to `draw()` is a CPU-side number, so the GPU cannot begin until the CPU has finished culling. That serialization is the stall you see as a frame-time spike on the first frame of every interaction, and it scales with instance count, not with how many instances actually survive the cull.

An indirect draw breaks the round-trip by moving the count into GPU memory. Instead of `draw(count)` with a CPU-computed count, you call `drawIndexedIndirect(buffer, offset)`, and the GPU reads the draw arguments — index count, instance count, and offsets — directly from a `GPUBuffer`. A compute pass populates that buffer: it culls the candidate instances, compacts the survivors' ids with an `atomicAdd` cursor, and writes the surviving instance count into the args buffer's second field. The CPU never learns the count, never re-packs attributes, and never uploads per-instance data after the initial load — it only updates a 16-byte viewport uniform. This page applies the compute-preprocessing pattern from the parent [deck.gl layer integration with WebGPU](https://www.spatialvisualization.org/framework-integration-backend-synchronization/deckgl-layer-integration-with-webgpu/) reference specifically to the draw call itself, turning a CPU-gated instanced draw into a fully GPU-driven one. It assumes the [compute versus render pipeline](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) distinction and the persistent-buffer discipline that layer already established.

## Runnable reference implementation

<figure>
<svg viewBox="0 0 813 168" role="img" aria-labelledby="dgi-indirect-t dgi-indirect-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="dgi-indirect-t">The five u32 values an indirect draw buffer holds</title>
  <desc id="dgi-indirect-d">A byte strip of twenty bytes divided into five four-byte slots, which is the exact layout drawIndirect expects. The first slot is the vertex count per instance. The second is the instance count, and this is the value a compute pass writes so the CPU never has to learn how many instances survived culling. The third is the first vertex offset and the fourth the first instance offset, both normally zero. A fifth slot is shown greyed because drawIndexedIndirect adds a base-vertex field, so the two variants have different strides.</desc>
  <defs>
    <marker id="dgi-indirect-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="813" height="168" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">SLOT</text>
  <text x="137" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">0</text>
  <text x="267" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">1</text>
  <text x="397" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">2</text>
  <text x="527" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">3</text>
  <text x="657" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">4</text>
  <text x="787" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">5</text>
  <rect x="137" y="62" width="130" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="202" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">vertexCount</text>
  <rect x="267" y="62" width="130" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="332" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">instanceCount</text>
  <rect x="397" y="62" width="130" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="462" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">firstVertex</text>
  <rect x="527" y="62" width="130" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="592" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">firstInstance</text>
  <rect x="657" y="62" width="130" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="722" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">indexed only</text>
  <text x="24" y="80" font-size="12" font-weight="700" fill="currentColor">drawIndirect</text>
  <text x="24" y="97" font-size="10.5" fill="currentColor" opacity="0.8">16 B · 4 values</text>
  <text x="137" y="138" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">the compute pass writes slot 2 — the CPU never learns the survivor count</text>
  <text x="24" y="156" font-size="10.5" fill="currentColor" opacity="0.75">drawIndexedIndirect uses a five-value, 20-byte layout — the strides differ, so the offsets do too.</text>
</svg>
<figcaption>Only the second slot is interesting. Everything else is constant for the life of the layer, which means the compute pass writes four bytes at a fixed offset and the draw call picks the number up on the GPU with no round trip at all.</figcaption>
</figure>

The indirect args buffer holds the five `u32` fields `drawIndexedIndirect` expects — `indexCount`, `instanceCount`, `firstIndex`, `baseVertex`, `firstInstance` — in a 20-byte block. The four constant fields are seeded once at layer setup; only `instanceCount` changes per frame, and it is reset to zero on the CPU (a single 4-byte `writeBuffer` at offset 4) and then incremented on the GPU by the cull pass. The per-instance centers are uploaded exactly once. The buffer carries three usages at the same time: `INDIRECT` so the render pass can read draw args from it, `STORAGE` so the compute pass can write into it, and `COPY_DST` so the CPU can seed constants and reset the count.

```typescript
// indirect-instances.ts — GPU-driven instanced draw for a deck.gl custom layer.
// drawIndexedIndirect args: [indexCount, instanceCount, firstIndex, baseVertex, firstInstance]
const INDIRECT_ARGS_SIZE = 5 * 4;        // 20 bytes, five u32
const INSTANCE_COUNT_OFFSET = 4;         // the second u32
const RESET_ZERO = new Uint32Array([0]); // reused reset payload, no per-frame alloc

interface IndirectResources {
  centerBuffer: GPUBuffer;    // per-instance vec2<f32> positions, uploaded ONCE
  visibleBuffer: GPUBuffer;   // compacted surviving instance ids, written by compute
  indirectBuffer: GPUBuffer;  // drawIndexedIndirect args, INDIRECT | STORAGE | COPY_DST
  viewportBuffer: GPUBuffer;  // uniform: the cull extent, the only per-frame CPU write
}

function createIndirectResources(
  device: GPUDevice,
  centers: Float32Array,      // packed vec2<f32>, one entry per candidate instance
  indicesPerInstance: number, // index count of the shared instance mesh
): IndirectResources {
  const instanceCount = centers.length / 2;

  const centerBuffer = device.createBuffer({
    label: "instance-centers",
    size: centers.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(centerBuffer, 0, centers);   // uploaded once, never per frame

  const visibleBuffer = device.createBuffer({
    label: "visible-instance-ids",
    size: instanceCount * 4,                             // worst case: all survive
    usage: GPUBufferUsage.STORAGE,
  });

  const indirectBuffer = device.createBuffer({
    label: "draw-args",
    size: INDIRECT_ARGS_SIZE,
    usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  // Seed constants once. instanceCount starts at 0; the cull pass fills it in.
  device.queue.writeBuffer(indirectBuffer, 0, new Uint32Array([
    indicesPerInstance, 0, 0, 0, 0,
  ]));

  const viewportBuffer = device.createBuffer({
    label: "cull-viewport",
    size: 16,                                            // vec2 min + vec2 max
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  return { centerBuffer, visibleBuffer, indirectBuffer, viewportBuffer };
}
```

The per-frame path updates only the viewport uniform and the instance-count reset, then encodes the cull compute pass and the indirect render pass into one command buffer. Queue operations are ordered, so the reset `writeBuffer` is guaranteed to land before the compute pass reads the args buffer, and the compute pass's writes are visible to the render pass within the same submission.

```typescript
function drawIndirectInstances(
  device: GPUDevice,
  res: IndirectResources,
  cull: { pipeline: GPUComputePipeline; bindGroup: GPUBindGroup },
  render: { pipeline: GPURenderPipeline; bindGroup: GPUBindGroup; indexBuffer: GPUBuffer },
  colorView: GPUTextureView,
  instanceCapacity: number,
  viewportExtent: Float32Array,   // [minX, minY, maxX, maxY] in projected space
): void {
  // The only per-frame CPU uploads: 16-byte extent + a 4-byte count reset.
  device.queue.writeBuffer(res.viewportBuffer, 0, viewportExtent);
  device.queue.writeBuffer(res.indirectBuffer, INSTANCE_COUNT_OFFSET, RESET_ZERO);

  const encoder = device.createCommandEncoder({ label: "indirect-frame" });

  // Compute: cull, compact ids into visibleBuffer, write instanceCount into the args.
  const pass = encoder.beginComputePass();
  pass.setPipeline(cull.pipeline);
  pass.setBindGroup(0, cull.bindGroup);
  pass.dispatchWorkgroups(Math.ceil(instanceCapacity / 64));
  pass.end();

  // Render: the GPU reads instanceCount straight from the buffer — no CPU readback.
  const rp = encoder.beginRenderPass({
    colorAttachments: [{
      view: colorView, loadOp: "clear", storeOp: "store",
      clearValue: { r: 0, g: 0, b: 0, a: 0 },
    }],
  });
  rp.setPipeline(render.pipeline);
  rp.setBindGroup(0, render.bindGroup);
  rp.setIndexBuffer(render.indexBuffer, "uint32");
  rp.drawIndexedIndirect(res.indirectBuffer, 0);   // draw args sourced from GPU memory
  rp.end();

  device.queue.submit([encoder.finish()]);
}
```

The compute kernel is what makes the count authoritative. It tests each candidate center against the viewport extent, and for every survivor claims a slot with `atomicAdd` on the args buffer's `instance_count` field — the same atomic value doubles as the compaction cursor into `visible`. Declaring the args as a struct with an `atomic<u32>` in the `instanceCount` slot lets the render pass read the identical bytes as plain draw arguments; the atomic qualifier only governs how the compute pass writes them.

```wgsl
// cull.wgsl — populate the indirect args buffer and compact visible instances.
struct DrawArgs {
  index_count:    u32,           // constant, seeded by the CPU once
  instance_count: atomic<u32>,   // reset to 0 each frame, incremented here
  first_index:    u32,
  base_vertex:    i32,
  first_instance: u32,
};

struct Viewport { min: vec2<f32>, max: vec2<f32> };

@group(0) @binding(0) var<storage, read>       centers: array<vec2<f32>>; // candidates
@group(0) @binding(1) var<storage, read_write> visible: array<u32>;       // compacted ids
@group(0) @binding(2) var<storage, read_write> args:    DrawArgs;         // shared with the draw
@group(0) @binding(3) var<uniform>             view:    Viewport;

@compute @workgroup_size(64)
fn cull(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= arrayLength(&centers)) { return; }   // guard the ragged final workgroup

  let p = centers[i];
  // Viewport rejection in projected space; survivors contribute one instance.
  if (p.x < view.min.x || p.x > view.max.x ||
      p.y < view.min.y || p.y > view.max.y) {
    return;
  }
  // Claim a draw slot. instance_count is both the draw count and the write cursor.
  let slot = atomicAdd(&args.instance_count, 1u);
  visible[slot] = i;             // the vertex shader reads this to fetch attributes
}
```

The instance vertex shader indexes `visible[instance_index]` to recover the original instance id, then reads `centerBuffer` at that id — so the compacted survivor list drives attribute fetch entirely on the GPU. Because `firstInstance` stays zero, no optional feature is required; a non-zero `firstInstance` in an indirect draw needs the `"indirect-first-instance"` feature negotiated at [device initialization for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/). The full bind-group wiring that joins the compute output to the render pass — matching `@binding` indices to deck.gl's attribute slots so the framework does not force a recompile — is the subject of [binding WebGPU render passes to deck.gl custom layers](https://www.spatialvisualization.org/framework-integration-backend-synchronization/deckgl-layer-integration-with-webgpu/binding-webgpu-render-passes-to-deckgl-custom-layers/).

<figure class="diagram">
<svg viewBox="0 0 900 300" role="img" aria-labelledby="idi-t idi-d" xmlns="http://www.w3.org/2000/svg" style="max-width:900px;margin:1.5rem auto;display:block;font-family:inherit">
  <title id="idi-t">CPU-gated instanced draw versus a GPU-driven indirect draw</title>
  <desc id="idi-d">Top row, the CPU-gated path: each frame the CPU culls the instances, compacts the survivors, re-uploads the whole instance attribute block with writeBuffer, computes an instance count, and only then issues draw with that count, so the GPU waits on the CPU. Bottom row, the indirect path: the CPU writes only a 16-byte viewport uniform and resets a 4-byte count, then a GPU compute pass culls, compacts, and writes the instance count into an indirect args buffer, which the render pass reads directly through drawIndexedIndirect with no CPU readback and no per-frame attribute upload. The indirect path removes the megabyte-scale re-upload and the CPU-to-GPU serialization.</desc>
  <defs>
    <marker id="idi-arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="900" height="300" fill="var(--canvas,#fbf8f2)"/>
  <!-- CPU-gated row -->
  <text x="30" y="34" font-size="12.5" font-weight="600" fill="currentColor">CPU-gated draw — attribute re-upload every frame</text>
  <g font-size="10" text-anchor="middle">
    <rect x="30"  y="46" width="150" height="42" rx="7" fill="var(--coral,#e0644d)" fill-opacity="0.12" stroke="var(--coral,#e0644d)" stroke-width="1.4"/><text x="105" y="66" fill="currentColor">CPU cull + compact</text><text x="105" y="80" fill="currentColor" opacity="0.7">walk all instances</text>
    <rect x="205" y="46" width="150" height="42" rx="7" fill="var(--coral,#e0644d)" fill-opacity="0.12" stroke="var(--coral,#e0644d)" stroke-width="1.4"/><text x="280" y="66" fill="currentColor">writeBuffer</text><text x="280" y="80" fill="currentColor" opacity="0.7">MB of attributes</text>
    <rect x="380" y="46" width="130" height="42" rx="7" fill="var(--coral,#e0644d)" fill-opacity="0.12" stroke="var(--coral,#e0644d)" stroke-width="1.4"/><text x="445" y="66" fill="currentColor">count = N</text><text x="445" y="80" fill="currentColor" opacity="0.7">CPU number</text>
    <rect x="535" y="46" width="150" height="42" rx="7" fill="var(--teal,#156a73)" fill-opacity="0.14" stroke="var(--teal,#156a73)" stroke-width="1.4"/><text x="610" y="66" fill="currentColor">GPU draw(N)</text><text x="610" y="80" fill="currentColor" opacity="0.7">waits on CPU</text>
  </g>
  <g stroke="currentColor" stroke-width="1.4" marker-end="url(#idi-arr)">
    <line x1="180" y1="67" x2="203" y2="67"/><line x1="355" y1="67" x2="378" y2="67"/><line x1="510" y1="67" x2="533" y2="67"/>
  </g>
  <text x="715" y="70" font-size="11" font-weight="600" fill="var(--coral,#e0644d)">serialized</text>
  <!-- divider -->
  <line x1="30" y1="120" x2="870" y2="120" stroke="currentColor" stroke-width="1" stroke-dasharray="3 4" opacity="0.4"/>
  <!-- indirect row -->
  <text x="30" y="152" font-size="12.5" font-weight="600" fill="currentColor">GPU-driven indirect draw — no per-frame attribute upload</text>
  <g font-size="10" text-anchor="middle">
    <rect x="30"  y="164" width="150" height="42" rx="7" fill="var(--gold,#d99b27)" fill-opacity="0.14" stroke="var(--gold,#d99b27)" stroke-width="1.4"/><text x="105" y="184" fill="currentColor">CPU: viewport 16 B</text><text x="105" y="198" fill="currentColor" opacity="0.7">+ reset count 4 B</text>
    <rect x="205" y="164" width="170" height="42" rx="7" fill="var(--violet,#6a4a9c)" fill-opacity="0.14" stroke="var(--violet,#6a4a9c)" stroke-width="1.4"/><text x="290" y="184" fill="currentColor">GPU compute cull</text><text x="290" y="198" fill="currentColor" opacity="0.7">atomicAdd → count</text>
    <rect x="400" y="164" width="150" height="42" rx="7" fill="var(--bg-tint,#eef4f4)" stroke="currentColor" stroke-width="1.4"/><text x="475" y="184" fill="currentColor">indirect args buffer</text><text x="475" y="198" fill="currentColor" opacity="0.7">instanceCount</text>
    <rect x="575" y="164" width="180" height="42" rx="7" fill="var(--teal,#156a73)" fill-opacity="0.14" stroke="var(--teal,#156a73)" stroke-width="1.4"/><text x="665" y="184" fill="currentColor">drawIndexedIndirect</text><text x="665" y="198" fill="currentColor" opacity="0.7">reads args, no readback</text>
  </g>
  <g stroke="currentColor" stroke-width="1.4" marker-end="url(#idi-arr)">
    <line x1="180" y1="185" x2="203" y2="185"/><line x1="375" y1="185" x2="398" y2="185"/><line x1="550" y1="185" x2="573" y2="185"/>
  </g>
  <text x="790" y="188" font-size="11" font-weight="600" fill="var(--teal-deep,#0c4951)">GPU-driven</text>
  <text x="450" y="250" text-anchor="middle" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">The instance count lives in GPU memory, so the render pass never waits on a CPU cull and the attribute block is uploaded once.</text>
</svg>
<figcaption>Moving the instance count into an indirect buffer written by a compute pass removes both the per-frame attribute re-upload and the CPU-to-GPU serialization of the count.</figcaption>
</figure>

## Parameter reference

<figure>
<svg viewBox="0 0 541 234" role="img" aria-labelledby="dgi-fail-t dgi-fail-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="dgi-fail-t">Indirect draw failures and what they look like</title>
  <desc id="dgi-fail-d">A table of three indirect-draw failures with cause and fix. Nothing rendering at all usually means the instance count slot was never written this frame, so it still holds zero, and the fix is to zero and rewrite it in the same encoder. Rendering the previous frame’s instance count means the compute pass that writes it was recorded after the draw, and the fix is to record it before the render pass. A validation error naming the indirect buffer means it lacks INDIRECT usage or the offset is not four-byte aligned, and the fix is in the buffer descriptor.</desc>
  <defs>
    <marker id="dgi-fail-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="541" height="234" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">INDIRECT DRAW · SYMPTOM · FIX</text>
  <text x="247" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Cause</text>
  <text x="419" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Fix</text>
  <line x1="24" y1="70" x2="505" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">nothing renders</text>
  <rect x="167" y="81" width="160" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="247" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">instance count still zero</text>
  <rect x="339" y="81" width="160" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="419" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">write it every frame</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">last frame’s count</text>
  <rect x="167" y="123" width="160" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="247" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">compute recorded after draw</text>
  <rect x="339" y="123" width="160" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="419" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">record compute first</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">validation error</text>
  <rect x="167" y="165" width="160" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="247" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">missing INDIRECT usage</text>
  <rect x="339" y="165" width="160" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="419" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">fix the descriptor</text>
  <text x="24" y="224" font-size="10.5" fill="currentColor" opacity="0.78">Initialise the buffer with a sane vertex count at creation so a missing write fails visibly, not silently.</text>
</svg>
<figcaption>The first row catches almost everyone once: an indirect buffer created and never written is a legal buffer full of zeros, and a draw of zero instances is a legal draw that renders nothing and reports no error.</figcaption>
</figure>

Every structural value in the implementation above, with guidance for instanced spatial layers. These tables scroll horizontally on narrow viewports.

| Parameter / field | Value | Guidance |
| --- | --- | --- |
| `INDIRECT_ARGS_SIZE` | 20 bytes | Five `u32` for `drawIndexedIndirect`. Non-indexed `drawIndirect` uses four `u32` (16 bytes): `[vertexCount, instanceCount, firstVertex, firstInstance]`. |
| `INSTANCE_COUNT_OFFSET` | 4 | Byte offset of the second field; the reset `writeBuffer` targets it. Must be a multiple of 4 (it is). |
| `indirectBuffer` usage | `INDIRECT \| STORAGE \| COPY_DST` | `INDIRECT` for the draw, `STORAGE` for the compute write, `COPY_DST` for the CPU seed and reset. Dropping any one raises a validation error. |
| `visibleBuffer` size | `instanceCount * 4` | Sized for the worst case where every candidate survives; a `u32` id per slot. |
| `@workgroup_size` | 64 | Cross-vendor default (NVIDIA warp 32, AMD/Intel wavefront 64). Dispatch `ceil(instanceCapacity / 64)`. |
| `firstInstance` | 0 | Keep zero to avoid needing the `"indirect-first-instance"` feature; set non-zero only after negotiating it at device request. |
| Indirect buffer offset | 0, multiple of 4 | `drawIndexedIndirect(buffer, offset)` requires a 4-byte-aligned offset; pack multiple draws at 20-byte strides for multi-draw. |
| Per-frame CPU uploads | 20 bytes total | 16-byte viewport uniform + 4-byte count reset. Everything else is resident. |

The reset of `instanceCount` before every compute pass is the constraint that bites first: omit it and the count accumulates across frames, so the second frame draws twice as many instances as survive, reading past the compacted region of `visibleBuffer` into stale ids. For the authoritative argument layout and alignment of `drawIndexedIndirect`, consult the [W3C WebGPU specification](https://www.w3.org/TR/webgpu/) and the [MDN GPURenderPassEncoder.drawIndexedIndirect reference](https://developer.mozilla.org/en-US/docs/Web/API/GPURenderPassEncoder/drawIndexedIndirect).

## Failure modes

- **Accumulating instance count.** The `instanceCount` field is never reset, so it grows each frame and the draw reads past the compacted survivors. Detection: instance count climbs every frame in a captured trace; ghost or duplicated instances appear and the frame slows steadily. Fix: `writeBuffer` a zero to `INSTANCE_COUNT_OFFSET` every frame before the compute pass, as the reference does; queue ordering guarantees it lands first.
- **Missing INDIRECT usage.** The args buffer is created with `STORAGE | COPY_DST` only, and `drawIndexedIndirect` throws at draw time. Detection: `GPUValidationError: indirect buffer usage ... does not contain INDIRECT`. Fix: OR in `GPUBufferUsage.INDIRECT`; the buffer legitimately needs all three usages simultaneously.
- **Under-sized visible buffer.** `visibleBuffer` is sized to an average survivor count rather than the worst case, and a zoomed-out frame where every instance survives overflows the `atomicAdd` cursor. Detection: intermittent `GPUValidationError` on out-of-bounds storage writes, or garbage instances only at low zoom. Fix: size `visibleBuffer` to the full candidate count; the compaction can never exceed it.
- **Race between reset and draw across submissions.** Splitting the reset, compute, and draw across separate `queue.submit()` calls lets a second frame's reset overtake the first frame's draw, which reads a zeroed count. Detection: instances flicker to nothing on fast interaction. Fix: encode the reset dependency, compute pass, and indirect draw so the count is written and consumed within one ordered submission, and gate cross-frame reuse on `queue.onSubmittedWorkDone()`. To confirm the compute cull actually fits the frame budget, measure it with timestamp queries as covered in [Performance Tuning & Profiling for WebGPU Spatial Pipelines](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/) and its [frame profiling with timestamp queries](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/frame-profiling-with-timestamp-queries/) guides.

## Related

- [deck.gl Layer Integration with WebGPU](https://www.spatialvisualization.org/framework-integration-backend-synchronization/deckgl-layer-integration-with-webgpu/) — the custom-layer lifecycle and compute-preprocessing pattern this draw path extends.
- [Binding WebGPU Render Passes to deck.gl Custom Layers](https://www.spatialvisualization.org/framework-integration-backend-synchronization/deckgl-layer-integration-with-webgpu/binding-webgpu-render-passes-to-deckgl-custom-layers/) — wiring the compute output and indirect buffer into deck.gl's render graph.
- [WebGPU Compute vs Render Pipeline Fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) — why the cull belongs in a compute pass feeding the draw.
- [Performance Tuning & Profiling for WebGPU Spatial Pipelines](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/) — measuring the frame-time win from removing the per-frame re-upload.

Up: [deck.gl Layer Integration with WebGPU](https://www.spatialvisualization.org/framework-integration-backend-synchronization/deckgl-layer-integration-with-webgpu/)
