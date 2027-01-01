use std::collections::{BTreeMap, HashMap};
use std::fs::File;
use std::io::Read;
use std::path::Path;

use flate2::read::{GzDecoder, ZlibDecoder};
use rayon::prelude::*;
use thiserror::Error;

pub const SECTION_MIN_Y: i8 = -4;
pub const SECTION_MAX_Y: i8 = 27;
pub const SECTIONS_COUNT: usize = 32;

#[derive(Debug, Error)]
pub enum NbtError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("unexpected end of NBT stream at offset {0}")]
    UnexpectedEof(usize),
    #[error("unknown NBT tag id {0} at offset {1}")]
    UnknownTag(u8, usize),
    #[error("invalid NBT length {0}")]
    InvalidLength(i32),
    #[error("invalid region file: {0}")]
    InvalidRegion(String),
    #[error("unsupported chunk compression type {0}")]
    UnsupportedCompression(u8),
}

#[derive(Debug, Clone, PartialEq)]
pub enum NbtTag {
    End,
    Byte(i8),
    Short(i16),
    Int(i32),
    Long(i64),
    Float(f32),
    Double(f64),
    ByteArray(Vec<u8>),
    String(String),
    List(Vec<NbtTag>),
    Compound(HashMap<String, NbtTag>),
    IntArray(Vec<i32>),
    LongArray(Vec<i64>),
}

impl NbtTag {
    pub fn as_compound(&self) -> Option<&HashMap<String, NbtTag>> {
        match self {
            NbtTag::Compound(map) => Some(map),
            _ => None,
        }
    }

    pub fn as_list(&self) -> Option<&[NbtTag]> {
        match self {
            NbtTag::List(list) => Some(list),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            NbtTag::String(s) => Some(s),
            _ => None,
        }
    }

    pub fn as_i8(&self) -> Option<i8> {
        match self {
            NbtTag::Byte(v) => Some(*v),
            _ => None,
        }
    }

    pub fn as_i32(&self) -> Option<i32> {
        match self {
            NbtTag::Int(v) => Some(*v),
            NbtTag::Short(v) => Some(*v as i32),
            NbtTag::Byte(v) => Some(*v as i32),
            _ => None,
        }
    }

    pub fn as_i64(&self) -> Option<i64> {
        match self {
            NbtTag::Long(v) => Some(*v),
            NbtTag::Int(v) => Some(*v as i64),
            _ => None,
        }
    }

    pub fn as_byte_array(&self) -> Option<&[u8]> {
        match self {
            NbtTag::ByteArray(b) => Some(b),
            _ => None,
        }
    }

    pub fn as_long_array(&self) -> Option<&[i64]> {
        match self {
            NbtTag::LongArray(arr) => Some(arr),
            _ => None,
        }
    }

    pub fn as_int_array(&self) -> Option<&[i32]> {
        match self {
            NbtTag::IntArray(arr) => Some(arr),
            _ => None,
        }
    }

    pub fn as_f64(&self) -> Option<f64> {
        match self {
            NbtTag::Double(v) => Some(*v),
            NbtTag::Float(v) => Some(*v as f64),
            _ => self.as_i32().map(f64::from),
        }
    }
}

struct NbtReader<'a> {
    data: &'a [u8],
    pos: usize,
    /// Entries with this name are passed over.
    skip: Option<&'a str>,
}

impl<'a> NbtReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self {
            data,
            pos: 0,
            skip: None,
        }
    }

    #[inline]
    fn read_u8(&mut self) -> Result<u8, NbtError> {
        let b = *self
            .data
            .get(self.pos)
            .ok_or(NbtError::UnexpectedEof(self.pos))?;
        self.pos += 1;
        Ok(b)
    }

    #[inline]
    fn read_bytes(&mut self, len: usize) -> Result<&'a [u8], NbtError> {
        let end = self
            .pos
            .checked_add(len)
            .ok_or(NbtError::UnexpectedEof(self.pos))?;
        if end > self.data.len() {
            return Err(NbtError::UnexpectedEof(self.pos));
        }
        let slice = &self.data[self.pos..end];
        self.pos = end;
        Ok(slice)
    }

    #[inline]
    fn read_i8(&mut self) -> Result<i8, NbtError> {
        Ok(self.read_u8()? as i8)
    }

    #[inline]
    fn read_i16(&mut self) -> Result<i16, NbtError> {
        let b = self.read_bytes(2)?;
        Ok(i16::from_be_bytes([b[0], b[1]]))
    }

    #[inline]
    fn read_u16(&mut self) -> Result<u16, NbtError> {
        let b = self.read_bytes(2)?;
        Ok(u16::from_be_bytes([b[0], b[1]]))
    }

    #[inline]
    fn read_i32(&mut self) -> Result<i32, NbtError> {
        let b = self.read_bytes(4)?;
        Ok(i32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    }

    #[inline]
    fn read_i64(&mut self) -> Result<i64, NbtError> {
        let b = self.read_bytes(8)?;
        Ok(i64::from_be_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ]))
    }

    #[inline]
    fn read_f32(&mut self) -> Result<f32, NbtError> {
        let b = self.read_bytes(4)?;
        Ok(f32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    }

    #[inline]
    fn read_f64(&mut self) -> Result<f64, NbtError> {
        let b = self.read_bytes(8)?;
        Ok(f64::from_be_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ]))
    }

    fn read_string(&mut self) -> Result<String, NbtError> {
        let len = self.read_u16()? as usize;
        let bytes = self.read_bytes(len)?;
        Ok(match std::str::from_utf8(bytes) {
            Ok(s) => s.to_owned(),
            Err(_) => String::from_utf8_lossy(bytes).into_owned(),
        })
    }

    fn skip_payload(&mut self, tag_id: u8) -> Result<(), NbtError> {
        let size = |tag| match tag {
            0 => Some(0),
            1 | 7 => Some(1),
            2 => Some(2),
            3 | 5 | 11 => Some(4),
            4 | 6 | 12 => Some(8),
            _ => None,
        };
        let (each, count) = match tag_id {
            7 | 11 | 12 => (size(tag_id), self.read_i32()?),
            8 => (Some(1), i32::from(self.read_u16()?)),
            9 => {
                let tag = self.read_u8()?;
                let count = self.read_i32()?;
                // only numbers all have the same size
                let each = size(tag).filter(|_| tag < 7);
                if each.is_none() {
                    for _ in 0..count {
                        self.skip_payload(tag)?;
                    }
                }
                (each.or(Some(0)), count)
            }
            10 => loop {
                let tag = self.read_u8()?;
                if tag == 0 {
                    return Ok(());
                }
                self.skip_payload(8)?;
                self.skip_payload(tag)?;
            },
            _ => (size(tag_id), 1),
        };
        let each: usize = each.ok_or(NbtError::UnknownTag(tag_id, self.pos))?;
        let count = usize::try_from(count).map_err(|_| NbtError::InvalidLength(count))?;
        self.read_bytes(each.saturating_mul(count))?;
        Ok(())
    }

    fn read_payload(&mut self, tag_id: u8) -> Result<NbtTag, NbtError> {
        match tag_id {
            0 => Ok(NbtTag::End),
            1 => Ok(NbtTag::Byte(self.read_i8()?)),
            2 => Ok(NbtTag::Short(self.read_i16()?)),
            3 => Ok(NbtTag::Int(self.read_i32()?)),
            4 => Ok(NbtTag::Long(self.read_i64()?)),
            5 => Ok(NbtTag::Float(self.read_f32()?)),
            6 => Ok(NbtTag::Double(self.read_f64()?)),
            7 => {
                let len = self.read_i32()?;
                if len < 0 {
                    return Err(NbtError::InvalidLength(len));
                }
                let bytes = self.read_bytes(len as usize)?;
                Ok(NbtTag::ByteArray(bytes.to_vec()))
            }
            8 => Ok(NbtTag::String(self.read_string()?)),
            9 => {
                let elem_tag = self.read_u8()?;
                let len = self.read_i32()?;
                if len < 0 {
                    return Err(NbtError::InvalidLength(len));
                }
                let count = len as usize;
                let mut list = Vec::with_capacity(count.min(1024));
                for _ in 0..count {
                    list.push(self.read_payload(elem_tag)?);
                }
                Ok(NbtTag::List(list))
            }
            10 => {
                let mut map = HashMap::new();
                loop {
                    let child_tag = self.read_u8()?;
                    if child_tag == 0 {
                        break;
                    }
                    let name = self.read_string()?;
                    if self.skip == Some(name.as_str()) {
                        self.skip_payload(child_tag)?;
                        continue;
                    }
                    let value = self.read_payload(child_tag)?;
                    map.insert(name, value);
                }
                Ok(NbtTag::Compound(map))
            }
            11 => {
                let len = self.read_i32()?;
                if len < 0 {
                    return Err(NbtError::InvalidLength(len));
                }
                let byte_len = (len as usize)
                    .checked_mul(4)
                    .ok_or(NbtError::InvalidLength(len))?;
                let bytes = self.read_bytes(byte_len)?;
                let mut ints = Vec::with_capacity(len as usize);
                for chunk in bytes.as_chunks::<4>().0 {
                    ints.push(i32::from_be_bytes(*chunk));
                }
                Ok(NbtTag::IntArray(ints))
            }
            12 => {
                let len = self.read_i32()?;
                if len < 0 {
                    return Err(NbtError::InvalidLength(len));
                }
                let byte_len = (len as usize)
                    .checked_mul(8)
                    .ok_or(NbtError::InvalidLength(len))?;
                let bytes = self.read_bytes(byte_len)?;
                let mut longs = Vec::with_capacity(len as usize);
                for chunk in bytes.as_chunks::<8>().0 {
                    longs.push(i64::from_be_bytes(*chunk));
                }
                Ok(NbtTag::LongArray(longs))
            }
            other => Err(NbtError::UnknownTag(other, self.pos.saturating_sub(1))),
        }
    }
}

/// Parse a standard named root NBT tag from uncompressed big-endian bytes.
pub fn parse_nbt(data: &[u8]) -> Result<(String, NbtTag), NbtError> {
    read_root(NbtReader::new(data))
}

/// Like [`parse_nbt`], but without the entries called `skip`, which are never kept in memory.
pub fn parse_nbt_without(data: &[u8], skip: &str) -> Result<(String, NbtTag), NbtError> {
    let mut reader = NbtReader::new(data);
    reader.skip = Some(skip);
    read_root(reader)
}

fn read_root(mut reader: NbtReader) -> Result<(String, NbtTag), NbtError> {
    let root_tag = reader.read_u8()?;
    if root_tag == 0 {
        return Ok((String::new(), NbtTag::End));
    }
    let name = reader.read_string()?;
    let value = reader.read_payload(root_tag)?;
    Ok((name, value))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CopycatOverride {
    pub x: i32,
    pub y: i32,
    pub z: i32,
    pub override_str: String,
}

#[derive(Debug, Clone)]
pub struct ChunkSection {
    pub y: i8,
    pub block_palette: Vec<String>,
    /// 4096 entries in YZX order: `(y_local << 8) | (z << 4) | x`
    pub block_indices: Vec<u16>,
    pub biome_palette: Vec<String>,
    /// 64 entries in `((by << 4) | (bz << 2) | bx)` order (`bx, by, bz in 0..4`)
    pub biome_indices: Vec<u8>,
    /// 2048 nibble bytes (4096 entries, low nibble for even idx, high nibble for odd idx)
    pub sky_light: Option<[u8; 2048]>,
}

#[derive(Debug, Clone)]
pub struct ChunkData {
    pub cx: usize,
    pub cz: usize,
    pub x_pos: i32,
    pub z_pos: i32,
    pub y_pos: i32,
    pub timestamp: i32,
    /// 256 world-Y heights from `Heightmaps.OCEAN_FLOOR` in `(z << 4) | x` order
    pub ocean_floor: Option<[i32; 256]>,
    /// Indexed by `sy = (section_y - SECTION_MIN_Y) as usize` for `section_y in -4..=27`
    pub sections: Vec<Option<ChunkSection>>,
    pub copycat_overrides: Vec<CopycatOverride>,
}

#[derive(Debug, Clone)]
pub struct RegionData {
    pub rx: i32,
    pub rz: i32,
    pub timestamps: [i32; 1024],
    pub chunks: Vec<Option<ChunkData>>,
}

/// Canonicalize a block state entry `{ Name, Properties? }` into `"ns:block"` or `"ns:block,k1=v1,k2=v2"`
/// with properties sorted lexicographically by key.
pub fn canonicalize_block_state(compound: &HashMap<String, NbtTag>) -> Option<String> {
    let name = compound.get("Name")?.as_str()?;
    let mut out = String::with_capacity(name.len() + 32);
    out.push_str(name);
    if let Some(props) = compound.get("Properties").and_then(|v| v.as_compound()) {
        if !props.is_empty() {
            let mut sorted: BTreeMap<&str, String> = BTreeMap::new();
            for (k, v) in props {
                let val_str = match v {
                    NbtTag::String(s) => s.clone(),
                    NbtTag::Byte(b) => b.to_string(),
                    NbtTag::Int(i) => i.to_string(),
                    NbtTag::Short(s) => s.to_string(),
                    NbtTag::Long(l) => l.to_string(),
                    _ => continue,
                };
                sorted.insert(k.as_str(), val_str);
            }
            for (k, v) in sorted {
                out.push(',');
                out.push_str(k);
                out.push('=');
                out.push_str(&v);
            }
        }
    }
    Some(out)
}

#[inline]
pub fn ceil_log2(n: usize) -> usize {
    if n <= 1 {
        0
    } else {
        (usize::BITS - (n - 1).leading_zeros()) as usize
    }
}

/// Unpack MC 1.16+ non-spanning `i64` bit-packed array.
pub fn unpack_non_spanning(data: &[i64], bits: usize, count: usize, max_val: usize) -> Vec<u16> {
    let mut out = vec![0u16; count];
    if bits == 0 || data.is_empty() {
        return out;
    }
    let per_long = 64 / bits;
    if per_long == 0 {
        return out;
    }
    let mask = if bits >= 64 {
        u64::MAX
    } else {
        (1u64 << bits) - 1
    };
    for (i, slot) in out.iter_mut().enumerate() {
        let long_idx = i / per_long;
        if long_idx >= data.len() {
            break;
        }
        let bit_off = (i % per_long) * bits;
        let v = ((data[long_idx] as u64 >> bit_off) & mask) as usize;
        *slot = if v < max_val { v as u16 } else { 0 };
    }
    out
}

fn parse_ocean_floor(heightmaps: &HashMap<String, NbtTag>, y_pos: i32) -> Option<[i32; 256]> {
    let longs = heightmaps.get("OCEAN_FLOOR")?.as_long_array()?;
    if longs.is_empty() {
        return None;
    }
    let unpacked = unpack_non_spanning(longs, 9, 256, 512);
    let mut out = [0i32; 256];
    let y_offset = y_pos * 16;
    for (i, v) in unpacked.into_iter().enumerate() {
        out[i] = (v as i32) + y_offset;
    }
    Some(out)
}

pub(crate) fn parse_copycat_override(be: &HashMap<String, NbtTag>) -> Option<CopycatOverride> {
    let x = be.get("x")?.as_i32()?;
    let y = be.get("y")?.as_i32()?;
    let z = be.get("z")?.as_i32()?;

    if let Some(mat_data) = be.get("material_data").and_then(|v| v.as_compound()) {
        let mut slots: BTreeMap<&str, String> = BTreeMap::new();
        for (slot, entry) in mat_data {
            if let Some(entry_cmp) = entry.as_compound() {
                if let Some(mat_cmp) = entry_cmp.get("material").and_then(|m| m.as_compound()) {
                    if let Some(state) = canonicalize_block_state(mat_cmp) {
                        if !state.starts_with("create:copycat_base")
                            && !state.starts_with("minecraft:air")
                        {
                            slots.insert(slot.as_str(), state);
                        }
                    }
                }
            }
        }
        if slots.is_empty() {
            return None;
        }
        let mut s = String::new();
        for (i, (slot, state)) in slots.into_iter().enumerate() {
            if i > 0 {
                s.push('|');
            }
            s.push_str(slot);
            s.push('>');
            s.push_str(&state);
        }
        return Some(CopycatOverride {
            x,
            y,
            z,
            override_str: s,
        });
    }

    if let Some(mat_cmp) = be.get("Material").and_then(|v| v.as_compound()) {
        let state = canonicalize_block_state(mat_cmp)?;
        if state.starts_with("create:copycat_base") || state.starts_with("minecraft:air") {
            return None;
        }
        return Some(CopycatOverride {
            x,
            y,
            z,
            override_str: format!(">{state}"),
        });
    }

    None
}

pub fn parse_chunk_nbt(
    cx: usize,
    cz: usize,
    timestamp: i32,
    raw_nbt: &[u8],
) -> Result<ChunkData, NbtError> {
    let (_root_name, root) = parse_nbt(raw_nbt)?;
    let cmp = root
        .as_compound()
        .ok_or_else(|| NbtError::InvalidRegion("chunk root is not a compound".to_string()))?;

    let x_pos = cmp
        .get("xPos")
        .and_then(|v| v.as_i32())
        .unwrap_or(cx as i32);
    let z_pos = cmp
        .get("zPos")
        .and_then(|v| v.as_i32())
        .unwrap_or(cz as i32);
    let y_pos = cmp.get("yPos").and_then(|v| v.as_i32()).unwrap_or(-4);

    let ocean_floor = cmp
        .get("Heightmaps")
        .and_then(|v| v.as_compound())
        .and_then(|hm| parse_ocean_floor(hm, y_pos));

    let mut sections = vec![None; SECTIONS_COUNT];
    if let Some(sec_list) = cmp.get("sections").and_then(|v| v.as_list()) {
        for sec_tag in sec_list {
            let Some(sec) = sec_tag.as_compound() else {
                continue;
            };
            let Some(sec_y) = sec.get("Y").and_then(|v| v.as_i8()) else {
                continue;
            };
            if !(SECTION_MIN_Y..=SECTION_MAX_Y).contains(&sec_y) {
                continue;
            }
            let sy = (sec_y - SECTION_MIN_Y) as usize;

            let mut block_palette = Vec::new();
            let mut block_indices = Vec::new();
            if let Some(bs) = sec.get("block_states").and_then(|v| v.as_compound()) {
                if let Some(pal) = bs.get("palette").and_then(|v| v.as_list()) {
                    block_palette.reserve(pal.len());
                    for entry in pal {
                        if let Some(ec) = entry.as_compound() {
                            block_palette.push(
                                canonicalize_block_state(ec)
                                    .unwrap_or_else(|| "minecraft:air".to_string()),
                            );
                        }
                    }
                }
                if block_palette.len() == 1 {
                    block_indices = vec![0u16; 4096];
                } else if block_palette.len() > 1 {
                    let bits = ceil_log2(block_palette.len()).max(4);
                    if let Some(data) = bs.get("data").and_then(|v| v.as_long_array()) {
                        block_indices = unpack_non_spanning(data, bits, 4096, block_palette.len());
                    } else {
                        block_indices = vec![0u16; 4096];
                    }
                }
            }
            if block_palette.is_empty() {
                block_palette.push("minecraft:air".to_string());
                block_indices = vec![0u16; 4096];
            }

            let mut biome_palette = Vec::new();
            let mut biome_indices = Vec::new();
            if let Some(bi) = sec.get("biomes").and_then(|v| v.as_compound()) {
                if let Some(pal) = bi.get("palette").and_then(|v| v.as_list()) {
                    biome_palette.reserve(pal.len());
                    for entry in pal {
                        if let Some(s) = entry.as_str() {
                            biome_palette.push(s.to_owned());
                        }
                    }
                }
                if biome_palette.len() == 1 {
                    biome_indices = vec![0u8; 64];
                } else if biome_palette.len() > 1 {
                    let bits = ceil_log2(biome_palette.len()).max(1);
                    if let Some(data) = bi.get("data").and_then(|v| v.as_long_array()) {
                        biome_indices = unpack_non_spanning(data, bits, 64, biome_palette.len())
                            .into_iter()
                            .map(|v| v as u8)
                            .collect();
                    } else {
                        biome_indices = vec![0u8; 64];
                    }
                }
            }
            if biome_palette.is_empty() {
                biome_palette.push("minecraft:plains".to_string());
                biome_indices = vec![0u8; 64];
            }

            let sky_light = sec
                .get("SkyLight")
                .and_then(|v| v.as_byte_array())
                .and_then(|b| {
                    if b.len() == 2048 {
                        let mut arr = [0u8; 2048];
                        arr.copy_from_slice(b);
                        Some(arr)
                    } else {
                        None
                    }
                });

            sections[sy] = Some(ChunkSection {
                y: sec_y,
                block_palette,
                block_indices,
                biome_palette,
                biome_indices,
                sky_light,
            });
        }
    }

    let mut copycat_overrides = Vec::new();
    if let Some(bes) = cmp.get("block_entities").and_then(|v| v.as_list()) {
        for be_tag in bes {
            if let Some(be) = be_tag.as_compound() {
                if let Some(ov) = parse_copycat_override(be) {
                    copycat_overrides.push(ov);
                }
            }
        }
    }

    Ok(ChunkData {
        cx,
        cz,
        x_pos,
        z_pos,
        y_pos,
        timestamp,
        ocean_floor,
        sections,
        copycat_overrides,
    })
}

/// Parse region coordinates `(rx, rz)` from filenames like `r.-1.0.mca`.
pub fn parse_region_coords(path: &Path) -> Option<(i32, i32)> {
    let name = path.file_name()?.to_str()?;
    let stripped = name.strip_prefix("r.")?.strip_suffix(".mca")?;
    let (rx_s, rz_s) = stripped.split_once('.')?;
    let rx = rx_s.parse::<i32>().ok()?;
    let rz = rz_s.parse::<i32>().ok()?;
    Some((rx, rz))
}

pub(crate) fn decompress_chunk_payload(comp_type: u8, payload: &[u8]) -> Result<Vec<u8>, NbtError> {
    match comp_type {
        1 => {
            let mut dec = GzDecoder::new(payload);
            let mut out = Vec::with_capacity(payload.len() * 4);
            dec.read_to_end(&mut out)?;
            Ok(out)
        }
        2 => {
            let mut dec = ZlibDecoder::new(payload);
            let mut out = Vec::with_capacity(payload.len() * 4);
            dec.read_to_end(&mut out)?;
            Ok(out)
        }
        3 => Ok(payload.to_vec()),
        other => Err(NbtError::UnsupportedCompression(other)),
    }
}

pub fn read_region_file(path: &Path) -> Result<RegionData, NbtError> {
    let (rx, rz) = parse_region_coords(path).unwrap_or((0, 0));
    let mut file = File::open(path)?;
    let mut data = Vec::new();
    file.read_to_end(&mut data)?;
    read_region_bytes(rx, rz, &data)
}

pub fn read_region_bytes(rx: i32, rz: i32, data: &[u8]) -> Result<RegionData, NbtError> {
    if data.len() < 8192 {
        return Err(NbtError::InvalidRegion(format!(
            "region file too small: {} bytes",
            data.len()
        )));
    }

    let mut timestamps = [0i32; 1024];
    for (idx, ts) in timestamps.iter_mut().enumerate() {
        let ts_off = 4096 + idx * 4;
        *ts = i32::from_be_bytes([
            data[ts_off],
            data[ts_off + 1],
            data[ts_off + 2],
            data[ts_off + 3],
        ]);
    }

    let chunks: Vec<Option<ChunkData>> = (0..1024usize)
        .into_par_iter()
        .map(|idx| -> Result<Option<ChunkData>, NbtError> {
            let loc_off = idx * 4;
            let loc = u32::from_be_bytes([
                data[loc_off],
                data[loc_off + 1],
                data[loc_off + 2],
                data[loc_off + 3],
            ]);
            if loc == 0 {
                return Ok(None);
            }
            let offset_sectors = (loc >> 8) as usize;
            let byte_off = offset_sectors * 4096;
            if byte_off + 5 > data.len() {
                return Err(NbtError::InvalidRegion(format!(
                    "chunk {idx} offset {byte_off} out of bounds"
                )));
            }
            let len = u32::from_be_bytes([
                data[byte_off],
                data[byte_off + 1],
                data[byte_off + 2],
                data[byte_off + 3],
            ]) as usize;
            if len < 1 || byte_off + 4 + len > data.len() {
                return Err(NbtError::InvalidRegion(format!(
                    "chunk {idx} length {len} out of bounds"
                )));
            }
            let comp_type = data[byte_off + 4];
            let payload = &data[byte_off + 5..byte_off + 4 + len];
            let raw_nbt = decompress_chunk_payload(comp_type, payload)?;
            let cx = idx & 31;
            let cz = idx >> 5;
            let chunk = parse_chunk_nbt(cx, cz, timestamps[idx], &raw_nbt)?;
            Ok(Some(chunk))
        })
        .collect::<Result<Vec<_>, _>>()?;

    Ok(RegionData {
        rx,
        rz,
        timestamps,
        chunks,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn encode_test_nbt_compound() -> Vec<u8> {
        let mut buf = Vec::new();
        // Root Compound ""
        buf.push(10);
        buf.extend_from_slice(&0u16.to_be_bytes());
        // Byte "b" = -5
        buf.push(1);
        buf.extend_from_slice(&1u16.to_be_bytes());
        buf.push(b'b');
        buf.push((-5i8) as u8);
        // Int "xPos" = 42
        buf.push(3);
        buf.extend_from_slice(&4u16.to_be_bytes());
        buf.extend_from_slice(b"xPos");
        buf.extend_from_slice(&42i32.to_be_bytes());
        // String "Name" = "minecraft:oak_stairs"
        buf.push(8);
        buf.extend_from_slice(&4u16.to_be_bytes());
        buf.extend_from_slice(b"Name");
        let val = b"minecraft:oak_stairs";
        buf.extend_from_slice(&(val.len() as u16).to_be_bytes());
        buf.extend_from_slice(val);
        // LongArray "arr" = [1, -2]
        buf.push(12);
        buf.extend_from_slice(&3u16.to_be_bytes());
        buf.extend_from_slice(b"arr");
        buf.extend_from_slice(&2i32.to_be_bytes());
        buf.extend_from_slice(&1i64.to_be_bytes());
        buf.extend_from_slice(&(-2i64).to_be_bytes());
        // End
        buf.push(0);
        buf
    }

    #[test]
    fn test_nbt_roundtrip_primitives() {
        let raw = encode_test_nbt_compound();
        let (name, tag) = parse_nbt(&raw).expect("parse synthetic NBT");
        assert_eq!(name, "");
        let cmp = tag.as_compound().unwrap();
        assert_eq!(cmp.get("b").unwrap().as_i8(), Some(-5));
        assert_eq!(cmp.get("xPos").unwrap().as_i32(), Some(42));
        assert_eq!(
            cmp.get("Name").unwrap().as_str(),
            Some("minecraft:oak_stairs")
        );
        assert_eq!(cmp.get("arr").unwrap().as_long_array(), Some(&[1, -2][..]));
    }

    #[test]
    fn test_canonicalize_block_state_sorted() {
        let mut props = HashMap::new();
        props.insert("waterlogged".to_string(), NbtTag::String("false".into()));
        props.insert("facing".to_string(), NbtTag::String("north".into()));
        props.insert("half".to_string(), NbtTag::String("bottom".into()));
        let mut block = HashMap::new();
        block.insert(
            "Name".to_string(),
            NbtTag::String("minecraft:oak_stairs".into()),
        );
        block.insert("Properties".to_string(), NbtTag::Compound(props));
        assert_eq!(
            canonicalize_block_state(&block).as_deref(),
            Some("minecraft:oak_stairs,facing=north,half=bottom,waterlogged=false")
        );
    }

    #[test]
    fn test_unpack_non_spanning_bits() {
        // 5-bit values: 12 per i64, non-spanning
        let mut longs = vec![0i64; 2];
        // Put 12 values (0..12) in first long, and value 17 at index 12 (start of second long)
        let mut l0: u64 = 0;
        for i in 0..12 {
            l0 |= (i as u64) << (i * 5);
        }
        longs[0] = l0 as i64;
        longs[1] = 17i64;
        let out = unpack_non_spanning(&longs, 5, 13, 32);
        for (i, &val) in out.iter().enumerate().take(12) {
            assert_eq!(val, i as u16);
        }
        assert_eq!(out[12], 17);
    }

    #[test]
    #[ignore = "requires local KRYEIT_MAPPER_WORLD dataset"]
    fn test_real_region_r_minus1_0_and_r_0_0() {
        let Some(world) = std::env::var_os("KRYEIT_MAPPER_WORLD") else {
            return;
        };
        let base = PathBuf::from(world).join("region");
        if !base.exists() {
            return;
        }
        let r1 = read_region_file(&base.join("r.-1.0.mca")).expect("read r.-1.0.mca");
        assert_eq!((r1.rx, r1.rz), (-1, 0));
        let present1 = r1.chunks.iter().filter(|c| c.is_some()).count();
        assert_eq!(present1, 1024);

        let c0 = r1.chunks[0].as_ref().unwrap();
        assert_eq!(c0.y_pos, -4);
        assert!(c0.ocean_floor.is_some());
        assert!(c0.sections.iter().flatten().any(|s| s.sky_light.is_some()));

        let copycats1: usize = r1
            .chunks
            .iter()
            .flatten()
            .map(|c| c.copycat_overrides.len())
            .sum();
        assert!(copycats1 > 0, "r.-1.0.mca should have Copycat overrides");

        let r0 = read_region_file(&base.join("r.0.0.mca")).expect("read r.0.0.mca");
        assert_eq!((r0.rx, r0.rz), (0, 0));
        assert_eq!(r0.chunks.iter().filter(|c| c.is_some()).count(), 1024);
        let has_multistate = r0
            .chunks
            .iter()
            .flatten()
            .flat_map(|c| c.copycat_overrides.iter())
            .any(|ov| ov.override_str.contains('|') || !ov.override_str.starts_with('>'));
        assert!(
            has_multistate,
            "r.0.0.mca should contain multi-slot material_data Copycat overrides"
        );
    }
}
