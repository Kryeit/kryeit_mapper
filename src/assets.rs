use std::collections::{BTreeSet, HashMap};
use std::fs::{self, File};
use std::io::{Cursor, Read, Seek};
use std::path::{Path, PathBuf};

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;
use zip::ZipArchive;

use crate::biome::matching_overlay_dirs;

pub const MC_1_21_1_RESOURCE_PACK_FORMAT: i64 = 34;

#[derive(Debug, Error)]
pub enum AssetError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("ZIP error: {0}")]
    Zip(#[from] zip::result::ZipError),
}

#[derive(Debug, Clone)]
pub struct AssetEntry {
    pub bytes: Vec<u8>,
    pub content_type: &'static str,
    pub is_binary: bool,
    pub source: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AssetMetrics {
    pub total_jars: usize,
    pub nested_jars: usize,
    pub namespaces: usize,
    pub total_assets: usize,
    pub obj_models: usize,
    pub composite_models: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchAssetItem {
    pub encoding: &'static str,
    pub content_type: &'static str,
    pub data: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CtSheetEntry {
    /// Plain block texture id matched by models (e.g. "create:block/brass_casing" or "create:block/vault/vault_front_small").
    pub name: String,
    /// Connected texture sheet id in AssetStore (e.g. "create:block/brass_casing_connected").
    pub sheet: String,
    /// Create CTType kind: "O" (8x8/47), "R" (4x4/16), "M" (2-wide vault/4x4), "L" (3-wide vault/4x4),
    /// "H" (2x2 horiz), "K" (2x2 horiz kryppers), "V" (2x2 vert), "P" (2x2 vert kryppers).
    pub kind: String,
    /// Whether this CTM sheet also applies to non-full-cube faces (panes, windows, tanks, girders, boilers).
    pub part: bool,
    /// Sheet pixel width (from PNG IHDR).
    pub width: u32,
    /// Sheet pixel height (from PNG IHDR).
    pub height: u32,
}

#[derive(Debug, Clone)]
pub struct AssetStore {
    assets: HashMap<String, (u32, String, AssetEntry)>,
    pub metrics: AssetMetrics,
    pub loaded_sources: Vec<String>,
}

impl Default for AssetStore {
    fn default() -> Self {
        Self::empty()
    }
}

impl AssetStore {
    pub fn empty() -> Self {
        Self {
            assets: HashMap::new(),
            metrics: AssetMetrics::default(),
            loaded_sources: Vec::new(),
        }
    }

    pub fn load(
        vanilla_jar: Option<&Path>,
        mods_dir: Option<&Path>,
        datapacks_dir: Option<&Path>,
    ) -> Result<Self, AssetError> {
        let mut store = Self::empty();

        // Layer 1: Vanilla client JAR (priority 0)
        if let Some(vpath) = vanilla_jar.filter(|p| p.exists()) {
            let file = File::open(vpath)?;
            let mut archive = ZipArchive::new(file)?;
            let src_name = vpath
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("minecraft-client.jar")
                .to_string();
            store.metrics.total_jars += 1;
            store.collect_zip_assets(&mut archive, 0, &src_name)?;
            store.loaded_sources.push(src_name);
        }

        // Layer 2: Active mods/*.jar + recursive nested META-INF/jarjar/*.jar & META-INF/jars/*.jar
        if let Some(mdir) = mods_dir.filter(|p| p.is_dir()) {
            let mut mod_paths: Vec<PathBuf> = fs::read_dir(mdir)?
                .filter_map(|e| e.ok().map(|de| de.path()))
                .filter(|p| {
                    if !p.is_file() {
                        return false;
                    }
                    let Some(name) = p.file_name().and_then(|s| s.to_str()) else {
                        return false;
                    };
                    !name.starts_with('.')
                        && name.ends_with(".jar")
                        && !name.ends_with(".jar.disabled")
                        && !name.ends_with(".dis")
                })
                .collect();
            mod_paths.sort();

            for mpath in mod_paths {
                let name = mpath
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("mod.jar")
                    .to_string();
                let prio = mod_asset_priority(&name);
                let bytes = fs::read(&mpath)?;
                store.load_jar_bytes_recursive(&bytes, prio, &name, false)?;
            }
        }

        // Layer 3: world/datapacks/* resource overrides if present (priority 100+)
        if let Some(ddir) = datapacks_dir.filter(|p| p.is_dir()) {
            let mut dp_paths: Vec<PathBuf> = fs::read_dir(ddir)?
                .filter_map(|e| e.ok().map(|de| de.path()))
                .filter(|p| {
                    let Some(name) = p.file_name().and_then(|s| s.to_str()) else {
                        return false;
                    };
                    if name.starts_with('.')
                        || name.ends_with(".disabled")
                        || name.ends_with(".old")
                        || name.ends_with(".bak")
                    {
                        return false;
                    }
                    p.is_dir() || name.ends_with(".zip")
                })
                .collect();
            dp_paths.sort();

            for (idx, dpath) in dp_paths.into_iter().enumerate() {
                let prio = 100 + idx as u32;
                let name = dpath
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("datapack")
                    .to_string();
                if dpath.is_dir() {
                    store.collect_dir_assets(&dpath, prio, &name)?;
                    store.loaded_sources.push(name);
                } else if let Ok(file) = File::open(&dpath) {
                    if let Ok(mut archive) = ZipArchive::new(file) {
                        store.collect_zip_assets(&mut archive, prio, &name)?;
                        store.loaded_sources.push(name);
                    }
                }
            }
        }

        store.recompute_metrics();
        Ok(store)
    }

    /// Normalize a requested asset path (`assets/<ns>/...`, `/assets/<ns>/...`, or `<ns>/...`)
    /// into canonical `"assets/<ns>/..."` form. Rejects traversal segments (`..`).
    pub fn normalize_asset_path(rel_path: &str) -> Option<String> {
        let no_query = rel_path.split('?').next().unwrap_or(rel_path);
        let replaced = no_query.replace('\\', "/");
        let trimmed = replaced.trim_start_matches('/');
        if trimmed.is_empty() || trimmed.contains('\0') {
            return None;
        }
        let mut parts: Vec<&str> = Vec::new();
        for seg in trimmed.split('/') {
            if seg.is_empty() || seg == "." {
                continue;
            }
            if seg == ".." {
                return None;
            }
            parts.push(seg);
        }
        if parts.is_empty() {
            return None;
        }
        if parts[0] == "assets" {
            if parts.len() < 3 {
                return None;
            }
            Some(parts.join("/"))
        } else {
            if parts.len() < 2 {
                return None;
            }
            Some(format!("assets/{}", parts.join("/")))
        }
    }

    pub fn get(&self, rel_path: &str) -> Option<&AssetEntry> {
        let norm = Self::normalize_asset_path(rel_path)?;
        self.assets.get(&norm).map(|(_, _, entry)| entry)
    }

    pub fn contains(&self, rel_path: &str) -> bool {
        self.get(rel_path).is_some()
    }

    pub fn batch_lookup(&self, paths: &[String]) -> HashMap<String, BatchAssetItem> {
        let mut out = HashMap::with_capacity(paths.len());
        for raw_path in paths {
            let Some(entry) = self.get(raw_path) else {
                continue;
            };
            let item = if entry.is_binary {
                BatchAssetItem {
                    encoding: "base64",
                    content_type: entry.content_type,
                    data: BASE64_STANDARD.encode(&entry.bytes),
                }
            } else {
                BatchAssetItem {
                    encoding: "utf8",
                    content_type: entry.content_type,
                    data: String::from_utf8_lossy(&entry.bytes).into_owned(),
                }
            };
            out.insert(raw_path.clone(), item);
        }
        out
    }

    pub fn namespaces(&self) -> BTreeSet<String> {
        let mut ns = BTreeSet::new();
        for path in self.assets.keys() {
            if let Some(rest) = path.strip_prefix("assets/") {
                if let Some((namespace, _)) = rest.split_once('/') {
                    ns.insert(namespace.to_string());
                }
            }
        }
        ns
    }

    /// Automatically discover all local Create / Create Deco / Steam 'n' Rails / Create Crafts & Additions
    /// connected texture sheets (`*_connected.png`, `vault_*_medium.png`, `vault_*_large.png`) directly
    /// from the indexed local AssetStore PNGs (reading PNG IHDR width/height in O(1) per entry).
    pub fn build_ct_index(&self) -> Vec<CtSheetEntry> {
        let mut entries = Vec::new();
        let mut paths: Vec<&String> = self.assets.keys().collect();
        paths.sort();

        for path in paths {
            let Some(rest) = path.strip_prefix("assets/") else {
                continue;
            };
            let Some((ns, after_ns)) = rest.split_once('/') else {
                continue;
            };
            let Some(tex_rel) = after_ns.strip_prefix("textures/") else {
                continue;
            };
            let Some(tex_no_ext) = tex_rel.strip_suffix(".png") else {
                continue;
            };
            if !tex_no_ext.starts_with("block/") {
                continue;
            }
            let Some((_, _, asset)) = self.assets.get(path) else {
                continue;
            };
            let Some((w, h)) = png_ihdr_dimensions(&asset.bytes) else {
                continue;
            };
            if w < 32 || h < 32 || w != h {
                continue;
            }

            let sheet_id = format!("{ns}:{tex_no_ext}");

            // Case 1: Multiblock vaults & shipping containers (*_medium -> M, *_large -> L)
            if let Some(stem) = tex_no_ext.strip_suffix("_medium") {
                if stem.contains("vault_") && w == 64 {
                    let plain = format!("{ns}:{stem}_small");
                    entries.push(CtSheetEntry {
                        name: plain,
                        sheet: sheet_id,
                        kind: "M".to_string(),
                        part: false,
                        width: w,
                        height: h,
                    });
                    continue;
                }
            }
            if let Some(stem) = tex_no_ext.strip_suffix("_large") {
                if stem.contains("vault_") && w == 64 {
                    let plain = format!("{ns}:{stem}_small");
                    entries.push(CtSheetEntry {
                        name: plain,
                        sheet: sheet_id,
                        kind: "L".to_string(),
                        part: false,
                        width: w,
                        height: h,
                    });
                    continue;
                }
            }

            // Case 2: Standard *_connected.png sheets
            let Some(base_rel) = tex_no_ext.strip_suffix("_connected") else {
                continue;
            };
            // pipes_connected is a custom fluid pipe atlas, not a regular CTM sheet
            if base_rel.ends_with("/pipes") || base_rel.ends_with("_pipes") {
                continue;
            }

            let lower = base_rel.to_ascii_lowercase();
            let (kind, part) = if w >= 128 {
                let p = lower.contains("framed_glass")
                    || lower.contains("window")
                    || lower.contains("catwalk")
                    || lower.contains("copycat");
                ("O", p)
            } else if w == 64 {
                let p = lower.contains("fluid_tank")
                    || lower.contains("fuel_tank")
                    || lower.contains("window")
                    || lower.contains("accumulator");
                ("R", p)
            } else {
                // w == 32 (2x2 CTM)
                let k = if lower.contains("horizontal_framed_glass")
                    || lower.ends_with("_layered")
                    || lower.contains("plate_metal")
                {
                    "K"
                } else if lower.ends_with("boiler_side")
                    || lower.ends_with("tank_side")
                    || lower.ends_with("riveted_pillar_side")
                {
                    "P"
                } else if lower.contains("scaffold")
                    || lower.contains("tunnel_top")
                    || lower.contains("crafter_side")
                    || lower.contains("encased_cogwheel_side")
                {
                    "H"
                } else {
                    "V"
                };
                let p = lower.contains("window")
                    || lower.contains("framed_glass")
                    || lower.contains("boiler_side")
                    || lower.contains("tank_side")
                    || lower.contains("girder_pole")
                    || lower.contains("scaffold")
                    || lower.contains("encased_cogwheel");
                (k, p)
            };

            entries.push(CtSheetEntry {
                name: format!("{ns}:{base_rel}"),
                sheet: sheet_id,
                kind: kind.to_string(),
                part,
                width: w,
                height: h,
            });
        }

        entries
    }

    fn load_jar_bytes_recursive(
        &mut self,
        jar_bytes: &[u8],
        prio: u32,
        src_name: &str,
        is_nested: bool,
    ) -> Result<(), AssetError> {
        let mut archive = match ZipArchive::new(Cursor::new(jar_bytes)) {
            Ok(a) => a,
            Err(_) => return Ok(()),
        };

        self.metrics.total_jars += 1;
        if is_nested {
            self.metrics.nested_jars += 1;
        }

        self.collect_zip_assets(&mut archive, prio, src_name)?;
        self.loaded_sources.push(src_name.to_string());

        let mut nested_names: Vec<String> = (0..archive.len())
            .filter_map(|i| {
                let f = archive.by_index(i).ok()?;
                let n = f.name().to_string();
                if (n.starts_with("META-INF/jarjar/") || n.starts_with("META-INF/jars/"))
                    && n.ends_with(".jar")
                {
                    Some(n)
                } else {
                    None
                }
            })
            .collect();
        nested_names.sort();

        for nested_path in nested_names {
            if let Some(nested_bytes) = read_zip_entry(&mut archive, &nested_path) {
                let nested_label = format!("{src_name}!{nested_path}");
                let nested_file = Path::new(&nested_path)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or(&nested_path);
                let nested_prio = mod_asset_priority(nested_file).max(prio);
                self.load_jar_bytes_recursive(&nested_bytes, nested_prio, &nested_label, true)?;
            }
        }
        Ok(())
    }

    fn insert_asset(&mut self, norm_path: String, prio: u32, src: &str, bytes: Vec<u8>) {
        let Some((content_type, is_binary)) = classify_asset_path(&norm_path) else {
            return;
        };
        let replace = match self.assets.get(&norm_path) {
            Some((existing_prio, existing_src, _)) => {
                prio > *existing_prio || (prio == *existing_prio && src >= existing_src.as_str())
            }
            None => true,
        };
        if replace {
            let entry = AssetEntry {
                bytes,
                content_type,
                is_binary,
                source: src.to_string(),
            };
            self.assets
                .insert(norm_path, (prio, src.to_string(), entry));
        }
    }

    fn collect_zip_assets<R: Read + Seek>(
        &mut self,
        archive: &mut ZipArchive<R>,
        prio: u32,
        src_name: &str,
    ) -> Result<(), AssetError> {
        let overlay_dirs = read_zip_entry(archive, "pack.mcmeta")
            .map(|b| matching_overlay_dirs(&b, MC_1_21_1_RESOURCE_PACK_FORMAT))
            .unwrap_or_default();

        let mut prefixes = Vec::with_capacity(1 + overlay_dirs.len());
        prefixes.push((0usize, String::new()));
        for (idx, d) in overlay_dirs.into_iter().enumerate() {
            prefixes.push((idx + 1, format!("{d}/")));
        }

        let candidate_names: Vec<String> = (0..archive.len())
            .filter_map(|i| {
                let f = archive.by_index(i).ok()?;
                if f.is_dir() {
                    return None;
                }
                let n = f.name().to_string();
                if n.contains("assets/")
                    && !n.contains("/sounds/")
                    && classify_asset_path(&n).is_some()
                {
                    Some(n)
                } else {
                    None
                }
            })
            .collect();

        for (order_idx, prefix) in prefixes {
            let mut matched: Vec<(String, String)> = candidate_names
                .iter()
                .filter_map(|n| parse_asset_rel_path(n, &prefix).map(|norm| (norm, n.clone())))
                .collect();
            matched.sort();
            let effective_src = format!("{src_name}#{order_idx:03}");
            for (norm_path, entry_name) in matched {
                if let Some(bytes) = read_zip_entry(archive, &entry_name) {
                    self.insert_asset(norm_path, prio, &effective_src, bytes);
                }
            }
        }
        Ok(())
    }

    fn collect_dir_assets(
        &mut self,
        root: &Path,
        prio: u32,
        src_name: &str,
    ) -> Result<(), AssetError> {
        let mcmeta_path = root.join("pack.mcmeta");
        let overlay_dirs = if mcmeta_path.is_file() {
            fs::read(&mcmeta_path)
                .map(|b| matching_overlay_dirs(&b, MC_1_21_1_RESOURCE_PACK_FORMAT))
                .unwrap_or_default()
        } else {
            Vec::new()
        };

        let mut roots: Vec<(usize, PathBuf)> = vec![(0, root.to_path_buf())];
        for (idx, d) in overlay_dirs.into_iter().enumerate() {
            let p = root.join(d);
            if p.is_dir() {
                roots.push((idx + 1, p));
            }
        }

        for (order_idx, base) in roots {
            let assets_dir = base.join("assets");
            if !assets_dir.is_dir() {
                continue;
            }
            let effective_src = format!("{src_name}#{order_idx:03}");
            let mut files = Vec::new();
            walk_asset_files(&base, &assets_dir, &mut files)?;
            files.sort();
            for (norm_path, full_path) in files {
                if let Ok(bytes) = fs::read(&full_path) {
                    self.insert_asset(norm_path, prio, &effective_src, bytes);
                }
            }
        }
        Ok(())
    }

    fn recompute_metrics(&mut self) {
        let mut ns = BTreeSet::new();
        let mut obj_models = 0usize;
        let mut composite_models = 0usize;

        for (path, (_, _, entry)) in &self.assets {
            if let Some(rest) = path.strip_prefix("assets/") {
                if let Some((namespace, after_ns)) = rest.split_once('/') {
                    ns.insert(namespace.to_string());
                    if after_ns.starts_with("models/") && after_ns.ends_with(".json") {
                        if let Ok(val) = serde_json::from_slice::<Value>(&entry.bytes) {
                            match val.get("loader").and_then(|v| v.as_str()) {
                                Some("neoforge:obj") => obj_models += 1,
                                Some("neoforge:composite") => composite_models += 1,
                                _ => {}
                            }
                        }
                    }
                }
            }
        }

        self.metrics.namespaces = ns.len();
        self.metrics.total_assets = self.assets.len();
        self.metrics.obj_models = obj_models;
        self.metrics.composite_models = composite_models;
    }
}

pub fn mod_asset_priority(filename: &str) -> u32 {
    let lower = filename.to_ascii_lowercase();
    if lower.starts_with("kryeit") || lower.contains("kryeit_") {
        50
    } else {
        10
    }
}

fn classify_asset_path(path: &str) -> Option<(&'static str, bool)> {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".png.mcmeta") || lower.ends_with(".json") {
        Some(("application/json; charset=utf-8", false))
    } else if lower.ends_with(".png") {
        Some(("image/png", true))
    } else if lower.ends_with(".obj") || lower.ends_with(".mtl") {
        Some(("text/plain; charset=utf-8", false))
    } else {
        None
    }
}

/// Extract normalized `"assets/<ns>/<cat>/<rest>"` if `entry_path` matches
/// `<prefix>assets/<ns>/{blockstates,models,textures}/...` (skipping `sounds/`).
fn parse_asset_rel_path(entry_path: &str, prefix: &str) -> Option<String> {
    let rest = entry_path.strip_prefix(prefix)?;
    let after_assets = rest.strip_prefix("assets/")?;
    let (ns, after_ns) = after_assets.split_once('/')?;
    if ns.is_empty() || ns.contains("..") {
        return None;
    }
    let (category, rel) = after_ns.split_once('/')?;
    if !matches!(category, "blockstates" | "models" | "textures") || rel.is_empty() {
        return None;
    }
    if rel.contains("..") || rel.contains('\\') {
        return None;
    }
    classify_asset_path(rel)?;
    Some(format!("assets/{ns}/{category}/{rel}"))
}

fn walk_asset_files(
    pack_root: &Path,
    cur: &Path,
    out: &mut Vec<(String, PathBuf)>,
) -> Result<(), AssetError> {
    let mut entries: Vec<PathBuf> = fs::read_dir(cur)?
        .filter_map(|e| e.ok().map(|d| d.path()))
        .collect();
    entries.sort();
    for p in entries {
        if p.is_dir() {
            if p.file_name().and_then(|s| s.to_str()) == Some("sounds") {
                continue;
            }
            walk_asset_files(pack_root, &p, out)?;
        } else if p.is_file() {
            if let Ok(rel) = p.strip_prefix(pack_root) {
                let rel_str = rel.to_string_lossy().replace('\\', "/");
                if let Some(norm) = parse_asset_rel_path(&rel_str, "") {
                    out.push((norm, p));
                }
            }
        }
    }
    Ok(())
}

fn png_ihdr_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 24 || &bytes[0..8] != b"\x89PNG\r\n\x1a\n" || &bytes[12..16] != b"IHDR" {
        return None;
    }
    let w = u32::from_be_bytes(bytes[16..20].try_into().ok()?);
    let h = u32::from_be_bytes(bytes[20..24].try_into().ok()?);
    Some((w, h))
}

fn read_zip_entry<R: Read + Seek>(archive: &mut ZipArchive<R>, name: &str) -> Option<Vec<u8>> {
    let mut entry = archive.by_name(name).ok()?;
    let mut buf = Vec::with_capacity(entry.size() as usize);
    entry.read_to_end(&mut buf).ok()?;
    Some(buf)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn test_normalize_asset_path_and_traversal_protection() {
        assert_eq!(
            AssetStore::normalize_asset_path("assets/minecraft/blockstates/stone.json").as_deref(),
            Some("assets/minecraft/blockstates/stone.json")
        );
        assert_eq!(
            AssetStore::normalize_asset_path("/minecraft/models/block/stone.json?v=12").as_deref(),
            Some("assets/minecraft/models/block/stone.json")
        );
        assert_eq!(
            AssetStore::normalize_asset_path("create/models/block/blaze_burner/block.json")
                .as_deref(),
            Some("assets/create/models/block/blaze_burner/block.json")
        );
        assert_eq!(
            AssetStore::normalize_asset_path("assets/minecraft/../../etc/passwd"),
            None
        );
        assert_eq!(AssetStore::normalize_asset_path("../secret"), None);
    }

    #[test]
    fn test_resource_overlay_format_34_selection() {
        let mcmeta = serde_json::to_vec(&json!({
            "pack": { "pack_format": 34 },
            "overlays": {
                "entries": [
                    { "formats": 34, "directory": "res_1_21_1" },
                    { "formats": [32, 34], "directory": "res_range" },
                    { "formats": { "min_inclusive": 34, "max_inclusive": 46 }, "directory": "res_obj" },
                    { "formats": [42, 46], "directory": "res_future_skip" },
                    { "min_format": 30, "max_format": 34, "directory": "res_minmax" }
                ]
            }
        }))
        .unwrap();

        let dirs = matching_overlay_dirs(&mcmeta, MC_1_21_1_RESOURCE_PACK_FORMAT);
        assert_eq!(
            dirs,
            vec!["res_1_21_1", "res_range", "res_obj", "res_minmax"]
        );
    }

    #[test]
    #[ignore = "requires local KRYEIT_MAPPER_VANILLA_JAR, KRYEIT_MAPPER_MODS, and KRYEIT_MAPPER_WORLD"]
    fn test_real_asset_store_jarjar_obj_composite_copycats_and_vanilla() {
        let (Some(vanilla), Some(mods), Some(world)) = (
            std::env::var_os("KRYEIT_MAPPER_VANILLA_JAR"),
            std::env::var_os("KRYEIT_MAPPER_MODS"),
            std::env::var_os("KRYEIT_MAPPER_WORLD"),
        ) else {
            return;
        };
        let vanilla = PathBuf::from(vanilla);
        let mods = PathBuf::from(mods);
        let dps = PathBuf::from(world).join("datapacks");
        if !vanilla.exists() || !mods.exists() {
            return;
        }

        let store = AssetStore::load(Some(&vanilla), Some(&mods), Some(&dps))
            .expect("load real AssetStore");

        assert!(
            store.metrics.total_jars >= 150,
            "expected >= 150 jars, got {}",
            store.metrics.total_jars
        );
        assert!(
            store.metrics.nested_jars >= 100,
            "expected >= 100 nested jarjar/jars, got {}",
            store.metrics.nested_jars
        );
        assert!(
            store.metrics.obj_models >= 100,
            "expected neoforge:obj models"
        );
        assert!(
            store.metrics.composite_models >= 7,
            "expected neoforge:composite models"
        );
        assert!(store.metrics.total_assets > 5000);

        let ns = store.namespaces();
        // Nested jarjar namespaces: aeronautics, offroad, simulated
        assert!(ns.contains("aeronautics"), "missing aeronautics namespace");
        assert!(ns.contains("offroad"), "missing offroad namespace");
        assert!(ns.contains("simulated"), "missing simulated namespace");
        assert!(ns.contains("copycats"), "missing copycats namespace");
        assert!(ns.contains("create"), "missing create namespace");
        assert!(ns.contains("minecraft"), "missing minecraft namespace");

        // Vanilla fallback assets
        assert!(store.contains("assets/minecraft/blockstates/stone.json"));
        assert!(store.contains("minecraft/textures/colormap/grass.png"));
        assert!(store.contains("assets/minecraft/textures/block/oak_planks.png"));

        // neoforge:obj model + .obj/.mtl
        let obj_model = store
            .get("assets/create/models/block/blaze_burner/block.json")
            .expect("blaze_burner obj model");
        let obj_json: Value = serde_json::from_slice(&obj_model.bytes).unwrap();
        assert_eq!(
            obj_json.get("loader").and_then(|v| v.as_str()),
            Some("neoforge:obj")
        );
        assert!(store.contains("assets/create/models/block/blaze_burner/blaze_cage.obj"));

        // neoforge:composite model
        let comp_model = store
            .get("assets/create/models/block/display_link/block.json")
            .expect("display_link composite model");
        let comp_json: Value = serde_json::from_slice(&comp_model.bytes).unwrap();
        assert_eq!(
            comp_json.get("loader").and_then(|v| v.as_str()),
            Some("neoforge:composite")
        );

        // Copycats & nested jarjar assets
        assert!(store.contains("assets/copycats/blockstates/copycat_slab.json"));
        assert!(store.contains("assets/aeronautics/blockstates/propeller_bearing.json"));
        assert!(store.contains("assets/offroad/blockstates/wheel_mount.json"));

        // Batch lookup: both assets/... and <ns>/... plus missing path cleanly omitted
        let batch = store.batch_lookup(&[
            "assets/minecraft/blockstates/stone.json".to_string(),
            "minecraft/textures/block/stone.png".to_string(),
            "assets/nonexistent/blockstates/missing.json".to_string(),
        ]);
        assert_eq!(batch.len(), 2);
        assert_eq!(
            batch["assets/minecraft/blockstates/stone.json"].encoding,
            "utf8"
        );
        assert_eq!(
            batch["minecraft/textures/block/stone.png"].encoding,
            "base64"
        );
        assert!(!batch["minecraft/textures/block/stone.png"].data.is_empty());

        // Connected texture manifest auto-discovery from local mods
        let ct = store.build_ct_index();
        assert!(
            ct.len() >= 100,
            "expected >= 100 local CTM sheets, got {}",
            ct.len()
        );
        let find_ct = |name: &str, kind: &str| ct.iter().find(|e| e.name == name && e.kind == kind);
        assert!(find_ct("create:block/brass_casing", "O").is_some());
        assert!(find_ct("create:block/andesite_casing", "O").is_some());
        assert!(find_ct("create:block/palettes/framed_glass", "O").is_some());
        assert!(find_ct("create:block/fluid_tank", "R").is_some());
        assert!(find_ct("create:block/vault/vault_front_small", "M").is_some());
        assert!(find_ct("create:block/vault/vault_front_small", "L").is_some());
        assert!(find_ct("create:block/palettes/oak_window", "V").is_some());
        assert!(find_ct("create:block/palettes/horizontal_framed_glass", "K").is_some());
    }
}
