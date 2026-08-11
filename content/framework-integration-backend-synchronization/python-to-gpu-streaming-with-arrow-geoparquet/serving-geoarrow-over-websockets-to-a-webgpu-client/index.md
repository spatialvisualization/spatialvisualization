---
title: "Serving GeoArrow over WebSockets to a WebGPU Client"
description: "A persistent connection turns a tile fetch into a subscription. The framing, the backpressure that stops a fast producer flooding a slow GPU, and when HTTP is still better."
slug: serving-geoarrow-over-websockets-to-a-webgpu-client
type: article
breadcrumb: "GeoArrow over WebSockets"
datePublished: 2026-08-11
dateModified: 2026-08-11
---

# Serving GeoArrow over WebSockets to a WebGPU Client

HTTP is the right transport for tiles, because tiles are cacheable, immutable and requested on demand. A live feed is none of those: positions update continuously, the client wants everything for a region rather than a specific URL, and a request per update would spend more on headers than on data. A WebSocket carrying framed GeoArrow batches is the natural fit, and the engineering is almost entirely about backpressure — a producer that outruns the client's ability to upload will fill a buffer somewhere, and where it fills decides whether the map degrades gracefully or falls over. This page is the framing, the flow control, and the cases where HTTP is still the better answer. It is one stage of [Python to GPU streaming with Arrow and GeoParquet](https://www.spatialvisualization.org/framework-integration-backend-synchronization/python-to-gpu-streaming-with-arrow-geoparquet/).

<figure>
<svg viewBox="0 0 798 268" role="img" aria-labelledby="ws-window-t ws-window-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="ws-window-t">A send window keeps the queue on the server</title>
  <desc id="ws-window-d">Two lanes compare an unwindowed stream with a windowed one. Without a window the server sends continuously, batches queue in the network and in the browser where the application cannot see them, and the client renders data that is seconds old while memory grows. With a window the server sends at most three unacknowledged batches, the client acknowledges after issuing each upload, and the queue forms in the server where stale updates can be coalesced or dropped.</desc>
  <defs>
    <marker id="ws-window-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="798" height="268" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">BACKPRESSURE · WHERE THE QUEUE FORMS</text>
  <rect x="24" y="38" width="750" height="85" rx="10" fill="none" stroke="currentColor" stroke-width="1.2" opacity="0.28"/>
  <text x="34" y="84" font-size="11.5" font-weight="700" fill="currentColor" opacity="0.85">No window</text>
  <rect x="24" y="137" width="750" height="85" rx="10" fill="none" stroke="currentColor" stroke-width="1.2" opacity="0.28"/>
  <text x="34" y="184" font-size="11.5" font-weight="700" fill="currentColor" opacity="0.85">Windowed</text>
  <rect x="112" y="46" width="198" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="211" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Server sends freely</text>
  <text x="211" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">no feedback</text>
  <rect x="344" y="46" width="198" height="69" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="443" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Queue in the network</text>
  <text x="443" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">invisible to the app</text>
  <rect x="576" y="46" width="198" height="69" rx="10" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="2"/>
  <text x="675" y="72" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Stale data, growing memory</text>
  <text x="675" y="94" text-anchor="middle" font-size="10" fill="var(--ink)">looks like a leak</text>
  <rect x="112" y="145" width="198" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="211" y="170" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Send up to 3</text>
  <text x="211" y="192" text-anchor="middle" font-size="10" fill="var(--ink)">then wait for an ack</text>
  <rect x="344" y="145" width="198" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="443" y="170" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Client acks after upload</text>
  <text x="443" y="192" text-anchor="middle" font-size="10" fill="var(--ink)">honest signal</text>
  <rect x="576" y="145" width="198" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="675" y="170" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)">Queue on the server</text>
  <text x="675" y="192" text-anchor="middle" font-size="10" fill="var(--ink)">coalesce or drop</text>
  <line x1="314" y1="80" x2="338" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#ws-window-a)"/>
  <line x1="546" y1="80" x2="570" y2="80" stroke="currentColor" stroke-width="2" marker-end="url(#ws-window-a)"/>
  <line x1="314" y1="180" x2="338" y2="180" stroke="currentColor" stroke-width="2" marker-end="url(#ws-window-a)"/>
  <line x1="546" y1="180" x2="570" y2="180" stroke="currentColor" stroke-width="2" marker-end="url(#ws-window-a)"/>
  <text x="24" y="260" font-size="10.5" fill="currentColor" opacity="0.8">Acknowledge after issuing the upload, not on receipt — otherwise the signal is a lie.</text>
</svg>
<figcaption>The window does not make the client faster; it makes the backlog visible to the one participant that can do something useful about it.</figcaption>
</figure>

## Runnable reference implementation

Each message is one Arrow IPC record batch, framed by the WebSocket itself, so no length prefix is needed. The client uploads it and acknowledges.

```typescript
function connect(device: GPUDevice, target: StreamTarget, url: string): WebSocket {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";

  let inFlight = 0;
  const MAX_IN_FLIGHT = 3;         // batches the client will accept unacknowledged

  ws.onmessage = (e) => {
    const batch = decodeArrowBatch(e.data as ArrayBuffer);
    const view = coordinateView(batch);
    device.queue.writeBuffer(target.buffer, target.written * target.stride, view);
    target.written += batch.numRows;

    // Acknowledge only after the upload has been issued, so the server's
    // window tracks what the client has actually consumed.
    inFlight--;
    ws.send(JSON.stringify({ ack: batch.numRows }));
  };

  ws.onopen = () => {
    ws.send(JSON.stringify({ subscribe: "vessels", window: MAX_IN_FLIGHT }));
  };
  return ws;
}
```

The acknowledgement is the whole flow-control mechanism, and it has to be sent after the upload rather than on receipt. Acknowledging on receipt tells the server the client is keeping up when what it is really doing is queueing.

## Parameter reference

| Value | Setting here | Guidance |
| --- | --- | --- |
| Window | 3 batches | Enough to keep the connection busy, small enough that the client never holds more than a few megabytes of unprocessed data. |
| Batch size | 0.5–1 MiB | Smaller than the HTTP case: latency matters more and the connection is already open, so per-message overhead is lower. |
| `binaryType` | `"arraybuffer"` | The default is `"blob"`, which forces an extra async read before the bytes are usable. |
| Reconnect backoff | 1 s, doubling to 30 s | A dropped socket on a flaky network should not become a reconnect storm. |
| Ack payload | row count | Lets the server track consumption in the same units it produces. |

<figure>
<svg viewBox="0 0 524 276" role="img" aria-labelledby="ws-vs-http-t ws-vs-http-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="ws-vs-http-t">WebSocket against HTTP for spatial payloads</title>
  <desc id="ws-vs-http-d">A comparison across four properties. Caching is available for HTTP through the browser and any CDN, and unavailable over a WebSocket. Resumption after an interruption is supported by HTTP range requests and requires a full restart over a socket. Server-initiated updates are impossible over HTTP without polling and are native to a socket. Scaling is stateless for HTTP and requires session affinity for a socket.</desc>
  <defs>
    <marker id="ws-vs-http-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="524" height="276" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">TRANSPORT · HTTP vs WEBSOCKET</text>
  <text x="195" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">HTTP</text>
  <text x="299" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">WebSocket</text>
  <line x1="24" y1="70" x2="351" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">Caching</text>
  <rect x="149" y="81" width="92" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="195" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">browser + CDN</text>
  <rect x="253" y="81" width="92" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="299" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">none</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">Resumption</text>
  <rect x="149" y="123" width="92" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="195" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">range requests</text>
  <rect x="253" y="123" width="92" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="299" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">full restart</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">Server-initiated</text>
  <rect x="149" y="165" width="92" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="195" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">polling only</text>
  <rect x="253" y="165" width="92" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="299" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">native</text>
  <text x="24" y="227" font-size="11.5" font-weight="700" fill="currentColor">Scaling</text>
  <rect x="149" y="207" width="92" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="195" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">stateless</text>
  <rect x="253" y="207" width="92" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="299" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">session affinity</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.78">A map with cached tiles over HTTP and live positions over a socket is the normal arrangement.</text>
</svg>
<figcaption>Three of four favour HTTP, and the fourth is decisive when it applies. Use the socket for data that arrives unbidden and HTTP for everything that is asked for.</figcaption>
</figure>

## Backpressure, and where the queue forms

Without flow control, a producer faster than the consumer fills a queue, and there are four places it can form — each worse than the last.

In the server's send buffer is the best case: the server knows it is ahead, can drop or coalesce updates, and can apply policy. In the network is next: TCP will throttle the sender eventually, but the latency of everything already in flight grows, so the client renders data that is seconds old. In the browser's receive buffer is worse, because the application cannot see it and the only symptom is growing memory. In the application's own queue is worst, because it looks like a memory leak and is not.

A window makes the first case the only one. The server sends at most `window` unacknowledged batches, so the queue forms where policy can be applied to it, and the natural policy for a live feed is to coalesce: if three updates for the same vessel are waiting, send only the newest. That is a decision only the server can make, and it is why the queue belongs there.

The client's side of the contract is to acknowledge honestly. An acknowledgement means "this batch is on the queue to the GPU", which is the closest the client can get to "consumed" without awaiting a fence — and awaiting a fence per batch would serialise the pipeline for a guarantee nobody needs.

## When HTTP is still better

A WebSocket is not a general upgrade, and three properties of HTTP are worth giving up deliberately rather than by accident.

Caching. A tile fetched over HTTP is cached by the browser, by any intermediary, and by the origin's CDN. The same tile over a WebSocket is cached nowhere, so every client pays full price and a reconnect pays it again. For static tiles this alone settles it.

Range requests and resumption. An interrupted HTTP download resumes; an interrupted WebSocket stream restarts. For a large one-off payload that difference is a user waiting twice.

Simplicity of scaling. HTTP is stateless, so any server can answer any request. A WebSocket pins a client to a server for the life of the connection, which turns a deployment into one with session affinity and makes rolling restarts visible to users.

The rule that follows: WebSockets for data that changes without being asked for, HTTP for data that is requested. A map with both — cached basemap tiles over HTTP, live vessel positions over a socket — is the common and correct arrangement.

## Subscribing to a region rather than a dataset

A live feed on a map is almost never wanted in full: the client cares about what is on screen, and a producer sending everything wastes bandwidth on entities the user cannot see. Making the subscription spatial changes the protocol slightly and the economics substantially.

The subscription message carries a bounding box and a zoom, and the client re-sends it when the viewport settles — on `moveend` rather than continuously, for the same reason a tile reconcile happens there. The server maintains a per-connection region and filters its updates against it, which is a cheap test it was already doing to decide what changed.

Two details make it behave well. The region should be padded beyond the viewport, so a small pan does not immediately produce a gap while a new subscription round-trips. And a region change should produce a snapshot followed by incremental updates, not just incremental ones: an entity that was outside the old region and is inside the new one has no state on the client at all, so the server has to send its current position rather than waiting for it to move.

The failure to watch for is a subscription that changes faster than the server can respond. A user dragging continuously with a `move`-triggered subscription generates dozens of region updates a second and a server permanently answering the one before last. Debouncing on the client and coalescing on the server both help; doing only one of them leaves the other end doing the wasted work.

## Failure modes

- **Memory grows steadily while the map looks fine.** No window, so batches are queueing in the browser or the application. Add flow control before optimising anything else.
- **The map shows data seconds old.** The queue is in the network. A window fixes it by moving the queue to the server, where stale updates can be dropped.
- **Every reconnect re-sends the whole dataset.** The subscription has no resume point. Send a sequence number with each batch and let the client resume from the last one it acknowledged.
- **The socket drops under load and reconnects immediately, repeatedly.** No backoff. Exponential backoff with jitter, exactly as an adapter retry loop uses.
- **Batches decode as garbage after a reconnect.** The Arrow IPC schema message is sent once at the start of a stream; a reconnect needs it again before any batch.

<figure>
<svg viewBox="0 0 495 335" role="img" aria-labelledby="ws-reconnect-t ws-reconnect-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="ws-reconnect-t">What a reconnect has to replay</title>
  <desc id="ws-reconnect-d">Three steps in order after a dropped connection. First the client backs off with exponential delay and jitter so a network blip does not become a reconnect storm across every open tab. Second it re-subscribes and the server re-sends the Arrow schema message, without which no subsequent batch can be decoded. Third the client sends the last sequence number it acknowledged, and the server resumes from there rather than replaying the whole dataset.</desc>
  <defs>
    <marker id="ws-reconnect-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="495" height="335" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">RECONNECT · THREE STEPS</text>
  <circle cx="36" cy="78" r="12" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.6"/>
  <text x="36" y="82" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">1</text>
  <rect x="58" y="44" width="195" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="156" y="70" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Back off with jitter</text>
  <text x="156" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">1 s doubling to 30 s</text>
  <text x="279" y="82" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">a blip must not become a storm</text>
  <circle cx="36" cy="174" r="12" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.6"/>
  <text x="36" y="178" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">2</text>
  <rect x="58" y="139" width="195" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="156" y="165" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Re-send the schema</text>
  <text x="156" y="187" text-anchor="middle" font-size="10.5" fill="var(--ink)">once, before any batch</text>
  <text x="279" y="178" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">batches are undecodable without it</text>
  <line x1="155" y1="115" x2="155" y2="133" stroke="currentColor" stroke-width="2" marker-end="url(#ws-reconnect-a)"/>
  <circle cx="36" cy="268" r="12" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.6"/>
  <text x="36" y="272" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">3</text>
  <rect x="58" y="234" width="195" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="156" y="260" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Resume from the last ack</text>
  <text x="156" y="282" text-anchor="middle" font-size="10.5" fill="var(--ink)">sequence number per batch</text>
  <text x="279" y="272" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">not a full replay</text>
  <line x1="155" y1="210" x2="155" y2="228" stroke="currentColor" stroke-width="2" marker-end="url(#ws-reconnect-a)"/>
  <text x="24" y="323" font-size="10.5" fill="currentColor" opacity="0.78">Sequence numbers cost four bytes per batch and make resumption a one-line negotiation.</text>
</svg>
<figcaption>The middle step is the one that produces the strangest bug when it is missed: the connection is healthy, batches arrive, and every one of them decodes as garbage.</figcaption>
</figure>

## Backend / Python interop note

`pyarrow` frames batches for a socket the same way it does for HTTP, with one difference that matters: the schema message must precede the batches on every new connection.

```python
import pyarrow as pa
import pyarrow.ipc as ipc

class BatchFramer:
    """One instance per connection — the schema is sent once, first."""
    def __init__(self, schema: pa.Schema):
        self.schema = schema
        self.started = False

    def frame(self, batch: pa.RecordBatch) -> bytes:
        sink = pa.BufferOutputStream()
        with ipc.new_stream(sink, self.schema) as w:
            w.write_batch(batch)
        self.started = True
        return sink.getvalue().to_pybytes()
```

The server side of the window is a counter per connection: increment on send, decrement on ack, and stop sending when it reaches the client's stated window. Coalescing on top of that is application-specific — for positional data, keeping only the newest update per entity in the pending set is both correct and dramatically cheaper than sending every intermediate position to a client that is behind.

## Related

- [Python to GPU streaming with Arrow and GeoParquet](https://www.spatialvisualization.org/framework-integration-backend-synchronization/python-to-gpu-streaming-with-arrow-geoparquet/) — the topic this page belongs to.
- [Chunking Arrow record batches for progressive GPU upload](https://www.spatialvisualization.org/framework-integration-backend-synchronization/python-to-gpu-streaming-with-arrow-geoparquet/chunking-arrow-record-batches-for-progressive-gpu-upload/) — the batching arithmetic, over HTTP.
- [Zero-copy Arrow buffers to WebGPU storage](https://www.spatialvisualization.org/framework-integration-backend-synchronization/python-to-gpu-streaming-with-arrow-geoparquet/zero-copy-arrow-buffers-to-webgpu-storage/) — what the received bytes must not be copied into.
- [Framework integration and backend synchronization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/) — the section this sits in.
- [Frame profiling with timestamp queries](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/frame-profiling-with-timestamp-queries/) — confirming the uploads are not the frame's problem.
