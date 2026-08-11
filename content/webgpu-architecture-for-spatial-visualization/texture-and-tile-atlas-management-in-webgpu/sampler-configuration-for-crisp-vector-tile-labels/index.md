---
title: "Sampler Configuration for Crisp Vector Tile Labels"
description: "Why a label glyph atlas needs different sampler settings from imagery: linear filtering with signed distance fields, anisotropy on a tilted camera, and nearest for data tiles."
slug: sampler-configuration-for-crisp-vector-tile-labels
type: article
breadcrumb: "Sampler Configuration"
datePublished: 2026-08-11
dateModified: 2026-08-11
---

# Sampler Configuration for Crisp Vector Tile Labels

Label text on a map is the one thing users read rather than look at, and it is drawn from a texture like everything else — a glyph atlas sampled per fragment. The sampler settings that make imagery look right make labels look soft, and the settings that make labels crisp make imagery alias. A production map therefore needs at least three samplers, not one, and knowing which is which is the whole of this page. It covers the signed-distance-field glyph case, the imagery case, the data-tile case where filtering is actively wrong, and what anisotropy buys on a tilted camera. It is one stage of [texture and tile atlas management in WebGPU](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/texture-and-tile-atlas-management-in-webgpu/).

<figure>
<svg viewBox="0 0 513 318" role="img" aria-labelledby="smp-three-t smp-three-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="smp-three-t">Three samplers, three jobs</title>
  <desc id="smp-three-d">A table of sampler settings for three kinds of map texture. Signed-distance-field label glyphs use linear magnification, minification and mipmap filtering with anisotropy of one. Imagery uses the same three linear filters plus anisotropy between four and sixteen. Categorical data tiles use nearest for all three filters and anisotropy of one, because interpolating a class identifier produces a class that is not in the data. All three clamp to the edge rather than repeating.</desc>
  <defs>
    <marker id="smp-three-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="513" height="318" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">ONE MAP · THREE SAMPLERS</text>
  <text x="192" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Labels (SDF)</text>
  <text x="294" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Imagery</text>
  <text x="396" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">Data tiles</text>
  <line x1="24" y1="70" x2="447" y2="70" stroke="currentColor" stroke-width="1.2" opacity="0.35"/>
  <text x="24" y="101" font-size="11.5" font-weight="700" fill="currentColor">magFilter</text>
  <rect x="147" y="81" width="90" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="192" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">linear</text>
  <rect x="249" y="81" width="90" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="294" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">linear</text>
  <rect x="351" y="81" width="90" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="396" y="101" text-anchor="middle" font-size="10.5" fill="var(--ink)">nearest</text>
  <text x="24" y="143" font-size="11.5" font-weight="700" fill="currentColor">minFilter</text>
  <rect x="147" y="123" width="90" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="192" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">linear</text>
  <rect x="249" y="123" width="90" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="294" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">linear</text>
  <rect x="351" y="123" width="90" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="396" y="143" text-anchor="middle" font-size="10.5" fill="var(--ink)">nearest</text>
  <text x="24" y="185" font-size="11.5" font-weight="700" fill="currentColor">mipmapFilter</text>
  <rect x="147" y="165" width="90" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="192" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">linear</text>
  <rect x="249" y="165" width="90" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="294" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">linear</text>
  <rect x="351" y="165" width="90" height="30" rx="7" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.4"/>
  <text x="396" y="185" text-anchor="middle" font-size="10.5" fill="var(--ink)">nearest</text>
  <text x="24" y="227" font-size="11.5" font-weight="700" fill="currentColor">maxAnisotropy</text>
  <rect x="147" y="207" width="90" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="192" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">1</text>
  <rect x="249" y="207" width="90" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="294" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">4–16</text>
  <rect x="351" y="207" width="90" height="30" rx="7" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.4"/>
  <text x="396" y="227" text-anchor="middle" font-size="10.5" fill="var(--ink)">1</text>
  <text x="24" y="269" font-size="11.5" font-weight="700" fill="currentColor">addressMode</text>
  <rect x="147" y="249" width="90" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="192" y="269" text-anchor="middle" font-size="10.5" fill="var(--ink)">clamp</text>
  <rect x="249" y="249" width="90" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="294" y="269" text-anchor="middle" font-size="10.5" fill="var(--ink)">clamp</text>
  <rect x="351" y="249" width="90" height="30" rx="7" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.4"/>
  <text x="396" y="269" text-anchor="middle" font-size="10.5" fill="var(--ink)">clamp</text>
  <text x="24" y="308" font-size="10.5" fill="currentColor" opacity="0.78">Samplers are immutable and cheap — create all three once and never think about them again.</text>
</svg>
<figcaption>The data column is the one that surprises people. Every instinct says smoother is better, and for a raster of class identifiers every form of smoothing invents values the source never contained.</figcaption>
</figure>

## Runnable reference implementation

Three samplers, created once at start-up and reused for the session. Samplers are immutable and cheap, and creating them per frame is a common and entirely avoidable source of driver-side work.

```typescript
// Created once. A sampler is immutable — there is never a reason to make
// another with the same settings.
const samplers = {
  // Labels: SDF glyphs. Linear magnification is what makes the distance
  // field smooth; the shader thresholds it back to a hard edge.
  glyph: device.createSampler({
    label: "sdf-glyph",
    magFilter: "linear",
    minFilter: "linear",
    mipmapFilter: "linear",
    addressModeU: "clamp-to-edge",
    addressModeV: "clamp-to-edge",
  }),

  // Imagery: the same filters plus anisotropy, which only has an effect
  // when min and mip filters are both linear.
  imagery: device.createSampler({
    label: "basemap-imagery",
    magFilter: "linear",
    minFilter: "linear",
    mipmapFilter: "linear",
    addressModeU: "clamp-to-edge",
    addressModeV: "clamp-to-edge",
    maxAnisotropy: 8,
  }),

  // Data tiles: no interpolation anywhere. Averaging a class id or a
  // packed integer produces a value that was never in the data.
  data: device.createSampler({
    label: "categorical-data",
    magFilter: "nearest",
    minFilter: "nearest",
    mipmapFilter: "nearest",
    addressModeU: "clamp-to-edge",
    addressModeV: "clamp-to-edge",
  }),
};
```

The glyph fragment shader is where the distance field earns its keep. The texture stores distance from the glyph edge rather than coverage, the linear sampler interpolates that distance smoothly, and a `smoothstep` around the threshold turns it back into a crisp edge at any scale.

```wgsl
@group(0) @binding(0) var glyph_sampler : sampler;
@group(0) @binding(1) var glyph_atlas   : texture_2d<f32>;

@fragment
fn fs(@location(0) uv : vec2<f32>) -> @location(0) vec4<f32> {
  let distance = textureSample(glyph_atlas, glyph_sampler, uv).r;
  // Screen-space derivative gives the width of one pixel in field units,
  // so the edge stays one pixel wide at every zoom.
  let w = fwidth(distance);
  let alpha = smoothstep(0.5 - w, 0.5 + w, distance);
  return vec4<f32>(1.0, 1.0, 1.0, alpha);
}
```

`fwidth` is what makes this scale-independent. Without it the threshold is a fixed band and the glyph edge softens as the label grows; with it the band tracks the on-screen pixel size, so a label rendered at 11 points and the same label rendered at 40 points both have a one-pixel edge.

## Parameter reference

| Setting | Labels (SDF) | Imagery | Data tiles |
| --- | --- | --- | --- |
| `magFilter` | `linear` | `linear` | `nearest` |
| `minFilter` | `linear` | `linear` | `nearest` |
| `mipmapFilter` | `linear` | `linear` | `nearest` |
| `maxAnisotropy` | 1 | 4–16 | 1 |
| `addressMode` | `clamp-to-edge` | `clamp-to-edge` | `clamp-to-edge` |
| Mip chain needed | for the atlas | yes | only if drawn small |

`maxAnisotropy` is worth a note because it is silently ignored under some settings: the specification only requires it to have an effect when `minFilter` and `magFilter` are both `linear`. Setting it on the data sampler does nothing, which is fortunate, and setting it on the glyph sampler does nothing useful, since glyph quads face the camera.

<figure>
<svg viewBox="0 0 493 335" role="img" aria-labelledby="smp-sdf-t smp-sdf-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="smp-sdf-t">How a distance field becomes a crisp edge at any size</title>
  <desc id="smp-sdf-d">Three stages. The atlas stores, per texel, the signed distance to the nearest glyph edge rather than a coverage value. The linear sampler interpolates that distance smoothly between texels, which is meaningful because distance is a continuous quantity while coverage is not. The fragment shader then thresholds the interpolated distance with a smoothstep whose width comes from fwidth, the screen-space derivative, so the transition band is always about one screen pixel wide regardless of how large the label is drawn.</desc>
  <defs>
    <marker id="smp-sdf-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="493" height="335" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">SDF GLYPH · THREE STAGES</text>
  <circle cx="36" cy="78" r="12" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.6"/>
  <text x="36" y="82" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">1</text>
  <rect x="58" y="44" width="214" height="69" rx="10" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="2"/>
  <text x="165" y="70" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Store distance, not coverage</text>
  <text x="165" y="92" text-anchor="middle" font-size="10.5" fill="var(--ink)">one channel, 8 bits</text>
  <text x="298" y="82" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">distance interpolates meaningfully</text>
  <circle cx="36" cy="174" r="12" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="1.6"/>
  <text x="36" y="178" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">2</text>
  <rect x="58" y="139" width="214" height="69" rx="10" fill="var(--violet-soft)" stroke="var(--violet)" stroke-width="2"/>
  <text x="165" y="165" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Sample with linear filtering</text>
  <text x="165" y="187" text-anchor="middle" font-size="10.5" fill="var(--ink)">smooth between texels</text>
  <text x="298" y="178" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">coverage would not survive this</text>
  <line x1="165" y1="115" x2="165" y2="133" stroke="currentColor" stroke-width="2" marker-end="url(#smp-sdf-a)"/>
  <circle cx="36" cy="268" r="12" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.6"/>
  <text x="36" y="272" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">3</text>
  <rect x="58" y="234" width="214" height="69" rx="10" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="2"/>
  <text x="165" y="260" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--ink)">Threshold with fwidth</text>
  <text x="165" y="282" text-anchor="middle" font-size="10.5" fill="var(--ink)">smoothstep(0.5 ± w, d)</text>
  <text x="298" y="272" font-size="10.5" font-style="italic" fill="currentColor" opacity="0.8">a one-pixel edge at every zoom</text>
  <line x1="165" y1="210" x2="165" y2="228" stroke="currentColor" stroke-width="2" marker-end="url(#smp-sdf-a)"/>
  <text x="24" y="323" font-size="10.5" fill="currentColor" opacity="0.78">A single 8-bit channel serves any font size — that is the storage argument for SDF.</text>
</svg>
<figcaption>The whole technique rests on the middle step being valid. Interpolating a distance halfway between two texels gives the distance at that point; interpolating a coverage value gives a number with no geometric meaning, which is why bitmap glyph atlases blur when magnified.</figcaption>
</figure>

## What anisotropy actually buys

A basemap under a tilted camera is the case anisotropic filtering exists for. When the ground plane recedes, a screen pixel near the horizon covers a long, thin footprint in texture space — many texels along one axis and few along the other. Standard trilinear filtering picks one mip level for that pixel based on the larger of the two extents, which means the texture is blurred along the axis where it did not need to be. Anisotropic filtering takes several samples along the long axis instead, keeping detail that trilinear throws away.

On a north-up 2D map it does nothing measurable, because every pixel's footprint is square. On a 3D or pitched map it is the difference between a road that stays legible into the distance and one that dissolves into grey a third of the way up the screen. That makes it a setting to enable per layer rather than globally: the pitched basemap wants it, the overlay of circles drawn as screen-space quads does not.

The cost is bandwidth, not correctness. Each anisotropic sample is an extra texture fetch, so a value of 16 can multiply the sampling cost of a fragment by up to sixteen in the worst case. Values of 4 or 8 capture most of the visible benefit; 16 is worth measuring rather than assuming, and it is exactly the kind of change a per-pass timestamp shows clearly.

## Failure modes

- **Labels look soft at large sizes.** The SDF threshold is a fixed band rather than one derived from `fwidth`. The glyph is being magnified and the edge magnifies with it.
- **Labels shimmer when the map moves.** The glyph atlas has no mip chain and is being minified. SDF atlases need mips like anything else, though the distance field survives downsampling better than coverage would.
- **A categorical raster shows classes that do not exist.** Linear filtering on a data tile, averaging class 3 and class 7 into class 5. Every filter on a data sampler must be `nearest`.
- **An elevation surface has terraced steps.** The opposite problem: `nearest` on data that genuinely wants interpolation. Decode into an `r32float` texture and sample that, which needs `float32-filterable` negotiated at [device creation](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/).
- **`maxAnisotropy` has no visible effect.** The sampler's `minFilter` or `magFilter` is `nearest`, so the setting is ignored. It is not an error and produces no warning.

<figure>
<svg viewBox="0 0 869 404" role="img" aria-labelledby="smp-aniso-t smp-aniso-d" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:inherit">
  <title id="smp-aniso-t">Anisotropy against fragment cost on a pitched basemap</title>
  <desc id="smp-aniso-d">A bar chart of relative fragment sampling cost against the maxAnisotropy setting for a pitched basemap. At anisotropy one the cost is the baseline of 1.0 and detail near the horizon is lost. At four the cost is about 2.3 and most of the visible detail is recovered. At eight the cost is about 3.6 with a small further gain. At sixteen the cost is about 6.1 for a gain most viewers cannot see.</desc>
  <defs>
    <marker id="smp-aniso-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 L10 5 L0 10 z" fill="currentColor"/>
    </marker>
  </defs>
  <rect data-canvas="true" x="0" y="0" width="869" height="404" fill="var(--canvas,#fbf8f2)"/>
  <text x="24" y="24" font-size="11" letter-spacing="1.2" fill="currentColor" opacity="0.6">RELATIVE FRAGMENT SAMPLING COST</text>
  <rect x="139.0" y="58" width="91.4" height="42" fill="var(--moss-soft)" stroke="var(--moss)" stroke-width="1.5"/>
  <text x="24" y="76" font-size="11.5" font-weight="700" fill="currentColor">Anisotropy 1</text>
  <text x="240" y="83" font-size="11" fill="currentColor" opacity="0.9">1.0× — blurred horizon</text>
  <rect x="139.0" y="126" width="210.3" height="42" fill="var(--teal-soft)" stroke="var(--teal)" stroke-width="1.5"/>
  <text x="24" y="144" font-size="11.5" font-weight="700" fill="currentColor">Anisotropy 4</text>
  <text x="359" y="151" font-size="11" fill="currentColor" opacity="0.9">2.3× — most of the gain</text>
  <rect x="139.0" y="194" width="329.1" height="42" fill="var(--gold-soft)" stroke="var(--gold)" stroke-width="1.5"/>
  <text x="24" y="212" font-size="11.5" font-weight="700" fill="currentColor">Anisotropy 8</text>
  <text x="478" y="219" font-size="11" fill="currentColor" opacity="0.9">3.6×</text>
  <rect x="139.0" y="262" width="557.7" height="42" fill="var(--coral-soft)" stroke="var(--coral)" stroke-width="1.5"/>
  <text x="24" y="280" font-size="11.5" font-weight="700" fill="currentColor">Anisotropy 16</text>
  <text x="707" y="287" font-size="11" fill="currentColor" opacity="0.9">6.1× — diminishing</text>
  <line x1="139" y1="324" x2="779" y2="324" stroke="currentColor" stroke-width="1.2" opacity="0.5"/>
  <text x="139" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">0</text>
  <text x="230" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">1</text>
  <text x="322" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">2</text>
  <text x="413" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">3</text>
  <text x="505" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">4</text>
  <text x="596" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">5</text>
  <text x="688" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">6</text>
  <text x="779" y="342" text-anchor="middle" font-size="9.5" fill="currentColor" opacity="0.7">7 ×</text>
  <rect x="139" y="363" width="11" height="11" rx="2" fill="var(--moss-soft)" stroke="var(--moss)"/>
  <text x="156" y="372" font-size="10" fill="currentColor" opacity="0.85">cheap</text>
  <rect x="215" y="363" width="11" height="11" rx="2" fill="var(--teal-soft)" stroke="var(--teal)"/>
  <text x="232" y="372" font-size="10" fill="currentColor" opacity="0.85">the sweet spot</text>
  <rect x="332" y="363" width="11" height="11" rx="2" fill="var(--gold-soft)" stroke="var(--gold)"/>
  <text x="349" y="372" font-size="10" fill="currentColor" opacity="0.85">measurable</text>
  <rect x="434" y="363" width="11" height="11" rx="2" fill="var(--coral-soft)" stroke="var(--coral)"/>
  <text x="451" y="372" font-size="10" fill="currentColor" opacity="0.85">rarely worth it</text>
  <text x="24" y="398" font-size="10.5" fill="currentColor" opacity="0.78">On a north-up 2D map the whole chart is irrelevant — every footprint is square.</text>
</svg>
<figcaption>The benefit saturates long before the cost does. Four is where most of the visible improvement lives, and anything past eight should be justified by a measurement rather than by the setting sounding better.</figcaption>
</figure>

## Choosing where the three samplers are bound

Three samplers means either three bind groups or one bind group with three sampler bindings, and the choice interacts with how layers are batched.

Binding all three in one group is simplest and costs nothing: a sampler binding is a handful of bytes of descriptor, and a fragment shader that only uses one of them pays nothing for the other two being present. That lets a single bind group layout serve the imagery pass, the label pass and the data pass, which in turn lets those passes share group 0 and avoid invalidating it on a pipeline switch.

The alternative — a group per layer kind — is worth it only when the layers also differ in their other bindings, which they usually do: labels need the glyph atlas and a per-label instance buffer, imagery needs the tile array and a tile index. At that point the sampler travels with the rest of the layer's bindings anyway, and the question answers itself.

What is not worth doing is creating a sampler per layer instance. Samplers are immutable and comparable by their settings, so two layers with identical settings should share one object; some implementations deduplicate internally, but relying on that wastes descriptor slots on the ones that do not.

## Backend / Python interop note

The glyph atlas itself is usually generated offline, and two properties of that generation decide how well the sampler settings above work.

The first is the distance range. A signed distance field stores distance from the glyph edge, normalised into the 0–1 range of an 8-bit channel, and the range chosen at generation time decides how far from the edge the field stays meaningful. Too narrow and effects that read the field away from the edge — halos, outlines, the wide strokes used for label casing against a busy basemap — clamp and produce hard artefacts. A range of about 8 pixels at the atlas's own resolution is a common default and supports a casing several pixels wide.

The second is padding between glyphs. Because the sampler interpolates, a fragment near the edge of one glyph's cell reads texels from its neighbour, and a glyph atlas packed tightly shows fragments of adjacent letters at the edges of a label. Padding of at least the distance range, plus one texel for the interpolation itself, removes it. The same rule as tile gutters, for the same reason, and the same reason array layers avoid the problem for tiles: interpolation does not respect boundaries the packer invented.

Both are decided when the atlas is built, which for most stacks means a Python or Node tool run at build time rather than anything the browser can adjust. Recording the distance range in the atlas metadata, and having the shader read it rather than hard-coding 0.5, is what keeps the two ends agreeing when someone regenerates the atlas with different settings.

## Related

- [Texture and tile atlas management in WebGPU](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/texture-and-tile-atlas-management-in-webgpu/) — the topic this page belongs to.
- [Generating mipmaps for WebGPU map tiles](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/texture-and-tile-atlas-management-in-webgpu/generating-mipmaps-for-webgpu-map-tiles/) — the chain the min and mipmap filters read from.
- [Uploading raster tiles into a texture_2d_array](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/texture-and-tile-atlas-management-in-webgpu/uploading-raster-tiles-into-a-texture-2d-array/) — how the atlas gets to the GPU.
- [Initializing WebGPU devices for GIS workloads](https://www.spatialvisualization.org/webgpu-architecture-for-spatial-visualization/initializing-webgpu-devices-for-gis-workloads/) — negotiating float32-filterable for elevation.
- [VRAM budget management across tile zoom levels](https://www.spatialvisualization.org/performance-tuning-profiling-webgpu-spatial/vram-budget-management-across-tile-zoom-levels/) — what the atlas costs alongside the tiles.
