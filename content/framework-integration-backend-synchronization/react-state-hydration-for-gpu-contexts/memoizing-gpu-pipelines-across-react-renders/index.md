---
title: "Memoizing GPU Pipelines Across React Renders"
description: "A render pipeline costs tens of milliseconds to compile. This is the cache key that survives re-renders, and why useMemo alone is not enough to hold one."
slug: memoizing-gpu-pipelines-across-react-renders
type: article
breadcrumb: "Memoizing GPU Pipelines"
datePublished: 2026-08-11
dateModified: 2026-08-11
---

# Memoizing GPU Pipelines Across React Renders

Creating a `GPURenderPipeline` compiles WGSL to native ISA, which takes tens of milliseconds. Creating one inside a React component means paying that cost on every render that does not hit a memo — and React's memoization guarantees are weaker than most people assume: `useMemo` is explicitly a performance hint that React may discard, which makes it the wrong place to hold anything whose recreation is expensive or has side effects. This page is the cache that does hold pipelines correctly, the key it needs, and the interaction with device loss that decides when it must be thrown away. It is one stage of [React state hydration for GPU contexts](https://www.spatialvisualization.org/framework-integration-backend-synchronization/react-state-hydration-for-gpu-contexts/).

<figure>
<svg viewBox="0 0 926 336" role="img" aria-labelledby="mp-cost-t mp-cost-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="mp-cost-t">What a pipeline costs, and what a cache hit costs</title>
  <desc id="mp-cost-d">A bar chart in milliseconds. Creating a render pipeline synchronously costs about 38 milliseconds of main-thread time while the driver compiles the shader. Creating one asynchronously costs the same total but none of it blocking, so the frame budget is untouched. A cache hit costs about 0.002 milliseconds, which is a map lookup and a string comparison.</desc>
  <defs>
    <marker id="mp-cost-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="926" height="336" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">PIPELINE ACQUISITION · ms</text>
  <line x1="434" y1="40" x2="434" y2="248" stroke="var(--coral)" stroke-width="1.8" stroke-dasharray="5 4"/>
  <text x="434" y="32" text-anchor="middle" font-size="10.5" fill="currentColor" opacity="0.85">frame budget</text>
  <rect x="181.0" y="58" width="579.0" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="24" y="76" font-size="11.5" font-weight="700" fill="currentColor">createRenderPipeline</text>
  <text x="770" y="83" font-size="11" fill="currentColor" opacity="0.9">38 ms — blocks</text>
  <rect x="181.0" y="126" width="579.0" height="42" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="24" y="144" font-size="11.5" font-weight="700" fill="currentColor">...Async</text>
  <text x="770" y="151" font-size="11" fill="currentColor" opacity="0.9">38 ms, off the frame path</text>
  <rect x="181.0" y="194" width="0.0" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="212" font-size="11.5" font-weight="700" fill="currentColor">Cache hit</text>
  <text x="191" y="219" font-size="11" fill="currentColor" opacity="0.9">0.002 ms</text>
  <line x1="181" y1="256" x2="821" y2="256" stroke="currentColor" stroke-width="1.2" opacity="0.5"/>
  <text x="181" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">0</text>
  <text x="288" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">7</text>
  <text x="394" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">14</text>
  <text x="501" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">21</text>
  <text x="608" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">28</text>
  <text x="714" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">35</text>
  <text x="821" y="274" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">42 ms</text>
  <rect x="181" y="295" width="11" height="11" rx="2" fill="var(--coral-soft)" stroke="var(--coral)"/>
  <text x="198" y="304" font-size="10" fill="currentColor" opacity="0.85">blocks the frame</text>
  <rect x="308" y="295" width="11" height="11" rx="2" fill="var(--gold-soft)" stroke="var(--gold)"/>
  <text x="325" y="304" font-size="10" fill="currentColor" opacity="0.85">same work, no stall</text>
  <rect x="447" y="295" width="11" height="11" rx="2" fill="var(--moss-soft)" stroke="var(--moss)"/>
  <text x="464" y="304" font-size="10" fill="currentColor" opacity="0.85">a map lookup</text>
  <text x="24" y="330" font-size="10.5" fill="currentColor" opacity="0.78">Modelled proportions; compile time varies with shader complexity and driver.</text>
</svg>
<figcaption>Three orders of magnitude separate the first and last bars, which is why the cache matters more than any other optimisation in a React integration.</figcaption>
</figure>

## Runnable reference implementation

The cache lives outside React, keyed by everything the pipeline descriptor depends on. Components ask it for a pipeline; they never create one.

```typescript
/** Everything that makes two pipelines different. Order matters — this is a key. */
interface PipelineKey {
  shader: string;            // module id, not the source
  vertexLayout: string;      // a stable serialisation of the buffer layout
  colorFormat: GPUTextureFormat;
  depthFormat: GPUTextureFormat | "none";
  sampleCount: number;
  blend: "opaque" | "premultiplied";
}

class PipelineCache {
  private readonly map = new Map<string, GPURenderPipeline>();

  constructor(private device: GPUDevice) {}

  get(key: PipelineKey, build: (d: GPUDevice) => GPURenderPipeline): GPURenderPipeline {
    const id = JSON.stringify(key);       // stable: the interface field order fixes it
    let pipeline = this.map.get(id);
    if (!pipeline) {
      pipeline = build(this.device);
      this.map.set(id, pipeline);
    }
    return pipeline;
  }

  /** After a device loss the old pipelines are invalid — drop them all. */
  rebind(device: GPUDevice): void {
    this.map.clear();
    this.device = device;
  }
}
```

The React side is then a `useContext` and a lookup, with no `useMemo` involved at all — because the cache, not React, owns the lifetime.

```tsx
function PointLayer({ data }: { data: PointData }) {
  const { device, pipelines } = useGpu();          // context, created once
  const pipeline = pipelines.get(POINT_PIPELINE_KEY, buildPointPipeline);
  // ...record draw commands with `pipeline`
  return null;                                      // renders nothing itself
}
```

## Parameter reference

| Value | Setting here | Guidance |
| --- | --- | --- |
| Cache location | outside React | A module-level or context-held object; never `useMemo`, which React may discard. |
| Key contents | everything in the descriptor | Formats, sample count, blend, layout. Omitting one produces a pipeline that is silently wrong. |
| Key stability | a serialised object | `JSON.stringify` of a fixed-shape interface is stable; stringifying an arbitrary object is not. |
| Async creation | `createRenderPipelineAsync` | Off the critical path at start-up; the sync form blocks. |
| Invalidation | device loss only | Pipelines do not depend on data, props or camera. |

<figure>
<svg viewBox="0 0 504 276" role="img" aria-labelledby="mp-where-t mp-where-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="mp-where-t">Where a GPU object can safely live in a React app</title>
  <desc id="mp-where-d">A table of four storage locations with whether each is safe for a GPU object and why. A useMemo hook is not safe, because React documents the memo as a hint it may discard, which would silently recompile the pipeline. A useRef hook is safe for the lifetime of one component instance but not shared between components. A context value created once above the tree is safe and shared. A module-level singleton is safe and shared but survives hot reloads, which leaks during development.</desc>
  <defs>
    <marker id="mp-where-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="504" height="276" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">GPU OBJECT STORAGE · IS IT SAFE?</text>
  <text x="255" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Safe?</text>
  <text x="405" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Why</text>
  <line x1="24" y1="70" x2="480" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">useMemo</text>
  <rect x="186" y="81" width="138" height="30" rx="7" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.4"/>
  <text x="255" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">no</text>
  <rect x="336" y="81" width="138" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="405" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">React may discard it</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">useRef</text>
  <rect x="186" y="123" width="138" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="255" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">per component</text>
  <rect x="336" y="123" width="138" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="405" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">not shared</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">Context, created once</text>
  <rect x="186" y="165" width="138" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="255" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">yes</text>
  <rect x="336" y="165" width="138" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="405" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">shared, one lifetime</text>
  <text x="24" y="227" font-size="11.5" font-weight="700" fill="currentColor">Module singleton</text>
  <rect x="186" y="207" width="138" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="255" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">mostly</text>
  <rect x="336" y="207" width="138" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="405" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">leaks across hot reloads</text>
  <text x="24" y="266" font-size="10.5" fill="currentColor" opacity="0.78">The rule generalises: React holds references to GPU state, never the state itself.</text>
</svg>
<figcaption>The third row is the answer for anything shared. The first is the one people reach for and the one the React documentation explicitly warns against relying on.</figcaption>
</figure>

## Why useMemo is the wrong tool

`useMemo` is documented as a hint. React reserves the right to discard memoized values — to free memory, and in future to support features that reuse component state — and that is fine for a computed string and wrong for a GPU object, for two reasons.

The first is cost. A discarded pipeline is recompiled on the next render, which is tens of milliseconds on the main thread, at a moment the application did not choose. The user experiences it as an occasional inexplicable stall.

The second is ownership. A `GPURenderPipeline` does not need explicit destruction, but the same argument applies to buffers and textures, which do — and a `useMemo` that creates a buffer has no cleanup hook at all. `useEffect` has one, but it runs after render rather than during, so the render that wanted the buffer cannot have it. The escape from both problems is the same: keep GPU objects in a plain structure whose lifetime the application controls, and let React hold nothing but a reference to that structure.

Strict Mode makes the second problem visible in development by mounting, unmounting and remounting every component, and it is worth treating that as the test rather than as an annoyance — the same discipline described under [avoiding GPU buffer leaks](https://www.spatialvisualization.org/framework-integration-backend-synchronization/react-state-hydration-for-gpu-contexts/avoiding-gpu-buffer-leaks-in-react-strict-mode/).

## What belongs in the key

A pipeline cache with an incomplete key is worse than no cache, because it returns a pipeline that is valid and wrong. Five things belong in it.

The shader module identity, not its source text: two pipelines built from the same module differ only in state, and hashing source on every lookup is pointless work. The vertex buffer layout, serialised stably, because a layout mismatch is a validation error at draw time rather than at creation. The colour attachment format, which must match the swap chain. The depth format and comparison, or an explicit marker for none. And the blend state, because an opaque pipeline drawn where a premultiplied one was expected produces washed-out output with no error.

The sample count deserves a mention of its own: it is easy to forget because most applications have exactly one value for it, and it becomes a live bug the day someone adds multisampling to one layer. Including it costs nothing and removes the possibility.

What does *not* belong is anything about the data: the row count, the buffer identity, the camera. Those live in bind groups, which are cheap to create and correctly recreated when their resources change.

## Warming the cache before the user needs it

A cache that is populated lazily still pays every compile — it just pays them at the worst possible moment, which is the first frame that shows each new layer. Warming it at start-up moves that cost somewhere nobody is watching.

The mechanism is `createRenderPipelineAsync`, which returns a promise and lets the driver compile off the critical path. Building every pipeline the application knows it will need, in parallel, during the same window that tiles are being fetched, means the first frame that needs one finds it already there. For an application with a dozen layer types that is a dozen promises resolved during a second of network wait that was going to happen anyway.

Knowing which pipelines to warm is the only real work. A style-driven map, where layer types come from a configuration document, can enumerate them from that document before any data arrives — which is one of the underrated advantages of declarative styling. An imperative application usually has a small fixed set and can simply list them.

The one thing not to warm is a pipeline whose descriptor depends on a runtime value that is not yet known, such as a swap-chain format read from the canvas after configuration. Those have to wait, which is an argument for configuring the canvas early rather than at first draw.

## Failure modes

- **An occasional multi-frame stall with no obvious cause.** A pipeline being recompiled, either because `useMemo` discarded it or because the cache key varies.
- **A validation error at draw time about vertex layout.** The layout was omitted from the key, so a cached pipeline built for a different layout was returned.
- **Everything renders washed out on one layer.** Blend state omitted from the key.
- **The map goes blank after a device loss and recovery.** The cache was not cleared, so it is handing out pipelines belonging to the destroyed device.
- **The cache never hits.** The key is being built from an object literal whose property order varies, or includes a value that changes per render — a timestamp, a style object recreated each time.

<figure>
<svg viewBox="0 0 842 168" role="img" aria-labelledby="mp-key-t mp-key-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="mp-key-t">What a pipeline cache key has to contain</title>
  <desc id="mp-key-d">A single strip divides a cache key into its six required parts: the shader module identity, the serialised vertex buffer layout, the colour attachment format, the depth format and comparison, the sample count, and the blend state. Omitting any one of them lets the cache return a pipeline that is valid and wrong, which either fails at draw time with a validation error or renders incorrectly with no error at all.</desc>
  <defs>
    <marker id="mp-key-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="842" height="168" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">KEY PART</text>
  <text x="131" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">0</text>
  <text x="193" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">1</text>
  <text x="255" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">2</text>
  <text x="317" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">3</text>
  <text x="379" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">4</text>
  <text x="441" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">5</text>
  <text x="503" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">6</text>
  <text x="565" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">7</text>
  <text x="627" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">8</text>
  <text x="689" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">9</text>
  <text x="751" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">10</text>
  <text x="813" y="50" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.65">11</text>
  <rect x="131" y="62" width="124" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="193" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">shader id</text>
  <rect x="255" y="62" width="124" height="52" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="317" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">vertex layout</text>
  <rect x="379" y="62" width="124" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="441" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">colour format</text>
  <rect x="503" y="62" width="124" height="52" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.5"/>
  <text x="565" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">depth + compare</text>
  <rect x="627" y="62" width="62" height="52" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="658" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">samples</text>
  <rect x="689" y="62" width="124" height="52" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="751" y="93" text-anchor="middle" font-size="10.5" fill="var(--ink)">blend</text>
  <text x="24" y="80" font-size="12" font-weight="700" fill="currentColor">Key</text>
  <text x="24" y="97" font-size="10.5" fill="currentColor" opacity="0.8">all six required</text>
  <text x="131" y="138" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">omit any part and the cache returns a pipeline that is valid and wrong</text>
  <text x="24" y="156" font-size="10.5" fill="currentColor" opacity="0.75">Nothing about the data belongs here — row counts and buffers live in bind groups.</text>
</svg>
<figcaption>The sample count is the part most often forgotten, because most applications have one value for it — until the day a layer gains multisampling and every cached pipeline is suddenly for the wrong target.</figcaption>
</figure>

## Backend / Python interop note

Pipeline compilation is a client-side cost with one server-side lever: the number of distinct pipelines an application needs is a function of how many distinct *shapes* of data the server sends.

An endpoint that returns one vertex layout for every layer lets the client compile one pipeline. An endpoint that returns whatever layout is convenient per query — sometimes with elevation, sometimes without, sometimes with an extra attribute — forces a pipeline per variant, and the compile cost lands on the first frame that shows each new shape.

There is a second lever in the same place: the number of distinct *formats*. A server that returns colour as three bytes for one layer and four for another forces two vertex layouts and therefore two pipelines, for a difference the renderer does not care about. Standardising on one record shape across every layer an application serves is usually a change to a single schema definition and removes a whole axis from the cache key.

The practical guidance is to fix the layout at the schema level and pad rather than vary. A record that always carries `x`, `y`, `z` and one attribute, with `z` zero for two-dimensional data, costs four bytes per row that some layers do not use and saves a pipeline compile plus a branch in every consumer. That is the same trade as the `vec4` padding argument on the GPU side, applied one layer up.

## Related

- [React state hydration for GPU contexts](https://www.spatialvisualization.org/framework-integration-backend-synchronization/react-state-hydration-for-gpu-contexts/) — the topic this page belongs to.
- [Avoiding GPU buffer leaks in React strict mode](https://www.spatialvisualization.org/framework-integration-backend-synchronization/react-state-hydration-for-gpu-contexts/avoiding-gpu-buffer-leaks-in-react-strict-mode/) — the lifecycle discipline this depends on.
- [Handling device lost and recreating GIS resources](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/handling-device-lost-and-recreating-gis-resources/) — the one event that invalidates the cache.
- [WebGPU compute vs render pipeline fundamentals](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/webgpu-compute-vs-render-pipeline-fundamentals/) — what a pipeline descriptor actually contains.
- [Framework integration and backend synchronization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/) — the section this sits in.
