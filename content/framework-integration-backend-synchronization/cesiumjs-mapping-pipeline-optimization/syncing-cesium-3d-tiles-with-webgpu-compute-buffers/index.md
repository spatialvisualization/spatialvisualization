---
title: "Syncing Cesium 3D Tiles with WebGPU Compute Buffers"
description: "Byte-exact interop between Cesium 3D Tiles and WebGPU compute buffers: 256-byte aligned staging, copyBufferToBuffer hydration, a WGSL LOD pass, and a Python packer."
slug: syncing-cesium-3d-tiles-with-webgpu-compute-buffers
type: article
breadcrumb: "Sync 3D Tiles with Compute Buffers"
datePublished: 2025-11-22
dateModified: 2026-06-26
---

# Syncing Cesium 3D Tiles with WebGPU Compute Buffers

The specific sub-problem here is the hand-off boundary: a Cesium 3D Tile arrives as a compressed binary blob (`b3dm`, `i3dm`, or `pnts`), and a WGSL compute pass needs to read its vertices as a correctly-strided storage buffer in the *same* animation frame, without a main-thread stall and without a read-after-write hazard against the previous frame's results. Get the staging-buffer alignment wrong and the second vertex onward folds into garbage; submit the copy and the dispatch in the wrong order and the compute pass reads last frame's bytes; forget the completion fence and you evict a tile on the CPU while the GPU is still transforming it. This page is the end-to-end contract for that hand-off — the buffer usage flags, the copy ordering, the WGSL LOD kernel, the queue-submission fence, and the Python packer that produces bytes the GPU can `memcpy` straight into a storage buffer. It is one stage of [CesiumJS mapping pipeline optimization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/cesiumjs-mapping-pipeline-optimization/), and it assumes you have already acquired a device per [WebGPU device initialization for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/).

<svg viewBox="0 0 920 520" role="img" aria-labelledby="sync-t sync-d" xmlns="http://www.w3.org/2000/svg" style="max-width:100%;height:auto;display:block;margin:1.5rem auto;font-family:inherit">
  <title id="sync-t">Per-frame hand-off from a Python tile packer to a WebGPU compute pass</title>
  <desc id="sync-d">A Python packer serialises Cesium tile vertices as little-endian vec4 f32 records and Zstd-compresses them, streaming the payload over HTTP/2 or WebSocket. On the browser the decoded bytes are written into a 256-byte-aligned MAP_WRITE staging buffer, copied via copyBufferToBuffer into a device-local STORAGE tile_vertices buffer of array vec4 f32. A WGSL compute pass at workgroup size 64, fed a transform uniform, reads tile_vertices and writes lod_indices into a double-buffered STORAGE output keyed on frame parity (lodA or lodB). The mandatory per-frame ordering is write transform, then copy, then dispatch, then submit, then fence on onSubmittedWorkDone before the CPU evicts the source tile.</desc>
  <defs>
    <marker id="sync-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="920" height="520" fill="var(--canvas,#fbf8f2)"/>
  <!-- server: Python packer -->
  <rect x="30" y="44" width="250" height="92" rx="12" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="2"/>
  <text x="155" y="72" text-anchor="middle" font-size="14" font-weight="700" fill="var(--ink)">Python tile packer</text>
  <text x="155" y="95" text-anchor="middle" font-size="12" fill="var(--ink)">struct.pack(&quot;&lt;f&quot;) &#8594; Zstd</text>
  <text x="155" y="116" text-anchor="middle" font-size="11.5" fill="var(--ink-soft)">vec4&lt;f32&gt; records, little-endian</text>
  <!-- transport arrow -->
  <line x1="280" y1="90" x2="395" y2="90" stroke="var(--teal-deep)" stroke-width="2" marker-end="url(#sync-arrow)"/>
  <text x="337" y="78" text-anchor="middle" font-size="11" fill="var(--ink-soft)">HTTP/2 ·</text>
  <text x="337" y="110" text-anchor="middle" font-size="11" fill="var(--ink-soft)">WebSocket</text>
  <!-- client container -->
  <rect x="395" y="30" width="500" height="178" rx="12" fill="none" stroke="var(--teal)" stroke-width="2" stroke-dasharray="5 4"/>
  <text x="412" y="50" font-size="12.5" font-weight="700" fill="var(--teal)">Browser — GPUDevice / GPUQueue</text>
  <!-- staging buffer -->
  <rect x="412" y="66" width="142" height="92" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="483" y="92" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Staging buffer</text>
  <text x="483" y="113" text-anchor="middle" font-size="11" fill="var(--ink)">MAP_WRITE | COPY_SRC</text>
  <text x="483" y="132" text-anchor="middle" font-size="11" fill="var(--ink-soft)">256-byte aligned</text>
  <!-- copy arrow -->
  <line x1="554" y1="112" x2="600" y2="112" stroke="currentColor" stroke-width="2" marker-end="url(#sync-arrow)"/>
  <text x="577" y="100" text-anchor="middle" font-size="9.5" fill="var(--ink-soft)">copyBuffer</text>
  <!-- storage buffer -->
  <rect x="600" y="66" width="142" height="92" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="671" y="92" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">tile_vertices</text>
  <text x="671" y="113" text-anchor="middle" font-size="11" fill="var(--ink)">STORAGE | COPY_DST</text>
  <text x="671" y="132" text-anchor="middle" font-size="11" fill="var(--ink-soft)">array&lt;vec4&lt;f32&gt;&gt;</text>
  <!-- storage -> compute (down + across) -->
  <path d="M742 112 L766 112 L766 270 L150 270 L150 296" fill="none" stroke="currentColor" stroke-width="2" marker-end="url(#sync-arrow)"/>
  <text x="500" y="262" text-anchor="middle" font-size="11" fill="var(--ink-soft)">device-local read each frame</text>
  <!-- transform uniform -->
  <rect x="300" y="300" width="150" height="56" rx="10" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="2"/>
  <text x="375" y="324" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">transform UBO</text>
  <text x="375" y="343" text-anchor="middle" font-size="11" fill="var(--ink-soft)">mat4x4&lt;f32&gt; uniform</text>
  <!-- compute pass -->
  <rect x="40" y="296" width="220" height="120" rx="12" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="150" y="324" text-anchor="middle" font-size="13.5" font-weight="700" fill="var(--ink)">WGSL compute pass</text>
  <text x="150" y="346" text-anchor="middle" font-size="11.5" fill="var(--ink)">@workgroup_size(64)</text>
  <text x="150" y="366" text-anchor="middle" font-size="11.5" fill="var(--ink)">ceil(V / 64) dispatches</text>
  <text x="150" y="396" text-anchor="middle" font-size="11" fill="var(--ink-soft)">arrayLength guard on the tail</text>
  <!-- UBO -> compute -->
  <line x1="300" y1="338" x2="264" y2="350" stroke="currentColor" stroke-width="1.5" marker-end="url(#sync-arrow)"/>
  <!-- compute -> double buffer -->
  <line x1="260" y1="400" x2="462" y2="400" stroke="currentColor" stroke-width="2" marker-end="url(#sync-arrow)"/>
  <text x="361" y="392" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">lod_indices</text>
  <!-- double-buffered output -->
  <rect x="470" y="296" width="180" height="120" rx="12" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="560" y="320" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Double-buffered output</text>
  <rect x="486" y="334" width="148" height="30" rx="6" fill="var(--bg-elev)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="560" y="354" text-anchor="middle" font-size="11.5" fill="var(--ink)">lodA — even frames</text>
  <rect x="486" y="372" width="148" height="30" rx="6" fill="var(--bg-elev)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="560" y="392" text-anchor="middle" font-size="11.5" fill="var(--ink)">lodB — odd frames</text>
  <!-- fence -->
  <rect x="690" y="320" width="190" height="72" rx="12" fill="none" stroke="var(--teal-deep)" stroke-width="2"/>
  <text x="785" y="346" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--teal-deep)">queue.submit + fence</text>
  <text x="785" y="367" text-anchor="middle" font-size="11" fill="var(--ink)">onSubmittedWorkDone()</text>
  <text x="785" y="384" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">gate before tile eviction</text>
  <line x1="650" y1="356" x2="690" y2="356" stroke="currentColor" stroke-width="2" marker-end="url(#sync-arrow)"/>
  <!-- per-frame ordering strip -->
  <text x="40" y="456" font-size="12" font-weight="700" fill="var(--teal)">Per-frame ordering (must hold):</text>
  <g font-size="11.5" font-weight="700">
    <rect x="40" y="470" width="120" height="34" rx="17" fill="var(--bg-soft)" stroke="var(--violet)" stroke-width="1.5"/>
    <text x="100" y="492" text-anchor="middle" fill="var(--ink)">1 · write</text>
    <rect x="200" y="470" width="120" height="34" rx="17" fill="var(--bg-soft)" stroke="var(--violet)" stroke-width="1.5"/>
    <text x="260" y="492" text-anchor="middle" fill="var(--ink)">2 · copy</text>
    <rect x="360" y="470" width="130" height="34" rx="17" fill="var(--bg-soft)" stroke="var(--coral)" stroke-width="1.5"/>
    <text x="425" y="492" text-anchor="middle" fill="var(--ink)">3 · dispatch</text>
    <rect x="530" y="470" width="120" height="34" rx="17" fill="var(--bg-soft)" stroke="var(--moss)" stroke-width="1.5"/>
    <text x="590" y="492" text-anchor="middle" fill="var(--ink)">4 · submit</text>
    <rect x="690" y="470" width="120" height="34" rx="17" fill="var(--bg-soft)" stroke="var(--teal-deep)" stroke-width="1.5"/>
    <text x="750" y="492" text-anchor="middle" fill="var(--ink)">5 · fence</text>
  </g>
  <g stroke="currentColor" stroke-width="1.5" marker-end="url(#sync-arrow)">
    <line x1="160" y1="487" x2="198" y2="487"/>
    <line x1="320" y1="487" x2="358" y2="487"/>
    <line x1="490" y1="487" x2="528" y2="487"/>
    <line x1="650" y1="487" x2="688" y2="487"/>
  </g>
</svg>

## Runnable reference implementation

The flow below is the whole hand-off for a single tile within one frame: stage the decoded payload, copy it into device-local storage, dispatch the LOD-selection kernel against a [compute pipeline](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/), then fence completion before the CPU touches the tile again. Every byte-offset choice is driven by WebGPU's [memory alignment rules for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/).

```typescript
// Cesium tile payload, already decoded to interleaved vec4<f32> positions.
// Positions are promoted to vec4 (xyz + 1.0 in w) so each record is exactly
// 16 bytes — the vec3<f32> 12-vs-16 trap is removed before it reaches the GPU.
const ALIGN = 256; // copyBufferToBuffer offset/size granularity
const align256 = (n: number): number => Math.ceil(n / ALIGN) * ALIGN;

interface TileBuffers {
  storage: GPUBuffer;   // device-local compute input
  lodA: GPUBuffer;      // double-buffered output (even frames)
  lodB: GPUBuffer;      // double-buffered output (odd frames)
  vertexCount: number;
}

function uploadTile(device: GPUDevice, payload: ArrayBuffer): GPUBuffer {
  // Staging buffer: CPU-writable, copy source only. Size rounded to 256 so the
  // subsequent copyBufferToBuffer size is legal on every adapter.
  const staging = device.createBuffer({
    size: align256(payload.byteLength),
    usage: GPUBufferUsage.MAP_WRITE | GPUBufferUsage.COPY_SRC,
    mappedAtCreation: true,
  });
  new Uint8Array(staging.getMappedRange()).set(new Uint8Array(payload));
  staging.unmap();

  // Device-local storage: the compute pass reads this, never the staging buffer.
  const storage = device.createBuffer({
    size: align256(payload.byteLength),
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });

  const enc = device.createCommandEncoder();
  enc.copyBufferToBuffer(staging, 0, storage, 0, storage.size);
  device.queue.submit([enc.finish()]);
  staging.destroy(); // freed once the copy is enqueued; queue retains the data
  return storage;
}

// Per-frame: write transform -> dispatch LOD pass -> fence before eviction.
async function syncFrame(
  device: GPUDevice,
  pipeline: GPUComputePipeline,
  tiles: TileBuffers,
  transform: Float32Array, // 16 f32, column-major mat4x4
  frameParity: number,
): Promise<GPUBuffer> {
  const lodOut = frameParity % 2 === 0 ? tiles.lodA : tiles.lodB;

  // Uniform write MUST be submitted before the dispatch that reads it.
  device.queue.writeBuffer(transformUBO, 0, transform);

  const bindGroup = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: tiles.storage } },
      { binding: 1, resource: { buffer: lodOut } },
      { binding: 2, resource: { buffer: transformUBO } },
    ],
  });

  const enc = device.createCommandEncoder();
  const pass = enc.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, bindGroup);
  pass.dispatchWorkgroups(Math.ceil(tiles.vertexCount / 64));
  pass.end();
  device.queue.submit([enc.finish()]);

  // Fence: resolve only after the GPU has finished this submission, so the
  // caller can safely evict the source tile or recycle the staging slot.
  await device.queue.onSubmittedWorkDone();
  return lodOut;
}
```

The companion WGSL kernel reads the storage buffer as `array<vec4<f32>>`, transforms each position into the working frame, and writes a per-vertex LOD index. The explicit `arrayLength` guard is mandatory — WGSL does not clamp out-of-bounds storage reads, and a dispatch rounded up to a multiple of 64 always over-runs the real vertex count.

```wgsl
@group(0) @binding(0) var<storage, read>       tile_vertices: array<vec4<f32>>;
@group(0) @binding(1) var<storage, read_write> lod_indices:   array<u32>;
@group(0) @binding(2) var<uniform>             transform:     mat4x4<f32>;

fn select_lod(view_pos: vec4<f32>) -> u32 {
    let dist = length(view_pos.xyz);
    if (dist < 100.0)  { return 0u; } // near: full-resolution tile
    if (dist < 500.0)  { return 1u; } // mid:  decimated mesh
    return 2u;                         // far:  imposter / billboard
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    let i = gid.x;
    if (i >= arrayLength(&tile_vertices)) { return; } // guard the tail workgroup
    lod_indices[i] = select_lod(transform * tile_vertices[i]);
}
```

LOD distance bands are evaluated against the view-space position $\lVert M \cdot p \rVert_2$, and the dispatch count is $\lceil V / 64 \rceil$ workgroups for $V$ vertices at a `@workgroup_size` of 64.

## Parameter and configuration reference

<figure>
<svg viewBox="0 0 556 525" role="img" aria-labelledby="cst-order-t cst-order-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="cst-order-t">The per-frame ordering the hand-off depends on</title>
  <desc id="cst-order-d">Five ordered operations inside one command encoder. First write the transform uniform, so the dispatch reads this frame’s camera. Second copy the newly decoded tile bytes from the staging buffer into the device-local storage buffer. Third dispatch the level-of-detail compute pass, which now reads both the fresh transform and the fresh vertices. Fourth submit the encoder. Fifth, and only after onSubmittedWorkDone resolves, allow the CPU to recycle the staging buffer and evict the source tile.</desc>
  <defs>
    <marker id="cst-order-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="556" height="525" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">PER-FRAME ORDER · ONE ENCODER</text>
  <circle cx="36" cy="78" r="12" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.6"/>
  <text x="36" y="82" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">1</text>
  <rect x="58" y="44" width="207" height="69" rx="10" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="2"/>
  <text x="162" y="70" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Write the transform uniform</text>
  <text x="162" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">queue.writeBuffer</text>
  <text x="291" y="82" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">this frame’s camera</text>
  <circle cx="36" cy="174" r="12" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.6"/>
  <text x="36" y="178" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">2</text>
  <rect x="58" y="139" width="207" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="162" y="165" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Copy staging → storage</text>
  <text x="162" y="187" text-anchor="middle" font-size="10.5" fill="var(--ink)">copyBufferToBuffer</text>
  <text x="291" y="178" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">256-byte aligned offsets</text>
  <line x1="161" y1="115" x2="161" y2="133" stroke="currentColor" stroke-width="2" marker-end="url(#cst-order-a)"/>
  <circle cx="36" cy="268" r="12" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.6"/>
  <text x="36" y="272" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">3</text>
  <rect x="58" y="234" width="207" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="162" y="260" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Dispatch the LOD pass</text>
  <text x="162" y="282" text-anchor="middle" font-size="10.5" fill="var(--ink)">reads fresh transform + vertices</text>
  <text x="291" y="272" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">ordering is guaranteed here</text>
  <line x1="161" y1="210" x2="161" y2="228" stroke="currentColor" stroke-width="2" marker-end="url(#cst-order-a)"/>
  <circle cx="36" cy="364" r="12" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.6"/>
  <text x="36" y="368" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">4</text>
  <rect x="58" y="329" width="207" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="162" y="355" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Submit</text>
  <text x="162" y="377" text-anchor="middle" font-size="10.5" fill="var(--ink)">one command buffer</text>
  <text x="291" y="368" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">nothing has been read back</text>
  <line x1="161" y1="305" x2="161" y2="323" stroke="currentColor" stroke-width="2" marker-end="url(#cst-order-a)"/>
  <circle cx="36" cy="458" r="12" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.6"/>
  <text x="36" y="462" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">5</text>
  <rect x="58" y="424" width="207" height="69" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="162" y="450" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Recycle after the fence</text>
  <text x="162" y="472" text-anchor="middle" font-size="10.5" fill="var(--ink)">await onSubmittedWorkDone</text>
  <text x="291" y="462" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">only now may the CPU evict</text>
  <line x1="161" y1="400" x2="161" y2="418" stroke="currentColor" stroke-width="2" marker-end="url(#cst-order-a)"/>
  <text x="24" y="513" font-size="10.5" fill="currentColor" opacity="0.78">If the staging buffer is recycled before the fence, the corruption appears in whichever tile arrived next.</text>
</svg>
<figcaption>Steps one to four are recorded, not executed, and their ordering is enforced by the queue. Step five is the only genuine synchronisation, and skipping it is what turns a tile eviction into corrupted geometry.</figcaption>
</figure>

<div style="overflow-x:auto">

| Value | Where | Default / used | Spatial-workload guidance |
| --- | --- | --- | --- |
| `ALIGN` (copy granularity) | `align256` | 256 bytes | Required granularity for `copyBufferToBuffer` offset and size. Round every staging and storage buffer up to it. |
| Vertex record stride | host packer + WGSL | 16 bytes (`vec4<f32>`) | Promote `vec3` positions to `vec4`; carry intensity/classification in `w` instead of wasting the pad. |
| `@workgroup_size` | WGSL kernel | 64 | Safe portable value; a multiple of subgroup width on most adapters. Profile 64/128/256 for your device class. |
| Dispatch count | `dispatchWorkgroups` | `ceil(vertexCount / 64)` | Must cover the tail; pair with the `arrayLength` guard or the last group corrupts memory. |
| LOD bands | `select_lod` | 100 / 500 m | Tie to camera velocity and tile geometric error, not fixed metres, for steady frame pacing. |
| Output buffers | `lodA` / `lodB` | 2 (double-buffer) | Prevents read-after-write between the frame producing indices and the frame consuming them. |
| `maxStorageBufferBindingSize` | device limits | 128 MiB | A single tile's vertex buffer must fit one binding; chunk oversize tiles into multiple dispatches. |
| `maxBufferSize` | device limits | 256 MiB | Caps total tile residency; drives the eviction policy fenced by `onSubmittedWorkDone`. |

</div>

## Failure modes specific to this sub-topic

<figure>
<svg viewBox="0 0 872 278" role="img" aria-labelledby="cst-align-t cst-align-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="cst-align-t">Why the copy offset has to be a multiple of 256</title>
  <desc id="cst-align-d">Two strips show a staging buffer region. In the first, three decoded tiles are packed back to back at their natural sizes, so the second tile starts at byte 336 and the third at 592 — neither is a multiple of 256, and copyBufferToBuffer rejects both offsets. In the second, each tile is padded up to the next 256-byte boundary, so the tiles begin at 0, 512 and 1024. The padding costs a few hundred bytes per tile and makes every copy legal.</desc>
  <defs>
    <marker id="cst-align-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="872" height="278" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">256-BYTE UNIT</text>
  <text x="138" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">0</text>
  <text x="256" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">1</text>
  <text x="374" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">2</text>
  <text x="492" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">3</text>
  <text x="610" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">4</text>
  <text x="728" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">5</text>
  <text x="846" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">6</text>
  <rect x="138" y="62" width="153" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="215" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">tile A</text>
  <rect x="291" y="62" width="118" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="350" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">tile B</text>
  <rect x="409" y="62" width="165" height="52" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="492" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">tile C</text>
  <text x="24" y="80" font-size="12" font-weight="700" fill="currentColor">Packed</text>
  <text x="24" y="97" font-size="10.5" fill="currentColor" opacity="0.8">offsets rejected</text>
  <text x="138" y="138" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">tile B starts at 336 and tile C at 592 — neither is a multiple of 256</text>
  <rect x="138" y="172" width="153" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="215" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">tile A</text>
  <rect x="291" y="172" width="83" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="333" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">pad</text>
  <rect x="374" y="172" width="118" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="433" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">tile B</text>
  <rect x="492" y="172" width="118" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="551" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">pad</text>
  <rect x="610" y="172" width="165" height="52" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="693" y="203" text-anchor="middle" font-size="10.5" fill="var(--ink)">tile C</text>
  <text x="24" y="190" font-size="12" font-weight="700" fill="currentColor">Padded</text>
  <text x="24" y="207" font-size="10.5" fill="currentColor" opacity="0.8">offsets legal</text>
  <text x="138" y="248" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">tiles begin at 0, 512 and 1024 — every copy offset is legal</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.75">Round the slot size up once at allocation rather than checking alignment per copy.</text>
</svg>
<figcaption>The rounding waste is a few hundred bytes per tile and buys a guarantee: any tile can be copied from any slot without the host recomputing whether that particular offset happens to be legal.</figcaption>
</figure>

- **Second-vertex corruption from a `vec3` stride.** Packing positions as 12-byte `vec3<f32>` while the shader reads `array<vec4<f32>>` shifts every record after the first; coordinates fold together with no validation error. *Detection:* geometry looks sheared, first vertex correct. *Fix:* pack `vec4` records (16 bytes) on both sides, per the alignment reference.
- **Stale LOD indices (read-after-write hazard).** Reusing a single output buffer means the render pass can sample indices the next compute pass is mid-overwrite. *Detection:* LOD popping or flicker correlated with camera motion. *Fix:* the `lodA`/`lodB` double-buffer keyed on `frameParity`, so the consumer reads last frame's stable buffer.
- **Tile evicted while in flight (use-after-free).** Freeing the source tile or staging slot before the dispatch completes invalidates bytes the GPU is still transforming. *Detection:* intermittent `GPUValidationError` or zeroed output under load. *Fix:* gate eviction on `await device.queue.onSubmittedWorkDone()` as in `syncFrame`.
- **Tail-workgroup over-read.** A dispatch rounded up to `ceil(V/64)` invokes threads past the real vertex count; without the `arrayLength` guard WGSL reads out of bounds and writes garbage LOD slots. *Detection:* a handful of vertices at the buffer end carry wrong LOD. *Fix:* keep the `if (i >= arrayLength(&tile_vertices)) { return; }` early-out.
- **Device lost mid-stream.** A driver reset or TDR timeout on an oversized tile dispatch invalidates every buffer and pipeline. *Detection:* `device.lost` resolves. *Fix:* re-acquire the device, re-upload resident tiles, and degrade through [browser support and fallback routing strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/) when re-acquisition fails.

## Backend / Python interop note

The Python tile packer and the WGSL struct must agree byte-for-byte, or every fix above reappears on the wire. Pack positions as 16-byte `vec4<f32>` records (xyz + a 1.0 homogeneous lane, or a useful attribute), keep the same field order the shader binds, and pin little-endian so heterogeneous pre-serialization workers stay consistent. Compress with Zstd for transport, but the *decompressed* layout is what must match the storage buffer.

```python
import struct
import zstandard as zstd

def pack_tile_payload(positions, w_lane):
    """Pack Cesium tile vertices as tightly strided vec4<f32> records.

    positions: flat list of floats, 3 per vertex (x, y, z in ECEF).
    w_lane:    per-vertex float carried in the 4th lane (intensity / class).
    Output decompresses to a byte-exact match for array<vec4<f32>> in WGSL.
    """
    n = len(positions) // 3
    assert len(w_lane) == n, "one w-lane value per vertex"
    flat = []
    for v in range(n):
        flat.extend(positions[v * 3 : v * 3 + 3])  # x, y, z
        flat.append(w_lane[v])                      # w -> vec4 lane
    raw = struct.pack(f"<{len(flat)}f", *flat)      # little-endian f32
    return zstd.ZstdCompressor(level=6).compress(raw)
```

When the source is GeoParquet or an Arrow `RecordBatch`, order the schema so the four lanes are contiguous `float32` columns and convert with a zero-copy view rather than a per-column repack — the same byte-parity discipline that lets `queue.writeBuffer` or the staging copy land the upload without a host-side rebuild.

A final word on tile identity. Every buffer slot in the staging ring should carry the tile key it currently holds, not just its byte range, and the compute pass should read that key rather than assuming slot order matches load order. Tiles arrive out of order over HTTP/2 routinely, and a pipeline that assumes otherwise renders the right geometry in the wrong place — which is much harder to spot than rendering nothing at all.

## Related

- [CesiumJS Mapping Pipeline Optimization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/cesiumjs-mapping-pipeline-optimization/) — the full tile pipeline this hand-off plugs into: compute LOD culling, streaming, and telemetry.
- [Memory Alignment for Spatial Data Buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) — the WGSL stride and padding rules the tile struct depends on.
- [WebGPU Compute vs Render Pipeline Fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) — why the LOD pass is a compute program and how its output reaches the render pass.
- [deck.gl Layer Integration with WebGPU](https://www.spatialvisualization.org/framework-integration-backend-synchronization/deckgl-layer-integration-with-webgpu/) — converging several binary streams into one dispatch without framework mediation.
- [Browser Support and Fallback Routing Strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/) — degrading to WebGL when a device is lost or unavailable.

Up: [CesiumJS Mapping Pipeline Optimization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/cesiumjs-mapping-pipeline-optimization/)
