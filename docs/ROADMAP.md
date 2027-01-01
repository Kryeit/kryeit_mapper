# kryeit_mapper Roadmap

This roadmap tracks the evolution of `kryeit_mapper` from the validated local proof-of-concept into a full, non-main-thread-blocking 3D map replacement for large modded NeoForge 1.21.1 servers.

---

## Milestone 0 — Core Architecture & Feasibility Prototype (Validated)

- [x] **Original Rust `KT1r` / `KT1f` / `KT1b` region packer:** Packs 512×512 Overworld `.mca` regions in ~180 ms/region at ~614 KB/region (~6.3 GB projected for 10,441 regions vs. ~200 GB for pre-meshed tile pyramids).
- [x] **Configurable Overworld cave culling:** Skylight + Y-threshold + `OCEAN_FLOOR` culling removing ~89.8% of underground blocks while preserving surface continuity.
- [x] **Per-biome grass, foliage & water tinting:** Layered biome JSON + colormap resolver across vanilla 1.21.1, `Terralith`, `Geophilic`, `VanillaBackport`, `lithostitched`, custom worldgen mods, and `world/datapacks/` (`pack_format` overlay support).
- [x] **Complete local modpack asset store:** Zero runtime external calls; recursive `META-INF/jarjar` & `META-INF/jars` extraction (`aeronautics`, `simulated`, `offroad`), `neoforge:obj` + `.mtl` parsing, `neoforge:composite` flattening, and Copycats block-entity disguise overrides.
- [x] **BlueMap `world.conf` marker import & live SSE server:** HOCON parser for marker sets (`world-border`, POIs/Teleposts) and `region_updated` SSE broadcasts.
- [x] **Zero-Three.js WebGL2 worker renderer:** Off-main-thread asset/atlas worker + terrain worker pool (`Transferable` buffers, 0 post-ready main-thread long tasks >50 ms, EDL edge outlines, GPU depth picking).

---

## Milestone 1 — Rendering Fidelity, Connected Textures & Full-World Scale (In Progress)

- [ ] **Waterlogged & underwater-plant rendering:** Treat always-waterlogged blocks (`seagrass`, `tall_seagrass`, `kelp`, `kelp_plant`, `bubble_column`) and `[waterlogged=true]` blockstates as water-occupied during fluid face culling and water-surface emission so underwater flora and structures render seamlessly without blue cages.
- [ ] **Transparency & pass-classification audit:** Automated verification for opaque vs. cutout vs. translucent passes, identical-neighbor face culling (`glass`, `stained_glass`, `tinted_glass`, `ice`, Create framed/tiled glass, modded fluids), and depth-write/blending order so water and glass never occlude geometry behind them.
- [ ] **Create Connected Textures (CTM):** Neighbor-aware connected texture sheets for Create item vaults (2-wide & 3-wide), fluid tanks, casings, framed glass/windows, catwalks, and layered stone (with HUD toggle defaulting to ON).
- [ ] **Full-world parallel packing & streaming:**
  - Multi-threaded `--all-regions` CLI packing with `--jobs N`, `--skip-existing`, progress reporting, and resilient error handling for live-synced regions.
  - Lazy disk-backed serving with bounded LRU memory cache so serving 10,000+ regions stays lightweight.
  - Camera-distance `KT1r` (near full-detail) ↔ `KT1f` (far horizon LOD) streaming and VRAM eviction across ±25,500+ block worlds.
- [ ] **Backend & renderer hardening:** Safe chunked-body length subtraction, per-region repack mutex in the HTTP server, and strict version-check ordering in the WebGL2 worker queue.

---

## Milestone 2 — Extensible BlueMap-Familiar UI & Plugin System (In Progress)

- [ ] **BlueMap-attributed UI shell (`web/ui/`):** Native ES module UI directly based on BlueMap's MIT-licensed design system (control bar, Perspective/Flat/Free-Flight modes, live rotating compass, hierarchical slide-out menu, coordinate/biome bar, marker popups, Quicksand typography, BlueMap-compatible `#map:x:y:z:...` URL hash sync).
- [ ] **Decoupled engine adapter & plugin host (`window.KryeitMapUI`):**
  - Clean `MapEngineAdapter` separating UI chrome from WebGL2 internals.
  - Error-isolated plugin API: `registerMenuPage`, `registerControlBarItem`, `registerSetting` (auto-persisted), `registerMarkerProvider`, `registerStatusWidget`, `registerContextAction`, `registerShortcut`, and dynamic loading of external ES module/CSS extensions.
- [ ] **Built-in reference extensions:** Spectrum pipeline controls/diagnostics, URL hash sync, and right-click `/tp` & coordinate copy actions.

---

## Milestone 3 — Dynamic Voxel Bodies (`KT1d`): Airships, Trains & Contraptions (Planned)

Full technical design: [docs/DYNAMIC_BODIES_ARCHITECTURE.md](DYNAMIC_BODIES_ARCHITECTURE.md).

Splits immutable content-addressed voxel geometry (`.kt1d`) from low-frequency (`0.5–1 Hz`) pose deltas over SSE with client-side buffered interpolation (cubic Hermite + quaternion `slerp`) and rotated WebGL2 shader transforms (preserving EDL outlines and GPU depth picking automatically):

- [ ] **Phase 3A — Create Aeronautics / Sable Sublevels (Airships & Vehicles):**
  - Disk-driven extraction from `world/sublevels/` (`*.slvlr` / `*.slvls`) into content-addressed `.kt1d`.
  - 6-DOF rigid-body pose streaming (`pos`, `quat`, `vel`, `angVel`) at `0.5–1 Hz` with persisted last-known poses so parked/unloaded ships stay visible.
- [ ] **Phase 3B — Create Trains & Steam 'n' Rails:**
  - Carriage geometry + Copycat material extraction from `world/data/create_tracks.dat`.
  - Track-constrained dual-bogey motion (`bogeyA`, `bogeyB`, `speed`), Steam 'n' Rails extended bogey spans, track overlays, and live train signals as a UI plugin.
- [ ] **Phase 3C — World-Space Create Contraptions (Windmills, Elevators, Gantries, Bearings):**
  - Entity NBT extraction from `world/entities/*.mca` (`controlled_contraption`, `stationary_contraption`, `gantry_contraption`) with minimum block-count filtering (e.g. `>= 16` blocks) to ignore tiny decorative doors/farms.
  - 1-DOF parametric motion (`angle = angle0 + omega * dt` for continuous bearings/windmills with zero ongoing pose traffic; scalar offset + bounds for gantries/pistons).

---

## Milestone 4 — Live Server Feeds, Multi-Dimension & Production Cutover (Planned)

- [ ] **Incremental disk-watching packer daemon:** Watch `.mca` region mtimes off-tick (zero impact on the running Minecraft server) and incrementally repack changed regions + emit `region_updated` SSE events.
- [ ] **Lightweight outgoing live feeds (UI plugins):**
  - Live player positions & follow-player support.
  - GriefDefender claim polygons & inspection popups.
  - Telepost network, shops / Stock Market overlays, and world-border sync.
- [ ] **Multi-dimension support:** Nether (with configurable roof/height slice) and End dimensions alongside Overworld in the `Maps` switcher.
- [ ] **100% Off-main-thread WebGL2 (`OffscreenCanvas`):** Optional migration of the WebGL2 render loop and dynamic body interpolation into a dedicated render worker.
- [ ] **Side-by-side production deployment:** Reverse-proxy/CDN deployment templates (eliminating OverlayFS lowerdir staleness and 200+ GB storage-box pressure) for parallel admin verification before retiring BlueMap.
