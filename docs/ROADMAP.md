# kryeit_mapper Release Roadmap

Consolidated release plan for `kryeit_mapper`, tracking completed foundations, active engineering tracks, and upcoming releases through production server deployment and dynamic contraption rendering.

| Phase | Target Release | Focus | Status |
|---|---|---|---|
| **Phase 1** | `v1.0` | Full Modded Overworld Replacement, Extensible BlueMap-Style UI & **Server Deployment** | **In Progress** |
| **Phase 2** | `v1.1` | Live Server Feeds (Players, Claims, Economy) & Multi-Dimension Parity (Nether / End) | **Planned** |
| **Phase 3** | `v2.0` | Dynamic Voxel Bodies (`KT1d`): Aeronautics/Sable Airships, Create Trains & Contraptions | **Planned** |
| **Phase 4** | `v2.1+` | `OffscreenCanvas` Full Worker Rendering, Edge/CDN Delivery & Ecosystem Plugins | **Planned** |

---

## Phase 1 (`v1.0`) — Full Overworld Production Release & Server Deployment

**Goal:** Deliver a complete, visually accurate, non-blocking 3D Overworld map covering all modded blocks and biomes at ~30× smaller storage footprint than pre-meshed tile pyramids, culminating in live server deployment.

### 1.1 Core Rust Backend & WebGL2 Pipeline *(Completed in Prototype)*
- [x] **Original Rust `KT1r` / `KT1f` / `KT1b` region packer:** Packs 512×512 `.mca` Overworld regions in ~180 ms/region at ~614 KB/region (~6.3 GB projected for 10,441 regions vs. ~200 GB pre-meshed tiles).
- [x] **Configurable Overworld cave culling:** Skylight + Y-height + `OCEAN_FLOOR` culling removing ~89.8% of underground blocks while keeping surface geometry intact.
- [x] **Per-biome grass, foliage & water tinting:** Layered biome JSON + colormap resolver across vanilla 1.21.1, `Terralith`, `Geophilic`, `VanillaBackport`, `lithostitched`, custom worldgen mods, and `world/datapacks/` (`pack_format` overlay support).
- [x] **Complete local modpack asset store:** Zero runtime external calls; recursive `META-INF/jarjar` & `META-INF/jars` extraction (`aeronautics`, `simulated`, `offroad`), `neoforge:obj` + `.mtl` parsing, `neoforge:composite` flattening, and Copycats block-entity disguise overrides.
- [x] **BlueMap `world.conf` marker import & live SSE server:** HOCON parser for static marker sets (`world-border`, POIs/Teleposts) and real-time `region_updated` SSE broadcasts.
- [x] **Zero-Three.js WebGL2 worker renderer:** Off-main-thread asset/atlas worker + terrain worker pool (`Transferable` buffers, 0 post-ready main-thread long tasks >50 ms, EDL edge outlines, GPU depth picking).

### 1.2 Rendering Fidelity, Transparency & Connected Textures *(In Progress)*
- [ ] **Waterlogged & underwater-plant fix:** Treat always-waterlogged blocks (`seagrass`, `tall_seagrass`, `kelp`, `kelp_plant`, `bubble_column`) and `[waterlogged=true]` blockstates as water-occupied during fluid face culling and water-surface emission so underwater flora and structures render seamlessly without blue cages.
- [ ] **Transparency & pass-classification audit:** Automated Rust + headless WebGL2 tests verifying opaque vs. cutout vs. translucent passes, identical-neighbor face culling (`glass`, `stained_glass`, `tinted_glass`, `ice`, Create framed/tiled glass, modded fluids), and translucent depth-write/blending order.
- [ ] **Create Connected Textures (CTM):** Neighbor-aware connected texture sheets for Create item vaults (2-wide & 3-wide), fluid tanks, casings, framed glass/windows, catwalks, and layered stone, with a HUD toggle defaulting to ON.

### 1.3 Extensible BlueMap-Familiar UI (`web/ui/`) *(In Progress — Standalone Modules Built, Integration Next)*
- [x] **BlueMap MIT-attributed UI chrome & design system:** Native ES module components (`control-bar`, live rotating compass, hierarchical `side-menu`, `coord-bar`, `marker-overlay`, `context-menu`, `toast`), `Quicksand` typography, i18n, and MIT attribution (`ATTRIBUTION.md` + `THIRD_PARTY_NOTICES.md`).
- [x] **Decoupled engine adapter & plugin host:** `MapEngineAdapter` + error-isolated `window.KryeitMapUI` extension API (`registerMenuPage`, `registerControlBarItem`, `registerSetting`, `registerMarkerProvider`, `registerStatusWidget`, `registerContextAction`, `registerShortcut`, dynamic external ES module/CSS plugins).
- [x] **Built-in reference extensions:** BlueMap-compatible `#map:x:y:z:...` URL hash sync, Spectrum pipeline diagnostics/controls, and right-click `/tp` & coordinate actions.
- [ ] **Live viewer wiring:** Mount `web/ui/` onto the live WebGL2 `TerrainRenderer` in `web/index.html` and `web/main.js`, and verify end-to-end in headless Chrome.

### 1.4 Full-World Scale, Streaming & Repository Migration *(In Progress)*
- [ ] **Full-world parallel packing:** Multi-threaded `--all-regions` CLI packing (`--jobs N`, `--skip-existing`, progress reporting, resilient handling of transient live-synced region errors) validated across the full ~10,441-region Overworld.
- [ ] **Lazy disk-backed serving & distance LOD streaming:** Bounded LRU region cache in the Rust HTTP server + camera-distance `KT1r` (near full-detail) ↔ `KT1f` (far horizon) streaming and VRAM eviction across ±25,500 blocks.
- [ ] **Review hardening:** Safe chunked-body length subtraction (`saturating_sub`), per-region repack mutex in the HTTP server, and strict version-check ordering in the WebGL2 worker queue.
- [ ] **Public repo migration:** Copy verified Rust + WebGL2 + `web/ui/` code into `Kryeit/kryeit_mapper` with portable CLI/env/`config.toml` paths, self-contained CI tests, and passing GitHub Actions checks.

### 1.5 Production Server Deployment *(Phase 1 Final Goal)*
- [ ] **Incremental disk-watching packer daemon:** Watch live Overworld `.mca` region mtimes off-tick (read-only against the world directory, zero impact on the running Minecraft server), incrementally repack changed regions into `.kt1r`/`.kt1f`/`.kt1b`, and broadcast `region_updated` over SSE.
- [ ] **Production reverse-proxy & storage layout:** Deploy the Rust backend behind nginx/reverse proxy with direct static/tile serving and SSE streaming — eliminating the ~200 GB tile pyramid, SSHFS random-I/O bottlenecks, and OverlayFS lowerdir atlas cache staleness.
- [ ] **Side-by-side trial & live cutover:** Run `kryeit_mapper` in parallel with BlueMap for admin visual, load, and storage sign-off, then switch production traffic over cleanly (keeping rollback artifacts intact until verified).

---

## Phase 2 (`v1.1`) — Live Server Feeds & Multi-Dimension Parity *(Future)*

- [ ] **Lightweight read-only outgoing live feed (`0.5–1 Hz`):** Small server-side exporter pushing compressed state deltas to the Rust backend without blocking server ticks, powering drop-in `KryeitMapUI` plugins:
  - Live player positions, heads, and follow-player camera tracking.
  - GriefDefender claim polygons, boundaries, and inspection popups.
  - Dynamic Telepost network, shops / Stock Market overlays, and live world-border sync.
  - *Done in the `kryeit.live` UI extension:* claims with trust lists, teleposts, players and the world border, read from BlueMap's live marker files. Shops and a feed of our own are still open.
- [ ] **Multi-dimension support:**
  - **The Nether:** Same `KT1r`/`KT1f`/`KT1b` pipeline with configurable ceiling/roof Y-slice culling.
  - **The End:** Full-dimension packing with End structure/gateway markers and seamless switching in the `Maps` menu.

---

## Phase 3 (`v2.0`) — Dynamic Voxel Bodies (`KT1d`): Airships, Trains & Contraptions *(Future)*

Full technical specification: [docs/DYNAMIC_BODIES_ARCHITECTURE.md](DYNAMIC_BODIES_ARCHITECTURE.md).

Separates immutable, content-addressed voxel geometry (`.kt1d`, ~10–80 KB per body) from low-frequency (`0.5–1 Hz`) SSE pose deltas, smoothed client-side via jitter-buffered cubic Hermite + quaternion `slerp` interpolation and rendered in the existing WebGL2 pipeline with rotated shader transforms (retaining EDL outlines and GPU depth picking automatically):

- [ ] **Phase 3A — Create Aeronautics / Sable Sublevels (Airships & Floating Vehicles):**
  - Disk-driven extraction from `world/sublevels/` (`*.slvlr` / `*.slvls`) into content-addressed `.kt1d`.
  - 6-DOF rigid-body pose streaming (`pos`, `quat`, `vel`, `angVel`) at `0.5–1 Hz` with persisted last-known poses so parked/unloaded vessels remain visible.
  - *Early draft done (`src/bodies.rs`):* parked ships are packed by `pack` and drawn where they were last saved, at their real angle. They refresh on the next pack and page reload. Live poses, and parts drawn by block entity renderers (propeller blades, ropes), are still open.
- [ ] **Phase 3B — Create Trains & Steam 'n' Rails:**
  - Carriage voxel + Copycat disguise extraction from `world/data/create_tracks.dat`.
  - Track-constrained dual-bogey motion (`bogeyA`, `bogeyB`, `speed`), Steam 'n' Rails extended bogey spans, track network overlays, and live train signal states via a UI plugin.
  - *Done in the `kryeit.live` UI extension:* track network, stations, signals and moving trains drawn as boxes. Carriage voxels are still open (`GET /api/models` already serves what the server mod posts).
- [ ] **Phase 3C — World-Space Create Contraptions (Windmills, Bearings, Elevators, Gantries):**
  - Entity NBT extraction from `world/entities/*.mca` (`stationary_contraption`, `gantry_contraption`) with minimum block-count filtering (e.g. `>= 16` blocks) to exclude tiny doors/farms.
  - 1-DOF parametric motion (`angle = angle0 + omega * dt` for continuous bearings/windmills with zero ongoing pose traffic; scalar offset + travel bounds for gantries/pistons).
  - *Early draft done (`src/contraptions.rs`):* assembled contraptions are baked into the region tiles as ordinary blocks, standing still at angle 0. No viewer change needed. Once they move as `KT1d` bodies, this bake has to be switched off for them.

---

## Phase 4 (`v2.1+`) — Ultra-Scale Performance & Ecosystem *(Future)*

- [ ] **`OffscreenCanvas` full worker rendering:** Move the WebGL2 render loop and dynamic-body interpolation into a dedicated render worker for 100% off-main-thread rendering.
- [ ] **Edge / CDN caching for immutable packs:** Content-hashed `.kt1r`/`.kt1f`/`.kt1b`/`.kt1d` delivery behind CDN/object storage for near-zero origin bandwidth at high concurrent viewer counts.
- [ ] **Community plugin ecosystem:** Public extension templates and documentation so server admins and Spectrum contributors can ship custom overlays, themes, and telemetry widgets as drop-in plugins.
