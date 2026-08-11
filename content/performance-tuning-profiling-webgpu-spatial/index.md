---
title: "Performance Tuning & Profiling for WebGPU Spatial Pipelines"
description: "Profile WebGPU spatial pipelines with timestamp queries, budget VRAM across tile zoom levels, and tune workgroup occupancy for continental-scale GIS."
slug: performance-tuning-profiling-webgpu-spatial
type: overview
breadcrumb: "Performance Tuning & Profiling"
datePublished: 2026-07-14
dateModified: 2026-07-14
---

# Performance Tuning & Profiling for WebGPU Spatial Pipelines

Continental-scale spatial visualization pushes a browser to the edge of two independent budgets at once: a 16.6 ms frame window that governs whether a pan feels smooth, and a fixed VRAM ceiling that governs how many tiles can stay resident before the driver starts thrashing. A pipeline that renders one metropolitan extent at 120 fps can collapse to single-digit frame rates the moment the viewport widens to a whole country and ten million features stream in behind it. The difference between those two outcomes is almost never a single hot function — it is the interaction of CPU submission overhead, compute-pass duration, render-pass overdraw, and buffer residency, each of which moves independently as the user zooms. Tuning that system means measuring it precisely, attributing each millisecond to the pass that spent it, and pulling the one lever that actually governs the current bottleneck rather than the one that is easiest to reach. This reference establishes the measurement methodology, the budgeting model, and the kernel-level tuning discipline required to hold interactive frame rates on production spatial deployments, and it indexes the deeper walkthroughs that cover each technique in isolation.

The work here assumes the foundations are already in place. It builds directly on the device and memory model of [WebGPU Architecture for Spatial Visualization](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/), profiles the WGSL kernels developed in [Spatial Compute Shaders & Geometry Pipelines](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/), and measures the frame that [Framework Integration & Backend Synchronization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/) assembles from framework state and streamed backend payloads. Those three areas define *what* runs each frame; this one defines how to prove where the time and memory go, and how to get them back.

<figure class="diagram">
<svg viewBox="0 0 940 380" role="img" aria-labelledby="pt-tl-t pt-tl-d" xmlns="http://www.w3.org/2000/svg" style="max-width:920px;margin:1.5rem auto;display:block;font-family:inherit">
  <title id="pt-tl-t">Annotated WebGPU frame timeline with timestamp query points and the 60 fps budget ceiling</title>
  <desc id="pt-tl-d">A single frame runs left to right along a millisecond axis from zero to sixteen point six milliseconds. The CPU timeline shows one encode-and-submit bar occupying the first three milliseconds. The GPU timeline shows three consecutive bars: a compute pass for spatial kernels, a render pass, and a present step. Four timestamp query points mark the pass boundaries: Q0 at the start of the compute pass, Q1 at its end, Q2 at the start of the render pass, and Q3 at its end. The compute-pass duration is Q1 minus Q0 and the render-pass duration is Q3 minus Q2. A dashed vertical ceiling at sixteen point six milliseconds marks the sixty frames-per-second present deadline; all GPU work must finish to its left.</desc>
  <defs>
    <marker id="pt-tl-arr" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="940" height="380" fill="var(--canvas,#fbf8f2)"/>
  <!-- lane labels -->
  <text x="16" y="93" font-size="12" font-weight="600" fill="currentColor">CPU</text>
  <text x="16" y="178" font-size="12" font-weight="600" fill="currentColor">GPU</text>
  <!-- CPU bar: encode + submit, t=0..3 -->
  <rect x="80" y="72" width="141" height="38" rx="6" fill="var(--gold,#d99b27)" fill-opacity="0.14" stroke="var(--gold,#d99b27)" stroke-width="2"/>
  <text x="150" y="96" text-anchor="middle" font-size="11.5" fill="currentColor">encode + submit</text>
  <!-- submit -> GPU handoff -->
  <line x1="221" y1="110" x2="221" y2="150" stroke="currentColor" stroke-width="1.5" marker-end="url(#pt-tl-arr)"/>
  <!-- GPU bars -->
  <rect x="221" y="150" width="211" height="48" rx="6" fill="var(--coral,#e0644d)" fill-opacity="0.13" stroke="var(--coral,#e0644d)" stroke-width="2"/>
  <text x="326" y="172" text-anchor="middle" font-size="12" font-weight="600" fill="currentColor">compute pass</text>
  <text x="326" y="188" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.85">spatial kernels</text>
  <rect x="456" y="150" width="235" height="48" rx="6" fill="var(--teal,#156a73)" fill-opacity="0.12" stroke="var(--teal,#156a73)" stroke-width="2"/>
  <text x="573" y="172" text-anchor="middle" font-size="12" font-weight="600" fill="currentColor">render pass</text>
  <text x="573" y="188" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.85">rasterize + shade</text>
  <rect x="691" y="150" width="94" height="48" rx="6" fill="var(--violet,#6a4a9c)" fill-opacity="0.14" stroke="var(--violet,#6a4a9c)" stroke-width="2"/>
  <text x="738" y="178" text-anchor="middle" font-size="11.5" font-weight="600" fill="currentColor">present</text>
  <!-- timestamp query markers -->
  <g stroke="currentColor" stroke-width="1.4">
    <line x1="221" y1="138" x2="221" y2="150"/>
    <line x1="432" y1="138" x2="432" y2="150"/>
    <line x1="456" y1="138" x2="456" y2="150"/>
    <line x1="691" y1="138" x2="691" y2="150"/>
  </g>
  <g fill="currentColor">
    <circle cx="221" cy="136" r="4"/><circle cx="432" cy="136" r="4"/>
    <circle cx="456" cy="136" r="4"/><circle cx="691" cy="136" r="4"/>
  </g>
  <g font-size="11" font-weight="600" fill="currentColor" text-anchor="middle">
    <text x="215" y="128">Q0</text>
    <text x="426" y="128">Q1</text>
    <text x="462" y="128">Q2</text>
    <text x="691" y="128">Q3</text>
  </g>
  <!-- axis -->
  <line x1="80" y1="250" x2="880" y2="250" stroke="currentColor" stroke-width="1.5"/>
  <g stroke="currentColor" stroke-width="1">
    <line x1="80" y1="246" x2="80" y2="254"/>
    <line x1="268" y1="246" x2="268" y2="254"/>
    <line x1="456" y1="246" x2="456" y2="254"/>
    <line x1="644" y1="246" x2="644" y2="254"/>
    <line x1="832" y1="246" x2="832" y2="254"/>
  </g>
  <g font-size="10.5" fill="currentColor" text-anchor="middle" opacity="0.85">
    <text x="80" y="268">0</text>
    <text x="268" y="268">4</text>
    <text x="456" y="268">8</text>
    <text x="644" y="268">12</text>
    <text x="832" y="268">16 ms</text>
  </g>
  <!-- budget ceiling -->
  <line x1="860" y1="60" x2="860" y2="250" stroke="var(--coral,#e0644d)" stroke-width="2" stroke-dasharray="5 4"/>
  <text x="853" y="54" text-anchor="end" font-size="11" font-weight="600" fill="var(--coral,#e0644d)">16.6 ms — 60 fps present deadline</text>
  <!-- deltas annotation -->
  <text x="470" y="308" text-anchor="middle" font-size="12" fill="currentColor">&#916; compute = Q1 &#8722; Q0&#160;&#160;&#160;&#183;&#160;&#160;&#160;&#916; render = Q3 &#8722; Q2&#160;&#160;&#160;&#183;&#160;&#160;&#160;CPU submit measured host-side</text>
  <text x="470" y="330" text-anchor="middle" font-size="11" fill="currentColor" opacity="0.75">Every pass boundary carries a query; the frame is over budget the instant any bar crosses the ceiling.</text>
</svg>
<figcaption>One frame, instrumented: timestamp queries at each pass boundary attribute GPU time to the compute and render passes, while the present deadline fixes the ceiling every bar must fit under.</figcaption>
</figure>

The timeline above is the mental model the rest of this reference operates on. CPU submission time is measured on the host with ordinary timers; GPU pass durations are recovered from timestamp queries written at pass boundaries; and the present deadline is a hard ceiling, not a target. The three core sections below each take one axis of this picture — measuring it, budgeting the memory that feeds it, and tuning the kernels that fill it — and the production section ties them into a single decision procedure.

## Measuring the Frame with Timestamp Queries

CPU-side timers around `queue.submit` tell you when work was *handed off*, not when the GPU *finished* it, because submission is asynchronous. The only trustworthy way to attribute GPU time to a specific pass is a `GPUQuerySet` of type `timestamp`, which records a device-side clock value at the beginning and end of each pass. Recovering those values is a self-contained discipline covered in full under [frame profiling with timestamp queries](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/frame-profiling-with-timestamp-queries/); the mechanics matter because a naive implementation stalls the pipeline it is trying to measure.

The feature must be requested at device creation (`requiredFeatures: ["timestamp-query"]`), and the resolve target cannot also be the mappable buffer — `QUERY_RESOLVE` and `MAP_READ` are incompatible usages — so the results are resolved into one buffer and copied into a second, CPU-readable one. Critically, the read is mapped asynchronously and consumed a frame late, so profiling never blocks submission.

```typescript
// frame-profiler.ts — GPU-side timing via a timestamp query set.
const CAPACITY = 4; // Q0..Q3: compute begin/end, render begin/end

export class FrameProfiler {
  private querySet: GPUQuerySet;
  private resolveBuffer: GPUBuffer; // QUERY_RESOLVE target, u64 per slot
  private readBuffer: GPUBuffer;    // separate CPU-mappable copy

  constructor(private device: GPUDevice) {
    // Throws unless the device was created with requiredFeatures: ["timestamp-query"].
    this.querySet = device.createQuerySet({ type: "timestamp", count: CAPACITY });
    this.resolveBuffer = device.createBuffer({
      size: CAPACITY * 8, // 8 bytes per u64 timestamp
      usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
    });
    this.readBuffer = device.createBuffer({
      size: CAPACITY * 8, // MAP_READ cannot coexist with QUERY_RESOLVE — hence two buffers
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
  }

  // Hand these descriptors to beginComputePass / beginRenderPass.
  computeWrites(): GPUComputePassTimestampWrites {
    return { querySet: this.querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 };
  }
  renderWrites(): GPURenderPassTimestampWrites {
    return { querySet: this.querySet, beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3 };
  }

  // Resolve + stage a copy once per frame, after both passes have ended.
  resolve(encoder: GPUCommandEncoder): void {
    encoder.resolveQuerySet(this.querySet, 0, CAPACITY, this.resolveBuffer, 0);
    encoder.copyBufferToBuffer(this.resolveBuffer, 0, this.readBuffer, 0, CAPACITY * 8);
  }

  // Read the PREVIOUS frame's timings; never awaited on the submit path.
  async read(): Promise<{ computeMs: number; renderMs: number }> {
    await this.readBuffer.mapAsync(GPUMapMode.READ);
    const t = new BigUint64Array(this.readBuffer.getMappedRange());
    const computeMs = Number(t[1] - t[0]) / 1e6; // ns ticks → ms
    const renderMs = Number(t[3] - t[2]) / 1e6;
    this.readBuffer.unmap();
    return { computeMs, renderMs };
  }
}
```

The performance implications are subtle. Timestamp values are 64-bit nanosecond ticks, so the subtraction must happen in `BigUint64Array` before narrowing to a `Number` — collapsing to `Float64` first silently loses the low bits on a busy GPU whose clock has drifted far from zero. The resolve step itself costs GPU time, so it belongs *after* both passes in the same encoder, resolved once rather than per pass. And because the browser quantizes timestamps to blunt timing side channels, treat individual deltas as relative and average across several frames before acting on them; a single frame's `computeMs` is noisy, but a hundred-frame trailing mean cleanly separates a compute-bound frame from a render-bound one. That separation is exactly the input the production decision procedure consumes, and it is what tells you whether to reach for occupancy tuning or overdraw reduction. When the numbers say the GPU is idle and the CPU is saturated, the question shifts to whether the work belongs on the GPU at all — the trade studied in [compute shader versus CPU spatial indexing](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/compute-shader-vs-cpu-spatial-indexing/).

## Budgeting VRAM Across Tile Zoom Levels

Frame time is only half the budget. A continental viewport at high zoom can request more tile geometry than the adapter's VRAM can hold, and once allocations exceed physical memory the driver either fails the allocation or silently pages over the bus, converting a rendering problem into a stuttering one. The defense is an explicit residency budget: estimate the byte footprint of every tile before it is uploaded, keep a running total, and evict least-recently-used buffers the moment a new upload would breach the ceiling. The full treatment — including per-zoom footprint models and eviction hysteresis — lives under [VRAM budget management across tile zoom levels](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/vram-budget-management-across-tile-zoom-levels/).

The footprint model is the load-bearing part. Vector tile vertex counts scale roughly fourfold per zoom level as each tile subdivides into four children, so a fixed count of resident tiles at high zoom costs far more VRAM than the same count at low zoom. A budget expressed in *tiles* is therefore meaningless; it must be expressed in *bytes*.

```typescript
// vram-budget.ts — bound resident tile VRAM with an LRU across zoom levels.
interface TileKey { z: number; x: number; y: number; }

const BYTES_PER_VERTEX = 20; // vec2<f32> pos (8) + u32 id (4) + vec2<f32> attr (8)

// Vertex count grows ~4x per zoom level as tiles subdivide; z10 is the reference.
function estimateTileBytes(z: number, featuresAtRefZoom: number): number {
  const growth = Math.pow(4, Math.max(0, z - 10));
  return Math.ceil(featuresAtRefZoom * growth) * BYTES_PER_VERTEX;
}

export class VramTileCache {
  // A JS Map preserves insertion order, so its head is the LRU eviction victim.
  private resident = new Map<string, { buffer: GPUBuffer; bytes: number }>();
  private used = 0;

  constructor(private budgetBytes: number) {}

  private key(k: TileKey): string { return `${k.z}/${k.x}/${k.y}`; }

  insert(k: TileKey, buffer: GPUBuffer, bytes: number): void {
    this.evictUntil(this.budgetBytes - bytes); // make room BEFORE inserting
    this.resident.set(this.key(k), { buffer, bytes });
    this.used += bytes;
  }

  touch(k: TileKey): void { // promote on access so hot tiles survive eviction
    const id = this.key(k);
    const e = this.resident.get(id);
    if (e) { this.resident.delete(id); this.resident.set(id, e); }
  }

  private evictUntil(target: number): void {
    for (const [id, e] of this.resident) {
      if (this.used <= target) break;
      e.buffer.destroy();          // free VRAM synchronously — do not wait for GC
      this.resident.delete(id);
      this.used -= e.bytes;
    }
  }
}
```

The memory implications compound with the frame budget. Calling `destroy()` on eviction returns the allocation to the driver immediately rather than waiting for garbage collection, which is what keeps the resident total honest — relying on finalizers to reclaim VRAM lets the true footprint drift far above the budget the code believes it is enforcing. Because the JavaScript `Map` iterates in insertion order, `touch` re-inserting an entry promotes it to the tail, so a full viewport pan that revisits recently seen tiles keeps them hot and evicts only the truly cold ones on the frontier. The one hazard is thrash at a zoom transition, where a whole layer of parent tiles is evicted just before their children are requested; the mitigation is a small hysteresis margin so the budget is not defended so tightly that adjacent frames fight over the same slots. Estimating the constant `featuresAtRefZoom` accurately per layer, and choosing the eviction margin, are the two tunables that determine whether the cache holds a steady footprint or oscillates — both are worked through in the child guides on building an LRU cache and estimating per-zoom footprint.

## Tuning Workgroup Occupancy for Spatial Kernels

When the profiler attributes the frame's cost to the compute pass, the lever is occupancy: the fraction of the GPU's thread capacity that a kernel keeps busy. A spatial kernel that declares too small a workgroup, spills too many registers, or over-allocates shared memory leaves execution units idle even while the dispatch is nominally saturated, and the pass runs at a fraction of the hardware's throughput. The systematic approach — choosing a workgroup size, controlling register pressure, and reading back-pressure from the scheduler — is developed under [workgroup occupancy optimization for spatial kernels](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/workgroup-occupancy-optimization-for-spatial-kernels/). The kernel below is a viewport cull written with occupancy in mind: a subgroup-friendly workgroup size and a deliberately branch-light body that keeps register live ranges short.

```wgsl
// viewport_cull.wgsl — occupancy-tuned spatial cull kernel.
// 64 threads = one subgroup on most desktop GPUs; keeps scheduling granular.
@group(0) @binding(0) var<storage, read>       bounds:  array<vec4<f32>>; // per-feature AABB
@group(0) @binding(1) var<storage, read_write> visible: array<u32>;       // compacted survivor ids
@group(0) @binding(2) var<storage, read_write> cursor:  atomic<u32>;       // output write head
@group(0) @binding(3) var<uniform>             view:    vec4<f32>;         // min_x,min_y,max_x,max_y

@compute @workgroup_size(64)
fn cull(@builtin(global_invocation_id) gid: vec3<u32>) {
    let i = gid.x;
    if (i >= arrayLength(&bounds)) { return; } // ragged-tail guard, cheap and uniform

    let b = bounds[i];
    // Single boolean AABB overlap test. No early sub-returns and no per-branch
    // temporaries, so the compiler keeps the live register count low and packs
    // more concurrent workgroups per multiprocessor.
    let outside = b.z < view.x || b.x > view.z || b.w < view.y || b.y > view.w;
    if (!outside) {
        let slot = atomicAdd(&cursor, 1u); // one atomic per survivor, not per feature
        visible[slot] = i;
    }
}
```

The performance implications trace straight back to the occupancy model. A `@workgroup_size(64)` maps cleanly onto a single subgroup on most desktop hardware, so partially filled workgroups waste at most one subgroup's lanes; jumping to 256 amortizes launch overhead but only pays off when register pressure stays low enough that four subgroups still fit per multiprocessor concurrently. The branch-light body is not stylistic — every additional live temporary in a WGSL kernel raises per-thread register demand, and when demand crosses the register-file limit the hardware reduces the number of resident workgroups, cratering occupancy even though nothing about the dispatch changed. Emitting one `atomicAdd` per *survivor* rather than one per feature keeps contention proportional to output size, which matters when a tight viewport rejects the overwhelming majority of a continental feature set. Choosing the size that maximizes occupancy for a given survival ratio, and diagnosing register spills, are the two child topics on choosing workgroup size and reducing register pressure. Before committing to the GPU path at all, it is worth confirming the workload actually benefits from it rather than from a faster raster backend — the head-to-head in [WebGPU versus WebGL2 for spatial workloads](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/webgpu-vs-webgl2-for-spatial-workloads/) quantifies where the compute-driven pipeline pulls ahead and where it does not.

## Production Deployment

<figure>
<svg viewBox="0 0 573 430" role="img" aria-labelledby="pt-order-t pt-order-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="pt-order-t">The order to tune a spatial frame in</title>
  <desc id="pt-order-d">Four ordered tuning stages. First measure, with timestamp queries around every pass, because a frame that is not attributed cannot be tuned. Second cut work, by culling to the viewport and compacting before the expensive passes, since the cheapest instruction is the one never issued. Third fix layout, by packing buffers so reads coalesce, because most spatial kernels are bandwidth-bound rather than arithmetic-bound. Only fourth tune the kernel itself, by adjusting workgroup size and register pressure, which is the smallest lever and the one most often reached for first.</desc>
  <defs>
    <marker id="pt-order-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="573" height="430" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">TUNING ORDER · BIGGEST LEVER FIRST</text>
  <circle cx="36" cy="78" r="12" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.6"/>
  <text x="36" y="82" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">1</text>
  <rect x="58" y="44" width="202" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="159" y="70" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Measure</text>
  <text x="159" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">timestamp queries per pass</text>
  <text x="286" y="82" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">an unattributed frame cannot be tuned</text>
  <circle cx="36" cy="174" r="12" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.6"/>
  <text x="36" y="178" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">2</text>
  <rect x="58" y="139" width="202" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="159" y="165" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Cut work</text>
  <text x="159" y="187" text-anchor="middle" font-size="10.5" fill="var(--ink)">cull, then compact</text>
  <text x="286" y="178" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">the cheapest instruction is not issued</text>
  <line x1="159" y1="115" x2="159" y2="133" stroke="currentColor" stroke-width="2" marker-end="url(#pt-order-a)"/>
  <circle cx="36" cy="268" r="12" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.6"/>
  <text x="36" y="272" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">3</text>
  <rect x="58" y="234" width="202" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="159" y="260" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Fix layout</text>
  <text x="159" y="282" text-anchor="middle" font-size="10.5" fill="var(--ink)">coalesced reads, tight strides</text>
  <text x="286" y="272" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">most kernels are bandwidth-bound</text>
  <line x1="159" y1="210" x2="159" y2="228" stroke="currentColor" stroke-width="2" marker-end="url(#pt-order-a)"/>
  <circle cx="36" cy="364" r="12" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.6"/>
  <text x="36" y="368" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">4</text>
  <rect x="58" y="329" width="202" height="69" rx="10" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="2"/>
  <text x="159" y="355" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Tune the kernel</text>
  <text x="159" y="377" text-anchor="middle" font-size="10.5" fill="var(--ink)">workgroup size, register pressure</text>
  <text x="286" y="368" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">the smallest lever, tried first too often</text>
  <line x1="159" y1="305" x2="159" y2="323" stroke="currentColor" stroke-width="2" marker-end="url(#pt-order-a)"/>
  <text x="24" y="418" font-size="10.5" fill="currentColor" opacity="0.78">Re-measure between every step — a layout change can move the optimum workgroup size a whole class.</text>
</svg>
<figcaption>The order is the advice. Almost every disappointing tuning session is one that started at step four, where the available gain is a few percent, instead of step two, where it is frequently a factor.</figcaption>
</figure>

A tuned deployment defends explicit numbers, not vibes. The table below is the working budget a continental spatial pipeline is measured against each frame; every row names the lever that recovers it when a metric drifts into the red, and each lever is the subject of one of the sections above.

| Constraint | Target | Lever when breached |
| --- | --- | --- |
| Total frame time (60 fps) | < 16.6 ms | Present deadline — everything below must sum under it |
| CPU encode + submit | < 4 ms | Coalesce `writeBuffer`, indirect draws, fewer command buffers |
| Compute pass duration (Q1 − Q0) | < 6 ms | Raise workgroup occupancy, cut register pressure |
| Render pass duration (Q3 − Q2) | < 5 ms | Reduce overdraw, tighten level-of-detail |
| Resident tile VRAM | < 512 MiB (budgeted) | LRU eviction with `destroy()` across zoom levels |
| Per-tile upload | off main thread | `mappedAtCreation` + worker decode |
| Timestamp readback lag | ≤ 1 frame | Double-buffered async map, never awaited on submit |

The compute-pass row is where the occupancy math earns its place in the budget. Occupancy is the ratio of resident threads to the hardware maximum, and it is capped by whichever resource — registers, shared memory, or the hard workgroup limit — runs out first:

$$ \text{Occupancy} = \frac{W_{\text{active}} \cdot T_{\text{wg}}}{T_{\max}}, \qquad W_{\text{active}} = \min\!\left( \left\lfloor \frac{R_{\max}}{R_t \cdot T_{\text{wg}}} \right\rfloor,\ \left\lfloor \frac{S_{\max}}{S_{\text{wg}}} \right\rfloor,\ W_{\text{hw}} \right) $$

Here $T_{\text{wg}}$ is the declared workgroup size, $T_{\max}$ the threads a multiprocessor can hold, $R_t$ the registers each thread needs and $R_{\max}$ the register file, $S_{\text{wg}}$ the `var<workgroup>` bytes a workgroup allocates against a budget $S_{\max}$, and $W_{\text{hw}}$ the hard cap on concurrent workgroups. The formula makes the failure modes legible: shave $R_t$ by simplifying a kernel and the register term rises; over-allocate workgroup scratch and the shared-memory term collapses occupancy regardless of how lean the registers are. A kernel is well tuned when no single term dominates the `min` far below the others — that is the balance point the profiler's compute-pass number is really chasing.

Reading the budget alone does not tell you which lever to pull, because a frame over 16.6 ms could be CPU-bound, compute-bound, or render-bound, and each demands a different fix. The decision procedure below is the one to run every time the trailing-mean frame time crosses the ceiling: compare the host submit time against the summed GPU pass time to split CPU from GPU, then compare the two GPU deltas to split compute from render, and only then act.

<figure class="diagram">
<svg viewBox="0 0 900 480" role="img" aria-labelledby="pt-dec-t pt-dec-d" xmlns="http://www.w3.org/2000/svg" style="max-width:900px;margin:1.5rem auto;display:block;font-family:inherit">
  <title id="pt-dec-t">Decision procedure for locating and fixing the frame bottleneck</title>
  <desc id="pt-dec-d">Profiling the frame yields a CPU submit time and per-pass GPU timestamp deltas. The first decision asks whether CPU submit time exceeds total GPU pass time. If yes, the frame is CPU-bound and the fix is to coalesce writeBuffer calls, use indirect draws, and issue fewer submits. If no, a second decision asks whether the compute-pass delta exceeds the render-pass delta. If yes, the frame is GPU compute-bound and the fix is to raise occupancy, cut register pressure, and right-size workgroups. If no, the frame is GPU render-bound and the fix is to cut overdraw, tighten level-of-detail, and enforce the VRAM budget with LRU eviction. The procedure loops back to re-profile after any change.</desc>
  <defs>
    <marker id="pt-dec-arr" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="900" height="480" fill="var(--canvas,#fbf8f2)"/>
  <!-- A: profile -->
  <rect x="330" y="24" width="240" height="46" rx="8" fill="var(--teal,#156a73)" fill-opacity="0.12" stroke="var(--teal,#156a73)" stroke-width="2"/>
  <text x="450" y="45" text-anchor="middle" font-size="12.5" font-weight="600" fill="currentColor">Profile the frame</text>
  <text x="450" y="61" text-anchor="middle" font-size="10.5" fill="currentColor" opacity="0.85">timestamp &#916; + host CPU timer</text>
  <line x1="450" y1="70" x2="450" y2="96" stroke="currentColor" stroke-width="1.5" marker-end="url(#pt-dec-arr)"/>
  <!-- D1 -->
  <polygon points="450,98 550,140 450,182 350,140" fill="var(--gold,#d99b27)" fill-opacity="0.13" stroke="var(--gold,#d99b27)" stroke-width="2"/>
  <text x="450" y="136" text-anchor="middle" font-size="11.5" fill="currentColor">CPU submit &gt;</text>
  <text x="450" y="151" text-anchor="middle" font-size="11.5" fill="currentColor">GPU pass time?</text>
  <!-- D1 -> B1 (yes, left) -->
  <line x1="350" y1="140" x2="292" y2="140" stroke="currentColor" stroke-width="1.5" marker-end="url(#pt-dec-arr)"/>
  <text x="322" y="132" text-anchor="middle" font-size="10.5" font-weight="600" fill="currentColor">yes</text>
  <rect x="20" y="112" width="270" height="56" rx="8" fill="var(--coral,#e0644d)" fill-opacity="0.13" stroke="var(--coral,#e0644d)" stroke-width="2"/>
  <text x="155" y="134" text-anchor="middle" font-size="12" font-weight="600" fill="currentColor">CPU-bound</text>
  <text x="155" y="152" text-anchor="middle" font-size="10" fill="currentColor" opacity="0.9">coalesce writeBuffer &#183; indirect draws &#183; fewer submits</text>
  <!-- D1 -> D2 (no, down) -->
  <line x1="450" y1="182" x2="450" y2="238" stroke="currentColor" stroke-width="1.5" marker-end="url(#pt-dec-arr)"/>
  <text x="462" y="212" font-size="10.5" font-weight="600" fill="currentColor">no</text>
  <!-- D2 -->
  <polygon points="450,238 550,280 450,322 350,280" fill="var(--gold,#d99b27)" fill-opacity="0.13" stroke="var(--gold,#d99b27)" stroke-width="2"/>
  <text x="450" y="276" text-anchor="middle" font-size="11.5" fill="currentColor">compute &#916; &gt;</text>
  <text x="450" y="291" text-anchor="middle" font-size="11.5" fill="currentColor">render &#916;?</text>
  <!-- D2 -> B2 (yes, left) -->
  <line x1="350" y1="280" x2="292" y2="280" stroke="currentColor" stroke-width="1.5" marker-end="url(#pt-dec-arr)"/>
  <text x="322" y="272" text-anchor="middle" font-size="10.5" font-weight="600" fill="currentColor">yes</text>
  <rect x="20" y="252" width="270" height="56" rx="8" fill="var(--violet,#6a4a9c)" fill-opacity="0.14" stroke="var(--violet,#6a4a9c)" stroke-width="2"/>
  <text x="155" y="274" text-anchor="middle" font-size="12" font-weight="600" fill="currentColor">GPU compute-bound</text>
  <text x="155" y="292" text-anchor="middle" font-size="10" fill="currentColor" opacity="0.9">raise occupancy &#183; cut register pressure</text>
  <!-- D2 -> B3 (no, down) -->
  <line x1="450" y1="322" x2="450" y2="372" stroke="currentColor" stroke-width="1.5" marker-end="url(#pt-dec-arr)"/>
  <text x="462" y="350" font-size="10.5" font-weight="600" fill="currentColor">no</text>
  <rect x="315" y="372" width="270" height="64" rx="8" fill="var(--teal,#156a73)" fill-opacity="0.12" stroke="var(--teal,#156a73)" stroke-width="2"/>
  <text x="450" y="396" text-anchor="middle" font-size="12" font-weight="600" fill="currentColor">GPU render-bound</text>
  <text x="450" y="414" text-anchor="middle" font-size="10" fill="currentColor" opacity="0.9">cut overdraw &#183; tighter LOD</text>
  <text x="450" y="429" text-anchor="middle" font-size="10" fill="currentColor" opacity="0.9">VRAM budget &#183; LRU eviction</text>
  <!-- re-profile loop -->
  <path d="M585 404 H660 V47 H570" fill="none" stroke="currentColor" stroke-width="1.4" stroke-dasharray="5 4" marker-end="url(#pt-dec-arr)"/>
  <text x="668" y="228" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">re-profile</text>
  <text x="668" y="243" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">each change</text>
</svg>
<figcaption>Locate before you tune: split CPU from GPU on submit-versus-pass time, split compute from render on the two timestamp deltas, then pull only the lever the measurement points to — and re-profile.</figcaption>
</figure>

Two deployment hazards sit outside the per-frame loop but govern whether it stays stable. First, the queue must not accumulate more command buffers than the GPU can retire; gating submission on `onSubmittedWorkDone` rather than firing unconditionally each animation frame keeps latency and VRAM from inflating under a heavy backend stream. Second, an oversized compute dispatch can trip a driver's timeout-detection watchdog and lose the device outright, so per-dispatch work is capped to stay inside the watchdog window and the manager holds an idempotent rebuild path. Both discipline the same thing the budget table does: keeping the pipeline inside limits it has measured rather than ones it hopes are true. For deployments that still need a non-WebGPU path on unsupported adapters, the routing and parity questions are quantified in [WebGPU versus WebGL2 for spatial workloads](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/webgpu-vs-webgl2-for-spatial-workloads/).

## Reading a frame before changing anything

The tuning order above starts with measurement, and it is worth being specific about what a first measurement should establish, because the temptation is to collect everything and act on none of it.

Three numbers are enough to place a frame. The first is wall-clock frame time, from `requestAnimationFrame` deltas, which is what the user experiences. The second is the sum of the GPU pass durations from timestamp queries, which is what the GPU actually did. The third is the difference between them, which is CPU encoding, queue wait, browser compositing and everything else that is not a pass.

That third number is the one most profiles never compute, and it decides which half of the problem you have. A frame taking 22 milliseconds with 18 milliseconds of GPU passes is a GPU problem and the pass breakdown will point at it. The same 22 millisecond frame with 4 milliseconds of GPU passes is a CPU problem, and no amount of shader tuning will touch it — the work is in encoding, in JavaScript, or in waiting for a submission that was queued behind something else.

Only once the frame is placed on that axis is a per-pass breakdown worth reading. In the GPU-bound case it names the pass; in the CPU-bound case the interesting profile is a JavaScript one, and the usual causes are per-frame allocation, a bind group being rebuilt every frame, or state being written through a framework's reactivity system rather than into a plain buffer.

## Three numbers worth keeping on screen

For day-to-day work, a small always-on overlay beats an occasional profiling session. Three counters cover most of it: frame time as a rolling 95th percentile rather than a mean, resident VRAM in mebibytes against its budget, and submissions in flight.

The percentile matters because the mean hides the frames that users notice — a map that renders at a steady 12 milliseconds with one 40 millisecond frame every second feels broken, and its mean looks excellent. Resident VRAM against budget catches the slow leak that a single session never reveals. And submissions in flight catches the latency problem that no timing number shows at all: a pipeline running three frames ahead paints smoothly while responding to input late, and the counter is the only place that is visible.

None of the three costs anything meaningful to collect, and all three can stay in a production build behind a query-string flag, which turns a user report of "it feels slow sometimes" into three numbers from the machine where it happened.

## Where to Go Next

This area is organized around six measurement and tuning surfaces. Each page below is a self-contained walkthrough with runnable code and its own diagnostics:

- [Frame Profiling with Timestamp Queries](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/frame-profiling-with-timestamp-queries/) — instrument every pass boundary, resolve the query set without stalling, and turn 64-bit ticks into a stable per-pass millisecond trace.
- [VRAM Budget Management Across Tile Zoom Levels](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/vram-budget-management-across-tile-zoom-levels/) — model per-zoom footprint, enforce a byte budget, and evict least-recently-used tile buffers before the driver starts paging.
- [Workgroup Occupancy Optimization for Spatial Kernels](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/workgroup-occupancy-optimization-for-spatial-kernels/) — read the occupancy model, right-size workgroups, and keep register pressure below the point where resident workgroups drop.
- [WebGPU vs WebGL2 for Spatial Workloads](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/webgpu-vs-webgl2-for-spatial-workloads/) — benchmark the two backends on point rendering and compute so the fallback decision rests on measured numbers, not assumptions.
- [Compute Shader vs CPU Spatial Indexing](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/compute-shader-vs-cpu-spatial-indexing/) — decide when offloading R-tree and range queries to the GPU actually wins, and when the CPU index is the faster answer.
- [Debugging and Validation for Spatial GPU Pipelines](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/debugging-and-validation-for-spatial-gpu-pipelines/) — error scopes, object labels and sentinel values, for the failures that render rather than raise.

One habit ties the whole section together: write the budget down before measuring against it. A frame time, a VRAM ceiling and a per-pass allowance, agreed once and checked in alongside the code, turn every later measurement into a pass or a fail rather than a number somebody has to interpret. Without them, tuning has no stopping condition, and the usual outcome is a week spent making the fastest pass slightly faster.

## Conclusion

Holding interactive frame rates on continental spatial data is a measurement problem before it is an optimization problem. Timestamp queries convert an asynchronous, opaque GPU timeline into per-pass numbers; a byte-accurate VRAM budget converts an unbounded tile stream into a bounded resident set; and the occupancy model converts a slow compute pass into a specific resource limit to relieve. With those three instruments in place, the production decision procedure becomes mechanical — split CPU from GPU, split compute from render, pull the indicated lever, re-profile — and tuning stops being guesswork. These profiling and budgeting disciplines are what let a WebGPU spatial pipeline scale from a single city to a whole continent without ever leaving the frame budget.

## Related

- [WebGPU Architecture for Spatial Visualization](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/) — the device, adapter limits, and memory model whose ceilings this tuning defends.
- [Spatial Compute Shaders & Geometry Pipelines](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/) — the WGSL kernels whose compute-pass duration the occupancy work here reduces.
- [Framework Integration & Backend Synchronization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/) — the frame-assembly and streaming path whose CPU submission cost the profiler measures.
- [Spatial Aggregation in GPU Memory](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/) — a compute-heavy stage whose atomic contention this occupancy tuning directly targets.

Up: [spatialvisualization.org](https://www.spatialvisualization.org/)
