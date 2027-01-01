## Summary

- What does this PR change and why?

## Area

- [ ] Rust packer / cave culling / biome extraction (`KT1r` / `KT1f` / `KT1b`)
- [ ] Rust HTTP / SSE / local asset & marker server
- [ ] WebGL2 worker renderer / meshing / transparency / CTM
- [ ] Extensible BlueMap-based UI / plugins
- [ ] Docs / CI / tooling

## Verification

- [ ] `cargo fmt --check` passes
- [ ] `RUSTFLAGS="-D warnings" cargo clippy --all-targets` passes
- [ ] `cargo test` passes without requiring private/local world files
- [ ] UI / WebGL2 checks pass with 0 console/WebGL errors and no main-thread long-task regressions
- [ ] Verified no secrets, hardcoded local paths, `.mca` files, or `.jar` files are committed
- [ ] Updated `THIRD_PARTY_NOTICES.md` if applicable
