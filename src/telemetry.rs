//! Privacy-strict client telemetry beacon validator/aggregator and Prometheus `/metrics` renderer.
//!
//! Hard privacy invariants:
//! - Zero cookies, zero client IPs, zero user/session/device IDs, zero raw User-Agent strings.
//! - Coarse whitelisted enums only (`deviceClass`, `browserFamily`, `gpuVendor`), mapping unknown
//!   values to `"other"`.
//! - Bounded request body (`<= 4096` bytes), finite-float validation, and strict numeric clamping.
//! - Fixed-cardinality label sets (`route` 18-value enum, `kind`, `outcome`, `status`, etc.) with
//!   lock-free fixed-size atomic arrays so memory is strictly bounded forever.

use std::fmt::Write as _;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::Duration;

use serde::Deserialize;

pub const MAX_TELEMETRY_BODY_BYTES: usize = 4096;
const MAX_LATENCY_SAMPLES: usize = 64;
const MAX_FPS: f64 = 500.0;
const MAX_FRAME_TIME_MS: f64 = 10_000.0;
const MAX_TILE_MS: f64 = 60_000.0;
const MAX_VRAM_BYTES: f64 = 16.0 * 1024.0 * 1024.0 * 1024.0;
const MAX_ERROR_DELTA: u64 = 1000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TelemetryError {
    PayloadTooLarge,
    InvalidJson(String),
    InvalidValue(String),
}

impl TelemetryError {
    pub fn status_code(&self) -> u16 {
        match self {
            TelemetryError::PayloadTooLarge => 413,
            TelemetryError::InvalidJson(_) | TelemetryError::InvalidValue(_) => 400,
        }
    }

    pub fn message(&self) -> String {
        match self {
            TelemetryError::PayloadTooLarge => {
                format!("telemetry payload exceeds max size of {MAX_TELEMETRY_BODY_BYTES} bytes")
            }
            TelemetryError::InvalidJson(e) => format!("invalid telemetry JSON: {e}"),
            TelemetryError::InvalidValue(e) => format!("invalid telemetry value: {e}"),
        }
    }
}

fn default_version() -> u32 {
    1
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryErrors {
    #[serde(default)]
    pub webgl: u64,
    #[serde(default)]
    pub worker: u64,
    #[serde(default)]
    pub fetch: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryPayload {
    #[serde(default = "default_version")]
    pub v: u32,
    #[serde(default)]
    pub device_class: String,
    #[serde(default)]
    pub browser_family: String,
    #[serde(default)]
    pub gpu_vendor: String,
    pub fps: Option<f64>,
    pub frame_time_ms: Option<f64>,
    #[serde(default)]
    pub tile_load_ms: Vec<f64>,
    #[serde(default)]
    pub tile_decode_ms: Vec<f64>,
    pub vram_bytes: Option<f64>,
    #[serde(default)]
    pub errors: TelemetryErrors,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(usize)]
pub enum DeviceClass {
    Desktop = 0,
    Mobile = 1,
    Tablet = 2,
    Other = 3,
}

impl DeviceClass {
    const ALL: [Self; 4] = [Self::Desktop, Self::Mobile, Self::Tablet, Self::Other];

    pub fn from_wire(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "desktop" => Self::Desktop,
            "mobile" => Self::Mobile,
            "tablet" => Self::Tablet,
            _ => Self::Other,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Desktop => "desktop",
            Self::Mobile => "mobile",
            Self::Tablet => "tablet",
            Self::Other => "other",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(usize)]
pub enum BrowserFamily {
    Chrome = 0,
    Firefox = 1,
    Safari = 2,
    Edge = 3,
    Other = 4,
}

impl BrowserFamily {
    const ALL: [Self; 5] = [
        Self::Chrome,
        Self::Firefox,
        Self::Safari,
        Self::Edge,
        Self::Other,
    ];

    pub fn from_wire(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "chrome" => Self::Chrome,
            "firefox" => Self::Firefox,
            "safari" => Self::Safari,
            "edge" => Self::Edge,
            _ => Self::Other,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Chrome => "chrome",
            Self::Firefox => "firefox",
            Self::Safari => "safari",
            Self::Edge => "edge",
            Self::Other => "other",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(usize)]
pub enum GpuVendor {
    Nvidia = 0,
    Amd = 1,
    Intel = 2,
    Apple = 3,
    Swiftshader = 4,
    Other = 5,
}

impl GpuVendor {
    const ALL: [Self; 6] = [
        Self::Nvidia,
        Self::Amd,
        Self::Intel,
        Self::Apple,
        Self::Swiftshader,
        Self::Other,
    ];

    pub fn from_wire(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "nvidia" => Self::Nvidia,
            "amd" => Self::Amd,
            "intel" => Self::Intel,
            "apple" => Self::Apple,
            "swiftshader" => Self::Swiftshader,
            _ => Self::Other,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Nvidia => "nvidia",
            Self::Amd => "amd",
            Self::Intel => "intel",
            Self::Apple => "apple",
            Self::Swiftshader => "swiftshader",
            Self::Other => "other",
        }
    }
}

/// Fixed 18-value normalized route label enum for Prometheus cardinality safety.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(usize)]
pub enum Route {
    Index = 0,
    Static = 1,
    ApiConfig = 2,
    ApiRegions = 3,
    ApiMarkers = 4,
    ApiBiomes = 5,
    ApiMetrics = 6,
    ApiAssets = 7,
    ApiBodies = 8,
    ApiLive = 9,
    ApiTelemetry = 10,
    ApiEvents = 11,
    Tiles = 12,
    Biomes = 13,
    Bodies = 14,
    Assets = 15,
    Metrics = 16,
    Other = 17,
}

impl Route {
    pub const ALL: [Self; 18] = [
        Self::Index,
        Self::Static,
        Self::ApiConfig,
        Self::ApiRegions,
        Self::ApiMarkers,
        Self::ApiBiomes,
        Self::ApiMetrics,
        Self::ApiAssets,
        Self::ApiBodies,
        Self::ApiLive,
        Self::ApiTelemetry,
        Self::ApiEvents,
        Self::Tiles,
        Self::Biomes,
        Self::Bodies,
        Self::Assets,
        Self::Metrics,
        Self::Other,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Index => "index",
            Self::Static => "static",
            Self::ApiConfig => "api_config",
            Self::ApiRegions => "api_regions",
            Self::ApiMarkers => "api_markers",
            Self::ApiBiomes => "api_biomes",
            Self::ApiMetrics => "api_metrics",
            Self::ApiAssets => "api_assets",
            Self::ApiBodies => "api_bodies",
            Self::ApiLive => "api_live",
            Self::ApiTelemetry => "api_telemetry",
            Self::ApiEvents => "api_events",
            Self::Tiles => "tiles",
            Self::Biomes => "biomes",
            Self::Bodies => "bodies",
            Self::Assets => "assets",
            Self::Metrics => "metrics",
            Self::Other => "other",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(usize)]
pub enum TileKindLabel {
    Kt1r = 0,
    Kt1f = 1,
    Kt1b = 2,
    Kt1d = 3,
}

impl TileKindLabel {
    pub const ALL: [Self; 4] = [Self::Kt1r, Self::Kt1f, Self::Kt1b, Self::Kt1d];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Kt1r => "kt1r",
            Self::Kt1f => "kt1f",
            Self::Kt1b => "kt1b",
            Self::Kt1d => "kt1d",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(usize)]
pub enum TileOutcome {
    Hit = 0,
    Miss = 1,
    NotModified = 2,
    NotFound = 3,
}

impl TileOutcome {
    pub const ALL: [Self; 4] = [Self::Hit, Self::Miss, Self::NotModified, Self::NotFound];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Hit => "hit",
            Self::Miss => "miss",
            Self::NotModified => "not_modified",
            Self::NotFound => "not_found",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(usize)]
pub enum ClientErrorKind {
    Webgl = 0,
    Worker = 1,
    Fetch = 2,
}

impl ClientErrorKind {
    pub const ALL: [Self; 3] = [Self::Webgl, Self::Worker, Self::Fetch];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Webgl => "webgl",
            Self::Worker => "worker",
            Self::Fetch => "fetch",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(usize)]
pub enum SseEventKind {
    Hello = 0,
    Heartbeat = 1,
    RegionUpdated = 2,
    Other = 3,
}

impl SseEventKind {
    pub const ALL: [Self; 4] = [
        Self::Hello,
        Self::Heartbeat,
        Self::RegionUpdated,
        Self::Other,
    ];

    pub fn from_name(name: &str) -> Self {
        match name {
            "hello" => Self::Hello,
            "heartbeat" => Self::Heartbeat,
            "region_updated" => Self::RegionUpdated,
            _ => Self::Other,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Hello => "hello",
            Self::Heartbeat => "heartbeat",
            Self::RegionUpdated => "region_updated",
            Self::Other => "other",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(usize)]
enum StatusBucket {
    S200 = 0,
    S204 = 1,
    S301 = 2,
    S304 = 3,
    S400 = 4,
    S401 = 5,
    S403 = 6,
    S404 = 7,
    S405 = 8,
    S413 = 9,
    S500 = 10,
    Other = 11,
}

impl StatusBucket {
    const ALL: [Self; 12] = [
        Self::S200,
        Self::S204,
        Self::S301,
        Self::S304,
        Self::S400,
        Self::S401,
        Self::S403,
        Self::S404,
        Self::S405,
        Self::S413,
        Self::S500,
        Self::Other,
    ];

    fn from_code(code: u16) -> Self {
        match code {
            200 => Self::S200,
            204 => Self::S204,
            301 => Self::S301,
            304 => Self::S304,
            400 => Self::S400,
            401 => Self::S401,
            403 => Self::S403,
            404 => Self::S404,
            405 => Self::S405,
            413 => Self::S413,
            500 => Self::S500,
            _ => Self::Other,
        }
    }

    const fn as_str(self) -> &'static str {
        match self {
            Self::S200 => "200",
            Self::S204 => "204",
            Self::S301 => "301",
            Self::S304 => "304",
            Self::S400 => "400",
            Self::S401 => "401",
            Self::S403 => "403",
            Self::S404 => "404",
            Self::S405 => "405",
            Self::S413 => "413",
            Self::S500 => "500",
            Self::Other => "other",
        }
    }
}

struct AtomicHistogram<const N: usize> {
    buckets: [AtomicU64; N],
    inf: AtomicU64,
    sum_bits: AtomicU64,
    count: AtomicU64,
}

impl<const N: usize> Default for AtomicHistogram<N> {
    fn default() -> Self {
        Self {
            buckets: std::array::from_fn(|_| AtomicU64::new(0)),
            inf: AtomicU64::new(0),
            sum_bits: AtomicU64::new(0.0_f64.to_bits()),
            count: AtomicU64::new(0),
        }
    }
}

impl<const N: usize> AtomicHistogram<N> {
    fn observe(&self, bounds: &[(&'static str, f64); N], value: f64) {
        if !value.is_finite() {
            return;
        }
        for (i, &(_, bound)) in bounds.iter().enumerate() {
            if value <= bound {
                self.buckets[i].fetch_add(1, Ordering::Relaxed);
            }
        }
        self.inf.fetch_add(1, Ordering::Relaxed);
        self.count.fetch_add(1, Ordering::Relaxed);
        let mut cur = self.sum_bits.load(Ordering::Relaxed);
        loop {
            let next = (f64::from_bits(cur) + value).to_bits();
            match self.sum_bits.compare_exchange_weak(
                cur,
                next,
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                Ok(_) => break,
                Err(actual) => cur = actual,
            }
        }
    }

    fn count(&self) -> u64 {
        self.count.load(Ordering::Relaxed)
    }

    fn write_prometheus(
        &self,
        out: &mut String,
        metric: &str,
        bounds: &[(&'static str, f64); N],
        labels: &str,
    ) {
        let sep = if labels.is_empty() { "" } else { "," };
        for (i, &(le, _)) in bounds.iter().enumerate() {
            let v = self.buckets[i].load(Ordering::Relaxed);
            let _ = writeln!(out, "{metric}_bucket{{{labels}{sep}le=\"{le}\"}} {v}");
        }
        let inf = self.inf.load(Ordering::Relaxed);
        let _ = writeln!(out, "{metric}_bucket{{{labels}{sep}le=\"+Inf\"}} {inf}");
        let sum = f64::from_bits(self.sum_bits.load(Ordering::Relaxed));
        let clean_sum = if sum.is_finite() { sum } else { 0.0 };
        let count = self.count();
        if labels.is_empty() {
            let _ = writeln!(out, "{metric}_sum {clean_sum}");
            let _ = writeln!(out, "{metric}_count {count}");
        } else {
            let _ = writeln!(out, "{metric}_sum{{{labels}}} {clean_sum}");
            let _ = writeln!(out, "{metric}_count{{{labels}}} {count}");
        }
    }
}

const TILE_DURATION_BOUNDS: [(&str, f64); 10] = [
    ("0.0005", 0.0005),
    ("0.001", 0.001),
    ("0.005", 0.005),
    ("0.01", 0.01),
    ("0.025", 0.025),
    ("0.05", 0.05),
    ("0.1", 0.1),
    ("0.25", 0.25),
    ("0.5", 0.5),
    ("1.0", 1.0),
];

const FPS_BOUNDS: [(&str, f64); 8] = [
    ("10", 10.0),
    ("20", 20.0),
    ("30", 30.0),
    ("45", 45.0),
    ("60", 60.0),
    ("90", 90.0),
    ("120", 120.0),
    ("144", 144.0),
];

const FRAME_TIME_BOUNDS: [(&str, f64); 7] = [
    ("4", 4.0),
    ("8", 8.0),
    ("16.7", 16.7),
    ("33.3", 33.3),
    ("50", 50.0),
    ("100", 100.0),
    ("250", 250.0),
];

const TILE_LOAD_BOUNDS: [(&str, f64); 8] = [
    ("5", 5.0),
    ("10", 10.0),
    ("25", 25.0),
    ("50", 50.0),
    ("100", 100.0),
    ("250", 250.0),
    ("500", 500.0),
    ("1000", 1000.0),
];

const TILE_DECODE_BOUNDS: [(&str, f64); 8] = [
    ("1", 1.0),
    ("2", 2.0),
    ("5", 5.0),
    ("10", 10.0),
    ("25", 25.0),
    ("50", 50.0),
    ("100", 100.0),
    ("250", 250.0),
];

const VRAM_BOUNDS: [(&str, f64); 6] = [
    ("16777216", 16_777_216.0),
    ("67108864", 67_108_864.0),
    ("134217728", 134_217_728.0),
    ("268435456", 268_435_456.0),
    ("536870912", 536_870_912.0),
    ("1073741824", 1_073_741_824.0),
];

#[derive(Debug, Clone, Copy, Default)]
pub struct ServerGaugeSnapshot {
    pub tile_cache_bytes: usize,
    pub tile_cache_entries: usize,
    pub regions_indexed: usize,
    pub bodies_indexed: usize,
}

/// RAII guard maintaining `kryeit_mapper_sse_connections_active`.
pub struct SseConnectionGuard<'a> {
    registry: &'a TelemetryRegistry,
}

impl Drop for SseConnectionGuard<'_> {
    fn drop(&mut self) {
        self.registry
            .sse_connections_active
            .fetch_sub(1, Ordering::Relaxed);
    }
}

pub struct TelemetryRegistry {
    http_requests: [[AtomicU64; 12]; 18],
    http_bytes_sent: [AtomicU64; 18],
    tile_requests: [[AtomicU64; 4]; 4],
    tile_duration: [AtomicHistogram<10>; 4],
    sse_connections_active: AtomicUsize,
    sse_events: [AtomicU64; 4],

    client_beacons: [[[AtomicU64; 6]; 5]; 4],
    client_fps: [[AtomicHistogram<8>; 6]; 4],
    client_frame_time_ms: [[AtomicHistogram<7>; 6]; 4],
    client_tile_load_ms: [AtomicHistogram<8>; 4],
    client_tile_decode_ms: [AtomicHistogram<8>; 4],
    client_vram_bytes: [[AtomicHistogram<6>; 6]; 4],
    client_errors: [AtomicU64; 3],
}

impl Default for TelemetryRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl TelemetryRegistry {
    pub fn new() -> Self {
        Self {
            http_requests: std::array::from_fn(|_| std::array::from_fn(|_| AtomicU64::new(0))),
            http_bytes_sent: std::array::from_fn(|_| AtomicU64::new(0)),
            tile_requests: std::array::from_fn(|_| std::array::from_fn(|_| AtomicU64::new(0))),
            tile_duration: std::array::from_fn(|_| AtomicHistogram::default()),
            sse_connections_active: AtomicUsize::new(0),
            sse_events: std::array::from_fn(|_| AtomicU64::new(0)),

            client_beacons: std::array::from_fn(|_| {
                std::array::from_fn(|_| std::array::from_fn(|_| AtomicU64::new(0)))
            }),
            client_fps: std::array::from_fn(|_| {
                std::array::from_fn(|_| AtomicHistogram::default())
            }),
            client_frame_time_ms: std::array::from_fn(|_| {
                std::array::from_fn(|_| AtomicHistogram::default())
            }),
            client_tile_load_ms: std::array::from_fn(|_| AtomicHistogram::default()),
            client_tile_decode_ms: std::array::from_fn(|_| AtomicHistogram::default()),
            client_vram_bytes: std::array::from_fn(|_| {
                std::array::from_fn(|_| AtomicHistogram::default())
            }),
            client_errors: std::array::from_fn(|_| AtomicU64::new(0)),
        }
    }

    pub fn record_http(&self, route: Route, status: u16, bytes_sent: usize) {
        let sb = StatusBucket::from_code(status);
        self.http_requests[route as usize][sb as usize].fetch_add(1, Ordering::Relaxed);
        if bytes_sent > 0 {
            self.http_bytes_sent[route as usize].fetch_add(bytes_sent as u64, Ordering::Relaxed);
        }
    }

    pub fn record_http_bytes(&self, route: Route, bytes_sent: usize) {
        if bytes_sent > 0 {
            self.http_bytes_sent[route as usize].fetch_add(bytes_sent as u64, Ordering::Relaxed);
        }
    }

    pub fn record_tile(
        &self,
        kind: TileKindLabel,
        outcome: TileOutcome,
        elapsed: Option<Duration>,
    ) {
        self.tile_requests[kind as usize][outcome as usize].fetch_add(1, Ordering::Relaxed);
        if let Some(d) = elapsed {
            self.tile_duration[kind as usize].observe(&TILE_DURATION_BOUNDS, d.as_secs_f64());
        }
    }

    pub fn enter_sse(&self) -> SseConnectionGuard<'_> {
        self.sse_connections_active.fetch_add(1, Ordering::Relaxed);
        SseConnectionGuard { registry: self }
    }

    pub fn sse_active(&self) -> usize {
        self.sse_connections_active.load(Ordering::Relaxed)
    }

    pub fn record_sse_event(&self, event: &str) {
        let kind = SseEventKind::from_name(event);
        self.sse_events[kind as usize].fetch_add(1, Ordering::Relaxed);
    }

    pub fn record_json_bytes(&self, body: &[u8]) -> Result<(), TelemetryError> {
        if body.len() > MAX_TELEMETRY_BODY_BYTES {
            return Err(TelemetryError::PayloadTooLarge);
        }
        let payload: TelemetryPayload =
            serde_json::from_slice(body).map_err(|e| TelemetryError::InvalidJson(e.to_string()))?;
        self.record_payload(&payload)
    }

    pub fn record_payload(&self, payload: &TelemetryPayload) -> Result<(), TelemetryError> {
        if payload.v != 1 {
            return Err(TelemetryError::InvalidValue(format!(
                "unsupported schema version {}",
                payload.v
            )));
        }

        let fps = match payload.fps {
            Some(v) => {
                if !v.is_finite() {
                    return Err(TelemetryError::InvalidValue("fps must be finite".into()));
                }
                Some(v.clamp(0.0, MAX_FPS))
            }
            None => None,
        };

        let frame_time_ms = match payload.frame_time_ms {
            Some(v) => {
                if !v.is_finite() {
                    return Err(TelemetryError::InvalidValue(
                        "frameTimeMs must be finite".into(),
                    ));
                }
                Some(v.clamp(0.0, MAX_FRAME_TIME_MS))
            }
            None => None,
        };

        let vram_bytes = match payload.vram_bytes {
            Some(v) => {
                if !v.is_finite() {
                    return Err(TelemetryError::InvalidValue(
                        "vramBytes must be finite".into(),
                    ));
                }
                Some(v.clamp(0.0, MAX_VRAM_BYTES))
            }
            None => None,
        };

        for &sample in &payload.tile_load_ms {
            if !sample.is_finite() {
                return Err(TelemetryError::InvalidValue(
                    "tileLoadMs entries must be finite".into(),
                ));
            }
        }
        for &sample in &payload.tile_decode_ms {
            if !sample.is_finite() {
                return Err(TelemetryError::InvalidValue(
                    "tileDecodeMs entries must be finite".into(),
                ));
            }
        }

        let device = DeviceClass::from_wire(&payload.device_class);
        let browser = BrowserFamily::from_wire(&payload.browser_family);
        let gpu = GpuVendor::from_wire(&payload.gpu_vendor);

        self.client_beacons[device as usize][browser as usize][gpu as usize]
            .fetch_add(1, Ordering::Relaxed);

        if let Some(v) = fps {
            self.client_fps[device as usize][gpu as usize].observe(&FPS_BOUNDS, v);
        }
        if let Some(v) = frame_time_ms {
            self.client_frame_time_ms[device as usize][gpu as usize].observe(&FRAME_TIME_BOUNDS, v);
        }
        for &sample in payload.tile_load_ms.iter().take(MAX_LATENCY_SAMPLES) {
            self.client_tile_load_ms[device as usize]
                .observe(&TILE_LOAD_BOUNDS, sample.clamp(0.0, MAX_TILE_MS));
        }
        for &sample in payload.tile_decode_ms.iter().take(MAX_LATENCY_SAMPLES) {
            self.client_tile_decode_ms[device as usize]
                .observe(&TILE_DECODE_BOUNDS, sample.clamp(0.0, MAX_TILE_MS));
        }
        if let Some(v) = vram_bytes {
            self.client_vram_bytes[device as usize][gpu as usize].observe(&VRAM_BOUNDS, v);
        }

        let webgl_err = payload.errors.webgl.min(MAX_ERROR_DELTA);
        let worker_err = payload.errors.worker.min(MAX_ERROR_DELTA);
        let fetch_err = payload.errors.fetch.min(MAX_ERROR_DELTA);
        if webgl_err > 0 {
            self.client_errors[ClientErrorKind::Webgl as usize]
                .fetch_add(webgl_err, Ordering::Relaxed);
        }
        if worker_err > 0 {
            self.client_errors[ClientErrorKind::Worker as usize]
                .fetch_add(worker_err, Ordering::Relaxed);
        }
        if fetch_err > 0 {
            self.client_errors[ClientErrorKind::Fetch as usize]
                .fetch_add(fetch_err, Ordering::Relaxed);
        }

        Ok(())
    }

    pub fn render_prometheus(&self, gauges: ServerGaugeSnapshot) -> String {
        let mut out = String::with_capacity(8192);

        // 1. Server HTTP metrics
        let _ = writeln!(
            out,
            "# HELP kryeit_mapper_http_requests_total Total HTTP requests handled by route and status"
        );
        let _ = writeln!(out, "# TYPE kryeit_mapper_http_requests_total counter");
        for route in Route::ALL {
            for sb in StatusBucket::ALL {
                let v = self.http_requests[route as usize][sb as usize].load(Ordering::Relaxed);
                if v > 0 {
                    let _ = writeln!(
                        out,
                        "kryeit_mapper_http_requests_total{{route=\"{}\",status=\"{}\"}} {v}",
                        route.as_str(),
                        sb.as_str()
                    );
                }
            }
        }

        let _ = writeln!(
            out,
            "# HELP kryeit_mapper_http_bytes_sent_total Total HTTP response bytes sent by route"
        );
        let _ = writeln!(out, "# TYPE kryeit_mapper_http_bytes_sent_total counter");
        for route in Route::ALL {
            let v = self.http_bytes_sent[route as usize].load(Ordering::Relaxed);
            if v > 0 {
                let _ = writeln!(
                    out,
                    "kryeit_mapper_http_bytes_sent_total{{route=\"{}\"}} {v}",
                    route.as_str()
                );
            }
        }

        // 2. Tile requests & latency histogram
        let _ = writeln!(
            out,
            "# HELP kryeit_mapper_tile_requests_total Total tile requests by kind and cache outcome"
        );
        let _ = writeln!(out, "# TYPE kryeit_mapper_tile_requests_total counter");
        for kind in TileKindLabel::ALL {
            for outcome in TileOutcome::ALL {
                let v = self.tile_requests[kind as usize][outcome as usize].load(Ordering::Relaxed);
                if v > 0 {
                    let _ = writeln!(
                        out,
                        "kryeit_mapper_tile_requests_total{{kind=\"{}\",outcome=\"{}\"}} {v}",
                        kind.as_str(),
                        outcome.as_str()
                    );
                }
            }
        }

        let _ = writeln!(
            out,
            "# HELP kryeit_mapper_tile_request_duration_seconds Tile request duration in seconds"
        );
        let _ = writeln!(
            out,
            "# TYPE kryeit_mapper_tile_request_duration_seconds histogram"
        );
        for kind in TileKindLabel::ALL {
            let hist = &self.tile_duration[kind as usize];
            if hist.count() > 0 {
                let labels = format!("kind=\"{}\"", kind.as_str());
                hist.write_prometheus(
                    &mut out,
                    "kryeit_mapper_tile_request_duration_seconds",
                    &TILE_DURATION_BOUNDS,
                    &labels,
                );
            }
        }

        // 3. Cache, SSE, and Index gauges
        let _ = writeln!(
            out,
            "# HELP kryeit_mapper_tile_cache_bytes Current bytes used by the tile LRU cache"
        );
        let _ = writeln!(out, "# TYPE kryeit_mapper_tile_cache_bytes gauge");
        let _ = writeln!(
            out,
            "kryeit_mapper_tile_cache_bytes {}",
            gauges.tile_cache_bytes
        );

        let _ = writeln!(
            out,
            "# HELP kryeit_mapper_tile_cache_entries Current number of entries in the tile LRU cache"
        );
        let _ = writeln!(out, "# TYPE kryeit_mapper_tile_cache_entries gauge");
        let _ = writeln!(
            out,
            "kryeit_mapper_tile_cache_entries {}",
            gauges.tile_cache_entries
        );

        let _ = writeln!(
            out,
            "# HELP kryeit_mapper_sse_connections_active Active SSE client connections"
        );
        let _ = writeln!(out, "# TYPE kryeit_mapper_sse_connections_active gauge");
        let _ = writeln!(
            out,
            "kryeit_mapper_sse_connections_active {}",
            self.sse_active()
        );

        let _ = writeln!(
            out,
            "# HELP kryeit_mapper_sse_events_total Total SSE events emitted by event name"
        );
        let _ = writeln!(out, "# TYPE kryeit_mapper_sse_events_total counter");
        for ev in SseEventKind::ALL {
            let v = self.sse_events[ev as usize].load(Ordering::Relaxed);
            if v > 0 {
                let _ = writeln!(
                    out,
                    "kryeit_mapper_sse_events_total{{event=\"{}\"}} {v}",
                    ev.as_str()
                );
            }
        }

        let _ = writeln!(
            out,
            "# HELP kryeit_mapper_regions_indexed Total indexed Overworld regions"
        );
        let _ = writeln!(out, "# TYPE kryeit_mapper_regions_indexed gauge");
        let _ = writeln!(
            out,
            "kryeit_mapper_regions_indexed {}",
            gauges.regions_indexed
        );

        let _ = writeln!(
            out,
            "# HELP kryeit_mapper_bodies_indexed Total indexed dynamic KT1d bodies"
        );
        let _ = writeln!(out, "# TYPE kryeit_mapper_bodies_indexed gauge");
        let _ = writeln!(
            out,
            "kryeit_mapper_bodies_indexed {}",
            gauges.bodies_indexed
        );

        // 4. Client aggregated metrics
        let _ = writeln!(
            out,
            "# HELP kryeit_mapper_client_beacons_total Total anonymous client telemetry beacons accepted"
        );
        let _ = writeln!(out, "# TYPE kryeit_mapper_client_beacons_total counter");
        for d in DeviceClass::ALL {
            for b in BrowserFamily::ALL {
                for g in GpuVendor::ALL {
                    let v = self.client_beacons[d as usize][b as usize][g as usize]
                        .load(Ordering::Relaxed);
                    if v > 0 {
                        let _ = writeln!(
                            out,
                            "kryeit_mapper_client_beacons_total{{device=\"{}\",browser=\"{}\",gpu=\"{}\"}} {v}",
                            d.as_str(),
                            b.as_str(),
                            g.as_str()
                        );
                    }
                }
            }
        }

        let _ = writeln!(
            out,
            "# HELP kryeit_mapper_client_fps Client WebGL2 render FPS distribution"
        );
        let _ = writeln!(out, "# TYPE kryeit_mapper_client_fps histogram");
        for d in DeviceClass::ALL {
            for g in GpuVendor::ALL {
                let hist = &self.client_fps[d as usize][g as usize];
                if hist.count() > 0 {
                    let labels = format!("device=\"{}\",gpu=\"{}\"", d.as_str(), g.as_str());
                    hist.write_prometheus(
                        &mut out,
                        "kryeit_mapper_client_fps",
                        &FPS_BOUNDS,
                        &labels,
                    );
                }
            }
        }

        let _ = writeln!(
            out,
            "# HELP kryeit_mapper_client_frame_time_ms Client frame time in milliseconds"
        );
        let _ = writeln!(out, "# TYPE kryeit_mapper_client_frame_time_ms histogram");
        for d in DeviceClass::ALL {
            for g in GpuVendor::ALL {
                let hist = &self.client_frame_time_ms[d as usize][g as usize];
                if hist.count() > 0 {
                    let labels = format!("device=\"{}\",gpu=\"{}\"", d.as_str(), g.as_str());
                    hist.write_prometheus(
                        &mut out,
                        "kryeit_mapper_client_frame_time_ms",
                        &FRAME_TIME_BOUNDS,
                        &labels,
                    );
                }
            }
        }

        let _ = writeln!(
            out,
            "# HELP kryeit_mapper_client_tile_load_ms Client tile network load latency in milliseconds"
        );
        let _ = writeln!(out, "# TYPE kryeit_mapper_client_tile_load_ms histogram");
        for d in DeviceClass::ALL {
            let hist = &self.client_tile_load_ms[d as usize];
            if hist.count() > 0 {
                let labels = format!("device=\"{}\"", d.as_str());
                hist.write_prometheus(
                    &mut out,
                    "kryeit_mapper_client_tile_load_ms",
                    &TILE_LOAD_BOUNDS,
                    &labels,
                );
            }
        }

        let _ = writeln!(
            out,
            "# HELP kryeit_mapper_client_tile_decode_ms Client tile decode and mesh latency in milliseconds"
        );
        let _ = writeln!(out, "# TYPE kryeit_mapper_client_tile_decode_ms histogram");
        for d in DeviceClass::ALL {
            let hist = &self.client_tile_decode_ms[d as usize];
            if hist.count() > 0 {
                let labels = format!("device=\"{}\"", d.as_str());
                hist.write_prometheus(
                    &mut out,
                    "kryeit_mapper_client_tile_decode_ms",
                    &TILE_DECODE_BOUNDS,
                    &labels,
                );
            }
        }

        let _ = writeln!(
            out,
            "# HELP kryeit_mapper_client_vram_bytes Client estimated WebGL2 VRAM allocation in bytes"
        );
        let _ = writeln!(out, "# TYPE kryeit_mapper_client_vram_bytes histogram");
        for d in DeviceClass::ALL {
            for g in GpuVendor::ALL {
                let hist = &self.client_vram_bytes[d as usize][g as usize];
                if hist.count() > 0 {
                    let labels = format!("device=\"{}\",gpu=\"{}\"", d.as_str(), g.as_str());
                    hist.write_prometheus(
                        &mut out,
                        "kryeit_mapper_client_vram_bytes",
                        &VRAM_BOUNDS,
                        &labels,
                    );
                }
            }
        }

        let _ = writeln!(
            out,
            "# HELP kryeit_mapper_client_errors_total Total client runtime errors reported by type"
        );
        let _ = writeln!(out, "# TYPE kryeit_mapper_client_errors_total counter");
        for err_kind in ClientErrorKind::ALL {
            let v = self.client_errors[err_kind as usize].load(Ordering::Relaxed);
            let _ = writeln!(
                out,
                "kryeit_mapper_client_errors_total{{type=\"{}\"}} {v}",
                err_kind.as_str()
            );
        }

        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_oversized_body_and_non_finite_floats() {
        let reg = TelemetryRegistry::new();

        let big = vec![b' '; MAX_TELEMETRY_BODY_BYTES + 1];
        assert_eq!(
            reg.record_json_bytes(&big),
            Err(TelemetryError::PayloadTooLarge)
        );

        let nan_payload = TelemetryPayload {
            v: 1,
            device_class: "desktop".into(),
            browser_family: "chrome".into(),
            gpu_vendor: "amd".into(),
            fps: Some(f64::NAN),
            frame_time_ms: Some(16.0),
            tile_load_ms: vec![],
            tile_decode_ms: vec![],
            vram_bytes: Some(1024.0),
            errors: TelemetryErrors::default(),
        };
        assert!(matches!(
            reg.record_payload(&nan_payload),
            Err(TelemetryError::InvalidValue(_))
        ));

        let inf_sample = TelemetryPayload {
            v: 1,
            device_class: "desktop".into(),
            browser_family: "chrome".into(),
            gpu_vendor: "amd".into(),
            fps: Some(60.0),
            frame_time_ms: Some(16.0),
            tile_load_ms: vec![12.0, f64::INFINITY],
            tile_decode_ms: vec![],
            vram_bytes: None,
            errors: TelemetryErrors::default(),
        };
        assert!(matches!(
            reg.record_payload(&inf_sample),
            Err(TelemetryError::InvalidValue(_))
        ));

        let bad_ver = br#"{"v":2,"deviceClass":"desktop"}"#;
        assert!(matches!(
            reg.record_json_bytes(bad_ver),
            Err(TelemetryError::InvalidValue(_))
        ));
    }

    #[test]
    fn whitelists_unknown_enums_and_clamps_bounds_and_caps_samples() {
        let reg = TelemetryRegistry::new();

        let many_samples: Vec<f64> = (0..100).map(|i| (i as f64) * 1000.0).collect();
        let payload = TelemetryPayload {
            v: 1,
            device_class: "Mozilla/5.0 iPhone secret-id".into(),
            browser_family: "SomeRandomBrowser/99".into(),
            gpu_vendor: "NVIDIA GeForce RTX 4090".into(),
            fps: Some(9999.0),
            frame_time_ms: Some(-50.0),
            tile_load_ms: many_samples,
            tile_decode_ms: vec![999_999.0],
            vram_bytes: Some(999_000_000_000.0),
            errors: TelemetryErrors {
                webgl: 5000,
                worker: 2,
                fetch: 3,
            },
        };
        reg.record_payload(&payload).unwrap();

        let prom = reg.render_prometheus(ServerGaugeSnapshot {
            tile_cache_bytes: 1234,
            tile_cache_entries: 5,
            regions_indexed: 100,
            bodies_indexed: 7,
        });

        // Raw strings must NEVER appear in output; mapped to "other"
        assert!(!prom.contains("iPhone"));
        assert!(!prom.contains("RTX 4090"));
        assert!(!prom.contains("SomeRandomBrowser"));
        assert!(prom.contains(
            r#"kryeit_mapper_client_beacons_total{device="other",browser="other",gpu="other"} 1"#
        ));
        // Clamped fps=500.0, frameTimeMs=0.0, tileDecodeMs=60000.0, vram=16GiB
        assert!(prom.contains(r#"kryeit_mapper_client_fps_sum{device="other",gpu="other"} 500"#));
        assert!(prom
            .contains(r#"kryeit_mapper_client_frame_time_ms_sum{device="other",gpu="other"} 0"#));
        assert!(prom.contains(r#"kryeit_mapper_client_tile_decode_ms_sum{device="other"} 60000"#));
        // Capped at 64 samples!
        assert!(prom.contains(r#"kryeit_mapper_client_tile_load_ms_count{device="other"} 64"#));
        // Clamped errors webgl=1000, worker=2, fetch=3
        assert!(prom.contains(r#"kryeit_mapper_client_errors_total{type="webgl"} 1000"#));
        assert!(prom.contains(r#"kryeit_mapper_client_errors_total{type="worker"} 2"#));
        assert!(prom.contains(r#"kryeit_mapper_client_errors_total{type="fetch"} 3"#));
        // Gauges
        assert!(prom.contains("kryeit_mapper_tile_cache_bytes 1234"));
        assert!(prom.contains("kryeit_mapper_tile_cache_entries 5"));
        assert!(prom.contains("kryeit_mapper_regions_indexed 100"));
        assert!(prom.contains("kryeit_mapper_bodies_indexed 7"));
    }

    #[test]
    fn prometheus_exposition_renders_cumulative_buckets_and_server_metrics() {
        let reg = TelemetryRegistry::new();
        reg.record_http(Route::ApiConfig, 200, 512);
        reg.record_tile(
            TileKindLabel::Kt1r,
            TileOutcome::Hit,
            Some(Duration::from_millis(2)),
        );
        reg.record_sse_event("hello");
        {
            let _g = reg.enter_sse();
            assert_eq!(reg.sse_active(), 1);
        }
        assert_eq!(reg.sse_active(), 0);

        let body = br#"{
            "v": 1,
            "deviceClass": "desktop",
            "browserFamily": "firefox",
            "gpuVendor": "nvidia",
            "fps": 60.0,
            "frameTimeMs": 16.6,
            "tileLoadMs": [14.2, 18.5],
            "tileDecodeMs": [3.8, 5.1],
            "vramBytes": 42598400,
            "errors": { "webgl": 0, "worker": 1, "fetch": 0 }
        }"#;
        reg.record_json_bytes(body).unwrap();

        let prom = reg.render_prometheus(ServerGaugeSnapshot::default());
        assert!(prom
            .contains(r#"kryeit_mapper_http_requests_total{route="api_config",status="200"} 1"#));
        assert!(prom.contains(r#"kryeit_mapper_http_bytes_sent_total{route="api_config"} 512"#));
        assert!(prom.contains(r#"kryeit_mapper_tile_requests_total{kind="kt1r",outcome="hit"} 1"#));
        assert!(prom.contains(
            r#"kryeit_mapper_tile_request_duration_seconds_bucket{kind="kt1r",le="0.005"} 1"#
        ));
        assert!(prom.contains(r#"kryeit_mapper_sse_events_total{event="hello"} 1"#));
        assert!(prom.contains(r#"kryeit_mapper_client_beacons_total{device="desktop",browser="firefox",gpu="nvidia"} 1"#));
        assert!(prom.contains(
            r#"kryeit_mapper_client_fps_bucket{device="desktop",gpu="nvidia",le="45"} 0"#
        ));
        assert!(prom.contains(
            r#"kryeit_mapper_client_fps_bucket{device="desktop",gpu="nvidia",le="60"} 1"#
        ));
        assert!(prom.contains(
            r#"kryeit_mapper_client_fps_bucket{device="desktop",gpu="nvidia",le="+Inf"} 1"#
        ));
        assert!(prom.contains(r#"kryeit_mapper_client_tile_load_ms_count{device="desktop"} 2"#));
        assert!(prom
            .contains(r#"kryeit_mapper_client_tile_decode_ms_bucket{device="desktop",le="5"} 1"#));
        assert!(prom
            .contains(r#"kryeit_mapper_client_tile_decode_ms_bucket{device="desktop",le="10"} 2"#));
    }
}
