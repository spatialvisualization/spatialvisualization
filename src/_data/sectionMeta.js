// Curated metadata for top-level content sections.
// Keyed by the folder slug under content/.

module.exports = {
  "webgpu-architecture-for-spatial-visualization": {
    short: "WebGPU Architecture",
    blurb:
      "Device negotiation, pipeline separation, buffer and texture memory, coordinate precision, and cross-browser routing for production GIS workloads.",
    color: "teal",
    icon: "architecture",
  },
  "spatial-compute-shaders-geometry-pipelines": {
    short: "Compute Shaders",
    blurb:
      "WGSL compute pipelines for filtering, clustering and aggregation, plus the sorts and prefix sums almost every spatial algorithm is built from.",
    color: "coral",
    icon: "compute",
  },
  "framework-integration-backend-synchronization": {
    short: "Framework Integration",
    blurb:
      "Wire WebGPU into React, Vue, deck.gl, Cesium and MapLibre, and stream binary spatial data from Python backends without main-thread stalls.",
    color: "violet",
    icon: "integration",
  },
  "performance-tuning-profiling-webgpu-spatial": {
    short: "Performance Tuning",
    blurb:
      "Profile frame time with timestamp queries, budget VRAM across tile zoom levels, tune workgroup occupancy, and diagnose the failures that render rather than raise.",
    color: "gold",
    icon: "gauge",
  },
};
