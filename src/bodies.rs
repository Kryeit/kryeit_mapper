//! Create Aeronautics ships (Sable "sublevels"), read from `<dimension>/sublevels/`.
//!
//! A ship can stand at any angle, so its blocks can't go into the region grid. Every ship
//! is packed into a `KT1d` file of its own (`docs/DYNAMIC_BODIES_ARCHITECTURE.md`), and
//! `bodies_index.json` says where each one was when the world was last saved.
//!
//! The folder holds two kinds of files per region:
//! - `r.X.Z.slvlr`: for every chunk the ships parked there, as pointers
//! - `r.X.Z.N.slvls`: the ships themselves
//!
//! Both start with 1024 big-endian `offset << 8 | length` entries counted in sectors, and
//! every entry is an `i32` length, a type byte and gzipped NBT.

use crate::nbt::{
    canonicalize_block_state, ceil_log2, decompress_chunk_payload, parse_copycat_override,
    parse_nbt, unpack_non_spanning, NbtError, NbtTag, SECTION_MIN_Y,
};
use crate::packer::{is_air_state, write_deflate_part};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;

pub const BODIES_INDEX_FILENAME: &str = "bodies_index.json";
pub const BODIES_DIR: &str = "bodies";

const KIND_SABLE_SUBLEVEL: u8 = 1;
const POINTER_SECTOR: usize = 128;
const SHIP_SECTOR: usize = 4096;
const EXTERNAL: u8 = 16;

type Compound = HashMap<String, NbtTag>;

/// `world = quat * (p - pivot) + pos`, with `p` and `pivot` in the body's own blocks.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Pose {
    pub pos: [f64; 3],
    /// x, y, z, w
    pub quat: [f64; 4],
}

/// One entry of `bodies_index.json` and `GET /api/bodies`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BodySummary {
    pub id: String,
    pub kind: String,
    pub content_hash: String,
    /// The blocks' box in the body's own coordinates, `max` exclusive.
    pub min: [i32; 3],
    pub max: [i32; 3],
    pub pivot: [f64; 3],
    pub pose: Pose,
}

/// A ship's blocks. Coordinates start at the corner of its lowest section.
#[derive(Debug, Clone, PartialEq)]
pub struct Ship {
    pub id: String,
    pub pose: Pose,
    pub pivot: [f64; 3],
    pub min: [i32; 3],
    pub max: [i32; 3],
    /// State `n` in a section is `palette[n - 1]`, 0 is air.
    pub palette: Vec<String>,
    /// By section position, 4096 states in YZX order.
    pub sections: BTreeMap<[i32; 3], Vec<u16>>,
}

fn bad(what: &str) -> NbtError {
    NbtError::InvalidRegion(what.to_string())
}

/// The NBT in slot `idx`, or `None` when it is empty.
fn read_slot(
    data: &[u8],
    idx: usize,
    sector: usize,
    external: &[String],
    dir: &Path,
) -> Result<Option<Compound>, NbtError> {
    let u32_at = |at: usize| {
        let b = data.get(at..at + 4)?;
        Some(u32::from_be_bytes([b[0], b[1], b[2], b[3]]) as usize)
    };
    let at = match u32_at(idx * 4) {
        None | Some(0) => return Ok(None),
        Some(span) => (span >> 8) * sector,
    };
    let len = u32_at(at).filter(|&l| l > 0);
    let len = len.ok_or_else(|| bad("entry out of bounds"))?;
    let body = data.get(at + 4..).and_then(|d| d.get(..len));
    let body = body.ok_or_else(|| bad("entry out of bounds"))?;

    // What doesn't fit into 255 sectors is kept in a file of its own.
    let raw = if body[0] & EXTERNAL != 0 {
        let big = external
            .iter()
            .find_map(|d| std::fs::read(dir.join(d).join(format!("{idx}.slvl"))).ok());
        decompress_chunk_payload(1, &big.ok_or_else(|| bad("external file missing"))?)?
    } else {
        decompress_chunk_payload(1, &body[1..])?
    };
    match parse_nbt(&raw)?.1 {
        NbtTag::Compound(c) => Ok(Some(c)),
        _ => Err(bad("entry is not a compound")),
    }
}

/// All ships of a dimension. What can't be read is reported and skipped.
pub fn read_ships(dimension: &Path) -> Vec<Ship> {
    let dir = dimension.join("sublevels");
    let min_section = if dimension.ends_with("DIM-1") || dimension.ends_with("DIM1") {
        0
    } else {
        SECTION_MIN_Y as i32
    };
    let mut names: Vec<String> = std::fs::read_dir(&dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| n.ends_with(".slvlr"))
        .collect();
    names.sort();

    let mut ships = Vec::new();
    let mut seen = HashSet::new();
    for name in names {
        let region = name.trim_end_matches(".slvlr");
        let index = match std::fs::read(dir.join(&name)) {
            Ok(d) => d,
            Err(e) => {
                eprintln!("{name}: ships skipped: {e}");
                continue;
            }
        };
        let mut files: HashMap<i32, Vec<u8>> = HashMap::new();
        for chunk in 0..1024 {
            let external = [format!("{region}.r")];
            let pointers = match read_slot(&index, chunk, POINTER_SECTOR, &external, &dir) {
                Ok(c) => c,
                Err(e) => {
                    eprintln!("{name}: chunk {chunk} skipped: {e}");
                    continue;
                }
            };
            let pointers = pointers.as_ref().and_then(|c| c.get("pointers"));
            for &p in pointers.and_then(|p| p.as_int_array()).unwrap_or_default() {
                let (file, slot) = (p >> 16, (p & 0xffff) as usize);
                let data = files.entry(file).or_insert_with(|| {
                    std::fs::read(dir.join(format!("{region}.{file}.slvls"))).unwrap_or_default()
                });
                let external = [format!("{region}.{file}.s"), format!("{region}.r")];
                let ship = if slot < 1024 {
                    read_slot(data, slot, SHIP_SECTOR, &external, &dir)
                } else {
                    Err(bad("slot out of bounds"))
                };
                match ship {
                    Ok(Some(tag)) => match read_ship(&tag, min_section) {
                        Some(s) if s.sections.is_empty() => {}
                        Some(s) if seen.insert(s.id.clone()) => ships.push(s),
                        Some(_) => {}
                        None => eprintln!("{region}.{file}.slvls: ship {slot} is incomplete"),
                    },
                    Ok(None) => eprintln!("{region}.{file}.slvls: ship {slot} is missing"),
                    Err(e) => eprintln!("{region}.{file}.slvls: ship {slot} skipped: {e}"),
                }
            }
        }
    }
    ships.sort_by(|a, b| a.id.cmp(&b.id));
    ships
}

fn numbers<const N: usize>(tag: &Compound, key: &str, names: [&str; N]) -> Option<[f64; N]> {
    let c = tag.get(key)?.as_compound()?;
    let mut out = [0.0; N];
    for (o, name) in out.iter_mut().zip(names) {
        *o = c.get(name)?.as_f64().filter(|v| v.is_finite())?;
    }
    Some(out)
}

fn read_ship(tag: &Compound, min_section: i32) -> Option<Ship> {
    let id: String = tag
        .get("uuid")?
        .as_int_array()?
        .iter()
        .map(|i| format!("{i:08x}"))
        .collect();
    let pose = tag.get("pose")?.as_compound()?;
    let pos = numbers(pose, "position", ["x", "y", "z"])?;
    let mut quat = numbers(pose, "orientation", ["x", "y", "z", "w"])?;
    let norm = quat.iter().map(|q| q * q).sum::<f64>().sqrt();
    if norm < 1e-6 {
        return None;
    }
    quat.iter_mut().for_each(|q| *q /= norm);
    let mut pivot = numbers(pose, "rotation_point", ["x", "y", "z"])?;

    let plot = tag.get("plot")?.as_compound()?;
    // Ships are built far out in the world, each on a plot of its own that is aligned to
    // its size. y is the same there as on the plot.
    let log_size = plot.get("log_size").and_then(|v| v.as_i32()).unwrap_or(7);
    let plot_blocks = 16i32 << log_size.clamp(0, 16);
    pivot[0] = pivot[0].rem_euclid(plot_blocks as f64);
    pivot[2] = pivot[2].rem_euclid(plot_blocks as f64);

    let mut palette = Vec::new();
    let mut ids = HashMap::new();
    let mut id_of = |state: String| -> u16 {
        *ids.entry(state).or_insert_with_key(|s| {
            palette.push(s.clone());
            palette.len() as u16
        })
    };

    let mut sections: BTreeMap<[i32; 3], Vec<u16>> = BTreeMap::new();
    let mut materials = Vec::new();
    for (key, chunk) in plot.get("chunks")?.as_compound()? {
        let (Ok(key), Some(chunk)) = (key.parse::<i64>(), chunk.as_compound()) else {
            continue;
        };
        // ChunkPos.asLong: x in the low half, z in the high one.
        let (cx, cz) = (key as i32, (key >> 32) as i32);
        let list = chunk.get("sections").and_then(|s| s.as_compound());
        for (index, section) in list.into_iter().flatten() {
            let (Ok(index), Some(section)) = (index.parse::<i32>(), section.as_compound()) else {
                continue;
            };
            if let Some(voxels) = read_section(section, &mut id_of) {
                sections.insert([cx, index + min_section, cz], voxels);
            }
        }
        let list = chunk.get("block_entities").and_then(|b| b.as_list());
        for be in list.unwrap_or_default() {
            materials.extend(be.as_compound().and_then(parse_copycat_override));
        }
    }

    // A copycat is a state of its own: `state|what it looks like`.
    drop(id_of);
    for m in materials {
        let (x, z) = (m.x.rem_euclid(plot_blocks), m.z.rem_euclid(plot_blocks));
        let at = ((m.y & 15) << 8 | (z & 15) << 4 | (x & 15)) as usize;
        let Some(section) = sections.get_mut(&[x >> 4, m.y >> 4, z >> 4]) else {
            continue;
        };
        if section[at] != 0 {
            let base = &palette[section[at] as usize - 1];
            if base.contains('|') {
                continue;
            }
            let state = format!("{base}|{}", m.override_str);
            section[at] = *ids.entry(state).or_insert_with_key(|s| {
                palette.push(s.clone());
                palette.len() as u16
            });
        }
    }

    // Compact the palette so undisguised copycat base states whose voxels were all overridden
    // are not emitted into the KT1d header (avoids compiling unused states in asset-worker).
    let mut remap = vec![0u16; palette.len() + 1];
    let mut compact_palette = Vec::new();
    for voxels in sections.values_mut() {
        for v in voxels.iter_mut() {
            if *v == 0 {
                continue;
            }
            let old = *v as usize;
            if remap[old] == 0 {
                compact_palette.push(palette[old - 1].clone());
                remap[old] = compact_palette.len() as u16;
            }
            *v = remap[old];
        }
    }
    let palette = compact_palette;

    let mut origin = [i32::MAX; 3];
    for at in sections.keys() {
        for (o, a) in origin.iter_mut().zip(at) {
            *o = (*o).min(*a);
        }
    }
    let (mut min, mut max) = ([i32::MAX; 3], [i32::MIN; 3]);
    let sections: BTreeMap<_, _> = sections
        .into_iter()
        .map(|(at, voxels)| {
            let at = [at[0] - origin[0], at[1] - origin[1], at[2] - origin[2]];
            for (i, _) in voxels.iter().enumerate().filter(|(_, &v)| v != 0) {
                let i = i as i32;
                let p = [
                    at[0] * 16 + (i & 15),
                    at[1] * 16 + (i >> 8),
                    at[2] * 16 + (i >> 4 & 15),
                ];
                for a in 0..3 {
                    min[a] = min[a].min(p[a]);
                    max[a] = max[a].max(p[a] + 1);
                }
            }
            (at, voxels)
        })
        .collect();
    if !sections.is_empty() {
        for (p, o) in pivot.iter_mut().zip(origin) {
            *p -= o as f64 * 16.0;
        }
    }
    Some(Ship {
        id,
        pose: Pose { pos, quat },
        pivot,
        min,
        max,
        palette,
        sections,
    })
}

/// 4096 state ids, or `None` for a section of air.
fn read_section(section: &Compound, id_of: &mut impl FnMut(String) -> u16) -> Option<Vec<u16>> {
    let states = section.get("block_states")?.as_compound()?;
    let palette: Vec<u16> = states
        .get("palette")?
        .as_list()?
        .iter()
        .map(|s| {
            let state = s.as_compound().and_then(canonicalize_block_state);
            state.filter(|s| !is_air_state(s)).map_or(0, &mut *id_of)
        })
        .collect();
    let voxels = match states.get("data").and_then(|d| d.as_long_array()) {
        Some(data) if palette.len() > 1 => {
            let bits = ceil_log2(palette.len()).max(4);
            unpack_non_spanning(data, bits, 4096, palette.len())
                .into_iter()
                .map(|i| palette.get(i as usize).copied().unwrap_or(0))
                .collect()
        }
        _ => vec![*palette.first()?; 4096],
    };
    voxels.iter().any(|&v| v != 0).then_some(voxels)
}

/// The ship as a `KT1d` file.
pub fn encode_kt1d(ship: &Ship) -> std::io::Result<Vec<u8>> {
    let mut head = Vec::new();
    head.extend(1u16.to_le_bytes());
    head.push(KIND_SABLE_SUBLEVEL);
    for p in ship.pivot {
        head.extend((p as f32).to_le_bytes());
    }
    for v in ship.min.iter().chain(&ship.max) {
        head.extend(v.to_le_bytes());
    }
    head.extend((ship.palette.len() as u16).to_le_bytes());
    for state in &ship.palette {
        head.extend((state.len() as u16).to_le_bytes());
        head.extend(state.as_bytes());
    }

    let mut body = Vec::new();
    body.extend((ship.sections.len() as u16).to_le_bytes());
    for (at, voxels) in &ship.sections {
        for a in at {
            body.extend((*a as i16).to_le_bytes());
        }
        let mut states = voxels.clone();
        states.sort_unstable();
        states.dedup();
        body.extend((states.len() as u16).to_le_bytes());
        for s in &states {
            body.extend(s.to_le_bytes());
        }
        if states.len() > 1 {
            for v in voxels {
                let i = states.binary_search(v).unwrap_or(0);
                if states.len() <= 256 {
                    body.push(i as u8);
                } else {
                    body.extend((i as u16).to_le_bytes());
                }
            }
        }
    }

    let mut out = b"KT1d".to_vec();
    write_deflate_part(&mut out, &head).map_err(std::io::Error::other)?;
    write_deflate_part(&mut out, &body).map_err(std::io::Error::other)?;
    Ok(out)
}

/// Packs all ships of `dimension` into `out_dir` and returns what was written. Ships that
/// are gone since the last time are removed.
pub fn pack_bodies(dimension: &Path, out_dir: &Path) -> std::io::Result<Vec<BodySummary>> {
    let dir = out_dir.join(BODIES_DIR);
    let mut list = Vec::new();
    let mut keep = HashSet::new();
    for ship in read_ships(dimension) {
        let bytes = encode_kt1d(&ship)?;
        let content_hash = format!("{:016x}", crate::server::fnv1a_64(&bytes));
        let name = format!("{content_hash}.kt1d");
        std::fs::create_dir_all(&dir)?;
        if !dir.join(&name).is_file() {
            write_atomic(&dir.join(&name), &bytes)?;
        }
        keep.insert(name);
        list.push(BodySummary {
            id: ship.id,
            kind: "sable_sublevel".to_string(),
            content_hash,
            min: ship.min,
            max: ship.max,
            pivot: ship.pivot,
            pose: ship.pose,
        });
    }
    let json = serde_json::to_vec(&list).map_err(std::io::Error::other)?;
    write_atomic(&out_dir.join(BODIES_INDEX_FILENAME), &json)?;
    for old in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
        let name = old.file_name().to_string_lossy().into_owned();
        if name.ends_with(".kt1d") && !keep.contains(&name) {
            std::fs::remove_file(old.path())?;
        }
    }
    Ok(list)
}

fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(&tmp, path)
}

/// The packed file with this hash. Anything that isn't a hash is refused.
pub fn read_body(out_dir: &Path, hash: &str) -> Option<Vec<u8>> {
    if hash.len() != 16 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    std::fs::read(out_dir.join(BODIES_DIR).join(format!("{hash}.kt1d"))).ok()
}

/// What the last pack wrote, as JSON. An empty list when there was none.
pub fn bodies_json(out_dir: &Path) -> serde_json::Value {
    std::fs::read(out_dir.join(BODIES_INDEX_FILENAME))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_else(|| serde_json::json!([]))
}

/// Number of indexed dynamic bodies in `bodies_index.json` (0 if missing/invalid).
pub fn bodies_count(out_dir: &Path) -> usize {
    bodies_json(out_dir)
        .as_array()
        .map(|a| a.len())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contraptions::tests::{compound, item, list, name, string};
    use flate2::{read::DeflateDecoder, write::GzEncoder, Compression};
    use std::io::{Read, Write};

    fn doubles(key: &str, names: &[&str], v: &[f64]) -> Vec<u8> {
        let fields: Vec<_> = names
            .iter()
            .zip(v)
            .map(|(n, v)| [name(6, n), v.to_be_bytes().to_vec()].concat())
            .collect();
        compound(key, &fields)
    }
    fn ints(key: &str, v: &[i32]) -> Vec<u8> {
        let mut o = name(11, key);
        o.extend((v.len() as i32).to_be_bytes());
        v.iter().for_each(|v| o.extend(v.to_be_bytes()));
        o
    }
    fn int(key: &str, v: i32) -> Vec<u8> {
        [name(3, key), v.to_be_bytes().to_vec()].concat()
    }
    /// Air, except for planks at 1,2,3 and a copycat at 4,2,3.
    fn section(index: &str) -> Vec<u8> {
        let mut data = [0u64; 256];
        for (x, state) in [(1, 1), (4, 2)] {
            let at = 2 << 8 | 3 << 4 | x;
            data[at / 16] |= state << (at % 16 * 4);
        }
        let mut longs = name(12, "data");
        longs.extend(256i32.to_be_bytes());
        data.iter().for_each(|d| longs.extend(d.to_be_bytes()));
        let palette = [
            "minecraft:air",
            "minecraft:oak_planks",
            "create:copycat_panel",
        ]
        .map(|n| item(&[string("Name", n)]));
        let states = compound("block_states", &[list("palette", 10, &palette), longs]);
        compound(index, &[states])
    }
    const PLOT: i32 = 2048 * 10_003;
    fn ship(uuid: i32, x: f64) -> Vec<u8> {
        let copycat = item(&[
            string("id", "create:copycat"),
            int("x", PLOT + 1024 + 4),
            int("y", 66),
            int("z", -PLOT + 1008 + 3),
            compound("Material", &[string("Name", "minecraft:stone")]),
        ]);
        let chunk = compound(
            // chunk 64, 63 of the plot
            &(63i64 << 32 | 64).to_string(),
            &[
                compound("sections", &[section("8"), section("9")]),
                list("block_entities", 10, &[copycat]),
            ],
        );
        let pivot = [PLOT as f64 + 1026.5, 70.0, -PLOT as f64 + 1010.5];
        compound(
            "",
            &[
                ints("uuid", &[uuid, 0, -1, 7]),
                compound("plot", &[int("log_size", 7), compound("chunks", &[chunk])]),
                compound(
                    "pose",
                    &[
                        doubles("position", &["x", "y", "z"], &[x, 90.5, -20.0]),
                        doubles("orientation", &["x", "y", "z", "w"], &[0.0, 2.0, 0.0, 0.0]),
                        doubles("rotation_point", &["x", "y", "z"], &pivot),
                    ],
                ),
            ],
        )
    }
    fn gz(raw: &[u8]) -> Vec<u8> {
        let mut z = GzEncoder::new(Vec::new(), Compression::fast());
        z.write_all(raw).unwrap();
        z.finish().unwrap()
    }
    /// A storage file with the given slots; a type of 16 writes an entry without data.
    fn storage(sector: usize, slots: &[(usize, u8, Vec<u8>)]) -> Vec<u8> {
        let mut file = vec![0u8; 4096];
        for (idx, kind, data) in slots {
            let at = file.len() / sector;
            let len = (data.len() + 5).div_ceil(sector);
            file[idx * 4..idx * 4 + 4].copy_from_slice(&((at << 8 | len) as u32).to_be_bytes());
            file.extend((data.len() as i32 + 1).to_be_bytes());
            file.push(*kind);
            file.extend(data);
            file.resize((at + len) * sector, 0);
        }
        file
    }

    #[test]
    fn ships_are_read_and_packed() {
        let world = std::env::temp_dir().join(format!("kt_bodies_{}", std::process::id()));
        let dir = world.join("sublevels");
        std::fs::create_dir_all(dir.join("r.0.-1.0.s")).unwrap();
        // Slot 3 is in no chunk's list: a leftover. Slot 9 doesn't exist.
        let pointers = gz(&compound("", &[ints("pointers", &[0, 1, 2, 9])]));
        std::fs::write(dir.join("r.0.-1.slvlr"), storage(128, &[(40, 1, pointers)])).unwrap();
        let ships = [
            (0, 1, gz(&ship(1, 5.0))),
            (1, 16, Vec::new()),
            (2, 1, b"broken".to_vec()),
            (3, 1, gz(&ship(4, 5.0))),
        ];
        std::fs::write(dir.join("r.0.-1.0.slvls"), storage(4096, &ships)).unwrap();
        std::fs::write(dir.join("r.0.-1.0.s/1.slvl"), gz(&ship(2, 6.0))).unwrap();
        std::fs::write(dir.join("r.5.5.slvlr"), b"").unwrap();

        let ships = read_ships(&world);
        let out = world.join("out");
        std::fs::create_dir_all(out.join(BODIES_DIR)).unwrap();
        std::fs::write(out.join(BODIES_DIR).join("gone.kt1d"), b"").unwrap();
        let list = pack_bodies(&world, &out).unwrap();
        let bytes = read_body(&out, &list[0].content_hash).unwrap();
        let files = std::fs::read_dir(out.join(BODIES_DIR)).unwrap().count();
        let json = bodies_json(&out);
        std::fs::remove_dir_all(&world).unwrap();

        assert_eq!(ships.len(), 2);
        let s = &ships[0];
        assert_eq!(s.id, "0000000100000000ffffffff00000007");
        assert_eq!(s.pose.pos, [5.0, 90.5, -20.0]);
        assert_eq!(s.pose.quat, [0.0, 1.0, 0.0, 0.0]);
        // Section index 8 is y 64, and the ship starts at its chunk's corner.
        assert_eq!(s.pivot, [2.5, 6.0, 2.5]);
        assert_eq!((s.min, s.max), ([1, 2, 3], [5, 19, 4]));
        let at = |sec: [i32; 3], x: usize| match s.sections[&sec][2 << 8 | 3 << 4 | x] {
            0 => "",
            id => &s.palette[id as usize - 1],
        };
        assert_eq!(at([0, 0, 0], 1), "minecraft:oak_planks");
        assert_eq!(at([0, 0, 0], 4), "create:copycat_panel|>minecraft:stone");
        assert_eq!(at([0, 1, 0], 4), "create:copycat_panel");
        assert_eq!(at([0, 0, 0], 5), "");

        // Same blocks, same file; the one from last time is gone.
        assert_eq!(list[0].content_hash, list[1].content_hash);
        assert_eq!(files, 1);
        assert_eq!(json[1]["pose"]["pos"][0], 6.0);
        assert!(read_body(&out, "../bodies_index").is_none());

        assert_eq!(&bytes[..4], b"KT1d");
        let len = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
        let mut head = Vec::new();
        let mut body = Vec::new();
        let z = &bytes[8..];
        DeflateDecoder::new(&z[..len])
            .read_to_end(&mut head)
            .unwrap();
        DeflateDecoder::new(&z[len + 4..])
            .read_to_end(&mut body)
            .unwrap();
        assert_eq!(head[..7], [1, 0, 1, 0, 0, 0x20, 0x40]); // version 1, kind 1, 2.5
        assert_eq!(body[..10], [2, 0, 0, 0, 0, 0, 0, 0, 3, 0]); // 2 sections, 0 0 0, 3 states
        assert_eq!(body.len(), 2 + 2 * (6 + 2 + 3 * 2 + 4096));
    }

    #[test]
    fn copycat_disguises_compact_unused_palette_and_support_multistate() {
        let mut data = [0u64; 256];
        // Voxel (1, 2, 3): copycat_panel -> disguised as railways:diorite_plated_locometal
        // Voxel (2, 2, 3): copycat_slab  -> multi-slot material_data (bottom + top)
        // Voxel (3, 2, 3): copycat_step  -> undisguised (Material = create:copycat_base)
        for (x, state) in [(1, 1u64), (2, 2u64), (3, 3u64)] {
            let at = 2 << 8 | 3 << 4 | x;
            data[at / 16] |= state << (at % 16 * 4);
        }
        let mut longs = name(12, "data");
        longs.extend(256i32.to_be_bytes());
        data.iter().for_each(|d| longs.extend(d.to_be_bytes()));

        let pal_entries = [
            item(&[string("Name", "minecraft:air")]),
            item(&[string("Name", "create:copycat_panel")]),
            item(&[
                string("Name", "copycats:copycat_slab"),
                compound(
                    "Properties",
                    &[
                        string("axis", "y"),
                        string("type", "double"),
                        string("waterlogged", "false"),
                    ],
                ),
            ]),
            item(&[string("Name", "create:copycat_step")]),
        ];
        let sec = compound(
            "8",
            &[compound(
                "block_states",
                &[list("palette", 10, &pal_entries), longs],
            )],
        );

        let be_panel = item(&[
            string("id", "create:copycat"),
            int("x", PLOT + 1024 + 1),
            int("y", 66),
            int("z", -PLOT + 1008 + 3),
            compound(
                "Material",
                &[string("Name", "railways:diorite_plated_locometal")],
            ),
        ]);
        let be_slab = item(&[
            string("id", "copycats:multistate_copycat"),
            int("x", PLOT + 1024 + 2),
            int("y", 66),
            int("z", -PLOT + 1008 + 3),
            compound(
                "material_data",
                &[
                    compound(
                        "bottom",
                        &[compound(
                            "material",
                            &[string("Name", "railways:diorite_plated_locometal")],
                        )],
                    ),
                    compound(
                        "top",
                        &[compound(
                            "material",
                            &[string("Name", "minecraft:deepslate_tiles")],
                        )],
                    ),
                ],
            ),
        ]);
        let be_base = item(&[
            string("id", "create:copycat"),
            int("x", PLOT + 1024 + 3),
            int("y", 66),
            int("z", -PLOT + 1008 + 3),
            compound("Material", &[string("Name", "create:copycat_base")]),
        ]);

        let chunk = compound(
            &(63i64 << 32 | 64).to_string(),
            &[
                compound("sections", &[sec]),
                list("block_entities", 10, &[be_panel, be_slab, be_base]),
            ],
        );
        let pivot = [PLOT as f64 + 1026.5, 70.0, -PLOT as f64 + 1010.5];
        let raw = compound(
            "",
            &[
                ints("uuid", &[42, 0, 0, 1]),
                compound("plot", &[int("log_size", 7), compound("chunks", &[chunk])]),
                compound(
                    "pose",
                    &[
                        doubles("position", &["x", "y", "z"], &[-11250.0, 71.0, -8292.0]),
                        doubles("orientation", &["x", "y", "z", "w"], &[0.0, 0.0, 0.0, 1.0]),
                        doubles("rotation_point", &["x", "y", "z"], &pivot),
                    ],
                ),
            ],
        );

        let (_, NbtTag::Compound(tag)) = parse_nbt(&raw).unwrap() else {
            panic!("expected root compound");
        };
        let s = read_ship(&tag, SECTION_MIN_Y as i32).expect("ship should parse");
        let at = |x: usize| match s.sections[&[0, 0, 0]][2 << 8 | 3 << 4 | x] {
            0 => "",
            id => &s.palette[id as usize - 1],
        };

        assert_eq!(
            at(1),
            "create:copycat_panel|>railways:diorite_plated_locometal"
        );
        assert_eq!(
            at(2),
            "copycats:copycat_slab,axis=y,type=double,waterlogged=false|bottom>railways:diorite_plated_locometal|top>minecraft:deepslate_tiles"
        );
        assert_eq!(at(3), "create:copycat_step");
        // Unused undisguised panel and slab entries must be compacted out of the palette.
        assert_eq!(s.palette.len(), 3);
        assert!(!s.palette.iter().any(|p| p == "create:copycat_panel"));
        assert!(!s
            .palette
            .iter()
            .any(|p| p == "copycats:copycat_slab,axis=y,type=double,waterlogged=false"));
    }

    /// `KRYEIT_DIMENSION=<dir> cargo test real_ship_files -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn real_ship_files() {
        let Some(dir) = std::env::var_os("KRYEIT_DIMENSION") else {
            return;
        };
        for s in read_ships(Path::new(&dir)) {
            let blocks: usize = s
                .sections
                .values()
                .map(|v| v.iter().filter(|&&b| b != 0).count())
                .sum();
            println!("{}: {blocks} blocks at {:?}", s.id, s.pose);
        }
    }
}
