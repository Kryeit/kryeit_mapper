use std::collections::{BTreeMap, HashMap};
use std::io::Write;
use std::path::Path;
use std::time::Instant;

use flate2::write::DeflateEncoder;
use flate2::Compression;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::biome::BiomeRegistry;
use crate::contraptions::bake_contraptions;
use crate::cull::{CaveCullConfig, RegionLightView};
use crate::nbt::{
    read_region_file, CopycatOverride, NbtError, RegionData, SECTIONS_COUNT, SECTION_MIN_Y,
};

#[derive(Debug, Error)]
pub enum PackError {
    #[error("NBT/region error: {0}")]
    Nbt(#[from] NbtError),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("block state count {0} exceeds u16::MAX (65535)")]
    TooManyStates(usize),
    #[error("biome count {0} exceeds u16::MAX (65535)")]
    TooManyBiomes(usize),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PackMetrics {
    pub rx: i32,
    pub rz: i32,
    pub pack_ms: f64,
    pub kt1r_bytes: usize,
    pub kt1f_bytes: usize,
    pub kt1b_bytes: usize,
    pub chunk_count: usize,
    pub non_empty_chunks: usize,
    pub state_count: usize,
    pub biome_count: usize,
    pub copycat_override_count: usize,
    pub culled_blocks: u64,
    pub kept_blocks: u64,
}

#[derive(Debug, Clone)]
pub struct PackedRegion {
    pub kt1r: Vec<u8>,
    pub kt1f: Vec<u8>,
    pub kt1b: Vec<u8>,
    pub metrics: PackMetrics,
}

#[inline]
pub fn is_air_state(state: &str) -> bool {
    let base = state.split(',').next().unwrap_or(state);
    matches!(
        base,
        "minecraft:air"
            | "minecraft:cave_air"
            | "minecraft:void_air"
            | "minecraft:light"
            | "minecraft:barrier"
            | "minecraft:structure_void"
    )
}

/// Returns `true` for blocks that are intrinsically waterlogged in Minecraft / Kryeit mods
/// even though their blockstate does not carry an explicit `waterlogged=true` property.
#[inline]
pub fn is_always_waterlogged_state(state: &str) -> bool {
    let base = state.split(',').next().unwrap_or(state);
    matches!(
        base,
        "minecraft:seagrass"
            | "minecraft:tall_seagrass"
            | "minecraft:kelp"
            | "minecraft:kelp_plant"
            | "minecraft:bubble_column"
            | "farmersdelight:rice"
    )
}

/// Returns `true` if a non-water block is waterlogged (either intrinsically or via `waterlogged=true`).
#[inline]
pub fn is_waterlogged_state(state: &str) -> bool {
    if is_always_waterlogged_state(state) {
        return true;
    }
    state
        .split(',')
        .skip(1)
        .any(|prop| prop == "waterlogged=true")
}

/// Returns `true` if a voxel is occupied by water (`minecraft:water`, `minecraft:bubble_column`,
/// underwater plants, or any block with `waterlogged=true`). Adjacent `minecraft:water` blocks
/// MUST NOT emit internal water faces against any water-occupied neighbor.
#[inline]
pub fn is_water_occupied_state(state: &str) -> bool {
    let base = state.split(',').next().unwrap_or(state);
    base == "minecraft:water" || is_waterlogged_state(state)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BlockRenderPass {
    Opaque,
    Cutout,
    Translucent,
}

/// Classify a block state into its expected render pass (`Opaque`, `Cutout`, `Translucent`).
pub fn classify_block_pass(state: &str) -> BlockRenderPass {
    let base = state.split(',').next().unwrap_or(state);
    let local = base.split_once(':').map(|(_, n)| n).unwrap_or(base);

    // Translucent blocks (alpha-blended, depthMask=false)
    if matches!(
        base,
        "minecraft:water"
            | "minecraft:bubble_column"
            | "minecraft:ice"
            | "minecraft:frosted_ice"
            | "minecraft:tinted_glass"
            | "minecraft:slime_block"
            | "minecraft:honey_block"
            | "minecraft:nether_portal"
            | "create:honey"
            | "createaddition:bioethanol"
            | "createaddition:seed_oil"
    ) || local.ends_with("_stained_glass")
        || local.ends_with("_stained_glass_pane")
    {
        return BlockRenderPass::Translucent;
    }

    // Cutout blocks (binary alpha discard, depthMask=true)
    if matches!(
        base,
        "minecraft:glass"
            | "minecraft:glass_pane"
            | "minecraft:seagrass"
            | "minecraft:tall_seagrass"
            | "minecraft:kelp"
            | "minecraft:kelp_plant"
            | "minecraft:vine"
            | "minecraft:glow_lichen"
            | "minecraft:iron_bars"
            | "minecraft:cobweb"
            | "minecraft:spawner"
            | "minecraft:scaffolding"
            | "minecraft:ladder"
            | "minecraft:short_grass"
            | "minecraft:tall_grass"
            | "minecraft:fern"
            | "minecraft:large_fern"
            | "minecraft:sugar_cane"
            | "farmersdelight:rice"
    ) || local.ends_with("_leaves")
        || local.ends_with("_glass")
        || local.ends_with("_glass_pane")
        || local.ends_with("_window")
        || local.ends_with("_window_pane")
        || local.ends_with("_bars")
        || local.ends_with("_grate")
        || local.ends_with("_catwalk")
        || local.ends_with("_catwalk_railing")
        || local.ends_with("_scaffolding")
        || local.ends_with("_trapdoor")
        || local.ends_with("_ladder")
        || local.ends_with("_rail")
        || local == "rail"
        || local.contains("coral")
    {
        return BlockRenderPass::Cutout;
    }

    BlockRenderPass::Opaque
}

/// Returns whether two adjacent block states should cull the internal face emitted by `src`
/// toward `neighbor` (water↔waterlogged, identical glass/ice/slime/honey/portal/window blocks).
pub fn should_cull_internal_face(src: &str, neighbor: &str) -> bool {
    let src_base = src.split(',').next().unwrap_or(src);
    let nbr_base = neighbor.split(',').next().unwrap_or(neighbor);
    if (src_base == "minecraft:water" || src_base == "minecraft:bubble_column")
        && is_water_occupied_state(neighbor)
    {
        return true;
    }
    if src_base == nbr_base {
        let pass = classify_block_pass(src);
        if pass == BlockRenderPass::Translucent {
            return true;
        }
        let local = src_base.split_once(':').map(|(_, n)| n).unwrap_or(src_base);
        if local == "glass"
            || local.ends_with("_glass")
            || local.ends_with("_glass_pane")
            || local.ends_with("_window")
            || local.ends_with("_window_pane")
            || local.ends_with("_bars")
            || local.ends_with("_leaves")
        {
            return true;
        }
    }
    false
}

#[inline]
pub fn far_occupancy_weight(state: &str) -> f32 {
    let base = state.split(',').next().unwrap_or(state);
    let partial = [
        "slab",
        "stairs",
        "fence",
        "wall",
        "pane",
        "bars",
        "door",
        "trapdoor",
        "carpet",
        "torch",
        "rail",
        "button",
        "pressure_plate",
        "leaves",
        "flower",
        "grass",
        "seagrass",
        "kelp",
        "coral",
        "sea_pickle",
        "dripleaf",
        "rice",
        "fern",
        "vine",
        "lichen",
        "grate",
        "catwalk",
        "scaffold",
        "ladder",
        "copycat",
        "cogwheel",
        "shaft",
        "pipe",
        "lantern",
        "chain",
        "sign",
        "banner",
    ]
    .iter()
    .any(|kw| base.contains(kw));
    if partial {
        0.5
    } else {
        1.0
    }
}

pub(crate) fn write_deflate_part(out: &mut Vec<u8>, raw: &[u8]) -> Result<(), PackError> {
    let mut enc = DeflateEncoder::new(Vec::new(), Compression::default());
    enc.write_all(raw)?;
    let compressed = enc.finish()?;
    out.extend_from_slice(&(compressed.len() as u32).to_le_bytes());
    out.extend_from_slice(&compressed);
    Ok(())
}

#[derive(Clone)]
struct CulledSection {
    /// Global state IDs (0 = air, 1.. = non-air).
    voxels: Vec<u16>,
}

struct CulledChunk {
    #[allow(dead_code)]
    cx: usize,
    #[allow(dead_code)]
    cz: usize,
    #[allow(dead_code)]
    timestamp: i32,
    sections: Vec<Option<CulledSection>>,
    copycats: Vec<CopycatOverride>,
    #[allow(dead_code)]
    culled_count: u64,
    #[allow(dead_code)]
    kept_count: u64,
}

/// Pack a `.mca` file into `KT1r`, `KT1f`, and `KT1b` buffers with metrics. Assembled Create
/// contraptions come from the `entities` folder next to the `region` folder, if there is one.
pub fn pack_region_file(
    mca_path: &Path,
    biomes: &BiomeRegistry,
    cull_cfg: &CaveCullConfig,
) -> Result<PackedRegion, PackError> {
    let mut region = read_region_file(mca_path)?;
    if let Some(dimension) = mca_path.parent().and_then(Path::parent) {
        bake_contraptions(&mut region, &dimension.join("entities"));
    }
    pack_region_data(&region, biomes, cull_cfg)
}

/// Pack an in-memory `RegionData` into `KT1r`, `KT1f`, and `KT1b` buffers with metrics.
pub fn pack_region_data(
    region: &RegionData,
    biomes: &BiomeRegistry,
    cull_cfg: &CaveCullConfig,
) -> Result<PackedRegion, PackError> {
    let start = Instant::now();
    let light_view = RegionLightView::new(region, *cull_cfg);

    type RawCulledSection = (Vec<String>, Vec<u16>);
    type ChunkPackResult = (
        usize,
        usize,
        i32,
        Vec<Option<RawCulledSection>>,
        Vec<CopycatOverride>,
        u64,
        u64,
    );

    // Step 1: Parallel per-chunk cave culling + state collection
    // First pass: determine per-chunk culled masks & surviving state strings
    let chunk_results: Vec<Option<ChunkPackResult>> = (0..1024usize)
        .into_par_iter()
        .map(|idx| {
            let chunk = region.chunks[idx].as_ref()?;
            let cx = idx & 31;
            let cz = idx >> 5;
            let mut culled_count = 0u64;
            let mut kept_count = 0u64;

            let mut out_secs: Vec<Option<(Vec<String>, Vec<u16>)>> = vec![None; SECTIONS_COUNT];
            // Track which (x, y_world, z) survived for copycat filtering
            let mut kept_copycats = Vec::new();

            for (sy, sec_opt) in chunk.sections.iter().enumerate() {
                let Some(sec) = sec_opt.as_ref() else {
                    continue;
                };
                // Map section palette: mark air states & water/translucent states
                let pal_is_air: Vec<bool> =
                    sec.block_palette.iter().map(|s| is_air_state(s)).collect();
                if pal_is_air.iter().all(|&a| a) {
                    continue;
                }
                let pal_is_water_or_trans: Vec<bool> = sec
                    .block_palette
                    .iter()
                    .map(|s| {
                        is_water_occupied_state(s)
                            || classify_block_pass(s) != BlockRenderPass::Opaque
                    })
                    .collect();

                let base_y = (sec.y as i32) * 16;
                let mut local_voxels = vec![0u16; 4096];
                // local index 0 reserved for air; 1.. for non-air palette entries
                let mut non_air_map: HashMap<u16, u16> = HashMap::new();
                let mut sec_states: Vec<String> = Vec::new();
                let mut any_kept = false;

                for y_l in 0..16usize {
                    let y_world = base_y + (y_l as i32);
                    for z in 0..16usize {
                        for x in 0..16usize {
                            let v_idx = (y_l << 8) | (z << 4) | x;
                            let p_idx = sec.block_indices[v_idx];
                            if (p_idx as usize) >= pal_is_air.len() || pal_is_air[p_idx as usize] {
                                continue;
                            }
                            if !light_view.should_keep_state(
                                cx,
                                cz,
                                x,
                                y_world,
                                z,
                                pal_is_water_or_trans[p_idx as usize],
                            ) {
                                culled_count += 1;
                                continue;
                            }
                            kept_count += 1;
                            any_kept = true;
                            let mapped = if let Some(&m) = non_air_map.get(&p_idx) {
                                m
                            } else {
                                let new_id = (sec_states.len() + 1) as u16;
                                sec_states.push(sec.block_palette[p_idx as usize].clone());
                                non_air_map.insert(p_idx, new_id);
                                new_id
                            };
                            local_voxels[v_idx] = mapped;
                        }
                    }
                }

                if any_kept {
                    out_secs[sy] = Some((sec_states, local_voxels));
                }
            }

            for ov in &chunk.copycat_overrides {
                let lx = ov.x.rem_euclid(16) as usize;
                let lz = ov.z.rem_euclid(16) as usize;
                let sy_i = ov.y.div_euclid(16) - (SECTION_MIN_Y as i32);
                if (0..SECTIONS_COUNT as i32).contains(&sy_i) {
                    let ly = ov.y.rem_euclid(16) as usize;
                    if let Some((_, vox)) = &out_secs[sy_i as usize] {
                        if vox[(ly << 8) | (lz << 4) | lx] != 0 {
                            kept_copycats.push(ov.clone());
                        }
                    }
                }
            }

            Some((
                cx,
                cz,
                chunk.timestamp,
                out_secs,
                kept_copycats,
                culled_count,
                kept_count,
            ))
        })
        .collect();

    // Step 2: Build deterministic global block state table & biome table
    let mut state_set: BTreeMap<String, u16> = BTreeMap::new();
    let mut biome_set: BTreeMap<String, u16> = BTreeMap::new();

    for res in chunk_results.iter().flatten() {
        for (states, _) in res.3.iter().flatten() {
            for st in states {
                state_set.entry(st.clone()).or_insert(0);
            }
        }
    }
    for chunk in region.chunks.iter().flatten() {
        for sec in chunk.sections.iter().flatten() {
            for b in &sec.biome_palette {
                biome_set.entry(b.clone()).or_insert(0);
            }
        }
    }

    let state_count = state_set.len();
    if state_count > u16::MAX as usize {
        return Err(PackError::TooManyStates(state_count));
    }
    let mut state_list = Vec::with_capacity(state_count);
    for (idx, (k, v)) in state_set.iter_mut().enumerate() {
        *v = (idx + 1) as u16;
        state_list.push(k.clone());
    }
    let state_weights: Vec<f32> = std::iter::once(0.0f32)
        .chain(state_list.iter().map(|s| far_occupancy_weight(s)))
        .collect();

    let biome_count = biome_set.len();
    if biome_count > u16::MAX as usize {
        return Err(PackError::TooManyBiomes(biome_count));
    }
    let mut biome_list = Vec::with_capacity(biome_count);
    for (idx, (k, v)) in biome_set.iter_mut().enumerate() {
        *v = (idx + 1) as u16;
        biome_list.push(k.clone());
    }

    // Remap chunk voxels to global state IDs
    let mut culled_chunks: Vec<Option<CulledChunk>> = (0..1024).map(|_| None).collect();
    let mut total_culled = 0u64;
    let mut total_kept = 0u64;
    let mut chunk_count = 0usize;
    let mut non_empty_chunks = 0usize;
    let mut timestamps = [0i32; 1024];
    let mut total_copycats = 0usize;

    for (idx, res_opt) in chunk_results.into_iter().enumerate() {
        let Some((cx, cz, ts, secs_raw, copycats, culled_c, kept_c)) = res_opt else {
            timestamps[idx] = 0;
            continue;
        };
        chunk_count += 1;
        total_culled += culled_c;
        total_kept += kept_c;
        total_copycats += copycats.len();

        let mut secs: Vec<Option<CulledSection>> = vec![None; SECTIONS_COUNT];
        let mut has_any = false;
        for (sy, sec_raw_opt) in secs_raw.into_iter().enumerate() {
            let Some((sec_states, local_voxels)) = sec_raw_opt else {
                continue;
            };
            has_any = true;
            let remap: Vec<u16> = std::iter::once(0u16)
                .chain(sec_states.iter().map(|s| state_set[s]))
                .collect();
            let global_voxels: Vec<u16> = local_voxels
                .into_iter()
                .map(|lv| remap[lv as usize])
                .collect();
            secs[sy] = Some(CulledSection {
                voxels: global_voxels,
            });
        }

        if has_any {
            non_empty_chunks += 1;
            timestamps[idx] = if ts > 0 { ts } else { 1 };
        } else {
            timestamps[idx] = -1;
        }

        culled_chunks[idx] = Some(CulledChunk {
            cx,
            cz,
            timestamp: timestamps[idx],
            sections: secs,
            copycats,
            culled_count: culled_c,
            kept_count: kept_c,
        });
    }

    // Build shared Part 0 header for KT1r and KT1f
    let mut part0 = Vec::with_capacity(state_list.len() * 32 + 4098);
    part0.extend_from_slice(&(state_count as u16).to_le_bytes());
    for st in &state_list {
        let b = st.as_bytes();
        part0.extend_from_slice(&(b.len() as u16).to_le_bytes());
        part0.extend_from_slice(b);
    }
    for &ts in &timestamps {
        part0.extend_from_slice(&ts.to_le_bytes());
    }

    // Step 3: Encode KT1r (33 parts)
    let mut kt1r = Vec::with_capacity(256 * 1024);
    kt1r.extend_from_slice(b"KT1r");
    write_deflate_part(&mut kt1r, &part0)?;

    let kt1r_rows: Vec<Vec<u8>> = (0..32usize)
        .into_par_iter()
        .map(|cz| -> Result<Vec<u8>, PackError> {
            let mut row_raw = Vec::with_capacity(64 * 1024);
            for cx in 0..32usize {
                let idx = cz * 32 + cx;
                let Some(chunk) = culled_chunks[idx].as_ref() else {
                    row_raw.extend_from_slice(&0u32.to_le_bytes());
                    continue;
                };
                let mut mask = 0u32;
                for (sy, sec_opt) in chunk.sections.iter().enumerate() {
                    if sec_opt.is_some() {
                        mask |= 1u32 << sy;
                    }
                }
                row_raw.extend_from_slice(&mask.to_le_bytes());
                for sec in chunk.sections.iter().take(SECTIONS_COUNT).flatten() {
                    let mut used: Vec<u16> = Vec::new();
                    let mut g2l: HashMap<u16, u16> = HashMap::new();
                    let mut local_idx = vec![0u16; 4096];
                    for (i, &g) in sec.voxels.iter().enumerate() {
                        let l = if let Some(&existing) = g2l.get(&g) {
                            existing
                        } else {
                            let next = used.len() as u16;
                            used.push(g);
                            g2l.insert(g, next);
                            next
                        };
                        local_idx[i] = l;
                    }

                    let pal_len = used.len();
                    row_raw.extend_from_slice(&(pal_len as u16).to_le_bytes());
                    for &g in &used {
                        row_raw.extend_from_slice(&g.to_le_bytes());
                    }
                    if pal_len == 1 {
                        // uniform section
                    } else if pal_len <= 256 {
                        for &l in &local_idx {
                            row_raw.push(l as u8);
                        }
                    } else {
                        for &l in &local_idx {
                            row_raw.extend_from_slice(&l.to_le_bytes());
                        }
                    }
                }
            }
            let mut enc = DeflateEncoder::new(Vec::new(), Compression::default());
            enc.write_all(&row_raw)?;
            Ok(enc.finish()?)
        })
        .collect::<Result<Vec<_>, _>>()?;

    for row_comp in kt1r_rows {
        kt1r.extend_from_slice(&(row_comp.len() as u32).to_le_bytes());
        kt1r.extend_from_slice(&row_comp);
    }

    // Step 4: Encode KT1f (3 parts) with exact 16³ -> 8³ -> 4³ -> 2³ occupancy-weight downsampling
    let far_chunks: Vec<(usize, usize, Vec<[u16; 8]>)> = culled_chunks
        .par_iter()
        .enumerate()
        .filter_map(|(idx, ch_opt)| {
            let ch = ch_opt.as_ref()?;
            let cx = idx & 31;
            let cz = idx >> 5;
            let mut sec_2x2x2 = vec![[0u16; 8]; SECTIONS_COUNT];
            for (sy, cell) in sec_2x2x2.iter_mut().enumerate() {
                if let Some(sec) = ch.sections[sy].as_ref() {
                    *cell = downsample_section_to_2x2x2(&sec.voxels, &state_weights);
                }
            }
            Some((cx, cz, sec_2x2x2))
        })
        .collect();

    let mut far_grid = vec![0u16; 64 * 64 * 64];
    for (cx, cz, sec_2x2x2) in far_chunks {
        for (sy, cell8) in sec_2x2x2.iter().enumerate() {
            for by in 0..2usize {
                for bz in 0..2usize {
                    for bx in 0..2usize {
                        let v = cell8[(by << 2) | (bz << 1) | bx];
                        if v != 0 {
                            let gx = cx * 2 + bx;
                            let gy = sy * 2 + by;
                            let gz = cz * 2 + bz;
                            far_grid[(gy << 12) | (gz << 6) | gx] = v;
                        }
                    }
                }
            }
        }
    }

    let mut far_raw = Vec::with_capacity(64 * 64 * 64 * 2);
    for &v in &far_grid {
        far_raw.extend_from_slice(&v.to_le_bytes());
    }

    let mut kt1f = Vec::with_capacity(64 * 1024);
    kt1f.extend_from_slice(b"KT1f");
    write_deflate_part(&mut kt1f, &part0)?;
    write_deflate_part(&mut kt1f, &far_raw)?;
    // Part 2: structure signs (0 signs)
    write_deflate_part(&mut kt1f, &[])?;

    // Step 5: Encode KT1b (3 parts)
    let mut kt1b = Vec::with_capacity(64 * 1024);
    kt1b.extend_from_slice(b"KT1b");

    let mut b_part0 = Vec::with_capacity(biome_list.len() * 32 + 1026);
    b_part0.extend_from_slice(&(biome_count as u16).to_le_bytes());
    for bid in &biome_list {
        let b = bid.as_bytes();
        b_part0.extend_from_slice(&(b.len() as u16).to_le_bytes());
        b_part0.extend_from_slice(b);
        let col = biomes.resolve(bid);
        b_part0.extend_from_slice(&col.grass);
        b_part0.extend_from_slice(&col.foliage);
        b_part0.extend_from_slice(&col.water);
    }
    for chunk_opt in &region.chunks {
        b_part0.push(if chunk_opt.is_some() { 1 } else { 0 });
    }
    write_deflate_part(&mut kt1b, &b_part0)?;

    let mut b_part1 = Vec::with_capacity(64 * 1024);
    for chunk_opt in &region.chunks {
        let Some(chunk) = chunk_opt.as_ref() else {
            continue;
        };
        let mut mask = 0u32;
        for (sy, sec_opt) in chunk.sections.iter().enumerate() {
            if sec_opt.is_some() {
                mask |= 1u32 << sy;
            }
        }
        b_part1.extend_from_slice(&mask.to_le_bytes());
        for sec in chunk.sections.iter().take(SECTIONS_COUNT).flatten() {
            let mut b_used: Vec<u16> = Vec::new();
            let mut g2l: HashMap<u16, u8> = HashMap::new();
            let mut indices = [0u8; 64];
            for (i, slot) in indices.iter_mut().enumerate() {
                let p_idx = sec.biome_indices.get(i).copied().unwrap_or(0) as usize;
                let bid = sec
                    .biome_palette
                    .get(p_idx)
                    .map(|s| s.as_str())
                    .unwrap_or("minecraft:plains");
                let gid = biome_set[bid];
                let l = if let Some(&existing) = g2l.get(&gid) {
                    existing
                } else {
                    let next = b_used.len() as u8;
                    b_used.push(gid);
                    g2l.insert(gid, next);
                    next
                };
                *slot = l;
            }
            b_part1.push(b_used.len() as u8);
            for &gid in &b_used {
                b_part1.extend_from_slice(&gid.to_le_bytes());
            }
            if b_used.len() > 1 {
                b_part1.extend_from_slice(&indices);
            }
        }
    }
    write_deflate_part(&mut kt1b, &b_part1)?;

    let mut all_copycats: Vec<&CopycatOverride> = culled_chunks
        .iter()
        .flatten()
        .flat_map(|c| c.copycats.iter())
        .collect();
    all_copycats.sort_by_key(|ov| (ov.y, ov.z, ov.x));

    let mut b_part2 = Vec::with_capacity(all_copycats.len() * 32 + 4);
    b_part2.extend_from_slice(&(all_copycats.len() as u32).to_le_bytes());
    for ov in &all_copycats {
        b_part2.extend_from_slice(&ov.x.to_le_bytes());
        b_part2.extend_from_slice(&ov.y.to_le_bytes());
        b_part2.extend_from_slice(&ov.z.to_le_bytes());
        let sb = ov.override_str.as_bytes();
        b_part2.extend_from_slice(&(sb.len() as u16).to_le_bytes());
        b_part2.extend_from_slice(sb);
    }
    write_deflate_part(&mut kt1b, &b_part2)?;

    let elapsed_ms = start.elapsed().as_secs_f64() * 1000.0;
    let metrics = PackMetrics {
        rx: region.rx,
        rz: region.rz,
        pack_ms: elapsed_ms,
        kt1r_bytes: kt1r.len(),
        kt1f_bytes: kt1f.len(),
        kt1b_bytes: kt1b.len(),
        chunk_count,
        non_empty_chunks,
        state_count,
        biome_count,
        copycat_override_count: total_copycats,
        culled_blocks: total_culled,
        kept_blocks: total_kept,
    };

    Ok(PackedRegion {
        kt1r,
        kt1f,
        kt1b,
        metrics,
    })
}

/// Downsample a 16x16x16 YZX section to 2x2x2 (`(by<<2)|(bz<<1)|bx`) following SPEC.md §2.1.
fn downsample_section_to_2x2x2(voxels: &[u16], state_weights: &[f32]) -> [u16; 8] {
    // Pass 1: 16^3 -> 8^3
    let mut g8 = [0u16; 512];
    for oy in 0..8usize {
        for oz in 0..8usize {
            for ox in 0..8usize {
                let mut sum_w = 0.0f32;
                let mut top_state = 0u16;
                // Top-layer first: dy = 1,0; dz = 1,0; dx = 1,0
                for dy in (0..2usize).rev() {
                    let y = oy * 2 + dy;
                    for dz in (0..2usize).rev() {
                        let z = oz * 2 + dz;
                        for dx in (0..2usize).rev() {
                            let x = ox * 2 + dx;
                            let st = voxels[(y << 8) | (z << 4) | x];
                            if st != 0 {
                                let w = *state_weights.get(st as usize).unwrap_or(&1.0);
                                sum_w += w;
                                if top_state == 0 {
                                    top_state = st;
                                }
                            }
                        }
                    }
                }
                if top_state != 0 {
                    let top_w = *state_weights.get(top_state as usize).unwrap_or(&1.0);
                    if sum_w >= 3.0 || (sum_w > 0.25 && top_w < 1.0) {
                        g8[(oy << 6) | (oz << 3) | ox] = top_state;
                    }
                }
            }
        }
    }

    // Pass 2: 8^3 -> 4^3
    let mut g4 = [0u16; 64];
    for oy in 0..4usize {
        for oz in 0..4usize {
            for ox in 0..4usize {
                let mut count = 0u8;
                let mut top_state = 0u16;
                for dy in (0..2usize).rev() {
                    let y = oy * 2 + dy;
                    for dz in (0..2usize).rev() {
                        let z = oz * 2 + dz;
                        for dx in (0..2usize).rev() {
                            let x = ox * 2 + dx;
                            let st = g8[(y << 6) | (z << 3) | x];
                            if st != 0 {
                                count += 1;
                                if top_state == 0 {
                                    top_state = st;
                                }
                            }
                        }
                    }
                }
                if count >= 3 {
                    g4[(oy << 4) | (oz << 2) | ox] = top_state;
                }
            }
        }
    }

    // Pass 3: 4^3 -> 2^3
    let mut g2 = [0u16; 8];
    for oy in 0..2usize {
        for oz in 0..2usize {
            for ox in 0..2usize {
                let mut count = 0u8;
                let mut top_state = 0u16;
                for dy in (0..2usize).rev() {
                    let y = oy * 2 + dy;
                    for dz in (0..2usize).rev() {
                        let z = oz * 2 + dz;
                        for dx in (0..2usize).rev() {
                            let x = ox * 2 + dx;
                            let st = g4[(y << 4) | (z << 2) | x];
                            if st != 0 {
                                count += 1;
                                if top_state == 0 {
                                    top_state = st;
                                }
                            }
                        }
                    }
                }
                if count >= 3 {
                    g2[(oy << 2) | (oz << 1) | ox] = top_state;
                }
            }
        }
    }
    g2
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::read::DeflateDecoder;
    use std::io::Read;
    use std::path::PathBuf;

    fn split_parts(data: &[u8], expected_magic: &[u8; 4], expected_parts: usize) -> Vec<Vec<u8>> {
        assert_eq!(&data[0..4], expected_magic);
        let mut pos = 4usize;
        let mut out = Vec::new();
        while pos < data.len() {
            let clen = u32::from_le_bytes(data[pos..pos + 4].try_into().unwrap()) as usize;
            pos += 4;
            let comp = &data[pos..pos + clen];
            pos += clen;
            let mut dec = DeflateDecoder::new(comp);
            let mut raw = Vec::new();
            dec.read_to_end(&mut raw).unwrap();
            out.push(raw);
        }
        assert_eq!(pos, data.len());
        assert_eq!(out.len(), expected_parts);
        out
    }

    #[test]
    fn test_kt1f_partial_block_downsampling_rule() {
        // State 1: full block ("minecraft:stone"), State 2: partial ("minecraft:oak_slab")
        let weights = vec![0.0f32, 1.0f32, 0.5f32];
        let mut vox = vec![0u16; 4096];
        // g4(0,0,0): 3 g8 cells (0,0,0), (1,0,0), (0,0,1)
        vox[(1 << 8) | (1 << 4) | 1] = 2;
        vox[(1 << 8) | (1 << 4) | 3] = 2;
        vox[(1 << 8) | (3 << 4) | 1] = 2;
        // g4(1,0,0): 3 g8 cells (2,0,0), (3,0,0), (2,0,1)
        vox[(1 << 8) | (1 << 4) | 5] = 2;
        vox[(1 << 8) | (1 << 4) | 7] = 2;
        vox[(1 << 8) | (3 << 4) | 5] = 2;
        // g4(0,0,1): 3 g8 cells (0,0,2), (1,0,2), (0,0,3)
        vox[(1 << 8) | (5 << 4) | 1] = 2;
        vox[(1 << 8) | (5 << 4) | 3] = 2;
        vox[(1 << 8) | (7 << 4) | 1] = 2;

        let g2 = downsample_section_to_2x2x2(&vox, &weights);
        assert_eq!(g2[0], 2);

        // Now verify single full block (weight=1.0) in isolation does NOT survive Pass 1 (sum_w=1.0 < 3.0 and top_w=1.0)
        let mut vox_single_full = vec![0u16; 4096];
        vox_single_full[0] = 1;
        let g2_full = downsample_section_to_2x2x2(&vox_single_full, &weights);
        assert_eq!(g2_full, [0u16; 8]);
    }

    #[test]
    #[ignore = "requires local KRYEIT_MAPPER_WORLD, KRYEIT_MAPPER_MODS, and KRYEIT_MAPPER_VANILLA_JAR"]
    fn test_pack_real_region_culling_and_formats() {
        let Some(world) = std::env::var_os("KRYEIT_MAPPER_WORLD") else {
            return;
        };
        let world_dir = PathBuf::from(world);
        let reg_path = world_dir.join("region/r.-1.0.mca");
        if !reg_path.exists() {
            return;
        }
        let vanilla = std::env::var_os("KRYEIT_MAPPER_VANILLA_JAR")
            .map(PathBuf::from)
            .unwrap_or_default();
        let mods = std::env::var_os("KRYEIT_MAPPER_MODS")
            .map(PathBuf::from)
            .unwrap_or_default();
        let dps = world_dir.join("datapacks");

        let biomes = BiomeRegistry::load(
            vanilla.exists().then_some(vanilla.as_path()),
            mods.exists().then_some(mods.as_path()),
            dps.exists().then_some(dps.as_path()),
        )
        .expect("load biomes");

        let region = read_region_file(&reg_path).expect("read r.-1.0.mca");
        let packed_culled =
            pack_region_data(&region, &biomes, &CaveCullConfig::default()).expect("pack culled");
        let packed_unculled = pack_region_data(
            &region,
            &biomes,
            &CaveCullConfig {
                enabled: false,
                ..Default::default()
            },
        )
        .expect("pack unculled");

        assert!(packed_culled.metrics.culled_blocks > 1_000_000);
        assert!(
            packed_culled.metrics.kept_blocks < packed_unculled.metrics.kept_blocks,
            "culling must reduce kept blocks"
        );
        assert!(
            packed_culled.kt1r.len() < packed_unculled.kt1r.len(),
            "culling must shrink KT1r size"
        );
        assert!(packed_culled.metrics.biome_count >= 20);
        assert!(packed_culled.metrics.copycat_override_count > 0);

        // Verify KT1r = 33 parts, KT1f = 3 parts, KT1b = 3 parts
        let r_parts = split_parts(&packed_culled.kt1r, b"KT1r", 33);
        let f_parts = split_parts(&packed_culled.kt1f, b"KT1f", 3);
        assert_eq!(r_parts[0], f_parts[0]);
        assert_eq!(f_parts[1].len(), 64 * 64 * 64 * 2);

        let b_parts = split_parts(&packed_culled.kt1b, b"KT1b", 3);
        let b_count = u16::from_le_bytes(b_parts[0][0..2].try_into().unwrap()) as usize;
        assert_eq!(b_count, packed_culled.metrics.biome_count);
        let ov_count = u32::from_le_bytes(b_parts[2][0..4].try_into().unwrap()) as usize;
        assert_eq!(ov_count, packed_culled.metrics.copycat_override_count);

        // Verify underground section sy=0 (Y=-4, y=-64..-49) in chunk (0, 0) is omitted in culled KT1r
        let row0 = &r_parts[1];
        let mask0 = u32::from_le_bytes(row0[0..4].try_into().unwrap());
        assert_eq!(
            mask0 & 1,
            0,
            "deep underground section Y=-4 in chunk (0,0) must be culled"
        );

        // Also verify r.0.0.mca Copycat multistate overrides & biome colors in KT1b
        let r0_path = world_dir.join("region/r.0.0.mca");
        let r0 = read_region_file(&r0_path).expect("read r.0.0.mca");
        let packed_r0 =
            pack_region_data(&r0, &biomes, &CaveCullConfig::default()).expect("pack r.0.0.mca");
        let r0_b_parts = split_parts(&packed_r0.kt1b, b"KT1b", 3);
        let r0_ov_count = u32::from_le_bytes(r0_b_parts[2][0..4].try_into().unwrap()) as usize;
        assert_eq!(r0_ov_count, packed_r0.metrics.copycat_override_count);
        assert!(r0_ov_count > 0);
        // Decode first few overrides from b_parts[2] and ensure valid UTF-8 and '>' format
        let mut p = 4usize;
        let mut saw_multislot = false;
        for _ in 0..r0_ov_count {
            p += 12; // x, y, z i32s
            let slen = u16::from_le_bytes(r0_b_parts[2][p..p + 2].try_into().unwrap()) as usize;
            p += 2;
            let ov_str = std::str::from_utf8(&r0_b_parts[2][p..p + slen]).unwrap();
            p += slen;
            assert!(ov_str.contains('>'), "invalid copycat override: {ov_str}");
            if !ov_str.starts_with('>') {
                saw_multislot = true;
            }
        }
        assert_eq!(p, r0_b_parts[2].len());
        assert!(
            saw_multislot,
            "r.0.0.mca KT1b should encode multi-slot material_data overrides"
        );
    }

    #[test]
    fn test_waterlogged_and_always_waterlogged_classification() {
        for s in [
            "minecraft:seagrass",
            "minecraft:tall_seagrass,half=lower",
            "minecraft:tall_seagrass,half=upper",
            "minecraft:kelp,age=0",
            "minecraft:kelp_plant",
            "minecraft:bubble_column,drag=false",
            "farmersdelight:rice,age=2,supporting=true",
        ] {
            assert!(
                is_always_waterlogged_state(s),
                "expected always-waterlogged: {s}"
            );
            assert!(is_waterlogged_state(s), "expected waterlogged: {s}");
            assert!(is_water_occupied_state(s), "expected water-occupied: {s}");
            assert!(
                should_cull_internal_face("minecraft:water,level=0", s),
                "adjacent water must cull internal face against {s}"
            );
        }

        for s in [
            "minecraft:oak_stairs,facing=north,half=bottom,shape=straight,waterlogged=true",
            "minecraft:cobblestone_slab,type=bottom,waterlogged=true",
            "minecraft:oak_fence,east=true,north=false,south=false,waterlogged=true,west=false",
            "minecraft:oak_leaves,distance=1,persistent=false,waterlogged=true",
            "create:fluid_pipe,down=false,east=true,north=false,south=false,up=false,waterlogged=true,west=true",
            "minecraft:brain_coral_fan,waterlogged=true",
        ] {
            assert!(!is_always_waterlogged_state(s), "not always-waterlogged: {s}");
            assert!(is_waterlogged_state(s), "expected waterlogged=true: {s}");
            assert!(is_water_occupied_state(s), "expected water-occupied: {s}");
            assert!(
                should_cull_internal_face("minecraft:water,level=0", s),
                "adjacent water must cull internal face against {s}"
            );
        }

        for s in [
            "minecraft:oak_stairs,facing=north,half=bottom,shape=straight,waterlogged=false",
            "minecraft:cobblestone_slab,type=bottom,waterlogged=false",
            "minecraft:stone",
            "minecraft:glass",
            "minecraft:white_stained_glass",
        ] {
            assert!(!is_waterlogged_state(s), "expected not waterlogged: {s}");
            assert!(
                !is_water_occupied_state(s),
                "expected not water-occupied: {s}"
            );
            assert!(
                !should_cull_internal_face("minecraft:water,level=0", s),
                "water must keep face against non-water-occupied {s}"
            );
        }
    }

    #[test]
    fn test_transparency_pass_and_identical_neighbor_culling() {
        // Translucent
        for s in [
            "minecraft:water,level=0",
            "minecraft:ice",
            "minecraft:frosted_ice,age=1",
            "minecraft:white_stained_glass",
            "minecraft:blue_stained_glass_pane,east=true",
            "minecraft:tinted_glass",
            "minecraft:slime_block",
            "minecraft:honey_block",
            "minecraft:nether_portal,axis=x",
        ] {
            assert_eq!(classify_block_pass(s), BlockRenderPass::Translucent, "{s}");
            assert!(
                should_cull_internal_face(s, s),
                "identical translucent {s} must cull"
            );
        }

        // Cutout
        for s in [
            "minecraft:glass",
            "minecraft:glass_pane,north=true",
            "minecraft:oak_leaves,distance=1,persistent=false,waterlogged=false",
            "minecraft:seagrass",
            "minecraft:kelp,age=3",
            "minecraft:iron_bars,east=true",
            "minecraft:rail,shape=north_south,waterlogged=false",
            "create:framed_glass",
            "create:horizontal_framed_glass",
            "create:tiled_glass",
            "create:oak_window",
            "createdeco:iron_catwalk",
            "minecraft:oxidized_copper_grate,waterlogged=false",
        ] {
            assert_eq!(classify_block_pass(s), BlockRenderPass::Cutout, "{s}");
        }

        // Glass-to-glass culling (same type culls, different colors don't)
        assert!(should_cull_internal_face(
            "minecraft:glass",
            "minecraft:glass"
        ));
        assert!(should_cull_internal_face(
            "create:framed_glass",
            "create:framed_glass"
        ));
        assert!(should_cull_internal_face(
            "create:oak_window",
            "create:oak_window"
        ));
        assert!(!should_cull_internal_face(
            "minecraft:white_stained_glass",
            "minecraft:blue_stained_glass"
        ));
        assert!(!should_cull_internal_face(
            "minecraft:glass",
            "minecraft:stone"
        ));
    }
}
