<p align="center">
  <a href="https://www.spatialvisualization.org">
    <img src="https://www.spatialvisualization.org/assets/icons/og-image.png" alt="Spatial Visualization — WebGPU &amp; Advanced Spatial Visualization Pipelines" width="100%">
  </a>
</p>

<h1 align="center">Spatial Visualization</h1>

<p align="center">
  <strong>Production-ready engineering references for building high-performance spatial visualization pipelines with WebGPU.</strong>
</p>

<p align="center">
  <a href="https://www.spatialvisualization.org">🌐 www.spatialvisualization.org</a>
</p>

---

## What this is

**[Spatial Visualization](https://www.spatialvisualization.org)** is a deep, engineering-first reference for teams shipping GPU-accelerated maps and geospatial analytics in the browser. It bridges three worlds that rarely have good documentation between them: **WebGPU device and pipeline architecture**, **WGSL compute shaders for spatial algorithms**, and the **framework and Python-backend plumbing** that feeds them binary spatial data without stalling the main thread.

Every article targets measurable outcomes — lower frame times, bounded VRAM, and reliable cross-browser execution — and ships with runnable TypeScript, WGSL, and Python you can drop into production, hand-authored diagrams, and the failure modes you actually hit at continental data scale.

## Who it's for

- **Frontend GIS developers** wiring WebGPU into real mapping surfaces
- **WebGL / WebGPU engineers** porting renderers to the explicit, compute-driven model
- **Visualization specialists** consuming GPU compute output as vertex data
- **Python backend teams** streaming GeoParquet / Arrow buffers with GPU-ready byte layout

## Focus areas

| Area | What it covers |
| --- | --- |
| **[WebGPU Architecture for Spatial Visualization](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/)** | Device negotiation, compute-vs-render pipelines, memory alignment for spatial buffers, and capability-aware fallback routing. |
| **[Spatial Compute Shaders &amp; Geometry Pipelines](https://www.spatialvisualization.org/spatial-compute-shaders-geometry-pipelines/)** | WGSL kernels for geometry filtering, clustering, in-VRAM aggregation, on-GPU quadtrees, viewport culling, and LOD stream compaction. |
| **[Framework Integration &amp; Backend Synchronization](https://www.spatialvisualization.org/framework-integration-backend-synchronization/)** | Wiring WebGPU into React, Vue, deck.gl, and Cesium, plus zero-copy Python-to-GPU streaming with Arrow &amp; GeoParquet. |
| **[Performance Tuning &amp; Profiling](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/)** | Timestamp-query frame profiling, VRAM budgeting across tile zoom levels, workgroup occupancy tuning, and WebGPU-vs-WebGL2 decision guides. |

## What makes the writing different

- **Runnable, not hand-wavy** — complete TypeScript / WGSL / Python you can paste and run, annotated with the spatial-data reason behind every choice.
- **Hand-authored diagrams** — every architecture and data-flow illustration is an original, theme-aware inline SVG, not stock art.
- **Real failure modes** — each reference names the concrete errors (validation failures, device-lost, atomic contention, misalignment) with detection and fix steps.
- **Backend parity** — Python serialization examples produce byte-identical layouts to the GPU buffers the client maps.

## Tech stack

- **[Eleventy](https://www.11ty.dev/)** static site generator
- **Server-rendered [KaTeX](https://katex.org/)** for shader and geometry math
- **[Prism](https://prismjs.com/)** syntax highlighting for TypeScript, WGSL, and Python
- Deployed on **[Cloudflare Workers](https://workers.cloudflare.com/)**

## Local development

```bash
npm install
npm run serve     # local dev server with live reload at http://localhost:8080
npm run build     # production build into _site/
npm run deploy    # build and deploy to Cloudflare
```

## Contributing

Issues and pull requests that improve technical accuracy, add runnable examples, or sharpen the diagrams are welcome. Please keep code blocks runnable and match the existing reference-engineering tone.

---

<p align="center">
  <a href="https://www.spatialvisualization.org"><strong>Explore the full reference →</strong></a>
</p>
