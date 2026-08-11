---
title: "How to Configure WebGPU Adapter Limits for Large GeoJSON"
description: "Negotiate WebGPU adapter limits for oversized GeoJSON: a limit-clamping and chunking routine, every tunable value, and the out-of-memory failures it avoids."
slug: how-to-configure-webgpu-adapter-limits-for-large-geojson
type: article
breadcrumb: "Adapter Limits for Large GeoJSON"
datePublished: 2025-09-16
dateModified: 2026-06-26
---

# How to Configure WebGPU Adapter Limits for Large GeoJSON

The precise sub-problem here is negotiating `requiredLimits` at device creation so a GeoJSON payload larger than WebGPU's guaranteed defaults can actually be bound to the GPU. The default `maxStorageBufferBindingSize` a conformant implementation must support is only 128 MiB, and the default `maxBufferSize` is 256 MiB — a single municipal boundary file, a continental vector-tile set, or a LiDAR-derived point cloud flattened to `Float32Array` blows past both. Request nothing and `createBuffer()` or `setBindGroup()` rejects the oversized coordinate buffer; request blindly and `requestDevice()` rejects because the number exceeds what the physical adapter advertises. The correct path is to read the adapter's real ceilings, clamp your request to them, validate the negotiated device against the dataset's byte size, and chunk the coordinate buffer when even the maximum binding cannot hold it in one piece. This page sits underneath the [compute versus render pipeline](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) boundary: the limits negotiated here govern how much spatial data a single compute pass can address before the transformed buffer is handed to a draw call.

<svg viewBox="0 0 800 612" role="img" aria-labelledby="lim-flow-t lim-flow-d" xmlns="http://www.w3.org/2000/svg" style="max-width:760px;margin:1.5rem auto;display:block;font-family:inherit">
  <title id="lim-flow-t">Decision flow for negotiating WebGPU adapter limits against a large GeoJSON payload</title>
  <desc id="lim-flow-d">A top-to-bottom flowchart. requestAdapter() leads to reading the adapter's real limit ceilings (whose spec floor is 128 MiB binding and 256 MiB buffer), then clamping every requiredLimit to those ceilings, then requestDevice(requiredLimits). If the device is rejected with an OperationError the flow branches right to the fallback route; if resolved it continues down to a size check comparing datasetBytes against the negotiated maxStorageBufferBindingSize. If the dataset fits, a single storage buffer is bound and dispatched once; if it exceeds the bindable range, the flow branches right to chunk the coordinate array into N workgroup-aligned segments and dispatch one compute pass per chunk. The chunk-size formula is shown at the bottom.</desc>
  <defs>
    <marker id="lim-arr" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="800" height="612" fill="var(--canvas,#fbf8f2)"/>
  <!-- connectors (drawn first, under boxes) -->
  <g stroke="currentColor" stroke-width="1.6" fill="none">
    <line x1="240" y1="70" x2="240" y2="94" marker-end="url(#lim-arr)"/>
    <line x1="240" y1="152" x2="240" y2="176" marker-end="url(#lim-arr)"/>
    <line x1="240" y1="234" x2="240" y2="258" marker-end="url(#lim-arr)"/>
    <line x1="240" y1="324" x2="240" y2="348" marker-end="url(#lim-arr)"/>
    <line x1="240" y1="420" x2="240" y2="448" marker-end="url(#lim-arr)"/>
    <!-- D rejected branch to right -->
    <line x1="370" y1="292" x2="523" y2="292" marker-end="url(#lim-arr)" stroke="var(--coral,#e0644d)"/>
    <!-- E exceeds branch to right -->
    <line x1="370" y1="385" x2="523" y2="385" marker-end="url(#lim-arr)" stroke="var(--coral,#e0644d)"/>
    <!-- dashed informational link from B to ceiling note -->
    <line x1="370" y1="124" x2="523" y2="124" stroke-dasharray="4 4" opacity="0.6"/>
  </g>
  <!-- branch labels -->
  <g font-size="11" font-weight="600" text-anchor="middle">
    <text x="446" y="287" fill="var(--coral,#e0644d)">rejected</text>
    <text x="262" y="342" fill="var(--moss,#4b8b6a)">resolved</text>
    <text x="446" y="380" fill="var(--coral,#e0644d)">exceeds</text>
    <text x="270" y="442" fill="var(--moss,#4b8b6a)">fits</text>
  </g>
  <!-- A: requestAdapter -->
  <g>
    <rect x="110" y="24" width="260" height="46" rx="6" fill="var(--teal,#156a73)" fill-opacity="0.10" stroke="currentColor" stroke-width="1.4"/>
    <rect x="110" y="24" width="5" height="46" rx="2.5" fill="var(--teal,#156a73)"/>
    <text x="244" y="52" font-size="13" font-weight="600" fill="currentColor" text-anchor="middle">requestAdapter()</text>
  </g>
  <!-- B: read adapter.limits -->
  <g>
    <rect x="110" y="94" width="260" height="58" rx="6" fill="var(--teal,#156a73)" fill-opacity="0.10" stroke="currentColor" stroke-width="1.4"/>
    <rect x="110" y="94" width="5" height="58" rx="2.5" fill="var(--teal,#156a73)"/>
    <text x="244" y="118" font-size="13" font-weight="600" fill="currentColor" text-anchor="middle">read adapter.limits</text>
    <text x="244" y="137" font-size="11" fill="currentColor" opacity="0.8" text-anchor="middle">real hardware ceilings</text>
  </g>
  <!-- ceiling note (right) -->
  <g>
    <rect x="525" y="98" width="250" height="52" rx="6" fill="none" stroke="currentColor" stroke-width="1.2" stroke-dasharray="5 4" opacity="0.85"/>
    <text x="650" y="120" font-size="11" font-weight="600" fill="currentColor" text-anchor="middle">spec-guaranteed floor</text>
    <text x="650" y="138" font-size="11" fill="currentColor" opacity="0.85" text-anchor="middle">128 MiB binding · 256 MiB buffer</text>
  </g>
  <!-- C: clamp -->
  <g>
    <rect x="110" y="176" width="260" height="58" rx="6" fill="var(--teal,#156a73)" fill-opacity="0.10" stroke="currentColor" stroke-width="1.4"/>
    <rect x="110" y="176" width="5" height="58" rx="2.5" fill="var(--teal,#156a73)"/>
    <text x="244" y="200" font-size="13" font-weight="600" fill="currentColor" text-anchor="middle">clamp each requiredLimit</text>
    <text x="244" y="219" font-size="11" fill="currentColor" opacity="0.8" text-anchor="middle">min(requested, adapter ceiling)</text>
  </g>
  <!-- D: decision requestDevice -->
  <g>
    <rect x="110" y="258" width="260" height="66" rx="6" fill="var(--violet,#6a4a9c)" fill-opacity="0.10" stroke="var(--violet,#6a4a9c)" stroke-width="1.6"/>
    <text x="240" y="284" font-size="13" font-weight="600" fill="currentColor" text-anchor="middle">requestDevice(requiredLimits)</text>
    <text x="240" y="304" font-size="11" fill="currentColor" opacity="0.8" text-anchor="middle">resolved device ? OperationError ?</text>
  </g>
  <!-- FALLBACK (right of D) -->
  <g>
    <rect x="525" y="264" width="250" height="56" rx="6" fill="var(--coral,#e0644d)" fill-opacity="0.12" stroke="var(--coral,#e0644d)" stroke-width="1.6"/>
    <text x="650" y="288" font-size="13" font-weight="600" fill="currentColor" text-anchor="middle">FALLBACK route</text>
    <text x="650" y="307" font-size="11" fill="currentColor" opacity="0.85" text-anchor="middle">limit over-request — no retry</text>
  </g>
  <!-- E: decision dataset size -->
  <g>
    <rect x="110" y="348" width="260" height="72" rx="6" fill="var(--violet,#6a4a9c)" fill-opacity="0.10" stroke="var(--violet,#6a4a9c)" stroke-width="1.6"/>
    <text x="240" y="374" font-size="12.5" font-weight="600" fill="currentColor" text-anchor="middle">datasetBytes ≤ negotiated</text>
    <text x="240" y="392" font-size="12.5" font-weight="600" fill="currentColor" text-anchor="middle">maxStorageBufferBindingSize ?</text>
    <text x="240" y="411" font-size="11" fill="currentColor" opacity="0.8" text-anchor="middle">check device.limits, not the request</text>
  </g>
  <!-- chunk (right of E) -->
  <g>
    <rect x="525" y="348" width="250" height="72" rx="6" fill="var(--moss,#4b8b6a)" fill-opacity="0.14" stroke="var(--moss,#4b8b6a)" stroke-width="1.6"/>
    <text x="650" y="372" font-size="12.5" font-weight="600" fill="currentColor" text-anchor="middle">chunk into N = ⌈bytes ÷ bind⌉</text>
    <text x="650" y="391" font-size="11" fill="currentColor" opacity="0.85" text-anchor="middle">one storage buffer per segment</text>
    <text x="650" y="409" font-size="11" fill="currentColor" opacity="0.85" text-anchor="middle">dispatch one compute pass each</text>
  </g>
  <!-- F: single buffer -->
  <g>
    <rect x="110" y="448" width="260" height="56" rx="6" fill="var(--moss,#4b8b6a)" fill-opacity="0.14" stroke="var(--moss,#4b8b6a)" stroke-width="1.6"/>
    <text x="240" y="472" font-size="13" font-weight="600" fill="currentColor" text-anchor="middle">single storage buffer</text>
    <text x="240" y="491" font-size="11" fill="currentColor" opacity="0.85" text-anchor="middle">bind whole · one dispatch</text>
  </g>
  <!-- formula caption -->
  <g font-size="11.5" fill="currentColor">
    <text x="40" y="546" font-weight="600">Per-chunk size formula</text>
    <text x="40" y="567" opacity="0.9">chunkRows = ⌊ ⌊ maxBindBytes ÷ strideBytes ⌋ ÷ WG ⌋ × WG</text>
    <text x="40" y="588" opacity="0.8">Keeps every chunk under the bindable range and an exact multiple of the workgroup size (WG).</text>
  </g>
</svg>

## Runnable reference implementation

<figure>
<svg viewBox="0 0 547 498" role="img" aria-labelledby="lim-chunk-t lim-chunk-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="lim-chunk-t">Deriving a chunk size from the bindable range</title>
  <desc id="lim-chunk-d">Four numbered steps derive a safe chunk size. Step one reads the adapter ceiling for maxStorageBufferBindingSize rather than assuming the 128 mebibyte spec floor. Step two divides that bindable byte count by the per-vertex stride, eight bytes for an interleaved vec2 of longitude and latitude, to get a raw row count. Step three rounds that row count down to an exact multiple of the workgroup size so no dispatch runs a partial tail. Step four multiplies back to bytes and allocates, leaving headroom so a single device loss does not evict the whole scene.</desc>
  <defs>
    <marker id="lim-chunk-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="547" height="498" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">CHUNK DERIVATION · BYTES TO ROWS TO WORKGROUPS</text>
  <circle cx="36" cy="87" r="12" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.6"/>
  <text x="36" y="91" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">1</text>
  <rect x="58" y="44" width="260" height="86" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="188" y="70" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Read the adapter ceiling</text>
  <text x="188" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">adapter.limits</text>
  <text x="188" y="109" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">maxStorageBufferBindingSize</text>
  <text x="344" y="91" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">never assume the 128 MiB floor</text>
  <circle cx="36" cy="199" r="12" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.6"/>
  <text x="36" y="203" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">2</text>
  <rect x="58" y="156" width="260" height="86" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="188" y="182" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Divide by the vertex stride</text>
  <text x="188" y="204" text-anchor="middle" font-size="10.5" fill="var(--ink)">8 B for interleaved vec2&lt;f32&gt;</text>
  <text x="188" y="221" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">16 B once z is carried</text>
  <text x="344" y="203" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">stride is a layout decision</text>
  <line x1="188" y1="132" x2="188" y2="150" stroke="currentColor" stroke-width="2" marker-end="url(#lim-chunk-a)"/>
  <circle cx="36" cy="311" r="12" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.6"/>
  <text x="36" y="315" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">3</text>
  <rect x="58" y="268" width="260" height="86" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="188" y="294" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Round down to a workgroup multiple</text>
  <text x="188" y="316" text-anchor="middle" font-size="10.5" fill="var(--ink)">floor(rows / 256) * 256</text>
  <text x="344" y="315" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">no partial tail dispatch</text>
  <line x1="188" y1="244" x2="188" y2="262" stroke="currentColor" stroke-width="2" marker-end="url(#lim-chunk-a)"/>
  <circle cx="36" cy="423" r="12" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.6"/>
  <text x="36" y="427" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">4</text>
  <rect x="58" y="380" width="260" height="86" rx="10" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="2"/>
  <text x="188" y="406" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Allocate and keep headroom</text>
  <text x="188" y="428" text-anchor="middle" font-size="10.5" fill="var(--ink)">chunkRows * strideBytes</text>
  <text x="188" y="445" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">one chunk per buffer</text>
  <text x="344" y="427" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">device loss evicts one chunk</text>
  <line x1="188" y1="356" x2="188" y2="374" stroke="currentColor" stroke-width="2" marker-end="url(#lim-chunk-a)"/>
  <text x="24" y="486" font-size="10.5" fill="currentColor" opacity="0.78">A chunk that is legal but not a workgroup multiple still runs — it just wastes part of the last dispatch.</text>
</svg>
<figcaption>The derivation runs in that order for a reason: the stride is fixed by the WGSL struct, the workgroup size is fixed by the kernel, and only the row count is free. Solving for rows last is what keeps every dispatch full and every binding legal.</figcaption>
</figure>

The routine below queries the adapter, clamps every requested limit to the hardware ceiling, creates the device, and then sizes the GeoJSON coordinate upload — splitting it into bindable chunks when the negotiated `maxStorageBufferBindingSize` is smaller than the dataset. It is written in TypeScript so the descriptor shapes stay checked against `@webgpu/types`; the spatial-data-specific choices are called out inline.

```typescript
interface GeoGpuContext {
  device: GPUDevice;
  adapter: GPUAdapter;
  maxBindBytes: number;   // largest storage range one bind group can address
  chunkRows: number;      // vertices per chunk, derived from the negotiated limit
}

// Clamp a desired limit to what the adapter actually advertises. Requesting
// above adapter.limits makes requestDevice() reject outright — never degrade.
function clamp(desired: number, ceiling: number): number {
  return Math.min(desired, ceiling);
}

async function initGeoContext(datasetBytes: number, strideBytes = 8): Promise<GeoGpuContext | null> {
  if (!navigator.gpu) return null; // API absent — route to the fallback path.

  // high-performance biases adapter selection toward the discrete GPU, which
  // carries the storage-buffer bandwidth dense vector tiles and point clouds need.
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) return null;

  // Ask for as much as the dataset wants, but never above the adapter ceiling.
  // 256MiB is a pragmatic cap: large enough for a tile, small enough that a
  // device loss does not evict the entire scene at once.
  const requiredLimits: Record<string, number> = {
    maxStorageBufferBindingSize: clamp(256 * 1024 * 1024, adapter.limits.maxStorageBufferBindingSize),
    maxBufferSize: clamp(256 * 1024 * 1024, adapter.limits.maxBufferSize),
    maxComputeWorkgroupSizeX: clamp(256, adapter.limits.maxComputeWorkgroupSizeX),
    maxComputeInvocationsPerWorkgroup: clamp(256, adapter.limits.maxComputeInvocationsPerWorkgroup),
    maxStorageBuffersPerShaderStage: clamp(8, adapter.limits.maxStorageBuffersPerShaderStage),
  };

  let device: GPUDevice;
  try {
    device = await adapter.requestDevice({ requiredLimits });
  } catch (err) {
    console.error("requestDevice rejected:", (err as Error).message);
    return null; // a rejected device is a routing decision, not a retry.
  }

  // Validate the *negotiated* ceiling, not the requested one: the device may
  // have been granted less than asked on constrained or shared hardware.
  const maxBindBytes = device.limits.maxStorageBufferBindingSize;
  if (datasetBytes > maxBindBytes) {
    console.warn(
      `GeoJSON (${datasetBytes} B) exceeds bindable range (${maxBindBytes} B) — chunking.`,
    );
  }

  // chunkRows must keep each chunk under maxBindBytes AND be a multiple of the
  // workgroup size so the final dispatch has no half-empty trailing group.
  const WG = requiredLimits.maxComputeWorkgroupSizeX;
  const rowsPerBind = Math.floor(maxBindBytes / strideBytes);
  const chunkRows = Math.floor(rowsPerBind / WG) * WG;

  device.lost.then((info) => {
    console.warn(`WebGPU device lost (${info.reason}): ${info.message}`);
  });

  return { device, adapter, maxBindBytes, chunkRows };
}

// Upload an interleaved coordinate array as one or more storage buffers, each
// sized to the negotiated binding limit, and dispatch a compute pass per chunk.
function uploadGeoChunks(
  ctx: GeoGpuContext,
  coords: Float32Array,   // [x0, y0, x1, y1, ...] pre-flattened on the backend
  componentsPerVertex = 2,
): GPUBuffer[] {
  const { device, chunkRows } = ctx;
  const elemsPerChunk = chunkRows * componentsPerVertex;
  const buffers: GPUBuffer[] = [];

  for (let offset = 0; offset < coords.length; offset += elemsPerChunk) {
    const slice = coords.subarray(offset, offset + elemsPerChunk);
    // size must be a multiple of 4 (the GPUBuffer alignment minimum); a
    // Float32 slice is inherently 4-byte aligned, so byteLength is already valid.
    const buffer = device.createBuffer({
      size: slice.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      label: `geo-chunk@${offset}`,
    });
    device.queue.writeBuffer(buffer, 0, slice);
    buffers.push(buffer);
  }
  return buffers;
}
```

The load-bearing detail is the two-stage clamp: `clamp()` keeps the *request* legal against `adapter.limits`, and the `datasetBytes > maxBindBytes` check validates the *result* against the data. Both matter, because a device can be granted less than requested on integrated or policy-restricted hardware, and a chunking strategy keyed off the requested number rather than the negotiated one will allocate buffers the device still refuses to bind.

## Parameter and configuration reference

<figure>
<svg viewBox="0 0 878 336" role="img" aria-labelledby="lim-ceil-t lim-ceil-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="lim-ceil-t">Spec floor, typical hardware ceiling, and what to request</title>
  <desc id="lim-ceil-d">A bar chart in mebibytes comparing three values for a single storage buffer binding. The WebGPU specification guarantees only 128 mebibytes on every conformant device. A typical discrete desktop adapter reports a ceiling nearer 2048 mebibytes, though integrated parts sit far lower. The value this page recommends requesting, 256 mebibytes, is drawn between them: comfortably above the floor so a continental tile binds in one piece, and far below the ceiling so the request does not fail on modest hardware.</desc>
  <defs>
    <marker id="lim-ceil-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="878" height="336" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">ONE STORAGE BUFFER BINDING · MiB</text>
  <rect x="148.0" y="58" width="40.0" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="24" y="76" font-size="11.5" font-weight="700" fill="currentColor">Spec floor</text>
  <text x="24" y="92" font-size="11.5" font-weight="700" fill="currentColor">guaranteed</text>
  <text x="198" y="83" font-size="11" fill="currentColor" opacity="0.9">128 MiB</text>
  <rect x="148.0" y="126" width="80.0" height="42" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="24" y="144" font-size="11.5" font-weight="700" fill="currentColor">Requested here</text>
  <text x="24" y="160" font-size="11.5" font-weight="700" fill="currentColor">portable</text>
  <text x="238" y="151" font-size="11" fill="currentColor" opacity="0.9">256 MiB</text>
  <rect x="148.0" y="194" width="640.0" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="212" font-size="11.5" font-weight="700" fill="currentColor">Discrete ceiling</text>
  <text x="24" y="228" font-size="11.5" font-weight="700" fill="currentColor">reported</text>
  <text x="798" y="219" font-size="11" fill="currentColor" opacity="0.9">2048 MiB</text>
  <line x1="148" y1="256" x2="788" y2="256" stroke="currentColor" stroke-width="1.2" opacity="0.5"/>
  <text x="148" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">0</text>
  <text x="308" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">512</text>
  <text x="468" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">1024</text>
  <text x="628" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">1536</text>
  <text x="788" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">2048 MiB</text>
  <rect x="148" y="295" width="11" height="11" rx="2" fill="var(--coral-soft)" stroke="var(--coral)"/>
  <text x="165" y="304" font-size="10" fill="currentColor" opacity="0.85">spec-guaranteed floor</text>
  <rect x="299" y="295" width="11" height="11" rx="2" fill="var(--teal-soft)" stroke="var(--teal)"/>
  <text x="316" y="304" font-size="10" fill="currentColor" opacity="0.85">the request this page makes</text>
  <rect x="481" y="295" width="11" height="11" rx="2" fill="var(--moss-soft)" stroke="var(--moss)"/>
  <text x="498" y="304" font-size="10" fill="currentColor" opacity="0.85">adapter ceiling</text>
  <text x="24" y="330" font-size="10.5" fill="currentColor" opacity="0.78">An integrated GPU may report a ceiling below 256 MiB — probe, do not assume.</text>
</svg>
<figcaption>Requesting is not allocating, but it is a promise: the value has to clear the size of one chunk and stay under the ceiling of the weakest device you intend to support. 256 MiB does both on every adapter tested here.</figcaption>
</figure>

Every tunable value in the routine above, with guidance for large vector workloads:

| Parameter | Default here | Spatial-workload guidance |
|---|---|---|
| `maxStorageBufferBindingSize` request | `256 MiB` | The spec-guaranteed floor is only 128 MiB; raise toward the adapter ceiling for whole-tile binding, but keep per-binding size modest so one device loss does not evict the entire scene. |
| `maxBufferSize` request | `256 MiB` | Hardware tops out near 2 GiB (2^31) on most current GPUs, never the 4 GiB a naive default assumes. Bound it to the largest single chunk you will allocate. |
| `maxComputeWorkgroupSizeX` | `256` | 256 invocations balance occupancy against register pressure for per-vertex transform/cull kernels; multiples of the wavefront (32 NVIDIA / 64 AMD) avoid wasted lanes. |
| `maxComputeInvocationsPerWorkgroup` | `256` | Must be ≥ the product of your workgroup dimensions; over-requesting forces a device rejection on low-end parts. |
| `maxStorageBuffersPerShaderStage` | `8` | One stage rarely needs more than coords + attributes + index + output; 8 leaves headroom without inflating the descriptor. |
| `strideBytes` | `8` | Bytes per vertex — 8 for interleaved `vec2<f32>` lon/lat, 16 if you carry `z` plus a padding lane for `vec4<f32>` alignment. Drives `chunkRows`. |
| `chunkRows` | derived | `floor(floor(maxBindBytes / strideBytes) / WG) * WG` — keeps every chunk under the bindable range *and* an exact multiple of the workgroup size. |
| `powerPreference` | `"high-performance"` | Prefers the discrete adapter for dense geometry; use `"low-power"` only for static low-zoom overviews on laptops. |

The `strideBytes` you pick is not a private frontend choice — it is the byte layout the data layer must serialize against, governed by the [memory alignment](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) rules for spatial buffers. The negotiation itself assumes a device handle is already in hand; the bounded acquisition loop that produces one is covered in [device polling](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/setting-up-webgpu-device-polling-for-gis-apps/), and the broader handshake in [initializing WebGPU devices for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/).

## Failure modes specific to large-GeoJSON limit negotiation

- **`OperationError` from `requestDevice()` — limit over-request.** Cause: a `requiredLimits` value exceeds `adapter.limits` (commonly assuming 4 GiB `maxBufferSize` or 512 MiB binding on integrated hardware). Detection: the `try/catch` around `requestDevice` fires before any buffer is touched. Fix: clamp every requested limit to the adapter ceiling first, as the reference does, and log the requested-versus-granted pair so over-requests surface in telemetry rather than as a blank map.
- **`GPUValidationError` on `setBindGroup()` — binding exceeds negotiated range.** Cause: a coordinate buffer larger than `device.limits.maxStorageBufferBindingSize` is bound whole because chunking was keyed off the requested rather than the negotiated limit. Detection: wrap the bind/dispatch block in `device.pushErrorScope("validation")` and `await device.popErrorScope()`. Fix: chunk against `device.limits.maxStorageBufferBindingSize` and dispatch one compute pass per chunk.
- **Out-of-memory on `createBuffer()` — VRAM exhausted by total allocation.** Cause: every chunk fits the per-binding limit, but the *sum* of in-flight chunk buffers plus output buffers exceeds VRAM. Detection: `device.pushErrorScope("out-of-memory")` returns a non-null error after allocation. Fix: stream chunks through a small pool of reused buffers instead of allocating all chunks at once; release transformed chunks before uploading the next zoom level.
- **Misaligned chunk size — silent garbage at chunk boundaries.** Cause: `chunkRows` is not a multiple of the workgroup size, so the last dispatch covers a partial group and reads past the slice, or a non-4-byte `size` is rejected. Detection: incorrect vertices only at the tail of each chunk; or a validation error on `createBuffer`. Fix: round `chunkRows` down to a workgroup multiple (the reference does this) and keep `size` a multiple of 4 bytes.

## Backend / Python interop note

The negotiated `maxStorageBufferBindingSize` is the chunk boundary the Python data layer must respect. A backend that serializes a continental coordinate array as one JSON blob forces the frontend to parse and re-flatten on the main thread and then discover the result will not bind. Pre-flatten server-side to interleaved `float32`, mirror the frontend's binding ceiling exactly, and emit pre-chunked binary the frontend maps straight to storage buffers:

```python
import numpy as np
import pyarrow as pa

MAX_STORAGE_BINDING = 256 * 1024 * 1024  # mirror the frontend clamp exactly
WORKGROUP = 256                          # mirror maxComputeWorkgroupSizeX

def chunk_geojson_coords(xy: np.ndarray) -> tuple[list[pa.Buffer], int]:
    """Split an (N, 2) lon/lat array into GPU-bindable, workgroup-aligned chunks."""
    xy = np.ascontiguousarray(xy, dtype=np.float32)   # interleaved x,y,x,y...
    stride = xy.dtype.itemsize * xy.shape[1]          # 8 bytes per vertex
    rows_per_bind = MAX_STORAGE_BINDING // stride
    chunk_rows = (rows_per_bind // WORKGROUP) * WORKGROUP  # align to workgroup
    chunks = [
        pa.py_buffer(xy[i : i + chunk_rows].tobytes())
        for i in range(0, len(xy), chunk_rows)
    ]
    return chunks, chunk_rows
```

Carry `stride` and `chunk_rows` in the response (a GeoParquet metadata field or an Arrow schema field) so the frontend allocates each storage buffer at exactly the negotiated size, with no runtime realignment. Keep [RFC 7946](https://datatracker.ietf.org/doc/html/rfc7946) lon/lat ordering inside each interleaved pair while stripping the nested JSON envelope entirely — the GPU only ever sees the flat coordinate stream.

## Related

- [WebGPU Compute vs Render Pipeline Fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) — the pipeline boundary the negotiated limits feed.
- [Memory Alignment for Spatial Data Buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) — the stride and 16-byte rules the chunk layout must satisfy.
- [Setting Up WebGPU Device Polling for GIS Apps](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/setting-up-webgpu-device-polling-for-gis-apps/) — the bounded acquisition loop that produces the device this routine negotiates.
- [Browser Support & Fallback Routing Strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/) — where a rejected device or absent adapter reroutes the session.
- [WebGPU Architecture for Spatial Visualization](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/) — the architectural overview these limits sit within.

Up: [WebGPU Compute vs Render Pipeline Fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/)
