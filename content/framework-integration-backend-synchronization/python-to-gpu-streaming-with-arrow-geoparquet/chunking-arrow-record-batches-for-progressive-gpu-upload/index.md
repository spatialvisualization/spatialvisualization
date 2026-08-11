---
title: "Chunking Arrow Record Batches for Progressive GPU Upload"
description: "Batch size is a latency knob: too large and first paint waits for the whole payload, too small and per-upload overhead dominates. Where the floor sits, and how to find it."
slug: chunking-arrow-record-batches-for-progressive-gpu-upload
type: article
breadcrumb: "Chunking Record Batches"
datePublished: 2026-08-11
dateModified: 2026-08-11
---

# Chunking Arrow Record Batches for Progressive GPU Upload

An Arrow response that arrives as one record batch cannot paint until its last byte lands; the same response split into batches can paint after the first. That is the whole argument for chunking, and the interesting part is that the relationship between batch size and time-to-first-geometry has a floor rather than an asymptote — past a certain point, smaller batches make things worse because per-upload overhead starts to dominate. This page covers where that floor sits, how the client consumes a stream of batches into one pre-allocated buffer, and the row count that has to travel ahead of the data. It is one stage of [Python to GPU streaming with Arrow and GeoParquet](https://www.spatialvisualization.org/framework-integration-backend-synchronization/python-to-gpu-streaming-with-arrow-geoparquet/).

<figure>
<svg viewBox="0 0 854 404" role="img" aria-labelledby="cb-latency-t cb-latency-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="cb-latency-t">Time to first geometry against batch size</title>
  <desc id="cb-latency-d">A bar chart in milliseconds of the delay before any geometry appears, for a 4.8 million row response under four batching choices. A single batch waits 1420 milliseconds for the whole payload. Batches of 500 000 rows wait 180 milliseconds. Batches of 100 000 rows wait 52 milliseconds, the minimum. Batches of 10 000 rows wait 96 milliseconds, because 480 separate uploads cost more in fixed overhead than the smaller wait saves.</desc>
  <defs>
    <marker id="cb-latency-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="854" height="404" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">TIME TO FIRST GEOMETRY · ms</text>
  <rect x="124.0" y="58" width="605.9" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="24" y="76" font-size="11.5" font-weight="700" fill="currentColor">One batch</text>
  <text x="740" y="83" font-size="11" fill="currentColor" opacity="0.9">1420 ms</text>
  <rect x="124.0" y="126" width="76.8" height="42" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="24" y="144" font-size="11.5" font-weight="700" fill="currentColor">500 K rows</text>
  <text x="211" y="151" font-size="11" fill="currentColor" opacity="0.9">180 ms</text>
  <rect x="124.0" y="194" width="22.2" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="212" font-size="11.5" font-weight="700" fill="currentColor">100 K rows</text>
  <text x="156" y="219" font-size="11" fill="currentColor" opacity="0.9">52 ms — the floor</text>
  <rect x="124.0" y="262" width="41.0" height="42" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="24" y="280" font-size="11.5" font-weight="700" fill="currentColor">10 K rows</text>
  <text x="175" y="287" font-size="11" fill="currentColor" opacity="0.9">96 ms</text>
  <line x1="124" y1="324" x2="764" y2="324" stroke="currentColor" stroke-width="1.2" opacity="0.5"/>
  <text x="124" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">0</text>
  <text x="252" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">300</text>
  <text x="380" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">600</text>
  <text x="508" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">900</text>
  <text x="636" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">1200</text>
  <text x="764" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">1500 ms</text>
  <rect x="124" y="363" width="11" height="11" rx="2" fill="var(--coral-soft)" stroke="var(--coral)"/>
  <text x="141" y="372" font-size="10" fill="currentColor" opacity="0.85">waits for everything</text>
  <rect x="265" y="363" width="11" height="11" rx="2" fill="var(--gold-soft)" stroke="var(--gold)"/>
  <text x="282" y="372" font-size="10" fill="currentColor" opacity="0.85">workable</text>
  <rect x="356" y="363" width="11" height="11" rx="2" fill="var(--moss-soft)" stroke="var(--moss)"/>
  <text x="372" y="372" font-size="10" fill="currentColor" opacity="0.85">best</text>
  <text x="24" y="398" font-size="10.5" fill="currentColor" opacity="0.78">The turn is a byte threshold, not a row count — it moves with how wide the rows are.</text>
</svg>
<figcaption>The curve has a floor rather than an asymptote, and the last row is the one people find surprising: past the turn, smaller batches make first paint later, not sooner.</figcaption>
</figure>

## Runnable reference implementation

The buffer is allocated once for the full row count and filled progressively. Nothing is ever reallocated, because a reallocation invalidates every bind group already built against the buffer.

```typescript
interface StreamTarget {
  buffer: GPUBuffer;         // allocated for totalRows * stride
  stride: number;            // bytes per row
  written: number;           // rows written so far — also the instance count
}

async function streamBatches(
  device: GPUDevice,
  response: Response,
  totalRows: number,         // from a header — see the note below
  stride: number,
): Promise<StreamTarget> {
  const target: StreamTarget = {
    buffer: device.createBuffer({
      label: "streamed-points",
      size: totalRows * stride,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    }),
    stride,
    written: 0,
  };

  for await (const batch of readArrowBatches(response.body!)) {
    const column = batch.getChildAt(0)!;             // the coordinate column
    const view = new Float32Array(
      column.data.buffers[1].buffer,
      column.data.buffers[1].byteOffset,
      batch.numRows * (stride / Float32Array.BYTES_PER_ELEMENT),
    );
    device.queue.writeBuffer(target.buffer, target.written * stride, view);
    target.written += batch.numRows;                 // the draw grows with it
  }
  return target;
}
```

The draw call reads `written` as its instance count, so the map paints exactly the rows that have arrived and nothing else. No branch, no placeholder geometry, no special case for the partially-loaded state — the count is simply smaller for a while.

## Parameter reference

| Value | Setting here | Guidance |
| --- | --- | --- |
| Rows per batch | ~100 000 | The floor for a narrow row. Wider rows reach it at fewer rows, since the knob is really bytes per batch. |
| Bytes per batch | ~1–2 MiB | The more portable way to state the same thing; tune this rather than the row count. |
| Total row count | in a header | The client must know it before the first batch to size the buffer. |
| Buffer usage | `VERTEX | COPY_DST` | No `MAP_WRITE`; `writeBuffer` is the right path for a stream. |
| Reallocation | never | Invalidates every bind group; allocate to the total up front. |

<figure>
<svg viewBox="0 0 927 168" role="img" aria-labelledby="cb-fill-t cb-fill-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="cb-fill-t">One buffer, filled as the batches land</title>
  <desc id="cb-fill-d">A single strip of twelve slots represents a buffer allocated once for the full row count. Five slots are shaded as written, marking the batches that have arrived and been uploaded into their own byte ranges. The remaining seven are allocated but not yet written. The draw call reads its instance count from the written prefix, so the map shows exactly the rows that have landed and no placeholder geometry is needed for the rest.</desc>
  <defs>
    <marker id="cb-fill-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="927" height="168" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">BATCH SLOT</text>
  <text x="154" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">0</text>
  <text x="216" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">1</text>
  <text x="278" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">2</text>
  <text x="340" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">3</text>
  <text x="402" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">4</text>
  <text x="464" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">5</text>
  <text x="526" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">6</text>
  <text x="588" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">7</text>
  <text x="650" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">8</text>
  <text x="712" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">9</text>
  <text x="774" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">10</text>
  <text x="836" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">11</text>
  <text x="898" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">12</text>
  <rect x="154" y="62" width="62" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="185" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">b1</text>
  <rect x="216" y="62" width="62" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="247" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">b2</text>
  <rect x="278" y="62" width="62" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="309" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">b3</text>
  <rect x="340" y="62" width="62" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="371" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">b4</text>
  <rect x="402" y="62" width="62" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="433" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">b5</text>
  <rect x="464" y="62" width="434" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="681" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">allocated, not yet written</text>
  <text x="24" y="80" font-size="12" font-weight="700" fill="currentColor">Buffer</text>
  <text x="24" y="97" font-size="10.5" fill="currentColor" opacity="0.8">sized to total rows</text>
  <text x="154" y="138" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">the instance count follows the written prefix — no special case for partial data</text>
  <text x="24" y="156" font-size="10.5" fill="currentColor" opacity="0.75">This is why the total row count has to arrive before the first batch does.</text>
</svg>
<figcaption>Allocating for the total up front is what makes the stream simple. A buffer that grows would invalidate every bind group referencing it, which is the one thing a progressive upload cannot afford mid-stream.</figcaption>
</figure>

## Where the floor comes from

Each `writeBuffer` has a fixed cost — validation, a staging allocation inside the implementation, and a queue operation — that is independent of how many bytes it moves. At a megabyte per call that cost is noise; at ten kilobytes it is most of the work.

The crossover is what produces the U-shaped curve. Halving the batch size halves the time until the first batch arrives, which is a real win, and doubles the number of uploads, which is a real cost. While the first effect dominates, smaller is better; once the second does, smaller is worse. For a typical narrow row the turn is somewhere around one to two megabytes per batch, which at eight bytes per row is a few hundred thousand rows.

That framing also explains why the optimum moves with row width rather than row count. A row carrying twelve attributes reaches the same byte threshold at a tenth of the rows, so a batch size expressed in rows and tuned on one dataset will be badly wrong on another. Expressing it in bytes and deriving the row count from the stride is the portable version.

The last consideration is the network. Batches arriving over a slow connection are already spread out in time, so the per-upload overhead is hidden by the wait — which means the optimum on a fast local connection is not the optimum in production. Tuning against a throttled connection is closer to the truth.

## What to do when the row count is unknown

Sizing the buffer up front needs a total, and there are pipelines where the server genuinely cannot supply one — a query whose result set is computed as it streams, or a live feed with no end. Three responses work, in increasing order of complexity.

The simplest is to allocate to a cap. Pick a maximum the application is willing to render — a few million rows — allocate for it, and treat overflow as a truncation with a visible warning. That is honest, costs one allocation, and for an interactive map is usually correct: nobody is reading four million individually rendered points anyway.

The second is a chain of buffers. When one fills, allocate another and draw both. The bind groups for the first stay valid, which is the property that matters, and the draw becomes two calls instead of one. It handles unbounded input at the cost of a growing draw list, and it is the right answer for a live feed.

The third is a compaction pass. When the chain gets long, run a compute pass that copies the live rows into one new buffer and retire the old ones. That is real work and real complexity, and it is only worth it for a long-running session where the chain would otherwise grow without bound.

What does not work is reallocating and copying in place, because the moment the buffer identity changes every bind group referencing it is invalid — and rebuilding those mid-stream is exactly the stall the progressive upload was designed to avoid.

## Ordering, and whether it matters

Arrow record batches arrive in the order the server wrote them, and over HTTP that order is preserved. That gives the client one property worth knowing about: the rows in the buffer are in the same order as the rows in the source table.

For most rendering that is irrelevant — points are drawn as a set. It becomes relevant in three cases. If the source was sorted spatially, as the Morton-ordering work recommends, the buffer inherits that locality and every later pass reads it coalesced. If the client needs to correlate a rendered feature with a row in a table shown alongside the map, the index into the buffer is the index into the table, which makes picking trivial. And if a second column arrives in a separate request — geometry from one endpoint, attributes from another — the two only line up if both preserved the order.

That last case is worth guarding rather than assuming. A server that parallelises its query across workers can return rows in completion order rather than source order unless it is explicitly told not to, and the symptom is attributes attached to the wrong features, which looks like a data problem and is a transport one.

## Failure modes

- **Nothing renders until the whole response arrives.** The batches are being collected into an array and uploaded at the end. The upload has to happen per batch.
- **A `RangeError` constructing the typed-array view.** The Arrow buffer's byte offset is not aligned to the element size, which happens with a hand-rolled serialiser that does not pad. Use the standard IPC writer.
- **The draw call renders garbage past the loaded rows.** The instance count was set to the total rather than to `written`.
- **Frame hitches during the stream.** Batches are too large, or several arrive in one frame. Bound the uploads per frame exactly as a tile pipeline does.
- **The buffer is reallocated mid-stream.** The total row count was not known up front, so the client guessed and had to grow. Send it in a header.

<figure>
<svg viewBox="0 0 488 276" role="img" aria-labelledby="cb-tune-t cb-tune-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="cb-tune-t">Which knob to turn, and what it moves</title>
  <desc id="cb-tune-d">A table of four tuning choices with what each one improves and what it costs. Smaller batches improve time to first paint and cost more fixed per-upload overhead. Larger batches improve total throughput and cost a later first paint. Bounding uploads per frame improves frame smoothness and costs a slightly later completion. Sizing batches by bytes rather than rows improves portability across datasets and costs nothing at all.</desc>
  <defs>
    <marker id="cb-tune-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="488" height="276" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">BATCH TUNING · IMPROVES · COSTS</text>
  <text x="214" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Improves</text>
  <text x="342" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Costs</text>
  <line x1="24" y1="70" x2="407" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">Smaller batches</text>
  <rect x="155" y="81" width="117" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="214" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">first paint</text>
  <rect x="284" y="81" width="117" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="342" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">per-upload overhead</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">Larger batches</text>
  <rect x="155" y="123" width="117" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="214" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">total throughput</text>
  <rect x="284" y="123" width="117" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="342" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">later first paint</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">Bound per frame</text>
  <rect x="155" y="165" width="117" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="214" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">frame smoothness</text>
  <rect x="284" y="165" width="117" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="342" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">slightly later finish</text>
  <text x="24" y="227" font-size="11.5" font-weight="700" fill="currentColor">Size by bytes</text>
  <rect x="155" y="207" width="117" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="214" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">portability</text>
  <rect x="284" y="207" width="117" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="342" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">nothing</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.78">Tune against a throttled connection — a fast local link hides the per-upload cost entirely.</text>
</svg>
<figcaption>The last row is free and the one most often skipped. A batch size tuned in rows on a narrow dataset is badly wrong on a wide one, and the fix is one division by the stride.</figcaption>
</figure>

## Backend / Python interop note

`pyarrow` writes batched IPC streams directly, and the batch size is a parameter of the write rather than something the client can influence — which makes it a server-side tuning decision.

```python
import pyarrow as pa
import pyarrow.ipc as ipc

def stream_batches(table: pa.Table, target_bytes: int = 1_500_000):
    """Yield IPC-framed batches sized by bytes rather than by rows."""
    row_bytes = table.nbytes / max(table.num_rows, 1)
    rows_per_batch = max(int(target_bytes / row_bytes), 1)
    sink = pa.BufferOutputStream()
    with ipc.new_stream(sink, table.schema) as writer:
        for batch in table.to_batches(max_chunksize=rows_per_batch):
            writer.write_batch(batch)
    return sink.getvalue()
```

Two things belong in the response alongside the data. The total row count, as a header, because the client sizes its buffer before the first batch arrives. And the schema version, so a client can refuse a layout it does not recognise rather than reading the wrong columns — the same versioning discipline the [zero-copy path](https://www.spatialvisualization.org/framework-integration-backend-synchronization/python-to-gpu-streaming-with-arrow-geoparquet/zero-copy-arrow-buffers-to-webgpu-storage/) depends on.

Sizing by bytes rather than by rows, as above, is what makes one endpoint serve narrow point data and wide attribute tables without separate tuning.

## Related

- [Python to GPU streaming with Arrow and GeoParquet](https://www.spatialvisualization.org/framework-integration-backend-synchronization/python-to-gpu-streaming-with-arrow-geoparquet/) — the topic this page belongs to.
- [Streaming GeoParquet columns into WebGPU buffers](https://www.spatialvisualization.org/framework-integration-backend-synchronization/python-to-gpu-streaming-with-arrow-geoparquet/streaming-geoparquet-columns-into-webgpu-buffers/) — the upload path in full.
- [Zero-copy Arrow buffers to WebGPU storage](https://www.spatialvisualization.org/framework-integration-backend-synchronization/python-to-gpu-streaming-with-arrow-geoparquet/zero-copy-arrow-buffers-to-webgpu-storage/) — what must not be copied along the way.
- [Serving GeoArrow over WebSockets to a WebGPU client](https://www.spatialvisualization.org/framework-integration-backend-synchronization/python-to-gpu-streaming-with-arrow-geoparquet/serving-geoarrow-over-websockets-to-a-webgpu-client/) — the same batching over a persistent connection.
- [Building an LRU VRAM cache for tile buffers](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/vram-budget-management-across-tile-zoom-levels/building-an-lru-vram-cache-for-tile-buffers/) — where the streamed buffers live afterwards.
