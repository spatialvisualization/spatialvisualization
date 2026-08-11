---
title: "WebGPU Browser Support & Fallback Routing Strategies"
description: "Capability-aware routing for spatial visualization: adapter probing, a tiered WebGPU to WebGL2 to Canvas2D state machine, and telemetry-driven budgeting."
slug: browser-support-fallback-routing-strategies
type: guide
breadcrumb: "Browser Support & Fallback Routing"
datePublished: 2025-09-22
dateModified: 2026-06-26
---

# Browser Support & Fallback Routing Strategies for Spatial Visualization Pipelines

A spatial application that renders continental vector tiles, LiDAR point clouds, or animated choropleths cannot assume the browser in front of it will hand back a conformant `GPUDevice`. WebGPU now ships in every major engine, but the real deployment surface is wider than the spec badge suggests: enterprise group policy disables hardware acceleration, headless Linux runners expose no adapter, older integrated GPUs report `maxStorageBufferBindingSize` well below what a 256 MB tile buffer needs, and software adapters silently fall back to a path too slow to hold a frame budget. The concrete scenario this page addresses is the moment `navigator.gpu.requestAdapter()` either returns `null` or returns an adapter whose limits cannot carry the dataset you intend to load — and how to route that session into a degraded but correct render path instead of presenting a blank canvas. This builds directly on the [WebGPU Architecture for Spatial Visualization](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/) overview, where capability negotiation is the first stage of the pipeline.

## Prerequisites

Before implementing the routing layer described here, you should have the following in place:

1. **WebGPU device-initialization fundamentals** — you understand the `requestAdapter()` → `requestDevice()` handshake and how to request non-default limits, covered in [Initializing WebGPU Devices for GIS Workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/).
2. **A working WebGL2 render path** — fallback routing is only useful if you have a Tier 2 renderer to route to. You need vertex/fragment GLSL ES 3.0 shaders, transform-feedback or instanced draw paths, and a context-loss handler already implemented.
3. **Target browser matrix** — Chrome/Edge 113+, Firefox 141+ (WebGPU on by default on Windows), and Safari 26+ ship WebGPU; below those versions, or with `chrome://flags` acceleration disabled, you are on WebGL2. Treat anything older than WebGL2 (no `WebGL2RenderingContext`) as the Canvas 2D tier.
4. **Data-format assumptions** — your spatial payloads arrive as typed arrays (coordinate pairs as `Float32Array`, indices as `Uint32Array`) packed to a known stride. The translation layer below assumes you control that packing, ideally from a GeoParquet/Arrow decode step on the backend.
5. **A frame budget target** — interactive panning needs each frame inside 16.6 ms (60 fps); pick the degradation thresholds in the telemetry section relative to that number.

## Capability Probing & Adapter Validation

Before instantiating any device, probe adapter capabilities with precision rather than trusting feature presence alone. `navigator.gpu.requestAdapter()` returns `null` in unsupported environments, but a successful acquisition still requires validating `limits`, `features`, and queue behavior against the specific spatial workload. GIS pipelines commonly need `bgra8unorm-storage` for storage-texture compositing, `timestamp-query` for frame profiling, `float32-filterable` for high-precision elevation sampling, and a `maxStorageBufferBindingSize` large enough to bind a tile's coordinate array in one pass. When probing fails — or when limits fall below threshold, for example `maxTextureDimension2D < 8192` or a `maxBufferSize` smaller than the largest tile you stream — the routing layer must intercept initialization and select a degraded path. This gating decides how the [compute and render pipelines](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) are partitioned across supported and unsupported runtimes, because a tier without compute support cannot run on-GPU spatial joins at all.

The probe runs asynchronously during application bootstrap and resolves to a tier decision plus the limits payload the renderer needs downstream:

```typescript
type RenderTier = "webgpu" | "webgl2" | "canvas2d";

interface ProbeResult {
  tier: RenderTier;
  reason: string;
  limits?: GPUSupportedLimits;
  features?: GPUSupportedFeatures;
}

// GIS thresholds: a single continental tile buffer plus its spatial index
// must fit in one storage binding; textures must hold a 16k atlas.
const MIN_STORAGE_BINDING = 268_435_456; // 256 MiB
const MIN_TEXTURE_DIM = 16_384;

async function probeSpatialCapabilities(): Promise<ProbeResult> {
  if (!navigator.gpu) {
    return { tier: probeWebGL2(), reason: "navigator.gpu missing" };
  }

  // A hung driver must not stall startup: race the request against a timeout.
  const adapter = await Promise.race([
    navigator.gpu.requestAdapter({ powerPreference: "high-performance" }),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500)),
  ]);

  if (!adapter) {
    return { tier: probeWebGL2(), reason: "adapter null or timed out" };
  }

  const { limits, features } = adapter;
  const meetsGISThreshold =
    limits.maxStorageBufferBindingSize >= MIN_STORAGE_BINDING &&
    limits.maxTextureDimension2D >= MIN_TEXTURE_DIM &&
    features.has("bgra8unorm-storage");

  return meetsGISThreshold
    ? { tier: "webgpu", reason: "conformant adapter", limits, features }
    : { tier: probeWebGL2(), reason: "limits below GIS threshold", limits, features };
}

function probeWebGL2(): RenderTier {
  if (typeof WebGL2RenderingContext === "undefined") return "canvas2d";
  const probe = document.createElement("canvas");
  return probe.getContext("webgl2") ? "webgl2" : "canvas2d";
}
```

Note the `Promise.race` guard: `GPURequestAdapterOptions` does not accept an `AbortSignal`, so a wrapped timeout is the only way to keep a stalled adapter request from blocking first paint. The same retry-and-timeout discipline applies during device acquisition, where transient driver load can reject `requestDevice()` — see [Setting Up WebGPU Device Polling for GIS Apps](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/setting-up-webgpu-device-polling-for-gis-apps/) for the retry-orchestration pattern.

## API & Threshold Reference

The routing decision is driven by a small set of adapter limits and features. The table below lists the gating values that matter for spatial workloads, the spec-guaranteed default, and the action the router takes when the reported value falls short.

| Limit / feature | Spec default (guaranteed) | GIS threshold used here | Action when below threshold |
| --- | --- | --- | --- |
| `maxBufferSize` | 268,435,456 (256 MiB) | ≥ largest tile buffer | Split tiles, or drop to WebGL2 if splitting breaks indexing |
| `maxStorageBufferBindingSize` | 134,217,728 (128 MiB) | 268,435,456 (256 MiB) | Drop to WebGL2 (no large compute-bound spatial join) |
| `maxTextureDimension2D` | 8,192 | 16,384 | Reduce atlas size or drop to WebGL2 |
| `maxComputeWorkgroupsPerDimension` | 65,535 | per-feature dispatch count | Tile the dispatch, or drop compute stage |
| `bgra8unorm-storage` (feature) | optional | required for storage compositing | Use render-pass compositing instead |
| `timestamp-query` (feature) | optional | desired for profiling | Disable GPU profiling; keep `rAF` telemetry |
| `float32-filterable` (feature) | optional | desired for elevation | Sample nearest, or quantize to f16 |
| `WebGL2RenderingContext` | n/a (browser global) | must exist for Tier 2 | Drop to Canvas 2D tier |

Keep this table as the single source of truth for thresholds; the probe constants above and the router below should read from the same values so a policy change is a one-line edit.

## Routing Architecture & State Machine Design

<svg viewBox="0 0 1180 520" role="img" aria-labelledby="route-title route-desc" xmlns="http://www.w3.org/2000/svg" style="max-width:100%;height:auto;font-family:var(--font-sans,system-ui,sans-serif)">
  <title id="route-title">Capability-aware tier routing state machine</title>
  <desc id="route-desc">A top-down decision chain. App bootstrap checks whether navigator.gpu is defined; if yes it checks whether requestAdapter resolves; if yes it checks whether adapter limits meet the GIS thresholds; if all three pass the session routes to Tier 1 WebGPU with compute and render pipelines. Any failing check — navigator.gpu missing, adapter null or timed out, or limits below threshold — diverts to a WebGL2 context check. If a WebGL2 context is creatable the session routes to Tier 2 WebGL2 with transform feedback and instanced draw; otherwise it routes to Tier 3 Canvas 2D CPU raster fallback.</desc>
  <defs>
    <marker id="route-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0,0 L10,5 L0,10 z" fill="currentColor"></path>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="1180" height="520" fill="var(--canvas,#fbf8f2)"/>
  <!-- connectors -->
  <g fill="none" stroke="currentColor" stroke-width="2" opacity="0.7">
    <line x1="170" y1="70" x2="170" y2="94" marker-end="url(#route-arrow)"></line>
    <line x1="170" y1="156" x2="170" y2="190" marker-end="url(#route-arrow)"></line>
    <line x1="170" y1="252" x2="170" y2="286" marker-end="url(#route-arrow)"></line>
    <line x1="170" y1="348" x2="170" y2="390" marker-end="url(#route-arrow)"></line>
    <path d="M280,126 H440"></path>
    <path d="M280,222 H440"></path>
    <path d="M440,126 V318"></path>
    <path d="M280,318 H558" marker-end="url(#route-arrow)"></path>
    <path d="M800,300 H850 V226 H878" marker-end="url(#route-arrow)"></path>
    <path d="M800,336 H850 V438 H878" marker-end="url(#route-arrow)"></path>
  </g>
  <!-- branch labels -->
  <g font-size="11" fill="currentColor" opacity="0.85">
    <text x="178" y="180">yes</text>
    <text x="178" y="276">yes</text>
    <text x="178" y="372">yes</text>
    <text x="298" y="118">no</text>
    <text x="298" y="214">no</text>
    <text x="332" y="311">below threshold</text>
    <text x="858" y="250">yes</text>
    <text x="858" y="420">no</text>
  </g>
  <!-- start -->
  <g>
    <rect x="60" y="24" width="220" height="46" rx="23" fill="currentColor" fill-opacity="0.08" stroke="currentColor" stroke-opacity="0.35"></rect>
    <text x="170" y="52" text-anchor="middle" font-size="13" font-weight="600" fill="currentColor">App bootstrap</text>
  </g>
  <!-- gates -->
  <g>
    <rect x="60" y="96" width="220" height="60" rx="10" fill="currentColor" fill-opacity="0.04" stroke="currentColor" stroke-opacity="0.4"></rect>
    <text x="170" y="131" text-anchor="middle" font-size="13" fill="currentColor">navigator.gpu defined?</text>
  </g>
  <g>
    <rect x="60" y="192" width="220" height="60" rx="10" fill="currentColor" fill-opacity="0.04" stroke="currentColor" stroke-opacity="0.4"></rect>
    <text x="170" y="227" text-anchor="middle" font-size="13" fill="currentColor">requestAdapter() resolves?</text>
  </g>
  <g>
    <rect x="60" y="288" width="220" height="60" rx="10" fill="currentColor" fill-opacity="0.04" stroke="currentColor" stroke-opacity="0.4"></rect>
    <text x="170" y="323" text-anchor="middle" font-size="13" fill="currentColor">limits meet GIS thresholds?</text>
  </g>
  <g>
    <text x="680" y="280" text-anchor="middle" font-size="11" fill="currentColor" opacity="0.7">any failing check routes here</text>
    <rect x="560" y="288" width="240" height="60" rx="10" fill="currentColor" fill-opacity="0.04" stroke="currentColor" stroke-opacity="0.4"></rect>
    <text x="680" y="323" text-anchor="middle" font-size="13" fill="currentColor">WebGL2 context creatable?</text>
  </g>
  <!-- Tier 1 (teal) -->
  <g>
    <rect x="60" y="392" width="220" height="92" rx="10" fill="#156a73" fill-opacity="0.10" stroke="currentColor" stroke-opacity="0.25"></rect>
    <rect x="68" y="404" width="4" height="68" rx="2" fill="#156a73"></rect>
    <text x="84" y="428" font-size="13" font-weight="600" fill="currentColor">Tier 1 &#8212; WebGPU</text>
    <text x="84" y="450" font-size="10.5" fill="currentColor" opacity="0.8">compute + render</text>
    <text x="84" y="466" font-size="10.5" fill="currentColor" opacity="0.8">pipelines</text>
  </g>
  <!-- Tier 2 (gold) -->
  <g>
    <rect x="878" y="180" width="240" height="92" rx="10" fill="#d99b27" fill-opacity="0.12" stroke="currentColor" stroke-opacity="0.25"></rect>
    <rect x="886" y="192" width="4" height="68" rx="2" fill="#d99b27"></rect>
    <text x="902" y="214" font-size="13" font-weight="600" fill="currentColor">Tier 2 &#8212; WebGL2</text>
    <text x="902" y="236" font-size="10.5" fill="currentColor" opacity="0.8">transform feedback +</text>
    <text x="902" y="252" font-size="10.5" fill="currentColor" opacity="0.8">instanced draw</text>
  </g>
  <!-- Tier 3 (coral) -->
  <g>
    <rect x="878" y="392" width="240" height="92" rx="10" fill="#e0644d" fill-opacity="0.10" stroke="currentColor" stroke-opacity="0.25"></rect>
    <rect x="886" y="404" width="4" height="68" rx="2" fill="#e0644d"></rect>
    <text x="902" y="428" font-size="13" font-weight="600" fill="currentColor">Tier 3 &#8212; Canvas 2D</text>
    <text x="902" y="450" font-size="10.5" fill="currentColor" opacity="0.8">CPU raster fallback</text>
  </g>
</svg>

A production routing strategy decouples pipeline logic from the underlying graphics API. The router resolves the tier once, then exposes a uniform renderer interface so downstream visualization modules — layer managers, tile schedulers, interaction handlers — never branch on which API is live. The interface normalizes the three operations that differ across runtimes: buffer upload, shader-module compilation, and the draw/dispatch call.

```typescript
interface SpatialRenderer {
  readonly tier: RenderTier;
  uploadCoordinates(data: Float32Array, stride: number): GpuHandle;
  compilePass(name: string): Promise<void>;
  drawFrame(view: ViewState): void;
  destroy(): void;
}

async function createRenderer(canvas: HTMLCanvasElement): Promise<SpatialRenderer> {
  const probe = await probeSpatialCapabilities();
  switch (probe.tier) {
    case "webgpu":
      return new WebGPURenderer(canvas, probe.limits!, probe.features!);
    case "webgl2":
      return new WebGL2Renderer(canvas); // transform feedback + instancing
    case "canvas2d":
      return new Canvas2DRenderer(canvas); // CPU raster, last resort
  }
}
```

When WebGPU initializes, the renderer routes spatial datasets through compute shaders for parallelized spatial joins and tile aggregation. If the probe reported sufficient adapter limits but the device later reports an inadequate compute queue, the WebGPU renderer can itself fall back internally to render-pass-driven rasterization with instanced geometry — a same-tier degradation that avoids tearing down the whole context. The detailed mechanics of the Tier 2 path — context negotiation, GLSL shader supply, and precision-preserving uploads — live in [Implementing WebGL2 Fallbacks When WebGPU Fails](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/implementing-webgl2-fallbacks-when-webgpu-fails/).

## Fallback Tier Implementation & Data Translation

When the router selects a lower tier, spatial data structures must be translated without losing coordinate precision. WebGPU's native buffer alignment rules differ significantly from WebGL2's `ARRAY_BUFFER` constraints and from a CPU typed-array layout. A `vec4<f32>` coordinate that the WebGPU path expects 16-byte aligned packs differently into a WebGL2 attribute buffer, and a `mat4x4<f32>` transform that satisfies WGSL's per-column alignment must be re-strided for a GLSL `mat4` uniform. The translation layer implements a dynamic stride calculator that remaps `vec4` coordinates and `mat4` matrices to the target runtime's memory model, so the same decoded GeoParquet payload feeds every tier.

```typescript
// Re-stride a WebGPU-aligned coordinate buffer for a WebGL2 attribute buffer.
// WebGPU pads each vertex struct to a 16-byte boundary; WebGL2 wants tight packing.
function repackForWebGL2(src: Float32Array, gpuStrideBytes: number): Float32Array {
  const gpuStride = gpuStrideBytes / 4;       // floats per vertex on the GPU path
  const glStride = 4;                          // x, y, z, attr — tightly packed
  const count = src.length / gpuStride;
  const out = new Float32Array(count * glStride);
  for (let i = 0; i < count; i++) {
    const s = i * gpuStride;
    const d = i * glStride;
    out[d] = src[s];         // longitude / projected x
    out[d + 1] = src[s + 1]; // latitude / projected y
    out[d + 2] = src[s + 2]; // elevation
    out[d + 3] = src[s + 3]; // packed attribute (ignore trailing GPU padding)
  }
  return out;
}
```

<svg viewBox="0 0 1010 290" role="img" aria-labelledby="stride-title stride-desc" xmlns="http://www.w3.org/2000/svg" style="max-width:100%;height:auto;font-family:var(--font-sans,system-ui,sans-serif)">
  <title id="stride-title">Cross-tier coordinate re-strider</title>
  <desc id="stride-desc">Two memory layouts of the same two vertices. The top row is the WebGPU buffer with an eight-float, sixteen-byte-aligned stride per vertex: four meaningful lanes (x, y, z, attr) followed by four padding floats. The bottom row is the WebGL2 attribute buffer with a tight four-float stride and no padding. Arrows map each kept lane of both vertices from the padded source to the tightly packed destination, showing the second vertex shifting left as the trailing GPU padding is dropped.</desc>
  <defs>
    <marker id="stride-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M0,0 L10,5 L0,10 z" fill="currentColor"></path>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="1010" height="290" fill="var(--canvas,#fbf8f2)"/>
  <text x="30" y="22" font-size="12" font-weight="600" fill="currentColor">Re-striding a vertex buffer from the WebGPU layout to the WebGL2 layout</text>
  <!-- GPU row label -->
  <text x="30" y="56" font-size="11" fill="currentColor" opacity="0.85">WebGPU buffer &#8212; 16-byte aligned, 8-float stride</text>
  <!-- GPU cells -->
  <g font-size="12" text-anchor="middle">
    <!-- vertex 0 kept -->
    <rect x="30" y="66" width="58" height="46" rx="4" fill="#156a73" fill-opacity="0.14" stroke="currentColor" stroke-opacity="0.35"></rect><text x="59" y="94" fill="currentColor">x</text>
    <rect x="88" y="66" width="58" height="46" rx="4" fill="#156a73" fill-opacity="0.14" stroke="currentColor" stroke-opacity="0.35"></rect><text x="117" y="94" fill="currentColor">y</text>
    <rect x="146" y="66" width="58" height="46" rx="4" fill="#156a73" fill-opacity="0.14" stroke="currentColor" stroke-opacity="0.35"></rect><text x="175" y="94" fill="currentColor">z</text>
    <rect x="204" y="66" width="58" height="46" rx="4" fill="#156a73" fill-opacity="0.14" stroke="currentColor" stroke-opacity="0.35"></rect><text x="233" y="94" fill="currentColor">a</text>
    <!-- vertex 0 pad -->
    <rect x="262" y="66" width="58" height="46" rx="4" fill="currentColor" fill-opacity="0.04" stroke="currentColor" stroke-opacity="0.2"></rect><text x="291" y="93" font-size="9" fill="currentColor" opacity="0.55">pad</text>
    <rect x="320" y="66" width="58" height="46" rx="4" fill="currentColor" fill-opacity="0.04" stroke="currentColor" stroke-opacity="0.2"></rect><text x="349" y="93" font-size="9" fill="currentColor" opacity="0.55">pad</text>
    <rect x="378" y="66" width="58" height="46" rx="4" fill="currentColor" fill-opacity="0.04" stroke="currentColor" stroke-opacity="0.2"></rect><text x="407" y="93" font-size="9" fill="currentColor" opacity="0.55">pad</text>
    <rect x="436" y="66" width="58" height="46" rx="4" fill="currentColor" fill-opacity="0.04" stroke="currentColor" stroke-opacity="0.2"></rect><text x="465" y="93" font-size="9" fill="currentColor" opacity="0.55">pad</text>
    <!-- vertex 1 kept -->
    <rect x="494" y="66" width="58" height="46" rx="4" fill="#156a73" fill-opacity="0.14" stroke="currentColor" stroke-opacity="0.35"></rect><text x="523" y="94" fill="currentColor">x</text>
    <rect x="552" y="66" width="58" height="46" rx="4" fill="#156a73" fill-opacity="0.14" stroke="currentColor" stroke-opacity="0.35"></rect><text x="581" y="94" fill="currentColor">y</text>
    <rect x="610" y="66" width="58" height="46" rx="4" fill="#156a73" fill-opacity="0.14" stroke="currentColor" stroke-opacity="0.35"></rect><text x="639" y="94" fill="currentColor">z</text>
    <rect x="668" y="66" width="58" height="46" rx="4" fill="#156a73" fill-opacity="0.14" stroke="currentColor" stroke-opacity="0.35"></rect><text x="697" y="94" fill="currentColor">a</text>
    <!-- vertex 1 pad -->
    <rect x="726" y="66" width="58" height="46" rx="4" fill="currentColor" fill-opacity="0.04" stroke="currentColor" stroke-opacity="0.2"></rect><text x="755" y="93" font-size="9" fill="currentColor" opacity="0.55">pad</text>
    <rect x="784" y="66" width="58" height="46" rx="4" fill="currentColor" fill-opacity="0.04" stroke="currentColor" stroke-opacity="0.2"></rect><text x="813" y="93" font-size="9" fill="currentColor" opacity="0.55">pad</text>
    <rect x="842" y="66" width="58" height="46" rx="4" fill="currentColor" fill-opacity="0.04" stroke="currentColor" stroke-opacity="0.2"></rect><text x="871" y="93" font-size="9" fill="currentColor" opacity="0.55">pad</text>
    <rect x="900" y="66" width="58" height="46" rx="4" fill="currentColor" fill-opacity="0.04" stroke="currentColor" stroke-opacity="0.2"></rect><text x="929" y="93" font-size="9" fill="currentColor" opacity="0.55">pad</text>
  </g>
  <!-- mapping arrows -->
  <g fill="none" stroke="currentColor" stroke-width="1.6" opacity="0.6" marker-end="url(#stride-arrow)">
    <line x1="59" y1="113" x2="59" y2="187"></line>
    <line x1="117" y1="113" x2="117" y2="187"></line>
    <line x1="175" y1="113" x2="175" y2="187"></line>
    <line x1="233" y1="113" x2="233" y2="187"></line>
    <line x1="523" y1="113" x2="291" y2="187"></line>
    <line x1="581" y1="113" x2="349" y2="187"></line>
    <line x1="639" y1="113" x2="407" y2="187"></line>
    <line x1="697" y1="113" x2="465" y2="187"></line>
  </g>
  <!-- GL row label -->
  <text x="30" y="180" font-size="11" fill="currentColor" opacity="0.85">WebGL2 attribute buffer &#8212; tight 4-float stride</text>
  <!-- GL cells -->
  <g font-size="12" text-anchor="middle">
    <rect x="30" y="188" width="58" height="46" rx="4" fill="#d99b27" fill-opacity="0.14" stroke="currentColor" stroke-opacity="0.35"></rect><text x="59" y="216" fill="currentColor">x</text>
    <rect x="88" y="188" width="58" height="46" rx="4" fill="#d99b27" fill-opacity="0.14" stroke="currentColor" stroke-opacity="0.35"></rect><text x="117" y="216" fill="currentColor">y</text>
    <rect x="146" y="188" width="58" height="46" rx="4" fill="#d99b27" fill-opacity="0.14" stroke="currentColor" stroke-opacity="0.35"></rect><text x="175" y="216" fill="currentColor">z</text>
    <rect x="204" y="188" width="58" height="46" rx="4" fill="#d99b27" fill-opacity="0.14" stroke="currentColor" stroke-opacity="0.35"></rect><text x="233" y="216" fill="currentColor">a</text>
    <rect x="262" y="188" width="58" height="46" rx="4" fill="#d99b27" fill-opacity="0.14" stroke="currentColor" stroke-opacity="0.35"></rect><text x="291" y="216" fill="currentColor">x</text>
    <rect x="320" y="188" width="58" height="46" rx="4" fill="#d99b27" fill-opacity="0.14" stroke="currentColor" stroke-opacity="0.35"></rect><text x="349" y="216" fill="currentColor">y</text>
    <rect x="378" y="188" width="58" height="46" rx="4" fill="#d99b27" fill-opacity="0.14" stroke="currentColor" stroke-opacity="0.35"></rect><text x="407" y="216" fill="currentColor">z</text>
    <rect x="436" y="188" width="58" height="46" rx="4" fill="#d99b27" fill-opacity="0.14" stroke="currentColor" stroke-opacity="0.35"></rect><text x="465" y="216" fill="currentColor">a</text>
  </g>
  <text x="30" y="266" font-size="10.5" fill="currentColor" opacity="0.75">Kept lanes (x, y, z, attr) repack tightly; trailing GPU padding is dropped &#8212; a wrong stride smears every later vertex diagonally.</text>
</svg>

Getting the stride wrong is the single most common source of visual tearing in large coordinate reference systems: an off-by-one float in the stride shifts every subsequent vertex, smearing geometry diagonally across the viewport. Because the alignment contract is shared between the GPU upload path and this re-strider, treat the [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) rules as the authority for the source layout and derive the fallback stride from it rather than hand-coding both ends.

## Shader Translation & Build-Time Optimization

Runtime shader compilation introduces unacceptable latency during initial map load — a cold WGSL-to-GLSL transpile on the main thread can cost tens of milliseconds per module while the user stares at a blank tile grid. Pre-compile WGSL to GLSL ES 3.0 during the build phase using a translation tool such as [Naga](https://github.com/gfx-rs/wgpu/tree/trunk/naga) (the shader-translation library inside the wgpu repository) or a custom AST transformer, and ship both the WGSL and the validated GLSL variants as build artifacts. The WebGL2 tier then loads optimized, pre-validated modules with no parse overhead at runtime. For the CPU tier, the Canvas 2D renderer leans on `OffscreenCanvas` with `CanvasRenderingContext2D` for baseline vector rendering, reserving any available GPU context purely for heavy tile compositing.

This build-time split also keeps the two render paths semantically aligned: when the same source shader produces both targets, a projection or culling change is made once and propagates to every tier, rather than drifting between a hand-written GLSL fallback and the canonical WGSL.

## Memory & Performance Implications

Each tier has a distinct cost profile, and the router's job is partly to keep a session on the tier whose profile fits the device:

- **VRAM footprint.** The WebGPU tier holds the full coordinate buffer (≈256 MB for a dense continental tile set), its spatial index, and intermediate compute outputs in device memory simultaneously. On an adapter near the threshold, this is exactly the budget that overflows; the WebGL2 tier sidesteps the compute-output buffers but cannot bind the full coordinate array in one storage binding, which is why large on-GPU spatial joins are a Tier 1 exclusive — see [configuring adapter limits for large GeoJSON](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/how-to-configure-webgpu-adapter-limits-for-large-geojson/).
- **CPU↔GPU transfer cost.** Every `queue.writeBuffer` (WebGPU) or `bufferData` (WebGL2) is a PCIe copy. The re-strider above runs on the CPU and adds one full pass over the vertex array per tile on the fallback path; for streaming workloads, move it into the GeoParquet decode worker so it overlaps with network fetch rather than blocking the frame.
- **Workgroup sizing.** On Tier 1, size compute dispatches so `@workgroup_size` totals stay within `maxComputeInvocationsPerWorkgroup` (256 by default) and the per-feature dispatch count stays under `maxComputeWorkgroupsPerDimension`. A spatial kernel that maps one invocation to one feature must tile its dispatch when feature counts exceed 65,535 — a constraint the WebGL2 tier never hits because it never dispatches compute.
- **Frame budget.** The Canvas 2D tier cannot hold 60 fps for dense geometry; treat it as a correctness floor (the map draws and stays interactive at reduced detail), not a performance target.

## Telemetry & Frame Budgeting

<figure>
<svg viewBox="0 0 519 430" role="img" aria-labelledby="route-watchdog-t route-watchdog-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="route-watchdog-t">What the frame watchdog reaches for, in order</title>
  <desc id="route-watchdog-d">Four escalating responses to a tier that keeps missing the frame budget. The first response lowers the tile level of detail, which is cheap and reversible. The second disables compute-driven spatial indexing and falls back to a CPU index, which costs throughput but keeps the API. The third substitutes static pre-baked meshes for dynamic geometry. Only the fourth changes rendering tier outright, because a tier change rebuilds every pipeline and buffer and is visible to the user as a stall.</desc>
  <defs>
    <marker id="route-watchdog-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="519" height="430" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">WATCHDOG ESCALATION · CHEAPEST FIRST</text>
  <circle cx="36" cy="78" r="12" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.6"/>
  <text x="36" y="82" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">1</text>
  <rect x="58" y="44" width="225" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="170" y="70" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Lower the tile level of detail</text>
  <text x="170" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">reversible within a frame</text>
  <text x="309" y="82" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">first response, always</text>
  <circle cx="36" cy="174" r="12" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.6"/>
  <text x="36" y="178" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">2</text>
  <rect x="58" y="139" width="225" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="170" y="165" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Disable compute-side indexing</text>
  <text x="170" y="187" text-anchor="middle" font-size="10.5" fill="var(--ink)">CPU index takes over</text>
  <text x="309" y="178" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">keeps the same API</text>
  <line x1="170" y1="115" x2="170" y2="133" stroke="currentColor" stroke-width="2" marker-end="url(#route-watchdog-a)"/>
  <circle cx="36" cy="268" r="12" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.6"/>
  <text x="36" y="272" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">3</text>
  <rect x="58" y="234" width="225" height="69" rx="10" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="2"/>
  <text x="170" y="260" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Swap in pre-baked meshes</text>
  <text x="170" y="282" text-anchor="middle" font-size="10.5" fill="var(--ink)">static geometry, no rebuild</text>
  <text x="309" y="272" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">loses interactivity, not the map</text>
  <line x1="170" y1="210" x2="170" y2="228" stroke="currentColor" stroke-width="2" marker-end="url(#route-watchdog-a)"/>
  <circle cx="36" cy="364" r="12" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.6"/>
  <text x="36" y="368" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">4</text>
  <rect x="58" y="329" width="225" height="69" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="170" y="355" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Change rendering tier</text>
  <text x="170" y="377" text-anchor="middle" font-size="10.5" fill="var(--ink)">rebuild pipelines and buffers</text>
  <text x="309" y="368" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">last resort — the user sees it</text>
  <line x1="170" y1="305" x2="170" y2="323" stroke="currentColor" stroke-width="2" marker-end="url(#route-watchdog-a)"/>
  <text x="24" y="418" font-size="10.5" fill="currentColor" opacity="0.78">Thirty consecutive overruns, not one — a single long frame is a garbage collection, not a trend.</text>
</svg>
<figcaption>The watchdog should exhaust every cheaper option before touching the tier. Downgrading complexity is invisible; downgrading the API rebuilds every pipeline and buffer, and the user sees the stall.</figcaption>
</figure>

Deterministic routing requires continuous telemetry. Track adapter-negotiation success rates, fallback-activation triggers (which threshold failed, on which device class), and frame-time distributions per tier. Implement a watchdog over `requestAnimationFrame` deltas: if a tier consistently exceeds the 16.6 ms budget, the renderer downgrades complexity rather than the API — reduce tile resolution, disable compute-driven spatial indexing, or switch to static pre-baked meshes before considering a full tier change.

```typescript
class FrameWatchdog {
  private last = performance.now();
  private overruns = 0;
  constructor(
    private readonly budgetMs = 16.6,
    private readonly window = 30,            // frames before acting
    private readonly onDowngrade: () => void,
  ) {}

  tick(): void {
    const now = performance.now();
    const delta = now - this.last;
    this.last = now;
    if (delta > this.budgetMs) this.overruns++;
    else this.overruns = Math.max(0, this.overruns - 1);
    if (this.overruns >= this.window) {
      this.overruns = 0;
      this.onDowngrade(); // lower LOD / disable compute indexing / static mesh
    }
  }
}
```

For authoritative API behavior and feature-detection semantics, consult the [W3C WebGPU Specification](https://www.w3.org/TR/webgpu/) and the [MDN WebGL2RenderingContext reference](https://developer.mozilla.org/en-US/docs/Web/API/WebGL2RenderingContext).

## Failure Modes & Diagnostics

Routing introduces its own failure surface beyond a plain "no GPU" outcome. The named cases below are the ones that actually break spatial deployments:

- **`OperationError` / null from `requestAdapter()` under driver load.** A busy or recovering driver can return `null` even on capable hardware. Detection: the timeout in the probe fires while a later retry succeeds. Recovery: retry with backoff before committing to a lower tier, using the device-polling pattern; do not permanently demote a capable device on one transient miss.
- **`GPUValidationError` on bind-group creation after a same-tier downgrade.** Switching from compute-bound to render-bound buffers mid-session can leave usage flags inconsistent (`STORAGE` vs `VERTEX`). Detection: push an error scope (`device.pushErrorScope("validation")`) around bind-group creation. Recovery: recreate buffers with the union of required usage flags, or rebuild the renderer at the chosen tier.
- **`GPUDevice.lost` (device lost) during a long pan/zoom session.** The OS may reset the GPU (TDR), invalidating every resource. Detection: `await device.lost` resolves with a reason. Recovery: tear down and re-run the router from the probe — a lost device may now fail the threshold and route to WebGL2, which is the correct behavior.
- **WebGL2 context loss on the fallback tier.** The Tier 2 path is not immune; `webglcontextlost` fires under the same memory pressure. Detection: the event listener. Recovery: `preventDefault()`, await `webglcontextrestored`, and re-upload buffers — which is why the re-strider must be idempotent and re-runnable.
- **Silent precision loss with no error.** A wrong fallback stride produces no exception at all — geometry simply tears. Detection belongs in CI, not runtime: snapshot a known tile on each tier and diff against a reference render. This class is the strongest argument for deriving the fallback stride from the alignment rules rather than maintaining two layouts by hand.

## Frequently Asked Questions

**Is a WebGL2 fallback still necessary now that WebGPU ships everywhere?** Yes. Driver maturity, disabled hardware acceleration, restricted enterprise environments, and below-threshold limits all produce sessions where a conformant device is unavailable on a browser that nominally "supports" WebGPU. Capability-aware routing, not version sniffing, is what keeps those sessions rendering.

**Should I feature-detect with `navigator.gpu` or by requesting an adapter?** Always request the adapter (with a timeout). `navigator.gpu` existing only proves the API surface is present; it says nothing about whether an adapter resolves or whether its limits clear your GIS thresholds.

**Can a session move back up a tier after degrading?** Re-probe on a meaningful event (device lost, page revisit), not continuously. Repeated up-tier attempts during a session add churn for little gain; the safe default is to commit to the resolved tier until a lost-context event forces a fresh decision.

**Does the Canvas 2D tier need full feature parity?** No — it is a correctness floor. Render the base map and keep interaction working at reduced detail; do not attempt compute-driven indexing or large compositing there.

## In this section

- [Implementing WebGL2 Fallbacks When WebGPU Fails](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/implementing-webgl2-fallbacks-when-webgpu-fails/) — context acquisition, GLSL shader supply, and precision-preserving buffer uploads for the Tier 2 render path.
- [Feature-Detecting Timestamp Query Support](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/feature-detecting-timestamp-query-support/) — probe `adapter.features` for `timestamp-query` and degrade GPU profiling gracefully where the feature is unavailable.

## Related

- [WebGPU Compute vs Render Pipeline Fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) — what the WebGPU tier gains over the fallback paths.
- [Memory Alignment for Spatial Data Buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) — the source layout the cross-tier re-strider must honor.
- [Initializing WebGPU Devices for GIS Workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/) — the device handshake the probe sits in front of.
- [Setting Up WebGPU Device Polling for GIS Apps](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/setting-up-webgpu-device-polling-for-gis-apps/) — retry orchestration for transient adapter/device failures.

Up: [WebGPU Architecture for Spatial Visualization](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/)
