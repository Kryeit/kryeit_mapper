use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use flate2::read::DeflateDecoder;
use serde_json::Value;

use kryeit_mapper::assets::AssetStore;
use kryeit_mapper::biome::BiomeRegistry;
use kryeit_mapper::cull::{CaveCullConfig, RegionLightView};
use kryeit_mapper::markers::WorldConf;
use kryeit_mapper::nbt::{read_region_file, SECTIONS_COUNT};
use kryeit_mapper::packer::{is_air_state, pack_region_data, pack_region_file, PackedRegion};
use kryeit_mapper::server::{
    load_packed_dir, load_region_catalog, now_millis, save_packed_region, save_regions_index,
    RunningServer, ServerConfig, ServerState, StoredRegion, DEFAULT_TILE_CACHE_BYTES,
};

fn env_path(key: &str) -> PathBuf {
    std::env::var_os(key).map(PathBuf::from).unwrap_or_default()
}

fn world_dir() -> PathBuf {
    env_path("KRYEIT_MAPPER_WORLD")
}

fn mods_dir() -> PathBuf {
    env_path("KRYEIT_MAPPER_MODS")
}

fn datapacks_dir() -> PathBuf {
    world_dir().join("datapacks")
}

fn world_conf_path() -> PathBuf {
    env_path("KRYEIT_MAPPER_WORLD_CONF")
}

fn vanilla_jar_path() -> PathBuf {
    env_path("KRYEIT_MAPPER_VANILLA_JAR")
}

fn web_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("web")
}

fn dataset_available() -> bool {
    world_dir().join("region/r.-1.0.mca").is_file()
        && world_dir().join("region/r.0.0.mca").is_file()
        && mods_dir().is_dir()
        && vanilla_jar_path().is_file()
        && world_conf_path().is_file()
}

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let path = std::env::temp_dir().join(format!(
            "bluemap_alt_it_{}_{}_{}",
            prefix,
            std::process::id(),
            nanos
        ));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn split_packed_parts(
    bytes: &[u8],
    expected_magic: &[u8; 4],
    expected_parts: usize,
) -> Vec<Vec<u8>> {
    assert!(bytes.len() >= 4, "packed buffer too small");
    assert_eq!(
        &bytes[0..4],
        expected_magic,
        "unexpected magic header: {:?}",
        &bytes[0..4]
    );
    let mut pos = 4usize;
    let mut parts = Vec::new();
    while pos < bytes.len() {
        assert!(pos + 4 <= bytes.len(), "truncated part length");
        let clen = u32::from_le_bytes(bytes[pos..pos + 4].try_into().unwrap()) as usize;
        pos += 4;
        assert!(pos + clen <= bytes.len(), "truncated part payload");
        let mut dec = DeflateDecoder::new(&bytes[pos..pos + clen]);
        let mut raw = Vec::new();
        dec.read_to_end(&mut raw).expect("inflate packed part");
        parts.push(raw);
        pos += clen;
    }
    assert_eq!(pos, bytes.len());
    assert_eq!(
        parts.len(),
        expected_parts,
        "unexpected part count for {:?}",
        expected_magic
    );
    parts
}

fn read_u16_le(buf: &[u8], pos: &mut usize) -> u16 {
    let v = u16::from_le_bytes(buf[*pos..*pos + 2].try_into().unwrap());
    *pos += 2;
    v
}

fn read_u32_le(buf: &[u8], pos: &mut usize) -> u32 {
    let v = u32::from_le_bytes(buf[*pos..*pos + 4].try_into().unwrap());
    *pos += 4;
    v
}

fn read_i32_le(buf: &[u8], pos: &mut usize) -> i32 {
    let v = i32::from_le_bytes(buf[*pos..*pos + 4].try_into().unwrap());
    *pos += 4;
    v
}

struct DecodedPart0 {
    states: Vec<String>,
    timestamps: Vec<i32>,
}

fn parse_part0(part0: &[u8]) -> DecodedPart0 {
    let mut pos = 0usize;
    let count = read_u16_le(part0, &mut pos) as usize;
    let mut states = Vec::with_capacity(count);
    for _ in 0..count {
        let len = read_u16_le(part0, &mut pos) as usize;
        let s = std::str::from_utf8(&part0[pos..pos + len])
            .expect("utf8 state key")
            .to_string();
        pos += len;
        states.push(s);
    }
    let mut timestamps = Vec::with_capacity(1024);
    for _ in 0..1024 {
        timestamps.push(read_i32_le(part0, &mut pos));
    }
    assert_eq!(pos, part0.len(), "Part 0 trailing bytes");
    DecodedPart0 { states, timestamps }
}

/// Verify canonical property sorting in state strings ("ns:block,k1=v1,k2=v2").
fn assert_state_properties_sorted(state: &str) {
    let mut parts = state.split(',');
    let _block_name = parts.next().expect("block name");
    let keys: Vec<&str> = parts
        .filter_map(|kv| kv.split_once('=').map(|(k, _)| k))
        .collect();
    for pair in keys.windows(2) {
        assert!(
            pair[0] <= pair[1],
            "state '{state}' has unsorted properties: '{}' > '{}'",
            pair[0],
            pair[1]
        );
    }
}

/// Decode one chunk's section voxels from KT1r Parts 1..=32.
/// Returns `Vec<Option<Vec<u16>>>` of length 32 (`sy = 0..31`), where each present section has 4096 YZX global state IDs.
fn decode_kt1r_chunk(parts: &[Vec<u8>], cx: usize, cz: usize) -> Vec<Option<Vec<u16>>> {
    let row = &parts[1 + cz];
    let mut pos = 0usize;
    let mut target = vec![None; SECTIONS_COUNT];
    for cur_cx in 0..32usize {
        let mask = read_u32_le(row, &mut pos);
        for (sy, slot) in target.iter_mut().enumerate().take(SECTIONS_COUNT) {
            if (mask & (1u32 << sy)) == 0 {
                continue;
            }
            let pal_len = read_u16_le(row, &mut pos) as usize;
            assert!(pal_len >= 1, "section palette cannot be empty");
            let mut pal = Vec::with_capacity(pal_len);
            for _ in 0..pal_len {
                pal.push(read_u16_le(row, &mut pos));
            }
            let voxels = if pal_len == 1 {
                vec![pal[0]; 4096]
            } else if pal_len <= 256 {
                let mut v = Vec::with_capacity(4096);
                for &idx in &row[pos..pos + 4096] {
                    v.push(pal[idx as usize]);
                }
                pos += 4096;
                v
            } else {
                let mut v = Vec::with_capacity(4096);
                for _ in 0..4096 {
                    let idx = read_u16_le(row, &mut pos) as usize;
                    v.push(pal[idx]);
                }
                v
            };
            if cur_cx == cx {
                *slot = Some(voxels);
            }
        }
        if cur_cx == cx {
            return target;
        }
    }
    target
}

type BiomeRgbTriplet = ([u8; 3], [u8; 3], [u8; 3]);

struct DecodedKt1b {
    biomes: BTreeMap<String, BiomeRgbTriplet>,
    biome_list: Vec<String>,
    present_chunks: Vec<u8>,
    chunk_sections_checked: usize,
    copycats: Vec<(i32, i32, i32, String)>,
}

fn decode_kt1b(kt1b: &[u8]) -> DecodedKt1b {
    let parts = split_packed_parts(kt1b, b"KT1b", 3);

    // Part 0: biome RGB palette + 1024 presence flags
    let p0 = &parts[0];
    let mut pos = 0usize;
    let bcount = read_u16_le(p0, &mut pos) as usize;
    let mut biomes = BTreeMap::new();
    let mut biome_list = Vec::with_capacity(bcount);
    for _ in 0..bcount {
        let len = read_u16_le(p0, &mut pos) as usize;
        let bid = std::str::from_utf8(&p0[pos..pos + len])
            .expect("utf8 biome id")
            .to_string();
        pos += len;
        let grass = [p0[pos], p0[pos + 1], p0[pos + 2]];
        let foliage = [p0[pos + 3], p0[pos + 4], p0[pos + 5]];
        let water = [p0[pos + 6], p0[pos + 7], p0[pos + 8]];
        pos += 9;
        biomes.insert(bid.clone(), (grass, foliage, water));
        biome_list.push(bid);
    }
    assert_eq!(pos + 1024, p0.len(), "KT1b Part 0 presence flags length");
    let present_chunks = p0[pos..pos + 1024].to_vec();

    // Part 1: 4x4x4 section biome indices
    let p1 = &parts[1];
    let mut p1_pos = 0usize;
    let mut chunk_sections_checked = 0usize;
    for &present in &present_chunks {
        if present == 0 {
            continue;
        }
        let mask = read_u32_le(p1, &mut p1_pos);
        for sy in 0..SECTIONS_COUNT {
            if (mask & (1u32 << sy)) == 0 {
                continue;
            }
            let pal_len = p1[p1_pos] as usize;
            p1_pos += 1;
            assert!(
                (1..=64).contains(&pal_len),
                "invalid biome section palette len {pal_len}"
            );
            for _ in 0..pal_len {
                let gid = read_u16_le(p1, &mut p1_pos) as usize;
                assert!(gid >= 1 && gid <= bcount, "biome gid out of range: {gid}");
            }
            if pal_len > 1 {
                for &idx in &p1[p1_pos..p1_pos + 64] {
                    assert!(
                        (idx as usize) < pal_len,
                        "4x4x4 biome index {idx} >= pal_len {pal_len}"
                    );
                }
                p1_pos += 64;
            }
            chunk_sections_checked += 1;
        }
    }
    assert_eq!(p1_pos, p1.len(), "KT1b Part 1 trailing bytes");

    // Part 2: Copycat block-entity overrides
    let p2 = &parts[2];
    let mut p2_pos = 0usize;
    let ov_count = read_u32_le(p2, &mut p2_pos) as usize;
    let mut copycats = Vec::with_capacity(ov_count);
    for _ in 0..ov_count {
        let x = read_i32_le(p2, &mut p2_pos);
        let y = read_i32_le(p2, &mut p2_pos);
        let z = read_i32_le(p2, &mut p2_pos);
        let len = read_u16_le(p2, &mut p2_pos) as usize;
        let s = std::str::from_utf8(&p2[p2_pos..p2_pos + len])
            .expect("utf8 copycat override")
            .to_string();
        p2_pos += len;
        copycats.push((x, y, z, s));
    }
    assert_eq!(p2_pos, p2.len(), "KT1b Part 2 trailing bytes");

    DecodedKt1b {
        biomes,
        biome_list,
        present_chunks,
        chunk_sections_checked,
        copycats,
    }
}

fn http_request(
    addr: SocketAddr,
    method: &str,
    target: &str,
    headers: &[(&str, &str)],
    body: &[u8],
) -> (u16, HashMap<String, String>, Vec<u8>) {
    let mut stream = TcpStream::connect(addr).expect("connect HTTP test server");
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();

    let mut req = format!("{method} {target} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n");
    for (k, v) in headers {
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    if !body.is_empty() || method == "POST" {
        req.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    req.push_str("\r\n");

    stream.write_all(req.as_bytes()).unwrap();
    if !body.is_empty() {
        stream.write_all(body).unwrap();
    }
    stream.flush().unwrap();

    let mut reader = BufReader::new(stream);
    let mut status_line = String::new();
    reader.read_line(&mut status_line).unwrap();
    let status = status_line
        .split_whitespace()
        .nth(1)
        .expect("HTTP status code")
        .parse::<u16>()
        .unwrap();

    let mut resp_headers = HashMap::new();
    let mut line = String::new();
    loop {
        line.clear();
        reader.read_line(&mut line).unwrap();
        let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            resp_headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let mut resp_body = Vec::new();
    if let Some(cl) = resp_headers
        .get("content-length")
        .and_then(|s| s.parse::<usize>().ok())
    {
        resp_body.resize(cl, 0);
        if cl > 0 {
            reader.read_exact(&mut resp_body).unwrap();
        }
    } else {
        reader.read_to_end(&mut resp_body).unwrap();
    }

    (status, resp_headers, resp_body)
}

#[test]
fn integration_pack_r_minus1_0_and_r_0_0_formats_and_cave_culling() {
    if !dataset_available() {
        eprintln!("skipping integration test: local dataset not present");
        return;
    }

    let tmp = TempDirGuard::new("pack_cull");
    let biomes = BiomeRegistry::load(
        Some(&vanilla_jar_path()),
        Some(&mods_dir()),
        Some(&datapacks_dir()),
    )
    .expect("load biomes");

    let r_m1_0_path = world_dir().join("region/r.-1.0.mca");
    let r_0_0_path = world_dir().join("region/r.0.0.mca");

    let packed_m1_0 = pack_region_file(&r_m1_0_path, &biomes, &CaveCullConfig::default())
        .expect("pack r.-1.0.mca");
    let packed_0_0 =
        pack_region_file(&r_0_0_path, &biomes, &CaveCullConfig::default()).expect("pack r.0.0.mca");

    save_packed_region(tmp.path(), &packed_m1_0).expect("save r.-1.0");
    save_packed_region(tmp.path(), &packed_0_0).expect("save r.0.0");

    for prefix in ["-1.0", "0.0"] {
        assert!(tmp.path().join(format!("{prefix}.kt1r")).is_file());
        assert!(tmp.path().join(format!("{prefix}.kt1f")).is_file());
        assert!(tmp.path().join(format!("{prefix}.kt1b")).is_file());
    }
    let reloaded = load_packed_dir(tmp.path()).expect("load packed dir");
    assert_eq!(reloaded.len(), 2);

    // 1. Validate KT1r, KT1f, KT1b binary contracts for both regions
    for packed in [&packed_m1_0, &packed_0_0] {
        let kt1r_parts = split_packed_parts(&packed.kt1r, b"KT1r", 33);
        let p0_r = parse_part0(&kt1r_parts[0]);
        assert!(!p0_r.states.is_empty());
        assert_eq!(p0_r.timestamps.len(), 1024);
        assert!(p0_r.timestamps.iter().any(|&t| t > 0));
        for st in &p0_r.states {
            assert_state_properties_sorted(st);
        }

        let kt1f_parts = split_packed_parts(&packed.kt1f, b"KT1f", 3);
        let p0_f = parse_part0(&kt1f_parts[0]);
        assert_eq!(p0_f.states, p0_r.states);
        assert_eq!(p0_f.timestamps, p0_r.timestamps);
        assert_eq!(kt1f_parts[1].len(), 64 * 64 * 64 * 2);
        let non_zero_far = kt1f_parts[1]
            .as_chunks::<2>()
            .0
            .iter()
            .filter(|c| u16::from_le_bytes(**c) != 0)
            .count();
        assert!(
            non_zero_far > 1000,
            "KT1f grid should have populated surface cells"
        );
        assert_eq!(kt1f_parts[2].len() % (5 * 4), 0);

        let decoded_b = decode_kt1b(&packed.kt1b);
        assert!(decoded_b.biomes.len() >= 15);
        assert_eq!(
            decoded_b.present_chunks.iter().filter(|&&f| f == 1).count(),
            1024
        );
        assert!(decoded_b.chunk_sections_checked > 1024);
        assert!(
            !decoded_b.copycats.is_empty(),
            "region r.{}.{} must contain Copycat block-entity overrides",
            packed.metrics.rx,
            packed.metrics.rz
        );
        // Verify Copycat override format contains '>'
        for (_x, _y, _z, ov) in &decoded_b.copycats {
            assert!(ov.contains('>'), "invalid copycat override string: {ov}");
        }
    }

    // 2. Cave culling check on r.-1.0.mca (--no-cave-cull vs default)
    let region_m1_0 = read_region_file(&r_m1_0_path).expect("read r.-1.0.mca");
    let no_cull_cfg = CaveCullConfig {
        enabled: false,
        ..Default::default()
    };
    let unculled = pack_region_data(&region_m1_0, &biomes, &no_cull_cfg).expect("pack unculled");

    assert!(packed_m1_0.metrics.culled_blocks > 1_000_000);
    assert!(packed_m1_0.metrics.kept_blocks < unculled.metrics.kept_blocks);
    assert!(packed_m1_0.kt1r.len() < unculled.kt1r.len());

    let culled_parts = split_packed_parts(&packed_m1_0.kt1r, b"KT1r", 33);
    let unculled_parts = split_packed_parts(&unculled.kt1r, b"KT1r", 33);
    let culled_p0 = parse_part0(&culled_parts[0]);
    let unculled_p0 = parse_part0(&unculled_parts[0]);

    let light_view = RegionLightView::new(&region_m1_0, CaveCullConfig::default());

    // Sample chunk (4, 4) and check underground dark blocks vs surface blocks in packed KT1r
    let (cx, cz) = (4usize, 4usize);
    let chunk = region_m1_0.chunks[cz * 32 + cx].as_ref().unwrap();
    let culled_secs = decode_kt1r_chunk(&culled_parts, cx, cz);
    let unculled_secs = decode_kt1r_chunk(&unculled_parts, cx, cz);

    let mut verified_omitted_underground = 0usize;
    let mut verified_kept_surface = 0usize;

    for (sy, sec_opt) in chunk.sections.iter().enumerate() {
        let Some(sec) = sec_opt.as_ref() else {
            continue;
        };
        let base_y = (sec.y as i32) * 16;
        for y_l in (0..16usize).step_by(4) {
            let y_world = base_y + (y_l as i32);
            for z in (0..16usize).step_by(4) {
                for x in (0..16usize).step_by(4) {
                    let v_idx = (y_l << 8) | (z << 4) | x;
                    let orig_state = &sec.block_palette[sec.block_indices[v_idx] as usize];
                    if is_air_state(orig_state) {
                        continue;
                    }
                    let c_gid = culled_secs[sy].as_ref().map(|v| v[v_idx]).unwrap_or(0);
                    let u_gid = unculled_secs[sy].as_ref().map(|v| v[v_idx]).unwrap_or(0);
                    assert_ne!(
                        u_gid, 0,
                        "unculled KT1r must retain non-air block {orig_state}"
                    );
                    assert_eq!(&unculled_p0.states[(u_gid - 1) as usize], orig_state);

                    let ocean_floor = light_view.ocean_floor_y(cx, cz, x, z).unwrap_or(62);
                    if y_world < 55
                        && y_world < ocean_floor - 5
                        && !light_view.should_keep(cx, cz, x, y_world, z)
                    {
                        assert_eq!(
                            c_gid, 0,
                            "underground dark block '{orig_state}' at y={y_world} (ocean_floor={ocean_floor}) must be omitted from culled KT1r"
                        );
                        verified_omitted_underground += 1;
                    } else if y_world >= 55
                        || light_view.effective_skylight(
                            cx as isize,
                            cz as isize,
                            x as isize,
                            y_world,
                            z as isize,
                        ) > 0
                    {
                        assert_ne!(
                            c_gid, 0,
                            "surface/sky-lit block '{orig_state}' at y={y_world} must remain in culled KT1r"
                        );
                        assert_eq!(&culled_p0.states[(c_gid - 1) as usize], orig_state);
                        verified_kept_surface += 1;
                    }
                }
            }
        }
    }

    assert!(
        verified_omitted_underground > 50,
        "expected >50 verified underground omitted samples, got {verified_omitted_underground}"
    );
    assert!(
        verified_kept_surface > 20,
        "expected >20 verified kept surface samples, got {verified_kept_surface}"
    );
}

#[test]
fn integration_biome_extraction_all_sources_and_kt1b_inclusion() {
    if !dataset_available() {
        eprintln!("skipping integration test: local dataset not present");
        return;
    }

    let biomes = BiomeRegistry::load(
        Some(&vanilla_jar_path()),
        Some(&mods_dir()),
        Some(&datapacks_dir()),
    )
    .expect("load biomes");

    let sources_joined = biomes.loaded_sources.join(" | ").to_ascii_lowercase();
    for expected_src in [
        "minecraft-1.21.1-client.jar",
        "kryeit_new_worldgen",
        "terralith",
        "geophilic",
        "vanillabackport",
        "lithostitched",
        "kryeitdatapack",
    ] {
        assert!(
            sources_joined.contains(expected_src),
            "expected biome source '{expected_src}' in loaded_sources"
        );
    }

    // Vanilla + Geophilic (pack_format=48 overlay) + Terralith + VanillaBackport + kryeit_new_worldgen
    assert!(biomes.biomes.contains_key("minecraft:plains"));
    assert!(biomes.biomes.contains_key("minecraft:forest"));
    assert!(biomes.biomes.contains_key("terralith:brushland"));
    assert!(biomes.biomes.contains_key("terralith:highlands"));
    assert!(biomes.biomes.contains_key("kryeit:murks_garden"));

    let sulfur = biomes
        .biomes
        .get("minecraft:sulfur_caves")
        .expect("VanillaBackport minecraft:sulfur_caves");
    assert_eq!(
        sulfur.water,
        [0x34, 0xBF, 0x89],
        "negative signed water_color (-13320311) must decode to 0x34BF89"
    );

    // Verify grass, foliage, water colors vary realistically across biomes
    let jungle = biomes.resolve("minecraft:jungle");
    let ocean = biomes.resolve("minecraft:lukewarm_ocean");
    assert_ne!(jungle.grass, ocean.water);
    assert_ne!(ocean.water, [0, 0, 0]);

    // Verify inclusion of extracted biomes in packed KT1b for both r.-1.0 and r.0.0
    for region_name in ["r.-1.0.mca", "r.0.0.mca"] {
        let packed = pack_region_file(
            &world_dir().join("region").join(region_name),
            &biomes,
            &CaveCullConfig::default(),
        )
        .expect("pack region for biome verification");
        let kt1b = decode_kt1b(&packed.kt1b);

        for (bid, (g, f, w)) in &kt1b.biomes {
            let expected = biomes.resolve(bid);
            assert_eq!(*g, expected.grass, "KT1b grass mismatch for {bid}");
            assert_eq!(*f, expected.foliage, "KT1b foliage mismatch for {bid}");
            assert_eq!(*w, expected.water, "KT1b water mismatch for {bid}");
        }
        assert!(kt1b.biomes.contains_key("minecraft:plains"));
        assert!(
            kt1b.biome_list.iter().any(|b| b.starts_with("terralith:")),
            "expected Terralith biomes in KT1b of {region_name}"
        );
    }
}

#[test]
fn integration_layered_local_asset_resolution() {
    if !dataset_available() {
        eprintln!("skipping integration test: local dataset not present");
        return;
    }

    let store = AssetStore::load(
        Some(&vanilla_jar_path()),
        Some(&mods_dir()),
        Some(&datapacks_dir()),
    )
    .expect("load AssetStore");

    let ns = store.namespaces();
    // Nested META-INF/jarjar mods
    for nested_ns in ["aeronautics", "offroad", "simulated"] {
        assert!(
            ns.contains(nested_ns),
            "missing nested jarjar namespace '{nested_ns}'"
        );
    }
    assert!(store.contains("assets/aeronautics/blockstates/propeller_bearing.json"));
    assert!(store.contains("assets/offroad/blockstates/wheel_mount.json"));
    assert!(ns.contains("create"));
    assert!(ns.contains("copycats"));
    assert!(ns.contains("minecraft"));

    // neoforge:obj models (create:blaze_burner & create:chain_conveyor)
    for model_path in [
        "assets/create/models/block/blaze_burner/block.json",
        "assets/create/models/block/chain_conveyor/guard.json",
    ] {
        let entry = store.get(model_path).expect(model_path);
        let j: Value = serde_json::from_slice(&entry.bytes).expect("parse obj model json");
        assert_eq!(
            j["loader"], "neoforge:obj",
            "expected neoforge:obj on {model_path}"
        );
    }
    assert!(store.contains("assets/create/models/block/blaze_burner/blaze_cage.obj"));
    assert!(store.contains("assets/create/models/block/chain_conveyor/conveyor_ports.obj"));

    // neoforge:composite models (create:display_link & create:nixie_tube)
    let display_link: Value = serde_json::from_slice(
        &store
            .get("assets/create/models/block/display_link/block.json")
            .expect("display_link model")
            .bytes,
    )
    .unwrap();
    assert_eq!(display_link["loader"], "neoforge:composite");
    assert!(store.contains("assets/create/blockstates/nixie_tube.json"));
    assert!(
        store.contains("assets/create/models/block/nixie_tube.json")
            || store.contains("assets/create/models/block/orange_nixie_tube.json")
    );

    // Copycats + Create copycats
    assert!(store.contains("assets/copycats/blockstates/copycat_slab.json"));
    assert!(store.contains("assets/copycats/blockstates/copycat_cogwheel.json"));
    assert!(store.contains("assets/create/blockstates/copycat_panel.json"));
    assert!(store.contains("assets/create/blockstates/copycat_step.json"));

    // Vanilla 1.21.1 client JAR assets
    assert!(store.contains("assets/minecraft/blockstates/stone.json"));
    assert!(store.contains("assets/minecraft/textures/block/grass_block_top.png"));
    assert!(store.contains("assets/minecraft/textures/colormap/grass.png"));
    assert!(store.contains("assets/minecraft/textures/colormap/foliage.png"));
}

#[test]
fn integration_markers_and_http_sse_end_to_end_contract() {
    if !dataset_available() {
        eprintln!("skipping integration test: local dataset not present");
        return;
    }

    // 1. Parse live_bluemap_world.conf and verify 87 markers across 2 sets + \uffe5 -> ￥
    let world_conf =
        WorldConf::load_file(&world_conf_path()).expect("load live_bluemap_world.conf");
    assert_eq!(world_conf.marker_set_count, 2);
    assert_eq!(world_conf.marker_count, 87);
    assert_eq!(
        world_conf.marker_sets["world-border"]["markers"]
            .as_object()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        world_conf.marker_sets["teleposts"]["markers"]
            .as_object()
            .unwrap()
            .len(),
        86
    );
    assert_eq!(
        world_conf.marker_sets["teleposts"]["markers"]["Sk\u{ffe5}l"]["label"],
        "Sk￥l"
    );

    // 2. Pack real r.-1.0 and r.0.0 into temp out dir and start real HTTP/SSE server on 127.0.0.1:0
    let out_dir = TempDirGuard::new("http_sse_out");
    let biomes = Arc::new(
        BiomeRegistry::load(
            Some(&vanilla_jar_path()),
            Some(&mods_dir()),
            Some(&datapacks_dir()),
        )
        .expect("load biomes"),
    );
    let assets = Arc::new(
        AssetStore::load(
            Some(&vanilla_jar_path()),
            Some(&mods_dir()),
            Some(&datapacks_dir()),
        )
        .expect("load assets"),
    );

    let p_m1_0: PackedRegion = pack_region_file(
        &world_dir().join("region/r.-1.0.mca"),
        &biomes,
        &CaveCullConfig::default(),
    )
    .expect("pack r.-1.0");
    let p_0_0: PackedRegion = pack_region_file(
        &world_dir().join("region/r.0.0.mca"),
        &biomes,
        &CaveCullConfig::default(),
    )
    .expect("pack r.0.0");

    save_packed_region(out_dir.path(), &p_m1_0).unwrap();
    save_packed_region(out_dir.path(), &p_0_0).unwrap();

    let regions = vec![
        StoredRegion::from_packed(p_m1_0, 1, now_millis()),
        StoredRegion::from_packed(p_0_0, 1, now_millis()),
    ];

    let cfg = ServerConfig {
        bind: "127.0.0.1:0".to_string(),
        web_dir: web_dir(),
        out_dir: Some(out_dir.path().to_path_buf()),
        world_dir: Some(world_dir()),
        cull_cfg: CaveCullConfig::default(),
        default_regions: vec!["r.-1.0".to_string(), "r.0.0".to_string()],
        live: Default::default(),
        base_path: None,
        read_only: false,
    };
    let state = ServerState::new(cfg, world_conf, biomes, assets, regions);
    let server = RunningServer::spawn(Arc::clone(&state)).expect("spawn HTTP server");
    let addr = server.local_addr();

    // 3. Static web & worker assets
    for (path, expected_substr) in [
        ("/", "Kryeit Spectrum"),
        ("/main.js", "TerrainRenderer"),
        ("/webgl-renderer.js", "WebGL2"),
        ("/workers/terrain-worker.js", "KT1r"),
        ("/workers/asset-worker.js", "/api/assets/batch"),
    ] {
        let (st, _hdrs, body) = http_request(addr, "GET", path, &[], &[]);
        assert_eq!(st, 200, "GET {path} failed with {st}");
        let txt = String::from_utf8_lossy(&body);
        assert!(
            txt.contains(expected_substr),
            "GET {path} missing '{expected_substr}'"
        );
    }

    // 4. API JSON & Binary Tile Endpoints
    let (st, _, cfg_body) = http_request(addr, "GET", "/api/config", &[], &[]);
    assert_eq!(st, 200);
    let cfg_json: Value = serde_json::from_slice(&cfg_body).unwrap();
    assert_eq!(cfg_json["markerCount"], 87);
    assert_eq!(cfg_json["markerSetCount"], 2);

    let (st, _, reg_body) = http_request(addr, "GET", "/api/regions", &[], &[]);
    assert_eq!(st, 200);
    let reg_json: Value = serde_json::from_slice(&reg_body).unwrap();
    assert_eq!(reg_json.as_array().unwrap().len(), 2);

    let (st, hdrs_r, kt1r_body) = http_request(addr, "GET", "/tiles/-1.0.kt1r", &[], &[]);
    assert_eq!(st, 200);
    assert_eq!(&kt1r_body[0..4], b"KT1r");
    assert!(hdrs_r.contains_key("etag"));

    let (st, _, kt1f_body) = http_request(addr, "GET", "/tiles/-1.0.kt1f", &[], &[]);
    assert_eq!(st, 200);
    assert_eq!(&kt1f_body[0..4], b"KT1f");

    let (st, _, kt1b_body) = http_request(addr, "GET", "/biomes/-1.0.kt1b", &[], &[]);
    assert_eq!(st, 200);
    assert_eq!(&kt1b_body[0..4], b"KT1b");

    let (st, _, biomes_body) = http_request(addr, "GET", "/api/biomes", &[], &[]);
    assert_eq!(st, 200);
    let biomes_json: Value = serde_json::from_slice(&biomes_body).unwrap();
    assert!(biomes_json.get("terralith:brushland").is_some());
    assert_eq!(biomes_json["minecraft:sulfur_caves"]["water"][0], 0x34);

    let (st, _, markers_body) = http_request(addr, "GET", "/api/markers", &[], &[]);
    assert_eq!(st, 200);
    let markers_json: Value = serde_json::from_slice(&markers_body).unwrap();
    let wb_count = markers_json["world-border"]["markers"]
        .as_object()
        .unwrap()
        .len();
    let tp_count = markers_json["teleposts"]["markers"]
        .as_object()
        .unwrap()
        .len();
    assert_eq!(wb_count + tp_count, 87);
    assert_eq!(
        markers_json["teleposts"]["markers"]["Sk\u{ffe5}l"]["label"],
        "Sk￥l"
    );

    let (st, _, asset_body) = http_request(
        addr,
        "GET",
        "/assets/aeronautics/blockstates/propeller_bearing.json",
        &[],
        &[],
    );
    assert_eq!(st, 200);
    assert!(serde_json::from_slice::<Value>(&asset_body).is_ok());

    let batch_req = serde_json::to_vec(&serde_json::json!({
        "paths": [
            "assets/create/models/block/blaze_burner/block.json",
            "assets/minecraft/textures/block/stone.png",
            "assets/offroad/blockstates/wheel_mount.json"
        ]
    }))
    .unwrap();
    let (st, _, batch_body) = http_request(
        addr,
        "POST",
        "/api/assets/batch",
        &[("Content-Type", "application/json")],
        &batch_req,
    );
    assert_eq!(st, 200);
    let batch_json: Value = serde_json::from_slice(&batch_body).unwrap();
    assert_eq!(batch_json["assets"].as_object().unwrap().len(), 3);

    let (st, _, metrics_body) = http_request(addr, "GET", "/api/metrics", &[], &[]);
    assert_eq!(st, 200);
    let metrics_json: Value = serde_json::from_slice(&metrics_body).unwrap();
    assert_eq!(metrics_json["regionCount"], 2);
    assert!(metrics_json["assets"]["nestedJars"].as_u64().unwrap() >= 100);

    // 5. SSE + POST /api/repack live update contract
    let mut sse_stream = TcpStream::connect(addr).expect("connect SSE");
    sse_stream
        .set_read_timeout(Some(Duration::from_secs(15)))
        .unwrap();
    sse_stream
        .write_all(b"GET /api/events HTTP/1.1\r\nHost: localhost\r\n\r\n")
        .unwrap();
    sse_stream.flush().unwrap();

    let mut sse_reader = BufReader::new(sse_stream);
    let mut line = String::new();
    let mut hdr_buf = String::new();
    while !hdr_buf.ends_with("\r\n\r\n") && !hdr_buf.ends_with("\n\n") {
        line.clear();
        let n = sse_reader.read_line(&mut line).unwrap();
        assert!(n > 0, "SSE stream closed before headers");
        hdr_buf.push_str(&line);
    }
    assert!(hdr_buf.contains("200 OK"));
    assert!(hdr_buf.contains("text/event-stream"));

    // Drain initial hello event
    let mut hello_buf = String::new();
    while !hello_buf.ends_with("\n\n") {
        line.clear();
        sse_reader.read_line(&mut line).unwrap();
        hello_buf.push_str(&line);
    }
    assert!(hello_buf.contains("event: hello"));

    // Trigger POST /api/repack?rx=-1&rz=0
    let (st, _, repack_body) = http_request(addr, "POST", "/api/repack?rx=-1&rz=0", &[], &[]);
    assert_eq!(st, 200);
    let repack_json: Value = serde_json::from_slice(&repack_body).unwrap();
    assert_eq!(repack_json["rx"], -1);
    assert_eq!(repack_json["rz"], 0);
    assert_eq!(repack_json["version"], 2);

    // Read SSE event: region_updated
    let mut update_buf = String::new();
    while !update_buf.ends_with("\n\n") {
        line.clear();
        sse_reader.read_line(&mut line).unwrap();
        update_buf.push_str(&line);
    }
    assert!(
        update_buf.contains("event: region_updated"),
        "expected region_updated event, got: {update_buf}"
    );
    assert!(update_buf.contains(r#""rx":-1"#));
    assert!(update_buf.contains(r#""rz":0"#));
    assert!(update_buf.contains(r#""version":2"#));

    // 6. Verify /api/assets/ct-index contains local Create CTM sheets
    let (st, _, ct_body) = http_request(addr, "GET", "/api/assets/ct-index", &[], &[]);
    assert_eq!(st, 200);
    let ct_json: Value = serde_json::from_slice(&ct_body).unwrap();
    let ct_arr = ct_json.as_array().expect("ct-index array");
    assert!(
        ct_arr.len() >= 100,
        "expected >= 100 CTM sheets, got {}",
        ct_arr.len()
    );
    assert!(ct_arr
        .iter()
        .any(|e| e["name"] == "create:block/vault/vault_front_small" && e["kind"] == "L"));
    assert!(ct_arr
        .iter()
        .any(|e| e["name"] == "create:block/brass_casing" && e["kind"] == "O"));
    assert!(ct_arr
        .iter()
        .any(|e| e["name"] == "create:block/palettes/framed_glass" && e["kind"] == "O"));
    assert!(ct_arr
        .iter()
        .any(|e| e["name"] == "create:block/fluid_tank" && e["kind"] == "R"));

    server.shutdown();

    // 7. Verify regions_index.json + lazy disk-backed serving on the packed out_dir
    let catalog = load_region_catalog(out_dir.path()).expect("load_region_catalog");
    assert_eq!(catalog.len(), 2);
    save_regions_index(out_dir.path(), &catalog).expect("save_regions_index");
    let catalog2 = load_region_catalog(out_dir.path()).expect("reload from regions_index.json");
    assert_eq!(catalog2.len(), 2);

    let lazy_cfg = ServerConfig {
        bind: "127.0.0.1:0".to_string(),
        web_dir: web_dir(),
        out_dir: Some(out_dir.path().to_path_buf()),
        world_dir: None,
        cull_cfg: CaveCullConfig::default(),
        default_regions: vec![],
        live: Default::default(),
        base_path: None,
        read_only: false,
    };
    let lazy_state = ServerState::new_lazy(
        lazy_cfg,
        WorldConf::default(),
        Arc::clone(&state.biomes),
        Arc::clone(&state.assets),
        catalog2,
        DEFAULT_TILE_CACHE_BYTES,
    );
    assert_eq!(lazy_state.regions.read().unwrap().len(), 0);
    let lazy_srv = RunningServer::spawn(Arc::clone(&lazy_state)).expect("spawn lazy server");
    let lazy_addr = lazy_srv.local_addr();
    let (st, _, body) = http_request(lazy_addr, "GET", "/tiles/-1.0.kt1r", &[], &[]);
    assert_eq!(st, 200);
    assert_eq!(&body[0..4], b"KT1r");
    let (st, _, body) = http_request(lazy_addr, "GET", "/biomes/0.0.kt1b", &[], &[]);
    assert_eq!(st, 200);
    assert_eq!(&body[0..4], b"KT1b");
    lazy_srv.shutdown();
}

#[test]
fn integration_preview_subpath_readonly_telemetry_and_prometheus_metrics() {
    let out_dir = TempDirGuard::new("preview_it_out");
    let packed = PackedRegion {
        kt1r: b"KT1rDATA".to_vec(),
        kt1f: b"KT1fDATA".to_vec(),
        kt1b: b"KT1bDATA".to_vec(),
        metrics: kryeit_mapper::packer::PackMetrics {
            rx: 0,
            rz: 0,
            pack_ms: 2.5,
            kt1r_bytes: 8,
            kt1f_bytes: 8,
            kt1b_bytes: 8,
            chunk_count: 1024,
            non_empty_chunks: 10,
            state_count: 3,
            biome_count: 1,
            copycat_override_count: 0,
            culled_blocks: 5,
            kept_blocks: 10,
        },
    };
    save_packed_region(out_dir.path(), &packed).unwrap();
    let catalog = load_region_catalog(out_dir.path()).unwrap();
    save_regions_index(out_dir.path(), &catalog).unwrap();

    let cfg = ServerConfig {
        bind: "127.0.0.1:0".to_string(),
        web_dir: web_dir(),
        out_dir: Some(out_dir.path().to_path_buf()),
        world_dir: None,
        cull_cfg: CaveCullConfig::default(),
        default_regions: vec!["r.0.0".to_string()],
        live: Default::default(),
        base_path: Some("/preview".to_string()),
        read_only: true,
    };
    let state = ServerState::new_lazy(
        cfg,
        WorldConf::default(),
        Arc::new(BiomeRegistry::load(None, None, None).unwrap()),
        Arc::new(AssetStore::empty()),
        catalog,
        DEFAULT_TILE_CACHE_BYTES,
    );
    let srv = RunningServer::spawn(Arc::clone(&state)).unwrap();
    let addr = srv.local_addr();

    // Query-preserving 301 on /preview
    let (st, hdrs, _) = http_request(addr, "GET", "/preview?preview=1&tour=start", &[], &[]);
    assert_eq!(st, 301);
    assert_eq!(
        hdrs.get("location").map(|s| s.as_str()),
        Some("/preview/?preview=1&tour=start")
    );

    // Real web/index.html & font under /preview/
    let (st, _, idx_body) = http_request(addr, "GET", "/preview/", &[], &[]);
    assert_eq!(st, 200);
    assert!(String::from_utf8_lossy(&idx_body).contains("Kryeit"));

    // Config capabilities
    let (st, _, cfg_body) = http_request(addr, "GET", "/preview/api/config", &[], &[]);
    assert_eq!(st, 200);
    let cfg_json: Value = serde_json::from_slice(&cfg_body).unwrap();
    assert_eq!(cfg_json["capabilities"]["repack"], false);
    assert_eq!(cfg_json["capabilities"]["claims"], false);

    // Read-only repack rejection
    let (st, _, _) = http_request(addr, "POST", "/preview/api/repack?rx=0&rz=0", &[], &[]);
    assert_eq!(st, 403);

    // Tile miss -> hit -> 304 flow
    let (st, hdrs, kt1r) = http_request(addr, "GET", "/preview/tiles/0.0.kt1r", &[], &[]);
    assert_eq!(st, 200);
    assert_eq!(kt1r, b"KT1rDATA");
    let etag = hdrs.get("etag").unwrap().clone();
    let (st, _, _) = http_request(
        addr,
        "GET",
        "/preview/tiles/0.0.kt1r",
        &[("If-None-Match", &etag)],
        &[],
    );
    assert_eq!(st, 304);

    // Telemetry beacon validation & Prometheus /metrics
    let big_body = vec![b'x'; 4097];
    let (st, _, _) = http_request(
        addr,
        "POST",
        "/preview/api/telemetry",
        &[("Content-Type", "application/json")],
        &big_body,
    );
    assert_eq!(st, 413);

    let beacon = br#"{"v":1,"deviceClass":"tablet","browserFamily":"safari","gpuVendor":"apple","fps":58.5,"frameTimeMs":17.1,"tileLoadMs":[22.0],"tileDecodeMs":[4.0],"vramBytes":67108864,"errors":{"webgl":0,"worker":0,"fetch":0}}"#;
    let (st, hdrs, _) = http_request(
        addr,
        "POST",
        "/preview/api/telemetry",
        &[("Content-Type", "application/json")],
        beacon,
    );
    assert_eq!(st, 204);
    assert!(!hdrs.contains_key("set-cookie"));

    let (st, hdrs, metrics_body) = http_request(addr, "GET", "/metrics", &[], &[]);
    assert_eq!(st, 200);
    assert_eq!(
        hdrs.get("content-type").map(|s| s.as_str()),
        Some("text/plain; version=0.0.4; charset=utf-8")
    );
    let prom = String::from_utf8_lossy(&metrics_body);
    assert!(prom.contains(r#"kryeit_mapper_tile_requests_total{kind="kt1r",outcome="miss"} 1"#));
    assert!(
        prom.contains(r#"kryeit_mapper_tile_requests_total{kind="kt1r",outcome="not_modified"} 1"#)
    );
    assert!(prom.contains(
        r#"kryeit_mapper_client_beacons_total{device="tablet",browser="safari",gpu="apple"} 1"#
    ));
    assert!(prom.contains("kryeit_mapper_tile_cache_entries 1"));
    assert!(prom.contains("kryeit_mapper_regions_indexed 1"));

    srv.shutdown();
}
