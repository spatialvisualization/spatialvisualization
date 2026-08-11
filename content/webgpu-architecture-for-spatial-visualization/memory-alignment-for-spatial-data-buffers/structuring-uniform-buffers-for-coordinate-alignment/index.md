---
title: "Structuring Uniform Buffers for Coordinate Alignment"
description: "Lay out a WebGPU coordinate-transform uniform buffer so matrices map byte-for-byte across adapters: exact WGSL offsets, a packer, and dynamic-offset updates."
slug: structuring-uniform-buffers-for-coordinate-alignment
type: article
breadcrumb: "Uniform Buffer Coordinate Alignment"
datePublished: 2025-09-22
dateModified: 2026-06-26
---

# Structuring Uniform Buffers for Coordinate Alignment in WebGPU

A coordinate-transform uniform buffer is the smallest, most frequently re-uploaded buffer in a spatial pipeline — typically a handful of `mat4x4<f32>` matrices plus a few scalar viewport parameters — and it is the one most likely to silently corrupt a map. The exact sub-problem this page addresses: how to pack the projection, view, and model matrices (plus viewport offset and level-of-detail thresholds) into one uniform buffer whose byte offsets match what the WGSL struct declares, so that every conformant adapter reads the same transform and a pan or zoom does not shear the basemap or snap vertices to the wrong tile. The failure is almost never a thrown error. WGSL's struct layout is deterministic, the CPU-side packer usually is not, and a one-`vec4` offset mismatch reprojects geometry into the void without tripping the validation layer. The fix is to derive the offsets from the [memory alignment](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) rules once and keep the CPU packer, the WGSL struct, and any backend serializer locked to the same table.

<svg viewBox="0 0 1040 280" role="img" aria-labelledby="tu-title tu-desc" xmlns="http://www.w3.org/2000/svg" style="max-width:100%;height:auto;font-family:var(--font-sans,system-ui,sans-serif)">
  <title id="tu-title">Byte layout of the 224-byte TransformUniforms WGSL struct</title>
  <desc id="tu-desc">A horizontal ruler from byte 0 to byte 224, drawn to scale and divided into five field cells. projection (mat4x4 f32) occupies bytes 0 to 63; view occupies bytes 64 to 127; model occupies bytes 128 to 191; viewport_offset (vec4 f32) occupies bytes 192 to 207; and lod_thresholds (vec4 f32) occupies bytes 208 to 223. Every field starts on a 16-byte alignment boundary, marked by faint vertical gridlines at every multiple of 16. The total element stride is 224 bytes, a multiple of 16, and each camera record is padded to 256 bytes when used with dynamic offsets.</desc>
  <rect data-canvas="true" x="0" y="0" width="1040" height="280" fill="var(--canvas,#fbf8f2)"/>
  <!-- 16-byte alignment grid (every multiple of 16, to scale: x = 40 + byte * 4.2857) -->
  <g stroke="currentColor" stroke-width="1" stroke-dasharray="3 4" opacity="0.30">
    <line x1="108.6" y1="50" x2="108.6" y2="150"></line>
    <line x1="177.1" y1="50" x2="177.1" y2="150"></line>
    <line x1="245.7" y1="50" x2="245.7" y2="150"></line>
    <line x1="382.9" y1="50" x2="382.9" y2="150"></line>
    <line x1="451.4" y1="50" x2="451.4" y2="150"></line>
    <line x1="520.0" y1="50" x2="520.0" y2="150"></line>
    <line x1="657.1" y1="50" x2="657.1" y2="150"></line>
    <line x1="725.7" y1="50" x2="725.7" y2="150"></line>
    <line x1="794.3" y1="50" x2="794.3" y2="150"></line>
  </g>
  <!-- field-boundary alignment lines (stronger) -->
  <g stroke="currentColor" stroke-width="1.5" stroke-dasharray="4 4" opacity="0.55">
    <line x1="40"    y1="42" x2="40"    y2="150"></line>
    <line x1="314.3" y1="42" x2="314.3" y2="150"></line>
    <line x1="588.6" y1="42" x2="588.6" y2="150"></line>
    <line x1="862.9" y1="42" x2="862.9" y2="150"></line>
    <line x1="931.4" y1="42" x2="931.4" y2="150"></line>
    <line x1="1000"  y1="42" x2="1000"  y2="150"></line>
  </g>
  <text x="520" y="34" font-size="11" fill="currentColor" opacity="0.7" text-anchor="middle">every field begins on a 16-byte boundary</text>
  <!-- field cells -->
  <g stroke="currentColor" stroke-opacity="0.3">
    <rect x="40"    y="56" width="274.3" height="94" rx="6" fill="#156a73" fill-opacity="0.10"></rect>
    <rect x="314.3" y="56" width="274.3" height="94" rx="6" fill="#4b8b6a" fill-opacity="0.10"></rect>
    <rect x="588.6" y="56" width="274.3" height="94" rx="6" fill="#6a4a9c" fill-opacity="0.10"></rect>
    <rect x="862.9" y="56" width="68.6"  height="94" rx="6" fill="#d99b27" fill-opacity="0.13"></rect>
    <rect x="931.4" y="56" width="68.6"  height="94" rx="6" fill="#e0644d" fill-opacity="0.12"></rect>
  </g>
  <!-- colour spine per field -->
  <g>
    <rect x="48"    y="64" width="4" height="78" rx="2" fill="#156a73"></rect>
    <rect x="322.3" y="64" width="4" height="78" rx="2" fill="#4b8b6a"></rect>
    <rect x="596.6" y="64" width="4" height="78" rx="2" fill="#6a4a9c"></rect>
    <rect x="870.9" y="64" width="4" height="78" rx="2" fill="#d99b27"></rect>
    <rect x="939.4" y="64" width="4" height="78" rx="2" fill="#e0644d"></rect>
  </g>
  <!-- matrix field labels (horizontal) -->
  <g fill="currentColor" text-anchor="middle">
    <text x="177.1" y="94"  font-size="15" font-weight="600">projection</text>
    <text x="177.1" y="115" font-size="11.5" opacity="0.78">mat4x4&lt;f32&gt;</text>
    <text x="177.1" y="134" font-size="10.5" opacity="0.6">bytes 0 – 63</text>
    <text x="451.4" y="94"  font-size="15" font-weight="600">view</text>
    <text x="451.4" y="115" font-size="11.5" opacity="0.78">mat4x4&lt;f32&gt;</text>
    <text x="451.4" y="134" font-size="10.5" opacity="0.6">bytes 64 – 127</text>
    <text x="725.7" y="94"  font-size="15" font-weight="600">model</text>
    <text x="725.7" y="115" font-size="11.5" opacity="0.78">mat4x4&lt;f32&gt;</text>
    <text x="725.7" y="134" font-size="10.5" opacity="0.6">bytes 128 – 191</text>
  </g>
  <!-- narrow vec4 field labels (rotated to fit) -->
  <g fill="currentColor" text-anchor="middle">
    <text x="891.2" y="103" font-size="11" font-weight="600" transform="rotate(-90 891.2 103)">viewport_offset</text>
    <text x="906.6" y="103" font-size="9.5" opacity="0.7" transform="rotate(-90 906.6 103)">vec4&lt;f32&gt;</text>
    <text x="959.7" y="103" font-size="11" font-weight="600" transform="rotate(-90 959.7 103)">lod_thresholds</text>
    <text x="975.1" y="103" font-size="9.5" opacity="0.7" transform="rotate(-90 975.1 103)">vec4&lt;f32&gt;</text>
  </g>
  <!-- byte ruler -->
  <g stroke="currentColor" stroke-width="1.5" opacity="0.6">
    <line x1="40" y1="162" x2="1000" y2="162"></line>
    <line x1="40"    y1="162" x2="40"    y2="176"></line>
    <line x1="314.3" y1="162" x2="314.3" y2="176"></line>
    <line x1="588.6" y1="162" x2="588.6" y2="176"></line>
    <line x1="862.9" y1="162" x2="862.9" y2="176"></line>
    <line x1="931.4" y1="162" x2="931.4" y2="176"></line>
    <line x1="1000"  y1="162" x2="1000"  y2="176"></line>
  </g>
  <!-- minor 16-byte ticks -->
  <g stroke="currentColor" stroke-width="1" opacity="0.35">
    <line x1="108.6" y1="162" x2="108.6" y2="169"></line>
    <line x1="177.1" y1="162" x2="177.1" y2="169"></line>
    <line x1="245.7" y1="162" x2="245.7" y2="169"></line>
    <line x1="382.9" y1="162" x2="382.9" y2="169"></line>
    <line x1="451.4" y1="162" x2="451.4" y2="169"></line>
    <line x1="520.0" y1="162" x2="520.0" y2="169"></line>
    <line x1="657.1" y1="162" x2="657.1" y2="169"></line>
    <line x1="725.7" y1="162" x2="725.7" y2="169"></line>
    <line x1="794.3" y1="162" x2="794.3" y2="169"></line>
  </g>
  <g font-size="11" fill="currentColor" opacity="0.85" text-anchor="middle">
    <text x="40"    y="192">0</text>
    <text x="314.3" y="192">64</text>
    <text x="588.6" y="192">128</text>
    <text x="862.9" y="192">192</text>
    <text x="931.4" y="192">208</text>
    <text x="1000"  y="192">224</text>
  </g>
  <text x="520" y="210" font-size="10.5" fill="currentColor" opacity="0.6" text-anchor="middle">byte offset</text>
  <!-- stride bracket -->
  <g stroke="currentColor" stroke-width="1.5" opacity="0.7" fill="none">
    <path d="M40,236 L40,244 L1000,244 L1000,236"></path>
  </g>
  <text x="520" y="266" font-size="11.5" fill="currentColor" font-weight="600" text-anchor="middle">224-byte stride · multiple of 16 · pad each record to 256 for dynamic offsets</text>
</svg>

## Runnable reference implementation

The layout below is the canonical shape for a per-frame transform buffer. The WGSL struct declares explicit offsets; the TypeScript packer writes into a single `ArrayBuffer` at those same offsets through typed-array views, never relying on implicit field order. Because the whole struct is a multiple of 16 bytes and every field is 16-byte aligned, it is also safe to host two camera states back-to-back in one buffer and select between them with a dynamic offset.

```wgsl
// Canonical coordinate-transform uniform layout.
// Every field is 16-byte aligned; total stride is 224 bytes (a multiple of 16),
// so this struct is safe to use with dynamic offsets (which must be 256-aligned —
// see the padding note below) and to place in an array.
struct TransformUniforms {
  projection      : mat4x4<f32>,  // offset   0, size 64
  view            : mat4x4<f32>,  // offset  64, size 64
  model           : mat4x4<f32>,  // offset 128, size 64
  viewport_offset : vec4<f32>,    // offset 192, size 16  (x,y origin; z,w = pixel ratio, time)
  lod_thresholds  : vec4<f32>,    // offset 208, size 16  (four screen-space LOD cutoffs)
};                                // total 224 bytes

@group(0) @binding(0) var<uniform> u_transforms : TransformUniforms;

@vertex
fn vs_main(@location(0) position : vec3<f32>) -> @builtin(position) vec4<f32> {
  // World coords are pre-shifted relative-to-center on the CPU, so `position`
  // is small and f32 precision holds even at continental extents.
  let world = u_transforms.model * vec4<f32>(position, 1.0);
  return u_transforms.projection * u_transforms.view * world;
}
```

```typescript
// CPU-side packer. Offsets are declared once, in bytes, and reused so the
// ArrayBuffer is laid out byte-for-byte like the WGSL struct above.
const FLOATS_PER_MAT4 = 16;
const STRIDE = 224;                 // bytes per TransformUniforms record
const OFF = {
  projection:      0,
  view:            64,
  model:           128,
  viewportOffset:  192,
  lodThresholds:   208,
} as const;

function packTransforms(
  projection: Float32Array,   // 16 column-major floats
  view: Float32Array,         // 16 column-major floats
  model: Float32Array,        // 16 column-major floats
  viewportOffset: [number, number, number, number],
  lodThresholds: [number, number, number, number],
): ArrayBuffer {
  const buf = new ArrayBuffer(STRIDE);
  const f32 = new Float32Array(buf);
  f32.set(projection, OFF.projection / 4);
  f32.set(view,       OFF.view / 4);
  f32.set(model,      OFF.model / 4);
  f32.set(viewportOffset, OFF.viewportOffset / 4);
  f32.set(lodThresholds,  OFF.lodThresholds / 4);
  return buf;
}

// One buffer, sized and used as a uniform with frequent CPU writes.
const uniformBuffer = device.createBuffer({
  size: STRIDE,
  usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
});

// Per-frame update: pack on the CPU, then a single writeBuffer upload.
function uploadFrame(p: Float32Array, v: Float32Array, m: Float32Array): void {
  const cpu = packTransforms(p, v, m, [originX, originY, devicePixelRatio, now], LOD);
  device.queue.writeBuffer(uniformBuffer, 0, cpu);
}
```

If matrices change every frame at interactive rates (inertial pan, sub-pixel camera drift), prefer pre-transforming vertices in a [compute pipeline](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) and consuming the result with `drawIndirect`, rather than re-uploading uniforms per draw. For static-per-frame matrices the render-pipeline binding shown here is the lower-overhead path. For multiple cameras or ring-buffered history, allocate `N * 256` bytes (dynamic offsets must be aligned to `minUniformBufferOffsetAlignment`, 256 by default) and index with `pass.setBindGroup(0, bindGroup, [dynamicOffset])`.

## Parameter and configuration reference

<figure>
<svg viewBox="0 0 866 168" role="img" aria-labelledby="ubo-layout-t ubo-layout-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="ubo-layout-t">A 224-byte camera block padded to a 256-byte dynamic offset</title>
  <desc id="ubo-layout-d">A byte strip runs from zero to 256 bytes in sixteen-byte units. The first three slots of sixty-four bytes each hold the view, projection and model matrices, filling the first 192 bytes with no padding at all because a mat4x4 of f32 is exactly sixty-four bytes and aligns to sixteen. A vec4 holding the tile origin occupies bytes 192 to 208 — declared as a vec4 rather than a vec3 so the following value packs predictably. A vec4 holding the viewport size and two scalars occupies 208 to 224. That is the natural 224-byte stride. The final 32 bytes are pure padding, added only so each camera record starts on the 256-byte boundary that dynamic uniform offsets require.</desc>
  <defs>
    <marker id="ubo-layout-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="866" height="168" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">BYTE OFFSET</text>
  <text x="133" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">0</text>
  <text x="309" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">4</text>
  <text x="485" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">8</text>
  <text x="661" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">12</text>
  <text x="837" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">16</text>
  <rect x="133" y="62" width="176" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="221" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">view mat4x4</text>
  <rect x="309" y="62" width="176" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="397" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">proj mat4x4</text>
  <rect x="485" y="62" width="176" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="573" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">model mat4x4</text>
  <rect x="661" y="62" width="44" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="683" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">origin</text>
  <rect x="705" y="62" width="44" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="727" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">vp</text>
  <rect x="749" y="62" width="88" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="793" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">offset pad</text>
  <text x="24" y="80" font-size="12" font-weight="700" fill="currentColor">Camera record</text>
  <text x="24" y="97" font-size="10.5" fill="currentColor" opacity="0.8">224 B natural</text>
  <text x="133" y="138" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">three matrices fill 192 bytes with zero padding — the vec4 pair takes it to 224</text>
  <text x="24" y="156" font-size="10.5" fill="currentColor" opacity="0.75">Assert the 224-byte stride in CI on both sides — the WGSL struct and the host-side packer.</text>
</svg>
<figcaption>The last two units are the only wasted bytes, and they are not an alignment mistake: <code>minUniformBufferOffsetAlignment</code> is 256, so a ring of camera records has to start every entry on that boundary. Pad deliberately and the arithmetic stays obvious.</figcaption>
</figure>

Every tunable constant in the code above, with guidance for spatial workloads. WGSL alignment rules are fixed by the specification; the others are workload choices.

| Value | Where | Default / rule | Spatial-workload guidance |
| --- | --- | --- | --- |
| `mat4x4<f32>` align / size | WGSL | 16-byte align, 64 bytes | Fixed by spec. Three matrices fill the first 192 bytes with zero padding. |
| `vec4<f32>` align / size | WGSL | 16-byte align, 16 bytes | Pad any `vec3` viewport/origin value to `vec4`; a bare `vec3<f32>` aligns to 16 but a following `f32` will not pack into the gap as you expect. |
| `STRIDE` | TS / WGSL | 224 bytes | Must be a multiple of 16. Keep CPU and WGSL identical; this is the value to assert in CI. |
| `minUniformBufferOffsetAlignment` | device limit | 256 bytes | Dynamic offsets must be multiples of this. Pad each camera record from 224 to 256 when ring-buffering. |
| `maxUniformBufferBindingSize` | device limit | ≥ 65536 bytes guaranteed | One transform record is tiny; this limit only bites when batching many per-tile matrices — move those to a storage buffer instead. |
| `usage` flags | TS | `UNIFORM \| COPY_DST` | `COPY_DST` is required for `queue.writeBuffer`. Omit `MAP_WRITE` for a per-frame buffer; mapping adds synchronization cost. |
| Matrix order | TS → WGSL | column-major | WGSL default. Transpose on the CPU if your math library emits row-major, or the projection will be silently wrong. |
| RTC origin | `viewport_offset.xy` | world center | Subtract a per-tile or per-frame center before building `model` so `f32` precision holds past ±10,000 units. |

## Failure modes specific to uniform coordinate buffers

<figure>
<svg viewBox="0 0 539 234" role="img" aria-labelledby="ubo-fail-t ubo-fail-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="ubo-fail-t">What each uniform-buffer mistake looks like on screen</title>
  <desc id="ubo-fail-d">A table linking three uniform-buffer mistakes to their on-screen symptom and their fix. A struct member placed at a non-sixteen-byte offset raises a validation error at bind time and is fixed by padding the preceding field. A dynamic offset that is not a multiple of 256 raises a validation error at setBindGroup and is fixed by padding each record to the offset alignment. A host packer whose field order drifts from the WGSL struct raises no error at all: the map renders with a wrong transform, and the fix is to derive both sides from one table of offsets.</desc>
  <defs>
    <marker id="ubo-fail-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="539" height="234" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">MISTAKE · SYMPTOM · FIX</text>
  <text x="292" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Symptom</text>
  <text x="440" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Fix</text>
  <line x1="24" y1="70" x2="515" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">member off a 16 B boundary</text>
  <rect x="223" y="81" width="137" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="292" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">validation error at bind</text>
  <rect x="372" y="81" width="137" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="440" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">pad the previous field</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">dynamic offset not 256 B</text>
  <rect x="223" y="123" width="137" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="292" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">error at setBindGroup</text>
  <rect x="372" y="123" width="137" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="440" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">pad the record to 256</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">packer drifts from WGSL</text>
  <rect x="223" y="165" width="137" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="292" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">silently wrong transform</text>
  <rect x="372" y="165" width="137" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="440" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">one shared offset table</text>
  <text x="24" y="224" font-size="10.5" fill="currentColor" opacity="0.78">A validation error names the binding; a drifted packer names nothing.</text>
</svg>
<figcaption>The third row is the dangerous one. The first two fail loudly at bind time and cost minutes; the third produces a map that renders, looks plausible, and is wrong — which is why the offsets belong in one place that both sides read.</figcaption>
</figure>

**Offset drift between CPU packer and WGSL struct.** Adding a field to the WGSL struct (say a `vec2<f32>` before `lod_thresholds`) shifts every later offset, but the TypeScript `OFF` table is edited separately — or not at all. The buffer uploads cleanly and the rasterizer reads `lod_thresholds` out of the padding gap. Detect it with a CI assertion that the WGSL-declared total and the TS `STRIDE` agree, and that each `OFF.*` equals the running offset computed from the field types. Fix by deriving both from one shared schema.

**Row-major / column-major transpose.** A projection matrix from a row-major library written straight into the buffer produces geometry that is mirrored or sheared but still on-screen, so it reads as a "coordinate system bug" rather than a layout bug. Detect by rendering a known unit square at the origin; if it skews, transpose before `writeBuffer`.

**Dynamic offset alignment rejection.** Ring-buffering cameras at the natural 224-byte stride throws a `GPUValidationError` the moment a non-256-aligned offset is passed to `setBindGroup`. Detect from the validation message ("dynamic offset … is not a multiple of"). Fix by padding each record to 256 bytes.

**`f32` precision snapping at large coordinates.** Without a relative-to-center shift, world coordinates in the millions lose mantissa bits and vertices visibly snap to a grid as you zoom. Detect by watching for quantized motion at high zoom over far-from-origin tiles. Fix with the RTC origin in `viewport_offset` and, for extreme extents, a high/low `vec4<f32>` decomposition of position. Wrap the upload in `device.pushErrorScope('validation')` / `popErrorScope()` during development to surface any layout rejection deterministically.

It is worth writing the stride assertion as a test rather than a comment. A single unit test that builds the host-side record, checks its byte length against the constant, and checks a handful of field offsets will catch the entire class of drift bugs described above in the second it takes to run — and it fails at build time rather than as a subtly misplaced map three weeks later.

## Backend / Python interop note

When matrices are precomputed server-side — batched reprojection jobs, tile-pyramid baking, or a GeoParquet/Arrow pipeline that ships transforms alongside geometry — the Python serializer must emit the identical 224-byte record. Mirror the WGSL struct with a `numpy` structured dtype and assert its `itemsize` so a schema change fails loudly before upload:

```python
import numpy as np

transform_dtype = np.dtype({
    'names':   ['projection', 'view', 'model', 'viewport_offset', 'lod_thresholds'],
    'formats': [('<f4', (4, 4)), ('<f4', (4, 4)), ('<f4', (4, 4)),
                ('<f4', (4,)),   ('<f4', (4,))],
    'offsets': [0, 64, 128, 192, 208],
    'itemsize': 224,
}, align=False)

assert transform_dtype.itemsize == 224  # byte-for-byte match with WGSL

# numpy is row-major by default; store matrices column-major (transpose) so the
# bytes match WGSL's column-major mat4x4<f32> without a host-side rebuild.
record = np.zeros(1, dtype=transform_dtype)
record['projection'] = projection.T
```

The explicit `<f4` little-endian codes and pinned `offsets` are deliberate: every current WebGPU target is little-endian, but fixing byte order and offsets removes a variable from GIS pipelines that pre-serialize on heterogeneous workers. When the source is GeoParquet or an Arrow `RecordBatch`, order the schema fields to this dtype so the conversion is a zero-copy view rather than a column-by-column repack — the same byte-parity discipline the GPU upload depends on.

## Related

- [Memory Alignment for Spatial Data Buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) — the full WGSL stride and padding rules this layout is derived from.
- [WebGPU Compute vs Render Pipeline Fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) — when to pre-transform vertices in compute instead of re-uploading uniforms.
- [Configuring WebGPU Adapter Limits for Large GeoJSON](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/how-to-configure-webgpu-adapter-limits-for-large-geojson/) — negotiating the buffer-size and binding limits these uploads run against.
- [Initializing WebGPU Devices for GIS Workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/) — where `minUniformBufferOffsetAlignment` and other limits come from.
- [Setting Up WebGPU Device Polling for GIS Apps](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/setting-up-webgpu-device-polling-for-gis-apps/) — acquiring the device before any buffer allocation.

Up: [Memory Alignment for Spatial Data Buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/)
