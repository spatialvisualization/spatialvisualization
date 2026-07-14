// Curated metadata for top-level content sections.
// Keyed by the folder slug under content/.

module.exports = {
  "webgpu-architecture-for-spatial-visualization": {
    short: "WebGPU Architecture",
    blurb:
      "Explicit device negotiation, pipeline separation, memory architecture, and cross-browser routing for production GIS workloads.",
    color: "teal",
    icon: "architecture",
  },
  "spatial-compute-shaders-geometry-pipelines": {
    short: "Compute Shaders",
    blurb:
      "WGSL compute pipelines for filtering, clustering, aggregation, and optimisation of large geometry buffers on the GPU.",
    color: "coral",
    icon: "compute",
  },
  "framework-integration-backend-synchronization": {
    short: "Framework Integration",
    blurb:
      "Wire WebGPU into React, Vue, deck.gl, and Cesium, and stream binary spatial data from Python backends without main-thread stalls.",
    color: "violet",
    icon: "integration",
  },
  "performance-tuning-profiling-webgpu-spatial": {
    short: "Performance Tuning",
    blurb:
      "Profile frame time with timestamp queries, budget VRAM across tile zoom levels, and tune workgroup occupancy for spatial GPU kernels.",
    color: "gold",
    icon: "gauge",
  },
};
