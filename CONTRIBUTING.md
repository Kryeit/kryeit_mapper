# Contributing to kryeit_mapper

PRs from the Kryeit Spectrum team and community contributors are very welcome!

## Development Principles

1. **No Three.js:** Keep the 3D viewport on the custom WebGL2 packed-quad worker pipeline.
2. **Keep the Main Thread Free:** Heavy binary decoding, chunk meshing, connected-texture resolution, and asset/atlas work belong in Web Workers (or Rust background threads), never blocking UI input or animation frames.
3. **Extensible UI:** New overlays, panels, status chips, and context actions should plug into the UI extension API (`web/ui/extension-api.js`) rather than tightly coupling to renderer internals.
4. **Strict Data & Secret Hygiene:** Never commit Minecraft `.mca` world files, Mojang/mod `.jar` files, `config.toml`, server IPs/SSH keys, passwords, or private system cards.

## Local Workflow

1. Fork or branch from `main`:
   ```bash
   git checkout -b feat/your-change
   ```
2. Keep tests portable:
   - Default `cargo test` must pass using self-contained synthetic fixtures (no local server dump required).
   - Integration tests that exercise a full local Kryeit world/modpack should be marked `#[ignore]` or gated behind environment variables (e.g. `KRYEIT_MAPPER_TEST_WORLD`).
3. Run checks before opening a PR:
   ```bash
   cargo fmt --check
   RUSTFLAGS="-D warnings" cargo clippy --all-targets
   cargo test
   ```
4. If you borrow or adapt third-party UI or format code, ensure license compatibility with MIT and update [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
