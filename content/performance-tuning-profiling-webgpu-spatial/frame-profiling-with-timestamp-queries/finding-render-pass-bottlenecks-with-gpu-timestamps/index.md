---
title: "Finding Render Pass Bottlenecks with GPU Timestamps"
description: "Attribute map frame time across multiple WebGPU render passes and draw batches using timestamp queries to locate the fill-bound or overdraw-bound stage."
slug: finding-render-pass-bottlenecks-with-gpu-timestamps
type: article
breadcrumb: "Render Pass Bottlenecks"
datePublished: 2026-07-14
dateModified: 2026-07-14
---

# Finding Render Pass Bottlenecks with GPU Timestamps

A map that stutters on pan usually paints in several render passes — a basemap fill, a vector-line layer, a symbol/label layer, and a post-process composite — and the stutter lives in exactly one of them. The frame total tells you the map is slow; it does not tell you that the label pass is doing three times the fill work of everything else because of overdraw. To attribute the cost you give each render pass its own begin/end pair in a shared [timestamp query set](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/frame-profiling-with-timestamp-queries/), resolve them together after submission, and difference each pair into a per-pass millisecond figure. This page is a runnable profiler that instruments an ordered list of render passes for a map, reads them back off the critical path, and reports which stage owns the frame; the query-set lifecycle it relies on is detailed in the parent reference on [frame profiling with WebGPU timestamp queries](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/frame-profiling-with-timestamp-queries/).

## Runnable reference implementation

<figure>
<svg viewBox="0 0 605 335" role="img" aria-labelledby="rp-narrow-t rp-narrow-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="rp-narrow-t">Narrowing a slow render pass to a cause</title>
  <desc id="rp-narrow-d">Three narrowing steps applied to a render pass that is over budget. First halve the canvas resolution and re-measure: if the duration roughly halves, the pass is fragment-bound and the work is in the fragment shader or in overdraw. Second, if resolution changed nothing, halve the instance count: if the duration halves, the pass is vertex- or draw-bound. Third, if neither changed anything, the pass is waiting on memory — a texture fetch pattern or a buffer read — and the fix is in the data layout rather than in either shader.</desc>
  <defs>
    <marker id="rp-narrow-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="605" height="335" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">NARROWING A SLOW RENDER PASS</text>
  <circle cx="36" cy="78" r="12" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.6"/>
  <text x="36" y="82" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">1</text>
  <rect x="58" y="44" width="201" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="158" y="70" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Halve the resolution</text>
  <text x="158" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">duration halves → fragment-bound</text>
  <text x="285" y="82" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">shader cost or overdraw</text>
  <circle cx="36" cy="174" r="12" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.6"/>
  <text x="36" y="178" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">2</text>
  <rect x="58" y="139" width="201" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="158" y="165" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Halve the instance count</text>
  <text x="158" y="187" text-anchor="middle" font-size="10.5" fill="var(--ink)">duration halves → vertex-bound</text>
  <text x="285" y="178" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">geometry or draw overhead</text>
  <line x1="158" y1="115" x2="158" y2="133" stroke="currentColor" stroke-width="2" marker-end="url(#rp-narrow-a)"/>
  <circle cx="36" cy="268" r="12" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.6"/>
  <text x="36" y="272" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">3</text>
  <rect x="58" y="234" width="201" height="69" rx="10" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="2"/>
  <text x="158" y="260" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Neither moves it</text>
  <text x="158" y="282" text-anchor="middle" font-size="10.5" fill="var(--ink)">the pass is memory-bound</text>
  <text x="285" y="272" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">fix the layout, not the shader</text>
  <line x1="158" y1="210" x2="158" y2="228" stroke="currentColor" stroke-width="2" marker-end="url(#rp-narrow-a)"/>
  <text x="24" y="323" font-size="10.5" fill="currentColor" opacity="0.78">Overdraw is the most common fragment-bound cause on maps — check the layer blend order before the shader.</text>
</svg>
<figcaption>Two measurements separate the three cases, and they take about a minute each. Guessing between them, which is the usual alternative, has roughly a one-in-three success rate and costs an afternoon.</figcaption>
</figure>

The `RenderPassProfiler` takes a declarative list of render stages — each a label plus a record callback — allocates a query set sized to two slots per stage, and stamps every pass with a distinct begin/end index pair. After submission it resolves all counters in one `resolveQuerySet`, maps the readback buffer once, and differences each pair, so N render passes cost exactly one resolve, one copy, and one map per profiled frame. Every stage's duration is smoothed independently and ranked, so `hottest()` names the bottleneck directly.

```typescript
export interface RenderStage {
  label: string;
  // Record the stage's draws into the instrumented pass. Must set pipeline,
  // bind groups, vertex/index buffers, and draw — but not call pass.end().
  record: (pass: GPURenderPassEncoder) => void;
  colorAttachments: GPURenderPassColorAttachment[];
  depthStencilAttachment?: GPURenderPassDepthStencilAttachment;
}

interface StageStat { label: string; emaMs: number; lastMs: number; }

export class RenderPassProfiler {
  private readonly querySet: GPUQuerySet;
  private readonly resolveBuffer: GPUBuffer;
  private readonly readbackBuffer: GPUBuffer;
  private readonly supported: boolean;
  private readonly slotBytes = 8;
  private stats: StageStat[] = [];

  private static readonly MAX_NS = 200_000_000n; // 200 ms ceiling rejects disjoint counters
  private static readonly ALPHA = 0.15;

  constructor(private readonly device: GPUDevice, private readonly stageCount: number) {
    this.supported = device.features.has("timestamp-query");
    const queryCount = stageCount * 2; // begin + end per render pass

    if (!this.supported) {
      this.querySet = undefined as unknown as GPUQuerySet;
      this.resolveBuffer = undefined as unknown as GPUBuffer;
      this.readbackBuffer = undefined as unknown as GPUBuffer;
      return;
    }
    this.querySet = device.createQuerySet({ type: "timestamp", count: queryCount });
    this.resolveBuffer = device.createBuffer({
      size: queryCount * this.slotBytes,
      usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
    });
    this.readbackBuffer = device.createBuffer({
      size: queryCount * this.slotBytes,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
  }

  /** Encode every render stage in order, each timed with its own slot pair. */
  profileFrame(stages: RenderStage[]): void {
    if (stages.length !== this.stageCount) {
      throw new Error(`expected ${this.stageCount} stages, got ${stages.length}`);
    }
    const encoder = this.device.createCommandEncoder();

    stages.forEach((stage, i) => {
      const descriptor: GPURenderPassDescriptor = {
        colorAttachments: stage.colorAttachments,
        depthStencilAttachment: stage.depthStencilAttachment,
      };
      if (this.supported) {
        // Stage i writes into slots 2i (begin) and 2i+1 (end).
        descriptor.timestampWrites = {
          querySet: this.querySet,
          beginningOfPassWriteIndex: i * 2,
          endOfPassWriteIndex: i * 2 + 1,
        };
      }
      const pass = encoder.beginRenderPass(descriptor);
      stage.record(pass);
      pass.end();
    });

    if (!this.supported) {
      this.device.queue.submit([encoder.finish()]);
      return;
    }

    const total = this.stageCount * 2;
    encoder.resolveQuerySet(this.querySet, 0, total, this.resolveBuffer, 0);

    const canRead = this.readbackBuffer.mapState === "unmapped";
    if (canRead) {
      encoder.copyBufferToBuffer(
        this.resolveBuffer, 0, this.readbackBuffer, 0, total * this.slotBytes,
      );
    }
    this.device.queue.submit([encoder.finish()]);
    if (canRead) void this.readBack(stages.map((s) => s.label));
  }

  private async readBack(labels: string[]): Promise<void> {
    try {
      await this.readbackBuffer.mapAsync(GPUMapMode.READ);
    } catch {
      return; // device lost mid-flight; drop this sample
    }
    const ns = new BigUint64Array(this.readbackBuffer.getMappedRange().slice(0));
    this.readbackBuffer.unmap();

    const next: StageStat[] = [];
    for (let i = 0; i < labels.length; i++) {
      const delta = ns[i * 2 + 1] - ns[i * 2];
      const prev = this.stats.find((s) => s.label === labels[i]);
      if (delta <= 0n || delta > RenderPassProfiler.MAX_NS) {
        // Disjoint or quantized sample: keep the previous reading unchanged.
        next.push(prev ?? { label: labels[i], emaMs: 0, lastMs: 0 });
        continue;
      }
      const ms = Number(delta) / 1e6;
      const ema = prev
        ? RenderPassProfiler.ALPHA * ms + (1 - RenderPassProfiler.ALPHA) * prev.emaMs
        : ms;
      next.push({ label: labels[i], emaMs: ema, lastMs: ms });
    }
    this.stats = next;
  }

  /** The render stage currently costing the most GPU time. */
  hottest(): StageStat | null {
    if (this.stats.length === 0) return null;
    return this.stats.reduce((a, b) => (b.emaMs > a.emaMs ? b : a));
  }

  report(): StageStat[] {
    return [...this.stats].sort((a, b) => b.emaMs - a.emaMs);
  }
}
```

Driving it is a matter of declaring the map's paint order once and handing it to `profileFrame` each frame. The profiler owns the pass boundaries; each stage's callback records only its own draws and batches:

```typescript
const profiler = new RenderPassProfiler(device, 4);

function paintMap(view: MapView): void {
  profiler.profileFrame([
    { label: "basemap-fill", colorAttachments: [loadColor], record: (p) => {
        p.setPipeline(fillPipeline);
        p.setBindGroup(0, view.tileBind);
        p.draw(view.fillVertexCount); // large area coverage — fill-bound suspect
      } },
    { label: "vector-lines", colorAttachments: [keepColor], record: (p) => {
        p.setPipeline(linePipeline);
        p.setBindGroup(0, view.lineBind);
        p.drawIndexed(view.lineIndexCount);
      } },
    { label: "symbols-labels", colorAttachments: [keepColor], record: (p) => {
        p.setPipeline(symbolPipeline);
        p.setBindGroup(0, view.symbolBind);
        p.draw(4, view.symbolCount); // instanced glyph quads — overdraw suspect
      } },
    { label: "composite", colorAttachments: [screenColor], record: (p) => {
        p.setPipeline(compositePipeline);
        p.setBindGroup(0, view.compositeBind);
        p.draw(3); // full-screen triangle
      } },
  ]);

  const hot = profiler.hottest();
  if (hot) hud.set(`bottleneck: ${hot.label} @ ${hot.emaMs.toFixed(2)} ms`);
}
```

Splitting the label stage from the fill stage into separate passes is what makes the attribution possible: because each pass carries its own slot pair, a symbol pass gone hot from glyph overdraw shows up as its own bar instead of hiding inside a lumped frame total. When one stage dominates, the fix is stage-specific — reducing overdraw in the symbol pass, cutting draw-call count with instancing, or trimming fill by culling tiles before they reach the render list.

## Reading the attribution

<figure>
<svg viewBox="0 0 900 472" role="img" aria-labelledby="rp-attrib-t rp-attrib-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="rp-attrib-t">A frame attributed pass by pass</title>
  <desc id="rp-attrib-d">A bar chart in milliseconds attributing one 14.8 millisecond frame across five passes. The tile upload pass takes 1.9 milliseconds, the cull compute pass 0.7, the aggregate compute pass 1.1, the basemap render pass 4.2 and the overlay render pass 5.6. A dashed marker at 16.6 milliseconds shows the frame budget; the frame fits, but the overlay render pass alone is more than a third of it.</desc>
  <defs>
    <marker id="rp-attrib-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="900" height="472" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">ONE FRAME, FIVE PASSES · ms</text>
  <line x1="795" y1="40" x2="795" y2="384" stroke="var(--coral)" stroke-width="1.8" stroke-dasharray="5 4"/>
  <text x="795" y="32" text-anchor="middle" font-size="10.5" fill="currentColor" opacity="0.85">frame budget</text>
  <rect x="170.0" y="58" width="71.5" height="42" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="24" y="76" font-size="11.5" font-weight="700" fill="currentColor">Tile upload</text>
  <text x="252" y="83" font-size="11" fill="currentColor" opacity="0.9">1.9 ms</text>
  <rect x="170.0" y="126" width="26.4" height="42" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="24" y="144" font-size="11.5" font-weight="700" fill="currentColor">Cull compute</text>
  <text x="206" y="151" font-size="11" fill="currentColor" opacity="0.9">0.7 ms</text>
  <rect x="170.0" y="194" width="41.4" height="42" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="24" y="212" font-size="11.5" font-weight="700" fill="currentColor">Aggregate compute</text>
  <text x="221" y="219" font-size="11" fill="currentColor" opacity="0.9">1.1 ms</text>
  <rect x="170.0" y="262" width="158.1" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="280" font-size="11.5" font-weight="700" fill="currentColor">Basemap render</text>
  <text x="338" y="287" font-size="11" fill="currentColor" opacity="0.9">4.2 ms</text>
  <rect x="170.0" y="330" width="210.8" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="24" y="348" font-size="11.5" font-weight="700" fill="currentColor">Overlay render</text>
  <text x="391" y="355" font-size="11" fill="currentColor" opacity="0.9">5.6 ms</text>
  <line x1="170" y1="392" x2="810" y2="392" stroke="currentColor" stroke-width="1.2" opacity="0.5"/>
  <text x="170" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">0</text>
  <text x="277" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">2.83333</text>
  <text x="383" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">5.66667</text>
  <text x="490" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">8.5</text>
  <text x="597" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">11.3333</text>
  <text x="703" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">14.1667</text>
  <text x="810" y="410" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">17 ms</text>
  <rect x="170" y="431" width="11" height="11" rx="2" fill="var(--violet-soft)" stroke="var(--violet)"/>
  <text x="187" y="440" font-size="10" fill="currentColor" opacity="0.85">upload</text>
  <rect x="248" y="431" width="11" height="11" rx="2" fill="var(--teal-soft)" stroke="var(--teal)"/>
  <text x="265" y="440" font-size="10" fill="currentColor" opacity="0.85">compute</text>
  <rect x="336" y="431" width="11" height="11" rx="2" fill="var(--moss-soft)" stroke="var(--moss)"/>
  <text x="353" y="440" font-size="10" fill="currentColor" opacity="0.85">render</text>
  <rect x="414" y="431" width="11" height="11" rx="2" fill="var(--coral-soft)" stroke="var(--coral)"/>
  <text x="431" y="440" font-size="10" fill="currentColor" opacity="0.85">the pass to look at</text>
  <text x="24" y="466" font-size="10.5" fill="currentColor" opacity="0.78">Compare the sum, 13.5 ms, against the wall-clock frame time — the difference is CPU and queue wait.</text>
</svg>
<figcaption>Attribution changes what gets worked on. The instinct in a frame like this is to tune the compute passes, because that is where the interesting code is — and together they are 1.8 milliseconds against the overlay’s 5.6.</figcaption>
</figure>

A render pass's cost decomposes into two axes the timestamp total does not separate on its own, but which its shape across zoom and viewport size reveals. A *fill-bound* pass — a basemap covering the whole viewport — scales with pixel count: its milliseconds roughly double when the canvas area doubles and barely move when you add geometry. An *overdraw-bound* pass — translucent labels or stacked line casings — scales with how many times each pixel is shaded, so it climbs steeply as symbols crowd together on zoom-in while the viewport stays the same size. Watch how each stage's `emaMs` responds to a resize versus a zoom, and the bar that grows with area is fill-bound while the bar that grows with density is overdraw-bound. That distinction chooses the remedy: a fill-bound composite wants a lower-resolution intermediate target, whereas an overdraw-bound symbol pass wants early depth rejection or fewer overlapping quads.

The vertex side hides a third case. A pass that is neither fill- nor overdraw-bound but still slow is usually draw-call-bound: thousands of tiny `draw` calls, each with its own bind-group switch, starve the GPU of parallel work. The timestamp shows a fat bar with low apparent pixel cost; the fix is to collapse the batch into an instanced or indirect draw, which the deck.gl integration work on [indirect draw calls for instanced layers](https://www.spatialvisualization.org/framework-integration-backend-synchronization/deckgl-layer-integration-with-webgpu/) covers directly. Ranking the stages with `report()` first, then classifying the top stage by its scaling behaviour, turns a vague "the map is slow" into a specific, actionable target every time.

## Parameter reference

Every tunable value in the profiler, with guidance for map render workloads. These tables scroll horizontally on narrow viewports.

| Parameter | Value | Guidance |
| --- | --- | --- |
| `stageCount` | count of render passes | Fixed at construction; the query set is `2 × stageCount`. Merge tiny passes rather than instrumenting each. |
| `queryCount` | `stageCount * 2` | One begin + one end slot per pass; stay within the device `maxQuerySetCount`-equivalent (≤ 4096 slots). |
| Slot indexing | `2i`, `2i + 1` | Stage `i` begins at `2i`, ends at `2i+1`; a mismatched index silently mis-attributes durations. |
| `ALPHA` (EMA weight) | `0.15` | Lower for a steadier bottleneck HUD; render passes are noisier than compute, so keep it low. |
| `MAX_NS` ceiling | `200_000_000n` (200 ms) | Higher than the compute ceiling because a stalled render pass legitimately runs longer; still rejects disjoint counters. |
| Attachment `loadOp` | `"load"` vs `"clear"` | Only the first pass clears; later passes `load` the existing target. A stray `clear` erases prior stages and skews their apparent cost. |
| Sample cadence | every frame, read when free | The `mapState` gate throttles readback automatically; never `await` the map on it. |

Splitting into separate `beginRenderPass` calls per stage has a real cost — each pass reloads and stores its attachments — so profile with the same pass structure you ship, not a finer one, or the instrument inflates the very numbers it reports. For authoritative wording on render pass descriptors and `timestampWrites`, consult the [W3C WebGPU specification](https://www.w3.org/TR/webgpu/) and the [MDN GPURenderPassEncoder reference](https://developer.mozilla.org/en-US/docs/Web/API/GPURenderPassEncoder).

## Failure modes

<figure>
<svg viewBox="0 0 550 234" role="img" aria-labelledby="rp-fail-t rp-fail-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="rp-fail-t">Timestamp readings that are lying to you</title>
  <desc id="rp-fail-d">A table of three misleading timestamp readings with cause and correction. All passes reading near zero means the query set was never resolved into the readback buffer, so the values are uninitialised, and the correction is to resolve before copying. One pass reading implausibly large means the GPU clock was quantised or the timestamps were subtracted in the wrong order, and the correction is to read as BigUint64 and subtract as unsigned. Readings that swing wildly between frames means the readback is being mapped in the frame that wrote it, so the pipeline is stalling, and the correction is a readback ring.</desc>
  <defs>
    <marker id="rp-fail-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="550" height="234" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">READING · CAUSE · CORRECTION</text>
  <text x="274" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Cause</text>
  <text x="416" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Correction</text>
  <line x1="24" y1="70" x2="486" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">everything near zero</text>
  <rect x="210" y="81" width="129" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="274" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">never resolved</text>
  <rect x="351" y="81" width="129" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="416" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">resolveQuerySet first</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">one absurd value</text>
  <rect x="210" y="123" width="129" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="274" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">signed subtraction</text>
  <rect x="351" y="123" width="129" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="416" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">read as BigUint64</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">wild frame-to-frame swing</text>
  <rect x="210" y="165" width="129" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="274" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">mapping the live frame</text>
  <rect x="351" y="165" width="129" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="416" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">use a readback ring</text>
  <text x="24" y="224" font-size="10.5" fill="currentColor" opacity="0.78">Assert the resolve happened by initialising the readback buffer to a sentinel and checking it changed.</text>
</svg>
<figcaption>Two of the three produce numbers that look like data. A profiler that reports plausible nonsense is worse than one that reports nothing, so it is worth asserting that every pass duration is positive and under some sane ceiling before showing it to anyone.</figcaption>
</figure>

- **A stage reads far too cheap because a later pass cleared its target.** Giving a mid-list pass `loadOp: "clear"` wipes what earlier stages drew, so their pixels never get sampled and their timed cost looks artificially low while the frame still looks wrong. Detection: an early stage's milliseconds drop while the map visibly loses a layer. Fix: only the first pass writing a target clears it; every subsequent stage uses `loadOp: "load"`.
- **All render deltas quantize to zero.** Outside a cross-origin-isolated context, sub-100 µs passes — a cheap composite triangle — difference to `0n` and the guard holds the previous reading, so `report()` shows a stale or zero bar. Detection: cheap passes sit at exactly 0.00 ms while heavy ones read plausibly. Fix: serve with `COOP`/`COEP` headers, or accept that only the expensive stages are measurable without isolation.
- **Bottleneck ranking flickers between two stages.** Two passes of similar cost swap the top spot every readback because per-frame render timing is noisy. Detection: `hottest()` alternates label frame to frame. Fix: lower `ALPHA` toward 0.1 so the moving average settles, and rank on `emaMs`, never `lastMs`.
- **`GPUValidationError` at resolve after a resize.** Recreating attachments on a canvas resize without matching the profiler's `stageCount`, or resolving more slots than the query set holds, raises a validation error. Detection: a synchronous throw at `resolveQuerySet` right after a resize. Fix: reconstruct the profiler when the pass list changes so `queryCount` always equals `2 × stageCount`.

## Backend / Python interop note

When a tile-serving backend renders map previews headless under `wgpu-py`, the same profiler structure ports directly: `create_query_set`, `resolve_query_set`, and buffer mapping expose the identical per-pass slot pattern. Feed the server a fixed viewport and tile set on every run so stage timings are comparable across deploys, and export the sorted `report()` as a per-stage metric so a regression in, say, the symbol pass after a font-atlas change is caught in CI rather than in production. Keep the render list identical between the headless profiler and the shipped client, since a different pass split produces non-comparable attribution.

## Related

- [Frame Profiling with WebGPU Timestamp Queries](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/frame-profiling-with-timestamp-queries/) — the query-set lifecycle and frame-budget overlay this render profiler builds on.
- [Measuring Compute Pass Duration with Timestamp Query](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/frame-profiling-with-timestamp-queries/measuring-compute-pass-duration-with-timestamp-query/) — the compute-side counterpart for timing a single spatial dispatch.
- [VRAM Budget Management Across Tile Zoom Levels](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/vram-budget-management-across-tile-zoom-levels/) — the memory pressure that most often explains a render pass gone slow.
- [WebGPU Compute vs Render Pipeline Fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) — why each render pass is a distinct boundary a timestamp can bracket.

Up: [Frame Profiling with WebGPU Timestamp Queries](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/frame-profiling-with-timestamp-queries/)
