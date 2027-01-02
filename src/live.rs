//! Everything on the map that moves or changes: claims, players, tracks and trains.
//!
//! | Route | From |
//! |---|---|
//! | `GET /api/claims`, `GET /api/players` | BlueMap's live folder (a path or an `http://` address) |
//! | `GET /api/tracks?d=overworld\|nether\|end` | the mod, or else `<world>/data/create_tracks.dat` |
//! | `GET /api/trains`, `GET /api/models` | the mod |
//! | `POST /api/live/{trains,models,tracks?d=…}` | sent by the server mod Kryeit Trains, with the key |
//!
//! Files are only read when somebody asks, and at most once per refresh time.

use crate::claims::read_claims;
use crate::tracks::{read_tracks, DIMS};
use anyhow::{bail, Context, Result};
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use serde::de::IgnoredAny;
use serde_json::json;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

const MAX_BYTES: u64 = 64 * 1024 * 1024;
const CLAIMS_EVERY: Duration = Duration::from_secs(300);
const PLAYERS_EVERY: Duration = Duration::from_secs(2);
const TRACKS_EVERY: Duration = Duration::from_secs(60);
/// The mod sends less often when nobody has asked for the trains for this long.
const WATCHED_FOR: Duration = Duration::from_secs(40);

#[derive(Debug, Clone, Default)]
pub struct LiveConfig {
    /// What the mod has to send as `Authorization: Bearer <key>`. Without one nothing is taken.
    pub key: Option<String>,
    /// The folder or `http://` address with BlueMap's `markers.json` and `players.json`.
    pub bluemap: Option<String>,
}

pub struct Reply {
    pub status: u16,
    /// JSON, gzipped if `gzip` is set.
    pub body: Arc<Vec<u8>>,
    pub gzip: bool,
}

impl Reply {
    fn json(status: u16, v: serde_json::Value) -> Self {
        Self {
            status,
            body: Arc::new(v.to_string().into_bytes()),
            gzip: false,
        }
    }
    fn packed(body: Arc<Vec<u8>>) -> Self {
        Self {
            status: 200,
            body,
            gzip: true,
        }
    }
    fn nothing(why: &str) -> Self {
        Self::json(404, json!({ "error": why }))
    }
}

/// Something read from a file or BlueMap, kept until it is too old.
#[derive(Default)]
struct Kept {
    tried: Option<Instant>,
    body: Option<Arc<Vec<u8>>>,
}

#[derive(Default)]
struct TrackFile {
    tried: Option<Instant>,
    changed: Option<SystemTime>,
    dims: [Option<Arc<Vec<u8>>>; 3],
}

#[derive(Default)]
struct Sent {
    trains: Option<(u64, Vec<u8>)>,
    models: Option<Arc<Vec<u8>>>,
    tracks: [Option<Arc<Vec<u8>>>; 3],
    asked: Option<Instant>,
}

pub struct LiveState {
    config: LiveConfig,
    track_path: Option<PathBuf>,
    claims: Mutex<Kept>,
    players: Mutex<Kept>,
    track_file: Mutex<TrackFile>,
    sent: Mutex<Sent>,
}

impl LiveState {
    pub fn new(config: LiveConfig, world: Option<&Path>) -> Self {
        Self {
            config,
            track_path: world.map(|w| w.join("data/create_tracks.dat")),
            claims: Mutex::default(),
            players: Mutex::default(),
            track_file: Mutex::default(),
            sent: Mutex::default(),
        }
    }

    pub fn has_tracks(&self) -> bool {
        self.track_path.as_ref().is_some_and(|p| p.is_file())
            || self.sent.lock().unwrap().tracks.iter().any(Option::is_some)
    }

    pub fn has_trains(&self) -> bool {
        self.config.key.as_deref().is_some_and(|k| !k.is_empty())
            || self.sent.lock().unwrap().trains.is_some()
    }

    /// The answer, or `None` if the request isn't for this module.
    pub fn respond(
        &self,
        method: &str,
        path: &str,
        query: &str,
        auth: Option<&str>,
        body: &[u8],
        now: u64,
    ) -> Option<Reply> {
        let dim = || {
            let d = query.split('&').find_map(|p| p.strip_prefix("d="));
            DIMS.iter().position(|n| *n == d.unwrap_or(DIMS[0]))
        };
        if let Some(what) = path.strip_prefix("/api/live/") {
            if method != "POST" {
                return Some(Reply::json(405, json!({"error": "only POST here"})));
            }
            if !self.allowed(auth) {
                return Some(Reply::json(401, json!({"error": "wrong or missing key"})));
            }
            return Some(match self.take(what, dim(), body, now) {
                Ok(v) => Reply::json(200, v),
                Err(e) => Reply::json(400, json!({ "error": e.to_string() })),
            });
        }
        if method != "GET" && method != "HEAD" {
            return None;
        }
        Some(match path {
            "/api/claims" => self.bluemap(&self.claims, "markers.json", CLAIMS_EVERY, |raw| {
                Ok(read_claims(&serde_json::from_slice(raw)?)
                    .to_string()
                    .into_bytes())
            }),
            "/api/players" => self.bluemap(&self.players, "players.json", PLAYERS_EVERY, |raw| {
                serde_json::from_slice::<IgnoredAny>(raw)?;
                Ok(raw.to_vec())
            }),
            "/api/tracks" => match dim() {
                Some(d) => self.tracks(d),
                None => Reply::nothing("no such dimension"),
            },
            "/api/models" => match &self.sent.lock().unwrap().models {
                Some(m) => Reply::packed(m.clone()),
                None => Reply::nothing("no train models yet"),
            },
            "/api/trains" => self.trains(now),
            _ => return None,
        })
    }

    fn allowed(&self, auth: Option<&str>) -> bool {
        let key = self.config.key.as_deref().unwrap_or("").as_bytes();
        let given = auth.and_then(|a| a.strip_prefix("Bearer "));
        let given = given.unwrap_or("").trim().as_bytes();
        // every byte is compared, so the time it takes doesn't tell how much was right
        !key.is_empty()
            && key.len() == given.len()
            && key.iter().zip(given).fold(0, |d, (a, b)| d | (a ^ b)) == 0
    }

    fn take(
        &self,
        what: &str,
        dim: Option<usize>,
        body: &[u8],
        now: u64,
    ) -> Result<serde_json::Value> {
        let raw = unpack(body)?;
        serde_json::from_slice::<IgnoredAny>(&raw).context("not JSON")?;
        match what {
            "trains" => {
                let mut sent = self.sent.lock().unwrap();
                sent.trains = Some((now, raw));
                let watch = sent.asked.is_some_and(|t| t.elapsed() < WATCHED_FOR);
                return Ok(json!({ "watch": watch, "wait": if watch { 4 } else { 15 } }));
            }
            "models" => {
                let body = Arc::new(pack(&raw)?);
                self.sent.lock().unwrap().models = Some(body);
            }
            "tracks" => {
                let dim = dim.context("no such dimension")?;
                let body = Arc::new(pack(&raw)?);
                self.sent.lock().unwrap().tracks[dim] = Some(body);
            }
            _ => bail!("no such thing to send"),
        }
        Ok(json!({ "ok": true }))
    }

    /// `{"now":…,"at":…,"b":what the mod sent}`
    fn trains(&self, now: u64) -> Reply {
        let mut sent = self.sent.lock().unwrap();
        sent.asked = Some(Instant::now());
        let Some((at, b)) = &sent.trains else {
            return Reply::json(200, json!({ "now": now, "at": null, "b": null }));
        };
        let mut body = format!("{{\"now\":{now},\"at\":{at},\"b\":").into_bytes();
        body.extend_from_slice(b);
        body.push(b'}');
        drop(sent);
        match pack(&body) {
            Ok(b) => Reply::packed(Arc::new(b)),
            Err(e) => Reply::json(500, json!({ "error": e.to_string() })),
        }
    }

    fn tracks(&self, dim: usize) -> Reply {
        if let Some(t) = &self.sent.lock().unwrap().tracks[dim] {
            return Reply::packed(t.clone());
        }
        let Some(path) = &self.track_path else {
            return Reply::nothing("no world folder");
        };
        let mut file = self.track_file.lock().unwrap();
        if file.tried.is_none_or(|t| t.elapsed() > TRACKS_EVERY) {
            file.tried = Some(Instant::now());
            let changed = std::fs::metadata(path).and_then(|m| m.modified()).ok();
            if changed.is_some() && changed != file.changed {
                // a file that is just being saved fails, then the one before stays
                let read = || -> Result<_> {
                    let [a, b, c] = read_tracks(&std::fs::read(path)?)?;
                    Ok([
                        pack(a.as_bytes())?,
                        pack(b.as_bytes())?,
                        pack(c.as_bytes())?,
                    ])
                };
                match read() {
                    Ok(d) => {
                        file.dims = d.map(|d| Some(Arc::new(d)));
                        file.changed = changed;
                    }
                    Err(e) => eprintln!("Could not read the train tracks: {e:#}"),
                }
            }
        }
        match &file.dims[dim] {
            Some(t) => Reply::packed(t.clone()),
            None => Reply::nothing("no train tracks"),
        }
    }

    fn bluemap(
        &self,
        kept: &Mutex<Kept>,
        name: &str,
        every: Duration,
        make: impl Fn(&[u8]) -> Result<Vec<u8>>,
    ) -> Reply {
        let Some(from) = &self.config.bluemap else {
            return Reply::nothing("no BlueMap live folder is set");
        };
        let mut kept = kept.lock().unwrap();
        if kept.tried.is_none_or(|t| t.elapsed() > every) {
            kept.tried = Some(Instant::now());
            match load(from, name).and_then(|raw| pack(&make(&raw)?)) {
                Ok(b) => kept.body = Some(Arc::new(b)),
                Err(e) => eprintln!("Could not read {name}: {e:#}"),
            }
        }
        match &kept.body {
            Some(b) => Reply::packed(b.clone()),
            None => Reply::nothing("BlueMap has nothing right now"),
        }
    }
}

fn pack(raw: &[u8]) -> Result<Vec<u8>> {
    let mut z = GzEncoder::new(Vec::new(), Compression::new(5));
    z.write_all(raw)?;
    Ok(z.finish()?)
}

/// Takes gzip and plain text.
pub fn unpack(body: &[u8]) -> Result<Vec<u8>> {
    if !body.starts_with(&[0x1f, 0x8b]) {
        return Ok(body.to_vec());
    }
    let mut raw = Vec::new();
    GzDecoder::new(body)
        .take(MAX_BYTES + 1)
        .read_to_end(&mut raw)?;
    if raw.len() as u64 > MAX_BYTES {
        bail!("too much");
    }
    Ok(raw)
}

fn load(from: &str, name: &str) -> Result<Vec<u8>> {
    let Some(rest) = from.strip_prefix("http://") else {
        return Ok(std::fs::read(Path::new(from).join(name))?);
    };
    let (host, path) = rest.split_once('/').unwrap_or((rest, ""));
    let to = match host.contains(':') {
        true => host.to_string(),
        false => format!("{host}:80"),
    };
    let mut s = TcpStream::connect(&to).with_context(|| to.clone())?;
    s.set_read_timeout(Some(Duration::from_secs(10)))?;
    s.set_write_timeout(Some(Duration::from_secs(10)))?;
    // HTTP/1.0: the answer comes in one piece and ends when the connection does
    let path = path.trim_end_matches('/');
    let path = if path.is_empty() {
        String::new()
    } else {
        format!("/{path}")
    };
    write!(
        s,
        "GET {path}/{name} HTTP/1.0\r\nHost: {host}\r\nConnection: close\r\n\r\n"
    )?;
    let mut all = Vec::new();
    s.take(MAX_BYTES).read_to_end(&mut all)?;
    let end = all.windows(4).position(|w| w == b"\r\n\r\n");
    let end = end.context("not an HTTP answer")?;
    let head = String::from_utf8_lossy(&all[..end]).to_string();
    let status = head.split_whitespace().nth(1).unwrap_or("?");
    if status != "200" {
        bail!("{to} answered {status}");
    }
    unpack(&all[end + 4..])
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn state(key: Option<&str>, bluemap: Option<String>) -> LiveState {
        let key = key.map(str::to_string);
        LiveState::new(LiveConfig { key, bluemap }, None)
    }

    fn read(r: &Reply) -> Value {
        serde_json::from_slice(&unpack(&r.body).unwrap()).unwrap()
    }

    #[test]
    fn trains_need_the_key_and_come_back() {
        let s = state(Some("secret"), None);
        let post = |auth, body: &[u8]| {
            let r = s.respond("POST", "/api/live/trains", "", auth, body, 5);
            r.unwrap()
        };
        assert_eq!(post(None, b"{}").status, 401);
        assert_eq!(post(Some("Bearer secreT"), b"{}").status, 401);
        assert_eq!(post(Some("Bearer secret"), b"{").status, 400);
        let first = post(Some("Bearer secret"), &pack(b"{\"t\":1}").unwrap());
        assert_eq!(read(&first), json!({"watch": false, "wait": 15}));
        let got = s.respond("GET", "/api/trains", "", None, b"", 9).unwrap();
        assert_eq!(read(&got), json!({"now": 9, "at": 5, "b": {"t": 1}}));
        assert_eq!(read(&post(Some("Bearer secret"), b"{}"))["watch"], true);
    }

    #[test]
    fn without_a_key_nothing_is_taken() {
        let s = state(None, None);
        for auth in [None, Some("Bearer "), Some("Bearer x")] {
            let r = s.respond("POST", "/api/live/trains", "", auth, b"{}", 0);
            assert_eq!(r.unwrap().status, 401);
        }
    }

    #[test]
    fn sent_tracks_are_per_dimension() {
        let s = state(Some("k"), None);
        let to = "/api/live/tracks";
        let r = s.respond("POST", to, "d=end", Some("Bearer k"), b"{\"a\":1}", 0);
        assert_eq!(r.unwrap().status, 200);
        let get = |q| s.respond("GET", "/api/tracks", q, None, b"", 0).unwrap();
        assert_eq!(read(&get("d=end")), json!({"a": 1}));
        assert_eq!(get("d=overworld").status, 404);
        assert_eq!(get("d=../x").status, 404);
    }

    #[test]
    fn claims_come_from_a_folder() {
        let dir = std::env::temp_dir().join(format!("kryeit-live-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("markers.json"),
            "{\"teleposts\":{\"markers\":{\"a\":{\"label\":\"A\"}}}}",
        )
        .unwrap();
        let s = state(None, Some(dir.display().to_string()));
        let get = |p| s.respond("GET", p, "", None, b"", 0).unwrap();
        assert_eq!(read(&get("/api/claims"))["posts"][0]["name"], "A");
        assert_eq!(get("/api/players").status, 404);
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(s.respond("GET", "/api/config", "", None, b"", 0).is_none());
    }
}
