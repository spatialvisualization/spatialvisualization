---
title: "CesiumJS Mapping Pipeline Optimization: WebGPU Compute, Tile Streaming & Framework Sync"
description: "Rebuild the CesiumJS tile pipeline on WebGPU: compute-shader LOD culling, binary 3D Tiles streaming, framework state hydration, and timestamp-query telemetry."
slug: cesiumjs-mapping-pipeline-optimization
type: guide
breadcrumb: "CesiumJS Pipeline Optimization"
datePublished: 2025-11-20
dateModified: 2026-06-26
---

# CesiumJS Mapping Pipeline Optimization: WebGPU Compute, Tile Streaming, and Framework Sync

## Problem Framing

A production CesiumJS scene that streams city-scale `Cesium3DTileset` data — millions of building instances, point clouds, and per-feature attributes — saturates the main thread long before it saturates the GPU. The default pipeline parses tiles on the CPU, walks the bounding-volume hierarchy synchronously every frame, builds per-instance transform matrices in JavaScript, and issues thousands of fragmented WebGL draw calls. Once tile counts climb past roughly 10k–15k visible nodes, frame pacing collapses into garbage-collection stutter regardless of how powerful the GPU is. This page covers how to relocate that work onto a WebGPU [compute pipeline](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/): frustum and LOD culling run in parallel WGSL kernels, tile payloads stream from a Python backend as packed binary that lands directly in `GPUBuffer` storage, and the surrounding React or Vue UI is treated as a control plane that never touches GPU memory on its render cycle. The result is deterministic 60/120 FPS pacing with 10M+ instances and a CPU main thread that idles instead of stalling.

<figure class="diagram">
<svg viewBox="0 0 920 410" role="img" aria-labelledby="cpo-flow-t cpo-flow-d" xmlns="http://www.w3.org/2000/svg">
  <title id="cpo-flow-t">CesiumJS tile pipeline relocated onto WebGPU compute</title>
  <desc id="cpo-flow-d">Tiles flow in one direction along the GPU-resident data plane: a Python backend packs binary tile chunks at 96 bytes each, a WebSocket or HTTP/2 stream carries them to a MAP_WRITE staging GPUBuffer, a compute pass runs frustum and LOD culling that compacts a visible_instances list with an atomic counter, and a render pass issues a single drawIndirect call using the counter as its instanceCount. The React or Vue control plane is a side channel that only writes the ~160-byte CameraUniforms buffer per frame and never reads GPU memory back.</desc>
  <defs>
    <marker id="cpo-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="920" height="410" fill="var(--canvas,#fbf8f2)"/>
  <text x="389" y="34" text-anchor="middle" font-size="13" font-weight="700" fill="var(--teal-deep)">Data plane — one direction, GPU-resident</text>
  <!-- stage 1: backend -->
  <rect x="18" y="64" width="152" height="92" rx="10" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="2"/>
  <text x="94" y="94" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">Python backend</text>
  <text x="94" y="115" text-anchor="middle" font-size="11" fill="var(--ink)">struct-packed tiles</text>
  <text x="94" y="132" text-anchor="middle" font-size="11" fill="var(--ink)">96 B / record</text>
  <!-- stage 2: transport -->
  <rect x="204" y="64" width="152" height="92" rx="10" fill="var(--bg-tint)" stroke="var(--teal)" stroke-width="2"/>
  <text x="280" y="94" text-anchor="middle" font-size="13" font-weight="700" fill="var(--teal-deep)">Transport</text>
  <text x="280" y="115" text-anchor="middle" font-size="11" fill="var(--ink)">WebSocket · HTTP/2</text>
  <text x="280" y="132" text-anchor="middle" font-size="11" fill="var(--ink)">binary chunk stream</text>
  <!-- stage 3: staging buffer -->
  <rect x="390" y="64" width="152" height="92" rx="10" fill="var(--bg-tint)" stroke="var(--teal)" stroke-width="2"/>
  <text x="466" y="94" text-anchor="middle" font-size="13" font-weight="700" fill="var(--teal-deep)">Staging GPUBuffer</text>
  <text x="466" y="115" text-anchor="middle" font-size="11" fill="var(--ink)">MAP_WRITE, zero-copy</text>
  <text x="466" y="132" text-anchor="middle" font-size="11" fill="var(--ink)">copyBufferToBuffer</text>
  <!-- stage 4: compute pass (highlight) -->
  <rect x="576" y="64" width="152" height="92" rx="10" fill="var(--teal-soft)" stroke="var(--teal-deep)" stroke-width="2.5"/>
  <text x="652" y="94" text-anchor="middle" font-size="13" font-weight="700" fill="var(--teal-deep)">Compute pass</text>
  <text x="652" y="115" text-anchor="middle" font-size="11" fill="var(--ink)">frustum + LOD cull</text>
  <text x="652" y="132" text-anchor="middle" font-size="11" fill="var(--ink)">writes visible_instances</text>
  <!-- stage 5: render pass -->
  <rect x="762" y="64" width="140" height="92" rx="10" fill="var(--bg-tint)" stroke="var(--teal)" stroke-width="2"/>
  <text x="832" y="94" text-anchor="middle" font-size="13" font-weight="700" fill="var(--teal-deep)">Render pass</text>
  <text x="832" y="115" text-anchor="middle" font-size="11" fill="var(--ink)">drawIndirect</text>
  <text x="832" y="132" text-anchor="middle" font-size="11" fill="var(--ink)">atomic → instanceCount</text>
  <!-- data-plane arrows -->
  <g stroke="currentColor" stroke-width="1.6">
    <line x1="172" y1="110" x2="202" y2="110" marker-end="url(#cpo-arrow)"/>
    <line x1="358" y1="110" x2="388" y2="110" marker-end="url(#cpo-arrow)"/>
    <line x1="544" y1="110" x2="574" y2="110" marker-end="url(#cpo-arrow)"/>
    <line x1="730" y1="110" x2="760" y2="110" marker-end="url(#cpo-arrow)"/>
  </g>
  <!-- epoch vs frame cadence labels -->
  <text x="280" y="182" text-anchor="middle" font-size="10.5" fill="var(--ink-mute)">once per visibility epoch</text>
  <text x="789" y="182" text-anchor="middle" font-size="10.5" fill="var(--ink-mute)">one indirect draw / frame</text>
  <!-- control plane side channel -->
  <text x="652" y="262" text-anchor="middle" font-size="13" font-weight="700" fill="var(--violet)">Control plane — UI thread</text>
  <rect x="532" y="278" width="240" height="84" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="652" y="308" text-anchor="middle" font-size="12" font-weight="600" fill="var(--ink)">React / Vue camera state</text>
  <text x="652" y="329" text-anchor="middle" font-size="11" fill="var(--ink)">useRef / shallowRef — no re-render</text>
  <text x="652" y="347" text-anchor="middle" font-size="11" fill="var(--ink)">queue.writeBuffer ~160 B / frame</text>
  <!-- side-channel arrow up into compute pass -->
  <line x1="652" y1="278" x2="652" y2="160" stroke="currentColor" stroke-width="1.6" marker-end="url(#cpo-arrow)"/>
  <text x="664" y="222" font-size="11" fill="var(--violet)">CameraUniforms only</text>
</svg>
<figcaption>The data plane streams tiles in a single direction into GPU memory — backend to staging buffer once per visibility epoch, then a compute cull feeds one <code>drawIndirect</code> per frame. The framework is a side channel that writes only the camera uniform and never reads GPU memory back.</figcaption>
</figure>

## Prerequisites

Before implementing the patterns below, confirm the following are in place:

1. **WebGPU device bootstrap.** A single long-lived `GPUDevice` acquired through [WebGPU device initialization for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/), with the `timestamp-query` feature requested at creation so telemetry is available from the first frame.
2. **Browser support and a degraded path.** Chrome/Edge 113+ or any engine exposing `navigator.gpu`. Scenes that must run on Safari ≤ 17 or Firefox without the flag need a defined [browser support and fallback routing](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/) strategy back to the WebGL renderer Cesium ships by default.
3. **Buffer layout discipline.** Working knowledge of WGSL [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) — `vec3` padding to 16 bytes, `mat4x4<f32>` at 16-byte stride — because tile metadata structs are shared verbatim between the Python packer and the shader.
4. **Data format assumptions.** Source tiles are standard 3D Tiles (`b3dm`, `i3dm`, `pnts`) or a glTF derivative whose bounding volumes and instance transforms can be extracted server-side. Coordinates are ECEF (Earth-Centered, Earth-Fixed) `f64` on the backend and downcast to `f32` relative to a tileset origin before transport, avoiding precision loss across the wire.

## Architecture Shift & Pipeline Bottlenecks

<figure>
<svg viewBox="0 0 874 268" role="img" aria-labelledby="cs-bottleneck-t cs-bottleneck-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="cs-bottleneck-t">Where a 3D Tiles frame spends its time before and after the shift</title>
  <desc id="cs-bottleneck-d">A bar chart in milliseconds comparing one frame of a 3D Tiles scene under two arrangements. In the default arrangement, tile decode on the main thread costs 6.8 milliseconds, per-tile transform on the CPU costs 5.4, upload costs 3.1 and draw costs 4.2, totalling 19.5 milliseconds and overrunning the frame. After moving transform and level-of-detail selection into a compute pass, decode still costs 6.8 milliseconds but runs in a worker, transform falls to 0.9 on the GPU, upload falls to 1.4 because only new tiles move, and draw is unchanged at 4.2 — a total of 7.5 milliseconds on the main thread.</desc>
  <defs>
    <marker id="cs-bottleneck-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="874" height="268" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">ONE 3D TILES FRAME · ms</text>
  <line x1="650" y1="40" x2="650" y2="180" stroke="var(--coral)" stroke-width="1.8" stroke-dasharray="5 4"/>
  <text x="650" y="32" text-anchor="middle" font-size="10.5" fill="currentColor" opacity="0.85">frame budget</text>
  <rect x="144.0" y="58" width="207.2" height="42" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <rect x="351.2" y="58" width="164.6" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <rect x="515.8" y="58" width="94.5" height="42" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <rect x="610.3" y="58" width="128.0" height="42" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="24" y="76" font-size="11.5" font-weight="700" fill="currentColor">Default</text>
  <text x="24" y="92" font-size="11.5" font-weight="700" fill="currentColor">CPU transform</text>
  <text x="748" y="83" font-size="11" fill="currentColor" opacity="0.9">19.5 ms</text>
  <rect x="144.0" y="126" width="27.4" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <rect x="171.4" y="126" width="42.7" height="42" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <rect x="214.1" y="126" width="128.0" height="42" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="24" y="144" font-size="11.5" font-weight="700" fill="currentColor">Compute pass</text>
  <text x="24" y="160" font-size="11.5" font-weight="700" fill="currentColor">worker decode</text>
  <text x="352" y="151" font-size="11" fill="currentColor" opacity="0.9">7.5 ms on the main thread</text>
  <line x1="144" y1="188" x2="784" y2="188" stroke="currentColor" stroke-width="1.2" opacity="0.5"/>
  <text x="144" y="206" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">0</text>
  <text x="235" y="206" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">3</text>
  <text x="327" y="206" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">6</text>
  <text x="418" y="206" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">9</text>
  <text x="510" y="206" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">12</text>
  <text x="601" y="206" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">15</text>
  <text x="693" y="206" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">18</text>
  <text x="784" y="206" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">21 ms</text>
  <rect x="144" y="227" width="11" height="11" rx="2" fill="var(--violet-soft)" stroke="var(--violet)"/>
  <text x="161" y="236" font-size="10" fill="currentColor" opacity="0.85">decode (main thread)</text>
  <rect x="291" y="227" width="11" height="11" rx="2" fill="var(--coral-soft)" stroke="var(--coral)"/>
  <text x="308" y="236" font-size="10" fill="currentColor" opacity="0.85">transform + LOD</text>
  <rect x="419" y="227" width="11" height="11" rx="2" fill="var(--gold-soft)" stroke="var(--gold)"/>
  <text x="436" y="236" font-size="10" fill="currentColor" opacity="0.85">upload</text>
  <rect x="497" y="227" width="11" height="11" rx="2" fill="var(--teal-soft)" stroke="var(--teal)"/>
  <text x="514" y="236" font-size="10" fill="currentColor" opacity="0.85">draw</text>
  <text x="24" y="262" font-size="10.5" fill="currentColor" opacity="0.78">Modelled proportions for a mid-sized city tileset; the decode cost scales with new tiles, not resident ones.</text>
</svg>
<figcaption>Two changes account for nearly all of it: the decode leaves the main thread, and the transform stops being per-tile CPU work. Neither makes the GPU do anything clever — they move work off the critical path.</figcaption>
</figure>

Traditional CesiumJS relies on CPU-side tile parsing and fragmented WebGL draw calls that serialize geometry processing on the main thread. The primary bottlenecks emerge during `Cesium3DTileset` traversal, where JavaScript heap allocations, synchronous bounding-volume checks, and matrix transformations stall frame pacing. By decoupling tile parsing from rendering and routing spatial attribute transformations through WebGPU compute shaders, the CPU serialization overhead disappears. This realignment is the core of [Framework Integration & Backend Synchronization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/), where spatial data flows from backend streams into GPU-accessible buffers without intermediate DOM or JS object creation.

The legacy pipeline suffers from three compounding inefficiencies:

1. **Synchronous bounding-volume tests.** JavaScript performs recursive sphere/box intersection checks per frame, blocking the event loop during high-tile-count scenarios.
2. **Matrix multiplication overhead.** Per-instance transform matrices are computed in JS using `mat4` libraries, generating transient garbage that triggers frequent GC pauses.
3. **Fragmented draw calls.** WebGL's lack of native indirect dispatch forces CPU-side command-buffer construction, limiting draw-call throughput to ~10k–15k per frame on consumer hardware.

Migrating these operations to the GPU shifts the bottleneck from CPU-bound serialization to memory-bound streaming, enabling deterministic frame pacing even with 10M+ instance datasets. The trade is that nothing is implicit anymore: every buffer, bind group, and pass must be declared, and the spatial data layout has to match the shader's expectations byte-for-byte.

## API & Spec Reference

The optimized pipeline leans on a small set of WebGPU descriptors and WGSL alignment rules. The table below summarizes the fields that matter for tile streaming; consult the [W3C WebGPU specification](https://www.w3.org/TR/webgpu/) for the normative definitions.

| Descriptor / flag | Where it applies | Spatial-data rationale |
| --- | --- | --- |
| `GPUBufferUsage.STORAGE \| COPY_DST` | Tile metadata + visible-instance buffers | Compute reads tile structs and writes culled transforms; render reads them back as instance data. |
| `GPUBufferUsage.MAP_WRITE \| COPY_SRC` | Staging buffer for streamed chunks | Lets a streamed binary payload land in a mappable buffer and be copied into device-local storage with zero parsing. |
| `GPUBufferUsage.INDIRECT` | Draw-args buffer | Holds `instanceCount` written by the compute pass so the render pass dispatches without a CPU round-trip. |
| `mappedAtCreation: true` | Staging allocation | Avoids an extra `mapAsync` await on the hot path when the chunk size is known. |
| `type: "timestamp"` (`GPUQuerySet`) | Telemetry | Captures exact GPU duration for the cull and render passes. |
| `@workgroup_size(64)` | Cull kernel | One thread per tile/instance; 64 keeps occupancy high while staying a multiple of common subgroup widths. |
| `mat4x4<f32>` alignment | `TileMetadata` struct | 16-byte stride; any `vec3`/scalar member before it must be padded so the matrix starts on a 16-byte boundary. |
| `atomic<u32>` | Visible counter | Serializes the compaction append across all workgroups writing the visible list. |

WGSL struct layout is the most common source of silent corruption here. A `vec4<f32>` center followed by three scalars (`radius`, `lod_level`, `feature_count`) leaves the struct at a 32-byte offset, but a `mat4x4<f32>` must begin on a 16-byte boundary — so an explicit `_pad: u32` is required before the matrix. The same padding is mirrored on the Python side, which is why the packing format and the struct are reviewed together rather than separately.

## Implementation Walkthrough

### Step 1 — Extract tile metadata into structured storage

Instead of letting Cesium drive traversal, extract the metadata it already computes — bounding spheres, transform matrices, feature IDs — into a flat `TileMetadata` array uploaded once per visibility epoch (not per frame). Each record is a fixed-size struct so the array indexes directly by tile id.

```wgsl
struct TileMetadata {
    center:        vec4<f32>,
    radius:        f32,
    lod_level:     u32,
    feature_count: u32,
    _pad:          u32,         // pad to 16-byte boundary before mat4
    transform:     mat4x4<f32>,
};

struct CameraUniforms {
    view_proj:      mat4x4<f32>,
    frustum_planes: array<vec4<f32>, 6>,
    lod_thresholds: vec4<f32>,
};
```

The padding is not cosmetic: omit `_pad` and the `transform` matrix reads four bytes early on every record, skewing every instance in the scene. This is the alignment contract described in [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/), applied to a real tile struct.

### Step 2 — Run frustum and LOD culling in a compute kernel

The cull kernel binds the tile array as read-only storage, the camera as a uniform, and two read-write outputs: the compacted `visible_instances` matrix list and an `atomic<u32>` counter that doubles as the instance count for the indirect draw.

```wgsl
@group(0) @binding(0) var<storage, read>       tiles: array<TileMetadata>;
@group(0) @binding(1) var<uniform>             camera: CameraUniforms;
@group(0) @binding(2) var<storage, read_write> visible_instances: array<mat4x4<f32>>;
@group(0) @binding(3) var<storage, read_write> global_counter: atomic<u32>;

// Half-space test against each frustum plane (ax + by + cz + d >= 0).
fn is_visible_in_frustum(center: vec4<f32>, planes: array<vec4<f32>, 6>) -> bool {
    for (var i = 0u; i < 6u; i = i + 1u) {
        let p = planes[i];
        if (dot(p.xyz, center.xyz) + p.w < 0.0) {
            return false;
        }
    }
    return true;
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    let idx = gid.x;
    if (idx >= arrayLength(&tiles)) { return; }

    let tile = tiles[idx];
    // Camera position is the translation column of the inverse view matrix;
    // camera.view_proj[3] is the last column in column-major WGSL mat4.
    let cam_pos = vec3<f32>(camera.view_proj[3].x, camera.view_proj[3].y, camera.view_proj[3].z);
    let dist = distance(cam_pos, tile.center.xyz);

    // Parallel LOD culling & frustum test
    if (dist < tile.radius * camera.lod_thresholds.x &&
        is_visible_in_frustum(tile.center, camera.frustum_planes)) {
        let out_idx = atomicAdd(&global_counter, 1u);
        visible_instances[out_idx] = tile.transform;
    }
}
```

The half-space frustum test reduces to six dot products. Expressed in vector notation, a tile center $\mathbf{c}$ is inside the frustum when, for every plane $\mathbf{p}_i = (a_i, b_i, c_i, d_i)$:

$$\forall i \in [0,6): \; \mathbf{p}_i \cdot \mathbf{c} + d_i \ge 0$$

Because each of the 64 threads in a workgroup evaluates one tile independently, this scales linearly with hardware lanes rather than serializing on the event loop.

### Step 3 — Dispatch the cull and drive the render with indirect draws

Dispatch one workgroup per 64 tiles, then feed the compacted output straight into `drawIndirect`. The CPU never builds a draw list; it only resets the counter and submits.

```typescript
// tileCount: number of TileMetadata records uploaded this epoch
const workgroups = Math.ceil(tileCount / 64);

const encoder = device.createCommandEncoder();

// Reset the visible counter to zero before culling.
encoder.clearBuffer(counterBuffer, 0, 4);

const cullPass = encoder.beginComputePass();
cullPass.setPipeline(cullPipeline);
cullPass.setBindGroup(0, cullBindGroup);
cullPass.dispatchWorkgroups(workgroups);
cullPass.end();

// Copy the atomic counter into the indirect draw-args buffer (instanceCount slot).
encoder.copyBufferToBuffer(counterBuffer, 0, drawArgsBuffer, 4, 4);

const renderPass = encoder.beginRenderPass(renderPassDescriptor);
renderPass.setPipeline(renderPipeline);
renderPass.setBindGroup(0, renderBindGroup);     // reads visible_instances
renderPass.setVertexBuffer(0, geometryBuffer);
renderPass.drawIndirect(drawArgsBuffer, 0);
renderPass.end();

device.queue.submit([encoder.finish()]);
```

`drawArgsBuffer` is a five-`u32` layout `[vertexCount, instanceCount, firstVertex, firstInstance, 0]`; only the `instanceCount` slot is overwritten each frame, so `vertexCount` is set once at allocation.

### Step 4 — Hydrate framework state without touching the render cycle

React and Vue wrappers commonly try to synchronize spatial state through DOM-driven reactivity, which introduces latency and context thrashing. Keep a single authoritative `GPUDevice` and let UI state flow through `useRef`/`shallowRef` paths that trigger direct buffer uploads rather than component re-renders. The React-specific mechanics live in [React state hydration for GPU contexts](https://www.spatialvisualization.org/framework-integration-backend-synchronization/react-state-hydration-for-gpu-contexts/), and the Composition-API equivalent in [Vue wrapper patterns for spatial components](https://www.spatialvisualization.org/framework-integration-backend-synchronization/vue-wrapper-patterns-for-spatial-components/). The principles are the same in both:

- **Single context ownership.** Call `navigator.gpu.requestAdapter()` once at bootstrap and pass the `GPUDevice` through a provider without serializing it.
- **Buffer-backed state.** Replace JS arrays with `GPUBuffer` allocations; the UI writes through `queue.writeBuffer` or staging buffers, never mutating render targets directly.
- **Command-buffer recycling.** Pre-allocate encoders per frame to avoid allocation spikes during rapid camera interaction.

In practice only the `CameraUniforms` buffer is written from the UI thread each frame — a single `queue.writeBuffer` of ~160 bytes — while the tile arrays update only when the visibility epoch changes.

### Step 5 — Stream tiles as packed binary from the backend

JSON and GeoJSON are unsuited to high-throughput spatial streaming. The backend should pack tiles with `struct`, FlatBuffers, or Protocol Buffers and push them over a WebSocket or HTTP/2 stream so each chunk maps directly to the `TileMetadata` layout. The format string mirrors the WGSL struct field-for-field, including the padding `u32`.

```python
# Python backend: binary tile-chunk packing.
import struct
import websockets

# center(4f) radius(1f) lod(1I) feature_count(1I) pad(1I) mat4(16f) = 96 bytes
TILE_FORMAT = '<4f f I I I 16f'

async def stream_tiles(websocket):
    async for chunk in fetch_tile_chunks():        # async generator of tile dicts
        payload = b''.join(
            struct.pack(
                TILE_FORMAT,
                *t['center'],          # 4 floats (vec4, w unused)
                t['radius'],
                t['lod_level'],
                t['feature_count'],
                0,                     # _pad — must match the WGSL struct
                *t['matrix_flat'],     # 16 floats, column-major
            )
            for t in chunk
        )
        await websocket.send(payload)
```

On the frontend, a `MAP_WRITE` staging buffer ingests each chunk with zero copies and a single `copyBufferToBuffer` into device-local storage. This is the same compositing discipline used in [deck.gl layer integration with WebGPU](https://www.spatialvisualization.org/framework-integration-backend-synchronization/deckgl-layer-integration-with-webgpu/), where several binary streams converge into one compute dispatch without framework mediation. The byte-exact interop between the Python packer and the compute buffer is covered end-to-end in [syncing Cesium 3D Tiles with WebGPU compute buffers](https://www.spatialvisualization.org/framework-integration-backend-synchronization/cesiumjs-mapping-pipeline-optimization/syncing-cesium-3d-tiles-with-webgpu-compute-buffers/).

## Memory & Performance Implications

VRAM residency is dominated by three buffers, all sized from the worst-case visible count rather than the total tileset:

- **Tile metadata** at 96 bytes/record. A 200k-tile working set is ~19 MB — uploaded once per epoch, not per frame.
- **Visible-instance transforms** at 64 bytes/`mat4`. Sized to the maximum simultaneously visible instances; for a 2M-instance ceiling that is 128 MB, the largest single allocation in the pipeline.
- **Staging ring** for streamed chunks. Two or three buffers of one chunk each (96 bytes × chunk length) recycled to overlap upload with compute.

Workgroup sizing of 64 is the practical sweet spot: large enough to hide memory latency on the structured `tiles` read, small enough that the `atomicAdd` contention on `global_counter` does not dominate. Where contention is measurable on very dense scenes, switch to a two-pass scheme — per-workgroup local counters reduced into the global offset — to cut atomic traffic by the workgroup size.

CPU/GPU transfer cost is the streaming term. Binary packing keeps each tile at a fixed 96 bytes versus several hundred bytes of equivalent JSON plus parse time; for a 50k-tile epoch that is ~4.6 MB transferred and zero `JSON.parse`. The dominant remaining CPU cost is the per-frame `CameraUniforms` write, which is negligible.

Track these KPIs against explicit budgets:

| KPI | Target | Measured with |
| --- | --- | --- |
| CPU main-thread idle | > 85% during camera movement | Performance panel main-thread track |
| GPU compute duration (cull + compaction) | < 4 ms | `timestamp-query` deltas |
| Frame-pacing variance | σ < 2 ms over 1000 frames | `requestAnimationFrame` timestamps |
| Heap allocation during streaming | < 50 MB | DevTools memory sampling |
| GPU buffer residency | within `device.limits.maxStorageBufferBindingSize` | `device.limits` |

WebGPU exposes native timestamp queries via `GPUQuerySet`. Wrap the cull and render passes to capture exact GPU execution time:

```typescript
const querySet = device.createQuerySet({ type: 'timestamp', count: 4 });
const resolveBuffer = device.createBuffer({
  size: 4 * 8,                       // 4 timestamps × 8 bytes (uint64)
  usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
});
// ... write timestamps at pass boundaries, then:
encoder.resolveQuerySet(querySet, 0, 4, resolveBuffer, 0);
```

Copy `resolveBuffer` into a `MAP_READ` buffer to read the four `uint64` nanosecond stamps and difference them per pass. Use the Chrome DevTools Performance panel with WebGPU tracing for the full timeline.

## Failure Modes & Diagnostics

<figure>
<svg viewBox="0 0 561 234" role="img" aria-labelledby="cs-fail-t cs-fail-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="cs-fail-t">Symptoms when Cesium and the compute pass disagree</title>
  <desc id="cs-fail-d">A table of three integration failures with cause and fix. Tiles rendering at the wrong scale means the compute pass applied a transform in a different coordinate frame from the one Cesium is using, and the fix is to read the model matrix from the tile rather than recomputing it. Tiles flickering as they load means the CPU evicted a source tile while the GPU was still transforming it, and the fix is to hold the eviction until onSubmittedWorkDone resolves. Geometry that is correct but one frame behind the camera means the transform uniform was written after the dispatch was recorded, and the fix is to write it first in the same encoder.</desc>
  <defs>
    <marker id="cs-fail-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="561" height="234" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">CESIUM INTEROP · SYMPTOM · FIX</text>
  <text x="272" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Cause</text>
  <text x="448" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Fix</text>
  <line x1="24" y1="70" x2="537" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">wrong scale or offset</text>
  <rect x="189" y="81" width="165" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="272" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">mismatched coordinate frame</text>
  <rect x="366" y="81" width="165" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="448" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">read Cesium’s model matrix</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">tiles flicker on load</text>
  <rect x="189" y="123" width="165" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="272" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">eviction races the GPU</text>
  <rect x="366" y="123" width="165" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="448" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">hold until the fence resolves</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">geometry lags a frame</text>
  <rect x="189" y="165" width="165" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="272" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">uniform written after dispatch</text>
  <rect x="366" y="165" width="165" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="448" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">write it first, same encoder</text>
  <text x="24" y="224" font-size="10.5" fill="currentColor" opacity="0.78">Every one of these is an ordering problem, and all three are fixed inside one command encoder.</text>
</svg>
<figcaption>The eviction race is the one that survives review most often, because it only appears under memory pressure — a tileset that fits comfortably in the cache never triggers it, and a production dataset does.</figcaption>
</figure>

- **`GPUValidationError` on buffer binding.** Almost always a usage-flag mismatch — a tile buffer created without `STORAGE`, or the indirect args buffer missing `INDIRECT`. The validation message names the binding index; cross-check it against the bind-group layout. Catch these by wrapping submits in `device.pushErrorScope('validation')` during development.
- **Skewed or exploded instances.** A struct-alignment drift between the Python `TILE_FORMAT` and the WGSL `TileMetadata` — typically the missing `_pad` `u32` before `transform`. Detect by dumping the first record's bytes on both sides and diffing; the matrix should start at byte offset 32.
- **Overflowing `visible_instances` (`OperationError` / silent clipping).** The `atomicAdd` counter exceeds the buffer's instance capacity when more tiles pass culling than allocated. Clamp the write (`if (out_idx >= MAX_VISIBLE) { return; }`) and size the buffer from a measured high-water mark, not the average.
- **`device lost`.** A driver reset under sustained dispatch load or a TDR timeout on a too-large workgroup count. Listen on `device.lost`, then re-acquire the adapter and rebuild buffers through the same initialization path used at bootstrap — and route to the WebGL renderer if re-acquisition fails, per the [fallback routing](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/) strategy.
- **Stale frustum culling artifacts.** The `CameraUniforms` buffer was written after the compute pass was already encoded for the frame. Ensure the uniform write is submitted on the queue before the cull dispatch that consumes it.

One organisational note before the detail pages. Cesium keeps its own render loop and its own notion of when a frame begins, so an integration that also drives `requestAnimationFrame` has two loops racing. Register the compute work as a pre-render listener on the Cesium scene instead, and the ordering becomes explicit: Cesium tells you a frame is starting, the compute pass runs, and the primitives Cesium then draws read results that are current for exactly that frame. Two loops is the root cause of most of the lag and flicker reported against this integration.

## Deeper Implementation References

- [Syncing Cesium 3D Tiles with WebGPU compute buffers](https://www.spatialvisualization.org/framework-integration-backend-synchronization/cesiumjs-mapping-pipeline-optimization/syncing-cesium-3d-tiles-with-webgpu-compute-buffers/) — staging-buffer interop, `b3dm`/`i3dm`/`pnts` decode, and the byte-exact contract between the Python packer and the compute storage layout.
- [Driving Cesium Primitives from a WebGPU Compute Result](https://www.spatialvisualization.org/framework-integration-backend-synchronization/cesiumjs-mapping-pipeline-optimization/driving-cesium-primitives-from-a-webgpu-compute-result/) — the pre-render hook that makes two render loops one, and the fence that keeps them in step.

## Related

- [Framework Integration & Backend Synchronization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/) — the control-plane/data-plane model and binary transport patterns this pipeline plugs into.
- [deck.gl Layer Integration with WebGPU](https://www.spatialvisualization.org/framework-integration-backend-synchronization/deckgl-layer-integration-with-webgpu/) — bind-group orchestration for converging multiple spatial streams into one dispatch.
- [React State Hydration for GPU Contexts](https://www.spatialvisualization.org/framework-integration-backend-synchronization/react-state-hydration-for-gpu-contexts/) — decoupling React reconciliation from the GPU submission cycle.
- [Vue Wrapper Patterns for Spatial Components](https://www.spatialvisualization.org/framework-integration-backend-synchronization/vue-wrapper-patterns-for-spatial-components/) — Composition-API equivalents for context ownership and buffer-backed state.
- [Memory Alignment for Spatial Data Buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) — the WGSL stride and padding rules the tile struct depends on.

Up: [Framework Integration & Backend Synchronization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/)
