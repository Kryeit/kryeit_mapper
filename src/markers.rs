use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Number, Value};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum HoconError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("HOCON syntax error at line {line}, col {col}: {msg}")]
    Syntax {
        line: usize,
        col: usize,
        msg: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldBounds {
    pub min_x: i32,
    pub max_x: i32,
    pub min_z: i32,
    pub max_z: i32,
}

impl Default for WorldBounds {
    fn default() -> Self {
        Self {
            min_x: -25500,
            max_x: 25500,
            min_z: -25500,
            max_z: 25500,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldConf {
    pub name: String,
    pub dimension: String,
    pub sky_color: String,
    pub void_color: String,
    pub ambient_light: f64,
    pub remove_caves_below_y: i32,
    pub cave_detection_ocean_floor: i32,
    pub cave_detection_uses_block_light: bool,
    pub bounds: WorldBounds,
    pub marker_sets: BTreeMap<String, Value>,
    pub marker_set_count: usize,
    pub marker_count: usize,
}

impl Default for WorldConf {
    fn default() -> Self {
        Self {
            name: "world (overworld)".to_string(),
            dimension: "minecraft:overworld".to_string(),
            sky_color: "#7dabff".to_string(),
            void_color: "#000000".to_string(),
            ambient_light: 0.1,
            remove_caves_below_y: 55,
            cave_detection_ocean_floor: -5,
            cave_detection_uses_block_light: false,
            bounds: WorldBounds::default(),
            marker_sets: BTreeMap::new(),
            marker_set_count: 0,
            marker_count: 0,
        }
    }
}

impl WorldConf {
    pub fn load_file(path: &Path) -> Result<Self, HoconError> {
        let content = fs::read_to_string(path)?;
        Self::parse_hocon_str(&content)
    }

    pub fn parse_hocon_str(input: &str) -> Result<Self, HoconError> {
        let val = parse_hocon(input)?;
        let Some(root) = val.as_object() else {
            return Ok(Self::default());
        };

        let mut conf = Self::default();
        if let Some(s) = root.get("name").and_then(|v| v.as_str()) {
            conf.name = s.to_string();
        }
        if let Some(s) = root.get("dimension").and_then(|v| v.as_str()) {
            conf.dimension = s.to_string();
        }
        if let Some(s) = root.get("sky-color").and_then(|v| v.as_str()) {
            conf.sky_color = s.to_string();
        }
        if let Some(s) = root.get("void-color").and_then(|v| v.as_str()) {
            conf.void_color = s.to_string();
        }
        if let Some(n) = root.get("ambient-light").and_then(|v| v.as_f64()) {
            conf.ambient_light = n;
        }
        if let Some(n) = root.get("remove-caves-below-y").and_then(|v| v.as_i64()) {
            conf.remove_caves_below_y = n as i32;
        }
        if let Some(n) = root
            .get("cave-detection-ocean-floor")
            .and_then(|v| v.as_i64())
        {
            conf.cave_detection_ocean_floor = n as i32;
        }
        if let Some(b) = root
            .get("cave-detection-uses-block-light")
            .and_then(|v| v.as_bool())
        {
            conf.cave_detection_uses_block_light = b;
        }
        if let Some(n) = root.get("min-x").and_then(|v| v.as_i64()) {
            conf.bounds.min_x = n as i32;
        }
        if let Some(n) = root.get("max-x").and_then(|v| v.as_i64()) {
            conf.bounds.max_x = n as i32;
        }
        if let Some(n) = root.get("min-z").and_then(|v| v.as_i64()) {
            conf.bounds.min_z = n as i32;
        }
        if let Some(n) = root.get("max-z").and_then(|v| v.as_i64()) {
            conf.bounds.max_z = n as i32;
        }

        if let Some(sets_obj) = root.get("marker-sets").and_then(|v| v.as_object()) {
            for (set_id, set_val) in sets_obj {
                let converted_set = convert_marker_set(set_id, set_val);
                let count = converted_set
                    .get("markers")
                    .and_then(|m| m.as_object())
                    .map(|m| m.len())
                    .unwrap_or(0);
                conf.marker_count += count;
                conf.marker_sets.insert(set_id.clone(), converted_set);
            }
            conf.marker_set_count = conf.marker_sets.len();
        }

        Ok(conf)
    }

    pub fn markers_json(&self) -> Value {
        let mut map = Map::new();
        for (k, v) in &self.marker_sets {
            map.insert(k.clone(), v.clone());
        }
        Value::Object(map)
    }
}

fn kebab_to_camel(key: &str) -> String {
    let mut out = String::with_capacity(key.len());
    let mut upper_next = false;
    for ch in key.chars() {
        if ch == '-' {
            upper_next = true;
        } else if upper_next {
            for uc in ch.to_uppercase() {
                out.push(uc);
            }
            upper_next = false;
        } else {
            out.push(ch);
        }
    }
    out
}

fn convert_keys_camel_recursive(val: &Value) -> Value {
    match val {
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, v) in map {
                out.insert(kebab_to_camel(k), convert_keys_camel_recursive(v));
            }
            Value::Object(out)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(convert_keys_camel_recursive).collect()),
        other => other.clone(),
    }
}

fn convert_marker_set(set_id: &str, raw: &Value) -> Value {
    let mut out = Map::new();
    let Some(obj) = raw.as_object() else {
        out.insert("label".into(), Value::String(set_id.to_string()));
        out.insert("toggleable".into(), Value::Bool(true));
        out.insert("defaultHidden".into(), Value::Bool(false));
        out.insert("sorting".into(), Value::Number(Number::from(0)));
        out.insert("markers".into(), Value::Object(Map::new()));
        return Value::Object(out);
    };

    let label = obj
        .get("label")
        .and_then(|v| v.as_str())
        .unwrap_or(set_id)
        .to_string();
    let toggleable = obj
        .get("toggleable")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let default_hidden = obj
        .get("default-hidden")
        .or_else(|| obj.get("defaultHidden"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let sorting = obj
        .get("sorting")
        .cloned()
        .unwrap_or_else(|| Value::Number(Number::from(0)));

    let mut markers_map = Map::new();
    if let Some(raw_markers) = obj.get("markers").and_then(|v| v.as_object()) {
        for (marker_id, marker_val) in raw_markers {
            markers_map.insert(marker_id.clone(), convert_keys_camel_recursive(marker_val));
        }
    }

    out.insert("label".into(), Value::String(label));
    out.insert("toggleable".into(), Value::Bool(toggleable));
    out.insert("defaultHidden".into(), Value::Bool(default_hidden));
    out.insert("sorting".into(), sorting);
    out.insert("markers".into(), Value::Object(markers_map));

    // Preserve any extra set-level fields
    for (k, v) in obj {
        if !matches!(
            k.as_str(),
            "label" | "toggleable" | "default-hidden" | "defaultHidden" | "sorting" | "markers"
        ) {
            out.insert(kebab_to_camel(k), convert_keys_camel_recursive(v));
        }
    }

    Value::Object(out)
}

/// Clean original recursive-descent HOCON parser supporting:
/// - `#` and `//` line comments
/// - Root object with or without outer `{}`
/// - Quoted keys/strings with `\uXXXX` (including surrogate pairs) & standard escapes
/// - Triple-quoted `"""..."""` strings
/// - Unquoted keys & unquoted values
/// - Optional commas between entries/elements
/// - Optional `:` or `=` before `{ ... }`
/// - Nested objects, arrays, booleans, `null`, integers, floats
pub fn parse_hocon(input: &str) -> Result<Value, HoconError> {
    let mut parser = HoconParser::new(input);
    parser.skip_ws_and_comments();
    if parser.is_eof() {
        return Ok(Value::Object(Map::new()));
    }
    let val = if parser.peek_byte() == Some(b'{') {
        parser.parse_object(true)?
    } else {
        parser.parse_object(false)?
    };
    parser.skip_ws_and_comments();
    if !parser.is_eof() {
        return Err(parser.err("unexpected trailing tokens after root object"));
    }
    Ok(val)
}

struct HoconParser<'a> {
    src: &'a str,
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> HoconParser<'a> {
    fn new(src: &'a str) -> Self {
        Self {
            src,
            bytes: src.as_bytes(),
            pos: 0,
        }
    }

    #[inline]
    fn is_eof(&self) -> bool {
        self.pos >= self.bytes.len()
    }

    #[inline]
    fn peek_byte(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    #[inline]
    fn starts_with(&self, pat: &str) -> bool {
        self.src[self.pos..].starts_with(pat)
    }

    fn err(&self, msg: impl Into<String>) -> HoconError {
        let prefix = &self.src[..self.pos.min(self.src.len())];
        let line = prefix.bytes().filter(|&b| b == b'\n').count() + 1;
        let col = prefix
            .rfind('\n')
            .map(|idx| prefix.len() - idx)
            .unwrap_or(prefix.len() + 1);
        HoconError::Syntax {
            line,
            col,
            msg: msg.into(),
        }
    }

    fn skip_ws_and_comments(&mut self) {
        loop {
            while let Some(b) = self.peek_byte() {
                if b.is_ascii_whitespace() {
                    self.pos += 1;
                } else {
                    break;
                }
            }
            if self.peek_byte() == Some(b'#') || self.starts_with("//") {
                while let Some(b) = self.peek_byte() {
                    self.pos += 1;
                    if b == b'\n' {
                        break;
                    }
                }
            } else {
                break;
            }
        }
    }

    fn parse_object(&mut self, braced: bool) -> Result<Value, HoconError> {
        if braced {
            if self.peek_byte() != Some(b'{') {
                return Err(self.err("expected '{'"));
            }
            self.pos += 1;
        }
        let mut map = Map::new();
        loop {
            self.skip_ws_and_comments();
            if braced {
                if self.peek_byte() == Some(b'}') {
                    self.pos += 1;
                    break;
                }
                if self.is_eof() {
                    return Err(self.err("unclosed '{' in object"));
                }
            } else if self.is_eof() {
                break;
            }

            if self.peek_byte() == Some(b',') {
                self.pos += 1;
                continue;
            }

            let key = self.parse_key()?;
            self.skip_ws_and_comments();

            let val = match self.peek_byte() {
                Some(b':') | Some(b'=') => {
                    self.pos += 1;
                    self.skip_ws_and_comments();
                    self.parse_value(false)?
                }
                Some(b'{') => self.parse_object(true)?,
                _ => {
                    return Err(self.err(format!("expected ':' or '=' or '{{' after key '{key}'")));
                }
            };

            insert_merged(&mut map, key, val);

            self.skip_ws_and_comments();
            if self.peek_byte() == Some(b',') {
                self.pos += 1;
            }
        }
        Ok(Value::Object(map))
    }

    fn parse_array(&mut self) -> Result<Value, HoconError> {
        if self.peek_byte() != Some(b'[') {
            return Err(self.err("expected '['"));
        }
        self.pos += 1;
        let mut arr = Vec::new();
        loop {
            self.skip_ws_and_comments();
            if self.peek_byte() == Some(b']') {
                self.pos += 1;
                break;
            }
            if self.is_eof() {
                return Err(self.err("unclosed '[' in array"));
            }
            if self.peek_byte() == Some(b',') {
                self.pos += 1;
                continue;
            }
            arr.push(self.parse_value(true)?);
            self.skip_ws_and_comments();
            if self.peek_byte() == Some(b',') {
                self.pos += 1;
            }
        }
        Ok(Value::Array(arr))
    }

    fn parse_key(&mut self) -> Result<String, HoconError> {
        if self.starts_with("\"\"\"") {
            self.parse_triple_quoted_string()
        } else if self.peek_byte() == Some(b'"') {
            self.parse_quoted_string()
        } else {
            let start = self.pos;
            while let Some(b) = self.peek_byte() {
                if b.is_ascii_whitespace()
                    || matches!(
                        b,
                        b':' | b'=' | b'{' | b'}' | b'[' | b']' | b',' | b'#' | b'"'
                    )
                {
                    break;
                }
                if self.starts_with("//") {
                    break;
                }
                self.pos += 1;
            }
            if self.pos == start {
                return Err(self.err("expected object key"));
            }
            Ok(self.src[start..self.pos].to_string())
        }
    }

    fn parse_value(&mut self, stop_unquoted_on_ws: bool) -> Result<Value, HoconError> {
        self.skip_ws_and_comments();
        match self.peek_byte() {
            Some(b'{') => self.parse_object(true),
            Some(b'[') => self.parse_array(),
            Some(b'"') => {
                if self.starts_with("\"\"\"") {
                    Ok(Value::String(self.parse_triple_quoted_string()?))
                } else {
                    Ok(Value::String(self.parse_quoted_string()?))
                }
            }
            Some(_) => self.parse_scalar_or_unquoted(stop_unquoted_on_ws),
            None => Err(self.err("unexpected end of input while parsing value")),
        }
    }

    fn parse_triple_quoted_string(&mut self) -> Result<String, HoconError> {
        self.pos += 3; // skip opening """
        let start = self.pos;
        while !self.is_eof() {
            if self.starts_with("\"\"\"") {
                // Consume extra quotes if > 3 consecutive at end
                let end = self.pos;
                self.pos += 3;
                return Ok(self.src[start..end].to_string());
            }
            let ch = self.src[self.pos..].chars().next().unwrap();
            self.pos += ch.len_utf8();
        }
        Err(self.err("unterminated triple-quoted string"))
    }

    fn parse_quoted_string(&mut self) -> Result<String, HoconError> {
        if self.peek_byte() != Some(b'"') {
            return Err(self.err("expected '\"'"));
        }
        self.pos += 1;
        let mut out = String::new();
        while let Some(b) = self.peek_byte() {
            if b == b'"' {
                self.pos += 1;
                return Ok(out);
            }
            if b == b'\\' {
                self.pos += 1;
                let esc = self
                    .peek_byte()
                    .ok_or_else(|| self.err("unterminated escape in string"))?;
                self.pos += 1;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\u{0008}'),
                    b'f' => out.push('\u{000C}'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        let code = self.read_hex4()?;
                        if (0xD800..=0xDBFF).contains(&code) && self.starts_with("\\u") {
                            self.pos += 2;
                            let low = self.read_hex4()?;
                            if (0xDC00..=0xDFFF).contains(&low) {
                                let cp = 0x10000
                                    + (((code as u32 - 0xD800) << 10) | (low as u32 - 0xDC00));
                                if let Some(c) = char::from_u32(cp) {
                                    out.push(c);
                                    continue;
                                }
                            }
                            return Err(self.err("invalid UTF-16 surrogate pair in \\u escape"));
                        }
                        let ch = char::from_u32(code as u32)
                            .ok_or_else(|| self.err("invalid Unicode scalar in \\u escape"))?;
                        out.push(ch);
                    }
                    other => {
                        out.push(other as char);
                    }
                }
            } else {
                let ch = self.src[self.pos..].chars().next().unwrap();
                out.push(ch);
                self.pos += ch.len_utf8();
            }
        }
        Err(self.err("unterminated quoted string"))
    }

    fn read_hex4(&mut self) -> Result<u16, HoconError> {
        if self.pos + 4 > self.bytes.len() {
            return Err(self.err("incomplete \\uXXXX escape"));
        }
        let hex = &self.src[self.pos..self.pos + 4];
        self.pos += 4;
        u16::from_str_radix(hex, 16).map_err(|_| self.err(format!("invalid hex escape '{hex}'")))
    }

    fn parse_scalar_or_unquoted(&mut self, stop_on_ws: bool) -> Result<Value, HoconError> {
        let start = self.pos;
        while let Some(b) = self.peek_byte() {
            if b == b'\n'
                || b == b'\r'
                || (stop_on_ws && b.is_ascii_whitespace())
                || matches!(b, b',' | b'}' | b']' | b'#')
                || self.starts_with("//")
            {
                break;
            }
            self.pos += 1;
        }
        let raw = self.src[start..self.pos].trim();
        if raw.is_empty() {
            return Err(self.err("empty unquoted value"));
        }
        match raw {
            "true" => Ok(Value::Bool(true)),
            "false" => Ok(Value::Bool(false)),
            "null" => Ok(Value::Null),
            _ => {
                if let Ok(i) = raw.parse::<i64>() {
                    return Ok(Value::Number(Number::from(i)));
                }
                if let Ok(f) = raw.parse::<f64>() {
                    if let Some(num) = Number::from_f64(f) {
                        return Ok(Value::Number(num));
                    }
                }
                Ok(Value::String(raw.to_string()))
            }
        }
    }
}

fn insert_merged(map: &mut Map<String, Value>, key: String, val: Value) {
    match (map.get_mut(&key), val) {
        (Some(Value::Object(existing)), Value::Object(incoming)) => {
            for (k, v) in incoming {
                insert_merged(existing, k, v);
            }
        }
        (_, v) => {
            map.insert(key, v);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn test_hocon_syntax_features() {
        let sample = r#"
        # Hash comment
        // Slash comment
        name: "kryeit"
        ambient-light = 0.1
        remove-caves-below-y: 55
        enabled: true
        disabled: false
        nested {
          "Sk\uffe5l": {
            coords: [ -5000.0, 88.0 5000.0 ]
            tag: unquoted-token
          }
        }
        "#;

        let val = parse_hocon(sample).expect("parse synthetic HOCON");
        assert_eq!(val["name"], "kryeit");
        assert_eq!(val["ambient-light"], 0.1);
        assert_eq!(val["remove-caves-below-y"], 55);
        assert_eq!(val["enabled"], true);
        assert_eq!(val["disabled"], false);
        assert!(val["nested"].get("Sk\u{ffe5}l").is_some());
        assert_eq!(val["nested"]["Sk\u{ffe5}l"]["coords"][0], -5000.0);
        assert_eq!(val["nested"]["Sk\u{ffe5}l"]["coords"][2], 5000.0);
        assert_eq!(val["nested"]["Sk\u{ffe5}l"]["tag"], "unquoted-token");
    }

    #[test]
    #[ignore = "requires local KRYEIT_MAPPER_WORLD_CONF dataset"]
    fn test_parse_live_bluemap_world_conf_all_87_markers() {
        let Some(conf) = std::env::var_os("KRYEIT_MAPPER_WORLD_CONF") else {
            return;
        };
        let conf_path = PathBuf::from(conf);
        if !conf_path.exists() {
            return;
        }

        let conf = WorldConf::load_file(&conf_path).expect("load live_bluemap_world.conf");
        assert_eq!(conf.sky_color, "#7dabff");
        assert!((conf.ambient_light - 0.1).abs() < 1e-6);
        assert_eq!(conf.remove_caves_below_y, 55);
        assert_eq!(conf.cave_detection_ocean_floor, -5);
        assert!(!conf.cave_detection_uses_block_light);
        assert_eq!(conf.bounds.min_x, -25500);
        assert_eq!(conf.bounds.max_x, 25500);
        assert_eq!(conf.bounds.min_z, -25500);
        assert_eq!(conf.bounds.max_z, 25500);

        assert_eq!(conf.marker_set_count, 2);
        assert_eq!(conf.marker_count, 87);

        let wb_set = &conf.marker_sets["world-border"];
        assert_eq!(wb_set["label"], "World Border");
        assert_eq!(wb_set["defaultHidden"], false);
        assert_eq!(wb_set["markers"].as_object().unwrap().len(), 1);
        let wb_marker = &wb_set["markers"]["world-border"];
        assert_eq!(wb_marker["type"], "line");
        assert_eq!(wb_marker["lineWidth"], 4);
        assert_eq!(wb_marker["depthTest"], false);
        assert_eq!(wb_marker["line"].as_array().unwrap().len(), 5);

        let tp_set = &conf.marker_sets["teleposts"];
        assert_eq!(tp_set["label"], "Teleposts");
        assert_eq!(tp_set["markers"].as_object().unwrap().len(), 86);
        assert_eq!(tp_set["markers"]["Agua"]["position"]["y"], 66.0);
        assert_eq!(tp_set["markers"]["Agua"]["minDistance"], 0.0);
        assert!(tp_set["markers"].get("Sk\u{ffe5}l").is_some());
        assert_eq!(tp_set["markers"]["Sk\u{ffe5}l"]["label"], "Sk\u{ffe5}l");
    }
}
