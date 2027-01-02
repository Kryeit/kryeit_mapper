# Hyper-Optimization Specification: Hybrid 2D/2.5D Tile Layer, Fast-Leaf Opaque Pipeline, Anti-X-Ray Culling & Day/Night Shader Architecture

> **Status:** Branch specification (`spec/hyper-opt-2d-opaque`, branched from `main` @ `5e9046e`). Ready for implementation by another agent.
> **Guiding Trade-off:** Willing to write significantly more specialized code (split shaders, extra packer passes, specialized tile pyramids) in exchange for maximum WebGL2 frame rate, minimal bandwidth, hardware Early-Z/Hi-Z utilization, crisp BlueMap-style depth/leaf shadows, and a zero-cost day/night mode toggle.

---

## 1. Goals & Architectural Decisions

1. **Hybrid 2D + 2.5D Heightfield + 3D `KT1r` Rendering**
   - Reuse the proven LOD 0–6 slippy tile pyramid concept from `kryeit_regen_helper_website` (`full_world_basemap_tiles`, ~6.3 GB for Kryeit's ±25,500-block world).
   - Replace Leaflet DOM stitching with **WebGL2 textured quads** so the transition from top-down 2D → tilted mid-distance 2.5D heightfield → near 3D `KT1r` is seamless.
   - **Why NOT a Sparse Voxel Octree (SVO) in WebGL2?**
     - WebGL2 lacks compute shaders, SSBOs, bindless textures, and hardware RT.
     - Fragment-shader SVO raymarching relies on dependent `texelFetch` pointer-chasing, which causes severe warp divergence and texture-cache thrashing on high-DPI viewports.
     - It would also discard `KT1r`'s existing greedy-meshing win.
   - **Why RGB+Height (`KT2d`) + Opaque `KT1r` wins:**
     - **Far / top-down:** 1 draw call per visible 2D tile (`KT2d` albedo + slope/sun shade).
     - **Mid-distance:** 2.5D heightfield clipmap / skirted tile mesh reusing the *exact same* `KT2d` height channel — near-zero overdraw.
     - **Near-distance:** Full 3D greedy-meshed `KT1r` for overhangs, bridges, floating islands, and architecture.

2. **Fast-Graphics Opaque Leaves + Split Transparency Passes**
   - Render leaves (`*_leaves`, canopy blocks) using **Minecraft "Fast Graphics" opaque textures** (solid, non-transparent alpha = 1.0).
     - Leaves become full **Early-Z occluders**, eliminating both `discard` divergence and massive forest overdraw.
   - **Strictly separate remaining transparency** (glass, water, ice, cutout flora/fences) into dedicated secondary programs.
   - The primary opaque shader (`OPAQUE_VS` / `OPAQUE_FS`) **MUST contain zero `discard` statements** so desktop and tile-based GPUs enable hardware Early-Z / Hi-Z occlusion rejection.

3. **Anti-X-Ray Underground Simplification Pass (Rust Packer)**
   - Run an aggressive buried-block simplification pass in `src/cull.rs` / `src/packer.rs`:
     - Any solid voxel completely occluded by 6 opaque neighbors (taking fast-opaque leaves into account) OR below `remove_caves_below_y` with `sky_light == 0` and no exposed air/fluid neighbor is replaced with a single canonical filler state (e.g. `minecraft:stone` or omitted if interior-only).
     - Dramatically shrinks per-region palettes (fewer bits per packed voxel), improves raw-deflate compression ratio, and merges larger greedy-mesh quads.

4. **Dynamic Day / Sunset / Night Mode with Minimal Shader Cost**
   - Carry packed **`skyLight` (4 bits) + `blockLight` (4 bits)** per quad/vertex from the packer through the worker to WebGL2.
   - Compute final lighting dynamically via uniforms (`uSunDir`, `uSkyColor`, `uAmbientColor`, `uBlockLightColor`, `uNightFactor`) — flipping day ↔ night is **zero repack, zero geometry rebuild**.
   - Emissive blocks (torches, lanterns, lava, glowstone, lamps) automatically glow warmly at night when `uSkyColor` dims.
   - Pair with a **2D heightmap sun-shadow / horizon-angle lookup** (from `KT2d` height channel) to deliver crisp BlueMap-style terrain & canopy shadows without a full 3D shadow-map pass.

---

## 2. Current Bottlenecks in `main` (`web/webgl-renderer.js`)

Before editing, note the concrete performance killers in the existing monolithic shader:

| Location | Issue | GPU Impact |
| --- | --- | --- |
| `web/webgl-renderer.js:185-186` | Monolithic `FS` contains `if (k == 1u && c.a < 0.5) discard; if (k == 2u && c.a < 0.01) discard;` | **Disables Early-Z / Hi-Z** for *every* opaque quad in the scene. Forces full fragment shading + texture fetches on occluded pixels. |
| `web/webgl-renderer.js:159` | `dFdx(uv), dFdy(uv)` computed unconditionally before checking `k == 3u` (solid color) | Wasted quad-derivative ALU even on untextured quads. |
| `web/webgl-renderer.js:171-183` | Per-pixel hash (`uint h`) + nested ternary UV rotation + `dx`/`dy` swap on top/bottom faces | High ALU per fragment; derivative swap also omits sign negation on rotated axis. |
| `web/webgl-renderer.js:46` | Every vertex executes `texelFetch(mats, ...)` in VS; `f == 6` does 6× `texelFetch(defs, ...)` | Dependent texture latency on the vertex fetch stage. |
| Draw ordering | Regions are not strictly sorted front-to-back during the opaque pass | Suboptimal Early-Z rejection even after removing `discard`. |

---

## 3. Ideal WebGL2 Shader Theory & Pass Architecture

### 3.1 Pass Pipeline (Strict Separation)

Execute passes in this exact order every frame:

1. **Pass 0 — Depth Pre-Sort (CPU, negligible cost):**
   - Frustum-cull loaded `KT1r` regions (AABB vs 6 frustum planes).
   - Sort visible opaque regions **front-to-back** by squared distance from camera to closest AABB point.
   - Determine LOD ring per region:
     - `d < R_3D` → `KT1r` (3D opaque + cutout + translucent)
     - `R_3D <= d < R_25D` → `KT2d` 2.5D heightfield mesh (skirted grid)
     - `d >= R_25D` (or pure top-down ortho zoom-out) → `KT2d` flat 2D slippy tile quad
2. **Pass 1 — Pure Opaque 3D (`OPAQUE_PROG`):**
   - **Zero `discard`**, **zero blending**, `depthWrite = true`, `depthTest = LESS`, `cullFace = BACK`.
   - Includes **solid blocks + fast-opaque leaves**.
   - Guarantees maximum hardware **Early-Z / Hi-Z** rejection when drawn front-to-back.
3. **Pass 2 — 2.5D Heightfield / 2D Tile Layer (`TILE2D_PROG`):**
   - Draws `KT2d` tiles for mid/far LOD rings (with small depth bias / skirts to prevent cracks at ring seams).
   - **Zero `discard`**, `depthWrite = true`.
4. **Pass 3 — Cutout Alpha-Test (`CUTOUT_PROG`):**
   - Small subset of non-leaf alpha-cutout blocks only (grass blades, flowers, fences, ladders, rails, trapdoors).
   - Uses `discard` isolated solely to this tiny draw set, so it **never pollutes Pass 1 Early-Z**.
   - Optional: enable `SAMPLE_ALPHA_TO_COVERAGE` where MSAA is active.
5. **Pass 4 — Translucent (`BLEND_PROG`):**
   - Water, stained glass, ice, slime, honey.
   - `depthWrite = false`, back-to-front region sort, `blendFunc(SRC_ALPHA, ONE_MINUS_SRC_ALPHA)`.
   - Note: optionally support a compile-time/toggleable **"Opaque Water/Glass"** ultra-fast mode that promotes these into Pass 1 with tinted solid color.
6. **Pass 5 — Optional Half-Res Post (`EDL_PROG`):**
   - Screen-space Eye-Dome Lighting (EDL) depth outline pass for architectural clarity.
   - Skip or run at half resolution when frame budget is tight.
   - For **night mode**, modulate fog color (`uFogColor`) and EDL strength smoothly.

### 3.2 Lighting & Shadow Math (Zero-Cost Day / Night)

Pack per-quad / per-vertex lighting in `uint aLight` (or 8 unused bits of `a.y` / dedicated `u8`):
- Bits `0..3`: `skyLight` ∈ `[0, 15]` → normalized `s = skyLight / 15.0`
- Bits `4..7`: `blockLight` ∈ `[0, 15]` → normalized `b = blockLight / 15.0`

**Vertex shader (compute as much as possible per-vertex):**
```glsl
// Per-face normal N (axis-aligned for f < 6, unit vector for f == 6)
float ndl = max(0.0, dot(N, uSunDir));
// Minecraft-like smooth light curves (precomputed or cheap pow/square):
float skyCurve = s * s;               // faster than pow(s, 2.2)
float blockCurve = b * b;

// Combine directional sun + hemisphere ambient + emissive block light:
vec3 sunTerm   = uSunColor * (ndl * skyShadow);
vec3 skyTerm   = uSkyAmbient * skyCurve;
vec3 blockTerm = uBlockLightColor * blockCurve;

// Avoid clipping to pure black in caves / at night:
vLight = max(max(sunTerm * skyCurve + skyTerm, blockTerm), uMinAmbient);
```

**Heightmap Horizon / Canopy Shadow (`skyShadow`):**
- Sample the region's compact 2D **heightmap** (1 texel per 1×1 or 2×2 column, storing max opaque Y including fast-opaque leaves).
- March **2–4 taps** along `uSunDir.xz` (fixed step offsets `4, 10, 20` blocks in world space):
  ```glsl
  float sampleSunShadow(vec3 worldPos, vec3 sunDir) {
    float occ = 0.0;
    vec2 stepXZ = normalize(sunDir.xz + 1e-5);
    float tanElev = max(0.08, sunDir.y / max(0.001, length(sunDir.xz)));
    // 3 cheap taps; early-ish weighted smoothstep for soft BlueMap-like penumbra
    for (int i = 1; i <= 3; i++) {
      float dist = float(i * i) * 3.0; // 3, 12, 27 blocks
      float h = sampleWorldHeight(worldPos.xz + stepXZ * dist);
      float rayY = worldPos.y + dist * tanElev;
      occ = max(occ, smoothstep(0.0, 2.5, h - rayY));
    }
    return mix(1.0, 0.35, occ);
  }
  ```
- **Why this is ideal for Kryeit:**
  - Works dynamically for **day, golden hour, and night** (just rotate `uSunDir`).
  - Produces crisp **leaf-canopy and cliff shadows** (BlueMap-like depth!) without rendering a 3D shadow map pass.
  - Only **3 bilinear texture fetches** per vertex (or per fragment at mid-close range if higher crispness is desired — expose as a quality uniform).

**Pure-Opaque Fragment Shader (`OPAQUE_FS`):**
```glsl
#version 300 es
precision highp float;
precision highp int;
precision mediump sampler2DArray;

flat in uvec4 mat;
flat in vec3 vLight;
flat in uint vBiomeTint;
in vec2 uv;
in vec2 at;
in vec4 ao;          // interpolated corner AO (0..1)
in float vFog;
out vec4 o;

uniform sampler2DArray tex;
uniform vec3 uFogColor;

vec3 un(uint c) {
  return vec3(c & 255u, (c >> 8u) & 255u, (c >> 16u) & 255u) * (1.0 / 255.0);
}

void main() {
  // ZERO discard! Hardware Early-Z / Hi-Z stays 100% active.
  vec3 albedo = ((mat.x >> 16u) & 3u) == 3u
    ? un(mat.z)
    : texture(tex, vec3(uv, float(mat.x & 4095u))).rgb * un(mat.y);

  if ((vBiomeTint & 0x01000000u) != 0u) {
    albedo *= un(vBiomeTint);
  }

  float aoFactor = mix(mix(ao.x, ao.y, at.x), mix(ao.z, ao.w, at.x), at.y);
  vec3 lit = albedo * vLight * aoFactor;
  o = vec4(mix(lit, uFogColor, vFog), 1.0);
}
```
> **Note on UV rotation:** Bake random top-face rotations into the **mesher** (emitting rotated UV bits or selecting pre-rotated texture layers in the atlas) instead of running `uint h` hashes and `dFdx/dFdy` swaps per fragment!

---

## 4. `KT2d` Tile Layer Format Specification

Emit a compact 2D pyramid alongside `KT1r`/`KT1f`/`KT1b`:

- **Base level (`LOD 0`):** 1 pixel per block (512×512 per Anvil region, matching `r.X.Z.mca`).
- **Pyramid levels (`LOD 0..6`):** 2× downsample per level using **weighted average** for albedo (ignoring void/air) and **max-or-percentile height** for heightmap.
- **Channels per tile:**
  - `albedo`: WebP / PNG (RGB, 8-bit sRGB) — no alpha needed for opaque surface; optional water-tint baked in.
  - `height`: 16-bit PNG / raw `u16` (deflate-compressed) or packed `RG` bytes storing `Y + 64` (covers `-64..320` in 9 bits with headroom for height offsets/build limits).
  - Optional `light` (packed 1 byte/px: high nibble `skyLight`, low nibble `blockLight`) so **night mode works in the 2D and 2.5D layers too!**
- **Server routes:**
  - `GET /tiles2d/{lod}/{rx}.{rz}.webp` (albedo)
  - `GET /tiles2d/{lod}/{rx}.{rz}.h16` (heightmap, raw deflate `u16` or 16-bit grayscale PNG)
  - `GET /tiles2d/{lod}/{rx}.{rz}.l8` (optional sky+block light byte map)
- **Interoperability:** Provide an import/adapter script or packer mode so the existing `full_world_basemap_tiles` pyramid (`LOD 0..6`) can be served immediately while the Rust packer gains native `KT2d` generation.

---

## 5. Rust Packer Optimizations (`src/packer.rs`, `src/cull.rs`)

1. **Anti-X-Ray Underground Simplification (`anti_xray_simplify`):**
   - Pass flag: `--anti-xray` (default `true` on this branch).
   - For any non-air, non-fluid block where:
     - All 6 cardinal neighbors are **fully opaque** (including fast-opaque leaves), **OR**
     - `y < remove_caves_below_y` AND `sky_light == 0` AND no neighbor within Manhattan radius 1 is exposed to air/transparent:
   - Replace block palette ID with canonical `minecraft:stone` (or skip emitting entirely if completely enclosed and never exposed by any face).
   - **Bonus:** Zero ore leakage from public map tiles!
2. **Fast-Graphics Leaf Flag (`--opaque-leaves`):**
   - Treat `*_leaves` and configurable canopy tags as **opaque** during face culling, AO calculation, and `KT1r` packing.
   - Eliminates millions of interior leaf faces inside dense forests (Terralith mega-trees benefit enormously).
3. **Emit `skyLight` + `blockLight` Nibbles:**
   - Extract both `SkyLight` and `BlockLight` arrays from Anvil chunk sections (`src/nbt.rs`) instead of `SkyLight` only.
   - Store exposed face light (neighbor cell's `skyLight | (blockLight << 4)`) per packed voxel/face for `KT1r` and per column for `KT2d`.
4. **Separate Bucket Output in `KT1r` (or Worker Split):**
   - Either tag material classes cleanly at pack time or sort quads in `web/workers/terrain-worker.js` into 3 contiguous `Uint32Array` ranges:
     - `opaque` (solid + fast leaves) → Pass 1
     - `cutout` (non-leaf alpha test) → Pass 3
     - `translucent` (water, glass, ice) → Pass 4
   - Zero runtime branching or CPU filtering during the render loop.

---

## 6. Key Files for the Next Agent to Touch

| File | Responsibility |
| --- | --- |
| `src/nbt.rs` | Parse `BlockLight` nibble array alongside `SkyLight`. |
| `src/cull.rs` | Add `--opaque-leaves` classification and `--anti-xray` underground simplification pass. |
| `src/packer.rs` | Pack face `skyLight`/`blockLight` nibbles; emit `KT2d` albedo + height + light tiles (or separate `src/tiles2d.rs`). |
| `src/server.rs` | Serve `/tiles2d/{lod}/{rx}.{rz}.{webp,h16,l8}` with bounded LRU cache + ETag headers. |
| `web/workers/terrain-worker.js` | Split meshed output into `opaque`, `cutout`, `translucent` buffers; bake random top-face rotations into UVs instead of FS hash; compute per-corner AO floats. |
| `web/webgl-renderer.js` | Split monolithic `VS`/`FS` into `OPAQUE_PROG` (zero `discard`), `TILE2D_PROG` (2D + 2.5D heightfield), `CUTOUT_PROG`, `BLEND_PROG`; add front-to-back region sorting, heightmap sun-shadow taps, and `setNightMode(t)` uniform controller. |
| `web/ui/` | Add Night Mode slider/toggle + Fast Leaves / Opaque Water / 2D-vs-3D LOD threshold settings. |

---

## 7. Benchmark & Verification Checklist

The implementing agent should measure before/after on a fixed camera preset (spawn, dense Terralith forest, tall mountain town, night-time lit base):

1. **Draw calls & frame time (GPU + CPU):** Compare `p50` / `p95` frame ms in Chrome DevTools Performance tab with Early-Z split vs monolithic shader.
2. **Overdraw & Early-Z check:** Confirm `OPAQUE_PROG` GLSL source contains **zero** `discard` tokens.
3. **Pack size & memory:** Compare total `KT1r` size, unique palette states/region, and leaf face count with `--opaque-leaves --anti-xray` enabled vs baseline.
4. **Visual verification:**
   - Leaves look dense and shaded with BlueMap-style sun shadows (no flat washout).
   - Night mode dims sky cleanly while torches/lanterns/lava glow warmly (both in 3D `KT1r` and 2D/2.5D `KT2d`).
   - Seamless transition between `KT2d` flat/heightfield ring and `KT1r` 3D ring with no gaping cracks (verify tile skirts).
5. **Regression tests:** `cargo test` passes; existing `KT1r` / `KT1f` / `KT1b` loaders remain backward-compatible or cleanly version-gated.
