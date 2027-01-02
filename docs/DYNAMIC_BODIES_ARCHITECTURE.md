# Dynamic Voxel Bodies Architecture Proposal
## Adding Create Aeronautics / Sable Sublevels, Create Trains, and Create Contraptions to `kryeit_mapper`

**Status:** Proposed architecture (Roadmap Milestone 3)
**Design invariants:**
- **Zero Three.js** — extend the custom WebGL2 packed-quad renderer (`web/webgl-renderer.js`) and worker pipeline (`web/workers/terrain-worker.js`, `web/workers/asset-worker.js`).
- **Maximally non-main-thread-blocking** — zero NBT/deflate decoding, asset resolution, or greedy meshing on the UI main thread.
- **High-latency tolerant (`0.5–2.0 s`)** — never sync per-tick from the Minecraft server; smooth motion exclusively via client-side buffered interpolation and parametric extrapolation.
- **Read-only / minimal game-server impact** — geometry extraction stays disk-driven or event-driven off the tick loop; live pose polling reads only transforms of currently moving bodies at `0.5–1 Hz` (`< 0.05 ms/s` server cost).

---

## 1. Core Insight: Split Cold Geometry from Hot Pose

Create Aeronautics / Sable airships, Create train carriages, and assembled world-space Create contraptions (windmills, gantries, elevators, bearings) share the exact same geometric structure:

> **A small, local voxel grid (`~16–10,000` blocks) attached to a rigid-body transform.**

Because their block contents rarely change while moving, separating **immutable content-addressed voxel geometry** from **low-frequency pose updates** makes rendering almost free:

1. **Cold/Warm Geometry Channel (Content-Addressed `KT1d`):** Packed once per unique block layout (`content_hash`), cached aggressively by HTTP and VRAM, and meshed lazily in `terrain-worker.js` only when a body enters camera view range.
2. **Hot Pose Channel (`0.5–1 Hz` SSE Deltas):** Tiny transform snapshots broadcast over the existing `/api/events` SSE stream. The renderer holds a short jitter buffer (`~1.5×` update interval) and interpolates smoothly at 60 FPS (`lerp`/Hermite for position, `slerp` for quaternion, or closed-form `angle = angle0 + omega * dt` for continuous bearings/windmills).

---

## 2. System-by-System Data Sources & Priority Order

| Priority | System | Practicality | Geometry Source | Motion Model | Key Edge Cases |
|---|---|---|---|---|---|
| **Phase 1** | **Aeronautics / Sable Sublevels** (airships, vehicles, floating builds) | **High (8/10)** | `world/sublevels/` (`r.*.slvlr` / `r.*.0.slvls`) on disk, or dirty-section export on save/assembly | **6-DOF rigid body** (`pos`, `quat`, `vel`, `angVel`) polled at `0.5–1 Hz` | Persist last known pose in Rust so parked/unloaded sublevels stay visible when no players are nearby. |
| **Phase 2** | **Create Trains** (carriages + bogeys) | **Very High (9/10)** | `world/data/create_tracks.dat` (`Contraption.Blocks.{Palette, BlockList}` + Copycat `Material` tags) | **Track-constrained dual-bogey** (`bogeyA`, `bogeyB`, `speed`) at `0.5–1 Hz` | Handle Steam 'n' Rails extended bogey spans and derailed midpoint fallback. |
| **Phase 3** | **World-Space Create Contraptions** (windmills, elevators, gantries, bearings) | **Medium (5–6/10)** | `world/entities/*.mca` (`create:controlled_contraption`, `stationary_contraption`, `gantry_contraption` NBT — same `Blocks` schema as trains) | **1-DOF parametric**: bearings/windmills send `(pivot, axis, rpm)` once; gantries/pistons send `0.5–1 Hz` scalar offset + travel bounds | Enforce minimum block-count threshold (e.g., `>= 16` blocks) to filter out thousands of tiny doors/farms across large Overworlds. |

---

## 3. Binary Format: `KT1d` (Dynamic Voxel Body Pack)

*(Note: `.kt1b` is used for biome sidecars; `.kt1d` is reserved for dynamic voxel bodies.)*

All fields little-endian, using the same length-prefixed raw-deflate part framing as `KT1r`:

- **Magic:** `"KT1d"` (4 bytes)
- **Part 0 (Header — raw deflate):**
  - `u16 version` (`1`)
  - `u8 kind` (`1 = sable_sublevel`, `2 = train_carriage`, `3 = contraption`)
  - `f32[3] pivot_offset` (local origin / rotation anchor in block coords)
  - `i32[3] min_block`, `i32[3] max_block` (exclusive; local AABB for frustum/distance culling)
  - Block-state palette: `u16 count`, then per state `u16 length` + UTF-8 `"namespace:block,k=v,..."`. State id `n` is entry `n - 1` (`0` = air).
  - Copycats are palette entries of their own, `"<copycat state>|<mimicked state>"`, the same strings `KT1r` uses, so no override table is needed.
- **Part 1 (Sections — raw deflate):**
  - `u16 section_count`
  - For each non-empty `16×16×16` local section:
    - `i16 sx, sy, sz` (local section coords)
    - `u16 n` (unique states in section)
    - `n × u16` (indices into Part 0 palette)
    - If `n > 1`: `4096` local indices (`u8` if `n <= 256`, else `u16`), ordered `(y << 8) | (z << 4) | x`

**Why `KT1d` works cleanly:**
- `terrain-worker.js` can decode and greedy-mesh `KT1d` using the exact same section mesher, `uvec2` quad packer, and `asset-worker.js` `MessageChannel` model/texture lookup as `KT1r`.
- Changing modpack textures or models never invalidates packed `.kt1d` files.

---

## 4. Rust Backend Extensions (`src/server.rs` + New `src/bodies.rs`)

### New / Extended Endpoints
- **`GET /api/bodies`**: Returns catalog of active + parked/cached bodies:
  ```json
  {
    "bodies": [
      {
        "id": "sublevel:142",
        "kind": "sable_sublevel",
        "content_hash": "a1b2c3d4...",
        "min": [-12, -4, -20],
        "max": [12, 18, 20],
        "pivot": [0.0, 0.0, 0.0],
        "motion": "rigid6dof",
        "pose": {
          "t": 1798780000123,
          "pos": [124.5, 96.2, -310.8],
          "quat": [0.0, 0.3827, 0.0, 0.9239],
          "vel": [2.4, 0.0, -1.1],
          "angVel": [0.0, 0.02, 0.0]
        }
      }
    ]
  }
  ```
  *Today only parked Sable ships are listed, without `motion`, `t`, `vel` and `angVel`. World position of a local point `p`: `quat * (p - pivot) + pos`.*
- **`GET /bodies/{content_hash}.kt1d`**: Immutable content-addressed geometry (`Cache-Control: public, max-age=31536000, immutable`).
- **`POST /api/bodies/poses`** *(local/internal token auth)*: Accepts `0.5–1 Hz` compressed pose delta batches from a lightweight read-only NeoForge server mod, updates in-memory state + persists parked poses to a small snapshot file, and broadcasts via SSE.
- **SSE on existing `GET /api/events`:**
  - `event: body_poses` — compact delta array of moving body transforms (`id, t, pos, quat, vel, angVel` or parametric `angle0, omega`).
  - `event: body_geometry_updated` — emitted only when a body's `content_hash` changes (assembly, disassembly, block edit on disk flush) or a body is removed.

### Storage & Disk Footprint
- Even 1,000 cached sublevels/contraptions at ~10–80 KB per `.kt1d` is only **10–80 MB total**.
- Offline disk readers in Rust (`src/bodies.rs`) can scan `world/sublevels/` and `world/entities/` incrementally using file mtime/size without touching the running Minecraft server.

---

## 5. Browser Off-Main-Thread Pipeline & WebGL2 Renderer

### Worker Pool (`web/workers/terrain-worker.js` & `asset-worker.js`)
- **Lazy, distance-culled loading:** Never fetch or mesh a body until it enters camera frustum + view radius (e.g., `d < 512` blocks, nearest first).
- **Single shared asset library:** `terrain-worker.js` resolves dynamic-body block states through the existing `MessageChannel` to `asset-worker.js`, so every Create/Aeronautics/Simulated/Offroad/Copycats texture goes into the **same** `TEXTURE_2D_ARRAY` (`tTex`), `mats`, and `defs` lookup tables.
- **VBO cache & LRU eviction:** Cache uploaded GPU buffers keyed by `id:content_hash` with a bounded VRAM budget (e.g., 64–96 MB); drop least-recently-drawn bodies cleanly (`gl.deleteBuffer`) without GC spikes.
- **Optional Worker pose interpolation:** Pose SSE parsing + interpolation can run in a Worker writing packed `Float32Array` transforms into a double-buffered transferable (or directly on main thread, since interpolating 200 rigid bodies costs `< 0.1 ms/frame`). If migrating rendering to `OffscreenCanvas`, both terrain and dynamic bodies move 100% off the main thread together.

### Minimal WebGL2 Shader Extension (`web/webgl-renderer.js`)
Reuse the existing `VS` / `FS` pipeline with a small dynamic-body variant (or uniform switch with identity defaults for static terrain):

```glsl
// Added uniforms for dynamic bodies (identity for static terrain):
uniform mat3 uBodyRot;     // 3x3 rotation matrix derived from interpolated quat
uniform vec3 uBodyPos;     // interpolated world-space anchor (relative to camera)
uniform vec3 uBodyPivot;   // local pivot offset

// Vertex transform:
vec3 localP = p - uBodyPivot;
vec3 worldRel = (uBodyRot * localP) + uBodyPos;
```

- **Backface culling:** For axis-aligned greedy quads (`f < 6`), test `dot(uBodyRot * AXIS_NORMAL[f], worldRel) >= 0.0`, and for custom model quads (`f == 6`), test `dot(uBodyRot * n.xyz, worldRel) >= 0.0`.
- **Directional shading:** Rotate the face normal into world space (`vec3 wn = uBodyRot * localNormal`) so rotating airships/windmills shade naturally as they turn rather than keeping static axis brightness.
- **Draw loop:** Immediately after the static terrain pass (before the `pPost` EDL finishing pass), bind each visible body's VBO and issue `gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, quadCount)`. Because dynamic bodies write into the same offscreen color + `DEPTH_COMPONENT24` FBO:
  - They automatically get **EDL edge outlines** (`pPost`) for free.
  - They automatically support **1-pixel GPU depth picking** (`pPick`) for free.
  - They occlude properly with terrain and water.

### Client-Side Interpolation (High-Latency Smoothing)
- Maintain a 3-sample ring buffer per active body: `[{ t, pos, quat, vel, angVel }, ...]`.
- Target render timestamp: `tRender = performance.now() - jitterDelayMs` (e.g., `1.5 ×` server poll interval, adaptive to observed SSE inter-arrival variance).
- **Normal case (`t0 <= tRender <= t1`):**
  - Position: cubic Hermite interpolation using `(pos0, vel0)` and `(pos1, vel1)` (falls back to `lerp` if velocity is absent).
  - Rotation: shortest-arc quaternion `slerp(quat0, quat1, alpha)`.
- **Packet delay / dropout (`tRender > t1`):**
  - Dead-reckon for up to `1.0 s` using damped `vel` / `angVel`, then hold smoothly at last known pose until the next snapshot arrives.
- **Parametric contraptions (bearings/windmills):**
  - Evaluate `angle = angle0 + omega * (tNow - t0)` directly — zero ongoing network traffic required.

---

## 6. Verification Plan

1. **Unit tests (Rust):**
   - Parse sample `world/sublevels/*.slvlr` / `*.slvls` and `world/entities/*.mca` fixtures into valid `KT1d` binaries; assert round-trip block counts, bounding boxes, and Copycat material resolution.
   - Verify `POST /api/bodies/poses` updates `/api/bodies` and broadcasts `event: body_poses` on `/api/events` SSE.
2. **Headless browser / WebGL2 checks:**
   - Inject a synthetic `KT1d` airship + rotating windmill via `/api/bodies` and stream `1 Hz` `body_poses` SSE events.
   - Verify zero Three.js dependency, zero main-thread long tasks (`> 50 ms`) during body decode/mesh/pose updates, non-zero pixel delta between interpolated frames, and zero JS/WebGL/HTTP errors.
3. **Production safety check:**
   - Confirm the server pose-polling mod stays strictly read-only, runs pose collection at `<= 1 Hz` with `< 0.1 ms` average tick impact, and handles network/sidecar outages without throwing or blocking ticks.
