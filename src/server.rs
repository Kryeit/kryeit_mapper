use std::collections::HashMap;
use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex, RwLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::assets::AssetStore;
use crate::biome::BiomeRegistry;
use crate::bodies::{bodies_count, bodies_json, read_body};
use crate::cull::CaveCullConfig;
use crate::live::{LiveConfig, LiveState};
use crate::markers::WorldConf;
use crate::packer::{pack_region_file, PackMetrics, PackedRegion};
use crate::telemetry::{Route, ServerGaugeSnapshot, TelemetryRegistry, TileKindLabel, TileOutcome};

const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;
const SSE_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);
pub const DEFAULT_TILE_CACHE_BYTES: usize = 256 * 1024 * 1024;
pub const REGIONS_INDEX_FILENAME: &str = "regions_index.json";

pub fn normalize_base_path(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim().trim_matches('/');
    if trimmed.is_empty() {
        None
    } else {
        Some(format!("/{trimmed}"))
    }
}

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub bind: String,
    pub web_dir: PathBuf,
    pub out_dir: Option<PathBuf>,
    pub world_dir: Option<PathBuf>,
    pub cull_cfg: CaveCullConfig,
    pub default_regions: Vec<String>,
    pub live: LiveConfig,
    pub base_path: Option<String>,
    pub read_only: bool,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            bind: "127.0.0.1:8080".to_string(),
            web_dir: PathBuf::from("./web"),
            out_dir: Some(PathBuf::from("./packed_out")),
            world_dir: None,
            cull_cfg: CaveCullConfig::default(),
            default_regions: vec!["r.-1.0".to_string(), "r.0.0".to_string()],
            live: LiveConfig::default(),
            base_path: None,
            read_only: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegionSummary {
    pub rx: i32,
    pub rz: i32,
    pub key: String,
    pub chunks: usize,
    pub non_empty_chunks: usize,
    pub culled_blocks: u64,
    pub kept_blocks: u64,
    pub pack_ms: f64,
    pub kt1r_bytes: usize,
    pub kt1f_bytes: usize,
    pub kt1b_bytes: usize,
    pub version: u64,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone)]
pub struct StoredRegion {
    pub rx: i32,
    pub rz: i32,
    pub key: String,
    pub kt1r: Vec<u8>,
    pub kt1f: Vec<u8>,
    pub kt1b: Vec<u8>,
    pub metrics: PackMetrics,
    pub version: u64,
    pub updated_at_ms: u64,
    pub etag_r: String,
    pub etag_f: String,
    pub etag_b: String,
}

impl StoredRegion {
    pub fn from_packed(packed: PackedRegion, version: u64, updated_at_ms: u64) -> Self {
        let rx = packed.metrics.rx;
        let rz = packed.metrics.rz;
        let key = format!("r.{rx}.{rz}");
        let etag_r = make_etag(&packed.kt1r, version);
        let etag_f = make_etag(&packed.kt1f, version);
        let etag_b = make_etag(&packed.kt1b, version);
        Self {
            rx,
            rz,
            key,
            kt1r: packed.kt1r,
            kt1f: packed.kt1f,
            kt1b: packed.kt1b,
            metrics: packed.metrics,
            version,
            updated_at_ms,
            etag_r,
            etag_f,
            etag_b,
        }
    }

    pub fn summary(&self) -> RegionSummary {
        RegionSummary {
            rx: self.rx,
            rz: self.rz,
            key: self.key.clone(),
            chunks: self.metrics.chunk_count,
            non_empty_chunks: self.metrics.non_empty_chunks,
            culled_blocks: self.metrics.culled_blocks,
            kept_blocks: self.metrics.kept_blocks,
            pack_ms: self.metrics.pack_ms,
            kt1r_bytes: self.kt1r.len(),
            kt1f_bytes: self.kt1f.len(),
            kt1b_bytes: self.kt1b.len(),
            version: self.version,
            updated_at_ms: self.updated_at_ms,
        }
    }
}

pub fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// When a file was last written, so that a tile keeps its address until it changes.
pub fn modified_millis(path: &Path) -> u64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or_else(now_millis, |d| d.as_millis() as u64)
}

pub(crate) fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

fn make_etag(bytes: &[u8], version: u64) -> String {
    format!("\"{:016x}-{}-v{}\"", fnv1a_64(bytes), bytes.len(), version)
}

pub fn save_packed_region(out_dir: &Path, packed: &PackedRegion) -> io::Result<()> {
    fs::create_dir_all(out_dir)?;
    let prefix = format!("{}.{}", packed.metrics.rx, packed.metrics.rz);
    fs::write(out_dir.join(format!("{prefix}.kt1r")), &packed.kt1r)?;
    fs::write(out_dir.join(format!("{prefix}.kt1f")), &packed.kt1f)?;
    fs::write(out_dir.join(format!("{prefix}.kt1b")), &packed.kt1b)?;
    let meta_bytes = serde_json::to_vec_pretty(&packed.metrics).map_err(io::Error::other)?;
    fs::write(out_dir.join(format!("{prefix}.meta.json")), meta_bytes)?;
    Ok(())
}

/// Persist a compact `regions_index.json` manifest in `out_dir` atomically so `serve` can open
/// 10,000+ packed regions in milliseconds without reading binary tile payloads into RAM.
pub fn save_regions_index(out_dir: &Path, summaries: &[RegionSummary]) -> io::Result<()> {
    fs::create_dir_all(out_dir)?;
    let mut sorted = summaries.to_vec();
    sorted.sort_by_key(|r| (r.rx, r.rz));
    let bytes = serde_json::to_vec(&sorted).map_err(io::Error::other)?;
    let tmp_path = out_dir.join(format!("{REGIONS_INDEX_FILENAME}.tmp"));
    let final_path = out_dir.join(REGIONS_INDEX_FILENAME);
    fs::write(&tmp_path, &bytes)?;
    fs::rename(&tmp_path, &final_path)?;
    Ok(())
}

/// Build a lightweight metadata-only catalog of all packed regions in `out_dir` without loading
/// `.kt1r`/`.kt1f`/`.kt1b` payloads into RAM. Prefers `regions_index.json` when present, falling
/// back to scanning directory entries and `.meta.json` files.
pub fn load_region_catalog(out_dir: &Path) -> io::Result<Vec<RegionSummary>> {
    if !out_dir.is_dir() {
        return Ok(Vec::new());
    }
    let idx_path = out_dir.join(REGIONS_INDEX_FILENAME);
    if idx_path.is_file() {
        if let Ok(bytes) = fs::read(&idx_path) {
            if let Ok(mut list) = serde_json::from_slice::<Vec<RegionSummary>>(&bytes) {
                list.sort_by_key(|r| (r.rx, r.rz));
                return Ok(list);
            }
        }
    }

    let mut summaries = Vec::new();
    let mut entries: Vec<PathBuf> = fs::read_dir(out_dir)?
        .filter_map(|e| e.ok().map(|d| d.path()))
        .collect();
    entries.sort();

    for path in entries {
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        let Some(stem) = name.strip_suffix(".kt1r") else {
            continue;
        };
        let Some((rx_s, rz_s)) = stem.split_once('.') else {
            continue;
        };
        let (Ok(rx), Ok(rz)) = (rx_s.parse::<i32>(), rz_s.parse::<i32>()) else {
            continue;
        };

        let kt1r_len = fs::metadata(&path).map(|m| m.len() as usize).unwrap_or(0);
        let kt1f_len = fs::metadata(out_dir.join(format!("{stem}.kt1f")))
            .map(|m| m.len() as usize)
            .unwrap_or(0);
        let kt1b_len = fs::metadata(out_dir.join(format!("{stem}.kt1b")))
            .map(|m| m.len() as usize)
            .unwrap_or(0);

        let meta_path = out_dir.join(format!("{stem}.meta.json"));
        let metrics = if meta_path.is_file() {
            fs::read(&meta_path)
                .ok()
                .and_then(|b| serde_json::from_slice::<PackMetrics>(&b).ok())
                .unwrap_or_else(|| fallback_metrics(rx, rz, kt1r_len, kt1f_len, kt1b_len))
        } else {
            fallback_metrics(rx, rz, kt1r_len, kt1f_len, kt1b_len)
        };

        summaries.push(RegionSummary {
            rx,
            rz,
            key: format!("r.{rx}.{rz}"),
            chunks: metrics.chunk_count,
            non_empty_chunks: metrics.non_empty_chunks,
            culled_blocks: metrics.culled_blocks,
            kept_blocks: metrics.kept_blocks,
            pack_ms: metrics.pack_ms,
            kt1r_bytes: kt1r_len,
            kt1f_bytes: kt1f_len,
            kt1b_bytes: kt1b_len,
            version: 1,
            updated_at_ms: modified_millis(&path),
        });
    }

    summaries.sort_by_key(|r| (r.rx, r.rz));
    Ok(summaries)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TileKind {
    Kt1r,
    Kt1f,
    Kt1b,
}

impl TileKind {
    fn ext(self) -> &'static str {
        match self {
            TileKind::Kt1r => "kt1r",
            TileKind::Kt1f => "kt1f",
            TileKind::Kt1b => "kt1b",
        }
    }
}

struct CachedTile {
    bytes: Arc<Vec<u8>>,
    etag: String,
    last_used: u64,
}

/// Bounded in-memory LRU cache for disk-backed `.kt1r`/`.kt1f`/`.kt1b` tile payloads.
pub struct TileLruCache {
    max_bytes: usize,
    used_bytes: usize,
    tick: u64,
    entries: HashMap<(i32, i32, TileKind, u64), CachedTile>,
}

impl TileLruCache {
    pub fn new(max_bytes: usize) -> Self {
        Self {
            max_bytes: max_bytes.max(1024 * 1024),
            used_bytes: 0,
            tick: 0,
            entries: HashMap::new(),
        }
    }

    pub fn get(&mut self, key: (i32, i32, TileKind, u64)) -> Option<(Arc<Vec<u8>>, String)> {
        self.tick = self.tick.wrapping_add(1);
        let t = self.tick;
        let entry = self.entries.get_mut(&key)?;
        entry.last_used = t;
        Some((Arc::clone(&entry.bytes), entry.etag.clone()))
    }

    pub fn insert(&mut self, key: (i32, i32, TileKind, u64), bytes: Arc<Vec<u8>>, etag: String) {
        let sz = bytes.len();
        if let Some(old) = self.entries.remove(&key) {
            self.used_bytes = self.used_bytes.saturating_sub(old.bytes.len());
        }
        if sz <= self.max_bytes {
            while self.used_bytes + sz > self.max_bytes && !self.entries.is_empty() {
                if let Some((&oldest_key, _)) = self.entries.iter().min_by_key(|(_, v)| v.last_used)
                {
                    if let Some(removed) = self.entries.remove(&oldest_key) {
                        self.used_bytes = self.used_bytes.saturating_sub(removed.bytes.len());
                    }
                } else {
                    break;
                }
            }
            self.tick = self.tick.wrapping_add(1);
            self.used_bytes += sz;
            self.entries.insert(
                key,
                CachedTile {
                    bytes,
                    etag,
                    last_used: self.tick,
                },
            );
        }
    }

    pub fn invalidate_region(&mut self, rx: i32, rz: i32) {
        let mut removed_bytes = 0usize;
        self.entries.retain(|&(erx, erz, _, _), v| {
            if erx == rx && erz == rz {
                removed_bytes += v.bytes.len();
                false
            } else {
                true
            }
        });
        self.used_bytes = self.used_bytes.saturating_sub(removed_bytes);
    }

    pub fn used_bytes(&self) -> usize {
        self.used_bytes
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

pub fn load_packed_dir(out_dir: &Path) -> io::Result<Vec<StoredRegion>> {
    if !out_dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut regions = Vec::new();
    let mut entries: Vec<PathBuf> = fs::read_dir(out_dir)?
        .filter_map(|e| e.ok().map(|d| d.path()))
        .collect();
    entries.sort();

    for path in entries {
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        let Some(stem) = name.strip_suffix(".kt1r") else {
            continue;
        };
        let Some((rx_s, rz_s)) = stem.split_once('.') else {
            continue;
        };
        let (Ok(rx), Ok(rz)) = (rx_s.parse::<i32>(), rz_s.parse::<i32>()) else {
            continue;
        };

        let kt1r = fs::read(&path)?;
        let kt1f = fs::read(out_dir.join(format!("{stem}.kt1f"))).unwrap_or_default();
        let kt1b = fs::read(out_dir.join(format!("{stem}.kt1b"))).unwrap_or_default();

        let meta_path = out_dir.join(format!("{stem}.meta.json"));
        let metrics = if meta_path.is_file() {
            fs::read(&meta_path)
                .ok()
                .and_then(|b| serde_json::from_slice::<PackMetrics>(&b).ok())
                .unwrap_or_else(|| fallback_metrics(rx, rz, kt1r.len(), kt1f.len(), kt1b.len()))
        } else {
            fallback_metrics(rx, rz, kt1r.len(), kt1f.len(), kt1b.len())
        };

        let packed = PackedRegion {
            kt1r,
            kt1f,
            kt1b,
            metrics,
        };
        regions.push(StoredRegion::from_packed(packed, 1, now_millis()));
    }

    Ok(regions)
}

fn fallback_metrics(
    rx: i32,
    rz: i32,
    kt1r_bytes: usize,
    kt1f_bytes: usize,
    kt1b_bytes: usize,
) -> PackMetrics {
    PackMetrics {
        rx,
        rz,
        pack_ms: 0.0,
        kt1r_bytes,
        kt1f_bytes,
        kt1b_bytes,
        chunk_count: 1024,
        non_empty_chunks: 1024,
        state_count: 0,
        biome_count: 0,
        copycat_override_count: 0,
        culled_blocks: 0,
        kept_blocks: 0,
    }
}

pub struct ServerState {
    pub config: ServerConfig,
    pub base_path: Option<String>,
    pub world_conf: RwLock<WorldConf>,
    pub biomes: Arc<BiomeRegistry>,
    pub assets: Arc<AssetStore>,
    pub ct_index_json: Vec<u8>,
    pub regions: RwLock<HashMap<(i32, i32), StoredRegion>>,
    pub catalog: RwLock<HashMap<(i32, i32), RegionSummary>>,
    pub tile_cache: Mutex<TileLruCache>,
    index_lock: Mutex<()>,
    pub telemetry: TelemetryRegistry,
    bodies_indexed: AtomicUsize,
    live: LiveState,
    sse_clients: Mutex<Vec<mpsc::Sender<String>>>,
    shutdown: AtomicBool,
}

impl ServerState {
    pub fn new(
        config: ServerConfig,
        world_conf: WorldConf,
        biomes: Arc<BiomeRegistry>,
        assets: Arc<AssetStore>,
        initial_regions: Vec<StoredRegion>,
    ) -> Arc<Self> {
        let mut reg_map = HashMap::new();
        let mut cat_map = HashMap::new();
        for r in initial_regions {
            cat_map.insert((r.rx, r.rz), r.summary());
            reg_map.insert((r.rx, r.rz), r);
        }
        let ct_index_json =
            serde_json::to_vec(&assets.build_ct_index()).unwrap_or_else(|_| b"[]".to_vec());
        let base_path = normalize_base_path(config.base_path.as_deref());
        let bodies_indexed = config.out_dir.as_deref().map(bodies_count).unwrap_or(0);
        Arc::new(Self {
            live: LiveState::new(config.live.clone(), config.world_dir.as_deref()),
            config,
            base_path,
            world_conf: RwLock::new(world_conf),
            biomes,
            assets,
            ct_index_json,
            regions: RwLock::new(reg_map),
            catalog: RwLock::new(cat_map),
            tile_cache: Mutex::new(TileLruCache::new(DEFAULT_TILE_CACHE_BYTES)),
            index_lock: Mutex::new(()),
            telemetry: TelemetryRegistry::new(),
            bodies_indexed: AtomicUsize::new(bodies_indexed),
            sse_clients: Mutex::new(Vec::new()),
            shutdown: AtomicBool::new(false),
        })
    }

    /// Create a lazy disk-backed `ServerState` that serves up to 10,000+ regions from
    /// `config.out_dir` through a bounded LRU cache without holding all tile bytes in RAM.
    pub fn new_lazy(
        config: ServerConfig,
        world_conf: WorldConf,
        biomes: Arc<BiomeRegistry>,
        assets: Arc<AssetStore>,
        catalog_entries: Vec<RegionSummary>,
        max_cache_bytes: usize,
    ) -> Arc<Self> {
        let mut cat_map = HashMap::with_capacity(catalog_entries.len());
        for s in catalog_entries {
            cat_map.insert((s.rx, s.rz), s);
        }
        let ct_index_json =
            serde_json::to_vec(&assets.build_ct_index()).unwrap_or_else(|_| b"[]".to_vec());
        let base_path = normalize_base_path(config.base_path.as_deref());
        let bodies_indexed = config.out_dir.as_deref().map(bodies_count).unwrap_or(0);
        Arc::new(Self {
            live: LiveState::new(config.live.clone(), config.world_dir.as_deref()),
            config,
            base_path,
            world_conf: RwLock::new(world_conf),
            biomes,
            assets,
            ct_index_json,
            regions: RwLock::new(HashMap::new()),
            catalog: RwLock::new(cat_map),
            tile_cache: Mutex::new(TileLruCache::new(max_cache_bytes)),
            index_lock: Mutex::new(()),
            telemetry: TelemetryRegistry::new(),
            bodies_indexed: AtomicUsize::new(bodies_indexed),
            sse_clients: Mutex::new(Vec::new()),
            shutdown: AtomicBool::new(false),
        })
    }

    pub fn region_summaries(&self) -> Vec<RegionSummary> {
        let guard = self.catalog.read().unwrap();
        let mut list: Vec<RegionSummary> = guard.values().cloned().collect();
        list.sort_by_key(|r| (r.rx, r.rz));
        list
    }

    pub fn region_count(&self) -> usize {
        self.catalog.read().unwrap().len()
    }

    pub fn bodies_count(&self) -> usize {
        if let Some(out_dir) = self.config.out_dir.as_deref() {
            let count = bodies_count(out_dir);
            self.bodies_indexed.store(count, Ordering::Relaxed);
            count
        } else {
            self.bodies_indexed.load(Ordering::Relaxed)
        }
    }

    /// Load a binary tile (`.kt1r`, `.kt1f`, or `.kt1b`) from in-memory `regions` first,
    /// falling back to the bounded LRU disk cache backed by `config.out_dir`.
    pub fn read_tile_bytes(
        &self,
        rx: i32,
        rz: i32,
        kind: TileKind,
    ) -> Option<(Arc<Vec<u8>>, String)> {
        self.read_tile_bytes_tracked(rx, rz, kind)
            .map(|(bytes, etag, _)| (bytes, etag))
    }

    fn read_tile_bytes_tracked(
        &self,
        rx: i32,
        rz: i32,
        kind: TileKind,
    ) -> Option<(Arc<Vec<u8>>, String, TileOutcome)> {
        {
            let guard = self.regions.read().unwrap();
            if let Some(reg) = guard.get(&(rx, rz)) {
                let (bytes, etag) = match kind {
                    TileKind::Kt1r => (&reg.kt1r, &reg.etag_r),
                    TileKind::Kt1f => (&reg.kt1f, &reg.etag_f),
                    TileKind::Kt1b => (&reg.kt1b, &reg.etag_b),
                };
                return Some((Arc::new(bytes.clone()), etag.clone(), TileOutcome::Hit));
            }
        }

        let version = {
            let cat = self.catalog.read().unwrap();
            cat.get(&(rx, rz)).map(|s| s.version)?
        };
        let cache_key = (rx, rz, kind, version);
        {
            let mut cache = self.tile_cache.lock().unwrap();
            if let Some((bytes, etag)) = cache.get(cache_key) {
                return Some((bytes, etag, TileOutcome::Hit));
            }
        }

        let out_dir = self.config.out_dir.as_ref()?;
        let path = out_dir.join(format!("{rx}.{rz}.{}", kind.ext()));
        let raw = fs::read(&path).ok()?;
        let etag = make_etag(&raw, version);
        let arc = Arc::new(raw);
        {
            let mut cache = self.tile_cache.lock().unwrap();
            cache.insert(cache_key, Arc::clone(&arc), etag.clone());
        }
        Some((arc, etag, TileOutcome::Miss))
    }

    /// Whether `?v={version}-{updatedAtMs}` names the tiles as they are now. Ask before reading
    /// them: a repack in between then only puts newer bytes under an address nobody asks for again.
    fn is_current_tile(&self, rx: i32, rz: i32, query: &str) -> bool {
        let Some(v) = query.split('&').find_map(|p| p.strip_prefix("v=")) else {
            return false;
        };
        let cat = self.catalog.read().unwrap();
        cat.get(&(rx, rz))
            .is_some_and(|r| v == format!("{}-{}", r.version, r.updated_at_ms))
    }

    /// Keep the index in step with repacked tiles. Otherwise a restart would bring back the old
    /// version, and with it the address under which browsers still have the old tiles.
    fn update_index(&self) {
        let Some(out_dir) = &self.config.out_dir else {
            return;
        };
        let _one_at_a_time = self.index_lock.lock().unwrap();
        if out_dir.join(REGIONS_INDEX_FILENAME).is_file() {
            if let Err(e) = save_regions_index(out_dir, &self.region_summaries()) {
                eprintln!("warn: could not update {REGIONS_INDEX_FILENAME}: {e}");
            }
        }
    }

    pub fn broadcast_sse(&self, event: &str, data_json: &str) {
        self.telemetry.record_sse_event(event);
        let msg = format!("event: {event}\ndata: {data_json}\n\n");
        let mut clients = self.sse_clients.lock().unwrap();
        clients.retain(|tx| tx.send(msg.clone()).is_ok());
    }

    pub fn repack_region(&self, rx: i32, rz: i32) -> Result<RegionSummary, (u16, String)> {
        let world_dir = self.config.world_dir.as_ref().ok_or_else(|| {
            (
                400u16,
                "server started without --world directory; cannot repack from .mca".to_string(),
            )
        })?;
        let mca_path = world_dir.join("region").join(format!("r.{rx}.{rz}.mca"));
        if !mca_path.is_file() {
            return Err((
                404u16,
                format!("region file not found: {}", mca_path.display()),
            ));
        }

        let packed = pack_region_file(&mca_path, &self.biomes, &self.config.cull_cfg)
            .map_err(|e| (500u16, format!("pack error: {e}")))?;

        if let Some(out_dir) = &self.config.out_dir {
            save_packed_region(out_dir, &packed)
                .map_err(|e| (500u16, format!("failed writing packed files: {e}")))?;
        }

        let ts = now_millis();
        let summary = {
            let mut cat = self.catalog.write().unwrap();
            let next_ver = cat.get(&(rx, rz)).map(|r| r.version + 1).unwrap_or(1);
            let stored = StoredRegion::from_packed(packed, next_ver, ts);
            let sum = stored.summary();
            cat.insert((rx, rz), sum.clone());

            // Invalidate disk cache for this region; if serving lazily from disk with a large
            // catalog, avoid pinning repacked buffers forever in `regions` when out_dir is present.
            self.tile_cache.lock().unwrap().invalidate_region(rx, rz);
            let mut guard = self.regions.write().unwrap();
            if cat.len() <= 64 || self.config.out_dir.is_none() {
                guard.insert((rx, rz), stored);
            } else {
                guard.remove(&(rx, rz));
            }
            sum
        };
        self.update_index();

        let payload = json!({
            "rx": summary.rx,
            "rz": summary.rz,
            "version": summary.version,
            "updatedAtMs": summary.updated_at_ms
        });
        self.broadcast_sse("region_updated", &payload.to_string());

        Ok(summary)
    }

    pub fn build_config_json(&self) -> Value {
        let wc = self.world_conf.read().unwrap();
        let mut default_regions = self.config.default_regions.clone();
        if default_regions.is_empty() {
            default_regions = self.region_summaries().into_iter().map(|r| r.key).collect();
        }
        let has_bluemap = self
            .config
            .live
            .bluemap
            .as_deref()
            .is_some_and(|s| !s.is_empty());
        let has_tracks = self.live.has_tracks();
        let has_bodies = self.bodies_count() > 0;
        let has_trains = self.live.has_trains();
        let can_repack = !self.config.read_only && self.config.world_dir.is_some();
        json!({
            "name": wc.name,
            "dimension": wc.dimension,
            "skyColor": wc.sky_color,
            "voidColor": wc.void_color,
            "ambientLight": wc.ambient_light,
            "bounds": {
                "minX": wc.bounds.min_x,
                "maxX": wc.bounds.max_x,
                "minZ": wc.bounds.min_z,
                "maxZ": wc.bounds.max_z
            },
            "caveCullY": wc.remove_caves_below_y,
            "caveDetectionOceanFloor": wc.cave_detection_ocean_floor,
            "defaultRegions": default_regions,
            "biomeCount": self.biomes.biomes.len(),
            "assetCount": self.assets.metrics.total_assets,
            "markerCount": wc.marker_count,
            "markerSetCount": wc.marker_set_count,
            "capabilities": {
                "claims": has_bluemap,
                "players": has_bluemap,
                "tracks": has_tracks,
                "bodies": has_bodies,
                "trains": has_trains,
                "repack": can_repack
            }
        })
    }

    pub fn build_metrics_json(&self) -> Value {
        let regions = self.region_summaries();
        let total_pack_ms: f64 = regions.iter().map(|r| r.pack_ms).sum();
        let total_kt1r_bytes: usize = regions.iter().map(|r| r.kt1r_bytes).sum();
        let total_kt1f_bytes: usize = regions.iter().map(|r| r.kt1f_bytes).sum();
        let total_kt1b_bytes: usize = regions.iter().map(|r| r.kt1b_bytes).sum();
        let total_culled_blocks: u64 = regions.iter().map(|r| r.culled_blocks).sum();
        let total_kept_blocks: u64 = regions.iter().map(|r| r.kept_blocks).sum();
        let wc = self.world_conf.read().unwrap();
        let cache_used = self.tile_cache.lock().unwrap().used_bytes();

        if regions.len() > 256 {
            json!({
                "regionCount": regions.len(),
                "totalPackMs": total_pack_ms,
                "totalKt1rBytes": total_kt1r_bytes,
                "totalKt1fBytes": total_kt1f_bytes,
                "totalKt1bBytes": total_kt1b_bytes,
                "totalCulledBlocks": total_culled_blocks,
                "totalKeptBlocks": total_kept_blocks,
                "tileCacheBytes": cache_used,
                "biomeCount": self.biomes.biomes.len(),
                "assets": self.assets.metrics,
                "markerSetCount": wc.marker_set_count,
                "markerCount": wc.marker_count
            })
        } else {
            json!({
                "regions": regions,
                "regionCount": regions.len(),
                "totalPackMs": total_pack_ms,
                "totalKt1rBytes": total_kt1r_bytes,
                "totalKt1fBytes": total_kt1f_bytes,
                "totalKt1bBytes": total_kt1b_bytes,
                "totalCulledBlocks": total_culled_blocks,
                "totalKeptBlocks": total_kept_blocks,
                "tileCacheBytes": cache_used,
                "biomeCount": self.biomes.biomes.len(),
                "assets": self.assets.metrics,
                "markerSetCount": wc.marker_set_count,
                "markerCount": wc.marker_count
            })
        }
    }

    pub fn build_biomes_json(&self) -> Value {
        let mut map = serde_json::Map::new();
        for (id, col) in &self.biomes.biomes {
            map.insert(
                id.clone(),
                json!({
                    "grass": col.grass,
                    "foliage": col.foliage,
                    "water": col.water
                }),
            );
        }
        Value::Object(map)
    }
}

pub struct RunningServer {
    addr: SocketAddr,
    state: Arc<ServerState>,
    handle: Option<JoinHandle<()>>,
}

impl RunningServer {
    pub fn spawn(state: Arc<ServerState>) -> io::Result<Self> {
        let listener = TcpListener::bind(&state.config.bind)?;
        let addr = listener.local_addr()?;
        let state_clone = Arc::clone(&state);
        let handle = thread::Builder::new()
            .name("http-accept".to_string())
            .spawn(move || accept_loop(listener, state_clone))?;

        Ok(Self {
            addr,
            state,
            handle: Some(handle),
        })
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.addr
    }

    pub fn base_url(&self) -> String {
        format!("http://{}", self.addr)
    }

    pub fn state(&self) -> &Arc<ServerState> {
        &self.state
    }

    pub fn shutdown(mut self) {
        self.stop_inner();
    }

    fn stop_inner(&mut self) {
        self.state.shutdown.store(true, Ordering::SeqCst);
        // Clear SSE senders so live SSE threads exit promptly
        self.state.sse_clients.lock().unwrap().clear();
        // Wake blocking accept()
        let _ = TcpStream::connect_timeout(&self.addr, Duration::from_millis(200));
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

impl Drop for RunningServer {
    fn drop(&mut self) {
        self.stop_inner();
    }
}

pub fn serve_blocking(state: Arc<ServerState>) -> io::Result<()> {
    let listener = TcpListener::bind(&state.config.bind)?;
    accept_loop(listener, state);
    Ok(())
}

fn accept_loop(listener: TcpListener, state: Arc<ServerState>) {
    while !state.shutdown.load(Ordering::SeqCst) {
        match listener.accept() {
            Ok((stream, _peer)) => {
                if state.shutdown.load(Ordering::SeqCst) {
                    break;
                }
                let st = Arc::clone(&state);
                let _ = thread::Builder::new()
                    .name("http-conn".to_string())
                    .spawn(move || handle_connection(stream, st));
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
}

struct HttpRequest {
    method: String,
    target: String,
    version: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

fn read_http_request<R: BufRead>(reader: &mut R) -> io::Result<Option<HttpRequest>> {
    let mut header_bytes = Vec::with_capacity(1024);
    let mut line = String::new();

    // Read request line (skipping leading empty CRLFs per RFC 9112 tolerance)
    loop {
        line.clear();
        let n = reader.read_line(&mut line)?;
        if n == 0 {
            return Ok(None);
        }
        if line != "\r\n" && line != "\n" {
            break;
        }
    }
    header_bytes.extend_from_slice(line.as_bytes());

    let req_line = line.trim_end_matches(&['\r', '\n'][..]);
    let mut parts = req_line.split_whitespace();
    let Some(method_s) = parts.next() else {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "missing method"));
    };
    let Some(target_s) = parts.next() else {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "missing target"));
    };
    let method = method_s.to_ascii_uppercase();
    let target = target_s.to_string();
    let version = parts.next().unwrap_or("HTTP/1.1").to_string();

    let mut headers = HashMap::new();
    loop {
        line.clear();
        let n = reader.read_line(&mut line)?;
        if n == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "EOF inside HTTP headers",
            ));
        }
        header_bytes.extend_from_slice(line.as_bytes());
        if header_bytes.len() > MAX_HEADER_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "HTTP headers too large",
            ));
        }
        let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let is_chunked = headers
        .get("transfer-encoding")
        .map(|v| v.to_ascii_lowercase().contains("chunked"))
        .unwrap_or(false);

    let body = if is_chunked {
        read_chunked_body(reader)?
    } else if let Some(cl_str) = headers.get("content-length") {
        let cl = cl_str
            .parse::<usize>()
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid Content-Length"))?;
        if cl > MAX_BODY_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "request body too large",
            ));
        }
        let mut buf = vec![0u8; cl];
        reader.read_exact(&mut buf)?;
        buf
    } else {
        Vec::new()
    };

    Ok(Some(HttpRequest {
        method,
        target,
        version,
        headers,
        body,
    }))
}

fn read_chunked_body<R: BufRead>(reader: &mut R) -> io::Result<Vec<u8>> {
    let mut out = Vec::new();
    let mut line = String::new();
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "EOF in chunked body",
            ));
        }
        let size_part = line
            .trim_end_matches(&['\r', '\n'][..])
            .split(';')
            .next()
            .unwrap_or("")
            .trim();
        let chunk_size = usize::from_str_radix(size_part, 16)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid chunk size"))?;
        if chunk_size == 0 {
            // Drain trailer lines up to empty line
            loop {
                line.clear();
                if reader.read_line(&mut line)? == 0 {
                    break;
                }
                if line == "\r\n" || line == "\n" {
                    break;
                }
            }
            break;
        }
        if out.len() + chunk_size > MAX_BODY_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "chunked body too large",
            ));
        }
        let start = out.len();
        out.resize(start + chunk_size, 0);
        reader.read_exact(&mut out[start..])?;
        // Consume CRLF after chunk payload
        let mut crlf = [0u8; 2];
        reader.read_exact(&mut crlf)?;
    }
    Ok(out)
}

fn handle_connection(stream: TcpStream, state: Arc<ServerState>) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(15)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(15)));
    let _ = stream.set_nodelay(true);

    let Ok(read_clone) = stream.try_clone() else {
        return;
    };
    let mut reader = BufReader::new(read_clone);
    let mut writer = stream;

    loop {
        if state.shutdown.load(Ordering::SeqCst) {
            break;
        }
        let req = match read_http_request(&mut reader) {
            Ok(Some(r)) => r,
            Ok(None) => break,
            Err(e) => {
                if e.kind() != io::ErrorKind::WouldBlock && e.kind() != io::ErrorKind::TimedOut {
                    if let Ok(n) = send_json(
                        &mut writer,
                        400,
                        &json!({"error": format!("bad request: {e}")}),
                        false,
                        true,
                    ) {
                        state.telemetry.record_http(Route::Other, 400, n);
                    }
                }
                break;
            }
        };

        let (raw_path, query) = match req.target.split_once('?') {
            Some((p, q)) => (p, q),
            None => (req.target.as_str(), ""),
        };
        let path = percent_decode(raw_path);

        let conn_hdr = req
            .headers
            .get("connection")
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();
        let keep_alive = if req.version == "HTTP/1.0" {
            conn_hdr.contains("keep-alive")
        } else {
            !conn_hdr.contains("close")
        };

        let is_head = req.method == "HEAD";
        let close_after = !keep_alive;

        let effective_path: &str = if let Some(bp) = state.base_path.as_deref() {
            if path == bp {
                let loc = if query.is_empty() {
                    format!("{bp}/")
                } else {
                    format!("{bp}/?{query}")
                };
                match send_301(&mut writer, &loc, close_after) {
                    Ok(n) => {
                        state.telemetry.record_http(Route::Index, 301, n);
                        if close_after {
                            break;
                        }
                        continue;
                    }
                    Err(_) => break,
                }
            } else if let Some(rest) = path.strip_prefix(bp) {
                if rest.starts_with('/') {
                    rest
                } else {
                    path.as_str()
                }
            } else {
                path.as_str()
            }
        } else {
            path.as_str()
        };

        if req.method == "GET" && effective_path == "/api/events" {
            handle_sse(&mut writer, &state);
            break;
        }

        match dispatch_request(
            &req,
            effective_path,
            query,
            is_head,
            close_after,
            &state,
            &mut writer,
        ) {
            Ok((route, status, bytes_sent)) => {
                state.telemetry.record_http(route, status, bytes_sent);
                if close_after {
                    break;
                }
            }
            Err(_) => break,
        }
    }
}

fn handle_sse(writer: &mut TcpStream, state: &Arc<ServerState>) {
    let _sse_guard = state.telemetry.enter_sse();
    let _ = writer.set_write_timeout(Some(Duration::from_secs(10)));
    let mut peer_probe = writer.try_clone().ok();
    if let Some(probe) = peer_probe.as_ref() {
        let _ = probe.set_read_timeout(Some(Duration::from_millis(2)));
    }
    let headers = concat!(
        "HTTP/1.1 200 OK\r\n",
        "Content-Type: text/event-stream; charset=utf-8\r\n",
        "Cache-Control: no-cache\r\n",
        "Connection: close\r\n",
        "Access-Control-Allow-Origin: *\r\n",
        "X-Accel-Buffering: no\r\n",
        "\r\n"
    );
    if writer.write_all(headers.as_bytes()).is_err() {
        return;
    }

    let (tx, rx) = mpsc::channel::<String>();
    {
        let mut clients = state.sse_clients.lock().unwrap();
        clients.push(tx);
    }

    let count = state.region_count();
    let hello = if count <= 256 {
        json!({
            "type": "hello",
            "regionCount": count,
            "regions": state.region_summaries(),
            "ts": now_millis()
        })
    } else {
        json!({
            "type": "hello",
            "regionCount": count,
            "ts": now_millis()
        })
    };
    let initial = format!("event: hello\ndata: {hello}\n\n");
    state.telemetry.record_sse_event("hello");
    if writer.write_all(initial.as_bytes()).is_err() || writer.flush().is_err() {
        return;
    }
    state
        .telemetry
        .record_http(Route::ApiEvents, 200, headers.len() + initial.len());

    let mut idle_secs = 0u64;
    let heartbeat_secs = SSE_HEARTBEAT_INTERVAL.as_secs().max(1);
    let mut probe_buf = [0u8; 1];
    loop {
        if state.shutdown.load(Ordering::SeqCst) {
            break;
        }
        match rx.recv_timeout(Duration::from_secs(1)) {
            Ok(msg) => {
                idle_secs = 0;
                if writer.write_all(msg.as_bytes()).is_err() || writer.flush().is_err() {
                    break;
                }
                state
                    .telemetry
                    .record_http_bytes(Route::ApiEvents, msg.len());
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if let Some(probe) = peer_probe.as_mut() {
                    match probe.read(&mut probe_buf) {
                        Ok(0) => break,
                        Ok(_) => {}
                        Err(e)
                            if e.kind() == io::ErrorKind::WouldBlock
                                || e.kind() == io::ErrorKind::TimedOut => {}
                        Err(_) => break,
                    }
                }
                idle_secs += 1;
                if idle_secs >= heartbeat_secs {
                    idle_secs = 0;
                    let hb = format!("event: heartbeat\ndata: {{\"ts\":{}}}\n\n", now_millis());
                    if writer.write_all(hb.as_bytes()).is_err() || writer.flush().is_err() {
                        break;
                    }
                    state.telemetry.record_sse_event("heartbeat");
                    state
                        .telemetry
                        .record_http_bytes(Route::ApiEvents, hb.len());
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
}

fn dispatch_request(
    req: &HttpRequest,
    path: &str,
    query: &str,
    is_head: bool,
    close: bool,
    state: &Arc<ServerState>,
    writer: &mut TcpStream,
) -> io::Result<(Route, u16, usize)> {
    if req.method == "OPTIONS" {
        let n = send_empty_options(writer, close)?;
        return Ok((Route::Other, 204, n));
    }

    let is_get_or_head = req.method == "GET" || req.method == "HEAD";

    if is_get_or_head && path == "/metrics" {
        let (tile_cache_bytes, tile_cache_entries) = {
            let cache = state.tile_cache.lock().unwrap();
            (cache.used_bytes(), cache.len())
        };
        let gauges = ServerGaugeSnapshot {
            tile_cache_bytes,
            tile_cache_entries,
            regions_indexed: state.region_count(),
            bodies_indexed: state.bodies_count(),
        };
        let body = state.telemetry.render_prometheus(gauges);
        let n = send_bytes(
            writer,
            200,
            "text/plain; version=0.0.4; charset=utf-8",
            body.as_bytes(),
            &[("Cache-Control", "no-store")],
            is_head,
            close,
        )?;
        return Ok((Route::Metrics, 200, n));
    }

    if req.method == "POST" && path == "/api/telemetry" {
        return match state.telemetry.record_json_bytes(&req.body) {
            Ok(()) => {
                let n = send_bytes(
                    writer,
                    204,
                    "text/plain; charset=utf-8",
                    &[],
                    &[("Cache-Control", "no-store")],
                    false,
                    close,
                )?;
                Ok((Route::ApiTelemetry, 204, n))
            }
            Err(err) => {
                let status = err.status_code();
                let n = send_json(
                    writer,
                    status,
                    &json!({"error": err.message()}),
                    false,
                    close,
                )?;
                Ok((Route::ApiTelemetry, status, n))
            }
        };
    }

    if is_get_or_head && path == "/api/config" {
        let val = state.build_config_json();
        let n = send_json(writer, 200, &val, is_head, close)?;
        return Ok((Route::ApiConfig, 200, n));
    }

    if is_get_or_head && path == "/api/regions" {
        let list = state.region_summaries();
        let n = send_json(writer, 200, &json!(list), is_head, close)?;
        return Ok((Route::ApiRegions, 200, n));
    }

    if is_get_or_head && path == "/api/bodies" {
        let list = state.config.out_dir.as_deref().map(bodies_json);
        let val = json!({ "bodies": list.unwrap_or_else(|| json!([])) });
        let n = send_json(writer, 200, &val, is_head, close)?;
        return Ok((Route::ApiBodies, 200, n));
    }

    if is_get_or_head && path.starts_with("/bodies/") {
        let t0 = Instant::now();
        let hash = path["/bodies/".len()..].strip_suffix(".kt1d");
        let out_dir = state.config.out_dir.as_deref();
        return match out_dir.zip(hash).and_then(|(dir, h)| read_body(dir, h)) {
            // The name is the hash of what is in it, so it never changes.
            Some(bytes) => {
                state.telemetry.record_tile(
                    TileKindLabel::Kt1d,
                    TileOutcome::Miss,
                    Some(t0.elapsed()),
                );
                let n = send_bytes(
                    writer,
                    200,
                    "application/octet-stream",
                    &bytes,
                    &[("Cache-Control", "public, max-age=31536000, immutable")],
                    is_head,
                    close,
                )?;
                Ok((Route::Bodies, 200, n))
            }
            None => {
                state.telemetry.record_tile(
                    TileKindLabel::Kt1d,
                    TileOutcome::NotFound,
                    Some(t0.elapsed()),
                );
                let n = send_json(
                    writer,
                    404,
                    &json!({"error": "body not found", "path": path}),
                    is_head,
                    close,
                )?;
                Ok((Route::Bodies, 404, n))
            }
        };
    }

    if is_get_or_head && path == "/api/biomes" {
        let val = state.build_biomes_json();
        let n = send_json(writer, 200, &val, is_head, close)?;
        return Ok((Route::ApiBiomes, 200, n));
    }

    if is_get_or_head && path == "/api/markers" {
        let val = state.world_conf.read().unwrap().markers_json();
        let n = send_json(writer, 200, &val, is_head, close)?;
        return Ok((Route::ApiMarkers, 200, n));
    }

    if is_get_or_head && path == "/api/metrics" {
        let val = state.build_metrics_json();
        let n = send_json(writer, 200, &val, is_head, close)?;
        return Ok((Route::ApiMetrics, 200, n));
    }

    if is_get_or_head && path == "/api/assets/ct-index" {
        let n = send_bytes(
            writer,
            200,
            "application/json; charset=utf-8",
            &state.ct_index_json,
            &[("Cache-Control", "no-store")],
            is_head,
            close,
        )?;
        return Ok((Route::ApiAssets, 200, n));
    }

    if is_get_or_head && path.starts_with("/tiles/") {
        let t0 = Instant::now();
        let rest = &path["/tiles/".len()..];
        if let Some((rx, rz, ext)) = parse_tile_filename(rest) {
            let kind_opt = match ext {
                "kt1r" => Some((TileKind::Kt1r, TileKindLabel::Kt1r)),
                "kt1f" => Some((TileKind::Kt1f, TileKindLabel::Kt1f)),
                _ => None,
            };
            if let Some((kind, label)) = kind_opt {
                let keep = state.is_current_tile(rx, rz, query);
                if let Some((bytes, etag, source_outcome)) =
                    state.read_tile_bytes_tracked(rx, rz, kind)
                {
                    if req.headers.get("if-none-match").map(|s| s.as_str()) == Some(etag.as_str()) {
                        state.telemetry.record_tile(
                            label,
                            TileOutcome::NotModified,
                            Some(t0.elapsed()),
                        );
                        let n = send_304(writer, &etag, keep, close)?;
                        return Ok((Route::Tiles, 304, n));
                    }
                    state
                        .telemetry
                        .record_tile(label, source_outcome, Some(t0.elapsed()));
                    let n = send_binary_tile(writer, &bytes, &etag, keep, is_head, close)?;
                    return Ok((Route::Tiles, 200, n));
                }
                state
                    .telemetry
                    .record_tile(label, TileOutcome::NotFound, Some(t0.elapsed()));
                let n = send_json(
                    writer,
                    404,
                    &json!({"error": "region tile not found", "rx": rx, "rz": rz}),
                    is_head,
                    close,
                )?;
                return Ok((Route::Tiles, 404, n));
            }
        }
        let n = send_json(
            writer,
            404,
            &json!({"error": "invalid tile path", "path": path}),
            is_head,
            close,
        )?;
        return Ok((Route::Tiles, 404, n));
    }

    if is_get_or_head && path.starts_with("/biomes/") {
        let t0 = Instant::now();
        let rest = &path["/biomes/".len()..];
        if let Some((rx, rz, ext)) = parse_tile_filename(rest) {
            if ext == "kt1b" {
                let keep = state.is_current_tile(rx, rz, query);
                if let Some((bytes, etag, source_outcome)) =
                    state.read_tile_bytes_tracked(rx, rz, TileKind::Kt1b)
                {
                    if req.headers.get("if-none-match").map(|s| s.as_str()) == Some(etag.as_str()) {
                        state.telemetry.record_tile(
                            TileKindLabel::Kt1b,
                            TileOutcome::NotModified,
                            Some(t0.elapsed()),
                        );
                        let n = send_304(writer, &etag, keep, close)?;
                        return Ok((Route::Biomes, 304, n));
                    }
                    state.telemetry.record_tile(
                        TileKindLabel::Kt1b,
                        source_outcome,
                        Some(t0.elapsed()),
                    );
                    let n = send_binary_tile(writer, &bytes, &etag, keep, is_head, close)?;
                    return Ok((Route::Biomes, 200, n));
                }
                state.telemetry.record_tile(
                    TileKindLabel::Kt1b,
                    TileOutcome::NotFound,
                    Some(t0.elapsed()),
                );
                let n = send_json(
                    writer,
                    404,
                    &json!({"error": "biome tile not found", "rx": rx, "rz": rz}),
                    is_head,
                    close,
                )?;
                return Ok((Route::Biomes, 404, n));
            }
        }
        let n = send_json(
            writer,
            404,
            &json!({"error": "invalid biome tile path", "path": path}),
            is_head,
            close,
        )?;
        return Ok((Route::Biomes, 404, n));
    }

    if is_get_or_head && path.starts_with("/assets/") {
        let rel = &path["/assets/".len()..];
        if let Some(entry) = state.assets.get(rel) {
            let n = send_bytes(
                writer,
                200,
                entry.content_type,
                &entry.bytes,
                &[],
                is_head,
                close,
            )?;
            return Ok((Route::Assets, 200, n));
        }
        let n = send_json(
            writer,
            404,
            &json!({"error": "asset not found", "path": rel}),
            is_head,
            close,
        )?;
        return Ok((Route::Assets, 404, n));
    }

    if req.method == "POST" && path == "/api/assets/batch" {
        #[derive(Deserialize)]
        struct BatchReq {
            paths: Vec<String>,
        }
        let parsed: BatchReq = match serde_json::from_slice(&req.body) {
            Ok(p) => p,
            Err(e) => {
                let n = send_json(
                    writer,
                    400,
                    &json!({"error": format!("invalid JSON body: {e}")}),
                    false,
                    close,
                )?;
                return Ok((Route::ApiAssets, 400, n));
            }
        };
        let resolved = state.assets.batch_lookup(&parsed.paths);
        let n = send_json(writer, 200, &json!({ "assets": resolved }), false, close)?;
        return Ok((Route::ApiAssets, 200, n));
    }

    if req.method == "POST" && path == "/api/repack" {
        if state.config.read_only {
            let n = send_json(
                writer,
                403,
                &json!({"error": "server is in read-only mode"}),
                false,
                close,
            )?;
            return Ok((Route::Other, 403, n));
        }
        let target = parse_repack_coords(query, &req.body);
        let Some((rx, rz)) = target else {
            let n = send_json(
                writer,
                400,
                &json!({"error": "missing or invalid rx/rz query or JSON body"}),
                false,
                close,
            )?;
            return Ok((Route::Other, 400, n));
        };
        return match state.repack_region(rx, rz) {
            Ok(summary) => {
                let n = send_json(writer, 200, &json!(summary), false, close)?;
                Ok((Route::Other, 200, n))
            }
            Err((status, msg)) => {
                let n = send_json(writer, status, &json!({"error": msg}), false, close)?;
                Ok((Route::Other, status, n))
            }
        };
    }

    let auth = req.headers.get("authorization").map(String::as_str);
    if let Some(r) = (state.live).respond(&req.method, path, query, auth, &req.body, now_millis()) {
        let headers: &[(&str, &str)] = if r.gzip {
            &[("Cache-Control", "no-store"), ("Content-Encoding", "gzip")]
        } else {
            &[("Cache-Control", "no-store")]
        };
        let kind = "application/json; charset=utf-8";
        let n = send_bytes(writer, r.status, kind, &r.body, headers, is_head, close)?;
        return Ok((Route::ApiLive, r.status, n));
    }

    if is_get_or_head {
        return serve_static_file(writer, &state.config.web_dir, path, is_head, close);
    }

    let n = send_json(
        writer,
        404,
        &json!({"error": "not found", "path": path}),
        is_head,
        close,
    )?;
    Ok((Route::Other, 404, n))
}

fn serve_static_file(
    writer: &mut TcpStream,
    web_dir: &Path,
    req_path: &str,
    is_head: bool,
    close: bool,
) -> io::Result<(Route, u16, usize)> {
    let is_index = matches!(req_path, "/" | "" | "/index.html");
    let rel = match req_path {
        "/" | "" | "/index.html" => "index.html",
        "/app.js" => {
            if web_dir.join("app.js").is_file() {
                "app.js"
            } else {
                "main.js"
            }
        }
        other => other.trim_start_matches('/'),
    };

    if rel.is_empty()
        || rel.contains('\0')
        || rel.contains('\\')
        || rel
            .split('/')
            .any(|seg| seg == ".." || seg.is_empty() || seg == ".")
    {
        let n = send_json(
            writer,
            403,
            &json!({"error": "forbidden static path"}),
            is_head,
            close,
        )?;
        return Ok((Route::Other, 403, n));
    }

    let Ok(canon_root) = fs::canonicalize(web_dir) else {
        let n = send_json(
            writer,
            404,
            &json!({"error": "web directory not found", "path": req_path}),
            is_head,
            close,
        )?;
        return Ok((Route::Other, 404, n));
    };

    let candidate = canon_root.join(rel);
    let Ok(canon_file) = fs::canonicalize(&candidate) else {
        let n = send_json(
            writer,
            404,
            &json!({"error": "file not found", "path": req_path}),
            is_head,
            close,
        )?;
        return Ok((Route::Other, 404, n));
    };
    if !canon_file.starts_with(&canon_root) || !canon_file.is_file() {
        let n = send_json(
            writer,
            403,
            &json!({"error": "access denied"}),
            is_head,
            close,
        )?;
        return Ok((Route::Other, 403, n));
    }

    let bytes = fs::read(&canon_file)?;
    let ct = static_content_type(&canon_file);
    let n = send_bytes(
        writer,
        200,
        ct,
        &bytes,
        &[("Cache-Control", "no-cache")],
        is_head,
        close,
    )?;
    let route = if is_index {
        Route::Index
    } else {
        Route::Static
    };
    Ok((route, 200, n))
}

fn static_content_type(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("html") | Some("htm") => "text/html; charset=utf-8",
        Some("js") | Some("mjs") => "application/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("wasm") => "application/wasm",
        Some("ttf") => "font/ttf",
        Some("woff2") => "font/woff2",
        _ => "application/octet-stream",
    }
}

fn parse_tile_filename(rest: &str) -> Option<(i32, i32, &str)> {
    if rest.contains('/') || rest.contains('\\') {
        return None;
    }
    let (stem, ext) = rest.rsplit_once('.')?;
    let (rx_s, rz_s) = stem.split_once('.')?;
    let rx = rx_s.parse::<i32>().ok()?;
    let rz = rz_s.parse::<i32>().ok()?;
    Some((rx, rz, ext))
}

fn parse_repack_coords(query: &str, body: &[u8]) -> Option<(i32, i32)> {
    let mut q_rx: Option<i32> = None;
    let mut q_rz: Option<i32> = None;
    let mut q_reg: Option<String> = None;

    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        let val = percent_decode(v);
        match k {
            "rx" => q_rx = val.parse::<i32>().ok(),
            "rz" => q_rz = val.parse::<i32>().ok(),
            "region" => q_reg = Some(val),
            _ => {}
        }
    }
    if let (Some(rx), Some(rz)) = (q_rx, q_rz) {
        return Some((rx, rz));
    }
    if let Some(reg) = q_reg {
        if let Some(coords) = parse_region_key(&reg) {
            return Some(coords);
        }
    }

    if !body.is_empty() {
        if let Ok(val) = serde_json::from_slice::<Value>(body) {
            if let (Some(rx), Some(rz)) = (
                val.get("rx").and_then(|v| v.as_i64()),
                val.get("rz").and_then(|v| v.as_i64()),
            ) {
                return Some((rx as i32, rz as i32));
            }
            if let Some(reg) = val.get("region").and_then(|v| v.as_str()) {
                return parse_region_key(reg);
            }
        }
    }
    None
}

pub fn parse_region_key(s: &str) -> Option<(i32, i32)> {
    let clean = s.trim().strip_suffix(".mca").unwrap_or(s.trim());
    let clean = clean.strip_prefix("r.").unwrap_or(clean);
    let (rx_s, rz_s) = clean.split_once('.')?;
    let rx = rx_s.parse::<i32>().ok()?;
    let rz = rz_s.parse::<i32>().ok()?;
    Some((rx, rz))
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn status_reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        204 => "No Content",
        301 => "Moved Permanently",
        304 => "Not Modified",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        413 => "Payload Too Large",
        500 => "Internal Server Error",
        _ => "OK",
    }
}

fn send_empty_options(writer: &mut TcpStream, close: bool) -> io::Result<usize> {
    let conn = if close { "close" } else { "keep-alive" };
    let resp = format!(
        "HTTP/1.1 204 No Content\r\n\
         Access-Control-Allow-Origin: *\r\n\
         Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n\
         Access-Control-Allow-Headers: Content-Type\r\n\
         Content-Length: 0\r\n\
         Connection: {conn}\r\n\r\n"
    );
    writer.write_all(resp.as_bytes())?;
    writer.flush()?;
    Ok(resp.len())
}

fn send_301(writer: &mut TcpStream, location: &str, close: bool) -> io::Result<usize> {
    let conn = if close { "close" } else { "keep-alive" };
    let resp = format!(
        "HTTP/1.1 301 Moved Permanently\r\n\
         Access-Control-Allow-Origin: *\r\n\
         Location: {location}\r\n\
         Content-Length: 0\r\n\
         Connection: {conn}\r\n\r\n"
    );
    writer.write_all(resp.as_bytes())?;
    writer.flush()?;
    Ok(resp.len())
}

/// `keep`: the address names exactly this version, so it never has to be asked for again.
fn tile_cache_control(keep: bool) -> &'static str {
    if keep {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    }
}

fn send_304(writer: &mut TcpStream, etag: &str, keep: bool, close: bool) -> io::Result<usize> {
    let cache = tile_cache_control(keep);
    let conn = if close { "close" } else { "keep-alive" };
    let resp = format!(
        "HTTP/1.1 304 Not Modified\r\n\
         Access-Control-Allow-Origin: *\r\n\
         ETag: {etag}\r\n\
         Cache-Control: {cache}\r\n\
         Content-Length: 0\r\n\
         Connection: {conn}\r\n\r\n"
    );
    writer.write_all(resp.as_bytes())?;
    writer.flush()?;
    Ok(resp.len())
}

fn send_binary_tile(
    writer: &mut TcpStream,
    bytes: &[u8],
    etag: &str,
    keep: bool,
    is_head: bool,
    close: bool,
) -> io::Result<usize> {
    send_bytes(
        writer,
        200,
        "application/octet-stream",
        bytes,
        &[("ETag", etag), ("Cache-Control", tile_cache_control(keep))],
        is_head,
        close,
    )
}

fn send_json(
    writer: &mut TcpStream,
    status: u16,
    val: &Value,
    is_head: bool,
    close: bool,
) -> io::Result<usize> {
    let body = serde_json::to_vec(val).map_err(io::Error::other)?;
    send_bytes(
        writer,
        status,
        "application/json; charset=utf-8",
        &body,
        &[("Cache-Control", "no-store")],
        is_head,
        close,
    )
}

fn send_bytes(
    writer: &mut TcpStream,
    status: u16,
    content_type: &str,
    body: &[u8],
    extra_headers: &[(&str, &str)],
    is_head: bool,
    close: bool,
) -> io::Result<usize> {
    let conn = if close { "close" } else { "keep-alive" };
    let reason = status_reason(status);
    let mut hdr = format!(
        "HTTP/1.1 {status} {reason}\r\n\
         Access-Control-Allow-Origin: *\r\n\
         Content-Type: {content_type}\r\n\
         Content-Length: {}\r\n\
         Connection: {conn}\r\n",
        body.len()
    );
    for (k, v) in extra_headers {
        hdr.push_str(k);
        hdr.push_str(": ");
        hdr.push_str(v);
        hdr.push_str("\r\n");
    }
    hdr.push_str("\r\n");
    writer.write_all(hdr.as_bytes())?;
    let body_sent = if !is_head && !body.is_empty() {
        writer.write_all(body)?;
        body.len()
    } else {
        0
    };
    writer.flush()?;
    Ok(hdr.len() + body_sent)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::biome::BiomeColor;

    fn make_temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "bluemap_alt_test_{}_{}_{}",
            name,
            std::process::id(),
            now_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn http_roundtrip(addr: SocketAddr, req_str: &str) -> (u16, HashMap<String, String>, Vec<u8>) {
        let mut stream = TcpStream::connect(addr).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        stream.write_all(req_str.as_bytes()).unwrap();
        stream.flush().unwrap();

        let mut reader = BufReader::new(stream);
        let mut status_line = String::new();
        reader.read_line(&mut status_line).unwrap();
        let status = status_line
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse::<u16>()
            .unwrap();

        let mut headers = HashMap::new();
        let mut line = String::new();
        loop {
            line.clear();
            reader.read_line(&mut line).unwrap();
            let t = line.trim_end_matches(&['\r', '\n'][..]);
            if t.is_empty() {
                break;
            }
            if let Some((k, v)) = t.split_once(':') {
                headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
            }
        }
        let len = headers
            .get("content-length")
            .and_then(|s| s.parse::<usize>().ok())
            .unwrap_or(0);
        let mut body = vec![0u8; len];
        if len > 0 {
            reader.read_exact(&mut body).unwrap();
        }
        (status, headers, body)
    }

    #[test]
    fn test_http_endpoints_static_traversal_and_sse_broadcast() {
        let web_dir = make_temp_dir("web");
        fs::create_dir_all(web_dir.join("workers")).unwrap();
        fs::write(web_dir.join("index.html"), "<html><body>ok</body></html>").unwrap();
        fs::write(web_dir.join("main.js"), "console.log('main');").unwrap();

        let out_dir = make_temp_dir("out");

        let mut biomes = BiomeRegistry::load(None, None, None).unwrap();
        biomes.biomes.insert(
            "minecraft:plains".to_string(),
            BiomeColor {
                grass: [145, 189, 89],
                foliage: [119, 171, 47],
                water: [63, 118, 228],
            },
        );

        let vanilla = std::env::var_os("KRYEIT_MAPPER_VANILLA_JAR")
            .map(PathBuf::from)
            .unwrap_or_default();
        let assets = if vanilla.exists() {
            AssetStore::load(Some(&vanilla), None, None).unwrap()
        } else {
            AssetStore::empty()
        };

        let conf_path = std::env::var_os("KRYEIT_MAPPER_WORLD_CONF")
            .map(PathBuf::from)
            .unwrap_or_default();
        let world_conf = if conf_path.exists() {
            WorldConf::load_file(&conf_path).unwrap()
        } else {
            WorldConf::default()
        };

        let packed = PackedRegion {
            kt1r: b"KT1rTEST".to_vec(),
            kt1f: b"KT1fTEST".to_vec(),
            kt1b: b"KT1bTEST".to_vec(),
            metrics: PackMetrics {
                rx: -1,
                rz: 0,
                pack_ms: 12.5,
                kt1r_bytes: 8,
                kt1f_bytes: 8,
                kt1b_bytes: 8,
                chunk_count: 1024,
                non_empty_chunks: 1000,
                state_count: 42,
                biome_count: 5,
                copycat_override_count: 3,
                culled_blocks: 9000,
                kept_blocks: 3000,
            },
        };
        let stored = StoredRegion::from_packed(packed, 1, 1700000000000);

        let cfg = ServerConfig {
            bind: "127.0.0.1:0".to_string(),
            web_dir: web_dir.clone(),
            out_dir: Some(out_dir.clone()),
            world_dir: None,
            cull_cfg: CaveCullConfig::default(),
            default_regions: vec!["r.-1.0".to_string()],
            live: LiveConfig::default(),
            base_path: None,
            read_only: false,
        };
        let state = ServerState::new(
            cfg,
            world_conf,
            Arc::new(biomes),
            Arc::new(assets),
            vec![stored],
        );
        let srv = RunningServer::spawn(Arc::clone(&state)).unwrap();
        let addr = srv.local_addr();

        // 1. Static files + /app.js -> main.js + traversal guard
        let (st, hdrs, body) = http_roundtrip(
            addr,
            "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(st, 200);
        assert_eq!(
            hdrs.get("access-control-allow-origin").map(|s| s.as_str()),
            Some("*")
        );
        assert!(String::from_utf8_lossy(&body).contains("<body>ok</body>"));

        let (st, _, body) = http_roundtrip(
            addr,
            "GET /app.js HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(st, 200);
        assert_eq!(String::from_utf8_lossy(&body), "console.log('main');");

        let (st, _, _) = http_roundtrip(
            addr,
            "GET /../../etc/passwd HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(st, 403);

        // 2. /api/config, /api/regions, /api/biomes, /api/markers, /api/metrics
        let (st, _, body) = http_roundtrip(
            addr,
            "GET /api/config HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(st, 200);
        let cfg_json: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(cfg_json["skyColor"], "#7dabff");
        assert_eq!(cfg_json["caveCullY"], 55);

        let (st, _, body) = http_roundtrip(
            addr,
            "GET /api/regions HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(st, 200);
        let regs_json: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(regs_json[0]["key"], "r.-1.0");
        assert_eq!(regs_json[0]["version"], 1);

        let (st, _, body) = http_roundtrip(
            addr,
            "GET /api/biomes HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(st, 200);
        let biomes_json: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(biomes_json["minecraft:plains"]["grass"][0], 145);

        let (st, _, body) = http_roundtrip(
            addr,
            "GET /api/markers HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(st, 200);
        let markers_json: Value = serde_json::from_slice(&body).unwrap();
        if conf_path.exists() {
            assert_eq!(
                markers_json["teleposts"]["markers"]
                    .as_object()
                    .unwrap()
                    .len(),
                86
            );
        }

        // 3. Tiles & ETag & Cache-Control
        let (st, hdrs, body) = http_roundtrip(
            addr,
            "GET /tiles/-1.0.kt1r?v=1 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(st, 200);
        assert_eq!(body, b"KT1rTEST");
        assert!(hdrs.contains_key("etag"));
        assert_eq!(
            hdrs.get("cache-control").map(|s| s.as_str()),
            Some("no-cache")
        );

        // Kept for good only under the address of the current version
        let current = {
            let r = &state.region_summaries()[0];
            format!("{}-{}", r.version, r.updated_at_ms)
        };
        for (path, v, want) in [
            (
                "tiles/-1.0.kt1r",
                &*current,
                "public, max-age=31536000, immutable",
            ),
            (
                "biomes/-1.0.kt1b",
                &*current,
                "public, max-age=31536000, immutable",
            ),
            ("tiles/-1.0.kt1r", "1-1", "no-cache"),
        ] {
            let (st, hdrs, _) = http_roundtrip(
                addr,
                &format!(
                    "GET /{path}?v={v} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"
                ),
            );
            assert_eq!(st, 200);
            assert_eq!(hdrs.get("cache-control").map(|s| s.as_str()), Some(want));
        }

        let (st, _, body) = http_roundtrip(
            addr,
            "GET /biomes/-1.0.kt1b HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(st, 200);
        assert_eq!(body, b"KT1bTEST");

        // 4. Assets + POST /api/assets/batch
        if vanilla.exists() {
            let (st, _, body) = http_roundtrip(
                addr,
                "GET /assets/minecraft/blockstates/stone.json HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
            );
            assert_eq!(st, 200);
            let bs: Value = serde_json::from_slice(&body).unwrap();
            assert!(bs.get("variants").is_some());

            let post_body = r#"{"paths":["assets/minecraft/blockstates/stone.json","assets/does/not/exist.json"]}"#;
            let req = format!(
                "POST /api/assets/batch HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                post_body.len(),
                post_body
            );
            let (st, _, body) = http_roundtrip(addr, &req);
            assert_eq!(st, 200);
            let batch_json: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(
                batch_json["assets"]["assets/minecraft/blockstates/stone.json"]["encoding"],
                "utf8"
            );
            assert!(batch_json["assets"]
                .get("assets/does/not/exist.json")
                .is_none());
        }

        let (st, _, _) = http_roundtrip(
            addr,
            "GET /assets/nonexistent/foo.json HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(st, 404);

        // 5. SSE connection receives hello + broadcast event
        let mut sse = TcpStream::connect(addr).unwrap();
        sse.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        sse.write_all(b"GET /api/events HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .unwrap();
        let mut sse_reader = BufReader::new(sse);
        let mut collected = String::new();
        let mut line = String::new();
        while !collected.contains("\r\n\r\n") && !collected.contains("\n\n") {
            line.clear();
            let n = sse_reader.read_line(&mut line).unwrap();
            assert!(n > 0);
            collected.push_str(&line);
        }
        assert!(collected.contains("200 OK"));
        assert!(collected.contains("text/event-stream"));

        // Read hello event
        let mut ev = String::new();
        loop {
            line.clear();
            sse_reader.read_line(&mut line).unwrap();
            ev.push_str(&line);
            if ev.ends_with("\n\n") {
                break;
            }
        }
        assert!(ev.contains("event: hello"));

        // Broadcast region_updated and verify SSE client receives it
        state.broadcast_sse(
            "region_updated",
            r#"{"rx":-1,"rz":0,"version":2,"updatedAtMs":1700000000001}"#,
        );
        let mut ev2 = String::new();
        loop {
            line.clear();
            sse_reader.read_line(&mut line).unwrap();
            ev2.push_str(&line);
            if ev2.ends_with("\n\n") {
                break;
            }
        }
        assert!(ev2.contains("event: region_updated"));
        assert!(ev2.contains(r#""version":2"#));

        // 6. Chunked POST + POST /api/repack live SSE broadcast
        let world_dir = std::env::var_os("KRYEIT_MAPPER_WORLD")
            .map(PathBuf::from)
            .unwrap_or_default();
        if vanilla.exists() && world_dir.join("region/r.-1.0.mca").is_file() {
            let chunked_json = r#"{"paths":["minecraft/blockstates/stone.json"]}"#;
            let chunked_req = format!(
                "POST /api/assets/batch HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{}\r\n0\r\n\r\n",
                chunked_json.len(),
                chunked_json
            );
            let (st, _, body) = http_roundtrip(addr, &chunked_req);
            assert_eq!(st, 200);
            let parsed: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(
                parsed["assets"]["minecraft/blockstates/stone.json"]["encoding"],
                "utf8"
            );

            // Set world_dir in a fresh server pointing to temp out_dir for repack
            let cfg2 = ServerConfig {
                bind: "127.0.0.1:0".to_string(),
                web_dir: web_dir.clone(),
                out_dir: Some(out_dir.clone()),
                world_dir: Some(world_dir),
                cull_cfg: CaveCullConfig::default(),
                default_regions: vec!["r.-1.0".to_string()],
                live: LiveConfig::default(),
                base_path: None,
                read_only: false,
            };
            let state2 = ServerState::new(
                cfg2,
                WorldConf::default(),
                Arc::clone(&state.biomes),
                Arc::clone(&state.assets),
                vec![],
            );
            let srv2 = RunningServer::spawn(Arc::clone(&state2)).unwrap();
            let addr2 = srv2.local_addr();

            let mut sse2 = TcpStream::connect(addr2).unwrap();
            sse2.set_read_timeout(Some(Duration::from_secs(10)))
                .unwrap();
            sse2.write_all(b"GET /api/events HTTP/1.1\r\nHost: localhost\r\n\r\n")
                .unwrap();
            let mut r2 = BufReader::new(sse2);
            let mut hdr_buf = String::new();
            while !hdr_buf.contains("\r\n\r\n") {
                line.clear();
                r2.read_line(&mut line).unwrap();
                hdr_buf.push_str(&line);
            }
            let mut hello_ev = String::new();
            while !hello_ev.ends_with("\n\n") {
                line.clear();
                r2.read_line(&mut line).unwrap();
                hello_ev.push_str(&line);
            }

            let (st, _, body) = http_roundtrip(
                addr2,
                "POST /api/repack?rx=-1&rz=0 HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            );
            assert_eq!(st, 200);
            let rep_json: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(rep_json["rx"], -1);
            assert_eq!(rep_json["rz"], 0);
            assert_eq!(rep_json["version"], 1);
            assert!(out_dir.join("-1.0.kt1r").is_file());
            assert!(out_dir.join("-1.0.kt1f").is_file());
            assert!(out_dir.join("-1.0.kt1b").is_file());

            let mut upd_ev = String::new();
            while !upd_ev.ends_with("\n\n") {
                line.clear();
                r2.read_line(&mut line).unwrap();
                upd_ev.push_str(&line);
            }
            assert!(upd_ev.contains("event: region_updated"));
            assert!(upd_ev.contains(r#""rx":-1"#));
            assert!(upd_ev.contains(r#""version":1"#));

            srv2.shutdown();
        }

        srv.shutdown();
        let _ = fs::remove_dir_all(&web_dir);
        let _ = fs::remove_dir_all(&out_dir);
    }

    #[test]
    fn test_lazy_disk_backed_serving_lru_cache_and_regions_index() {
        let web_dir = make_temp_dir("lazy_web");
        fs::write(web_dir.join("index.html"), "<html>ok</html>").unwrap();
        let out_dir = make_temp_dir("lazy_out");

        // Write 3 packed regions to disk and save regions_index.json
        let mut summaries = Vec::new();
        for &(rx, rz) in &[(-1, 0), (0, 0), (1, 0)] {
            let kt1r = vec![b'R'; 600 * 1024]; // 600 KB each
            let kt1f = vec![b'F'; 64 * 1024];
            let kt1b = vec![b'B'; 64 * 1024];
            let packed = PackedRegion {
                kt1r,
                kt1f,
                kt1b,
                metrics: PackMetrics {
                    rx,
                    rz,
                    pack_ms: 5.0,
                    kt1r_bytes: 600 * 1024,
                    kt1f_bytes: 64 * 1024,
                    kt1b_bytes: 64 * 1024,
                    chunk_count: 1024,
                    non_empty_chunks: 1024,
                    state_count: 10,
                    biome_count: 2,
                    copycat_override_count: 0,
                    culled_blocks: 100,
                    kept_blocks: 200,
                },
            };
            save_packed_region(&out_dir, &packed).unwrap();
            summaries.push(RegionSummary {
                rx,
                rz,
                key: format!("r.{rx}.{rz}"),
                chunks: 1024,
                non_empty_chunks: 1024,
                culled_blocks: 100,
                kept_blocks: 200,
                pack_ms: 5.0,
                kt1r_bytes: 600 * 1024,
                kt1f_bytes: 64 * 1024,
                kt1b_bytes: 64 * 1024,
                version: 1,
                updated_at_ms: now_millis(),
            });
        }
        save_regions_index(&out_dir, &summaries).unwrap();
        assert!(out_dir.join(REGIONS_INDEX_FILENAME).is_file());

        let catalog = load_region_catalog(&out_dir).unwrap();
        assert_eq!(catalog.len(), 3);

        // Start lazy server with tight 1 MB LRU cache (can hold only 1 of the 600KB kt1r tiles at once)
        let cfg = ServerConfig {
            bind: "127.0.0.1:0".to_string(),
            web_dir: web_dir.clone(),
            out_dir: Some(out_dir.clone()),
            world_dir: None,
            cull_cfg: CaveCullConfig::default(),
            default_regions: vec![],
            live: LiveConfig::default(),
            base_path: None,
            read_only: false,
        };
        let state = ServerState::new_lazy(
            cfg,
            WorldConf::default(),
            Arc::new(BiomeRegistry::load(None, None, None).unwrap()),
            Arc::new(AssetStore::empty()),
            catalog,
            1024 * 1024,
        );
        // Zero in-memory StoredRegions held at startup!
        assert_eq!(state.regions.read().unwrap().len(), 0);
        assert_eq!(state.region_count(), 3);

        let srv = RunningServer::spawn(Arc::clone(&state)).unwrap();
        let addr = srv.local_addr();

        for rx in [-1, 0, 1] {
            let req = format!(
                "GET /tiles/{rx}.0.kt1r HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"
            );
            let (st, hdrs, body) = http_roundtrip(addr, &req);
            assert_eq!(st, 200);
            assert_eq!(body.len(), 600 * 1024);
            let etag = hdrs.get("etag").unwrap().clone();
            // 304 Not Modified on matching If-None-Match
            let req304 = format!(
                "GET /tiles/{rx}.0.kt1r HTTP/1.1\r\nHost: localhost\r\nIf-None-Match: {etag}\r\nConnection: close\r\n\r\n"
            );
            let (st304, _, body304) = http_roundtrip(addr, &req304);
            assert_eq!(st304, 304);
            assert!(body304.is_empty());
        }

        // Bounded LRU cache never exceeded 1 MB!
        assert!(state.tile_cache.lock().unwrap().used_bytes() <= 1024 * 1024);

        // /api/assets/ct-index endpoint responds with valid JSON array
        let (st, _, ct_body) = http_roundtrip(
            addr,
            "GET /api/assets/ct-index HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(st, 200);
        let ct_json: Value = serde_json::from_slice(&ct_body).unwrap();
        assert!(ct_json.is_array());

        // A repacked region keeps its new version over a restart
        {
            let mut cat = state.catalog.write().unwrap();
            let r = cat.get_mut(&(0, 0)).unwrap();
            r.version = 2;
            r.updated_at_ms = 1234;
        }
        state.update_index();
        let reloaded = load_region_catalog(&out_dir).unwrap();
        let r = reloaded.iter().find(|r| (r.rx, r.rz) == (0, 0)).unwrap();
        assert_eq!((r.version, r.updated_at_ms), (2, 1234));

        srv.shutdown();
        let _ = fs::remove_dir_all(&web_dir);
        let _ = fs::remove_dir_all(&out_dir);
    }

    #[test]
    fn test_base_path_read_only_capabilities_telemetry_and_metrics() {
        let web_dir = make_temp_dir("bp_web");
        fs::create_dir_all(web_dir.join("ui/fonts")).unwrap();
        fs::write(web_dir.join("index.html"), "<html>preview</html>").unwrap();
        fs::write(web_dir.join("ui/fonts/test.ttf"), b"TTF").unwrap();
        fs::write(web_dir.join("ui/fonts/test.woff2"), b"WOFF2").unwrap();

        let out_dir = make_temp_dir("bp_out");
        let world_dir = make_temp_dir("bp_world");
        fs::create_dir_all(world_dir.join("region")).unwrap();
        fs::create_dir_all(world_dir.join("data")).unwrap();

        // Fake bodies_index.json with 1 body so capabilities.bodies == true
        fs::write(
            out_dir.join(crate::bodies::BODIES_INDEX_FILENAME),
            r#"[{"id":"ship1","kind":"sable","content_hash":"0123456789abcdef","min":[0,0,0],"max":[1,1,1],"pivot":[0,0,0],"pose":{"pos":[0,64,0],"quat":[0,0,0,1]}}]"#,
        )
        .unwrap();

        let packed = PackedRegion {
            kt1r: b"KT1rPREV".to_vec(),
            kt1f: b"KT1fPREV".to_vec(),
            kt1b: b"KT1bPREV".to_vec(),
            metrics: PackMetrics {
                rx: -1,
                rz: 0,
                pack_ms: 4.0,
                kt1r_bytes: 8,
                kt1f_bytes: 8,
                kt1b_bytes: 8,
                chunk_count: 1024,
                non_empty_chunks: 10,
                state_count: 5,
                biome_count: 1,
                copycat_override_count: 0,
                culled_blocks: 10,
                kept_blocks: 20,
            },
        };
        save_packed_region(&out_dir, &packed).unwrap();
        let stored = StoredRegion::from_packed(packed, 1, 1700000000000);

        let cfg = ServerConfig {
            bind: "127.0.0.1:0".to_string(),
            web_dir: web_dir.clone(),
            out_dir: Some(out_dir.clone()),
            world_dir: Some(world_dir.clone()),
            cull_cfg: CaveCullConfig::default(),
            default_regions: vec!["r.-1.0".to_string()],
            live: LiveConfig {
                key: Some("live-key".to_string()),
                bluemap: None,
            },
            base_path: Some("/preview/".to_string()),
            read_only: true,
        };
        let state = ServerState::new(
            cfg,
            WorldConf::default(),
            Arc::new(BiomeRegistry::load(None, None, None).unwrap()),
            Arc::new(AssetStore::empty()),
            vec![stored],
        );
        let srv = RunningServer::spawn(Arc::clone(&state)).unwrap();
        let addr = srv.local_addr();

        // 1. Exact /preview -> 301 /preview/ (query-preserving)
        let (st, hdrs, _) = http_roundtrip(
            addr,
            "GET /preview HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(st, 301);
        assert_eq!(hdrs.get("location").map(|s| s.as_str()), Some("/preview/"));

        let (st, hdrs, _) = http_roundtrip(
            addr,
            "GET /preview?x=10&z=-20 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(st, 301);
        assert_eq!(
            hdrs.get("location").map(|s| s.as_str()),
            Some("/preview/?x=10&z=-20")
        );

        // 2. /preview/ serves index + /preview/ui/fonts/*.{ttf,woff2} MIME types
        let (st, _, body) = http_roundtrip(
            addr,
            "GET /preview/ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(st, 200);
        assert!(String::from_utf8_lossy(&body).contains("preview"));

        let (st, hdrs, _) = http_roundtrip(
            addr,
            "GET /preview/ui/fonts/test.ttf HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(st, 200);
        assert_eq!(
            hdrs.get("content-type").map(|s| s.as_str()),
            Some("font/ttf")
        );

        let (st, hdrs, _) = http_roundtrip(
            addr,
            "GET /preview/ui/fonts/test.woff2 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(st, 200);
        assert_eq!(
            hdrs.get("content-type").map(|s| s.as_str()),
            Some("font/woff2")
        );

        // 3. /preview/api/config includes capabilities + /preview/tiles/... works
        let (st, _, body) = http_roundtrip(
            addr,
            "GET /preview/api/config HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(st, 200);
        let cfg_json: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(cfg_json["capabilities"]["claims"], false);
        assert_eq!(cfg_json["capabilities"]["players"], false);
        assert_eq!(cfg_json["capabilities"]["tracks"], false);
        assert_eq!(cfg_json["capabilities"]["bodies"], true);
        assert_eq!(cfg_json["capabilities"]["trains"], true);
        assert_eq!(cfg_json["capabilities"]["repack"], false);

        let (st, _, body) = http_roundtrip(
            addr,
            "GET /preview/tiles/-1.0.kt1r HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(st, 200);
        assert_eq!(body, b"KT1rPREV");

        // 4. --read-only rejects POST /api/repack and POST /preview/api/repack with 403
        for target in ["/api/repack?rx=-1&rz=0", "/preview/api/repack?rx=-1&rz=0"] {
            let req = format!(
                "POST {target} HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            let (st, _, _) = http_roundtrip(addr, &req);
            assert_eq!(st, 403, "expected 403 for {target}");
        }

        // 5. POST /preview/api/telemetry: 413 >4096, 400 invalid, 204 valid with zero Set-Cookie
        let oversized = vec![b'a'; 4097];
        let mut req413 = format!(
            "POST /preview/api/telemetry HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            oversized.len()
        )
        .into_bytes();
        req413.extend_from_slice(&oversized);
        let mut stream = TcpStream::connect(addr).unwrap();
        stream.write_all(&req413).unwrap();
        stream.flush().unwrap();
        let mut reader = BufReader::new(stream);
        let mut status_line = String::new();
        reader.read_line(&mut status_line).unwrap();
        assert!(status_line.contains("413"));

        let bad_json = b"{not json";
        let req400 = format!(
            "POST /preview/api/telemetry HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            bad_json.len(),
            std::str::from_utf8(bad_json).unwrap()
        );
        let (st, _, _) = http_roundtrip(addr, &req400);
        assert_eq!(st, 400);

        let beacon = r#"{"v":1,"deviceClass":"desktop","browserFamily":"chrome","gpuVendor":"amd","fps":60.0,"frameTimeMs":16.6,"tileLoadMs":[14.2,18.5],"tileDecodeMs":[3.8,5.1],"vramBytes":42598400,"errors":{"webgl":0,"worker":0,"fetch":1}}"#;
        let req204 = format!(
            "POST /preview/api/telemetry HTTP/1.1\r\nHost: localhost\r\nUser-Agent: SecretCustomUA/1.0\r\nCookie: session=abc\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            beacon.len(),
            beacon
        );
        let (st, hdrs, body) = http_roundtrip(addr, &req204);
        assert_eq!(st, 204);
        assert!(body.is_empty());
        assert!(!hdrs.contains_key("set-cookie"));

        // 6. GET /metrics (direct on :8080/metrics) returns Prometheus 0.0.4 exposition
        let (st, hdrs, body) = http_roundtrip(
            addr,
            "GET /metrics HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(st, 200);
        assert_eq!(
            hdrs.get("content-type").map(|s| s.as_str()),
            Some("text/plain; version=0.0.4; charset=utf-8")
        );
        let prom = String::from_utf8_lossy(&body);
        assert!(!prom.contains("SecretCustomUA"));
        assert!(!prom.contains("session=abc"));
        assert!(prom
            .contains(r#"kryeit_mapper_http_requests_total{route="api_config",status="200"} 1"#));
        assert!(prom.contains(
            r#"kryeit_mapper_http_requests_total{route="api_telemetry",status="204"} 1"#
        ));
        assert!(prom.contains(r#"kryeit_mapper_tile_requests_total{kind="kt1r",outcome="hit"} 1"#));
        assert!(prom.contains("kryeit_mapper_regions_indexed 1"));
        assert!(prom.contains("kryeit_mapper_bodies_indexed 1"));
        assert!(prom.contains(
            r#"kryeit_mapper_client_beacons_total{device="desktop",browser="chrome",gpu="amd"} 1"#
        ));
        assert!(prom.contains(r#"kryeit_mapper_client_errors_total{type="fetch"} 1"#));

        // 7. Existing GET /api/metrics JSON schema preserved
        let (st, _, body) = http_roundtrip(
            addr,
            "GET /preview/api/metrics HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(st, 200);
        let metrics_json: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(metrics_json["regionCount"], 1);
        assert!(metrics_json["regions"].is_array());

        srv.shutdown();
        let _ = fs::remove_dir_all(&web_dir);
        let _ = fs::remove_dir_all(&out_dir);
        let _ = fs::remove_dir_all(&world_dir);
    }

    #[test]
    fn test_sse_disconnect_cleans_up_active_gauge_promptly() {
        let web_dir = make_temp_dir("sse_cleanup_web");
        fs::write(web_dir.join("index.html"), "<html>ok</html>").unwrap();

        let cfg = ServerConfig {
            bind: "127.0.0.1:0".to_string(),
            web_dir: web_dir.clone(),
            out_dir: None,
            world_dir: None,
            cull_cfg: CaveCullConfig::default(),
            default_regions: vec![],
            live: LiveConfig::default(),
            base_path: None,
            read_only: false,
        };
        let state = ServerState::new(
            cfg,
            WorldConf::default(),
            Arc::new(BiomeRegistry::load(None, None, None).unwrap()),
            Arc::new(AssetStore::empty()),
            vec![],
        );
        let srv = RunningServer::spawn(Arc::clone(&state)).unwrap();
        let addr = srv.local_addr();

        let mut sse = TcpStream::connect(addr).unwrap();
        sse.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        sse.write_all(b"GET /api/events HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .unwrap();
        let mut reader = BufReader::new(sse);
        let mut hdrs = String::new();
        let mut line = String::new();
        while !hdrs.contains("\r\n\r\n") && !hdrs.contains("\n\n") {
            line.clear();
            assert!(reader.read_line(&mut line).unwrap() > 0);
            hdrs.push_str(&line);
        }
        assert!(hdrs.contains("200 OK"));
        assert!(hdrs.to_ascii_lowercase().contains("connection: close"));

        let mut hello = String::new();
        while !hello.ends_with("\n\n") {
            line.clear();
            assert!(reader.read_line(&mut line).unwrap() > 0);
            hello.push_str(&line);
        }
        assert!(hello.contains("event: hello"));
        assert_eq!(state.telemetry.sse_active(), 1);

        // Drop the SSE client connection and verify active gauge returns to 0 within ~2-3s
        drop(reader);

        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline {
            if state.telemetry.sse_active() == 0 {
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        assert_eq!(
            state.telemetry.sse_active(),
            0,
            "SSE active connection gauge did not drop to 0 promptly after client close"
        );

        let (st, _, metrics_body) = http_roundtrip(
            addr,
            "GET /metrics HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(st, 200);
        let prom = String::from_utf8_lossy(&metrics_body);
        assert!(prom.contains("kryeit_mapper_sse_connections_active 0"));

        srv.shutdown();
        let _ = fs::remove_dir_all(&web_dir);
    }
}
