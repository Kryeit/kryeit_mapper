# kryeit_mapper Architecture Overview

`kryeit_mapper` replaces heavy server-side pre-meshed tile pyramids (which can exceed 200 GB for large ±25,500-block Overworlds) with compact packed region files (`KT1r` / `KT1f` / `KT1b`) streamed to a custom, non-main-thread-blocking WebGL2 worker engine paired with an extensible BlueMap-familiar UI.

## Storage & Performance Motivation

- Pre-meshed 3D tile pyramids scale poorly on storage-constrained hosts and slow random-I/O remote mounts (such as SSHFS storage boxes), and suffer from atlas/cache invalidation bugs across overlay filesystems.
- Packing raw surface/skylight-visible block palettes per 512×512 Anvil region compresses a full Overworld region to ~600 KB (~6–7 GB total for 10,000+ regions — roughly **30× smaller**) and packs in ~180 ms/region in parallel Rust.

## Pipeline Overview

1. **Rust Region Packer (`src/packer.rs`, `src/cull.rs`, `src/biome.rs`):**
   - Reads Anvil `.mca` region files directly in parallel.
   - Applies configurable Overworld cave culling (skylight + Y-height / ocean-floor rules) while preserving underwater/waterlogged surface continuity.
   - Puts assembled Create contraptions from `<dimension>/entities/*.mca` back into the region as still blocks (windmills, bearings, pistons, pulleys, elevators, gantries; not trains or minecart contraptions). Only air and water are filled.
   - Resolves biome grass, foliage, and water colors from vanilla + modded + datapack `worldgen/biome/*.json` definitions.
   - Emits three compact files per region:
     - `KT1r`: Full-detail packed surface/visible blocks and Copycat/block-entity overrides.
     - `KT1f`: Low-resolution far-LOD overview for distant streaming.
     - `KT1b`: Per-column/section biome color indices.
2. **Rust Local Asset, Marker & SSE Server (`src/assets.rs`, `src/markers.rs`, `src/server.rs`):**
   - Indexes vanilla client assets and all server/client mod JARs locally (recursively unpacking nested `META-INF/jarjar/*.jar` and `META-INF/jars/*.jar`, handling `neoforge:obj` and flattening `neoforge:composite` models).
   - Serves packed regions lazily from disk with bounded caching, parses BlueMap `world.conf` marker sets, and pushes real-time `region_updated` events over SSE.
3. **Zero-Three.js WebGL2 Worker Renderer (`web/webgl-renderer.js`, `web/workers/`):**
   - Offloads asset decoding, texture atlas building, `KT1r`/`KT1f`/`KT1b` unpacking, waterlogging/transparency face culling, Create connected-texture (CTM) evaluation, and quad meshing to dedicated Web Workers.
   - Fetches every tile file once (`web/tile-files.js`) and hands it to whichever worker needs it. Far views are fetched ahead, full regions nearest first.
   - Tile addresses carry the region's version and pack time (`?v=<version>-<updatedAtMs>`). The server lets browsers keep the current one (`immutable`) and answers any other address with `no-cache`, so a repacked region is always fetched again.
   - Streams `KT1r` around the camera and `KT1f` for the surrounding horizon so GPU memory and draw calls stay bounded across 10,000+ regions.
4. **Extensible BlueMap-Based UI (`web/ui/`):**
   - Mirrors BlueMap's familiar UX (MIT-attributed) through a decoupled `MapEngineAdapter` and `window.KryeitMapUI` plugin registry for drop-in panels, control-bar items, marker providers, settings, status widgets, and context-menu actions.

## Claims, Tracks & Trains

Server side in Rust (`/api/claims`, `/api/players`, `/api/tracks`, `/api/models`, `/api/trains`), drawn by `web/ui/extensions/live/` through `renderer.overlays`.

| Data | Source | Setting |
| --- | --- | --- |
| Claims, posts, border, players | BlueMap's `live/` marker files | `KRYEIT_MAPPER_BLUEMAP_LIVE`: a folder or an `http://` address |
| Tracks, stations, signals | `world/data/create_tracks.dat`, read only when the file changes | none, found in the world folder |
| Moving trains, models | `POST /api/live/{trains,models,tracks?d=}` with `Authorization: Bearer <key>` | `KRYEIT_MAPPER_LIVE_KEY`; without it posting is off |

- `create_tracks.dat` only changes when the world saves, so moving trains need the "Kryeit Trains" server mod (set its `url` to `http://host/api/live/`).
- Trains are boxes, and the walls of full-height claims rise when a claim is clicked.
- An overlay is an object with any of `tick(now)`, `scene(...)` (drawn with depth) and `paint(...)` (drawn last). One that throws is dropped, so it can't stop the map.
