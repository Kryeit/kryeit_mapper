//! Assembled Create contraptions (windmills, bearings, pistons, pulleys, elevators,
//! gantries), read from `<dimension>/entities/r.X.Z.mca`.
//!
//! While a contraption is assembled its blocks live in an entity, so the region file has
//! a hole there. This puts them back as ordinary blocks, standing still at angle 0, the
//! way they were built. Trains and minecart contraptions move around and are left out.

use crate::nbt::{
    canonicalize_block_state, decompress_chunk_payload, parse_copycat_override, parse_nbt,
    CopycatOverride, NbtError, NbtTag, RegionData, SECTIONS_COUNT, SECTION_MIN_Y,
};
use crate::packer::is_air_state;
use std::collections::HashMap;
use std::path::Path;

type Compound = HashMap<String, NbtTag>;

/// Entities this far (in chunks) outside the region can still reach into it.
const REACH_CHUNKS: i32 = 8;

const KINDS: [&str; 2] = ["create:stationary_contraption", "create:gantry_contraption"];

#[derive(Debug, Clone, PartialEq)]
pub struct ContraptionBlock {
    pub pos: [i32; 3],
    pub state: String,
    pub copycat: Option<CopycatOverride>,
}

/// Put every contraption that reaches into `region` back into it. `entities_dir` may be
/// missing. Returns the number of blocks placed.
pub fn bake_contraptions(region: &mut RegionData, entities_dir: &Path) -> usize {
    let mut placed = 0;
    for block in read_contraptions(entities_dir, region.rx, region.rz) {
        placed += place(region, block) as usize;
    }
    placed
}

/// The blocks of all contraptions in and right around region `(rx, rz)`. Chunks that
/// can't be read are reported and skipped: they must not stop the region from packing.
pub fn read_contraptions(entities_dir: &Path, rx: i32, rz: i32) -> Vec<ContraptionBlock> {
    let near = |c: i32, r: i32| (r * 32 - REACH_CHUNKS..(r + 1) * 32 + REACH_CHUNKS).contains(&c);
    let mut out = Vec::new();
    for fz in rz - 1..=rz + 1 {
        for fx in rx - 1..=rx + 1 {
            let path = entities_dir.join(format!("r.{fx}.{fz}.mca"));
            let Ok(data) = std::fs::read(&path) else {
                continue;
            };
            for idx in 0..1024 {
                let (cx, cz) = (fx * 32 + idx % 32, fz * 32 + idx / 32);
                if !near(cx, rx) || !near(cz, rz) {
                    continue;
                }
                let found = raw_chunk(&data, idx as usize, entities_dir, cx, cz).and_then(|raw| {
                    if let Some(raw) = raw {
                        read_entity_chunk(&raw, &mut out)?;
                    }
                    Ok(())
                });
                if let Err(e) = found {
                    eprintln!("{}: entity chunk {cx},{cz} skipped: {e}", path.display());
                }
            }
        }
    }
    out
}

fn raw_chunk(
    data: &[u8],
    idx: usize,
    dir: &Path,
    cx: i32,
    cz: i32,
) -> Result<Option<Vec<u8>>, NbtError> {
    let bad = || NbtError::InvalidRegion("entity chunk out of bounds".to_string());
    let u32_at = |at: usize| {
        let b = data.get(at..at + 4)?;
        Some(u32::from_be_bytes([b[0], b[1], b[2], b[3]]) as usize)
    };
    // Minecraft leaves empty files behind for regions without entities.
    let at = match u32_at(idx * 4) {
        None | Some(0) => return Ok(None),
        Some(loc) => (loc >> 8) * 4096,
    };
    let len = u32_at(at).filter(|&l| l > 0).ok_or_else(bad)?;
    let body = data.get(at + 4..at + 4 + len).ok_or_else(bad)?;
    // Chunks over 1 MB (a huge contraption) are kept in a file of their own.
    if body[0] & 0x80 != 0 {
        let big = std::fs::read(dir.join(format!("c.{cx}.{cz}.mcc")))?;
        return decompress_chunk_payload(body[0] & 0x7f, &big).map(Some);
    }
    decompress_chunk_payload(body[0], &body[1..]).map(Some)
}

fn read_entity_chunk(raw: &[u8], out: &mut Vec<ContraptionBlock>) -> Result<(), NbtError> {
    // Most entity chunks only hold animals and item frames.
    if !raw.windows(12).any(|w| w == b"_contraption") {
        return Ok(());
    }
    let (_, root) = parse_nbt(raw)?;
    let entities = root.as_compound().and_then(|r| r.get("Entities"));
    for entity in entities.and_then(|e| e.as_list()).unwrap_or_default() {
        if let Some(e) = entity.as_compound() {
            read_entity(e, out);
        }
    }
    Ok(())
}

fn read_entity(entity: &Compound, out: &mut Vec<ContraptionBlock>) -> Option<()> {
    if !KINDS.contains(&entity.get("id")?.as_str()?) {
        return None;
    }
    // Blocks are saved relative to the entity. One that is moving is between two blocks.
    let pos = entity.get("Pos")?.as_list()?;
    let mut anchor = [0i32; 3];
    for (a, p) in anchor.iter_mut().zip(pos) {
        *a = p.as_f64()?.round() as i32;
    }

    let blocks = entity.get("Contraption")?.as_compound()?;
    let blocks = blocks.get("Blocks")?.as_compound()?;
    let palette: Vec<Option<String>> = blocks
        .get("Palette")?
        .as_list()?
        .iter()
        .map(|s| canonicalize_block_state(s.as_compound()?))
        .collect();

    for block in blocks.get("BlockList")?.as_list()? {
        let Some(b) = block.as_compound() else {
            continue;
        };
        let state = b.get("State").and_then(|s| s.as_i32());
        let state = state.and_then(|i| palette.get(i as usize)?.clone());
        let (Some(at), Some(state)) = (b.get("Pos").and_then(|p| p.as_i64()), state) else {
            continue;
        };
        if is_air_state(&state) {
            continue;
        }
        // BlockPos.asLong: 26 bits x, 26 bits z, 12 bits y.
        let pos = [
            anchor[0] + (at >> 38) as i32,
            anchor[1] + (at << 52 >> 52) as i32,
            anchor[2] + (at << 26 >> 38) as i32,
        ];
        let copycat = b.get("Data").and_then(|d| d.as_compound()).and_then(|d| {
            // Create drops the coordinates from the block entity when it assembles.
            let mut d = d.clone();
            for (key, v) in ["x", "y", "z"].into_iter().zip(pos) {
                d.insert(key.to_string(), NbtTag::Int(v));
            }
            parse_copycat_override(&d)
        });
        out.push(ContraptionBlock {
            pos,
            state,
            copycat,
        });
    }
    Some(())
}

/// Only fills air and water, so a contraption never hides what the world has there.
fn place(region: &mut RegionData, block: ContraptionBlock) -> bool {
    let [x, y, z] = block.pos;
    let (cx, cz) = (x.div_euclid(16), z.div_euclid(16));
    if (cx.div_euclid(32), cz.div_euclid(32)) != (region.rx, region.rz) {
        return false;
    }
    let sy = y.div_euclid(16) - SECTION_MIN_Y as i32;
    if !(0..SECTIONS_COUNT as i32).contains(&sy) {
        return false;
    }
    let idx = (cz.rem_euclid(32) * 32 + cx.rem_euclid(32)) as usize;
    let Some(chunk) = region.chunks[idx].as_mut() else {
        return false;
    };
    let Some(Some(section)) = chunk.sections.get_mut(sy as usize) else {
        return false;
    };

    let voxel = ((y.rem_euclid(16) << 8) | (z.rem_euclid(16) << 4) | x.rem_euclid(16)) as usize;
    let Some(old) = section
        .block_palette
        .get(section.block_indices[voxel] as usize)
    else {
        return false;
    };
    let in_water = old == "minecraft:water" || old.starts_with("minecraft:water,");
    if !in_water && !is_air_state(old) {
        return false;
    }
    let state = if in_water {
        block.state.replace("waterlogged=false", "waterlogged=true")
    } else {
        block.state
    };

    let known = section.block_palette.iter().position(|s| *s == state);
    section.block_indices[voxel] = known.unwrap_or_else(|| {
        section.block_palette.push(state);
        section.block_palette.len() - 1
    }) as u16;
    chunk.copycat_overrides.extend(block.copycat);
    true
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::nbt::{ChunkData, ChunkSection};
    use flate2::{write::ZlibEncoder, Compression};
    use std::io::Write;

    // Just enough of an NBT writer to build a test file.
    pub(crate) fn name(tag: u8, key: &str) -> Vec<u8> {
        let mut o = vec![tag];
        o.extend((key.len() as u16).to_be_bytes());
        o.extend(key.as_bytes());
        o
    }
    pub(crate) fn string(key: &str, v: &str) -> Vec<u8> {
        let mut o = name(8, key);
        o.extend((v.len() as u16).to_be_bytes());
        o.extend(v.as_bytes());
        o
    }
    pub(crate) fn compound(key: &str, body: &[Vec<u8>]) -> Vec<u8> {
        [name(10, key), body.concat(), vec![0]].concat()
    }
    /// Each item is a payload; compounds come as their fields plus the closing 0.
    pub(crate) fn list(key: &str, tag: u8, items: &[Vec<u8>]) -> Vec<u8> {
        let mut o = name(9, key);
        o.push(tag);
        o.extend((items.len() as i32).to_be_bytes());
        o.extend(items.concat());
        o
    }
    pub(crate) fn item(body: &[Vec<u8>]) -> Vec<u8> {
        [body.concat(), vec![0]].concat()
    }
    fn block(pos: [i64; 3], state: i32, data: Option<Vec<u8>>) -> Vec<u8> {
        let long = (pos[0] & 0x3ffffff) << 38 | (pos[2] & 0x3ffffff) << 12 | (pos[1] & 0xfff);
        let mut o = [name(4, "Pos"), long.to_be_bytes().to_vec()].concat();
        o.extend([name(3, "State"), state.to_be_bytes().to_vec()].concat());
        o.extend(data.unwrap_or_default());
        item(&[o])
    }
    fn entity(id: &str, pos: [f64; 3], blocks: &[Vec<u8>]) -> Vec<u8> {
        let doubles: Vec<_> = pos.iter().map(|p| p.to_be_bytes().to_vec()).collect();
        let palette = [
            item(&[string("Name", "minecraft:air")]),
            item(&[
                string("Name", "create:white_sail"),
                compound(
                    "Properties",
                    &[string("waterlogged", "false"), string("facing", "north")],
                ),
            ]),
            item(&[string("Name", "create:copycat_panel")]),
        ];
        let blocks = [list("Palette", 10, &palette), list("BlockList", 10, blocks)];
        item(&[
            string("id", id),
            list("Pos", 6, &doubles),
            compound("Contraption", &[compound("Blocks", &blocks)]),
        ])
    }
    /// An entity file with one chunk in slot `idx`.
    fn entity_file(idx: usize, entities: &[Vec<u8>]) -> Vec<u8> {
        let raw = compound("", &[list("Entities", 10, entities)]);
        let mut z = ZlibEncoder::new(Vec::new(), Compression::fast());
        z.write_all(&raw).unwrap();
        let z = z.finish().unwrap();
        let mut file = vec![0u8; 8192];
        file[idx * 4..idx * 4 + 4].copy_from_slice(&(2u32 << 8 | 1).to_be_bytes());
        file.extend((z.len() as u32 + 1).to_be_bytes());
        file.push(2);
        file.extend(z);
        file
    }

    /// Region 0,0 with its first and last chunk: stone at y 64, water at y 65, air above.
    fn region() -> RegionData {
        let mut chunks = vec![None; 1024];
        for idx in [0, 1023] {
            let mut sections = vec![None; SECTIONS_COUNT];
            let mut block_indices = vec![0u16; 4096];
            block_indices[..256].fill(1);
            block_indices[256..512].fill(2);
            sections[(4 - SECTION_MIN_Y) as usize] = Some(ChunkSection {
                y: 4,
                block_palette: [
                    "minecraft:air",
                    "minecraft:stone",
                    "minecraft:water,level=0",
                ]
                .map(String::from)
                .to_vec(),
                block_indices,
                biome_palette: vec!["minecraft:plains".to_string()],
                biome_indices: vec![0; 64],
                sky_light: None,
            });
            chunks[idx] = Some(ChunkData {
                cx: idx % 32,
                cz: idx / 32,
                x_pos: (idx % 32) as i32,
                z_pos: (idx / 32) as i32,
                y_pos: -4,
                timestamp: 0,
                ocean_floor: None,
                sections,
                copycat_overrides: Vec::new(),
            });
        }
        RegionData {
            rx: 0,
            rz: 0,
            timestamps: [0; 1024],
            chunks,
        }
    }
    fn state_at(region: &RegionData, [x, y, z]: [usize; 3]) -> &str {
        let chunk = region.chunks[z / 16 * 32 + x / 16].as_ref().unwrap();
        let sec = chunk.sections[y / 16 + 4].as_ref().unwrap();
        &sec.block_palette[sec.block_indices[((y % 16) << 8) | ((z % 16) << 4) | (x % 16)] as usize]
    }

    #[test]
    fn contraptions_are_put_back_into_the_region() {
        let dir = std::env::temp_dir().join(format!("kt_contraptions_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let material = compound(
            "Data",
            &[compound(
                "Material",
                &[string("Name", "minecraft:oak_planks")],
            )],
        );
        let here = [
            entity(
                "create:stationary_contraption",
                [5.0, 70.0, 5.0],
                &[
                    block([0, 0, 0], 1, None),
                    block([-2, -3, 1], 2, Some(material)),
                    block([1, 0, 0], 0, None),   // air
                    block([0, -5, 0], 1, None),  // in water
                    block([0, -6, 0], 1, None),  // in stone
                    block([0, 900, 0], 1, None), // above the world
                ],
            ),
            entity(
                "create:carriage_contraption",
                [9.0, 70.0, 9.0],
                &[block([0, 0, 0], 1, None)],
            ),
        ];
        // A windmill standing in region 1,1 that reaches over the corner.
        let next = [entity(
            "create:stationary_contraption",
            [513.0, 70.0, 513.0],
            &[block([-2, 1, -3], 1, None), block([0, 0, 0], 1, None)],
        )];
        std::fs::write(dir.join("r.0.0.mca"), entity_file(0, &here)).unwrap();
        std::fs::write(dir.join("r.1.1.mca"), entity_file(0, &next)).unwrap();
        std::fs::write(dir.join("r.-1.0.mca"), b"").unwrap();
        std::fs::write(dir.join("r.0.-1.mca"), vec![0xffu8; 9000]).unwrap(); // broken

        let mut region = region();
        let placed = bake_contraptions(&mut region, &dir);
        std::fs::remove_dir_all(&dir).unwrap();

        assert_eq!(placed, 4);
        let sail = "create:white_sail,facing=north,waterlogged=false";
        assert_eq!(state_at(&region, [5, 70, 5]), sail);
        assert_eq!(state_at(&region, [511, 71, 510]), sail);
        assert_eq!(state_at(&region, [3, 67, 6]), "create:copycat_panel");
        assert_eq!(state_at(&region, [6, 70, 5]), "minecraft:air");
        assert_eq!(state_at(&region, [9, 70, 9]), "minecraft:air");
        assert_eq!(
            state_at(&region, [5, 65, 5]),
            "create:white_sail,facing=north,waterlogged=true"
        );
        assert_eq!(state_at(&region, [5, 64, 5]), "minecraft:stone");
        assert_eq!(
            region.chunks[0].as_ref().unwrap().copycat_overrides,
            [CopycatOverride {
                x: 3,
                y: 67,
                z: 6,
                override_str: ">minecraft:oak_planks".to_string()
            }]
        );
    }

    /// `KRYEIT_ENTITIES=<dir> cargo test real_entity_files -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn real_entity_files() {
        let Some(dir) = std::env::var_os("KRYEIT_ENTITIES") else {
            return;
        };
        for entry in std::fs::read_dir(&dir).unwrap().flatten() {
            if let Some((rx, rz)) = crate::nbt::parse_region_coords(&entry.path()) {
                let blocks = read_contraptions(Path::new(&dir), rx, rz);
                println!("r.{rx}.{rz}: {} contraption blocks nearby", blocks.len());
            }
        }
    }
}
