use serde::{Deserialize, Serialize};

use crate::nbt::{ChunkData, RegionData, SECTION_MAX_Y, SECTION_MIN_Y};
use crate::packer::{is_air_state, is_water_occupied_state};

const SEA_LEVEL_Y: i32 = 62;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct CaveCullConfig {
    pub enabled: bool,
    pub remove_caves_below_y: i32,
    pub skylight_threshold: u8,
    pub cave_detection_ocean_floor: i32,
}

impl Default for CaveCullConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            remove_caves_below_y: 55,
            skylight_threshold: 0,
            cave_detection_ocean_floor: -5,
        }
    }
}

/// Inspect a chunk column at `(x, z)` starting at `SEA_LEVEL_Y` when an overhead floating island
/// or overhang pushed Minecraft's `OCEAN_FLOOR` heightmap above sea level. If `(x, SEA_LEVEL_Y, z)`
/// is air or water/waterlogged, scan downward to find the true seabed / lower ground surface so
/// oceans and valleys underneath floating islands are never culled.
fn compute_effective_ocean_floor(chunk: &ChunkData) -> Option<[i32; 256]> {
    let base_of = chunk.ocean_floor?;
    let mut out = base_of;

    // Pre-classify each section palette once per chunk: 0 = solid, 1 = air, 2 = water/waterlogged
    let mut sec_kinds: Vec<Option<Vec<u8>>> = vec![None; chunk.sections.len()];
    for (sy, sec_opt) in chunk.sections.iter().enumerate() {
        let Some(sec) = sec_opt.as_ref() else {
            continue;
        };
        let kinds: Vec<u8> = sec
            .block_palette
            .iter()
            .map(|s| {
                if is_air_state(s) {
                    1
                } else if is_water_occupied_state(s) {
                    2
                } else {
                    0
                }
            })
            .collect();
        sec_kinds[sy] = Some(kinds);
    }

    let block_kind = |x: usize, y_world: i32, z: usize| -> u8 {
        let sec_y = y_world.div_euclid(16) as i8;
        let sy = (sec_y - SECTION_MIN_Y) as usize;
        let Some(Some(sec)) = chunk.sections.get(sy) else {
            return 1; // missing section = air
        };
        let Some(kinds) = sec_kinds[sy].as_ref() else {
            return 1;
        };
        let y_local = y_world.rem_euclid(16) as usize;
        let idx = (y_local << 8) | (z << 4) | x;
        let p_idx = sec.block_indices[idx] as usize;
        kinds.get(p_idx).copied().unwrap_or(1)
    };

    let min_world_y = (SECTION_MIN_Y as i32) * 16;
    for z in 0..16usize {
        for x in 0..16usize {
            let col = (z << 4) | x;
            if base_of[col] <= SEA_LEVEL_Y {
                continue;
            }
            // Check if sea level itself (Y=62) is open air or water/waterlogged underneath an overhang/floating island
            let k_sea = block_kind(x, SEA_LEVEL_Y, z);
            if k_sea == 0 {
                continue;
            }
            // Scan downward from SEA_LEVEL_Y - 1 to find the true seabed / valley floor
            let mut floor_y = min_world_y;
            let mut y = SEA_LEVEL_Y - 1;
            while y >= min_world_y {
                if block_kind(x, y, z) == 0 {
                    floor_y = y;
                    break;
                }
                y -= 1;
            }
            out[col] = base_of[col].min(floor_y);
        }
    }

    Some(out)
}

/// Fast O(1) cross-chunk skylight and ocean-floor accessor across a 32x32 region.
pub struct RegionLightView<'a> {
    region: &'a RegionData,
    max_sl_sec: [Option<i8>; 1024],
    effective_ocean_floor: Vec<Option<[i32; 256]>>,
    config: CaveCullConfig,
}

impl<'a> RegionLightView<'a> {
    pub fn new(region: &'a RegionData, config: CaveCullConfig) -> Self {
        let mut max_sl_sec = [None; 1024];
        let mut effective_ocean_floor = vec![None; 1024];
        for (idx, chunk_opt) in region.chunks.iter().enumerate() {
            if let Some(chunk) = chunk_opt {
                let mut best: Option<i8> = None;
                for sec in chunk.sections.iter().flatten() {
                    if sec.sky_light.is_some() {
                        best = Some(match best {
                            Some(prev) => prev.max(sec.y),
                            None => sec.y,
                        });
                    }
                }
                max_sl_sec[idx] = best;
                effective_ocean_floor[idx] = compute_effective_ocean_floor(chunk);
            }
        }
        Self {
            region,
            max_sl_sec,
            effective_ocean_floor,
            config,
        }
    }

    #[inline]
    pub fn ocean_floor_y(&self, cx: usize, cz: usize, x: usize, z: usize) -> Option<i32> {
        let of = self.effective_ocean_floor.get(cz * 32 + cx)?.as_ref()?;
        Some(of[(z << 4) | x])
    }

    #[inline]
    pub fn effective_skylight(&self, cx: isize, cz: isize, x: isize, y_world: i32, z: isize) -> u8 {
        if y_world > (SECTION_MAX_Y as i32) * 16 + 15 {
            return 15;
        }
        if y_world < (SECTION_MIN_Y as i32) * 16 {
            return 0;
        }

        // Handle cross-chunk x/z offsets cleanly
        let (ncx, nx) = if x < 0 {
            (cx - 1, (x + 16) as usize)
        } else if x >= 16 {
            (cx + 1, (x - 16) as usize)
        } else {
            (cx, x as usize)
        };
        let (ncz, nz) = if z < 0 {
            (cz - 1, (z + 16) as usize)
        } else if z >= 16 {
            (cz + 1, (z - 16) as usize)
        } else {
            (cz, z as usize)
        };

        if !(0..32).contains(&ncx) || !(0..32).contains(&ncz) {
            return 0;
        }
        let chunk_idx = (ncz as usize) * 32 + (ncx as usize);
        let Some(chunk) = self.region.chunks[chunk_idx].as_ref() else {
            return 0;
        };

        self.chunk_effective_skylight(chunk, self.max_sl_sec[chunk_idx], nx, y_world, nz)
    }

    #[inline]
    fn chunk_effective_skylight(
        &self,
        chunk: &ChunkData,
        max_sl_sec: Option<i8>,
        x: usize,
        y_world: i32,
        z: usize,
    ) -> u8 {
        let sec_y = y_world.div_euclid(16) as i8;
        let y_local = y_world.rem_euclid(16) as usize;
        let sy = (sec_y - SECTION_MIN_Y) as usize;

        if let Some(Some(sec)) = chunk.sections.get(sy) {
            if let Some(sl) = sec.sky_light.as_ref() {
                let idx = (y_local << 8) | (z << 4) | x;
                return (sl[idx >> 1] >> ((idx & 1) * 4)) & 0x0F;
            }
        }

        if let Some(max_sec) = max_sl_sec {
            if sec_y > max_sec {
                15
            } else {
                0
            }
        } else {
            let ref_y = chunk
                .ocean_floor
                .as_ref()
                .map(|of| of[(z << 4) | x])
                .unwrap_or(self.config.remove_caves_below_y);
            if y_world >= ref_y {
                15
            } else {
                0
            }
        }
    }

    /// Returns `true` if a non-air block at `(cx, cz, x, y_world, z)` should be kept (not culled).
    #[inline]
    pub fn should_keep(&self, cx: usize, cz: usize, x: usize, y_world: i32, z: usize) -> bool {
        if !self.config.enabled {
            return true;
        }
        if y_world >= self.config.remove_caves_below_y {
            return true;
        }
        if let Some(of_y) = self.ocean_floor_y(cx, cz, x, z) {
            if y_world >= of_y.saturating_add(self.config.cave_detection_ocean_floor) {
                return true;
            }
        }

        let thresh = self.config.skylight_threshold;
        let cx_i = cx as isize;
        let cz_i = cz as isize;
        let x_i = x as isize;
        let z_i = z as isize;

        if self.effective_skylight(cx_i, cz_i, x_i, y_world, z_i) > thresh {
            return true;
        }

        // 6 face-adjacent neighbors (cross-chunk within region)
        self.effective_skylight(cx_i, cz_i, x_i + 1, y_world, z_i) > thresh
            || self.effective_skylight(cx_i, cz_i, x_i - 1, y_world, z_i) > thresh
            || self.effective_skylight(cx_i, cz_i, x_i, y_world + 1, z_i) > thresh
            || self.effective_skylight(cx_i, cz_i, x_i, y_world - 1, z_i) > thresh
            || self.effective_skylight(cx_i, cz_i, x_i, y_world, z_i + 1) > thresh
            || self.effective_skylight(cx_i, cz_i, x_i, y_world, z_i - 1) > thresh
    }

    /// Block-state-aware variant of `should_keep`. Guarantees underwater plants, waterlogged
    /// blocks, and visible fluids/glass above or near the ocean floor (or with no heightmap in
    /// shallow ocean columns) are never culled.
    #[inline]
    pub fn should_keep_state(
        &self,
        cx: usize,
        cz: usize,
        x: usize,
        y_world: i32,
        z: usize,
        is_water_or_translucent: bool,
    ) -> bool {
        if self.should_keep(cx, cz, x, y_world, z) {
            return true;
        }
        if is_water_or_translucent && self.ocean_floor_y(cx, cz, x, z).is_none() && y_world >= 0 {
            // If a chunk lacks an OCEAN_FLOOR heightmap, preserve water/underwater plants/glass
            // above Y=0 when any column block above has skylight > threshold.
            let cx_i = cx as isize;
            let cz_i = cz as isize;
            let x_i = x as isize;
            let z_i = z as isize;
            if self.effective_skylight(cx_i, cz_i, x_i, (y_world + 16).min(63), z_i)
                > self.config.skylight_threshold
            {
                return true;
            }
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nbt::{read_region_file, ChunkSection, SECTIONS_COUNT};
    use std::path::PathBuf;

    fn make_synthetic_region() -> RegionData {
        let mut chunks: Vec<Option<ChunkData>> = vec![None; 1024];

        // Chunk 0 (cx=0, cz=0): has SkyLight in section Y=1 (y=16..31) with value 5 at (15, 20, 4),
        // SkyLight=0 in section Y=2 (y=32..47) so max_sl_sec=2, and ocean_floor = 40 everywhere.
        let mut secs0 = vec![None; SECTIONS_COUNT];
        let mut sl = [0u8; 2048];
        // Set nibble at x=15, y_local=4 (world y=20), z=4 -> idx = (4<<8)|(4<<4)|15 = 1103
        let idx = (4 << 8) | (4 << 4) | 15;
        sl[idx >> 1] |= 5 << ((idx & 1) * 4);
        secs0[(1 - SECTION_MIN_Y) as usize] = Some(ChunkSection {
            y: 1,
            block_palette: vec!["minecraft:stone".into()],
            block_indices: vec![0; 4096],
            biome_palette: vec!["minecraft:plains".into()],
            biome_indices: vec![0; 64],
            sky_light: Some(sl),
        });
        secs0[(2 - SECTION_MIN_Y) as usize] = Some(ChunkSection {
            y: 2,
            block_palette: vec!["minecraft:stone".into()],
            block_indices: vec![0; 4096],
            biome_palette: vec!["minecraft:plains".into()],
            biome_indices: vec![0; 64],
            sky_light: Some([0u8; 2048]),
        });
        chunks[0] = Some(ChunkData {
            cx: 0,
            cz: 0,
            x_pos: 0,
            z_pos: 0,
            y_pos: -4,
            timestamp: 1,
            ocean_floor: Some([40; 256]),
            sections: secs0,
            copycat_overrides: vec![],
        });

        // Neighbor chunk 1 (cx=1, cz=0): has SkyLight in section Y=1 all 0, ocean_floor = 40.
        // Block at (0, 20, 4) in chunk 1 touches sunlit (15, 20, 4) in chunk 0!
        let mut secs1 = vec![None; SECTIONS_COUNT];
        secs1[(1 - SECTION_MIN_Y) as usize] = Some(ChunkSection {
            y: 1,
            block_palette: vec!["minecraft:stone".into()],
            block_indices: vec![0; 4096],
            biome_palette: vec!["minecraft:plains".into()],
            biome_indices: vec![0; 64],
            sky_light: Some([0u8; 2048]),
        });
        chunks[1] = Some(ChunkData {
            cx: 1,
            cz: 0,
            x_pos: 1,
            z_pos: 0,
            y_pos: -4,
            timestamp: 1,
            ocean_floor: Some([40; 256]),
            sections: secs1,
            copycat_overrides: vec![],
        });

        RegionData {
            rx: 0,
            rz: 0,
            timestamps: [0; 1024],
            chunks,
        }
    }

    #[test]
    fn test_skylight_fallback_and_cross_chunk_neighbor() {
        let region = make_synthetic_region();
        let view = RegionLightView::new(&region, CaveCullConfig::default());

        // Above max_sl_sec (Y=2 -> max=2; Y=3 -> y=48..63) defaults to 15
        assert_eq!(view.effective_skylight(0, 0, 0, 48, 0), 15);
        // At/below max_sl_sec without SkyLight (Y=0 -> y=0..15) defaults to 0
        assert_eq!(view.effective_skylight(0, 0, 0, 10, 0), 0);

        // Deep underground (y=10, ocean_floor=40, skylight=0) -> culled
        assert!(!view.should_keep(0, 0, 0, 10, 0));
        // Within ocean_floor + (-5) => 40 - 5 = 35 -> kept
        assert!(view.should_keep(0, 0, 0, 35, 0));
        assert!(!view.should_keep(0, 0, 0, 34, 0));
        // Above remove_caves_below_y=55 -> kept
        assert!(view.should_keep(0, 0, 0, 55, 0));

        // Cross-chunk neighbor: chunk 1 at (0, 20, 4) borders chunk 0 (15, 20, 4) where skylight=5
        assert!(view.should_keep(1, 0, 0, 20, 4));
        // Chunk 1 at (1, 20, 4) does not touch any skylight > 0 -> culled
        assert!(!view.should_keep(1, 0, 1, 20, 4));
    }

    #[test]
    fn test_disable_culling_keeps_all() {
        let region = make_synthetic_region();
        let cfg = CaveCullConfig {
            enabled: false,
            ..Default::default()
        };
        let view = RegionLightView::new(&region, cfg);
        assert!(view.should_keep(0, 0, 0, -60, 0));
    }

    #[test]
    fn test_deep_ocean_underwater_plants_and_waterlogged_blocks_kept() {
        // Deep ocean chunk: ocean_floor = 20, skylight = 0 at y = 16..31 (deep water),
        // remove_caves_below_y = 55, cave_detection_ocean_floor = -5 -> keep everything y >= 15.
        let mut chunks: Vec<Option<ChunkData>> = vec![None; 1024];
        let mut secs = vec![None; SECTIONS_COUNT];
        secs[(1 - SECTION_MIN_Y) as usize] = Some(ChunkSection {
            y: 1, // y = 16..31
            block_palette: vec![
                "minecraft:water,level=0".into(),
                "minecraft:seagrass".into(),
                "minecraft:tall_seagrass,half=lower".into(),
                "minecraft:kelp,age=4".into(),
                "minecraft:kelp_plant".into(),
                "minecraft:bubble_column,drag=true".into(),
                "minecraft:oak_stairs,facing=north,half=bottom,shape=straight,waterlogged=true"
                    .into(),
            ],
            block_indices: vec![0; 4096],
            biome_palette: vec!["minecraft:deep_ocean".into()],
            biome_indices: vec![0; 64],
            sky_light: Some([0u8; 2048]),
        });
        chunks[0] = Some(ChunkData {
            cx: 0,
            cz: 0,
            x_pos: 0,
            z_pos: 0,
            y_pos: -4,
            timestamp: 1,
            ocean_floor: Some([20; 256]),
            sections: secs,
            copycat_overrides: vec![],
        });
        let region = RegionData {
            rx: 0,
            rz: 0,
            timestamps: [0; 1024],
            chunks,
        };
        let view = RegionLightView::new(&region, CaveCullConfig::default());

        // Seabed (y=20) and underwater plants / waterlogged blocks (y=20..31) must ALL be kept!
        for y in 15..=31 {
            assert!(
                view.should_keep_state(0, 0, 5, y, 5, true),
                "deep ocean block at y={y} (ocean_floor=20) must be kept"
            );
        }
        // Deep cave below seabed - 5 (y=14) with 0 skylight is still culled
        assert!(!view.should_keep_state(0, 0, 5, 14, 5, false));
    }

    #[test]
    fn test_floating_island_over_deep_ocean_preserves_ocean_and_seabed() {
        // Floating island at Y=130..145 pushes Minecraft's OCEAN_FLOOR heightmap to 145
        // and blocks vertical skylight underneath it (SkyLight=0 in ocean below Y=62).
        // Ocean water sits at Y=26..62, solid seabed at Y=25, enclosed cave below Y=20.
        let mut chunks: Vec<Option<ChunkData>> = vec![None; 1024];
        let mut secs = vec![None; SECTIONS_COUNT];

        // Section Y=1 (y=16..31): y=16..25 solid stone/gravel (0), y=26..31 water (1)
        let mut idx_s1 = vec![0u16; 4096];
        for y_l in 10..16 {
            for z in 0..16 {
                for x in 0..16 {
                    idx_s1[(y_l << 8) | (z << 4) | x] = 1;
                }
            }
        }
        secs[(1 - SECTION_MIN_Y) as usize] = Some(ChunkSection {
            y: 1,
            block_palette: vec!["minecraft:gravel".into(), "minecraft:water,level=0".into()],
            block_indices: idx_s1,
            biome_palette: vec!["minecraft:deep_ocean".into()],
            biome_indices: vec![0; 64],
            sky_light: Some([0u8; 2048]),
        });

        // Section Y=2 (y=32..47): all water
        secs[(2 - SECTION_MIN_Y) as usize] = Some(ChunkSection {
            y: 2,
            block_palette: vec!["minecraft:water,level=0".into()],
            block_indices: vec![0; 4096],
            biome_palette: vec!["minecraft:deep_ocean".into()],
            biome_indices: vec![0; 64],
            sky_light: Some([0u8; 2048]),
        });

        // Section Y=3 (y=48..63): y=48..62 water (0), y=63 air (1)
        let mut idx_s3 = vec![0u16; 4096];
        for z in 0..16 {
            for x in 0..16 {
                idx_s3[(15 << 8) | (z << 4) | x] = 1;
            }
        }
        secs[(3 - SECTION_MIN_Y) as usize] = Some(ChunkSection {
            y: 3,
            block_palette: vec!["minecraft:water,level=0".into(), "minecraft:air".into()],
            block_indices: idx_s3,
            biome_palette: vec!["minecraft:deep_ocean".into()],
            biome_indices: vec![0; 64],
            sky_light: Some([0u8; 2048]),
        });

        // Section Y=8 (y=128..143): floating island stone
        secs[(8 - SECTION_MIN_Y) as usize] = Some(ChunkSection {
            y: 8,
            block_palette: vec!["minecraft:stone".into()],
            block_indices: vec![0; 4096],
            biome_palette: vec!["minecraft:deep_ocean".into()],
            biome_indices: vec![0; 64],
            sky_light: Some([0u8; 2048]),
        });

        chunks[0] = Some(ChunkData {
            cx: 0,
            cz: 0,
            x_pos: 0,
            z_pos: 0,
            y_pos: -4,
            timestamp: 1,
            ocean_floor: Some([145; 256]), // Pushed high by floating island!
            sections: secs,
            copycat_overrides: vec![],
        });

        let region = RegionData {
            rx: 0,
            rz: 0,
            timestamps: [0; 1024],
            chunks,
        };
        let view = RegionLightView::new(&region, CaveCullConfig::default());

        // Effective ocean floor must resolve to true seabed Y=25, NOT 145!
        assert_eq!(view.ocean_floor_y(0, 0, 5, 5), Some(25));
        // Floating island (Y=135) kept
        assert!(view.should_keep(0, 0, 5, 135, 5));
        // Shaded ocean water & seabed under floating island (Y=20..62) ALL kept!
        for y in 20..=62 {
            assert!(
                view.should_keep_state(0, 0, 5, y, 5, y >= 26),
                "shaded ocean/seabed at y={y} under floating island must be kept"
            );
        }
        // Deep enclosed cave below true seabed - 5 (Y=19) still culled!
        assert!(!view.should_keep_state(0, 0, 5, 19, 5, false));
    }

    #[test]
    #[ignore = "requires local KRYEIT_MAPPER_WORLD dataset"]
    fn test_cull_real_region_r_minus1_0() {
        let Some(world) = std::env::var_os("KRYEIT_MAPPER_WORLD") else {
            return;
        };
        let path = PathBuf::from(world).join("region/r.-1.0.mca");
        if !path.exists() {
            return;
        }
        let region = read_region_file(&path).expect("read r.-1.0.mca");
        let view = RegionLightView::new(&region, CaveCullConfig::default());
        // Deep underground in chunk (0, 0) at y=-40 should be culled, surface y=70 kept
        assert!(!view.should_keep(0, 0, 8, -40, 8));
        assert!(view.should_keep(0, 0, 8, 70, 8));
    }
}
