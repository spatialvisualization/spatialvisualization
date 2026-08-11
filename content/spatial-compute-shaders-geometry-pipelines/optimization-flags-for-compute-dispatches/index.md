---
title: "Optimization Flags for WebGPU Compute Dispatches"
description: "Tune WebGPU compute dispatches for spatial workloads: workgroup sizing, buffer access modifiers, atomic routing, indirect dispatch, and async CPU-GPU sync."
slug: optimization-flags-for-compute-dispatches
type: guide
breadcrumb: "Optimization Flags"
datePublished: 2025-09-26
dateModified: 2026-06-26
---

# Optimization Flags for Compute Dispatches in WebGPU Spatial Pipelines

A spatial visualization pans across a continent-scale point cloud, and every frame the same compute pass runs: filter the visible features, aggregate them into a density grid, hand the result to a render pass. The shader is correct, the data fits in VRAM, and yet the frame rate sags to 30 fps the moment the viewport crosses a dense urban core. The cause is almost never the algorithm — it is the dispatch configuration around it: a workgroup size that wastes half the SIMD lanes, a `read_write` buffer that forces the driver to insert barriers it does not need, an atomic counter that serializes a thousand workgroups onto one memory address, and a `mapAsync` readback stalling the main thread inside the animation frame. This page collects the optimization flags that govern compute dispatches and shows, with runnable code, how to set each one so the pass scales with the data instead of collapsing on the hardest tile.

This is one stage of [Spatial Compute Shaders & Geometry Pipelines](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/). Dispatch tuning is the cross-cutting concern that sits over the whole flow — it applies whether you are running the [geometry filter](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/), the [in-memory aggregation pass](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/), or the [asynchronous clustering passes](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/async-dispatch-patterns-for-spatial-clustering/). Because a compute pass is a distinct GPU program with its own scheduling rules, the model here builds on the [compute versus render pipeline fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/), and it assumes you negotiated the relevant limits during [WebGPU device initialization for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/).

<svg viewBox="0 0 860 540" role="img" aria-labelledby="ofd-t ofd-d" xmlns="http://www.w3.org/2000/svg" style="max-width:820px;margin:1.5rem auto;font-family:inherit">
  <title id="ofd-t">The four tunable layers of one WebGPU compute dispatch, wrapped by the async CPU-GPU sync ring</title>
  <desc id="ofd-d">A stack of four annotated layer cards describing how one spatial compute dispatch is tuned. Layer one, workgroup topology, sets @workgroup_size to a multiple of 32 or 64 so SIMD lanes stay full. Layer two, buffer access modifiers, declares var storage read to let drivers skip write-hazard barriers and reserves read_write for true outputs. Layer three, atomic routing, reduces 256 workgroup-local adds through a workgroup barrier into a single global atomicAdd so contention stays inside the tile. Layer four, dispatch mode, contrasts static dispatchWorkgroups of ceil N over W against dispatchWorkgroupsIndirect which reads the workgroup count from an occupancy buffer with no CPU round-trip. A side rail on the right shows the async CPU to GPU sync ring of three rotating staging buffers gated by queue.onSubmittedWorkDone, which swaps results off the render path to hold the 16.6 millisecond frame budget and wraps all four layers.</desc>
  <defs>
    <marker id="ofd-arr" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="860" height="540" fill="var(--canvas,#fbf8f2)"/>
  <text x="40" y="28" font-size="14" font-weight="700" fill="currentColor">One compute dispatch · four tunable layers</text>
  <text x="40" y="46" font-size="11" fill="currentColor" opacity="0.75">each flag set against the workload shape of the spatial data flowing through</text>
  <!-- LAYER 1 — workgroup topology (teal) -->
  <g>
    <rect x="40" y="60" width="545" height="92" rx="7" fill="var(--teal,#156a73)" fill-opacity="0.12" stroke="var(--teal,#156a73)" stroke-width="1.6"/>
    <circle cx="70" cy="86" r="14" fill="var(--teal,#156a73)" fill-opacity="0.22" stroke="var(--teal,#156a73)" stroke-width="1.5"/>
    <text x="70" y="91" font-size="14" font-weight="700" fill="currentColor" text-anchor="middle">1</text>
    <text x="96" y="83" font-size="13" font-weight="700" fill="currentColor">Workgroup topology</text>
    <text x="96" y="102" font-size="11.5" fill="currentColor" font-family="ui-monospace,Menlo,Consolas,monospace">@workgroup_size(64)</text>
    <text x="96" y="121" font-size="10.5" fill="currentColor" opacity="0.85">product = multiple of 32 (NVIDIA) / 64 (AMD·Intel) → SIMD lanes stay full</text>
    <text x="96" y="138" font-size="10.5" fill="currentColor" opacity="0.85">a stray 48 runs at the cost of 64 lanes on the densest tile</text>
  </g>
  <line x1="312" y1="152" x2="312" y2="168" stroke="currentColor" stroke-width="1.5" marker-end="url(#ofd-arr)"/>
  <!-- LAYER 2 — buffer access modifiers (moss) -->
  <g>
    <rect x="40" y="168" width="545" height="92" rx="7" fill="var(--moss,#4b8b6a)" fill-opacity="0.12" stroke="var(--moss,#4b8b6a)" stroke-width="1.6"/>
    <circle cx="70" cy="194" r="14" fill="var(--moss,#4b8b6a)" fill-opacity="0.22" stroke="var(--moss,#4b8b6a)" stroke-width="1.5"/>
    <text x="70" y="199" font-size="14" font-weight="700" fill="currentColor" text-anchor="middle">2</text>
    <text x="96" y="191" font-size="13" font-weight="700" fill="currentColor">Buffer access modifiers</text>
    <text x="96" y="210" font-size="11" fill="currentColor" font-family="ui-monospace,Menlo,Consolas,monospace">var&lt;storage, read&gt;</text>
    <text x="305" y="210" font-size="10.5" fill="currentColor" opacity="0.85">→ driver skips write-hazard barriers</text>
    <text x="96" y="230" font-size="11" fill="currentColor" font-family="ui-monospace,Menlo,Consolas,monospace">var&lt;storage, read_write&gt;</text>
    <text x="305" y="230" font-size="10.5" fill="currentColor" opacity="0.85">→ reserve for outputs that truly change</text>
    <text x="96" y="248" font-size="10.5" fill="currentColor" opacity="0.7">over-using read_write inserts barriers that never fire</text>
  </g>
  <line x1="312" y1="260" x2="312" y2="276" stroke="currentColor" stroke-width="1.5" marker-end="url(#ofd-arr)"/>
  <!-- LAYER 3 — atomic routing (coral) -->
  <g>
    <rect x="40" y="276" width="545" height="92" rx="7" fill="var(--coral,#e0644d)" fill-opacity="0.12" stroke="var(--coral,#e0644d)" stroke-width="1.6"/>
    <circle cx="70" cy="302" r="14" fill="var(--coral,#e0644d)" fill-opacity="0.22" stroke="var(--coral,#e0644d)" stroke-width="1.5"/>
    <text x="70" y="307" font-size="14" font-weight="700" fill="currentColor" text-anchor="middle">3</text>
    <text x="96" y="299" font-size="13" font-weight="700" fill="currentColor">Atomic routing — hierarchical reduction</text>
    <!-- mini reduction glyph -->
    <g font-size="9" text-anchor="middle" fill="currentColor">
      <rect x="100" y="312" width="150" height="20" rx="3" fill="var(--coral,#e0644d)" fill-opacity="0.18" stroke="var(--coral,#e0644d)" stroke-width="1"/>
      <text x="175" y="326">256 workgroup-local adds</text>
      <rect x="138" y="344" width="74" height="18" rx="3" fill="currentColor" fill-opacity="0.06" stroke="currentColor" stroke-width="0.9" stroke-dasharray="3 2"/>
      <text x="175" y="357">workgroupBarrier</text>
      <line x1="175" y1="332" x2="175" y2="344" stroke="currentColor" stroke-width="1.3" marker-end="url(#ofd-arr)"/>
    </g>
    <line x1="255" y1="322" x2="300" y2="322" stroke="currentColor" stroke-width="1.4" marker-end="url(#ofd-arr)"/>
    <g font-size="9" text-anchor="middle" fill="currentColor">
      <rect x="300" y="312" width="120" height="20" rx="3" fill="var(--coral,#e0644d)" fill-opacity="0.28" stroke="var(--coral,#e0644d)" stroke-width="1.2"/>
      <text x="360" y="326">1 global atomicAdd</text>
    </g>
    <text x="436" y="324" font-size="10.5" fill="currentColor" opacity="0.85">contention</text>
    <text x="436" y="338" font-size="10.5" fill="currentColor" opacity="0.85">stays inside the tile,</text>
    <text x="436" y="352" font-size="10.5" fill="currentColor" opacity="0.85">not on one address</text>
  </g>
  <line x1="312" y1="368" x2="312" y2="384" stroke="currentColor" stroke-width="1.5" marker-end="url(#ofd-arr)"/>
  <!-- LAYER 4 — dispatch mode (violet) -->
  <g>
    <rect x="40" y="384" width="545" height="100" rx="7" fill="var(--violet,#6a4a9c)" fill-opacity="0.12" stroke="var(--violet,#6a4a9c)" stroke-width="1.6"/>
    <circle cx="70" cy="410" r="14" fill="var(--violet,#6a4a9c)" fill-opacity="0.22" stroke="var(--violet,#6a4a9c)" stroke-width="1.5"/>
    <text x="70" y="415" font-size="14" font-weight="700" fill="currentColor" text-anchor="middle">4</text>
    <text x="96" y="407" font-size="13" font-weight="700" fill="currentColor">Dispatch mode</text>
    <g font-size="9.5" text-anchor="middle" fill="currentColor">
      <rect x="96" y="418" width="190" height="50" rx="4" fill="currentColor" fill-opacity="0.05" stroke="currentColor" stroke-width="1"/>
      <text x="191" y="434" font-weight="600">static</text>
      <text x="191" y="450" font-family="ui-monospace,Menlo,Consolas,monospace">dispatchWorkgroups(⌈N∕W⌉)</text>
      <text x="191" y="462" opacity="0.7">assumes a uniform tile</text>
      <text x="300" y="447" font-size="11" font-weight="700">vs</text>
      <rect x="322" y="418" width="244" height="50" rx="4" fill="var(--violet,#6a4a9c)" fill-opacity="0.18" stroke="var(--violet,#6a4a9c)" stroke-width="1.3"/>
      <text x="444" y="434" font-weight="600">indirect</text>
      <text x="444" y="450" font-family="ui-monospace,Menlo,Consolas,monospace">dispatchWorkgroupsIndirect(buf)</text>
      <text x="444" y="462" opacity="0.8">reads {countX,countY,countZ} — no CPU round-trip</text>
    </g>
  </g>
  <!-- SIDE RAIL — async CPU↔GPU sync ring wrapping all four -->
  <rect x="612" y="60" width="216" height="424" rx="9" fill="currentColor" fill-opacity="0.04" stroke="currentColor" stroke-width="1.3" stroke-dasharray="5 4"/>
  <text x="720" y="82" font-size="11.5" font-weight="700" fill="currentColor" text-anchor="middle">async CPU ↔ GPU</text>
  <text x="720" y="98" font-size="11.5" font-weight="700" fill="currentColor" text-anchor="middle">sync ring</text>
  <text x="720" y="116" font-size="9.5" fill="currentColor" text-anchor="middle" opacity="0.7">wraps all four layers</text>
  <!-- bracket showing the rail wraps the stack -->
  <path d="M608 70 C596 70 596 272 596 272 C596 272 596 474 608 474" fill="none" stroke="currentColor" stroke-width="1.2" opacity="0.5"/>
  <!-- rotating staging buffers -->
  <g font-size="10" text-anchor="middle" fill="currentColor">
    <rect x="648" y="138" width="64" height="26" rx="4" fill="var(--teal,#156a73)" fill-opacity="0.16" stroke="var(--teal,#156a73)" stroke-width="1.2"/>
    <text x="680" y="155">buf 0</text>
    <rect x="728" y="138" width="64" height="26" rx="4" fill="var(--moss,#4b8b6a)" fill-opacity="0.16" stroke="var(--moss,#4b8b6a)" stroke-width="1.2"/>
    <text x="760" y="155">buf 1</text>
    <rect x="688" y="180" width="64" height="26" rx="4" fill="var(--coral,#e0644d)" fill-opacity="0.16" stroke="var(--coral,#e0644d)" stroke-width="1.2"/>
    <text x="720" y="197">buf 2</text>
  </g>
  <text x="720" y="226" font-size="9.5" fill="currentColor" text-anchor="middle" opacity="0.8">staging ring ×3 — rotate so</text>
  <text x="720" y="239" font-size="9.5" fill="currentColor" text-anchor="middle" opacity="0.8">the GPU never reads a buffer</text>
  <text x="720" y="252" font-size="9.5" fill="currentColor" text-anchor="middle" opacity="0.8">the CPU is still writing</text>
  <!-- onSubmittedWorkDone gate -->
  <line x1="720" y1="262" x2="720" y2="282" stroke="currentColor" stroke-width="1.5" marker-end="url(#ofd-arr)"/>
  <rect x="636" y="286" width="168" height="40" rx="5" fill="var(--violet,#6a4a9c)" fill-opacity="0.16" stroke="var(--violet,#6a4a9c)" stroke-width="1.3"/>
  <text x="720" y="303" font-size="9.5" fill="currentColor" text-anchor="middle" font-family="ui-monospace,Menlo,Consolas,monospace">queue</text>
  <text x="720" y="318" font-size="9.5" fill="currentColor" text-anchor="middle" font-family="ui-monospace,Menlo,Consolas,monospace">.onSubmittedWorkDone()</text>
  <line x1="720" y1="326" x2="720" y2="346" stroke="currentColor" stroke-width="1.5" marker-end="url(#ofd-arr)"/>
  <rect x="636" y="350" width="168" height="40" rx="5" fill="currentColor" fill-opacity="0.06" stroke="currentColor" stroke-width="1" stroke-dasharray="4 3"/>
  <text x="720" y="367" font-size="9.5" fill="currentColor" text-anchor="middle">swap index / buffer refs</text>
  <text x="720" y="381" font-size="9.5" fill="currentColor" text-anchor="middle">off the render path</text>
  <rect x="636" y="408" width="168" height="46" rx="5" fill="currentColor" fill-opacity="0.05" stroke="currentColor" stroke-width="1"/>
  <text x="720" y="428" font-size="11" font-weight="700" fill="currentColor" text-anchor="middle">hold 16.6 ms</text>
  <text x="720" y="444" font-size="9.5" fill="currentColor" text-anchor="middle" opacity="0.8">frame budget · never block rAF</text>
</svg>

## Prerequisites

Before tuning the flags below, confirm the following are in place:

1. **A resolved device and queue.** A valid `GPUDevice` and its `GPUQueue`, created with the `requiredLimits` your dataset needs. Dispatch tuning routinely pushes `maxComputeInvocationsPerWorkgroup` and `maxComputeWorkgroupStorageSize`, both of which must be requested up front because the portable defaults are conservative.
2. **Browser support and a degradation path.** Chrome/Edge 113+ on desktop, Chrome on Android 121+, and Safari 18 (macOS/iOS 18) ship production WebGPU. `dispatchWorkgroupsIndirect` and timestamp queries are not uniformly available, so route unsupported clients through the [browser support and fallback routing strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/) before relying on them.
3. **Working knowledge of storage buffer alignment.** Workgroup-shared arrays and indirect-dispatch argument structs both have strict layout rules — `vec4<f32>` aligns to 16 bytes, the indirect args are three tightly packed `u32` values. The rules are covered under [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/).
4. **A profiling baseline.** You cannot tune what you cannot measure. Have either `timestamp-query` wired up or a stable wall-clock harness so each flag change is judged against a number, not a hunch. Workgroup sizing in particular is device-specific and must be measured, not assumed.
5. **Data laid out as Structure-of-Arrays.** Coalesced memory access — the payoff for most of these flags — depends on adjacent threads reading adjacent addresses. Array-of-Structures packing defeats it before any flag can help.

## API and dispatch reference

The fields below are the levers this page tunes. Request the limits at device creation, then set each flag against the workload characteristics of your spatial data.

<div style="overflow-x:auto">

| Flag / field | Where it lives | Default / value | Spatial-dispatch relevance |
| --- | --- | --- | --- |
| `@workgroup_size(x,y,z)` | WGSL entry attribute | required | Product should be a multiple of 32 (NVIDIA warp) or 64 (AMD/Intel wavefront) so SIMD lanes stay full on dense tiles. |
| `maxComputeInvocationsPerWorkgroup` | `GPUSupportedLimits` | 256 | Hard ceiling on the `@workgroup_size` product; 256 is the safe portable value. |
| `maxComputeWorkgroupStorageSize` | `GPUSupportedLimits` | 16384 bytes | Caps total `var<workgroup>` bytes; sizes your per-tile reduction scratchpad. |
| `var<storage, read>` | WGSL address space | — | Declares one-way input; lets drivers skip the write-hazard barriers that `read_write` forces. |
| `var<storage, read_write>` | WGSL address space | — | Required only when the pass writes the buffer; over-using it inserts needless barriers. |
| `var<workgroup>` | WGSL address space | — | Maps to on-chip shared memory (LDS); the staging area for hierarchical atomic reduction. |
| `atomic<u32>` | WGSL type | — | Density counters and compaction indices; contention on a single global atomic serializes workgroups. |
| `dispatchWorkgroupsIndirect()` | `GPUComputePassEncoder` | — | GPU reads workgroup counts from a buffer, letting a prior pass size the next one — no CPU round-trip. |
| `GPUBufferUsage.INDIRECT` | `GPUBufferDescriptor` | — | Required usage flag on the buffer holding `{countX, countY, countZ}` for indirect dispatch. |
| `queue.onSubmittedWorkDone()` | `GPUQueue` | — | Resolves when submitted work finishes; the non-blocking signal for swapping buffers off the render path. |

</div>

The indirect argument buffer has an exact shape: three contiguous `u32` values (`workgroupCountX`, `workgroupCountY`, `workgroupCountZ`) at a 4-byte-aligned offset. Refer to the [WebGPU specification on indirect dispatch](https://www.w3.org/TR/webgpu/#dom-gpucomputepassencoder-dispatchworkgroupsindirect) for the precise buffer layout and alignment constraints.

## Implementation walkthrough

<figure>
<svg viewBox="0 0 782 268" role="img" aria-labelledby="of-indirect-t of-indirect-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="of-indirect-t">Direct dispatch versus indirect dispatch when the count is unknown</title>
  <desc id="of-indirect-d">Two lanes compare how a dispatch is sized when the workload count is produced on the GPU. In the direct arrangement the GPU cull pass writes a survivor count, the CPU must read that count back before it can compute a workgroup count, and only then can it encode the second dispatch — a full round trip inside the frame. In the indirect arrangement the cull pass writes the workgroup count straight into an indirect buffer, and dispatchWorkgroupsIndirect reads it on the GPU, so the CPU encodes both passes without ever learning the number.</desc>
  <defs>
    <marker id="of-indirect-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="782" height="268" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">SIZING A DISPATCH FROM A GPU-SIDE COUNT</text>
  <rect x="24" y="38" width="734" height="85" rx="10" fill="none" stroke="currentColor" stroke-width="1.2" opacity="0.28"/>
  <text x="34" y="84" font-size="11.5" font-weight="700" fill="currentColor" opacity="0.85">Direct</text>
  <rect x="24" y="137" width="734" height="85" rx="10" fill="none" stroke="currentColor" stroke-width="1.2" opacity="0.28"/>
  <text x="34" y="184" font-size="11.5" font-weight="700" fill="currentColor" opacity="0.85">Indirect</text>
  <rect x="93" y="46" width="199" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="192" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Cull writes a count</text>
  <text x="192" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">atomic counter in VRAM</text>
  <rect x="326" y="46" width="199" height="69" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="426" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Copy back to the CPU</text>
  <text x="426" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">mapAsync — a full stall</text>
  <rect x="559" y="46" width="199" height="69" rx="10" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="2"/>
  <text x="658" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Encode the second pass</text>
  <text x="658" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">count known, frame lost</text>
  <rect x="93" y="145" width="199" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="192" y="170" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Cull writes workgroups</text>
  <text x="192" y="192" text-anchor="middle" font-size="10" fill="var(--ink)">ceil(count / 256) in a buffer</text>
  <rect x="326" y="145" width="199" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="426" y="170" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">dispatchWorkgroupsIndirect</text>
  <text x="426" y="192" text-anchor="middle" font-size="10" fill="var(--ink)">the GPU reads its own count</text>
  <rect x="559" y="145" width="199" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="658" y="170" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Both passes, one submit</text>
  <text x="658" y="192" text-anchor="middle" font-size="10" fill="var(--ink)">the CPU never sees it</text>
  <line x1="296" y1="80" x2="320" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#of-indirect-a)"/>
  <line x1="529" y1="80" x2="553" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#of-indirect-a)"/>
  <line x1="296" y1="180" x2="320" y2="180" stroke="currentColor" stroke-width="2" marker-end="url(#of-indirect-a)"/>
  <line x1="529" y1="180" x2="553" y2="180" stroke="currentColor" stroke-width="2" marker-end="url(#of-indirect-a)"/>
  <text x="24" y="260" font-size="10.5" fill="currentColor" opacity="0.8">The indirect buffer needs INDIRECT usage, and its three u32 values are workgroup counts, not element counts.</text>
</svg>
<figcaption>Indirect dispatch exists precisely for the case where the count is a GPU-side result. Writing the workgroup count rather than the element count in the cull pass — the divide happens on the GPU — is what removes the round trip entirely.</figcaption>
</figure>

### Step 1 — Align workgroup size to the hardware warp

The foundation of an optimized compute pass begins at `device.createComputePipeline()`, and the single most consequential flag is the `@workgroup_size` declared on the WGSL entry point. GPUs schedule threads in fixed blocks — 32 on NVIDIA, 64 on AMD and most Intel parts. If the workgroup size is not a multiple of that block, the driver pads the final block with idle lanes, so a `@workgroup_size(48)` runs at the cost of 64 lanes while doing 48 lanes of work. For a one-dimensional sweep over a feature array, 64 or 256 are the portable sweet spots.

```wgsl
// filter_kernel.wgsl — one thread per feature, sized to the wavefront.
@group(0) @binding(0) var<storage, read>       bounds : array<vec4<f32>>;
@group(0) @binding(1) var<storage, read_write> survivors : array<u32>;
@group(0) @binding(2) var<storage, read_write> count : atomic<u32>;

@compute @workgroup_size(64)            // multiple of 32 and 64 — full lanes on both vendors
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {
  let idx = gid.x;
  if (idx >= arrayLength(&bounds)) { return; }   // guard the tail block
  let b = bounds[idx];
  if (b.z >= viewport.min_x && b.x <= viewport.max_x) {
    let slot = atomicAdd(&count, 1u);
    survivors[slot] = idx;
  }
}
```

The `if (idx >= arrayLength(&bounds)) return;` guard is mandatory: because feature counts are rarely an exact multiple of 64, the final workgroup overruns the array, and without the bound check those threads read past the buffer. The host dispatches `ceil(featureCount / 64)` workgroups.

### Step 2 — Keep bind group layouts contiguous

`@group` and `@binding` indices should stay contiguous and stable across the shader modules in a multi-pass spatial flow. Fragmented or reshuffled binding layouts force the driver to rebuild descriptor tables between passes, and that rebuild cost compounds across thousands of tiles. Declare one bind group layout and reuse it for every pass that shares the same buffers.

```typescript
// One layout, reused across filter / aggregate / compact passes.
const layout = device.createBindGroupLayout({
  entries: [
    { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
    { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
    { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
  ],
});

const pipeline = device.createComputePipeline({
  layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
  compute: { module: device.createShaderModule({ code: filterWgsl }), entryPoint: "main" },
});
```

Note the `type: "read-only-storage"` on binding 0 — this is the host-side counterpart of the `var<storage, read>` declaration. Declaring the input read-only here lets the implementation reason about hazards and skip barriers it would otherwise insert defensively.

### Step 3 — Restrict buffer access modifiers

WGSL storage access modifiers control how the hardware scheduler manages cache coherency and memory barriers. Declaring a buffer `read_write` when the pass only reads it causes some drivers to insert write-after-read barriers that never fire, costing throughput for nothing. Where data flow is one-directional — a bounds buffer that is only sampled, an attribute buffer that is only read — declare the more restrictive `read` access mode. Reserve `read_write` for the outputs that genuinely change.

### Step 4 — Stage shared state in workgroup memory

Isolate per-tile intermediate state in `var<workgroup>` arrays, which map to fast on-chip shared memory (LDS / scratchpad) rather than global VRAM. For geometry-heavy passes this cuts L1 thrashing and lifts instruction throughput measurably, because each thread reads its neighbours' partial results from chip-local memory instead of round-tripping to VRAM. Pre-filtering spatial extents on the GPU before this stage — the technique in [geometry filtering with WGSL compute shaders](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/) — shrinks the working set further by culling out-of-bounds coordinates at the workgroup level before any shared-memory work begins.

### Step 5 — Route atomics through hierarchical reduction

Spatial indexing and density aggregation lean on `atomicAdd`, `atomicMax`, and `atomicCompareExchangeWeak`. Each maps to a hardware instruction whose latency varies sharply by architecture, and unbounded contention on a single global address serializes every workgroup that touches it — the opposite of parallelism. The fix is to reduce within the workgroup first, then have exactly one thread commit the workgroup's subtotal to global memory.

```wgsl
// Hierarchical density aggregation: 4096 local adds collapse to one global atomic.
var<workgroup> tile_sum : atomic<u32>;

@compute @workgroup_size(256)
fn accumulate(@builtin(local_invocation_id)  lid : vec3<u32>,
              @builtin(global_invocation_id) gid : vec3<u32>) {
  if (lid.x == 0u) { atomicStore(&tile_sum, 0u); }   // one thread clears the scratchpad
  workgroupBarrier();                                // all threads see the cleared value

  if (gid.x < arrayLength(&weights)) {
    atomicAdd(&tile_sum, weights[gid.x]);            // contention confined to the workgroup
  }
  workgroupBarrier();                                // wait for every local add

  if (lid.x == 0u) {                                 // a single global write per workgroup
    atomicAdd(&grid[workgroup_index], atomicLoad(&tile_sum));
  }
}
```

The two `workgroupBarrier()` calls bracket the local accumulation so no thread reads a half-built subtotal. Pairing this with tile-based spatial hashing — so different workgroups own disjoint grid cells — removes cross-tile contention entirely. The [using `@workgroup_id` for parallel tile processing](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/optimization-flags-for-compute-dispatches/using-workgroup_id-for-parallel-tile-processing/) reference shows how to derive that disjoint partition from the dispatch grid. For the exact memory-ordering guarantees of each atomic, see the [WGSL atomic operations specification](https://www.w3.org/TR/WGSL/#atomic-builtin-functions).

### Step 6 — Let the GPU size its own dispatch with indirect dispatch

Static `dispatchWorkgroups()` calls assume uniform data distribution, which almost never holds for real GIS datasets: urban cores, dense point clouds, and sparse rural geometry produce severe load imbalance. `dispatchWorkgroupsIndirect()` reads the workgroup counts from a buffer marked `GPUBufferUsage.INDIRECT`, so a prior compute pass can compute occupancy and write the next pass's dispatch size — no CPU branch, no round-trip.

```typescript
// A prior pass writes {countX, countY, countZ} into this buffer.
const indirectBuffer = device.createBuffer({
  size: 3 * 4,                                   // three u32: countX, countY, countZ
  usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
});

const pass = encoder.beginComputePass();
pass.setPipeline(clusterPipeline);
pass.setBindGroup(0, clusterBindGroup);
pass.dispatchWorkgroupsIndirect(indirectBuffer, 0);   // GPU reads the count it just computed
pass.end();
```

This pairs directly with [async dispatch patterns for spatial clustering](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/async-dispatch-patterns-for-spatial-clustering/), where an occupancy map is computed asynchronously and fed into the clustering or spatial-join pass without the CPU ever learning the count.

### Step 7 — Synchronize off the render-blocking path

Every flag above is wasted if CPU-GPU synchronization blocks the main thread. Backend teams routinely generate spatial indices, quadtree partitions, or simplified meshes, but streaming them to the GPU with a synchronous `mapAsync()` inside an animation frame stalls rendering. Instead, keep a ring of staging buffers and use `queue.onSubmittedWorkDone()` as a non-blocking completion signal.

```typescript
// Double-buffered staging ring — never await a map inside the frame.
const RING = 3;
const staging = Array.from({ length: RING }, () =>
  device.createBuffer({ size: payloadBytes, usage: GPUBufferUsage.MAP_WRITE | GPUBufferUsage.COPY_SRC }));
let cursor = 0;

async function uploadNextChunk(chunk: Float32Array) {
  const buf = staging[cursor];
  cursor = (cursor + 1) % RING;                  // rotate so the GPU never reads a buffer we are writing
  await buf.mapAsync(GPUMapMode.WRITE);
  new Float32Array(buf.getMappedRange()).set(chunk);
  buf.unmap();

  const encoder = device.createCommandEncoder();
  encoder.copyBufferToBuffer(buf, 0, storageBuffer, 0, payloadBytes);
  device.queue.submit([encoder.finish()]);

  device.queue.onSubmittedWorkDone().then(() => {  // non-blocking: swap indices when safe
    swapSpatialIndexReference();
  });
}
```

Rotating indices modulo the ring length guarantees the CPU is never writing a buffer the GPU is still reading, and the `onSubmittedWorkDone()` callback lets indirect-dispatch buffers or spatial-index references be swapped only after the GPU is done — all without stalling the loop, preserving the 16.6 ms frame budget for interactive panning and zooming.

## Memory and performance implications

<figure>
<svg viewBox="0 0 556 276" role="img" aria-labelledby="of-flags-t of-flags-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="of-flags-t">The dispatch decisions that actually move the needle</title>
  <desc id="of-flags-d">A table of four dispatch-level choices with their typical effect and when they matter. Choosing indirect over direct dispatch removes a CPU round trip and matters whenever the count comes from the GPU. Merging two kernels into one pass removes pass overhead and a buffer round trip and matters when the passes are small. Raising the workgroup size from 64 to 256 improves latency hiding and matters when the kernel is memory-bound. Adding a bounding-box pre-filter removes divergent work and matters when the per-element cost varies.</desc>
  <defs>
    <marker id="of-flags-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="556" height="276" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">DISPATCH-LEVEL LEVERS</text>
  <text x="276" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Effect</text>
  <text x="438" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">When it matters</text>
  <line x1="24" y1="70" x2="520" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">Indirect over direct</text>
  <rect x="200" y="81" width="151" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="276" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">removes a round trip</text>
  <rect x="363" y="81" width="151" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="438" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">count comes from the GPU</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">Merge two small kernels</text>
  <rect x="200" y="123" width="151" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="276" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">removes pass overhead</text>
  <rect x="363" y="123" width="151" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="438" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">passes under ~50 µs</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">Raise 64 → 256</text>
  <rect x="200" y="165" width="151" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="276" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">hides memory latency</text>
  <rect x="363" y="165" width="151" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="438" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">kernel is memory-bound</text>
  <text x="24" y="227" font-size="11.5" font-weight="700" fill="currentColor">Bounding-box pre-filter</text>
  <rect x="200" y="207" width="151" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="276" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">removes divergence</text>
  <rect x="363" y="207" width="151" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="438" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">per-element cost varies</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.78">Every one of them is measurable with a timestamp query around the pass — measure, do not assume.</text>
</svg>
<figcaption>These are ordered by how often they help. The first two are structural and usually worth doing once; the last two depend on the kernel and are worth measuring before and after rather than adopting on faith.</figcaption>
</figure>

The flags interact through two scarce resources: on-chip shared memory and global memory bandwidth. `var<workgroup>` storage is capped by `maxComputeWorkgroupStorageSize` (16 KiB on the portable baseline), so a 256-thread workgroup that keeps a `vec4<f32>` scratchpad per thread already spends 4 KiB — size the reduction buffer against that ceiling, not against convenience. Push past it and pipeline creation fails validation.

Workgroup sizing is a trade between occupancy and per-thread shared memory: a larger `@workgroup_size` amortizes the single global atomic write across more local adds (Step 5), but it also consumes more registers and shared memory per workgroup, which can lower how many workgroups the scheduler keeps resident. The only honest way to choose is to profile across your target device classes — the same kernel that peaks at `@workgroup_size(256)` on a discrete NVIDIA part may prefer 64 on an integrated GPU.

For VRAM, the dominant cost is usually the over-allocated output buffers (survivor index lists, density grids) rather than the inputs. Hierarchical reduction is what keeps bandwidth in check: collapsing thousands of per-feature `atomicAdd` calls into one global write per workgroup can drop global memory traffic by an order of magnitude on dense tiles, which is precisely where the naive version stalls. Indirect dispatch then ensures you only pay for the workgroups the data actually needs — a sparse rural tile dispatches a handful of workgroups instead of the worst-case grid.

We can quantify the dispatch count directly. For a one-dimensional sweep over $N$ features at workgroup size $W$, the launched workgroup count is

$$G = \left\lceil \frac{N}{W} \right\rceil$$

and the wasted lanes in the tail block are $GW - N$. Choosing $W$ as a divisor-friendly multiple of the warp width minimizes that waste while keeping enough resident workgroups to hide memory latency.

## Failure modes and diagnostics

- **`GPUValidationError` — workgroup storage exceeds limit.** A `var<workgroup>` array sized past `maxComputeWorkgroupStorageSize` fails at `createComputePipeline()`. Detection: the error surfaces synchronously at pipeline creation. Fix: shrink the per-thread scratchpad, lower `@workgroup_size`, or split the reduction into two passes.
- **`GPUValidationError` — indirect buffer missing `INDIRECT` usage.** Calling `dispatchWorkgroupsIndirect()` on a buffer created without `GPUBufferUsage.INDIRECT` rejects at submit. Detection: synchronous validation error referencing the buffer usage. Fix: add `INDIRECT` to the descriptor and keep the `{countX, countY, countZ}` struct 4-byte aligned.
- **Silent throughput collapse from atomic contention.** When every workgroup hammers one global counter, the pass still produces correct results but runs serialized — no error, just a flat frame-time cliff on dense tiles. Detection: frame time scales with feature density, not with the algorithm's expected cost; a timestamp query pins the time inside the atomic-heavy pass. Fix: introduce workgroup-local reduction (Step 5) and disjoint tile partitioning.
- **Tail-block out-of-bounds reads.** A dispatch of `ceil(N/W)` workgroups overruns the array in its last block; omitting the `idx >= arrayLength(...)` guard reads garbage or corrupts neighbouring data. Detection: nondeterministic wrong results near array boundaries. Fix: add the bound check as the first statement of the kernel.
- **`OperationError` on `mapAsync`.** Mapping a staging buffer still in flight, or one lacking `MAP_WRITE`, rejects the promise and breaks the upload ring. Detection: the returned promise rejects. Fix: size the ring so a buffer is reused only after `onSubmittedWorkDone()` has resolved for its prior submission.
- **Device lost from an oversized dispatch.** A single indirect dispatch that computes an enormous workgroup count can trip the driver watchdog (TDR), invalidating every buffer and pipeline. Detection: `device.lost` resolves with a reason. Fix: clamp the computed count in the producing shader, cap per-dispatch work, and recover through the [fallback routing strategies](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/browser-support-fallback-routing-strategies/).

## Continue in this section

- [Using `@workgroup_id` for Parallel Tile Processing](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/optimization-flags-for-compute-dispatches/using-workgroup_id-for-parallel-tile-processing/) — derive disjoint tile partitions from the dispatch grid to isolate atomic hotspots and keep memory access coalesced.

## Related

- [Geometry Filtering with WGSL Compute Shaders](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/geometry-filtering-with-wgsl-compute-shaders/) — the filter pass whose workgroup sizing and access modifiers these flags tune.
- [Spatial Aggregation in GPU Memory](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/) — density grids and centroids where hierarchical atomic reduction pays off most.
- [Async Dispatch Patterns for Spatial Clustering](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/async-dispatch-patterns-for-spatial-clustering/) — feeding occupancy maps into indirect dispatch without a CPU round-trip.
- [Memory Alignment for Spatial Data Buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) — the layout rules behind workgroup scratchpads and indirect argument structs.
- [WebGPU Compute vs Render Pipeline Fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) — where a compute dispatch sits relative to the render path it must not block.

Up: [Spatial Compute Shaders & Geometry Pipelines](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/)
