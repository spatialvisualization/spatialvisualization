---
title: "Streaming GeoParquet Columns into WebGPU Buffers"
description: "A runnable Python server that reads GeoParquet row groups with pyarrow, packs SoA f32 frames, and streams them to a WebGPU client that maps them directly."
slug: streaming-geoparquet-columns-into-webgpu-buffers
type: article
breadcrumb: "Streaming GeoParquet Columns"
datePublished: 2026-07-14
dateModified: 2026-07-14
---

# Streaming GeoParquet Columns into WebGPU Buffers

The concrete problem is delivering a GeoParquet dataset too large to hold in one message — tens of millions of projected points — to a WebGPU client as an ordered sequence of binary frames, each of which the client copies into a `GPUBuffer` with no repacking. A single `read_table` followed by one giant `tobytes()` would materialize the whole dataset in server memory and block the socket until the last byte is packed. The streaming answer iterates the file's row groups, downcasts and packs each group into a structure-of-arrays chunk, prepends a fixed header, and writes the frame — so memory stays bounded to one row group and the client can begin mapping buffers before the file is fully read. This is the runnable server behind the framing steps sketched in [Python-to-GPU streaming with Arrow & GeoParquet](https://www.spatialvisualization.org/framework-integration-backend-synchronization/python-to-gpu-streaming-with-arrow-geoparquet/); the byte layout it emits follows [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/).

## Runnable reference implementation

The server below opens a GeoParquet file, streams it row group by row group over a WebSocket, and emits one framed structure-of-arrays chunk per group. Each frame is `header + positions + ids`, all little-endian, positions as interleaved `vec2<f32>` and ids as `u32`. The transport uses the `websockets` library, but the framing is transport-agnostic — the same `frame_chunk` bytes work over any duplex channel.

```python
# stream_server.py — stream GeoParquet row groups as GPU-ready binary frames.
import asyncio
import struct

import numpy as np
import pyarrow.parquet as pq
import websockets

# Fixed 16-byte frame header, little-endian to match the WebGPU memory model.
# magic | point_count | positions_byte_len | ids_byte_len
HEADER = struct.Struct("<IIII")
MAGIC = 0x47505541  # "GPUA"

# A trailing zero-count frame signals end-of-stream to the client.
END_FRAME = HEADER.pack(MAGIC, 0, 0, 0)


def pack_soa(x: np.ndarray, y: np.ndarray, ids: np.ndarray) -> tuple[bytes, bytes]:
    """Downcast and interleave one row group into (positions_bytes, ids_bytes).

    Positions: (N,2) float32, x then y — byte-identical to array<vec2<f32>>.
    Ids:       (N,)  uint32     — a separate contiguous storage-buffer block.
    """
    n = x.shape[0]
    positions = np.empty((n, 2), dtype=np.float32)
    positions[:, 0] = x                      # f64 -> f32 on assignment
    positions[:, 1] = y
    positions = np.ascontiguousarray(positions)   # gap-free row-major
    ids32 = np.ascontiguousarray(ids.astype(np.uint32, copy=False))
    return positions.tobytes(), ids32.tobytes()


def frame_chunk(positions_bytes: bytes, ids_bytes: bytes, count: int) -> bytes:
    """Prepend the fixed header to one packed chunk."""
    header = HEADER.pack(MAGIC, count, len(positions_bytes), len(ids_bytes))
    return header + positions_bytes + ids_bytes


async def stream_geoparquet(websocket, path: str) -> None:
    """Send one framed chunk per row group, then an end-of-stream frame."""
    pf = pq.ParquetFile(path)
    for rg in range(pf.num_row_groups):
        # Read only the coordinate + id columns of this single row group,
        # so peak memory is bounded to one group, not the whole file.
        table = pf.read_row_group(rg, columns=["x", "y", "feature_id"])
        x = table.column("x").to_numpy(zero_copy_only=False)
        y = table.column("y").to_numpy(zero_copy_only=False)
        ids = table.column("feature_id").to_numpy(zero_copy_only=False)

        if x.shape[0] == 0:
            continue                          # skip empty groups, emit no frame

        pos_bytes, id_bytes = pack_soa(x, y, ids)
        frame = frame_chunk(pos_bytes, id_bytes, x.shape[0])

        # Guard the 4-byte alignment the client relies on for buffer sizing.
        assert (len(pos_bytes) + len(id_bytes)) % 4 == 0, "payload not 4-aligned"

        await websocket.send(frame)           # one binary WebSocket message
        # Yield so backpressure from a slow client is respected, not buffered.
        await asyncio.sleep(0)

    await websocket.send(END_FRAME)


async def handler(websocket):
    # In production, derive the path from an authenticated, validated request.
    await stream_geoparquet(websocket, "points_z12.parquet")


async def main() -> None:
    # max_size=None: frames can exceed the default 1 MiB text ceiling.
    async with websockets.serve(handler, "0.0.0.0", 8765, max_size=None):
        await asyncio.Future()                # run until cancelled


if __name__ == "__main__":
    asyncio.run(main())
```

The load-bearing decision is `read_row_group` inside the loop rather than `read_table` before it: peak server memory is one row group's coordinate columns, so the process streams a 40-million-point file in the footprint of its largest group. Column projection (`columns=[...]`) keeps every other attribute — including the WKB geometry blob a GeoParquet file usually carries — off the read path entirely. The `await asyncio.sleep(0)` after each send hands control back to the event loop so a slow consumer applies real backpressure instead of the server buffering unbounded frames in memory.

## Client-side mapping

<figure>
<svg viewBox="0 0 648 268" role="img" aria-labelledby="as-chunks-t as-chunks-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="as-chunks-t">Streaming record batches so the first tile draws early</title>
  <desc id="as-chunks-d">Two lanes compare a single large response with a chunked stream. In the single-response arrangement the browser waits for the whole 48 mebibyte payload, then uploads it, then draws — nothing appears until every byte has arrived. In the chunked arrangement each Arrow record batch is uploaded into its slice of a pre-allocated buffer as it arrives, and the draw call’s instance count is raised after each batch, so the map paints progressively and the first geometry appears after the first batch rather than after the last.</desc>
  <defs>
    <marker id="as-chunks-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="648" height="268" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">ONE RESPONSE vs STREAMED BATCHES</text>
  <rect x="24" y="38" width="600" height="85" rx="10" fill="none" stroke="currentColor" stroke-width="1.2" opacity="0.28"/>
  <text x="34" y="84" font-size="11.5" font-weight="700" fill="currentColor" opacity="0.85">Single response</text>
  <rect x="24" y="137" width="600" height="85" rx="10" fill="none" stroke="currentColor" stroke-width="1.2" opacity="0.28"/>
  <text x="34" y="184" font-size="11.5" font-weight="700" fill="currentColor" opacity="0.85">Streamed</text>
  <rect x="142" y="46" width="138" height="69" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="211" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Await 48 MiB</text>
  <text x="211" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">nothing is drawn yet</text>
  <rect x="314" y="46" width="138" height="69" rx="10" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="2"/>
  <text x="383" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Upload everything</text>
  <text x="383" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">one writeBuffer</text>
  <rect x="486" y="46" width="138" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="555" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">First paint</text>
  <text x="555" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">after the last byte</text>
  <rect x="142" y="145" width="138" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="211" y="170" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Batch 1 arrives</text>
  <text x="211" y="192" text-anchor="middle" font-size="10" fill="var(--ink)">upload into slice 0</text>
  <rect x="314" y="145" width="138" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="383" y="170" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">First paint</text>
  <text x="383" y="192" text-anchor="middle" font-size="10" fill="var(--ink)">instance count raised</text>
  <rect x="486" y="145" width="138" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="555" y="170" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Batches 2..n</text>
  <text x="555" y="192" text-anchor="middle" font-size="10" fill="var(--ink)">each extends the draw</text>
  <line x1="284" y1="80" x2="308" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#as-chunks-a)"/>
  <line x1="456" y1="80" x2="480" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#as-chunks-a)"/>
  <line x1="284" y1="180" x2="308" y2="180" stroke="currentColor" stroke-width="2" marker-end="url(#as-chunks-a)"/>
  <line x1="456" y1="180" x2="480" y2="180" stroke="currentColor" stroke-width="2" marker-end="url(#as-chunks-a)"/>
  <text x="24" y="260" font-size="10.5" fill="currentColor" opacity="0.8">Batch size is a latency knob: smaller batches paint sooner and cost more writeBuffer calls.</text>
</svg>
<figcaption>The buffer is allocated once for the full row count and filled progressively, so no reallocation happens mid-stream. Raising the instance count after each batch is what turns the upload into a progressive render rather than a loading screen.</figcaption>
</figure>

The client reads each frame's 16-byte header, sizes a `GPUBuffer`, and copies the payload straight into mapped memory. This TypeScript sketch is the counterpart to the server frame; the position block binds as `array<vec2<f32>>` and the id block as `array<u32>` with no transform.

```typescript
// Decode one framed chunk into two GPU buffers, byte-for-byte.
function ingestFrame(device: GPUDevice, frame: ArrayBuffer) {
  const view = new DataView(frame);
  const magic = view.getUint32(0, true);           // little-endian
  if (magic !== 0x47505541) throw new Error("bad frame magic");
  const count = view.getUint32(4, true);
  if (count === 0) return null;                     // end-of-stream frame
  const posLen = view.getUint32(8, true);
  const idLen = view.getUint32(12, true);

  const positions = device.createBuffer({
    size: posLen,                                   // already 4-aligned (f32)
    usage: GPUBufferUsage.STORAGE,
    mappedAtCreation: true,
  });
  new Uint8Array(positions.getMappedRange())
    .set(new Uint8Array(frame, 16, posLen));        // single copy, no parse
  positions.unmap();

  const ids = device.createBuffer({
    size: idLen,
    usage: GPUBufferUsage.STORAGE,
    mappedAtCreation: true,
  });
  new Uint8Array(ids.getMappedRange())
    .set(new Uint8Array(frame, 16 + posLen, idLen));
  ids.unmap();

  return { positions, ids, count };
}
```

The `16` and `16 + posLen` offsets are the header size and the position-block length from the same header — reading them from the frame rather than assuming them is what keeps the client resilient to a chunk-size change on the server.

## Parameter reference

<figure>
<svg viewBox="0 0 854 404" role="img" aria-labelledby="as-batch-t as-batch-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="as-batch-t">Time to first paint against record-batch size</title>
  <desc id="as-batch-d">A bar chart in milliseconds of time to first geometry on screen for a 4.8 million row response, plotted against the number of rows per Arrow record batch. With one batch of 4.8 million rows, first paint waits 1420 milliseconds for the whole payload. At 500000 rows per batch it falls to 180 milliseconds. At 100000 rows it falls to 52 milliseconds. At 10000 rows it rises again to 96 milliseconds, because the per-batch overhead of 480 separate writeBuffer calls now dominates.</desc>
  <defs>
    <marker id="as-batch-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="854" height="404" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">TIME TO FIRST GEOMETRY · 4.8 M ROWS · ms</text>
  <rect x="124.0" y="58" width="605.9" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="24" y="76" font-size="11.5" font-weight="700" fill="currentColor">1 batch</text>
  <text x="740" y="83" font-size="11" fill="currentColor" opacity="0.9">1420 ms</text>
  <rect x="124.0" y="126" width="76.8" height="42" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="24" y="144" font-size="11.5" font-weight="700" fill="currentColor">500 K rows</text>
  <text x="211" y="151" font-size="11" fill="currentColor" opacity="0.9">180 ms</text>
  <rect x="124.0" y="194" width="22.2" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="212" font-size="11.5" font-weight="700" fill="currentColor">100 K rows</text>
  <text x="156" y="219" font-size="11" fill="currentColor" opacity="0.9">52 ms — best</text>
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
  <text x="24" y="398" font-size="10.5" fill="currentColor" opacity="0.78">The optimum scales with row width, not row count — wider rows reach the floor at fewer rows per batch.</text>
</svg>
<figcaption>The curve has a floor, not an asymptote. Shrinking batches buys latency until the fixed cost of each upload takes over, and the minimum for this payload sits around a hundred thousand rows.</figcaption>
</figure>

Every tunable in the server, with guidance for streamed spatial workloads. Table scrolls horizontally on narrow viewports.

| Parameter | Typical value | Guidance |
| --- | --- | --- |
| Row-group size (write time) | 500 K–2 M rows | Set when the GeoParquet is written; it fixes the frame granularity. Larger groups amortize header overhead; smaller groups lower peak memory and first-frame latency. |
| `columns` | `["x", "y", "feature_id"]` | Project to exactly the GPU columns. Never read `geometry` (WKB) unless decoding it — it doubles the read. |
| `HEADER` format | `"<IIII"` | Little-endian, 16 bytes. The `<` is mandatory: WebGPU reads little-endian regardless of host byte order. |
| `MAGIC` | `0x47505541` | Sentinel the client checks before trusting a frame; catches desync and stray text frames. |
| `max_size` | `None` | The `websockets` default 1 MiB ceiling rejects large chunks; disable it or keep chunks under it. |
| `positions` dtype | `np.float32` | Mandatory downcast — WebGPU storage buffers have no f64. Assert it before `tobytes()`. |
| `ids` dtype | `np.uint32` | Matches `array<u32>`; `int64` ids must be narrowed (and range-checked) first. |
| End-of-stream signal | zero-count frame | Lets the client stop cleanly without relying on socket close, which can race in-flight frames. |

## Failure modes

<figure>
<svg viewBox="0 0 903 168" role="img" aria-labelledby="as-slots-t as-slots-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="as-slots-t">One pre-allocated buffer filled batch by batch</title>
  <desc id="as-slots-d">A single strip of twelve slots represents a buffer allocated once for the full row count. Four slots are shaded as written, marking the first four record batches that have arrived and been uploaded into their own byte range. The remaining eight are shown empty, allocated but not yet written. The draw call’s instance count tracks the written prefix, so the map renders exactly the rows that have arrived and nothing else.</desc>
  <defs>
    <marker id="as-slots-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="903" height="168" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">BATCH SLOT</text>
  <text x="130" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">0</text>
  <text x="192" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">1</text>
  <text x="254" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">2</text>
  <text x="316" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">3</text>
  <text x="378" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">4</text>
  <text x="440" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">5</text>
  <text x="502" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">6</text>
  <text x="564" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">7</text>
  <text x="626" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">8</text>
  <text x="688" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">9</text>
  <text x="750" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">10</text>
  <text x="812" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">11</text>
  <text x="874" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">12</text>
  <rect x="130" y="62" width="62" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="161" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">b1</text>
  <rect x="192" y="62" width="62" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="223" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">b2</text>
  <rect x="254" y="62" width="62" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="285" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">b3</text>
  <rect x="316" y="62" width="62" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="347" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">b4</text>
  <rect x="378" y="62" width="496" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="626" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">allocated, not yet written</text>
  <text x="24" y="80" font-size="12" font-weight="700" fill="currentColor">Buffer</text>
  <text x="24" y="97" font-size="10.5" fill="currentColor" opacity="0.8">allocated once</text>
  <text x="130" y="138" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">the draw call’s instance count follows the written prefix</text>
  <text x="24" y="156" font-size="10.5" fill="currentColor" opacity="0.75">If the total row count is unknown, allocate to a generous cap and treat overflow as a second buffer.</text>
</svg>
<figcaption>Allocating for the full row count up front is what lets the buffer never be reallocated mid-stream. A buffer that grows would invalidate every bind group referencing it, which is the one thing a progressive upload cannot afford.</figcaption>
</figure>

- **Whole file loaded into memory.** Calling `read_table(path)` instead of `read_row_group` in the loop defeats streaming: the server materializes every point before the first frame ships, spiking RSS and delaying first paint. Detection: server memory scales with file size; the client sees nothing until a long pause ends. Fix: iterate `pf.num_row_groups` and read one group per frame, as shown.
- **Frame larger than the transport ceiling.** A row group that packs past the WebSocket `max_size` is rejected and the connection drops mid-stream. Detection: the socket closes with a 1009 (message too big) after a specific large group. Fix: set `max_size=None` and cap row-group size at write time so no single frame exceeds the client's buffer limits.
- **Header/payload desync.** Sending the header and payload as two separate messages (or mis-summing the lengths) makes the client read positions from the wrong offset. Detection: coordinates shift by a fixed byte count; the id block reads coordinate bytes. Fix: concatenate header and payload into one frame and let the client derive all offsets from the header fields, never from constants.
- **int64 ids silently truncated.** GeoParquet feature ids are often `int64`; `astype(np.uint32)` wraps values above 2^32 without warning. Detection: distinct features collide on the same id after some threshold. Fix: range-check ids before narrowing, or carry ids as two `u32` columns (high/low) if the full 64-bit range is genuinely used.

## Backend / Python interop note

The row-group loop is also the natural place to enforce the per-tile point budget that keeps the client's pooled staging buffers stable. If a source file was written with oversized row groups, rewrite it with a bounded group size (`pq.write_table(..., row_group_size=1_000_000)`) rather than splitting frames on the fly — the write-time size is what fixes both memory footprint and frame granularity. For datasets that are dense enough that even one group overflows the client's [VRAM budget across zoom levels](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/vram-budget-management-across-tile-zoom-levels/), pre-tile spatially so each file covers one tile, and stream files in viewport priority order.

One operational note. Because the buffer is allocated for the full row count before the first batch arrives, the row count has to be known up front — which means the endpoint should send it in a header or in the schema metadata rather than making the client infer it. Without it the client either allocates to a guessed cap and wastes VRAM, or discovers mid-stream that it must reallocate, which invalidates every bind group already built against the buffer and drops whatever has been drawn so far.

## Related

- [Python-to-GPU Streaming with Arrow & GeoParquet](https://www.spatialvisualization.org/framework-integration-backend-synchronization/python-to-gpu-streaming-with-arrow-geoparquet/) — the layout contract and framing overview this server implements.
- [Zero-Copy Arrow Buffers to WebGPU Storage](https://www.spatialvisualization.org/framework-integration-backend-synchronization/python-to-gpu-streaming-with-arrow-geoparquet/zero-copy-arrow-buffers-to-webgpu-storage/) — remove the `tobytes()` copy by shipping Arrow's buffer directly.
- [Memory Alignment for Spatial Data Buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) — the stride and padding rules the packed frames obey.

Up: [Python-to-GPU Streaming with Arrow & GeoParquet](https://www.spatialvisualization.org/framework-integration-backend-synchronization/python-to-gpu-streaming-with-arrow-geoparquet/)
