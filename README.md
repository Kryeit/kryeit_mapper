# kryeit_mapper

A high-performance, non-main-thread-blocking 3D Minecraft Overworld map pipeline built for modded NeoForge 1.21.1 servers (designed for [Kryeit](https://github.com/Kryeit)):

- **Rust Backend (`KT1r` / `KT1f` / `KT1b`):** Multi-threaded Anvil `.mca` region packer with configurable Overworld cave culling, per-biome grass/foliage/water tinting across vanilla + custom datapack/mod biomes, local modpack asset indexing (including recursive `META-INF/jarjar` extraction, `neoforge:obj`, `neoforge:composite`, and Copycats), BlueMap `world.conf` marker parsing, and an HTTP + SSE live-update server.
- **Custom WebGL2 Worker Renderer (Zero Three.js):** Packed-quad WebGL2 rendering inspired by **Kryeit Spectrum**, offloading decoding, meshing, connected textures (CTM), and asset processing off the UI main thread while streaming full-detail (`KT1r`) near regions and low-detail (`KT1f`) far regions.
- **Extensible BlueMap-Familiar UI:** Familiar control bar, compass, slide-out menu, markers, coordinate bar, and URL-hash navigation directly based on [BlueMap](https://github.com/BlueMap-Minecraft/BlueMap)'s MIT-licensed webapp UI (with attribution), decoupled via a `MapEngineAdapter` and plugin/extension API (`window.KryeitMapUI`).

> **Status:** Initial repository scaffold. Core Rust backend, WebGL2 worker engine, and extensible UI modules are being migrated in from local prototyping.

## Quick Start (Once Code Lands)

1. Copy `config.example.toml` to `config.toml` (git-ignored) and point it at your local Minecraft world, mods directory, client JAR, and optional `world.conf` markers file, or pass CLI flags / `KRYEIT_MAPPER_*` environment variables.
2. Build & run unit tests (no live world or mod JARs required):
   ```bash
   cargo test
   ```
3. Pack sample or full regions and serve locally:
   ```bash
   cargo run --release -- pack-and-serve --world /path/to/world --mods /path/to/mods --vanilla-jar /path/to/minecraft-1.21.1-client.jar
   ```

## Documentation & Attribution

- Release roadmap (Phase 1 server deployment through dynamic contraption rendering): [docs/ROADMAP.md](docs/ROADMAP.md)
- Architecture & format overview: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- Dynamic voxel bodies (`KT1d`) design (Aeronautics/Sable sublevels, Create trains & contraptions): [docs/DYNAMIC_BODIES_ARCHITECTURE.md](docs/DYNAMIC_BODIES_ARCHITECTURE.md)
- Contributing & PR guidelines: [CONTRIBUTING.md](CONTRIBUTING.md)
- License: [MIT](LICENSE)
- Third-party attributions (BlueMap / BlueColored, Quicksand OFL, & Kryeit Spectrum): [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
