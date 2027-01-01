//! Create's track network, read from `<world>/data/create_tracks.dat`.
//!
//! Gives rails (straight pieces and cubic curves), stations and signals for each
//! dimension. Owners, cargo, passengers and schedules are never looked at.

use crate::nbt::{parse_nbt_without, NbtTag};
use anyhow::{bail, Context, Result};
use flate2::read::GzDecoder;
use std::collections::{BTreeMap, HashMap};
use std::f64::consts::TAU;
use std::fmt::Write;
use std::io::Read;

/// The names used in the API, in the order of [`read_tracks`]'s result.
pub const DIMS: [&str; 3] = ["overworld", "nether", "end"];

const MAX_UNPACKED: u64 = 512 * 1024 * 1024;
const KEY_CHARS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

type V3 = [f64; 3];
type Compound = HashMap<String, NbtTag>;

/// One end of a track: half blocks, sixteenths of extra height and the dimension.
type NodeKey = ([i32; 3], i32, i32);

#[derive(Clone, Copy)]
struct Node {
    at: V3,
    dim: i32,
}

#[derive(Default)]
struct Net {
    straight: String,
    turns: String,
    stations: String,
    signals: String,
}

/// One JSON text per dimension (see [`DIMS`]):
/// `{"kryeit":"tracks","v":1,"mats":[id],"nets":[{"c":rgb,"s":[x,y,z,x,y,z,mat],"t":[4 points,mat],`
/// `"st":[name,x,y,z],"si":[key,x,y,z,dx,dz,cross]}]}`, all lists flat.
pub fn read_tracks(packed: &[u8]) -> Result<[String; 3]> {
    let mut raw = Vec::new();
    GzDecoder::new(packed)
        .take(MAX_UNPACKED)
        .read_to_end(&mut raw)
        .context("create_tracks.dat is not complete gzip data")?;
    // the trains are most of the file and nothing in them is needed here
    let (_, root) = parse_nbt_without(&raw, "Trains")?;
    let Some(data) = root.as_compound().and_then(|r| r.get("data")) else {
        bail!("create_tracks.dat has no `data`");
    };
    let dims: Vec<Option<usize>> = list(data, "DimensionPalette")
        .iter()
        .map(|d| match get(d, "Id").and_then(NbtTag::as_str) {
            Some("minecraft:overworld") => Some(0),
            Some("minecraft:the_nether") => Some(1),
            Some("minecraft:the_end") => Some(2),
            _ => None,
        })
        .collect();

    let mut graphs: Vec<&NbtTag> = list(data, "RailGraphs").iter().collect();
    graphs.sort_by_key(|g| uuid(g));
    let mut mats: Vec<String> = Vec::new();
    let mut nets: [Vec<String>; 3] = Default::default();
    for graph in graphs {
        let color = int(graph, "Color") & 0xFF_FFFF;
        for (dim, net) in read_graph(graph, &mut mats) {
            let Some(Some(d)) = usize::try_from(dim).ok().and_then(|d| dims.get(d)) else {
                continue;
            };
            nets[*d].push(format!(
                "{{\"c\":{color},\"s\":[{}],\"t\":[{}],\"st\":[{}],\"si\":[{}]}}",
                cut(&net.straight),
                cut(&net.turns),
                cut(&net.stations),
                cut(&net.signals)
            ));
        }
    }
    let mats = serde_json::to_string(&mats)?;
    Ok(nets.map(|n| {
        format!(
            "{{\"kryeit\":\"tracks\",\"v\":1,\"mats\":{mats},\"nets\":[{}]}}",
            n.join(",\n")
        )
    }))
}

fn read_graph(graph: &NbtTag, mats: &mut Vec<String>) -> BTreeMap<i32, Net> {
    let nodes = list(graph, "Nodes");
    let keys: Vec<Option<NodeKey>> = nodes
        .iter()
        .map(|n| get(n, "Location").and_then(node_key))
        .collect();
    let index: HashMap<NodeKey, usize> = keys
        .iter()
        .enumerate()
        .filter_map(|(i, k)| Some(((*k)?, i)))
        .collect();
    let mut nets: BTreeMap<i32, Net> = BTreeMap::new();

    for (i, n) in nodes.iter().enumerate() {
        let Some(a) = keys[i].map(node) else { continue };
        for to in list(n, "Connections") {
            // every track is listed from both of its ends
            let j = int(to, "To") as usize;
            let Some(b) = keys.get(j).copied().flatten().map(node) else {
                continue;
            };
            let Some(edge) = get(to, "EdgeData").filter(|_| i < j && a.dim == b.dim) else {
                continue;
            };
            let id = get(edge, "Material").and_then(NbtTag::as_str);
            let id = id.unwrap_or("create:andesite");
            let mat = mats.iter().position(|m| m == id).unwrap_or_else(|| {
                mats.push(id.to_string());
                mats.len() - 1
            });
            let net = nets.entry(a.dim).or_default();
            match turn(edge) {
                Some(points) => {
                    put(&mut net.turns, points.as_flattened());
                    let _ = write!(net.turns, "{mat},");
                }
                None => {
                    put(&mut net.straight, &a.at);
                    put(&mut net.straight, &b.at);
                    let _ = write!(net.straight, "{mat},");
                }
            }
        }
    }

    let points = get(graph, "Points");
    let sorted = |kind: &str| {
        let mut l: Vec<&NbtTag> = points.map_or(&[][..], |p| list(p, kind)).iter().collect();
        l.sort_by_key(|p| uuid(p));
        l
    };
    for station in sorted("create:station") {
        let Some(s) = spot(station, nodes, &keys, &index) else {
            continue;
        };
        let name = get(station, "Name").and_then(NbtTag::as_str).unwrap_or("");
        let name: String = name.trim().chars().take(80).collect();
        let out = &mut nets.entry(s.dim).or_default().stations;
        let _ = write!(out, "{},", serde_json::json!(name));
        put(out, &s.at);
    }
    for signal in sorted("create:signal") {
        let (Some(s), Some(id)) = (spot(signal, nodes, &keys, &index), uuid(signal)) else {
            continue;
        };
        // the first side is for trains from the first end to the second
        for (side, way) in [(1, 1.0), (2, -1.0)] {
            if list(signal, &format!("Tiles{side}")).is_empty() {
                continue; // trains just drive past from there
            }
            let out = &mut nets.entry(s.dim).or_default().signals;
            let _ = write!(out, "\"{}\",", signal_key(id[3], side == 1));
            put(out, &s.at);
            put(out, &s.way.map(|n| (n * way * 100.0).round() / 100.0));
            let kind = get(signal, &format!("Type{side}")).and_then(NbtTag::as_str);
            let cross = kind.is_some_and(|k| k.eq_ignore_ascii_case("CROSS_SIGNAL"));
            let _ = write!(out, "{},", cross as u8);
        }
    }
    nets
}

/// A short name for one side of a signal, from the last 29 bits of its id.
/// The live colours use the same.
fn signal_key(id: u32, first: bool) -> String {
    let n = id << 1 | first as u32;
    (0..5)
        .map(|i| KEY_CHARS[(n >> (i * 6) & 63) as usize] as char)
        .collect()
}

struct Spot {
    at: V3,
    way: [f64; 2],
    dim: i32,
}

/// Where on its track a station or signal is; `None` when that track is gone or is a portal.
fn spot(
    point: &NbtTag,
    nodes: &[NbtTag],
    keys: &[Option<NodeKey>],
    index: &HashMap<NodeKey, usize>,
) -> Option<Spot> {
    let [from, to] = list(point, "Edge") else {
        return None;
    };
    let i = *index.get(&node_key(from)?)?;
    let j = *index.get(&node_key(to)?)?;
    let (a, b) = (node(keys[i]?), node(keys[j]?));
    if a.dim != b.dim {
        return None;
    }
    let way = list(&nodes[i], "Connections")
        .iter()
        .find(|c| int(c, "To") == j as i32)?;
    let curve = turn(get(way, "EdgeData")?);
    let p = get(point, "Position").and_then(NbtTag::as_f64);
    let p = p.unwrap_or(0.0);
    let [q, r] = [p - 0.25, p + 0.25].map(|p| along(a.at, b.at, &curve, p));
    let (x, z) = (r[0] - q[0], r[2] - q[2]);
    let l = x.hypot(z).max(1e-6);
    Some(Spot {
        at: along(a.at, b.at, &curve, p),
        way: [x / l, z / l],
        dim: a.dim,
    })
}

/// The four points of the curve, or `None` for a straight piece.
fn turn(edge: &NbtTag) -> Option<[V3; 4]> {
    let pair = |name| {
        let l = list(edge, name);
        Some([vec3(l.first()?)?, vec3(l.get(1)?)?])
    };
    let [a, b] = pair("Starts")?;
    let [u, v] = pair("Axes")?.map(unit);
    let h = handle(a, b, u, v);
    let step = |p: V3, d: V3| [0, 1, 2].map(|i| p[i] + d[i] * h);
    Some([a, step(a, u), step(b, v), b])
}

/// How far the handles reach, like Create's own curves.
fn handle(a: V3, b: V3, u: V3, v: V3) -> f64 {
    let third = distance(a, b) / 3.0;
    let mut angle = ((-v[2]).atan2(-v[0]) - u[2].atan2(u[0]) + TAU) % TAU;
    if (TAU - angle).abs() < angle.abs() {
        angle = TAU - angle;
    }
    let (left, right) = ([-u[2], 0.0, u[0]], [-v[2], 0.0, v[0]]);
    if angle.abs() < 1e-5 {
        // both ends point the same way: an S shape
        if let Some(x) = meet(a, b, u, right) {
            let (min, max) = (x[0].abs().min(x[1].abs()), x[0].abs().max(x[1].abs()));
            if min > 1.2 && max / min > 1.0 && max / min < 3.0 {
                return max - min;
            }
        }
        return third;
    }
    let Some(x) = meet(a, b, left, right) else {
        return third;
    };
    let h = x[1].abs() * 4.0 / 3.0 * (angle / 4.0).tan();
    if h.abs() < 1e-5 {
        1.0
    } else {
        h
    }
}

/// How far along both lines they meet, seen from above. The order of the steps is
/// Create's too, because some curves are right on the edge between two shapes.
fn meet(p: V3, q: V3, r: V3, s: V3) -> Option<[f64; 2]> {
    let by = r[0] * s[2] - r[2] * s[0];
    if by.abs() < 1e-5 {
        return None;
    }
    let (x, z, f) = (q[0] - p[0], q[2] - p[2], 1.0 / by);
    Some([
        x * (s[2] * f) - z * (s[0] * f),
        x * (r[2] * f) - z * (r[0] * f),
    ])
}

fn along(a: V3, b: V3, curve: &Option<[V3; 4]>, at: f64) -> V3 {
    let Some(c) = curve else {
        let f = (at / distance(a, b).max(0.01)).clamp(0.0, 1.0);
        return [0, 1, 2].map(|i| a[i] + (b[i] - a[i]) * f);
    };
    let points: Vec<V3> = (0..=16).map(|i| bezier(c, i as f64 / 16.0)).collect();
    let length: f64 = points.windows(2).map(|w| distance(w[0], w[1])).sum();
    bezier(c, (at / length.max(0.01)).clamp(0.0, 1.0))
}

fn bezier(c: &[V3; 4], f: f64) -> V3 {
    let g = 1.0 - f;
    let w = [g * g * g, 3.0 * g * g * f, 3.0 * g * f * f, f * f * f];
    [0, 1, 2].map(|k| (0..4).map(|i| w[i] * c[i][k]).sum())
}

fn distance(a: V3, b: V3) -> f64 {
    ((a[0] - b[0]).powi(2) + (a[1] - b[1]).powi(2) + (a[2] - b[2]).powi(2)).sqrt()
}

fn unit(v: V3) -> V3 {
    let l = distance(v, [0.0; 3]);
    if l < 1e-4 {
        [0.0; 3]
    } else {
        v.map(|n| n / l)
    }
}

fn node_key(t: &NbtTag) -> Option<NodeKey> {
    let p = get(t, "Pos")?.as_int_array()?;
    Some((p.try_into().ok()?, int(t, "YO"), int(t, "D")))
}

fn node((p, up, dim): NodeKey) -> Node {
    let [x, y, z] = p.map(|n| f64::from(n) / 2.0);
    Node {
        at: [x, y + f64::from(up) / 16.0, z],
        dim,
    }
}

fn vec3(t: &NbtTag) -> Option<V3> {
    let [x, y, z] = list(t, "V") else { return None };
    Some([x.as_f64()?, y.as_f64()?, z.as_f64()?])
}

fn uuid(t: &NbtTag) -> Option<[u32; 4]> {
    let id: [i32; 4] = get(t, "Id")?.as_int_array()?.try_into().ok()?;
    Some(id.map(|n| n as u32))
}

fn get<'a>(t: &'a NbtTag, key: &str) -> Option<&'a NbtTag> {
    let c: &Compound = t.as_compound()?;
    c.get(key)
}

fn list<'a>(t: &'a NbtTag, key: &str) -> &'a [NbtTag] {
    get(t, key).and_then(NbtTag::as_list).unwrap_or(&[])
}

fn int(t: &NbtTag, key: &str) -> i32 {
    get(t, key).and_then(NbtTag::as_i32).unwrap_or(0)
}

/// Numbers with at most three decimals, each followed by a comma.
fn put(out: &mut String, values: &[f64]) {
    for v in values {
        let n = (v * 1000.0 + 0.5).floor() / 1000.0;
        let _ = write!(out, "{},", if n == 0.0 { 0.0 } else { n });
    }
}

fn cut(s: &str) -> &str {
    s.strip_suffix(',').unwrap_or(s)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quarter_turn_is_a_circle() {
        // from (0,0) going east to (10,10) arriving from the north: radius 10
        let (a, b) = ([0.0; 3], [10.0, 0.0, 10.0]);
        let (u, v) = ([1.0, 0.0, 0.0], [0.0, 0.0, -1.0]);
        let h = handle(a, b, u, v);
        assert!((h - 5.5228).abs() < 1e-3, "{h}");
        let c = Some([a, [h, 0.0, 0.0], [10.0, 0.0, 10.0 - h], b]);
        let m = along(a, b, &c, 7.854);
        assert!((distance(m, [0.0, 0.0, 10.0]) - 10.0).abs() < 0.01);
    }

    #[test]
    fn numbers_and_keys_are_short() {
        let mut s = String::new();
        put(&mut s, &[1.0, -2.5, 0.1234, -0.0001]);
        assert_eq!(cut(&s), "1,-2.5,0.123,0");
        assert_eq!(signal_key(0, true), "BAAAA");
        assert_eq!(signal_key(32, false), "ABAAA");
    }

    #[test]
    fn skipped_entries_are_gone() {
        // {Trains: [{a: "xy", b: [1, 2], c: [I; 7]}], n: 5b}
        let mut d = vec![10, 0, 0, 9, 0, 6];
        d.extend(b"Trains\x0a\0\0\0\x01");
        d.extend(b"\x08\0\x01a\0\x02xy\x09\0\x01b\x02\0\0\0\x02\0\x01\0\x02");
        d.extend(b"\x0b\0\x01c\0\0\0\x01\0\0\0\x07\0");
        d.extend(b"\x01\0\x01n\x05\0");
        let (_, root) = parse_nbt_without(&d, "Trains").unwrap();
        assert_eq!(root.as_compound().unwrap().len(), 1);
        assert_eq!(int(&root, "n"), 5);
    }

    #[test]
    fn broken_files_are_errors() {
        assert!(read_tracks(b"nope").is_err());
    }

    /// `KRYEIT_MAPPER_TEST_TRACKS=create_tracks.dat cargo test -- --ignored real_track_file`
    #[test]
    #[ignore]
    fn real_track_file() {
        let Some(path) = std::env::var_os("KRYEIT_MAPPER_TEST_TRACKS") else {
            return;
        };
        let start = std::time::Instant::now();
        let out = read_tracks(&std::fs::read(path).unwrap()).unwrap();
        println!("read in {:?}", start.elapsed());
        for (dim, text) in DIMS.iter().zip(&out) {
            let j: serde_json::Value = serde_json::from_str(text).unwrap();
            println!(
                "{dim}: {} nets, {} bytes",
                j["nets"].as_array().unwrap().len(),
                text.len()
            );
            if let Some(dir) = std::env::var_os("KRYEIT_MAPPER_TEST_TRACKS_OUT") {
                std::fs::write(std::path::Path::new(&dir).join(format!("{dim}.json")), text)
                    .unwrap();
            }
        }
    }
}
