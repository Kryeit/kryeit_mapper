use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File};
use std::io::{Cursor, Read, Seek};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;
use zip::ZipArchive;

pub const MC_1_21_1_DATA_PACK_FORMAT: i64 = 48;
pub const FALLBACK_GRASS_RGB: [u8; 3] = [0x8E, 0xB9, 0x71];
pub const FALLBACK_FOLIAGE_RGB: [u8; 3] = [0x71, 0xA7, 0x4D];
pub const FALLBACK_WATER_RGB: [u8; 3] = [0x3F, 0x76, 0xE4];

#[derive(Debug, Error)]
pub enum BiomeError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("ZIP error: {0}")]
    Zip(#[from] zip::result::ZipError),
    #[error("PNG error: {0}")]
    Png(#[from] png::DecodingError),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct BiomeColor {
    pub grass: [u8; 3],
    pub foliage: [u8; 3],
    pub water: [u8; 3],
}

impl Default for BiomeColor {
    fn default() -> Self {
        Self {
            grass: FALLBACK_GRASS_RGB,
            foliage: FALLBACK_FOLIAGE_RGB,
            water: FALLBACK_WATER_RGB,
        }
    }
}

#[derive(Debug, Clone)]
pub struct Colormap256 {
    pixels: Vec<[u8; 3]>,
}

impl Colormap256 {
    pub fn from_png_bytes(bytes: &[u8]) -> Result<Self, BiomeError> {
        let decoder = png::Decoder::new(Cursor::new(bytes));
        let mut reader = decoder.read_info()?;
        let mut buf = vec![0u8; reader.output_buffer_size().unwrap_or(256 * 256 * 4)];
        let info = reader.next_frame(&mut buf)?;
        let data = &buf[..info.buffer_size()];

        let w = info.width as usize;
        let h = info.height as usize;
        if w == 0 || h == 0 {
            return Ok(Self::solid(FALLBACK_GRASS_RGB));
        }

        let mut pixels = Vec::with_capacity(w * h);
        match info.color_type {
            png::ColorType::Rgb => {
                for px in data.as_chunks::<3>().0 {
                    pixels.push([px[0], px[1], px[2]]);
                }
            }
            png::ColorType::Rgba => {
                for px in data.as_chunks::<4>().0 {
                    pixels.push([px[0], px[1], px[2]]);
                }
            }
            png::ColorType::Grayscale => {
                for &g in data {
                    pixels.push([g, g, g]);
                }
            }
            png::ColorType::GrayscaleAlpha => {
                for px in data.as_chunks::<2>().0 {
                    pixels.push([px[0], px[0], px[0]]);
                }
            }
            png::ColorType::Indexed => {
                let pal = reader.info().palette.as_deref().unwrap_or(&[]);
                for &idx in data {
                    let off = (idx as usize) * 3;
                    if off + 2 < pal.len() {
                        pixels.push([pal[off], pal[off + 1], pal[off + 2]]);
                    } else {
                        pixels.push(FALLBACK_GRASS_RGB);
                    }
                }
            }
        }

        // Normalize to 256x256 if exact dimensions differ
        if w == 256 && h == 256 && pixels.len() >= 256 * 256 {
            pixels.truncate(256 * 256);
            return Ok(Self { pixels });
        }
        let mut grid = vec![FALLBACK_GRASS_RGB; 256 * 256];
        for y in 0..256 {
            let sy = (y * h / 256).min(h - 1);
            for x in 0..256 {
                let sx = (x * w / 256).min(w - 1);
                grid[y * 256 + x] = pixels[sy * w + sx];
            }
        }
        Ok(Self { pixels: grid })
    }

    pub fn solid(rgb: [u8; 3]) -> Self {
        Self {
            pixels: vec![rgb; 256 * 256],
        }
    }

    #[inline]
    pub fn sample(&self, temperature: f32, downfall: f32) -> u32 {
        let t = temperature.clamp(0.0, 1.0);
        let r = downfall.clamp(0.0, 1.0) * t;
        let px = ((1.0 - t) * 255.0).floor().clamp(0.0, 255.0) as usize;
        let py = ((1.0 - r) * 255.0).floor().clamp(0.0, 255.0) as usize;
        let rgb = self.pixels[py * 256 + px];
        ((rgb[0] as u32) << 16) | ((rgb[1] as u32) << 8) | (rgb[2] as u32)
    }
}

#[inline]
pub fn rgb_to_u32(rgb: [u8; 3]) -> u32 {
    ((rgb[0] as u32) << 16) | ((rgb[1] as u32) << 8) | (rgb[2] as u32)
}

#[inline]
pub fn u32_to_rgb(c: u32) -> [u8; 3] {
    [
        ((c >> 16) & 0xFF) as u8,
        ((c >> 8) & 0xFF) as u8,
        (c & 0xFF) as u8,
    ]
}

/// Parse an optional Minecraft JSON color field (either signed integer or `#RRGGBB` / `RRGGBB` hex string).
pub fn parse_mc_color(v: &Value) -> Option<u32> {
    match v {
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Some((i as u32) & 0x00FF_FFFF)
            } else {
                n.as_u64().map(|u| (u as u32) & 0x00FF_FFFF)
            }
        }
        Value::String(s) => {
            let hex = s.trim().strip_prefix('#').unwrap_or(s.trim());
            u32::from_str_radix(hex, 16).ok().map(|u| u & 0x00FF_FFFF)
        }
        _ => None,
    }
}

#[derive(Debug, Clone)]
pub struct BiomeRegistry {
    pub biomes: BTreeMap<String, BiomeColor>,
    pub grass_colormap: Colormap256,
    pub foliage_colormap: Colormap256,
    pub loaded_sources: Vec<String>,
}

impl BiomeRegistry {
    pub fn resolve(&self, biome_id: &str) -> BiomeColor {
        self.biomes.get(biome_id).copied().unwrap_or_default()
    }

    pub fn load(
        vanilla_jar: Option<&Path>,
        mods_dir: Option<&Path>,
        datapacks_dir: Option<&Path>,
    ) -> Result<Self, BiomeError> {
        let mut grass_colormap = Colormap256::solid(FALLBACK_GRASS_RGB);
        let mut foliage_colormap = Colormap256::solid(FALLBACK_FOLIAGE_RGB);
        let mut loaded_sources = Vec::new();

        // Store raw biome JSONs layered by priority:
        // 0: vanilla
        // 10..=50: mods + nested jarjars
        // 100: world/datapacks
        let mut biome_entries: HashMap<String, (u32, String, Value)> = HashMap::new();

        if let Some(vpath) = vanilla_jar.filter(|p| p.exists()) {
            let file = File::open(vpath)?;
            let mut archive = ZipArchive::new(file)?;
            if let Some(bytes) =
                read_zip_entry(&mut archive, "assets/minecraft/textures/colormap/grass.png")
            {
                grass_colormap = Colormap256::from_png_bytes(&bytes)?;
            }
            if let Some(bytes) = read_zip_entry(
                &mut archive,
                "assets/minecraft/textures/colormap/foliage.png",
            ) {
                foliage_colormap = Colormap256::from_png_bytes(&bytes)?;
            }
            let src_name = vpath
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("vanilla.jar")
                .to_string();
            collect_zip_biomes(&mut archive, 0, &src_name, &mut biome_entries)?;
            loaded_sources.push(src_name);
        }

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
                let prio = mod_priority(&name);
                let bytes = fs::read(&mpath)?;
                load_jar_bytes_recursive(
                    &bytes,
                    prio,
                    &name,
                    &mut biome_entries,
                    &mut loaded_sources,
                )?;
            }
        }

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
                    collect_dir_biomes(&dpath, prio, &name, &mut biome_entries)?;
                    loaded_sources.push(name);
                } else {
                    let file = File::open(&dpath)?;
                    let mut archive = ZipArchive::new(file)?;
                    collect_zip_biomes(&mut archive, prio, &name, &mut biome_entries)?;
                    loaded_sources.push(name);
                }
            }
        }

        let mut biomes = BTreeMap::new();
        for (biome_id, (_prio, _src, json_val)) in biome_entries {
            let color = compute_biome_color(&json_val, &grass_colormap, &foliage_colormap);
            biomes.insert(biome_id, color);
        }

        Ok(Self {
            biomes,
            grass_colormap,
            foliage_colormap,
            loaded_sources,
        })
    }
}

pub fn mod_priority(filename: &str) -> u32 {
    let lower = filename.to_ascii_lowercase();
    if lower.contains("kryeit_new_worldgen") {
        50
    } else if lower.contains("vanillabackport") {
        40
    } else if lower.contains("geophilic") {
        30
    } else if lower.contains("terralith") {
        20
    } else {
        10
    }
}

fn load_jar_bytes_recursive(
    jar_bytes: &[u8],
    prio: u32,
    src_name: &str,
    out: &mut HashMap<String, (u32, String, Value)>,
    loaded_sources: &mut Vec<String>,
) -> Result<(), BiomeError> {
    let mut archive = match ZipArchive::new(Cursor::new(jar_bytes)) {
        Ok(a) => a,
        Err(_) => return Ok(()),
    };
    collect_zip_biomes(&mut archive, prio, src_name, out)?;
    loaded_sources.push(src_name.to_string());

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
            let nested_prio = mod_priority(nested_file);
            load_jar_bytes_recursive(
                &nested_bytes,
                nested_prio,
                &nested_label,
                out,
                loaded_sources,
            )?;
        }
    }
    Ok(())
}

fn read_zip_entry<R: Read + Seek>(archive: &mut ZipArchive<R>, name: &str) -> Option<Vec<u8>> {
    let mut entry = archive.by_name(name).ok()?;
    let mut buf = Vec::with_capacity(entry.size() as usize);
    entry.read_to_end(&mut buf).ok()?;
    Some(buf)
}

/// Check if an overlay entry in `pack.mcmeta` matches `pack_format = 48`.
/// Supports integer `N`, `[min, max]`, `{ "min_inclusive": min, "max_inclusive": max }`,
/// plus fallback `min_format` / `max_format`.
pub fn overlay_matches_format(entry: &Value, target_format: i64) -> bool {
    if let Some(formats) = entry.get("formats") {
        return match formats {
            Value::Number(n) => n.as_i64() == Some(target_format),
            Value::Array(arr) if arr.len() >= 2 => {
                let min = arr[0].as_i64().unwrap_or(i64::MAX);
                let max = arr[1].as_i64().unwrap_or(i64::MIN);
                target_format >= min && target_format <= max
            }
            Value::Object(obj) => {
                let min = obj
                    .get("min_inclusive")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(i64::MIN);
                let max = obj
                    .get("max_inclusive")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(i64::MAX);
                target_format >= min && target_format <= max
            }
            _ => false,
        };
    }

    let min = entry.get("min_format").and_then(|v| v.as_i64());
    let max = entry.get("max_format").and_then(|v| v.as_i64());
    match (min, max) {
        (Some(lo), Some(hi)) => target_format >= lo && target_format <= hi,
        (Some(lo), None) => target_format >= lo,
        (None, Some(hi)) => target_format <= hi,
        (None, None) => false,
    }
}

pub fn matching_overlay_dirs(pack_mcmeta_bytes: &[u8], target_format: i64) -> Vec<String> {
    let Ok(val) = serde_json::from_slice::<Value>(pack_mcmeta_bytes) else {
        return Vec::new();
    };
    let Some(entries) = val
        .get("overlays")
        .and_then(|o| o.get("entries"))
        .and_then(|e| e.as_array())
    else {
        return Vec::new();
    };
    let mut dirs = Vec::new();
    for entry in entries {
        if overlay_matches_format(entry, target_format) {
            if let Some(dir) = entry.get("directory").and_then(|d| d.as_str()) {
                let clean = dir.trim_matches('/');
                if !clean.is_empty() {
                    dirs.push(clean.to_string());
                }
            }
        }
    }
    dirs
}

/// Extract `<ns>:<relpath>` if `entry_path` matches `<prefix>data/<ns>/worldgen/biome/<relpath>.json`.
fn parse_biome_rel_path(entry_path: &str, prefix: &str) -> Option<String> {
    let rest = entry_path.strip_prefix(prefix)?;
    let rest = rest.strip_prefix("data/")?;
    let (ns, after_ns) = rest.split_once('/')?;
    let rel = after_ns.strip_prefix("worldgen/biome/")?;
    let biome_path = rel.strip_suffix(".json")?;
    if ns.is_empty() || biome_path.is_empty() {
        return None;
    }
    Some(format!("{ns}:{biome_path}"))
}

fn insert_biome_if_higher_or_equal(
    out: &mut HashMap<String, (u32, String, Value)>,
    biome_id: String,
    prio: u32,
    src: &str,
    val: Value,
) {
    let replace = match out.get(&biome_id) {
        Some((existing_prio, existing_src, _)) => {
            prio > *existing_prio || (prio == *existing_prio && src >= existing_src.as_str())
        }
        None => true,
    };
    if replace {
        out.insert(biome_id, (prio, src.to_string(), val));
    }
}

fn collect_zip_biomes<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    prio: u32,
    src_name: &str,
    out: &mut HashMap<String, (u32, String, Value)>,
) -> Result<(), BiomeError> {
    let overlay_dirs = read_zip_entry(archive, "pack.mcmeta")
        .map(|b| matching_overlay_dirs(&b, MC_1_21_1_DATA_PACK_FORMAT))
        .unwrap_or_default();

    // Base prefix "" then each matching overlay "<dir>/" in order
    let mut prefixes = Vec::with_capacity(1 + overlay_dirs.len());
    prefixes.push((0usize, String::new()));
    for (idx, d) in overlay_dirs.into_iter().enumerate() {
        prefixes.push((idx + 1, format!("{d}/")));
    }

    let names: Vec<String> = (0..archive.len())
        .filter_map(|i| {
            let f = archive.by_index(i).ok()?;
            let n = f.name().to_string();
            if n.ends_with(".json") && n.contains("worldgen/biome/") {
                Some(n)
            } else {
                None
            }
        })
        .collect();

    // Apply base first, then overlays in entries order
    for (order_idx, prefix) in prefixes {
        let mut matched: Vec<(String, String)> = names
            .iter()
            .filter_map(|n| parse_biome_rel_path(n, &prefix).map(|bid| (bid, n.clone())))
            .collect();
        matched.sort();
        let effective_src = format!("{src_name}#{order_idx:03}");
        for (biome_id, entry_name) in matched {
            if let Some(bytes) = read_zip_entry(archive, &entry_name) {
                if let Ok(val) = serde_json::from_slice::<Value>(&bytes) {
                    insert_biome_if_higher_or_equal(out, biome_id, prio, &effective_src, val);
                }
            }
        }
    }
    Ok(())
}

fn collect_dir_biomes(
    root: &Path,
    prio: u32,
    src_name: &str,
    out: &mut HashMap<String, (u32, String, Value)>,
) -> Result<(), BiomeError> {
    let mcmeta_path = root.join("pack.mcmeta");
    let overlay_dirs = if mcmeta_path.is_file() {
        fs::read(&mcmeta_path)
            .map(|b| matching_overlay_dirs(&b, MC_1_21_1_DATA_PACK_FORMAT))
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
        let data_dir = base.join("data");
        if !data_dir.is_dir() {
            continue;
        }
        let effective_src = format!("{src_name}#{order_idx:03}");
        for ns_entry in fs::read_dir(&data_dir)? {
            let Ok(ns_entry) = ns_entry else { continue };
            let ns_path = ns_entry.path();
            if !ns_path.is_dir() {
                continue;
            }
            let Some(ns) = ns_entry.file_name().to_str().map(|s| s.to_string()) else {
                continue;
            };
            let biome_root = ns_path.join("worldgen").join("biome");
            if !biome_root.is_dir() {
                continue;
            }
            walk_json_files(&biome_root, &biome_root, &mut |rel_no_ext, path| {
                if let Ok(bytes) = fs::read(path) {
                    if let Ok(val) = serde_json::from_slice::<Value>(&bytes) {
                        let biome_id = format!("{ns}:{rel_no_ext}");
                        insert_biome_if_higher_or_equal(out, biome_id, prio, &effective_src, val);
                    }
                }
            })?;
        }
    }
    Ok(())
}

fn walk_json_files<F: FnMut(&str, &Path)>(
    root: &Path,
    cur: &Path,
    cb: &mut F,
) -> Result<(), BiomeError> {
    let mut entries: Vec<PathBuf> = fs::read_dir(cur)?
        .filter_map(|e| e.ok().map(|d| d.path()))
        .collect();
    entries.sort();
    for p in entries {
        if p.is_dir() {
            walk_json_files(root, &p, cb)?;
        } else if p.extension().and_then(|e| e.to_str()) == Some("json") {
            if let Ok(rel) = p.strip_prefix(root) {
                let rel_str = rel.to_string_lossy().replace('\\', "/");
                if let Some(stripped) = rel_str.strip_suffix(".json") {
                    cb(stripped, &p);
                }
            }
        }
    }
    Ok(())
}

pub fn compute_biome_color(
    biome_json: &Value,
    grass_cmap: &Colormap256,
    foliage_cmap: &Colormap256,
) -> BiomeColor {
    let temperature = biome_json
        .get("temperature")
        .and_then(|v| v.as_f64())
        .unwrap_or(0.5) as f32;
    let downfall = biome_json
        .get("downfall")
        .and_then(|v| v.as_f64())
        .unwrap_or(0.5) as f32;
    let effects = biome_json.get("effects");

    let explicit_grass = effects
        .and_then(|e| e.get("grass_color"))
        .and_then(parse_mc_color);
    let base_grass = explicit_grass.unwrap_or_else(|| grass_cmap.sample(temperature, downfall));
    let modifier = effects
        .and_then(|e| e.get("grass_color_modifier"))
        .and_then(|m| m.as_str());
    let final_grass = match modifier {
        Some("dark_forest") => ((base_grass & 0x00FE_FEFE) + 0x0028_340A) >> 1,
        Some("swamp") => 0x006A_7039,
        _ => base_grass,
    };

    let final_foliage = effects
        .and_then(|e| e.get("foliage_color"))
        .and_then(parse_mc_color)
        .unwrap_or_else(|| foliage_cmap.sample(temperature, downfall));

    let final_water = effects
        .and_then(|e| e.get("water_color"))
        .and_then(parse_mc_color)
        .unwrap_or(rgb_to_u32(FALLBACK_WATER_RGB));

    BiomeColor {
        grass: u32_to_rgb(final_grass),
        foliage: u32_to_rgb(final_foliage),
        water: u32_to_rgb(final_water),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn test_overlay_format_matching_shapes() {
        let mcmeta = serde_json::to_vec(&json!({
            "overlays": {
                "entries": [
                    { "formats": 48, "directory": "int_match" },
                    { "formats": 61, "directory": "int_skip" },
                    { "formats": [48, 48], "directory": "arr_match" },
                    { "formats": [57, 61], "directory": "arr_skip" },
                    { "formats": { "min_inclusive": 26, "max_inclusive": 48 }, "directory": "obj_match" },
                    { "min_format": 49, "max_format": 60, "directory": "minmax_skip" }
                ]
            }
        }))
        .unwrap();

        let dirs = matching_overlay_dirs(&mcmeta, 48);
        assert_eq!(dirs, vec!["int_match", "arr_match", "obj_match"]);
    }

    #[test]
    fn test_negative_signed_int_hex_and_modifiers() {
        let grass_cmap = Colormap256::solid([0x80, 0xA0, 0x40]);
        let foliage_cmap = Colormap256::solid([0x60, 0x90, 0x30]);

        // Negative signed water_color (e.g., VanillaBackport sulfur_caves: -13320311 = 0xFF34BF89 -> 0x34BF89)
        let j1 = json!({
            "temperature": 0.8,
            "downfall": 0.4,
            "effects": {
                "water_color": -13320311,
                "grass_color": "#90814d",
                "grass_color_modifier": "dark_forest"
            }
        });
        let c1 = compute_biome_color(&j1, &grass_cmap, &foliage_cmap);
        assert_eq!(c1.water, [0x34, 0xBF, 0x89]);
        let expected_df = ((0x90814Du32 & 0xFEFEFE) + 0x28340A) >> 1;
        assert_eq!(c1.grass, u32_to_rgb(expected_df));
        assert_eq!(c1.foliage, [0x60, 0x90, 0x30]);

        let j2 = json!({
            "temperature": 0.8,
            "downfall": 0.9,
            "effects": {
                "grass_color_modifier": "swamp"
            }
        });
        let c2 = compute_biome_color(&j2, &grass_cmap, &foliage_cmap);
        assert_eq!(c2.grass, [0x6A, 0x70, 0x39]);
        assert_eq!(c2.water, FALLBACK_WATER_RGB);
    }

    #[test]
    #[ignore = "requires local KRYEIT_MAPPER_VANILLA_JAR, KRYEIT_MAPPER_MODS, and KRYEIT_MAPPER_WORLD"]
    fn test_real_biomes_from_vanilla_mods_and_datapacks() {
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

        let reg = BiomeRegistry::load(Some(&vanilla), Some(&mods), Some(&dps))
            .expect("load real biome registry");

        // Vanilla + Terralith + Geophilic + VanillaBackport + kryeit_new_worldgen
        assert!(reg.biomes.contains_key("minecraft:plains"));
        assert!(reg.biomes.contains_key("terralith:brushland"));
        assert!(reg.biomes.contains_key("terralith:cave/andesite_caves"));
        assert!(reg.biomes.contains_key("kryeit:murks_garden"));

        // VanillaBackport negative water_color check
        let sulfur = reg
            .biomes
            .get("minecraft:sulfur_caves")
            .expect("sulfur_caves");
        assert_eq!(sulfur.water, [0x34, 0xBF, 0x89]);

        // All 26 empirical biomes from r.-1.0.mca + r.0.0.mca must resolve cleanly
        for bid in [
            "minecraft:beach",
            "minecraft:birch_forest",
            "minecraft:deep_ocean",
            "minecraft:dripstone_caves",
            "minecraft:forest",
            "minecraft:jungle",
            "minecraft:lukewarm_ocean",
            "minecraft:lush_caves",
            "minecraft:ocean",
            "minecraft:old_growth_birch_forest",
            "minecraft:old_growth_pine_taiga",
            "minecraft:plains",
            "minecraft:river",
            "minecraft:savanna",
            "minecraft:sparse_jungle",
            "terralith:arid_highlands",
            "terralith:brushland",
            "terralith:cave/andesite_caves",
            "terralith:cave/deep_caves",
            "terralith:cave/granite_caves",
            "terralith:cave/infested_caves",
            "terralith:cave/mantle_caves",
            "terralith:cave/thermal_caves",
            "terralith:gravel_beach",
            "terralith:highlands",
            "terralith:hot_shrubland",
        ] {
            assert!(
                reg.biomes.contains_key(bid),
                "missing biome definition for {bid}"
            );
        }
    }
}
