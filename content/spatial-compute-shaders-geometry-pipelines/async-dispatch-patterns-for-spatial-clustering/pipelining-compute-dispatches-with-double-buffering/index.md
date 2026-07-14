---
title: "Pipelining Compute Dispatches with Double Buffering"
description: "Ping-pong two WebGPU buffer sets so frame N+1's spatial clustering compute overlaps frame N's readback and render, removing the per-frame GPU stall."
slug: pipelining-compute-dispatches-with-double-buffering
type: article
breadcrumb: "Double Buffering"
datePublished: 2026-07-14
dateModified: 2026-07-14
---

# Pipelining Compute Dispatches with Double Buffering

The stall this page removes is the serialization between a clustering compute pass and the work that consumes its output. A naive loop dispatches the point-in-polygon clustering kernel, then calls `mapAsync` on the result buffer to read cluster labels back to the CPU, then renders — and every stage waits for the previous one to finish because they all touch the same buffer. The GPU sits idle during the `mapAsync` latency, the CPU sits idle during the dispatch, and the frame time becomes the *sum* of compute, readback, and render instead of their maximum. At ten million points a single clustering pass plus its readback can blow a 16 ms budget on its own, so the map judders on every pan even though no single stage is slow. The fix is to give the pipeline two independent sets of buffers and alternate between them: while the GPU computes into set B for frame N+1, the CPU reads and the renderer draws from set A for frame N. The buffer dependency that forced serialization disappears because the two frames no longer share memory, and steady-state frame time collapses to the cost of the single longest stage.

This is a scheduling technique layered on top of [async dispatch patterns for spatial clustering](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/async-dispatch-patterns-for-spatial-clustering/); it assumes the clustering kernel itself — the [WGSL kernel for point-in-polygon clustering](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/async-dispatch-patterns-for-spatial-clustering/writing-a-wgsl-kernel-for-point-in-polygon-clustering/) — already runs correctly, and it treats that kernel as a black box whose only requirement is that its input and output buffers can be duplicated. Because a compute pass is a distinct GPU program that can execute while the renderer paints, the overlap here builds directly on the [compute versus render pipeline fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/).

<figure class="diagram">
<svg viewBox="0 0 900 300" role="img" aria-labelledby="db-t db-d" xmlns="http://www.w3.org/2000/svg" style="max-width:900px;margin:1.5rem auto;display:block;font-family:inherit">
  <title id="db-t">Serial versus double-buffered compute dispatch timelines</title>
  <desc id="db-d">Two timelines compared. The top serial timeline shows, for a single shared buffer set, compute then readback then render laid end to end within one frame, so frame time is the sum of all three stages and the GPU idles during readback. The bottom double-buffered timeline shows two buffer sets, A and B, alternating: while set A is read back and rendered for frame N, set B is computed for frame N+1 in the same wall-clock span, so the stages overlap and steady-state frame time equals the single longest stage rather than the sum. Arrows show that at the end of each frame the roles of set A and set B swap.</desc>
  <defs>
    <marker id="db-arr" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <!-- serial -->
  <text x="20" y="30" font-size="13" font-weight="600" fill="currentColor">Serial — one buffer set, frame time = sum</text>
  <g text-anchor="middle" stroke-width="1.5">
    <rect x="20" y="44" width="180" height="40" rx="6" fill="var(--coral,#e0644d)" fill-opacity="0.14" stroke="var(--coral,#e0644d)"/>
    <text x="110" y="69" font-size="11" fill="currentColor">compute</text>
    <rect x="200" y="44" width="220" height="40" rx="6" fill="var(--gold,#d99b27)" fill-opacity="0.15" stroke="var(--gold,#d99b27)"/>
    <text x="310" y="69" font-size="11" fill="currentColor">readback (GPU idle)</text>
    <rect x="420" y="44" width="160" height="40" rx="6" fill="var(--violet,#6a4a9c)" fill-opacity="0.14" stroke="var(--violet,#6a4a9c)"/>
    <text x="500" y="69" font-size="11" fill="currentColor">render</text>
  </g>
  <text x="580" y="69" font-size="11" font-style="italic" fill="currentColor" opacity="0.7">→ frame boundary</text>
  <!-- double buffered -->
  <text x="20" y="150" font-size="13" font-weight="600" fill="currentColor">Double-buffered — sets A and B overlap, frame time = max</text>
  <g text-anchor="middle" stroke-width="1.5">
    <!-- lane A -->
    <rect x="20" y="164" width="200" height="34" rx="6" fill="var(--gold,#d99b27)" fill-opacity="0.15" stroke="var(--gold,#d99b27)"/>
    <text x="120" y="186" font-size="10.5" fill="currentColor">A: readback + render (N)</text>
    <rect x="220" y="164" width="200" height="34" rx="6" fill="var(--coral,#e0644d)" fill-opacity="0.14" stroke="var(--coral,#e0644d)"/>
    <text x="320" y="186" font-size="10.5" fill="currentColor">A: compute (N+2)</text>
    <!-- lane B -->
    <rect x="20" y="204" width="200" height="34" rx="6" fill="var(--coral,#e0644d)" fill-opacity="0.14" stroke="var(--coral,#e0644d)"/>
    <text x="120" y="226" font-size="10.5" fill="currentColor">B: compute (N+1)</text>
    <rect x="220" y="204" width="200" height="34" rx="6" fill="var(--gold,#d99b27)" fill-opacity="0.15" stroke="var(--gold,#d99b27)"/>
    <text x="320" y="226" font-size="10.5" fill="currentColor">B: readback + render (N+1)</text>
  </g>
  <line x1="220" y1="256" x2="220" y2="270" stroke="currentColor" stroke-width="1.4" marker-end="url(#db-arr)"/>
  <text x="220" y="286" text-anchor="middle" font-size="10" font-style="italic" fill="currentColor" opacity="0.75">roles swap at each frame boundary</text>
</svg>
<figcaption>Double buffering overlaps frame N+1's compute with frame N's readback and render, so steady-state frame time is the longest single stage, not their sum.</figcaption>
</figure>

## Runnable reference implementation

The orchestrator below holds two `FrameSet` records, each carrying its own input, output, and staging buffers plus its own bind group. Every frame it computes into the *back* set, then swaps, so the set the renderer and readback read is always the one the GPU finished last frame. The clustering shader is unchanged from a single-buffered pipeline — only the buffers it binds differ per set.

```typescript
interface FrameSet {
  input: GPUBuffer;    // packed vec2<f32> positions for this frame
  output: GPUBuffer;   // cluster labels written by the kernel (STORAGE | COPY_SRC)
  staging: GPUBuffer;  // MAP_READ | COPY_DST target for readback
  bindGroup: GPUBindGroup;
  reading: boolean;    // true while staging is mapped; do not reuse until cleared
}

class DoubleBufferedClustering {
  private sets: [FrameSet, FrameSet];
  private front = 0;                    // set consumed this frame
  private readonly labelBytes: number;  // pointCount * 4 (one u32 label per point)

  constructor(
    private device: GPUDevice,
    private pipeline: GPUComputePipeline,
    private pointCount: number,
    makeBindGroup: (input: GPUBuffer, output: GPUBuffer) => GPUBindGroup,
  ) {
    this.labelBytes = pointCount * 4;
    const make = (): FrameSet => {
      const input = device.createBuffer({
        size: pointCount * 8,            // vec2<f32> = 8 bytes/point
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      const output = device.createBuffer({
        size: this.labelBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
      });
      const staging = device.createBuffer({
        size: this.labelBytes,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
      });
      return { input, output, staging, bindGroup: makeBindGroup(input, output), reading: false };
    };
    this.sets = [make(), make()];
  }

  // Advance one frame. Returns the labels resolved from the PREVIOUS frame's
  // back set, so the caller always renders data that is one frame old but never
  // waits on a fresh dispatch.
  async frame(positions: Float32Array): Promise<Uint32Array | null> {
    const back = this.sets[this.front ^ 1];   // the set we compute into now

    // If the back set's staging is still mapped from an earlier frame, skip its
    // upload this turn rather than stall; ringDepth of 2 makes this rare.
    if (back.reading) return null;

    this.device.queue.writeBuffer(back.input, 0, positions);

    const enc = this.device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, back.bindGroup);
    pass.dispatchWorkgroups(Math.ceil(this.pointCount / 256));
    pass.end();
    // Copy this frame's fresh labels into its own staging buffer for readback.
    enc.copyBufferToBuffer(back.output, 0, back.staging, 0, this.labelBytes);
    this.device.queue.submit([enc.finish()]);

    // Swap: the set just dispatched becomes the front the NEXT call consumes.
    this.front ^= 1;

    // Resolve the front set — the one computed last frame. Its GPU work has had
    // a full frame to finish, so mapAsync typically resolves without blocking.
    const front = this.sets[this.front];
    front.reading = true;
    await front.staging.mapAsync(GPUMapMode.READ);
    const labels = new Uint32Array(front.staging.getMappedRange().slice(0));
    front.staging.unmap();
    front.reading = false;
    return labels;
  }

  destroy(): void {
    for (const s of this.sets) {
      s.input.destroy();
      s.output.destroy();
      s.staging.destroy();
    }
  }
}
```

The kernel the orchestrator dispatches is buffer-set agnostic: it reads whichever `positions` and writes whichever `labels` the bind group supplies, so the identical pipeline serves both set A and set B. Nothing in the WGSL knows or cares which frame it is computing — the double buffering lives entirely in the host-side bind-group selection.

```wgsl
@group(0) @binding(0) var<storage, read>       positions: array<vec2<f32>>; // this set's input
@group(0) @binding(1) var<storage, read_write> labels:    array<u32>;        // this set's output
@group(0) @binding(2) var<uniform>             grid:      vec4<f32>;          // origin.xy, inv_cell.xy

const GRID_W: u32 = 1024u;

// Assign each point a coarse cluster label by hashing it to a grid cell. The
// same kernel runs for whichever buffer set the host bind group names, so the
// overlap is purely a scheduling decision made in TypeScript.
@compute @workgroup_size(256)
fn cluster(@builtin(global_invocation_id) gid: vec3<u32>) {
    let i = gid.x;
    if (i >= arrayLength(&positions)) { return; }  // guard the ragged tail workgroup
    let p = positions[i];
    let cx = u32((p.x - grid.x) * grid.z);         // grid.z = inverse cell width
    let cy = u32((p.y - grid.y) * grid.w);         // grid.w = inverse cell height
    labels[i] = cy * GRID_W + cx;                  // row-major cluster id, written to this set
}
```

The load-bearing detail is the `this.front ^= 1` swap sitting *between* the submit and the `mapAsync`. It hands the just-dispatched set forward to the next frame and resolves the set from the prior frame, whose GPU work has already had a full frame's wall-clock time to complete. That is what makes `mapAsync` resolve near-instantly instead of blocking: you never read a buffer the GPU is still writing. If your renderer draws directly from the label buffer on the GPU rather than reading labels to the CPU, drop the `staging`/`mapAsync` path entirely and simply bind `front.output` to the render pass — the same swap keeps the read and write frames on different memory.

## Parameter reference

| Parameter | Typical value | Guidance |
| --- | --- | --- |
| Buffer-set count | 2 | Two sets cover single-frame overlap. Use 3 only if `mapAsync` regularly spans more than one frame (slow readback or a deep queue). |
| `input` size | `pointCount * 8` | One `vec2<f32>` per point. Size to the densest batch, not the average, so the buffer is never reallocated mid-session. |
| `output` / `staging` size | `pointCount * 4` | One `u32` cluster label per point. Both must match exactly or `copyBufferToBuffer` throws a validation error. |
| `@workgroup_size` | 256 | Portable default for the point-scatter kernel; a multiple of 32/64 warp width. Tune per device against occupancy. |
| Dispatch count | `ceil(pointCount / 256)` | One invocation per point. Must cover the ragged tail, so round up. |
| Readback latency budget | < 1 frame | If `mapAsync` resolution exceeds one frame at steady state, add a third set or move the read off the CPU. |
| Staging usage | `MAP_READ \| COPY_DST` | Required to map for CPU reads. Omit both flags and drop staging entirely for a GPU-only render hand-off. |

## Failure modes

- **Torn frame from a shared buffer.** Reusing one output buffer for both the in-flight compute and the current render lets the renderer sample labels the kernel is still overwriting, producing flickering cluster assignments. Detection: cluster colors shimmer during continuous pan but settle when the map is still. Fix: give each frame set its own `output` buffer as shown, and only ever read the front set while writing the back set.
- **`mapAsync` on an already-mapped buffer.** Calling `mapAsync` on a staging buffer whose previous map has not been `unmap`ped raises `OperationError: buffer is already mapped`. Detection: the promise rejects synchronously on a fast pan when frames overtake the readback. Fix: gate reuse on the `reading` flag as shown, and either skip the frame or add a third buffer set so a mapped buffer is never re-dispatched.
- **Unbounded queue growth.** Submitting a new dispatch every frame without ever awaiting completion lets the GPU queue grow until VRAM is exhausted and the device is lost. Detection: memory climbs steadily and `device.lost` fires after sustained interaction. Fix: keep the `await front.staging.mapAsync(...)` in the loop — it provides natural backpressure — or gate submissions on `queue.onSubmittedWorkDone()` when rendering GPU-side without readback.
- **Stale labels rendered as fresh.** Because the front set is always one frame old, wiring its labels to a hit-test or selection that assumes current-frame coordinates mismatches the pointer by one frame of motion. Detection: click targets lag the cursor by one frame during fast pans. Fix: transform the returned labels by the delta between their capture extent and the current extent, or accept one frame of latency for non-interactive layers.

## Related

- [Async Dispatch Patterns for Spatial Clustering](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/async-dispatch-patterns-for-spatial-clustering/) — the broader scheduling model this double-buffering sits inside.
- [Writing a WGSL Kernel for Point-in-Polygon Clustering](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/async-dispatch-patterns-for-spatial-clustering/writing-a-wgsl-kernel-for-point-in-polygon-clustering/) — the clustering kernel whose buffers are duplicated here.
- [Frame Profiling with Timestamp Queries](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/frame-profiling-with-timestamp-queries/) — confirm that the overlap actually collapses frame time to the longest stage.
- [Compute vs Render Pipeline Fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) — why a compute pass can run while the renderer paints.

Up: [Async Dispatch Patterns for Spatial Clustering](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/async-dispatch-patterns-for-spatial-clustering/)
