//! Claims, teleposts and the world border from BlueMap's live `markers.json`.
//!
//! BlueMap gives GriefDefender's claims as popup HTML of a few megabytes. This turns
//! them into small typed records: who owns it, who is trusted and the box it covers.

use serde_json::{json, Map, Value};
use std::collections::HashMap;

const TRUST: [&str; 5] = ["Manager", "Builder", "Container", "Resident", "Access"];
const FAR: f64 = 3.0e7;

/// `{"areas":[{k,b,name,owner,seen,trust,plot}],"posts":[{name,p,owner,open}],"border":[[x,y,z]]|null}`
pub fn read_claims(markers: &Value) -> Value {
    let empty = Map::new();
    let sets = markers.as_object().unwrap_or(&empty);
    let of = |set: &Value| -> Vec<Value> {
        let m = set.get("markers").and_then(Value::as_object);
        m.map(|m| m.values().cloned().collect()).unwrap_or_default()
    };

    // the server sometimes gives only the number of a player, but another claim has the name
    let mut names = HashMap::new();
    for m in sets.values().flat_map(of) {
        let d = m["detail"].as_str().unwrap_or("");
        let (id, name) = (value(d, "OwnerUUID"), value(d, "Owner"));
        if is_uuid(&id) && !name.is_empty() && !is_uuid(&name) {
            names.insert(id.to_lowercase(), short(&name, 40));
        }
    }

    let (mut areas, mut posts, mut border) = (Vec::new(), Vec::new(), Value::Null);
    for (id, set) in sets {
        for m in of(set) {
            match id.as_str() {
                "teleposts" => posts.push(post(&m, &names)),
                "world-border" => border = line(&m["line"]).unwrap_or(border),
                _ => areas.extend(area(id, &m, &names)),
            }
        }
    }
    json!({ "areas": areas, "posts": posts, "border": border })
}

fn post(m: &Value, names: &HashMap<String, String>) -> Value {
    let d = m["detail"].as_str().unwrap_or("");
    json!({
        "name": short(&plain(m["label"].as_str().unwrap_or("Post")), 60),
        "p": m["position"],
        "owner": field(d, "Owner", names),
        "open": field(d, "Status", names),
    })
}

fn line(l: &Value) -> Option<Value> {
    let points: Vec<[f64; 3]> = l
        .as_array()?
        .iter()
        .take(200)
        .map(|p| Some([number(&p["x"])?, number(&p["y"])?, number(&p["z"])?]))
        .collect::<Option<_>>()?;
    (points.len() > 1).then(|| json!(points))
}

fn area(set: &str, m: &Value, names: &HashMap<String, String>) -> Option<Value> {
    let mut kind = match set.strip_prefix("griefdefender-marker-")? {
        "town" | "plot" => "towns",
        "basic" => "claims",
        "admin" => "admin",
        "subdivision" => "subs",
        _ => return None,
    };
    let shape = m["shape"].as_array().filter(|s| s.len() > 2)?;
    let range = |axis: &str| {
        shape.iter().try_fold((f64::MAX, f64::MIN), |(lo, hi), p| {
            let n = number(&p[axis])?;
            Some((lo.min(n), hi.max(n)))
        })
    };
    let (x, z) = (range("x")?, range("z")?);
    let (low, high) = (number(&m["shapeMinY"])?, number(&m["shapeMaxY"])?);

    let d = m["detail"].as_str().unwrap_or("");
    let mut name = field(d, "Name", names);
    if name.is_empty() && !d.contains("Name: ") {
        let title = d.split("bold;\">").nth(1).and_then(|t| t.split('<').next());
        name = plain(title.unwrap_or(""));
    }
    if ["none", "unnamed"].contains(&name.to_lowercase().as_str()) {
        name.clear();
    }
    if kind == "admin" && name.contains("REGEN") {
        (kind, name) = ("regen", "Regen region".to_string());
    }
    let trust = TRUST.map(|k| {
        let mut l: Vec<String> = Vec::new();
        for who in value(d, &format!("{k} Trust")).split(',') {
            let who = short(&known(who.trim(), names), 40);
            if !who.is_empty() && !l.contains(&who) {
                l.push(who);
            }
        }
        l
    });
    Some(json!({
        "k": kind,
        "b": [x.0, low, z.0, x.1 + 1.0, high + 1.0, z.1 + 1.0],
        "name": short(&name, 60),
        "owner": field(d, "Owner", names),
        "seen": day(&field(d, "Last Seen", names)),
        "trust": trust,
        "plot": set.ends_with("plot"),
    }))
}

fn number(v: &Value) -> Option<f64> {
    v.as_f64().filter(|n| n.abs() < FAR * 1.04)
}

/// The text after `key: <tag>` without its HTML and colour codes.
fn value(detail: &str, key: &str) -> String {
    let start = format!("{key}: <");
    let found = detail.match_indices(&start).find_map(|(i, _)| {
        let rest = &detail[i + start.len()..];
        let rest = &rest[rest.find('>')? + 1..];
        Some(&rest[..rest.find('<')?])
    });
    found.map(plain).unwrap_or_default()
}

/// Like [`value`], with the name of a player instead of the number, or nothing if it isn't known.
fn field(detail: &str, key: &str, names: &HashMap<String, String>) -> String {
    let v = known(&value(detail, key), names);
    if is_uuid(&v) {
        String::new()
    } else {
        short(&v, 300)
    }
}

fn known(who: &str, names: &HashMap<String, String>) -> String {
    let name = names.get(&who.to_lowercase());
    name.cloned().unwrap_or_else(|| who.to_string())
}

fn plain(s: &str) -> String {
    let s = s
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "’")
        .replace("&amp;", "&");
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        let code =
            |n: &char| matches!(n.to_ascii_lowercase(), '0'..='9' | 'a'..='f' | 'k'..='o' | 'r');
        if matches!(c, '&' | '§') && chars.peek().is_some_and(code) {
            chars.next();
        } else {
            out.push(c);
        }
    }
    out.trim().to_string()
}

fn short(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

fn is_uuid(s: &str) -> bool {
    s.len() == 36
        && s.char_indices().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => c == '-',
            _ => c.is_ascii_hexdigit(),
        })
}

/// `Thu Jan 01 08:00:00 UTC 2027` → `1 Jan 2027`
fn day(s: &str) -> String {
    let p: Vec<&str> = s.split_whitespace().collect();
    match p[..] {
        [_, month, day, .., year] if p.len() > 4 && year.len() == 4 => {
            format!("{} {month} {year}", day.trim_start_matches('0'))
        }
        _ => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_claims_posts_and_border() {
        let id = "01234567-89ab-cdef-0123-456789abcdef";
        let square = json!([{"x":0,"z":0},{"x":15,"z":0},{"x":15,"z":31},{"x":0,"z":31}]);
        let out = read_claims(&json!({
            "griefdefender-marker-basic": {"markers": {
                "a": {"shape": square, "shapeMinY": -64, "shapeMaxY": 319, "detail": format!(
                    "Name: <b>&amp;aBase &lt;1&gt;</b> Owner: <i>Alex</i> OwnerUUID: <i>{id}</i> \
                     Last Seen: <i>Fri Jan 01 08:00:00 UTC 2027</i> Builder Trust: <i>{id}, Steve, Steve</i>")},
                "b": {"shape": square, "shapeMinY": 0, "shapeMaxY": 9, "detail": format!("Owner: <i>{id}</i>")},
                "broken": {"shape": [], "detail": ""}
            }},
            "griefdefender-marker-admin": {"markers": {
                "c": {"shape": square, "shapeMinY": 0, "shapeMaxY": 9, "detail": "Name: <i>REGEN-1</i>"}}},
            "teleposts": {"markers": {"p": {"label": "§6Spawn", "position": {"x":1,"y":2,"z":3}}}},
            "world-border": {"markers": {"w": {"line": [{"x":0,"y":0,"z":0},{"x":9,"y":0,"z":0}]}}},
            "something-else": {"markers": {"x": {"shape": square}}}
        }));
        let areas = out["areas"].as_array().unwrap();
        assert_eq!(areas.len(), 3);
        let a = areas.iter().find(|a| a["name"] == "Base <1>").unwrap();
        assert_eq!(a["b"], json!([0.0, -64.0, 0.0, 16.0, 320.0, 32.0]));
        assert_eq!(a["seen"], "1 Jan 2027");
        assert_eq!(a["trust"][1], json!(["Alex", "Steve"]));
        assert!(areas
            .iter()
            .any(|a| a["k"] == "regen" && a["name"] == "Regen region"));
        assert!(areas
            .iter()
            .any(|a| a["name"] == "" && a["owner"] == "Alex"));
        assert_eq!(out["posts"][0]["name"], "Spawn");
        assert_eq!(out["border"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn nothing_is_fine() {
        assert_eq!(read_claims(&Value::Null)["areas"], json!([]));
    }
}
