---
title: "Measuring the Crossover Point for GPU Spatial Joins"
description: "The point where a GPU join beats a CPU index is a property of your data and your batch, not of the hardware. This is the harness that finds it in an afternoon."
slug: measuring-the-crossover-point-for-gpu-spatial-joins
type: article
breadcrumb: "Measuring the Join Crossover"
datePublished: 2026-08-11
dateModified: 2026-08-11
---

# Measuring the Crossover Point for GPU Spatial Joins

"Should this spatial join run on the GPU" has no general answer, because the crossover depends on four things that vary per application: how many queries arrive together, how selective they are, whether the results are needed on the CPU, and how large the indexed set is. What does generalise is the method for finding out. A harness that varies those four parameters over a real dataset and reports both implementations' timings answers the question in an afternoon and keeps answering it as the data changes. This page is that harness, the parameters worth sweeping, and the reading of the resulting surface. It is one stage of [compute shader vs CPU spatial indexing](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/compute-shader-vs-cpu-spatial-indexing/).

<figure>
<svg viewBox="0 0 543 276" role="img" aria-labelledby="xo-params-t xo-params-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="xo-params-t">The four parameters, ranked by how much they move the answer</title>
  <desc id="xo-params-d">A table of four sweep parameters with the range worth covering and how strongly each moves the crossover. Query batch size, swept from one to a thousand, moves it most, because the GPU fixed cost is amortised across the batch. Whether the result must be read back moves it almost as much, because a round trip often costs more than the join. Selectivity, the fraction of features a query matches, moves it moderately through atomic contention and result size. Feature count, the axis most people sweep first, moves it least because both sides scale with it.</desc>
  <defs>
    <marker id="xo-params-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="543" height="276" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">SWEEP PARAMETERS · BY INFLUENCE</text>
  <text x="204" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Range</text>
  <text x="298" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Influence</text>
  <line x1="24" y1="70" x2="346" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">Query batch size</text>
  <rect x="162" y="81" width="83" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="204" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">1 … 1000</text>
  <rect x="257" y="81" width="83" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="298" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">strongest</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">Readback needed</text>
  <rect x="162" y="123" width="83" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="204" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">true / false</text>
  <rect x="257" y="123" width="83" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="298" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">near-decisive</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">Selectivity</text>
  <rect x="162" y="165" width="83" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="204" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">0.001 … 0.1</text>
  <rect x="257" y="165" width="83" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="298" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">moderate</text>
  <text x="24" y="227" font-size="11.5" font-weight="700" fill="currentColor">Feature count</text>
  <rect x="162" y="207" width="83" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="204" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">10 K … 10 M</text>
  <rect x="257" y="207" width="83" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="298" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">weakest</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.78">Sweep readback as two separate surfaces rather than as a parameter — the cases barely compare.</text>
</svg>
<figcaption>The ordering is the useful finding. Feature count is the axis that gets swept first and explains the least, because both implementations scale with it in much the same way.</figcaption>
</figure>

## Runnable reference implementation

The harness runs both implementations over the same fixture and reports timings that are directly comparable, which means controlling for the things that otherwise dominate.

```typescript
interface JoinCase {
  featureCount: number;     // size of the indexed set
  queryCount: number;       // how many arrive in one batch
  selectivity: number;      // fraction of features a query matches
  readback: boolean;        // does the CPU need the result this frame?
}

async function measure(c: JoinCase, gpu: GpuJoin, cpu: CpuJoin): Promise<Result> {
  const features = makeFixture(c.featureCount);
  const queries = makeQueries(c.queryCount, c.selectivity);

  // Warm both: JIT for the CPU, pipeline compilation and clocks for the GPU.
  for (let i = 0; i < 5; i++) { cpu.run(features, queries); }
  await gpu.warm(features, queries);

  const cpuMs = median(times(9, () => timed(() => cpu.run(features, queries))));
  const gpuMs = median(await timesAsync(9, () => gpu.timed(features, queries, c.readback)));

  return { case: c, cpuMs, gpuMs, winner: gpuMs < cpuMs ? "gpu" : "cpu" };
}
```

Two controls carry most of the weight. Warming matters on both sides — the CPU path needs the JIT to have optimised the hot loop, and the GPU path needs pipelines compiled and clocks at steady state. And the median of nine runs rather than a mean of three, because both sides have occasional long runs for unrelated reasons and a mean lets one of them decide the answer.

## Parameter reference

| Parameter | Sweep over | Why it matters |
| --- | --- | --- |
| `featureCount` | 10 K … 10 M, ×10 | The axis everyone expects to matter, and the weakest of the four. |
| `queryCount` | 1, 10, 100, 1000 | The strongest: the GPU's fixed dispatch cost is amortised across the batch. |
| `selectivity` | 0.001, 0.01, 0.1 | High selectivity means many survivors, which means atomics contend and readback grows. |
| `readback` | true / false | A result the CPU reads costs a round trip that usually decides the answer on its own. |
| Repetitions | 9, take the median | Both sides have outliers; a mean lets one of them dominate. |

<figure>
<svg viewBox="0 0 888 404" role="img" aria-labelledby="xo-batch-t xo-batch-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="xo-batch-t">Where the crossover sits at four batch sizes</title>
  <desc id="xo-batch-d">A bar chart in thousands of features showing the crossover point — the indexed-set size at which the GPU join becomes faster — for four query batch sizes. With a single query the crossover is beyond ten million features, meaning the CPU wins across the whole practical range. At ten queries it is about 3 200 thousand. At a hundred queries it is about 640 thousand. At a thousand queries it is about 180 thousand, so the GPU wins on quite modest datasets.</desc>
  <defs>
    <marker id="xo-batch-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="888" height="404" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">CROSSOVER FEATURE COUNT · THOUSANDS</text>
  <rect x="134.0" y="58" width="609.5" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="24" y="76" font-size="11.5" font-weight="700" fill="currentColor">1 query</text>
  <text x="754" y="83" font-size="11" fill="currentColor" opacity="0.9">CPU wins throughout</text>
  <rect x="134.0" y="126" width="195.0" height="42" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="24" y="144" font-size="11.5" font-weight="700" fill="currentColor">10 queries</text>
  <text x="339" y="151" font-size="11" fill="currentColor" opacity="0.9">≈3.2 M</text>
  <rect x="134.0" y="194" width="39.0" height="42" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="24" y="212" font-size="11.5" font-weight="700" fill="currentColor">100 queries</text>
  <text x="183" y="219" font-size="11" fill="currentColor" opacity="0.9">≈640 K</text>
  <rect x="134.0" y="262" width="11.0" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="280" font-size="11.5" font-weight="700" fill="currentColor">1000 queries</text>
  <text x="155" y="287" font-size="11" fill="currentColor" opacity="0.9">≈180 K</text>
  <line x1="134" y1="324" x2="774" y2="324" stroke="currentColor" stroke-width="1.2" opacity="0.5"/>
  <text x="134" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">0</text>
  <text x="347" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">3500</text>
  <text x="561" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">7000</text>
  <text x="774" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">10500 K</text>
  <rect x="134" y="363" width="11" height="11" rx="2" fill="var(--coral-soft)" stroke="var(--coral)"/>
  <text x="151" y="372" font-size="10" fill="currentColor" opacity="0.85">never</text>
  <rect x="208" y="363" width="11" height="11" rx="2" fill="var(--gold-soft)" stroke="var(--gold)"/>
  <text x="225" y="372" font-size="10" fill="currentColor" opacity="0.85">very large sets only</text>
  <rect x="349" y="363" width="11" height="11" rx="2" fill="var(--teal-soft)" stroke="var(--teal)"/>
  <text x="366" y="372" font-size="10" fill="currentColor" opacity="0.85">mid-sized sets</text>
  <rect x="466" y="363" width="11" height="11" rx="2" fill="var(--moss-soft)" stroke="var(--moss)"/>
  <text x="483" y="372" font-size="10" fill="currentColor" opacity="0.85">modest sets</text>
  <text x="24" y="398" font-size="10.5" fill="currentColor" opacity="0.78">Modelled proportions with results staying resident. Add a readback and every bar moves right.</text>
</svg>
<figcaption>Two orders of magnitude of movement from one parameter. That is why a threshold quoted in feature count alone, with no batch size attached, is not a usable rule.</figcaption>
</figure>

## Reading the surface

Sweeping four parameters produces a surface rather than a number, and three features of it are worth naming because they recur across applications.

**Batch size dominates.** Moving from one query to a thousand typically shifts the crossover by an order of magnitude in feature count, because the GPU's fixed cost — the dispatch, the bind group, the pass — is paid once per batch and the CPU's cost is paid once per query. An application with genuinely single queries will rarely find a GPU win at any size.

**Readback is close to decisive.** A result that stays on the GPU to feed a draw call costs nothing extra; a result the CPU reads in the same frame costs a synchronisation that is frequently larger than the join itself. The two cases are different enough that they should be swept as separate surfaces rather than as one parameter.

**Feature count matters least.** It is the axis people reach for first and it moves the answer least, because both implementations scale roughly linearly with it. What changes with size is not which side wins but by how much.

The practical output is not a single threshold but a rule with two or three conditions — "GPU when the batch exceeds fifty queries and the result stays resident" — which is a form the application can actually evaluate at runtime.

## Turning the surface into a runtime rule

The harness produces a table; what the application needs is a predicate it can evaluate before dispatching. Getting from one to the other is a modelling step worth doing explicitly rather than by eyeballing.

The form that works is a small decision function with two or three conditions, derived from the surface rather than fitted to it. "Use the GPU when the batch exceeds fifty queries and the result stays resident" is a rule an application can evaluate in a line, and it captures the two parameters that actually move the answer.

Where the surface suggests a threshold that varies by device — and it will, by a factor of several — the rule should read the threshold from the capability record rather than hard-coding it. A conservative default, adjusted upward on devices that report large limits, gets most of the benefit without a per-device calibration run.

The last piece is a fallback for being wrong. A rule that picks the GPU on a device where it happens to lose costs a few milliseconds per frame and nothing else, which is a tolerable failure mode — but it is worth measuring the chosen path with a timestamp query occasionally and logging when the prediction disagrees with the measurement. That turns the rule into something that can be improved with data from real users rather than only from the harness.

## Failure modes

- **The GPU always loses.** Check for per-run pipeline creation in the harness. Compiling inside the timed region measures the compiler.
- **Results vary by more than 20 per cent between runs.** Clocks are not at steady state. Discard the first run entirely and take the median of the rest.
- **The crossover moves between machines by a factor of five.** Expected. The output of this exercise is a rule, evaluated per device against a capability record, not a constant baked into the source.
- **The GPU wins in the harness and loses in the application.** The harness omitted the readback, or the application's join is not batched the way the harness assumed.
- **The harness says GPU and the frame says otherwise.** The join is winning in isolation and losing in context, because it now competes with the rest of the frame for the same device. Measure it with a timestamp query inside a real frame rather than alone.
- **Both sides return slightly different result sets.** A boundary condition — inclusive against exclusive comparison at the edge of a query rectangle. Fix it before trusting any timing, because they are not measuring the same operation.

<figure>
<svg viewBox="0 0 500 335" role="img" aria-labelledby="xo-method-t xo-method-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="xo-method-t">The three controls that make the numbers comparable</title>
  <desc id="xo-method-d">Three controls applied before any timing is recorded. Both implementations are warmed — five runs for the CPU so the just-in-time compiler has optimised the hot loop, and a full pipeline build for the GPU so compilation is outside the measurement. Nine runs are taken and the median reported, because both sides produce occasional outliers that a mean would let decide the result. And both implementations are checked to return identical result sets first, because a boundary difference means they are not performing the same operation and the comparison is meaningless.</desc>
  <defs>
    <marker id="xo-method-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="500" height="335" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">BEFORE TIMING · THREE CONTROLS</text>
  <circle cx="36" cy="78" r="12" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.6"/>
  <text x="36" y="82" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">1</text>
  <rect x="58" y="44" width="180" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="148" y="70" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Warm both sides</text>
  <text x="148" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">JIT for CPU, compile for GPU</text>
  <text x="264" y="82" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">or you are timing start-up</text>
  <circle cx="36" cy="174" r="12" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.6"/>
  <text x="36" y="178" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">2</text>
  <rect x="58" y="139" width="180" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="148" y="165" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Median of nine</text>
  <text x="148" y="187" text-anchor="middle" font-size="10.5" fill="var(--ink)">discard the first run</text>
  <text x="264" y="178" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">a mean lets one outlier decide</text>
  <line x1="148" y1="115" x2="148" y2="133" stroke="currentColor" stroke-width="2" marker-end="url(#xo-method-a)"/>
  <circle cx="36" cy="268" r="12" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.6"/>
  <text x="36" y="272" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">3</text>
  <rect x="58" y="234" width="180" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="148" y="260" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Assert equal results</text>
  <text x="148" y="282" text-anchor="middle" font-size="10.5" fill="var(--ink)">same set, exactly</text>
  <text x="264" y="272" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">otherwise they differ in what they compute</text>
  <line x1="148" y1="210" x2="148" y2="228" stroke="currentColor" stroke-width="2" marker-end="url(#xo-method-a)"/>
  <text x="24" y="323" font-size="10.5" fill="currentColor" opacity="0.78">Half-open intervals on both sides is the convention worth standardising on.</text>
</svg>
<figcaption>The third control is the one that gets skipped and the one that invalidates everything else. An implementation that is faster because it silently drops boundary cases is not faster.</figcaption>
</figure>

## Backend / Python interop note

There is a third option the comparison usually omits, and on large static datasets it beats both: do the join on the server.

A spatial join between a fixed set of polygons and a large point set — points in administrative areas, sensors in catchments — has a result that does not depend on the camera. Computing it once in `duckdb` or `geopandas` and shipping the answer as a column removes the join from the client entirely.

```python
import duckdb

def precompute_join(points_path: str, areas_path: str) -> None:
    duckdb.sql("INSTALL spatial; LOAD spatial;")
    duckdb.sql(f"""
        COPY (
          SELECT p.*, a.area_id
          FROM read_parquet('{points_path}') p
          LEFT JOIN read_parquet('{areas_path}') a
            ON ST_Within(p.geom, a.geom)
        ) TO 'joined.parquet' (FORMAT PARQUET)
    """)
```

The same reasoning applies to partially-static joins. A join whose polygon set is fixed and whose point set changes — sensors reporting into fixed catchments — can be precomputed per polygon and updated incrementally, so the client never performs a join at all and instead looks up a precomputed area identifier per point. That is a different shape of solution from either row of the comparison and it is frequently the right one, which is the argument for asking whether the join has to be dynamic before measuring how fast it can be made.

That option belongs in the harness as a third row, because a comparison that only weighs CPU against GPU will pick one of them for a problem that should not have been on the client at all. The client-side join earns its place when the query changes with the interaction — a lasso selection, a moving buffer distance, a filter the user is dragging — and those are exactly the cases where the batch is large and the result stays on the GPU.

## Related

- [Compute shader vs CPU spatial indexing](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/compute-shader-vs-cpu-spatial-indexing/) — the topic this page belongs to.
- [Deciding when to offload R-tree queries to the GPU](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/compute-shader-vs-cpu-spatial-indexing/deciding-when-to-offload-rtree-queries-to-the-gpu/) — the structural half of the same question.
- [Binning features into tiles with atomic counters](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/gpu-sorting-and-prefix-sums-for-spatial-data/binning-features-into-tiles-with-atomic-counters/) — the primitive most GPU joins are built on.
- [Frame profiling with timestamp queries](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/frame-profiling-with-timestamp-queries/) — measuring the GPU side honestly.
- [Debugging and validation for spatial GPU pipelines](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/debugging-and-validation-for-spatial-gpu-pipelines/) — confirming both sides compute the same answer.
