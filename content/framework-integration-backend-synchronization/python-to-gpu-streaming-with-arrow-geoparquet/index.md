---
title: "Python-to-GPU Streaming with Arrow & GeoParquet"
description: "Stream GeoParquet columns from Python into WebGPU buffers with byte-exact layout: pyarrow reads, f64 to f32 downcasting, SoA packing, and zero-copy framing."
slug: python-to-gpu-streaming-with-arrow-geoparquet
type: guide
breadcrumb: "Python-to-GPU Streaming"
datePublished: 2026-07-14
dateModified: 2026-07-14
---

# Python-to-GPU Streaming with Arrow & GeoParquet

The fastest client-side WebGPU ingestion path is worthless if the server hands it bytes in the wrong shape. When a Python analytics backend reads a multi-million-point GeoParquet dataset and pushes it to a browser for rendering, every byte the server writes must land in a `GPUBuffer` whose memory layout the WGSL shader already expects — the same coordinate stride, the same scalar width, the same padding — or the client pays a repacking tax on the hot path that erases the benefit of GPU rendering entirely. This area covers the backend half of that contract: reading GeoParquet with pyarrow and GeoPandas, keeping coordinate columns in columnar Arrow buffers, downcasting `float64` to `float32` once on the server, arranging a structure-of-arrays layout that satisfies WGSL alignment, and framing the result so a chunked WebSocket stream feeds the client's mapped buffer without a transform. It is the server-side companion to the binary-transport and zero-copy ingestion patterns established in [Framework Integration & Backend Synchronization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/), and it depends throughout on the byte-layout rules derived in [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/).

<figure class="diagram">
<svg viewBox="0 0 900 428" role="img" aria-labelledby="pg-flow-t pg-flow-d" xmlns="http://www.w3.org/2000/svg" style="max-width:920px;margin:1.5rem auto;display:block;font-family:inherit">
  <title id="pg-flow-t">GeoParquet columns flowing byte-exact from Python into a client GPUBuffer</title>
  <desc id="pg-flow-d">A GeoParquet file on the server is read by pyarrow into columnar Arrow buffers: separate x and y coordinate columns held as float64, plus a uint32 feature id column. A downcast and pack stage converts x and y to float32 and interleaves or concatenates them into a structure-of-arrays block, appending the ids. That contiguous block is sliced zero-copy into a binary WebSocket frame with a small header giving point count and byte offsets. On the client the frame is copied once into a GPUBuffer created with mappedAtCreation, whose storage-buffer layout — a float32 position block followed by a uint32 id block — matches the server layout byte for byte, so the WGSL shader reads coordinates with no repacking.</desc>
  <defs>
    <marker id="pg-arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="900" height="428" fill="var(--canvas,#fbf8f2)"/>
  <!-- stage 1: GeoParquet columnar -->
  <rect x="20" y="60" width="200" height="300" rx="12" fill="none" stroke="var(--teal,#156a73)" stroke-width="2" stroke-dasharray="5 4"/>
  <text x="120" y="82" text-anchor="middle" font-size="13" font-weight="700" fill="var(--teal,#156a73)">GeoParquet · pyarrow</text>
  <g text-anchor="middle" font-size="10.5">
    <rect x="38" y="98" width="164" height="44" rx="6" fill="var(--teal,#156a73)" fill-opacity="0.12" stroke="var(--teal,#156a73)"/>
    <text x="120" y="118" fill="currentColor">x column · f64</text>
    <text x="120" y="133" fill="currentColor" font-size="9">lon / easting</text>
    <rect x="38" y="152" width="164" height="44" rx="6" fill="var(--teal,#156a73)" fill-opacity="0.12" stroke="var(--teal,#156a73)"/>
    <text x="120" y="172" fill="currentColor">y column · f64</text>
    <text x="120" y="187" fill="currentColor" font-size="9">lat / northing</text>
    <rect x="38" y="206" width="164" height="44" rx="6" fill="var(--gold,#d99b27)" fill-opacity="0.14" stroke="var(--gold,#d99b27)"/>
    <text x="120" y="226" fill="currentColor">id column · u32</text>
    <text x="120" y="241" fill="currentColor" font-size="9">feature id</text>
    <rect x="38" y="266" width="164" height="76" rx="6" fill="currentColor" fill-opacity="0.04" stroke="currentColor" stroke-opacity="0.28" stroke-dasharray="4 3"/>
    <text x="120" y="298" fill="currentColor" font-size="9.5" font-style="italic">columnar = one dtype</text>
    <text x="120" y="313" fill="currentColor" font-size="9.5" font-style="italic">per contiguous run</text>
  </g>
  <!-- stage 2: downcast + pack -->
  <rect x="270" y="60" width="200" height="300" rx="12" fill="none" stroke="var(--violet,#6a4a9c)" stroke-width="2" stroke-dasharray="5 4"/>
  <text x="370" y="82" text-anchor="middle" font-size="13" font-weight="700" fill="var(--violet,#6a4a9c)">Downcast + pack</text>
  <g text-anchor="middle" font-size="10.5">
    <rect x="288" y="104" width="164" height="40" rx="6" fill="var(--violet,#6a4a9c)" fill-opacity="0.12" stroke="var(--violet,#6a4a9c)"/>
    <text x="370" y="128" fill="currentColor">f64 → f32 astype</text>
    <rect x="288" y="158" width="164" height="112" rx="6" fill="var(--violet,#6a4a9c)" fill-opacity="0.10" stroke="var(--violet,#6a4a9c)"/>
    <text x="370" y="180" fill="currentColor" font-size="10">SoA block</text>
    <rect x="300" y="192" width="140" height="20" rx="3" fill="var(--teal,#156a73)" fill-opacity="0.18" stroke="var(--teal,#156a73)"/>
    <text x="370" y="206" fill="currentColor" font-size="9">positions · f32</text>
    <rect x="300" y="216" width="140" height="20" rx="3" fill="var(--gold,#d99b27)" fill-opacity="0.18" stroke="var(--gold,#d99b27)"/>
    <text x="370" y="230" fill="currentColor" font-size="9">ids · u32</text>
    <text x="370" y="256" fill="currentColor" font-size="9" font-style="italic">4-byte aligned</text>
    <text x="370" y="300" fill="currentColor" font-size="9.5" font-style="italic">half the bytes</text>
    <text x="370" y="315" fill="currentColor" font-size="9.5" font-style="italic">of f64 source</text>
  </g>
  <!-- stage 3: binary frame -->
  <rect x="520" y="120" width="150" height="180" rx="12" fill="none" stroke="var(--gold,#d99b27)" stroke-width="2" stroke-dasharray="5 4"/>
  <text x="595" y="142" text-anchor="middle" font-size="13" font-weight="700" fill="var(--gold,#d99b27)">Binary frame</text>
  <g text-anchor="middle" font-size="10">
    <rect x="536" y="158" width="118" height="34" rx="5" fill="var(--gold,#d99b27)" fill-opacity="0.14" stroke="var(--gold,#d99b27)"/>
    <text x="595" y="179" fill="currentColor" font-size="9.5">header · count</text>
    <rect x="536" y="200" width="118" height="80" rx="5" fill="var(--teal,#156a73)" fill-opacity="0.12" stroke="var(--teal,#156a73)"/>
    <text x="595" y="236" fill="currentColor" font-size="9.5">SoA payload</text>
    <text x="595" y="252" fill="currentColor" font-size="8.5" font-style="italic">zero-copy slice</text>
  </g>
  <!-- stage 4: client GPUBuffer -->
  <rect x="720" y="60" width="160" height="300" rx="12" fill="none" stroke="var(--teal-deep,#0c4951)" stroke-width="2" stroke-dasharray="5 4"/>
  <text x="800" y="82" text-anchor="middle" font-size="13" font-weight="700" fill="var(--teal-deep,#0c4951)">Client GPUBuffer</text>
  <g text-anchor="middle" font-size="10.5">
    <rect x="738" y="104" width="124" height="120" rx="6" fill="var(--teal,#156a73)" fill-opacity="0.14" stroke="var(--teal,#156a73)"/>
    <text x="800" y="126" fill="currentColor" font-size="10">position block</text>
    <text x="800" y="142" fill="currentColor" font-size="9">f32 · vec2 stride 8</text>
    <line x1="750" y1="152" x2="850" y2="152" stroke="var(--teal,#156a73)" stroke-opacity="0.5"/>
    <line x1="750" y1="172" x2="850" y2="172" stroke="var(--teal,#156a73)" stroke-opacity="0.5"/>
    <line x1="750" y1="192" x2="850" y2="192" stroke="var(--teal,#156a73)" stroke-opacity="0.5"/>
    <rect x="738" y="234" width="124" height="60" rx="6" fill="var(--gold,#d99b27)" fill-opacity="0.16" stroke="var(--gold,#d99b27)"/>
    <text x="800" y="260" fill="currentColor" font-size="10">id block · u32</text>
    <text x="800" y="326" fill="currentColor" font-size="9" font-style="italic">byte-identical to</text>
    <text x="800" y="340" fill="currentColor" font-size="9" font-style="italic">server layout</text>
  </g>
  <!-- flow arrows -->
  <g stroke="currentColor" stroke-width="1.8" fill="none" marker-end="url(#pg-arr)">
    <line x1="222" y1="200" x2="268" y2="200"/>
    <line x1="472" y1="200" x2="518" y2="200"/>
    <line x1="672" y1="200" x2="718" y2="200"/>
  </g>
  <text x="245" y="192" text-anchor="middle" font-size="9" fill="currentColor">read</text>
  <text x="495" y="192" text-anchor="middle" font-size="9" fill="currentColor">frame</text>
  <text x="695" y="192" text-anchor="middle" font-size="9" fill="currentColor">map</text>
  <text x="450" y="410" text-anchor="middle" font-size="11" fill="currentColor">The server decides the byte layout once; the client copies it into GPU memory unchanged.</text>
</svg>
<figcaption>GeoParquet columns are downcast and packed into a structure-of-arrays block on the server, framed zero-copy, and copied once into a client <code>GPUBuffer</code> whose layout matches byte for byte.</figcaption>
</figure>

The diagram fixes the governing principle: the layout decision lives on the server. A columnar Arrow table is already close to what the GPU wants — one dtype per contiguous run — so the transformation from GeoParquet to GPU-ready bytes is mostly a downcast and a concatenation, not a parse. Every section below tightens one link in that chain, from the pyarrow read through the wire frame to the buffer the client maps.

## Prerequisites

1. A working WebGPU client that maps binary payloads into buffers using `mappedAtCreation`, as established in the [ingestion patterns of the framework integration reference](https://www.spatialvisualization.org/framework-integration-backend-synchronization/). This area produces the bytes that path consumes.
2. Familiarity with WGSL storage-buffer alignment — scalar `f32` stride, `vec2`/`vec3` padding, struct rounding — from [memory alignment for spatial data buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/). The server layout must mirror those rules exactly.
3. A Python 3.10+ environment with `pyarrow>=14`, `geopandas>=0.14`, and `numpy>=1.24`. GeoParquet reads use pyarrow's Parquet reader; coordinate extraction uses GeoPandas or direct WKB decoding.
4. A GeoParquet dataset that is already **projected** into the linear coordinate system the shader renders in (Web Mercator metres, typically). Streaming geographic degrees and projecting on the GPU wastes precision and shader cycles; project server-side, once.
5. A duplex transport — a WebSocket channel is assumed here — capable of carrying binary frames without base64 or JSON wrapping.

## Layout and alignment reference

The server serializer and the client buffer descriptor are two encodings of one contract. This table is that contract: every row is a decision the Python side makes that the WGSL side depends on. It scrolls horizontally on narrow viewports.

| Concern | Server (Python) choice | Client / WGSL expectation | Failure if mismatched |
| --- | --- | --- | --- |
| Coordinate scalar | `astype(np.float32)` | `f32` in storage buffer | f64 bytes read as two f32 → garbage coordinates |
| Position element | packed `vec2` (x,y) stride 8 B | `array<vec2<f32>>`, stride 8 | wrong stride shifts every point after the first |
| 3D position | packed `vec3` + pad to 16 B | `array<vec4<f32>>` or explicit pad | `vec3` array stride is 16, not 12 — dropped w drifts data |
| Attribute block | `uint32` block after positions | separate `array<u32>` binding | interleaving u32 into f32 stride corrupts both |
| Block ordering | positions first, ids second | matching bind offsets | swapped offsets bind ids as coordinates |
| Endianness | little-endian (numpy default on x86/ARM) | little-endian (WebGPU mandates) | big-endian host bytes read reversed |
| Frame header | fixed-size, count + offsets | parsed before mapping payload | header bytes bleed into buffer as a phantom point |
| Payload size | multiple of 4 bytes | `size` rounded up to 4 | unaligned `createBuffer` size throws validation error |

Two rows deserve emphasis. The `vec3` stride rule is the single most common byte-drift bug: WGSL rounds a `vec3<f32>` array element up to 16 bytes, so a server that ships tightly packed 12-byte triplets desynchronizes the whole array. Either pad to 16 on the server or, better, keep positions as `vec2` and carry elevation in a parallel column. And endianness is a silent corruptor — it never raises an error, it just renders a scrambled map — so the wire format must be pinned to little-endian, which both numpy on mainstream hardware and the WebGPU memory model already assume.

## Implementation walkthrough

<figure>
<svg viewBox="0 0 929 164" role="img" aria-labelledby="ar-zero-t ar-zero-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="ar-zero-t">From a GeoParquet column to a GPU buffer without a repack</title>
  <desc id="ar-zero-d">Five stages left to right. A GeoParquet file is read into an Arrow table on the Python side. The coordinate columns are cast to f32 and made contiguous, which is the only transformation the server performs. The Arrow IPC stream is written to the response body as raw bytes. In the browser the response is read into an ArrayBuffer, and the column’s byte range is passed straight to writeBuffer with no per-record loop anywhere in the path.</desc>
  <defs>
    <marker id="ar-zero-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="929" height="164" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">GEOPARQUET → GPU · NO PER-RECORD LOOP</text>
  <rect x="24" y="44" width="141" height="86" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="94" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">GeoParquet</text>
  <text x="94" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">read with pyarrow</text>
  <text x="94" y="109" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">columnar on disk</text>
  <rect x="209" y="44" width="141" height="86" rx="10" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="2"/>
  <text x="280" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">Cast to f32</text>
  <text x="280" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">one column operation</text>
  <text x="280" y="109" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">contiguous buffer</text>
  <line x1="169" y1="87" x2="203" y2="87" stroke="currentColor" stroke-width="2" marker-end="url(#ar-zero-a)"/>
  <rect x="394" y="44" width="141" height="86" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="464" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">Arrow IPC</text>
  <text x="464" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">raw bytes on the wire</text>
  <text x="464" y="109" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">no text encoding</text>
  <line x1="354" y1="87" x2="388" y2="87" stroke="currentColor" stroke-width="2" marker-end="url(#ar-zero-a)"/>
  <rect x="579" y="44" width="141" height="86" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="650" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">ArrayBuffer</text>
  <text x="650" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">fetch → arrayBuffer()</text>
  <text x="650" y="109" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">no parse step</text>
  <line x1="539" y1="87" x2="573" y2="87" stroke="currentColor" stroke-width="2" marker-end="url(#ar-zero-a)"/>
  <rect x="764" y="44" width="141" height="86" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="834" y="70" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">writeBuffer</text>
  <text x="834" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">the column byte range</text>
  <text x="834" y="109" text-anchor="middle" font-size="10.5" fill="var(--ink-soft)">straight into VRAM</text>
  <line x1="724" y1="87" x2="758" y2="87" stroke="currentColor" stroke-width="2" marker-end="url(#ar-zero-a)"/>
  <text x="24" y="156" font-size="10.5" fill="currentColor" opacity="0.8">Do filtering and reprojection on the Arrow table in Python, where it is still one vectorised column operation.</text>
</svg>
<figcaption>The property worth protecting is that no stage between the cast and the upload touches individual records. Any loop that appears in that path — a coordinate reprojection, a filter, a validation sweep — reintroduces the per-record cost the columnar format was chosen to avoid.</figcaption>
</figure>

The walkthrough builds the server serializer in stages: read GeoParquet columns, downcast and pack into a structure-of-arrays block, then frame it for the stream. The two deeper pages in this area carry the complete runnable programs; the steps here establish the shape each one fills in.

### Step 1 — Read GeoParquet coordinate columns with pyarrow

Read only the columns the GPU needs. A GeoParquet file stores geometry as WKB by default, but projected point datasets are frequently materialized with plain `x`/`y` float columns precisely so downstream consumers can skip WKB decoding. Selecting columns at read time keeps the row group's other attributes out of memory.

```python
import pyarrow.parquet as pq
import numpy as np

def read_coordinate_columns(path: str) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Read x, y, and feature-id columns from a projected GeoParquet tile.

    Column projection (columns=...) means only these three runs are
    materialized; the WKB geometry blob and other attributes stay on disk.
    """
    table = pq.read_table(path, columns=["x", "y", "feature_id"])
    # zero_copy_only where the Arrow buffer is already contiguous and unmasked.
    x = table.column("x").to_numpy(zero_copy_only=False)   # f64
    y = table.column("y").to_numpy(zero_copy_only=False)   # f64
    ids = table.column("feature_id").to_numpy(zero_copy_only=False)  # int64/int32
    return x, y, ids
```

Reading columns rather than rows is the whole point of a columnar format: the x values sit in one contiguous Arrow buffer, the y values in another. That physical layout is already structure-of-arrays, which is exactly what a WGSL storage buffer wants — the downcast in the next step operates on contiguous runs with no gather. The complete streaming version, including row-group iteration for datasets that exceed memory, is the subject of [streaming GeoParquet columns into WebGPU buffers](https://www.spatialvisualization.org/framework-integration-backend-synchronization/python-to-gpu-streaming-with-arrow-geoparquet/streaming-geoparquet-columns-into-webgpu-buffers/).

### Step 2 — Downcast f64 to f32 and pack structure-of-arrays

WebGPU storage buffers have no native double-precision type, so coordinates must become `f32` before they cross the wire. Doing this once on the server halves the payload and removes per-frame client work.

```python
def pack_soa(x: np.ndarray, y: np.ndarray, ids: np.ndarray) -> bytes:
    """Pack columns into a structure-of-arrays byte block: positions, then ids.

    Positions are interleaved x,y as vec2<f32> (stride 8 bytes) so the GPU
    reads array<vec2<f32>> with no gather. Ids follow as a separate u32 block.
    """
    n = x.shape[0]
    # Interleave into an (N,2) f32 buffer — one downcast, contiguous output.
    positions = np.empty((n, 2), dtype=np.float32)
    positions[:, 0] = x            # numpy casts f64 -> f32 on assignment
    positions[:, 1] = y
    positions = np.ascontiguousarray(positions)     # gap-free row-major

    ids32 = ids.astype(np.uint32, copy=False)       # match array<u32> binding

    # Contiguous SoA: [positions block][ids block]. Both 4-byte aligned.
    return positions.tobytes() + ids32.tobytes()
```

The interleaved `(N, 2)` `float32` array is byte-identical to a WGSL `array<vec2<f32>>`: element *i* occupies bytes `8i .. 8i+8`, x then y. Appending the `uint32` id block keeps positions and attributes in separate contiguous runs, matching two distinct storage-buffer bindings on the client. Because degree-scale coordinates lose precision at `f32`, projected metre coordinates in a tile-local frame are the safe input; for centimetre-accurate data, subtract a tile origin server-side and ship offsets, restoring the high bits in the shader — the same mitigation the [alignment reference](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) documents.

### Step 3 — Frame the block for chunked streaming

A dataset larger than one comfortable message is split into chunks, each carrying a small fixed-size header so the client can size its buffer before copying. The header travels in the same frame as its payload to keep framing atomic.

```python
import struct

# Header: magic(u32) point_count(u32) positions_bytes(u32) ids_bytes(u32)
HEADER = struct.Struct("<IIII")
MAGIC = 0x47505541  # "GPUA" little-endian

def frame_chunk(positions_bytes: bytes, ids_bytes: bytes, count: int) -> bytes:
    """Prepend a fixed 16-byte little-endian header to one SoA chunk."""
    header = HEADER.pack(MAGIC, count, len(positions_bytes), len(ids_bytes))
    return header + positions_bytes + ids_bytes
```

The `<` in every format string pins little-endian, the one wire convention WebGPU mandates and the one an x86 or ARM server already produces — making it explicit documents intent and survives a big-endian build host. The client reads the 16-byte header, allocates a `GPUBuffer` sized to `positions_bytes + ids_bytes` rounded up to 4, and copies the remainder of the frame straight in. Sequencing many such chunks over a live channel, with backpressure and ordering, is detailed in the streaming reference; landing them zero-copy through Arrow's buffer protocol is covered in [zero-copy Arrow buffers to WebGPU storage](https://www.spatialvisualization.org/framework-integration-backend-synchronization/python-to-gpu-streaming-with-arrow-geoparquet/zero-copy-arrow-buffers-to-webgpu-storage/).

## Memory and performance implications

<figure>
<svg viewBox="0 0 845 336" role="img" aria-labelledby="ar-cost-t ar-cost-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="ar-cost-t">Client-side work per million points, by transport</title>
  <desc id="ar-cost-d">A bar chart in milliseconds of main-thread work per million points. GeoJSON costs about 840 milliseconds: 610 to parse the text into JavaScript objects and 230 to walk those objects into a typed array. Arrow with f64 columns costs about 34 milliseconds, all of it narrowing f64 values to f32. Arrow with f32 columns costs about 2 milliseconds, which is the writeBuffer call and nothing else.</desc>
  <defs>
    <marker id="ar-cost-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="845" height="336" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">MAIN-THREAD WORK PER MILLION POINTS · ms</text>
  <rect x="115.0" y="58" width="433.8" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <rect x="548.8" y="58" width="163.6" height="42" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="24" y="76" font-size="11.5" font-weight="700" fill="currentColor">GeoJSON</text>
  <text x="722" y="83" font-size="11" fill="currentColor" opacity="0.9">840 ms</text>
  <rect x="115.0" y="126" width="24.2" height="42" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="24" y="144" font-size="11.5" font-weight="700" fill="currentColor">Arrow f64</text>
  <text x="149" y="151" font-size="11" fill="currentColor" opacity="0.9">34 ms</text>
  <rect x="115.0" y="194" width="1.4" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="212" font-size="11.5" font-weight="700" fill="currentColor">Arrow f32</text>
  <text x="126" y="219" font-size="11" fill="currentColor" opacity="0.9">2 ms</text>
  <line x1="115" y1="256" x2="755" y2="256" stroke="currentColor" stroke-width="1.2" opacity="0.5"/>
  <text x="115" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">0</text>
  <text x="222" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">150</text>
  <text x="328" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">300</text>
  <text x="435" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">450</text>
  <text x="542" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">600</text>
  <text x="648" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">750</text>
  <text x="755" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">900 ms</text>
  <rect x="115" y="295" width="11" height="11" rx="2" fill="var(--coral-soft)" stroke="var(--coral)"/>
  <text x="132" y="304" font-size="10" fill="currentColor" opacity="0.85">text parse</text>
  <rect x="210" y="295" width="11" height="11" rx="2" fill="var(--gold-soft)" stroke="var(--gold)"/>
  <text x="227" y="304" font-size="10" fill="currentColor" opacity="0.85">numeric conversion</text>
  <rect x="351" y="295" width="11" height="11" rx="2" fill="var(--moss-soft)" stroke="var(--moss)"/>
  <text x="368" y="304" font-size="10" fill="currentColor" opacity="0.85">upload only</text>
  <text x="24" y="330" font-size="10.5" fill="currentColor" opacity="0.78">Modelled proportions. The ratios are what matter — the f32 row is bounded by bandwidth, not by the CPU.</text>
</svg>
<figcaption>The bottom row is what "zero-copy" actually means in practice: the bytes that arrive over the network are the bytes the GPU stores, so the main thread does no work proportional to the point count at all.</figcaption>
</figure>

Downcasting on the server is the dominant win: an `(N, 2)` `float64` coordinate array is 16 bytes per point, the `f32` form 8 — a two-times reduction on the wire and in client VRAM, before any compression. For 10 million points that is 160 MiB versus 80 MiB, which is the difference between fitting and not fitting inside a default `maxStorageBufferBindingSize`. The id block adds 4 bytes per point; keeping it in a separate binding rather than interleaving into a per-point struct avoids the padding a mixed struct would force and keeps each binding's stride a clean power of two.

The columnar read is close to free relative to a row-oriented parse. Because pyarrow hands back the x and y buffers as contiguous memory, the only copy is the interleave in Step 2, and even that can be elided when positions are already stored interleaved in the source file. The staging cost that remains is the `tobytes()` materialization; the zero-copy techniques in the deeper page remove it by handing Arrow's underlying buffer to the socket directly.

$$
\text{payload bytes} = \underbrace{8N}_{\text{vec2 f32 positions}} + \underbrace{4N}_{\text{u32 ids}} + \underbrace{16}_{\text{header}} = 12N + 16
$$

Budgeting frames against the client's buffer limits means treating $12N + 16$ as the per-chunk size and choosing $N$ so a chunk stays under both the WebSocket message ceiling and the buffer binding limit. Tuning that chunk size against VRAM headroom is where this work meets the [VRAM budget management across tile zoom levels](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/vram-budget-management-across-tile-zoom-levels/) guidance — a chunk that overflows the per-zoom budget forces an eviction the moment it lands.

## Failure modes and diagnostics

- **dtype mismatch (f64 read as f32).** The server ships `float64` coordinates but the client binds `array<vec2<f32>>`; the GPU reads each 8-byte double as two 4-byte floats, so every coordinate is garbage and the point cloud collapses to a smear near the origin. Detection: rendered points collapse onto a few impossible locations; the payload is exactly double the expected byte size. Fix: `astype(np.float32)` before `tobytes()`, and assert `positions.dtype == np.float32` in the serializer.
- **Endianness drift.** A big-endian build host (or an explicit `>` in a struct format) writes reversed bytes; WebGPU reads little-endian, so coordinates and counts are byte-swapped. Detection: coordinates render mirrored or wildly out of range with no validation error. Fix: pin every `struct` format and numpy `dtype` to little-endian (`<`, `'<f4'`), and verify the header magic decodes on the client before trusting the payload.
- **Padding drift on vec3.** Positions shipped as tightly packed 12-byte `vec3` triplets desync against WGSL's 16-byte `vec3` array stride, so every element after the first reads 4 bytes into the previous one. Detection: the first point is correct, all subsequent points progressively skewed. Fix: pad each `vec3` to 16 bytes server-side, or carry elevation as a parallel `f32` column and keep positions as `vec2`.
- **WKB vs coordinate confusion.** Reading the GeoParquet `geometry` column yields WKB blobs (a 1-byte order flag, a 4-byte type code, then coordinates), not raw floats; shipping those bytes as positions feeds the shader header bytes as coordinates. Detection: the first point per geometry is offset by a fixed 5-byte skew; counts do not match feature counts. Fix: decode WKB to x/y arrays server-side (via GeoPandas `geometry.x`/`geometry.y` or `shapely`), or read the materialized `x`/`y` columns directly as in Step 1.
- **Unaligned payload size.** A payload whose byte length is not a multiple of 4 makes the client round the `GPUBuffer` size up, leaving trailing bytes the shader may read as a phantom point. Detection: an extra stray point at the array tail; `size` and `byteLength` disagree by 1–3. Fix: ensure the positions and ids blocks are each a multiple of 4 bytes (they are by construction for `f32`/`u32`), and pass the exact summed length in the header.

## Choosing what the server sends

The pipeline in this section only pays off if the server is prepared to be opinionated about layout, and there are four decisions worth making once and encoding in the endpoint rather than negotiating per request.

The first is the numeric type. Coordinates should leave the server as `f32` unless the client has an explicit precision strategy, because `f64` doubles the payload for values the GPU cannot store anyway. Where precision genuinely matters, the answer is not `f64` on the wire but a per-tile origin subtracted server-side and small `f32` residuals sent alongside it — the same technique the GPU-side precision work uses, applied one step earlier.

The second is column order and naming. The client builds typed-array views by looking columns up in the schema, so a stable set of column names is an interface contract. Renaming a column is a breaking change even though nothing about the data changed, which is worth documenting next to the endpoint rather than discovering during an upgrade.

The third is batch size. Arrow record batches are the unit of progressive upload, and a batch that is too large delays first paint while one that is too small multiplies per-upload overhead. Fixing it server-side rather than letting the client request it keeps the tuning in one place, close to the row width that actually determines the optimum.

The fourth is what is *not* sent. A GeoParquet file on disk usually carries far more columns than a given map needs, and projection — in the relational sense — is the cheapest optimisation available: selecting three columns instead of thirty cuts the payload by an order of magnitude before any encoding decision is made. Endpoints that accept an explicit column list, and reject requests that omit one, are both faster and easier to reason about than endpoints that return everything.

## Continue in this section

- [Streaming GeoParquet Columns into WebGPU Buffers](https://www.spatialvisualization.org/framework-integration-backend-synchronization/python-to-gpu-streaming-with-arrow-geoparquet/streaming-geoparquet-columns-into-webgpu-buffers/) — the complete pyarrow-to-frame server program with row-group iteration, plus the client-side TypeScript mapping.
- [Zero-Copy Arrow Buffers to WebGPU Storage](https://www.spatialvisualization.org/framework-integration-backend-synchronization/python-to-gpu-streaming-with-arrow-geoparquet/zero-copy-arrow-buffers-to-webgpu-storage/) — emit a payload from Arrow's buffer protocol with no intermediate copy, mapped straight into a storage buffer.
- [Chunking Arrow Record Batches for Progressive GPU Upload](https://www.spatialvisualization.org/framework-integration-backend-synchronization/python-to-gpu-streaming-with-arrow-geoparquet/chunking-arrow-record-batches-for-progressive-gpu-upload/) — where the batch-size floor sits, and why smaller is not always sooner.
- [Serving GeoArrow over WebSockets to a WebGPU Client](https://www.spatialvisualization.org/framework-integration-backend-synchronization/python-to-gpu-streaming-with-arrow-geoparquet/serving-geoarrow-over-websockets-to-a-webgpu-client/) — framing, backpressure, and the cases where HTTP is still the better transport.

Finally, treat the schema as a versioned artefact rather than an implementation detail. The client builds typed-array views from column names, offsets and types, so any change to those is a wire-format change even when the underlying data is identical. Carrying an explicit schema version in the Arrow metadata, and having the client refuse a version it does not recognise, converts an entire class of subtle rendering bugs into one clear error at load time — which is exactly the trade you want when the alternative is geometry drawn at coordinates that look almost right.

## Related

- [Framework Integration & Backend Synchronization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/) — the binary-transport and zero-copy ingestion contract this area serves.
- [Memory Alignment for Spatial Data Buffers](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/memory-alignment-for-spatial-data-buffers/) — the WGSL byte-layout rules the server serializer must mirror.
- [VRAM Budget Management Across Tile Zoom Levels](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/vram-budget-management-across-tile-zoom-levels/) — sizing streamed chunks against the client's memory budget.
- [Reducing GPU Memory Fragmentation During Spatial Aggregation](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/spatial-aggregation-in-gpu-memory/reducing-gpu-memory-fragmentation-during-spatial-aggregation/) — the pooled staging buffers these streamed batches land in.

Up: [Framework Integration & Backend Synchronization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/)
