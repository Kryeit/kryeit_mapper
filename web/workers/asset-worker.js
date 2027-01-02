/* Kryeit Spectrum Local Prototype — Asset & Texture Worker
   Runs off the main thread. Loads /api/biomes and fetches blockstates, models,
   OBJ/MTL, and PNG textures in batches via POST /api/assets/batch (zero external
   network requests). Builds 32x32 mipmapped TEXTURE_2D_ARRAY slices, mats (RGBA32UI),
   and defs (RGBA32F), enforcing zero double-tinting for biome-tinted materials. */
'use strict';

(function (G) {
  const T = 32;
  let BASE = typeof self !== 'undefined' && self.location
    ? new URL('../', self.location.href).href
    : '/';
  const DIRS = ['east', 'west', 'up', 'down', 'south', 'north'];
  const DI = { east: 0, west: 1, up: 2, down: 3, south: 4, north: 5 };
  const NRM = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  const UNIT = [[2, 1], [2, 1], [0, 2], [0, 2], [0, 1], [0, 1]];
  const MID = [0.5, 0.5, 0.5];
  const O = [0, 0, 0];
  const utf = new TextDecoder();

  const CORNERS = {
    down: [[0, 0, 1], [0, 0, 0], [1, 0, 0], [1, 0, 1]],
    up: [[0, 1, 0], [0, 1, 1], [1, 1, 1], [1, 1, 0]],
    north: [[1, 1, 0], [1, 0, 0], [0, 0, 0], [0, 1, 0]],
    south: [[0, 1, 1], [0, 0, 1], [1, 0, 1], [1, 1, 1]],
    west: [[0, 1, 0], [0, 0, 0], [0, 0, 1], [0, 1, 1]],
    east: [[1, 1, 1], [1, 0, 1], [1, 0, 0], [1, 1, 0]],
  };

  const onSide = [
    p => [1 - p[2], 1 - p[1]],
    p => [p[2], 1 - p[1]],
    p => [p[0], p[2]],
    p => [p[0], 1 - p[2]],
    p => [p[0], 1 - p[1]],
    p => [1 - p[0], 1 - p[1]],
  ];

  const AIRS = new Set([
    'minecraft:air',
    'minecraft:cave_air',
    'minecraft:void_air',
    'minecraft:barrier',
    'minecraft:light',
    'minecraft:structure_void',
    'minecraft:moving_piston',
    'minecraft:tripwire',
  ]);

  const ALWAYS_WATERLOGGED = new Set([
    'minecraft:seagrass',
    'minecraft:tall_seagrass',
    'minecraft:kelp',
    'minecraft:kelp_plant',
    'farmersdelight:rice',
  ]);

  const MODDED_FLUIDS = {
    'create:chocolate': { tex: 'create:fluid/chocolate_still', rgb: [98, 52, 28], trans: false },
    'create:honey': { tex: 'create:fluid/honey_still', rgb: [232, 168, 34], trans: true },
    'createaddition:bioethanol': { tex: 'createaddition:fluid/bioethanol_still', rgb: [176, 212, 232], trans: true },
    'createaddition:seed_oil': { tex: 'createaddition:fluid/seed_oil_still', rgb: [198, 172, 54], trans: true },
    'minecraft:milk': { tex: 'create:fluid/milk_still', rgb: [245, 245, 240], trans: false },
  };

  /* ── Create Connected Texture (CTM) Lookup Tables (ported from endmap-connect.js) ── */
  const CT = {
    O(n) {
      const u = n & 1, d = (n >> 1) & 1, l = (n >> 2) & 1, r = (n >> 3) & 1;
      const tl = u & l & (n >> 4), tr = u & r & (n >> 5), bl = d & l & (n >> 6), br = d & r & (n >> 7);
      let x = u + 2 * d, y = l + 2 * r;
      const edges = 4 - u - d - l - r;
      if (!edges) { x += tr + 2 * tl; y += 2 * br + bl; }
      if (edges === 1) {
        if (!r && (tl || bl)) { y = 4; x = -1 + bl + 2 * tl; }
        if (!l && (tr || br)) { y = 5; x = -1 + br + 2 * tr; }
        if (!d && (tl || tr)) { y = 6; x = -1 + tl + 2 * tr; }
        if (!u && (bl || br)) { y = 7; x = -1 + bl + 2 * br; }
      }
      if (edges === 2 && (tl || tr || bl || br)) x += 3;
      return x + 8 * y;
    },
    R(n) {
      const u = n & 1, d = (n >> 1) & 1, l = (n >> 2) & 1, r = (n >> 3) & 1;
      return (l && r ? 2 : l ? 3 : r ? 1 : 0) + 8 * (u && d ? 1 : u ? 2 : d ? 0 : 3);
    },
    K(n) {
      const l = (n >> 2) & 1, r = (n >> 3) & 1;
      return [0, 8, 9, 1][!r && !l ? 0 : !r ? 2 : !l ? 1 : 3];
    },
    H(n) { return ((n >> 3) & 1) + 8 * ((n >> 2) & 1); },
    V(n) { return (n & 1) + 8 * ((n >> 1) & 1); },
    P(n) { return [0, 8, 9, 1][n & 3 ? ((n & 3) === 3 ? 3 : n & 1 ? 1 : 2) : 0]; },
  };
  CT.M = CT.L = CT.R;
  const CELLS = {};
  for (const k in CT) {
    const l = [], of = new Uint8Array(256);
    for (let n = 0; n < 256; n++) {
      const c = CT[k](n);
      let i = l.indexOf(c);
      if (i < 0) i = l.push(c) - 1;
      of[n] = i;
    }
    CELLS[k] = { l, of };
  }

  const DYE = {
    white: 0xf9fffe, orange: 0xf9801d, magenta: 0xc74ebd, light_blue: 0x3ab3da,
    yellow: 0xfed83d, lime: 0x80c71f, pink: 0xf38baa, gray: 0x474f52,
    light_gray: 0x9d9d97, cyan: 0x169c9c, purple: 0x8932b8, blue: 0x3c44aa,
    brown: 0x835432, green: 0x5e7c16, red: 0xb02e26, black: 0x1d1d21,
  };

  /* ── RFC 1951 Inflate (for PNG IDAT zlib streams) ── */
  const LB = new Uint16Array(31), LX = new Uint8Array(31);
  const DB = new Uint16Array(32), DX = new Uint8Array(32);
  for (let i = 0, b = 3; i < 28; i++) { LX[i] = i < 8 ? 0 : (i >> 2) - 1; LB[i] = b; b += 1 << LX[i]; }
  LB[28] = 258; LX[28] = 0;
  for (let i = 0, b = 1; i < 30; i++) { DX[i] = i < 4 ? 0 : (i >> 1) - 1; DB[i] = b; b += 1 << DX[i]; }
  const ORD = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

  function buildTable(lens, from, n) {
    let max = 0;
    const cnt = new Uint16Array(17), next = new Uint16Array(17);
    for (let i = 0; i < n; i++) { const l = lens[from + i]; cnt[l]++; if (l > max) max = l; }
    if (!max) max = 1;
    cnt[0] = 0;
    for (let i = 1, c = 0; i <= max; i++) { c = (c + cnt[i - 1]) << 1; next[i] = c; }
    const t = new Uint16Array(1 << max);
    for (let i = 0; i < n; i++) {
      const l = lens[from + i];
      if (!l) continue;
      let c = next[l]++, r = 0;
      for (let k = 0; k < l; k++) { r = (r << 1) | (c & 1); c >>= 1; }
      for (; r < t.length; r += 1 << l) t[r] = (i << 4) | l;
    }
    return t;
  }

  let FL = null, FD = null;
  let infOut = new Uint8Array(1 << 16);
  function growOut(n) {
    if (n > 1 << 26) throw Error('inflate overflow');
    const o = new Uint8Array(Math.max(n, infOut.length * 2));
    o.set(infOut);
    infOut = o;
  }

  function inflateRaw(d, p, end) {
    let hold = 0, bits = 0, op = 0, last = 0;
    const need = n => {
      while (bits < n) {
        hold |= (p < end ? d[p] : 0) << bits;
        if (p++ > end + 8) throw Error('truncated deflate');
        bits += 8;
      }
    };
    const get = n => {
      if (!n) return 0;
      need(n);
      const v = hold & ((1 << n) - 1);
      hold >>>= n;
      bits -= n;
      return v;
    };
    do {
      last = get(1);
      const type = get(2);
      if (type === 0) {
        hold >>>= bits & 7; bits -= bits & 7;
        const len = get(16); get(16);
        while (bits > 0) { p--; bits -= 8; }
        hold = 0; bits = 0;
        if (p + len > end) throw Error('truncated stored block');
        if (op + len > infOut.length) growOut(op + len);
        infOut.set(d.subarray(p, p + len), op);
        p += len; op += len;
        continue;
      }
      if (type === 3) throw Error('invalid deflate block');
      let lt, dt;
      if (type === 1) {
        if (!FL) {
          const l = new Uint8Array(320);
          l.fill(8, 0, 144); l.fill(9, 144, 256); l.fill(7, 256, 280); l.fill(8, 280, 288); l.fill(5, 288, 320);
          FL = buildTable(l, 0, 288);
          FD = buildTable(l, 288, 32);
        }
        lt = FL; dt = FD;
      } else {
        const nl = get(5) + 257, nd = get(5) + 1, nc = get(4) + 4;
        const cl = new Uint8Array(19), ls = new Uint8Array(nl + nd + 140);
        for (let i = 0; i < nc; i++) cl[ORD[i]] = get(3);
        const ct = buildTable(cl, 0, 19), cm = ct.length - 1;
        for (let i = 0; i < nl + nd;) {
          need(7);
          const e = ct[hold & cm], l = e & 15, s = e >> 4;
          if (!l) throw Error('bad huffman code');
          hold >>>= l; bits -= l;
          if (s < 16) ls[i++] = s;
          else {
            const v = s === 16 ? ls[i - 1] : 0;
            let r = s === 16 ? 3 + get(2) : s === 17 ? 3 + get(3) : 11 + get(7);
            while (r--) ls[i++] = v;
          }
        }
        lt = buildTable(ls, 0, nl);
        dt = buildTable(ls, nl, nd);
      }
      const lm = lt.length - 1, dm = dt.length - 1;
      for (;;) {
        if (op + 300 > infOut.length) growOut(op + 300);
        need(15);
        let e = lt[hold & lm], l = e & 15;
        if (!l) throw Error('bad symbol');
        hold >>>= l; bits -= l;
        let s = e >> 4;
        if (s < 256) { infOut[op++] = s; continue; }
        if (s === 256) break;
        s -= 257;
        const len = LB[s] + get(LX[s]);
        need(15);
        e = dt[hold & dm]; l = e & 15;
        if (!l) throw Error('bad distance');
        hold >>>= l; bits -= l;
        s = e >> 4;
        const from = op - DB[s] - get(DX[s]);
        if (from < 0) throw Error('bad distance ref');
        for (let i = 0; i < len; i++) infOut[op++] = infOut[from + i];
      }
    } while (!last);
    return infOut.slice(0, op);
  }

  /* ── PNG Decoder ── */
  function decodePng(d) {
    const v = new DataView(d.buffer, d.byteOffset, d.length);
    if (d.length < 24 || v.getUint32(0) !== 0x89504e47) throw Error('not a png');
    let w = 0, h = 0, dep = 8, ty = 6, pal = null, tr = null;
    const parts = [];
    for (let p = 8; p + 8 <= d.length;) {
      const n = v.getUint32(p), t = v.getUint32(p + 4), q = p + 8;
      if (t === 0x49484452) {
        w = v.getUint32(q); h = v.getUint32(q + 4); dep = d[q + 8]; ty = d[q + 9];
        if (d[q + 12]) throw Error('interlaced png unsupported');
      } else if (t === 0x504c5445) pal = d.subarray(q, q + n);
      else if (t === 0x74524e53) tr = d.subarray(q, q + n);
      else if (t === 0x49444154) parts.push(d.subarray(q, q + n));
      else if (t === 0x49454e44) break;
      p = q + n + 4;
    }
    let len = 0;
    for (const x of parts) len += x.length;
    const z = new Uint8Array(len);
    len = 0;
    for (const x of parts) { z.set(x, len); len += x.length; }
    const r = inflateRaw(z, 2, z.length);
    const ch = [1, 0, 3, 1, 2, 0, 4][ty];
    const bpp = Math.max(1, (ch * dep) >> 3);
    const row = Math.ceil((w * ch * dep) / 8);
    const o = new Uint8Array(w * h * 4);
    let a = new Uint8Array(row), b = new Uint8Array(row);
    for (let y = 0, p = 0; y < h; y++) {
      const f = r[p++];
      for (let i = 0; i < row; i++) {
        const l = i >= bpp ? b[i - bpp] : 0;
        const u = a[i];
        const c = i >= bpp ? a[i - bpp] : 0;
        let x = r[p++];
        if (f === 1) x += l;
        else if (f === 2) x += u;
        else if (f === 3) x += (l + u) >> 1;
        else if (f === 4) {
          const q = l + u - c, ql = Math.abs(q - l), qu = Math.abs(q - u), qc = Math.abs(q - c);
          x += ql <= qu && ql <= qc ? l : qu <= qc ? u : c;
        }
        b[i] = x;
      }
      const max = (1 << dep) - 1;
      const at = (x, c2) => dep === 8
        ? b[x * ch + c2]
        : dep === 16
          ? b[(x * ch + c2) * 2]
          : (b[(x * dep) >> 3] >> (8 - dep - ((x * dep) & 7))) & max;
      for (let x = 0; x < w; x++) {
        const k = (y * w + x) * 4;
        if (ty === 3) {
          const idx = at(x, 0);
          o[k] = pal[idx * 3]; o[k + 1] = pal[idx * 3 + 1]; o[k + 2] = pal[idx * 3 + 2];
          o[k + 3] = tr && idx < tr.length ? tr[idx] : 255;
        } else if (ty === 0 || ty === 4) {
          const g = at(x, 0);
          o[k] = o[k + 1] = o[k + 2] = dep < 8 ? (g * 255) / max : g;
          o[k + 3] = ty === 4 ? at(x, 1) : tr && dep <= 8 && g === tr[1] ? 0 : 255;
        } else {
          o[k] = at(x, 0); o[k + 1] = at(x, 1); o[k + 2] = at(x, 2);
          o[k + 3] = ty === 6
            ? at(x, 3)
            : tr && dep === 8 && o[k] === tr[1] && o[k + 1] === tr[3] && o[k + 2] === tr[5] ? 0 : 255;
        }
      }
      const t = a; a = b; b = t;
    }
    return { w, h, d: o };
  }

  function decodeBase64(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  /* ── 32x32 Tile & Mipmap Generator ── */
  function buildTileMipmaps(im) {
    const { w, h, d } = im;
    const big = Math.max(w, h);
    const k = big > T ? 0 : Math.floor(T / big);
    const tw = k ? w * k : Math.max(1, Math.round((w * T) / big));
    const th = k ? h * k : Math.max(1, Math.round((h * T) / big));
    let lv = new Float32Array(T * T * 4);
    const c = im.avg;
    for (let y = 0; y < T; y++) {
      for (let x = 0; x < T; x++) {
        const o = (y * T + x) * 4, X = Math.min(x, tw - 1), Y = Math.min(y, th - 1);
        let r = 0, g = 0, b = 0, a = 0, n = 0;
        const x0 = k ? (X / k) | 0 : ((X * w) / tw) | 0;
        const y0 = k ? (Y / k) | 0 : ((Y * h) / th) | 0;
        const x1 = k ? x0 + 1 : Math.max(x0 + 1, (((X + 1) * w) / tw) | 0);
        const y1 = k ? y0 + 1 : Math.max(y0 + 1, (((Y + 1) * h) / th) | 0);
        for (let j = y0; j < y1; j++) {
          for (let i = x0; i < x1; i++) {
            const p = (j * w + i) * 4, q = d[p + 3];
            r += d[p] * q; g += d[p + 1] * q; b += d[p + 2] * q; a += q; n++;
          }
        }
        if (a) { lv[o] = r / a; lv[o + 1] = g / a; lv[o + 2] = b / a; }
        else { lv[o] = c[0]; lv[o + 1] = c[1]; lv[o + 2] = c[2]; }
        lv[o + 3] = a / n;
      }
    }
    const out = new Uint8Array(1365 * 4);
    let at = 0;
    const cover = l => {
      let n = 0;
      for (let i = 3; i < l.length; i += 4) if (l[i] >= 128) n++;
      return (n * 4) / l.length;
    };
    const full = cover(lv);
    for (let s = T; ; s >>= 1) {
      let m = 1;
      if (im.mode === 1 && s < T) {
        if (s === 1) { if (full >= 0.15) lv[3] = 255; }
        else {
          for (let g = 0; g < 12; g++) {
            let n = 0;
            for (let i = 3; i < lv.length; i += 4) if (lv[i] * m >= 128) n++;
            if ((n * 4) / lv.length >= full - 0.02) break;
            m *= 1.15;
          }
        }
      }
      for (let i = 0; i < lv.length; i++) {
        out[at++] = Math.min(255, Math.round((i & 3) === 3 ? lv[i] * m : lv[i]));
      }
      if (s === 1) break;
      const h2 = s >> 1, next = new Float32Array(h2 * h2 * 4);
      for (let y = 0; y < h2; y++) {
        for (let x = 0; x < h2; x++) {
          const o = (y * h2 + x) * 4;
          let a = 0, r = 0, g = 0, b = 0;
          for (let i = 0; i < 4; i++) {
            const p = ((y * 2 + (i >> 1)) * s + x * 2 + (i & 1)) * 4;
            const q = lv[p + 3] + 0.5;
            a += lv[p + 3]; r += lv[p] * q; g += lv[p + 1] * q; b += lv[p + 2] * q;
          }
          const q = a + 2;
          next[o] = r / q; next[o + 1] = g / q; next[o + 2] = b / q; next[o + 3] = a / 4;
        }
      }
      lv = next;
    }
    im.su = tw / T;
    im.sv = th / T;
    return out;
  }

  /* ── Geometry & Packing Helpers ── */
  function normal(p) {
    const a = [p[2][0] - p[0][0], p[2][1] - p[0][1], p[2][2] - p[0][2]];
    const b = [p[3][0] - p[1][0], p[3][1] - p[1][1], p[3][2] - p[1][2]];
    const n = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const l = Math.hypot(n[0], n[1], n[2]);
    return l > 1e-9 ? [n[0] / l, n[1] / l, n[2] / l, l / 2] : null;
  }

  const sideOf = n => {
    for (let f = 0; f < 6; f++) {
      if (n[0] * NRM[f][0] + n[1] * NRM[f][1] + n[2] * NRM[f][2] > 0.999) return f;
    }
    return -1;
  };

  function turner(axis, deg, o) {
    let c = Math.cos((deg * Math.PI) / 180), s = Math.sin((deg * Math.PI) / 180);
    if (deg % 90 === 0) { c = Math.round(c); s = Math.round(s); }
    const i = (axis + 1) % 3, j = (axis + 2) % 3;
    return p => {
      const q = [p[0], p[1], p[2]];
      const a = p[i] - o[i], b = p[j] - o[j];
      q[i] = a * c - b * s + o[i];
      q[j] = a * s + b * c + o[j];
      return q;
    };
  }

  const hex = h => [(h >> 16) & 255, (h >> 8) & 255, h & 255];
  const packRgb = c => (
    (Math.max(0, Math.min(255, Math.round(c[0]))) |
    (Math.max(0, Math.min(255, Math.round(c[1]))) << 8) |
    (Math.max(0, Math.min(255, Math.round(c[2]))) << 16)) >>> 0
  );

  /* ── Local Batch Asset Store ── */
  function createBatchFetcher(stats) {
    const cache = new Map();
    let pending = [];
    let timer = null;

    function extractBatchMap(json) {
      if (!json || typeof json !== 'object') return {};
      return json.assets || json.files || json.results || json.items || json;
    }

    function decodeEntry(path, entry) {
      if (entry === null || entry === undefined) return null;
      const isPng = path.endsWith('.png');
      if (typeof entry === 'string') {
        return isPng ? decodeBase64(entry) : entry;
      }
      if (typeof entry === 'object') {
        if (entry.found === false || entry.missing === true) return null;
        if (typeof entry.base64 === 'string') return decodeBase64(entry.base64);
        if (typeof entry.data === 'string') {
          if (entry.encoding === 'base64' || entry.kind === 'base64' || entry.binary === true || isPng) {
            return decodeBase64(entry.data);
          }
          return entry.data;
        }
        if (typeof entry.text === 'string') return entry.text;
        if (typeof entry.content === 'string') {
          return (entry.encoding === 'base64' || isPng) ? decodeBase64(entry.content) : entry.content;
        }
      }
      return null;
    }

    async function fallbackSingle(path) {
      const rel = path.startsWith('assets/') ? path.slice(7) : path;
      const r = await fetch(BASE + 'assets/' + rel, { cache: 'no-store' });
      if (!r.ok) return null;
      if (path.endsWith('.png')) return new Uint8Array(await r.arrayBuffer());
      return await r.text();
    }

    async function flushBatch() {
      timer = null;
      const batch = pending.splice(0, 128);
      if (!batch.length) return;
      if (pending.length) timer = setTimeout(flushBatch, 0);
      const paths = batch.map(item => item.path);
      stats.batchRequests++;
      try {
        const res = await fetch(BASE + 'api/assets/batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paths }),
        });
        if (!res.ok) throw Error('batch HTTP ' + res.status);
        const json = await res.json();
        const map = extractBatchMap(json);
        for (const item of batch) {
          const alt = item.path.startsWith('assets/') ? item.path.slice(7) : item.path;
          const raw = item.path in map ? map[item.path] : (alt in map ? map[alt] : null);
          item.resolve(decodeEntry(item.path, raw));
        }
      } catch (_err) {
        await Promise.all(batch.map(async item => {
          try { item.resolve(await fallbackSingle(item.path)); }
          catch (_e) { item.resolve(null); }
        }));
      }
    }

    return function fetchAsset(path) {
      let p = cache.get(path);
      if (!p) {
        p = new Promise(resolve => {
          pending.push({ path, resolve });
          if (pending.length >= 128) {
            if (timer) { clearTimeout(timer); timer = null; }
            flushBatch();
          } else if (!timer) {
            timer = setTimeout(flushBatch, 4);
          }
        });
        cache.set(path, p);
      }
      return p;
    };
  }

  /* ── Block Library Compiler ── */
  function createLibrary(emit, maxLayers, ctIndex) {
    const ctSheets = Array.isArray(ctIndex) ? ctIndex : [];
    const byCtName = new Map();
    ctSheets.forEach((s, i) => {
      const o = byCtName.get(s.name) || {};
      o[s.kind === 'L' ? 'L' : 'I'] = i;
      if (o.n === undefined) o.n = i;
      byCtName.set(s.name, o);
    });
    const faceLooks = [];
    const stats = {
      statesResolved: 0,
      texturesLoaded: 0,
      matsCount: 0,
      defsCount: 0,
      objModels: 0,
      compositeModels: 0,
      copycats: 0,
      batchRequests: 0,
      ctSheetsIndexed: ctSheets.length,
      ctTilesCreated: 0,
    };
    const fetchAsset = createBatchFetcher(stats);
    const memo = fn => {
      const m = new Map();
      return k => {
        let v = m.get(k);
        if (v === undefined) { v = fn(k); m.set(k, v); }
        return v;
      };
    };
    const split = (id, ns) => {
      const i = id.indexOf(':');
      return i < 0 ? [ns || 'minecraft', id] : [id.slice(0, i), id.slice(i + 1)];
    };
    const full = (id, ns) => split(id, ns).join(':');

    async function textAsset(dir, id, ext) {
      const [n, p] = split(id);
      const res = await fetchAsset(`assets/${n}/${dir}/${p}${ext}`);
      return typeof res === 'string' ? res : res instanceof Uint8Array ? utf.decode(res) : null;
    }

    async function jsonAsset(dir, id) {
      const t = await textAsset(dir, id, '.json');
      if (t === null) return null;
      try { return JSON.parse(t); }
      catch (_e) {
        try { return JSON.parse(t.replace(/^\s*\/\/.*$/gm, '').replace(/,(\s*[}\]])/g, '$1')); }
        catch (_e2) { return null; }
      }
    }

    const sheet = memo(async id => {
      const [n, p] = split(id);
      const at = `assets/${n}/textures/${p}.png`;
      const [pngBytes, mcmeta] = await Promise.all([
        fetchAsset(at),
        fetchAsset(at + '.mcmeta'),
      ]);
      if (!(pngBytes instanceof Uint8Array)) return null;
      try {
        const im = decodePng(pngBytes);
        if (mcmeta !== null && im.h !== im.w && im.h > 0 && im.w > 0) {
          const sz = Math.min(im.w, im.h);
          const o = new Uint8Array(sz * sz * 4);
          for (let y = 0; y < sz; y++) {
            o.set(im.d.subarray(y * im.w * 4, (y * im.w + sz) * 4), y * sz * 4);
          }
          im.w = im.h = sz;
          im.d = o;
        }
        stats.texturesLoaded++;
        return im;
      } catch (_e) {
        return null;
      }
    });

    function regionStats(t, u0, v0, u1, v1) {
      if (u0 > u1) [u0, u1] = [u1, u0];
      if (v0 > v1) [v0, v1] = [v1, v0];
      if (u0 < -0.001 || v0 < -0.001 || u1 > 1.001 || v1 > 1.001) { u0 = v0 = 0; u1 = v1 = 1; }
      const x0 = Math.min(t.w - 1, Math.floor(u0 * t.w + 0.01));
      const y0 = Math.min(t.h - 1, Math.floor(v0 * t.h + 0.01));
      const x1 = Math.max(x0 + 1, Math.ceil(u1 * t.w - 0.01));
      const y1 = Math.max(y0 + 1, Math.ceil(v1 * t.h - 0.01));
      let r = 0, g = 0, b = 0, a = 0, n = 0, clear = 0, part = 0;
      for (let y = y0; y < y1 && y < t.h; y++) {
        for (let x = x0; x < x1 && x < t.w; x++) {
          const i = (y * t.w + x) * 4, q = t.d[i + 3];
          n++;
          if (q < 25) clear++;
          else {
            if (q < 230) part++;
            r += t.d[i] * q; g += t.d[i + 1] * q; b += t.d[i + 2] * q; a += q;
          }
        }
      }
      return {
        avg: a ? [r / a, g / a, b / a] : [128, 128, 128],
        seen: n ? 1 - clear / n : 0,
        mode: part > n * 0.02 ? 2 : clear + part ? 1 : 0,
      };
    }

    const image = memo(async id => {
      const [name, cut] = id.split('@');
      const im = await sheet(name);
      if (!im) return null;
      let { w, h, d } = im;
      if (cut) {
        const [c, nw] = cut.split('/');
        const k = im.w / Number(nw);
        const [cx, cy, cw, ch] = c.split(',').map(v => Math.round(Number(v) * k));
        if (cw < 1 || ch < 1) return null;
        const o = new Uint8Array(cw * ch * 4);
        for (let y = 0; y < ch; y++) {
          for (let x = 0; x < cw; x++) {
            if (cx + x >= 0 && cx + x < im.w && cy + y >= 0 && cy + y < im.h) {
              for (let i = 0; i < 4; i++) o[(y * cw + x) * 4 + i] = im.d[((cy + y) * im.w + cx + x) * 4 + i];
            }
          }
        }
        w = cw; h = ch; d = o;
      }
      const t = { id, w, h, d, layer: -1 };
      const r = regionStats(t, 0, 0, 1, 1);
      t.avg = r.avg;
      t.mode = r.mode;
      const big = Math.max(w, h), k = big > T ? 0 : Math.floor(T / big);
      t.su = k ? (w * k) / T : Math.max(1, Math.round((w * T) / big)) / T;
      t.sv = k ? (h * k) / T : Math.max(1, Math.round((h * T) / big)) / T;
      return t;
    });

    /* ── GPU Tables (tex, mats, defs) ── */
    let layers = 0, nMat = 0, nDef = 0;
    let outT = [], outM = [], outD = [];
    const mats = new Map(), defs = new Map(), sameLayer = new Map();
    // Solid-color (mode 3) materials `[id, r, g, b]` for nearest-color fallback if nMat ever saturates.
    const solidMats = [];

    function allocLayer(t) {
      if (t.layer === -1 && t.id && t.id.startsWith('ct ')) {
        let a = 7, b = 11;
        const d = t.d;
        for (let i = 0; i < d.length; i++) {
          a = Math.imul(a ^ d[i], 16777619);
          b = (Math.imul(b + d[i], 1000003) ^ (b >>> 13));
        }
        const k = `${t.w},${t.h},${a},${b}`;
        const existing = sameLayer.get(k);
        if (existing !== undefined) {
          t.layer = existing;
          return t.layer;
        }
        if (layers < maxLayers) sameLayer.set(k, layers);
      }
      if (t.layer === -1) {
        if (layers < maxLayers) {
          t.layer = layers++;
          outT.push([t.layer, buildTileMipmaps(t)]);
        } else {
          t.layer = -2;
        }
      }
      return t.layer;
    }

    /** Allocates a material index.
     *  SPEC §5: When tintKind in {1, 2, 3} (biome grass/foliage/water),
     *  mat.y = 0xFFFFFFFFu and mat.z = untinted_avg_rgb (0x00BBGGRR) so there is ZERO double-tinting. */
    function material(o) {
      const tintKind = o.tintKind || 0;
      const isBiome = tintKind >= 1 && tintKind <= 3;
      const tint = isBiome ? [255, 255, 255] : (o.tint || [255, 255, 255]);
      const l = o.t ? allocLayer(o.t) : -2;
      const baseRgb = o.rgb || (o.t && o.t.avg) || [128, 128, 128];
      let finalRgb = isBiome
        ? baseRgb
        : [(baseRgb[0] * tint[0]) / 255, (baseRgb[1] * tint[1]) / 255, (baseRgb[2] * tint[2]) / 255];
      const mode = l < 0 ? 3 : o.mode;
      if (mode === 3) {
        // Solid-color (mode 3) materials ignore mat.y in the fragment shader; quantize RGB
        // to 5-bit steps so far-LOD solid faces share slots instead of exhausting the 8192 cap.
        finalRgb = [
          Math.min(255, Math.round(finalRgb[0] / 8) * 8),
          Math.min(255, Math.round(finalRgb[1] / 8) * 8),
          Math.min(255, Math.round(finalRgb[2] / 8) * 8),
        ];
      }
      const w0 = (
        (l < 0 ? 0 : l) |
        (l < 0 ? 0 : ((o.turn || 0) << 12) | ((o.flip || 0) << 14)) |
        (mode << 16) |
        ((o.random && l >= 0 ? 1 : 0) << 18) |
        ((o.liquid || 0) << 19)
      ) >>> 0;
      const yWord = (isBiome || mode === 3) ? 0xffffffff : packRgb(tint);
      const zWord = packRgb(finalRgb);
      const key = `${w0} ${yWord} ${zWord}`;
      let m = mats.get(key);
      if (m === undefined || o.liquid) {
        if (nMat >= 8190) {
          // Graceful nearest-color fallback instead of silently painting random material 0.
          let best = 0, bestDist = Infinity;
          for (let i = 0; i < solidMats.length; i++) {
            const sm = solidMats[i];
            const dr = sm[1] - finalRgb[0], dg = sm[2] - finalRgb[1], db = sm[3] - finalRgb[2];
            const d2 = dr * dr + dg * dg + db * db;
            if (d2 < bestDist) { bestDist = d2; best = sm[0]; }
          }
          return best;
        }
        m = nMat++;
        mats.set(key, m);
        outM.push(w0, yWord, zWord, 0);
        if (mode === 3) solidMats.push([m, finalRgb[0], finalRgb[1], finalRgb[2]]);
        if (o.liquid) {
          nMat++;
          outM.push((w0 | (1 << 20)) >>> 0, yWord, zWord, 0);
        }
        stats.matsCount = nMat;
      }
      return m;
    }

    function allocDef(p, uv, n, shade) {
      const f = [
        p[0][0], p[0][1], p[0][2], uv[0][0],
        p[1][0], p[1][1], p[1][2], uv[1][0],
        p[2][0], p[2][1], p[2][2], uv[2][0],
        p[3][0], p[3][1], p[3][2], uv[3][0],
        uv[0][1], uv[1][1], uv[2][1], uv[3][1],
        n[0], n[1], n[2], shade,
      ];
      const key = f.map(v => Math.round(v * 4096)).join();
      let d = defs.get(key);
      if (d === undefined) {
        d = nDef++;
        defs.set(key, d);
        for (let i = 0; i < 24; i++) outD.push(f[i]);
        stats.defsCount = nDef;
      }
      return d;
    }

    let sentM = 0, sentD = 0;
    function flush() {
      if (!outT.length && !outM.length && !outD.length) return;
      const msg = {
        tex: outT,
        mats: { at: sentM, d: Uint32Array.from(outM) },
        defs: { at: sentD, d: Float32Array.from(outD) },
        stats: { ...stats },
      };
      sentM = nMat; sentD = nDef;
      outT = []; outM = []; outD = [];
      emit(msg);
    }

    /* ── Models, OBJ/MTL, Composite, Variants, Multipart ── */
    const model = memo(id => jsonAsset('models', id).then(j => (j ? fold(j, split(id)[0], 0) : null)).catch(() => null));

    async function fold(j, ns, depth) {
      let up = null;
      if (typeof j.parent === 'string' && !j.parent.includes('builtin/') && (depth || 0) < 20) {
        up = await model(full(j.parent, 'minecraft'));
      }
      const m = up ? { ...up, tx: { ...up.tx } } : { tx: {}, els: null, ld: null };
      if (j.textures) {
        for (const k in j.textures) {
          const v = j.textures[k];
          if (typeof v === 'string') m.tx[k] = v[0] === '#' || v.includes(':') ? v : 'minecraft:' + v;
        }
      }
      if (j.elements) { m.els = j.elements; m.ld = null; }
      if (j.loader) {
        m.ld = j.loader.split(':').pop();
        m.j = j;
        if (m.ld === 'obj') m.els = null;
      }
      return m;
    }

    function ref(m, key) {
      for (let i = 0; i < 12 && typeof key === 'string'; i++) {
        if (key[0] !== '#') {
          const k = m.tx[key];
          if (k === undefined) return key.includes(':') || key.includes('/') ? full(key) : null;
          key = k;
        } else {
          const k = m.tx[key.slice(1)];
          if (k === undefined) return null;
          if (k[0] !== '#') return full(k);
          key = k;
        }
      }
      return null;
    }

    const face0 = m => {
      for (const k of ['particle', 'all', 'side', '0', 'texture', 'top', '1', 'end']) {
        const r = m.tx[k] && ref(m, '#' + k);
        if (r) return r;
      }
      for (const k in m.tx) {
        const r = ref(m, '#' + k);
        if (r) return r;
      }
      return null;
    };

    const coloursMtl = memo(async id => {
      const [n, p] = split(id);
      const res = await fetchAsset(`assets/${n}/${p}`);
      if (res === null) return null;
      const txt = typeof res === 'string' ? res : utf.decode(res);
      const map = {};
      let cur = null;
      for (const line of txt.split('\n')) {
        const w = line.trim().split(/\s+/);
        if (w[0] === 'newmtl') cur = w[1];
        else if (w[0] === 'map_Kd' && cur) map[cur] = w[w.length - 1];
      }
      return map;
    });

    const objFile = memo(async id => {
      const [n, p] = split(id);
      const res = await fetchAsset(`assets/${n}/${p}`);
      if (res === null) return null;
      const txt = typeof res === 'string' ? res : utf.decode(res);
      const v = [], t = [], fs = [], libs = [];
      let mt = null;
      for (const line of txt.split('\n')) {
        const w = line.trim().split(/\s+/);
        if (w[0] === 'v') v.push([+w[1], +w[2], +w[3]]);
        else if (w[0] === 'vt') t.push([+w[1], +w[2]]);
        else if (w[0] === 'usemtl') mt = w[1];
        else if (w[0] === 'mtllib') libs.push(w[1]);
        else if (w[0] === 'f') {
          const c = w.slice(1).map(x => x.split('/').map(Number));
          if (c.length === 3) {
            fs.push([mt, [c[0], c[1], c[2], c[2]]]);
          } else if (c.length === 4) {
            fs.push([mt, c]);
          } else if (c.length > 4) {
            for (let i = 1; i + 1 < c.length; i += 2) {
              const c3 = i + 2 < c.length ? c[i + 2] : c[i + 1];
              fs.push([mt, [c[0], c[i], c[i + 1], c3]]);
            }
          }
        }
      }
      const map = {};
      const baseDir = p.replace(/[^/]*$/, '');
      for (const l of libs) {
        const resolved = await coloursMtl(l.includes(':') ? l : `${n}:${baseDir}${l}`);
        if (resolved) Object.assign(map, resolved);
      }
      return { v, t, fs, map };
    });

    async function objLoader(m) {
      const o = await objFile(full(m.j.model || ''));
      if (!o) return [];
      stats.objModels++;
      const own = m.j.mtl_override && (await coloursMtl(full(m.j.mtl_override)));
      const map = own || o.map;
      const out = [];
      const flip = !!m.j.flip_v;
      const atIdx = (l, i) => l[i < 0 ? l.length + i : i - 1];
      for (const [mt, c] of o.fs) {
        const key = map[mt] || (mt && mt[0] === '#' ? mt : null);
        const tex = key ? ref(m, key) : null;
        if (!tex) continue;
        const p = c.map(x => atIdx(o.v, x[0]));
        const uv = c.map(x => {
          const t2 = x[1] ? atIdx(o.t, x[1]) : [0, 0];
          return [t2[0], flip ? 1 - t2[1] : t2[1]];
        });
        if (p.every(Boolean)) {
          out.push({ p, uv, tex, ti: -1, cull: -1, shade: m.j.shade_quads !== false, two: true });
        }
      }
      return out;
    }

    async function parts(m, depth) {
      if (!m) return [];
      if (m.ld === 'obj' && m.j) return objLoader(m);
      if (m.ld === 'composite' && m.j && (depth || 0) < 6) {
        stats.compositeModels++;
        const all = [];
        const kids = m.j.children || m.j.parts || {};
        for (const k in kids) {
          const c = await fold(kids[k], 'minecraft', (depth || 0) + 1);
          c.tx = { ...m.tx, ...c.tx };
          for (const q of await parts(c, (depth || 0) + 1)) all.push(q);
        }
        return all;
      }
      if (m.ld === 'separate_transforms' && m.j && m.j.base) {
        const c = await fold(m.j.base, 'minecraft', (depth || 0) + 1);
        c.tx = { ...m.tx, ...c.tx };
        return parts(c, (depth || 0) + 1);
      }
      const out = [];
      if (!Array.isArray(m.els)) return out;
      for (const e of m.els) {
        const a = e.from.map(v => v / 16), b = e.to.map(v => v / 16), r = e.rotation;
        let turn = null;
        if (r && r.angle) {
          const ax = 'xyz'.indexOf(r.axis);
          const o = (r.origin || [8, 8, 8]).map(v => v / 16);
          const t = turner(ax, r.angle, o);
          const s = r.rescale ? 1 / Math.cos((Math.min(45, Math.abs(r.angle)) * Math.PI) / 180) : 1;
          turn = p => {
            const q = t(p);
            if (s !== 1) for (let i = 0; i < 3; i++) if (i !== ax) q[i] = o[i] + (q[i] - o[i]) * s;
            return q;
          };
        }
        for (const d in e.faces || {}) {
          const f = e.faces[d], c = CORNERS[d];
          if (!c) continue;
          const tex = ref(m, f.texture);
          if (!tex) continue;
          let p = c.map(v => [v[0] ? b[0] : a[0], v[1] ? b[1] : a[1], v[2] ? b[2] : a[2]]);
          let u = f.uv ? f.uv.map(v => v / 16) : null;
          if (!u) {
            const g = onSide[DI[d]], s0 = g(p[0]), t0 = g(p[2]);
            u = [s0[0], s0[1], t0[0], t0[1]];
          }
          const uc = [[u[0], u[1]], [u[0], u[3]], [u[2], u[3]], [u[2], u[1]]];
          const rot = ((f.rotation || 0) / 90) & 3;
          if (turn) p = p.map(turn);
          out.push({
            p,
            uv: [0, 1, 2, 3].map(i => uc[(i + rot) % 4]),
            tex,
            ti: f.tintindex === undefined ? -1 : f.tintindex,
            cull: f.cullface && f.cullface in DI ? DI[f.cullface] : f.cullface === 'bottom' ? 3 : -1,
            shade: e.shade !== false,
            two: false,
          });
        }
      }
      return out;
    }

    async function placed(v) {
      const m = await model(full(v.model));
      const qs = await parts(m, 0);
      const x = v.x || 0, y = v.y || 0;
      if (!x && !y) return { m, qs };
      const tx = turner(0, -x, MID), ty = turner(1, -y, MID), go = p => ty(tx(p));
      return {
        m,
        qs: qs.map(q => {
          const p = q.p.map(go), n = normal(p);
          let cull = q.cull, uv = q.uv;
          if (cull >= 0) {
            const d = NRM[cull];
            const z = go([d[0] + 0.5, d[1] + 0.5, d[2] + 0.5]).map(t => t - 0.5);
            cull = sideOf(z);
          }
          if (v.uvlock && n) {
            const s = sideOf(n);
            if (s >= 0) uv = p.map(onSide[s]);
          }
          return { ...q, p, uv, cull };
        }),
      };
    }

    const stateFile = memo(id => jsonAsset('blockstates', id));
    const matchOne = (v, val) => {
      v = String(v);
      if (v[0] === '!') return !matchOne(v.slice(1), val);
      return v.split('|').includes(val);
    };
    function matchWhen(w, props) {
      if (w.OR) return w.OR.some(x => matchWhen(x, props));
      if (w.AND) return w.AND.every(x => matchWhen(x, props));
      for (const k in w) {
        if (props[k] === undefined || !matchOne(w[k], props[k])) return false;
      }
      return true;
    }

    async function chosen(name, props) {
      const j = await stateFile(name);
      if (!j) return null;
      const first = v => (Array.isArray(v) ? v[0] : v);
      let list = [], rnd = false;
      if (j.variants) {
        let hit = null, any = null, near = 0;
        for (const k in j.variants) {
          if (any === null) any = j.variants[k];
          let miss = 0;
          if (k && k !== 'normal' && k !== '') {
            for (const c of k.split(',')) {
              const i = c.indexOf('=');
              if (i < 0) continue;
              const v = props[c.slice(0, i)], w = c.slice(i + 1);
              if (v === undefined) miss += w === 'false' ? 1 : 2;
              else if (v !== w) { miss = -1; break; }
            }
          }
          if (miss < 0) continue;
          if (!miss) { hit = j.variants[k]; break; }
          if (!hit || miss < near) { hit = j.variants[k]; near = miss; }
        }
        hit = hit || any;
        if (Array.isArray(hit) && hit.length >= 4) rnd = new Set(hit.map(v => v.y || 0)).size === 4;
        if (hit) list = [first(hit)];
      } else if (j.multipart) {
        for (const p of j.multipart) {
          if (!p.when || matchWhen(p.when, props)) list.push(first(p.apply));
        }
      }
      return { list: list.filter(v => v && v.model), rnd };
    }

    /* ── Builtin Special Shapes (chests, beds, signs, etc.) ── */
    const YAW = { south: 0, west: 90, north: 180, east: 270 };
    const comp = (...f) => p => { for (const g of f) p = g(p); return p; };
    const move = (x, y, z) => p => [p[0] + x, p[1] + y, p[2] + z];
    const size = (x, y, z) => p => [p[0] * x, p[1] * (y === undefined ? x : y), p[2] * (z === undefined ? x : z)];
    const PX = size(1 / 16);

    function box(tex, nw, u, v, b, f, tint) {
      const [x, y, z, dx, dy, dz] = b, X = x + dx, Y = y + dy, Z = z + dz;
      const c = [[X, y, z], [X, Y, z], [x, Y, z], [x, y, Z], [X, y, Z], [X, Y, Z], [x, Y, Z], [x, y, z]].map(f);
      const f5 = u + dz, f6 = f5 + dx, f7 = f6 + dx, f8 = f6 + dz, f9 = f8 + dx, f11 = v + dz, f12 = f11 + dy;
      const mid = f([x + dx / 2, y + dy / 2, z + dz / 2]), out = [];
      for (const [i, u1, v1, u2, v2] of [
        [[4, 3, 7, 0], f5, v, f6, f11],
        [[1, 2, 6, 5], f6, f11, f7, v],
        [[7, 3, 6, 2], u, f11, f5, f12],
        [[0, 7, 2, 1], f5, f11, f6, f12],
        [[4, 0, 1, 5], f6, f11, f8, f12],
        [[3, 4, 5, 6], f8, f11, f9, f12],
      ]) {
        if (u1 === u2 || v1 === v2) continue;
        const x0 = Math.min(u1, u2), y0 = Math.min(v1, v2), a = u1 < u2 ? 0 : 1, t = v1 < v2 ? 0 : 1;
        let p = i.map(k => c[k]), uv = [[1 - a, t], [a, t], [a, 1 - t], [1 - a, 1 - t]];
        const n = normal(p);
        if (!n) continue;
        const m = [0, 1, 2].map(k => (p[0][k] + p[2][k]) / 2 - mid[k]);
        if (n[0] * m[0] + n[1] * m[1] + n[2] * m[2] < 0) { p = p.reverse(); uv = uv.reverse(); }
        out.push({ p, uv, tex: `${tex}@${x0},${y0},${Math.abs(u2 - u1)},${Math.abs(v2 - v1)}/${nw}`, tint, ti: -1, cull: -1, shade: true, two: false });
      }
      return out;
    }

    const plane = (tex, y, tint) => [{
      p: CORNERS.up.map(c => [c[0], y, c[2]]),
      uv: [[0, 0], [0, 1], [1, 1], [1, 0]],
      tex, tint, ti: -1, cull: -1, shade: false, two: true,
    }];

    const SKULL = {
      skeleton: ['skeleton/skeleton'],
      wither_skeleton: ['skeleton/wither_skeleton'],
      zombie: ['zombie/zombie'],
      creeper: ['creeper/creeper'],
      piglin: ['piglin/piglin'],
      player: ['player/wide/steve'],
      dragon: ['enderdragon/dragon'],
    };

    function special(name, p) {
      const [ns, n] = split(name), E = ns + ':entity/';
      const yaw = YAW[p.facing] || 0, rot = p.rotation !== undefined ? Number(p.rotation) * 22.5 : 0;
      let m;
      if (ns === 'minecraft') {
        if (n === 'chest' || n === 'trapped_chest' || n === 'ender_chest') {
          const f = comp(PX, turner(1, -yaw, MID));
          const k = p.type === 'left' || p.type === 'right' ? p.type : '';
          const w = k ? 15 : 14, x = k === 'left' ? 0 : 1, l = k === 'left' ? 0 : k === 'right' ? 15 : 7;
          const t = E + 'chest/' + (n === 'ender_chest' ? 'ender' : (n === 'chest' ? 'normal' : 'trapped') + (k && '_' + k));
          return [
            ...box(t, 64, 0, 19, [x, 0, 1, w, 10, 14], f),
            ...box(t, 64, 0, 0, [x, 9, 1, w, 5, 14], f),
            ...box(t, 64, 0, 0, [l, 7, 15, k ? 1 : 2, 4, 1], f),
          ];
        }
        if ((m = /^(?:(.+)_)?shulker_box$/.exec(n))) {
          const R = {
            up: [], down: [turner(0, 180, O)], south: [turner(0, 90, O)],
            north: [turner(2, 180, O), turner(0, 90, O)],
            west: [turner(2, 90, O), turner(0, 90, O)],
            east: [turner(2, -90, O), turner(0, 90, O)],
          }[p.facing || 'up'];
          const f = comp(q => [q[0], -(q[1] + 8), -q[2]], ...R, PX, move(0.5, 0.5, 0.5));
          const t = E + 'shulker/shulker' + (m[1] ? '_' + m[1] : '');
          return [...box(t, 64, 0, 28, [-8, -8, -8, 16, 8, 16], f), ...box(t, 64, 0, 0, [-8, -16, -8, 16, 12, 16], f)];
        }
        if ((m = /^(.+)_bed$/.exec(n))) {
          const t = E + 'bed/' + m[1];
          const f = comp(PX, turner(2, 180 + yaw, MID), turner(0, 90, O), move(0, 0.5625, 0));
          const leg = (u, v, b, z) => box(t, 64, u, v, b, comp(turner(0, 90, O), turner(2, z, O), f));
          return p.part === 'head'
            ? [...box(t, 64, 0, 0, [0, 0, 0, 16, 16, 6], f), ...leg(50, 6, [0, 6, 0, 3, 3, 3], 90), ...leg(50, 18, [-16, 6, 0, 3, 3, 3], 180)]
            : [...box(t, 64, 0, 22, [0, 0, 0, 16, 16, 6], f), ...leg(50, 0, [0, 6, -16, 3, 3, 3], 0), ...leg(50, 12, [-16, 6, -16, 3, 3, 3], 270)];
        }
        if ((m = /^(.+?)(_wall)?_(?:head|skull)$/.exec(n)) && SKULL[m[1]]) {
          const d = m[2] ? NRM[DI[p.facing] === undefined ? 5 : DI[p.facing]] : null;
          const at = d ? move(0.5 - d[0] * 0.25, 0.25, 0.5 - d[2] * 0.25) : move(0.5, 0, 0.5);
          const f = comp(turner(1, d ? yaw + 180 : rot, O), PX, size(-1, -1, 1), at);
          const t = E + SKULL[m[1]][0];
          if (m[1] === 'dragon') {
            const g = comp(turner(1, d ? yaw + 180 : rot, O), size(0.75), move(0, -6, 0), PX, size(-1, -1, 1), at);
            const b = (u, v, q) => box(t, 256, u, v, q, g);
            return [
              ...b(176, 44, [-6, -1, -24, 12, 5, 16]), ...b(112, 30, [-8, -8, -10, 16, 16, 16]),
              ...b(0, 0, [-5, -12, -4, 2, 4, 6]), ...b(0, 0, [3, -12, -4, 2, 4, 6]),
              ...b(112, 0, [-5, -3, -22, 2, 2, 4]), ...b(112, 0, [3, -3, -22, 2, 2, 4]),
              ...b(176, 65, [-6, 4, -24, 12, 4, 16]),
            ];
          }
          if (m[1] === 'piglin') return [...box(t, 64, 0, 0, [-5, -8, -4, 10, 8, 8], f), ...box(t, 64, 31, 1, [-2, -4, -5, 4, 4, 1], f)];
          return box(t, 64, 0, 0, [-4, -8, -4, 8, 8, 8], f);
        }
        if ((m = /^(.+?)(_wall)?_banner$/.exec(n)) && DYE[m[1]] !== undefined) {
          const s = 2 / 3;
          const f = comp(PX, size(s, -s, -s), ...(m[2] ? [move(0, -0.3125, -0.4375), turner(1, -yaw, O), move(0.5, -1 / 6, 0.5)] : [turner(1, -rot, O), move(0.5, 0.5, 0.5)]));
          const wood = E + 'banner_base';
          const out = [...box(E + 'banner/base', 64, 0, 0, [-10, -32, -2, 20, 40, 1], f, hex(DYE[m[1]])), ...box(wood, 64, 0, 42, [-10, -32, -1, 20, 2, 2], f)];
          return m[2] ? out : out.concat(box(wood, 64, 44, 0, [-1, -30, -1, 2, 42, 2], f));
        }
        if (n === 'conduit') return box(E + 'conduit/base', 32, 0, 0, [5, 5, 5, 6, 6, 6], PX);
        if (n === 'end_portal') return [...plane(E + 'end_portal@0,0,32,32/256', 0.75, [40, 110, 120]), ...plane(E + 'end_portal@0,0,32,32/256', 0.375, [40, 110, 120])];
        if (n === 'end_gateway') return DIRS.map((d, i) => ({ p: CORNERS[d], uv: [[0, 0], [0, 1], [1, 1], [1, 0]], tex: E + 'end_portal@0,0,32,32/256', tint: [40, 110, 120], ti: -1, cull: i, shade: false, two: false }));
        if (n === 'decorated_pot') {
          const side = E + 'decorated_pot/decorated_pot_side@1,0,14,16/16', base = E + 'decorated_pot/decorated_pot_base', q = [], uv = [[0, 0], [0, 1], [1, 1], [1, 0]];
          for (const d of DIRS) {
            const flat = d === 'up' || d === 'down';
            q.push({ p: CORNERS[d].map(c => [c[0] ? 0.9375 : 0.0625, c[1], c[2] ? 0.9375 : 0.0625]), uv, tex: flat ? base + '@0,13,14,14/32' : side, ti: -1, cull: flat ? DI[d] : -1, shade: true, two: false });
          }
          return q.concat(box(base, 32, 0, 0, [4, 17, 4, 8, 3, 8], PX), box(base, 32, 0, 5, [5, 16, 5, 6, 1, 6], PX));
        }
        if (n === 'bell') return [...box(E + 'bell/bell_body', 32, 0, 0, [5, 6, 5, 6, 7, 6], PX), ...box(E + 'bell/bell_body', 32, 0, 13, [4, 4, 4, 8, 2, 8], PX)];
      }
      if ((m = /^(.+?)(_wall)?_hanging_sign$/.exec(n))) {
        const t = E + 'signs/hanging/' + m[1];
        const f = comp(PX, size(1, -1, -1), move(0, -0.3125, 0), turner(1, m[2] ? -yaw : -rot, O), move(0.5, 0.9375, 0.5));
        const q = [...box(t, 64, 0, 12, [-7, 0, -1, 14, 10, 2], f), ...box(t, 64, 14, 6, [-6, -6, 0, 12, 6, 0], f)];
        return m[2] ? q.concat(box(t, 64, 0, 0, [-8, -6, -2, 16, 2, 4], f)) : q;
      }
      if ((m = /^(.+?)(_wall)?_sign$/.exec(n))) {
        const s = 2 / 3, t = E + 'signs/' + m[1];
        const f = comp(PX, size(s, -s, -s), ...(m[2] ? [move(0, -0.3125, -0.4375)] : []), turner(1, m[2] ? -yaw : -rot, O), move(0.5, 0.5, 0.5));
        const q = box(t, 64, 0, 0, [-12, -14, -1, 24, 12, 2], f);
        return m[2] ? q : q.concat(box(t, 64, 0, 14, [-1, -2, -1, 2, 14, 2], f));
      }
      return null;
    }

    /* ── Fallback Guesses & Colour Heuristics ── */
    const WORDS = 'andesite 8d8f8a brass d9a441 copper c0694a zinc a9b8ae industrial 4d5055 railway 4a4640 track 6e665c shaft 9a9c98 cog a3794c girder 5f6266 pipe b06a48 tank b58a5e belt 3a3a3a casing 8a6b45 gold f2cf4a iron d6d6d6 steel 6f7378 netherite 443f42 diamond 63e6dc emerald 34c86a amethyst 8d68c8 quartz ebe5dd purpur ab7eaa end_ dcdf9e obsidian 17111f deepslate 505053 blackstone 2c262e granite 9a6b59 diorite c1c1c3 calcite dfe0dc tuff 6c6e66 limestone c9c3a8 scoria 5a4038 asurine 5a7f96 crimsite 7c3a35 ochrum b58b45 veridium 3f7468 stone 7f7f7f brick 96614f dark_oak 4b3218 oak a2834f spruce 735531 birch c4b37b jungle a07351 acacia a85a32 mangrove 763631 cherry e2b2ac bamboo c1ad50 crimson 65304a warped 2b6963 leaves 4f7a36 grass 7da75a glass b0d6db lamp e8c878 light e8d8a0 wood a2834f plank a2834f'.split(' ');
    function colour(name) {
      const n = split(name)[1];
      for (const k in DYE) if (n.startsWith(k + '_') || n.endsWith('_' + k)) return hex(DYE[k]).map(v => v * 0.85);
      for (let i = 0; i < WORDS.length; i += 2) if (n.includes(WORDS[i])) return hex(parseInt(WORDS[i + 1], 16));
      return [128, 126, 122];
    }

    const cuboid = (a, b) => DIRS.map((d, i) => {
      const p = CORNERS[d].map(c => c.map((v, k) => (v ? b[k] : a[k]) / 16));
      return { p, uv: p.map(onSide[i]), tex: null, ti: -1, cull: -1, shade: true, two: false };
    });

    const LIKE = [
      [/_slab$/, 'stone_slab'], [/_stairs$/, 'stone_stairs'], [/_fence_gate$/, 'oak_fence_gate'],
      [/_fence$/, 'oak_fence'], [/_wall$/, 'cobblestone_wall'], [/(_pane|_bars)$/, 'iron_bars'],
      [/_trapdoor$/, 'oak_trapdoor'], [/_door$/, 'oak_door'], [/_carpet$/, 'white_carpet'],
      [/_pressure_plate$/, 'stone_pressure_plate'], [/_button$/, 'stone_button'],
      [/_wall_torch$/, 'wall_torch'], [/_torch$/, 'torch'], [/(^|_)rail$/, 'rail'],
    ];

    async function guess(n, p) {
      for (const [re, v] of LIKE) {
        if (re.test(n)) {
          const c = await chosen('minecraft:' + v, p);
          if (!c) break;
          const q = [];
          for (const x of c.list) q.push(...(await placed(x)).qs);
          if (q.length) return q.map(x => ({ ...x, tex: null, ti: -1 }));
        }
      }
      const along = (a, r) => cuboid(['x', 'y', 'z'].map(k => (k === a ? 0 : 8 - r)), ['x', 'y', 'z'].map(k => (k === a ? 16 : 8 + r)));
      const ax = p.axis || (p.facing ? (/east|west/.test(p.facing) ? 'x' : /up|down/.test(p.facing) ? 'y' : 'z') : 'y');
      if (/(^|_)track$/.test(n)) return cuboid([0, 0, 0], [16, 1.5, 16]);
      if (/(^|_)shaft$/.test(n)) return along(ax, 2);
      if (/cogwheel$/.test(n)) {
        return [
          ...along(ax, 2),
          ...cuboid(...(ax === 'x' ? [[6, 0, 0], [10, 16, 16]] : ax === 'z' ? [[0, 0, 6], [16, 16, 10]] : [[0, 6, 0], [16, 10, 16]])),
        ];
      }
      if (/pipe$/.test(n)) {
        const o = cuboid([4, 4, 4], [12, 12, 12]), y = k => p[k] === 'true';
        if (y('west') || y('east')) o.push(...along('x', 4));
        if (y('north') || y('south')) o.push(...along('z', 4));
        if (y('up') || y('down')) o.push(...along('y', 4));
        return o;
      }
      if (/(chain|_sapling|_flower|_lever|_lamp_post|_candle)$/.test(n)) return cuboid([6, 0, 6], [10, 10, 10]);
      return null;
    }

    /** Returns { tintKind, tint } where:
     *  tintKind: 0=none, 1=grass (biome), 2=foliage (biome), 3=water (biome), 4=fixed */
    const FALLBACK_GRASS = [0x8e, 0xb9, 0x71], FALLBACK_LEAF = [0x71, 0xa7, 0x4d];
    function tintMeta(name, p) {
      const [ns, n] = split(name);
      if (n === 'redstone_wire') {
        const v = (Number(p.power) || 0) / 15;
        return { tintKind: 4, tint: [(v * 0.6 + (v ? 0.4 : 0.3)) * 255, Math.max(0, v * v * 0.7 - 0.5) * 255, 0] };
      }
      if (n === 'birch_leaves') return { tintKind: 4, tint: hex(0x80a755) };
      if (n === 'spruce_leaves') return { tintKind: 4, tint: hex(0x619961) };
      if (n === 'lily_pad') return { tintKind: 4, tint: hex(0x208030) };
      if (/_stem$/.test(n)) return { tintKind: 4, tint: hex(0xe0c71c) };
      if (/water/.test(n) || n === 'bubble_column') return { tintKind: 3, tint: null };
      if (/leaves|vine/.test(n)) return { tintKind: 2, tint: FALLBACK_LEAF };
      if (ns === 'minecraft' || /grass|fern|bush|moss|sugar_cane/.test(n)) return { tintKind: 1, tint: FALLBACK_GRASS };
      return { tintKind: 0, tint: [255, 255, 255] };
    }

    /* ── Copycats & Create Machine Heads ── */
    const FULL = [[0, 0, 0], [16, 16, 16]];
    const BACK = { up: 'down', down: 'up', north: 'south', south: 'north', east: 'west', west: 'east' };
    const LEFT = { north: 'west', west: 'south', south: 'east', east: 'north' };
    const cut = (x, d, a, b) => {
      const k = DI[d], i = k >> 1, lo = x[0].slice(), hi = x[1].slice();
      if (k & 1) { lo[i] = Math.max(lo[i], a); hi[i] = Math.min(hi[i], b); }
      else { lo[i] = Math.max(lo[i], 16 - b); hi[i] = Math.min(hi[i], 16 - a); }
      return [lo, hi];
    };
    const atBox = (...c) => { let x = FULL; for (let i = 0; i < c.length; i += 2) x = cut(x, c[i], 0, c[i + 1]); return x; };
    const bent = (f, turn) => DIRS.map(d => ({ p: CORNERS[d].map(c => turn(f(c))), tex: null, ti: -1, cull: -1, shade: true, two: false }));
    const NORTH = { north: 0, west: 90, south: 180, east: 270 };
    const VERT = { north: ['north', 'west'], east: ['east', 'north'], south: ['south', 'east'], west: ['west', 'south'] };

    async function shaped(n, p) {
      const f = p.facing || 'north', L = (+p.layers || 1) * 2, ax = Math.max(0, 'xyz'.indexOf(p.axis || 'y'));
      const y = p.half === 'top' || p.half === 'upper' ? 'up' : 'down';
      const mid = r => [[8 - r, 8 - r, 8 - r].map((v, i) => (i === ax ? 0 : v)), [8 + r, 8 + r, 8 + r].map((v, i) => (i === ax ? 16 : v))];
      const on = k => p[k] === 'true';
      const ends = [['west', 'east'], ['down', 'up'], ['north', 'south']][ax];
      const halves = (e, boxFn) => [['negative_layers', e[0]], ['positive_layers', e[1]]].filter(k => +p[k[0]]).map(([k, d]) => [k, cut(boxFn(+p[k] * 2), d, 0, 8)]);
      switch (n) {
        case 'copycat_block': return [['', FULL]];
        case 'copycat_panel': return [['', atBox(BACK[f], 3)]];
        case 'copycat_step': return [['', atBox(f, 8, y, 8)]];
        case 'copycat_slab': return [['bottom', ends[0]], ['top', ends[1]]].filter(k => p.type === 'double' || p.type === k[0]).map(k => [k[0], atBox(k[1], 8)]);
        case 'copycat_layer': return [['', atBox(BACK[f], L)]];
        case 'copycat_half_panel': return [['', atBox(f, 3, f === p.offset || BACK[f] === p.offset ? (/south|east/.test(p.offset) ? 'up' : 'down') : p.offset, 8)]];
        case 'copycat_slice': return [['', atBox(f, L, y, L)]];
        case 'copycat_vertical_slice': return [['', atBox(VERT[f][0], L, VERT[f][1], L)]];
        case 'copycat_vertical_step': return [['', atBox(VERT[f][0], 8, VERT[f][1], 8)]];
        case 'copycat_corner_slice': return [['', atBox(VERT[f][0], L, VERT[f][1], L, y, L)]];
        case 'copycat_board': return DIRS.filter(on).map(d => [d, atBox(d, 1)]);
        case 'copycat_byte': return ['bottom', 'top'].flatMap(v => ['north', 'south'].flatMap(a => ['west', 'east'].map(b => [`${v}_${a}${b}`, atBox(v === 'top' ? 'up' : 'down', 8, a, 8, b, 8)]))).filter(k => on(k[0]));
        case 'copycat_byte_panel': {
          const flat = f === 'up' || f === 'down', l = flat ? (f === 'up' ? 'east' : 'west') : LEFT[f];
          return ['bottom', 'top'].flatMap(v => ['left', 'right'].map(h => [v + '_' + h, atBox(f, 2, flat ? (v === 'top' ? 'north' : 'south') : (v === 'top' ? 'up' : 'down'), 8, h === 'left' ? l : BACK[l], 8)])).filter(k => on(k[0]));
        }
        case 'copycat_beam': case 'copycat_glass_fluid_pipe': return [['', mid(4)]];
        case 'copycat_shaft': return [['', mid(2)]];
        case 'copycat_flat_pane': return [['', cut(FULL, ends[0], 7, 9)]];
        case 'copycat_stacked_half_layer': return halves(['down', 'up'], v => atBox(f, v));
        case 'copycat_vertical_half_layer': return halves(/north|south/.test(f) ? ['west', 'east'] : ['north', 'south'], v => atBox(f, v));
        case 'copycat_half_layer': return halves(ends, v => atBox(y, v));
        case 'copycat_vertical_stairs': {
          const s = p.side === 'left' ? LEFT[f] : BACK[LEFT[f]];
          return [['', atBox(f, 8)], ['', cut(atBox(s, 8), f, 8, 16)]];
        }
        case 'copycat_ladder': {
          const b = atBox(BACK[f], 2), l = LEFT[f];
          return [...(on('rails') ? [cut(b, l, 1, 3), cut(b, l, 13, 15)] : []), ...(on('steps') ? [1, 5, 9, 13].map(v => cut(cut(b, l, 3, 13), 'down', v, v + 2)) : [])].map(x => ['', x]);
        }
        case 'copycat_vertical_slope': return [['', bent(c => [c[0] * (1 - c[2]), c[1], c[2]], turner(1, NORTH[f] || 0, MID))]];
        case 'copycat_slope': case 'copycat_slope_layer': {
          const k = +p.layers || 0, hi = k ? Math.min(1, k / 4) : 1, lo = k ? Math.max(0, k / 4 - 1) : 0;
          const t = turner(1, NORTH[f] || 0, MID);
          const q = bent(c => [c[0], c[1] * (hi + (lo - hi) * c[2]), c[2]], t);
          if (y === 'up') for (const x of q) x.p = x.p.map(c => [c[0], 1 - c[1], c[2]]).reverse();
          return [['', q]];
        }
        case 'multistate_copycat': {
          const partsOut = [];
          for (const d of DIRS) if (on(d)) partsOut.push([d, atBox(d, 4)]);
          if (!partsOut.length) {
            for (const v of ['bottom', 'top']) for (const a of ['north', 'south']) for (const b of ['west', 'east']) {
              const k = `${v}_${a}${b}`;
              if (on(k)) partsOut.push([k, atBox(v === 'top' ? 'up' : 'down', 8, a, 8, b, 8)]);
            }
          }
          return partsOut.length ? partsOut : [['', FULL]];
        }
      }
      const q = (await guess(n.replace(/^copycat_?/, 'x_'), p)) || cuboid([0, 0, 0], [16, 16, 16]);
      if (/cogwheel$/.test(n)) return [['shaft', q.slice(0, 6)], ['cogwheel', q.slice(6)]];
      return [['', q]];
    }

    const parseKey = key => {
      const kv = key.split(','), p = {};
      for (let i = 1; i < kv.length; i++) {
        const e = kv[i].indexOf('=');
        if (e >= 0) p[kv[i].slice(0, e)] = kv[i].slice(e + 1);
      }
      return [kv[0], p];
    };

    const looks = memo(async key => {
      const [name, p] = parseKey(key);
      const ch = await chosen(name, p);
      const out = [], tm = tintMeta(name, p);
      const side = [null, null, null, null, null, null];
      let any = null;
      if (ch) {
        for (const v of ch.list) {
          const r = await placed(v);
          out.push(...r.qs);
          if (r.m && !any) any = face0(r.m);
        }
      }
      for (const q of out) {
        const n = normal(q.p), s = n ? sideOf(n) : -1;
        if (s >= 0 && (!side[s] || n[3] > side[s].a + 1e-6)) side[s] = { a: n[3], q };
      }
      if (!any) any = out.length ? out[0].tex : null;
      const rgb = any ? null : colour(name), clear = /glass/.test(name) ? 2 : 0;
      return side.map((x, s) => {
        if (!x) return { at: pt => onSide[s](pt), tex: any, rgb, clear, tint: null, tintKind: 0 };
        const { q } = x, c = q.p.map(onSide[s]), [a, b, d] = c, u = q.uv;
        const e = [b[0] - a[0], b[1] - a[1]], g = [d[0] - b[0], d[1] - b[1]];
        const det = e[0] * g[1] - e[1] * g[0] || 1e-9;
        const lo = [0, 1].map(i => Math.min(...c.map(v => v[i])));
        const hi = [0, 1].map(i => Math.max(...c.map(v => v[i])));
        const isTinted = q.tint || q.ti >= 0;
        return {
          tex: q.tex, rgb, clear,
          tint: q.tint || (q.ti >= 0 ? tm.tint : null),
          tintKind: q.tint ? 4 : (isTinted ? tm.tintKind : 0),
          at: pt => {
            const v = onSide[s](pt).map((t, i) => Math.max(lo[i], Math.min(hi[i], t)) - a[i]);
            const k = (v[0] * g[1] - v[1] * g[0]) / det, l = (e[0] * v[1] - e[1] * v[0]) / det;
            return [0, 1].map(i => u[0][i] + (u[1][i] - u[0][i]) * k + (u[2][i] - u[1][i]) * l);
          },
        };
      });
    });

    async function skinned(list, looksOf) {
      const boxes = list.filter(x => x[1].length === 2 && Array.isArray(x[1][0]));
      const out = [], in01 = v => Math.max(0, Math.min(1, v));
      for (const [part, s] of list) {
        const isBox = boxes.some(x => x[1] === s);
        const face = await looks(looksOf(part));
        for (const q of isBox ? cuboid(s[0], s[1]) : s) {
          const n = normal(q.p);
          if (!n) continue;
          const a = n.slice(0, 3).map(Math.abs);
          const i = a[1] >= Math.max(a[0], a[2]) - 0.01 ? 1 : a[0] > a[2] ? 0 : 2;
          const d = i * 2 + (n[i] > 0 ? 0 : 1);
          if (isBox && boxes.some(([, o]) => o !== s && (d & 1 ? o[1][i] === s[0][i] : o[0][i] === s[1][i]) && [0, 1, 2].every(k => k === i || (o[0][k] <= s[0][k] && o[1][k] >= s[1][k])))) continue;
          const f = face[d];
          out.push({
            ...q,
            uv: q.p.map(c => f.at(c.map(in01))),
            tex: f.tex, rgb: f.rgb, clear: f.clear,
            tint: f.tint, tintKind: f.tintKind || 0, ti: -1,
          });
        }
      }
      return out;
    }

    const BASE_COPYCAT = 'create:copycat_base';
    async function copycat(key) {
      stats.copycats++;
      const [head, ...r] = key.split('|');
      const [name, p] = parseKey(head);
      const n = split(name)[1];
      const matsMap = {};
      let any = null;
      for (const x of r) {
        const i = x.indexOf('>');
        if (i >= 0) {
          const slot = x.slice(0, i), val = x.slice(i + 1);
          if (val) { matsMap[slot] = val; any = any || val; }
        }
      }
      if (name === 'railways:copycat_headstock') {
        const q = await bit(null, name, p);
        const face = await looks(matsMap[''] || any || BASE_COPYCAT);
        return (matsMap[''] || any)
          ? q.map(x => {
              if (!x.tex || !/copycat/.test(x.tex)) return x;
              const f = face[Math.max(0, sideOf(normal(x.p) || [1, 0, 0]))];
              return {
                ...x,
                uv: x.p.map(c => f.at(c.map(v => Math.max(0, Math.min(1, v))))),
                tex: f.tex, rgb: f.rgb, clear: f.clear, tint: f.tint, tintKind: f.tintKind || 0,
              };
            })
          : q;
      }
      return skinned(
        await shaped(n, p),
        part => matsMap[part] || matsMap[''] || (part && any && !/bottom|top|layers|cog|shaft|up|down|east|west|north|south/.test(part) ? any : (any && n === 'multistate_copycat' ? BASE_COPYCAT : BASE_COPYCAT)),
      );
    }

    async function bit(id, name, p, ...f) {
      const ids = id ? [{ model: id }] : ((await chosen(name, p)) || { list: [] }).list;
      const out = [], go = comp(...f);
      for (const v of ids) {
        for (const q of (await placed(v)).qs) out.push(f.length ? { ...q, p: q.p.map(go), cull: -1 } : q);
      }
      return out;
    }

    const partFn = (id, ...f) => bit(id, null, null, ...f);
    const HANG = { south: 0, west: -90, north: 180, east: 90 };
    const facing = (f, up, down, flat) => [turner(0, f === 'up' ? up : f === 'down' ? down : flat, MID), turner(1, HANG[f] || 0, MID)];

    async function heads(name, p) {
      const c = 'create:block/', f = p.facing, k = name.startsWith('create:') ? name.slice(7) : '';
      const first = p.axis_along_first === 'true';
      if (!f) return [];
      if (k === 'mechanical_drill') return partFn(c + 'mechanical_drill/head', ...facing(f, -90, 90, 0));
      if (k === 'mechanical_saw') {
        const v = f === 'up' || f === 'down';
        return partFn(`${c}mechanical_saw/blade_${v ? 'vertical' : 'horizontal'}_inactive`, ...(v && first ? [turner(1, 90, MID)] : []), ...facing(f, -90, 90, 0));
      }
      if (k === 'deployer') {
        const z = first !== /north|south/.test(f);
        return [...(await partFn(c + 'deployer/pole', turner(2, z ? 90 : 0, MID), ...facing(f, 270, 90, 0))), ...(await partFn(c + 'deployer/hand_pointing', ...facing(f, 270, 90, 0)))];
      }
      if (k === 'mechanical_harvester') return partFn(c + 'mechanical_harvester/blade', turner(1, HANG[f] || 0, MID));
      if (k === 'mechanical_roller') {
        const d = NRM[DI[f]], y = HANG[f] || 0;
        return [
          ...(await partFn(c + 'mechanical_roller/wheel', turner(1, 90, O), move(0, -0.5, 0.5), turner(1, y, MID), move((d[0] * 17) / 16, -0.25, (d[2] * 17) / 16))),
          ...(await partFn(c + 'mechanical_roller/frame', turner(1, y + 180, MID), move(0, -0.25, 0))),
        ];
      }
      if (/^portable_(storage|fluid)_interface$/.test(k)) {
        return [
          ...(await partFn(`${c}${k}/block_middle`, move(0, 0.375, 0), ...facing(f, 0, 180, 90))),
          ...(await partFn(`${c}${k}/block_top`, ...facing(f, 0, 180, 90))),
        ];
      }
      if (k === 'encased_fan') return partFn(c + 'encased_fan/propeller', ...facing(BACK[f], -90, 90, 0));
      return [];
    }

    /* ── Block State Compilation ── */
    const groups = new Map();
    const groupOf = k => { let g = groups.get(k); if (!g) { g = groups.size + 1; groups.set(k, g); } return g; };
    const near = (a, b) => Math.abs(a - b) < 0.002;

    function lie(q, s) {
      for (let flip = 0; flip < 2; flip++) {
        for (let turn = 0; turn < 4; turn++) {
          if (q.p.every((p, i) => {
            let [a, b] = onSide[s](p);
            if (flip) a = 1 - a;
            const [x, y] = [[a, b], [1 - b, a], [1 - a, 1 - b], [b, 1 - a]][turn];
            return near(x, q.uv[i][0]) && near(y, q.uv[i][1]);
          })) return [turn, flip];
        }
      }
      return null;
    }

    const waterCache = new Map();
    async function liquid(kind) {
      const t = await image(`minecraft:block/${kind}_still`);
      const w = kind === 'water';
      const tk = w ? 3 : 0;
      const m = material({
        t,
        rgb: t ? null : (w ? [185, 185, 185] : [212, 90, 18]),
        tint: null,
        tintKind: tk,
        mode: w ? 2 : 0,
        liquid: 1,
      });
      return {
        cube: [m, m, m, m, m, m],
        cubeTint: [tk, tk, tk, tk, tk, tk],
        trans: w,
        hide: [0, 0, 0, 0, 0, 0],
        group: groupOf(kind),
        liquid: true,
        waterOcc: w,
        waterMat: w ? m : undefined,
        q: new Int32Array(0),
        qm: [],
        far: [m, m, m, m, m, m],
        farTint: [tk, tk, tk, tk, tk, tk],
        farTrans: w,
        farSee: w,
        vol: 1,
      };
    }

    async function customFluid(name, texId, fallbackRgb, forceTrans) {
      const t = texId ? await image(texId) : null;
      const isTrans = forceTrans !== undefined ? forceTrans : (t ? t.mode === 2 : false);
      const m = material({
        t,
        rgb: t ? null : fallbackRgb,
        tint: null,
        tintKind: 0,
        mode: isTrans ? 2 : 0,
        liquid: 1,
      });
      return {
        cube: [m, m, m, m, m, m],
        cubeTint: [0, 0, 0, 0, 0, 0],
        trans: isTrans,
        hide: [0, 0, 0, 0, 0, 0],
        group: groupOf(name),
        liquid: true,
        waterOcc: false,
        q: new Int32Array(0),
        qm: [],
        far: [m, m, m, m, m, m],
        farTint: [0, 0, 0, 0, 0, 0],
        farTrans: isTrans,
        farSee: isTrans,
        vol: 1,
      };
    }

    async function ensureWaterMat() {
      let l = waterCache.get('water');
      if (!l) { l = liquid('water'); waterCache.set('water', l); }
      const st = await l;
      return st.cube[0];
    }

    const ctCells = memo(async k => {
      const [sIdxStr, cStr] = k.split(' ');
      const sIdx = Number(sIdxStr), c = Number(cStr);
      const S = ctSheets[sIdx];
      if (!S) return null;
      const gridN = { O: 8, R: 4, M: 4, L: 4 }[S.kind] || 2;
      const m = await sheet(S.sheet);
      if (!m || m.w < gridN || m.h < gridN) return null;
      const cellSz = Math.floor(m.w / gridN);
      const col = c & 7, row = c >> 3;
      if ((col + 1) * cellSz > m.w || (row + 1) * cellSz > m.h) return null;
      const d = new Uint8Array(cellSz * cellSz * 4);
      for (let y = 0; y < cellSz; y++) {
        const a = ((row * cellSz + y) * m.w + col * cellSz) * 4;
        d.set(m.d.subarray(a, a + cellSz * 4), y * cellSz * 4);
      }
      const t = { id: 'ct ' + k, w: cellSz, h: cellSz, d, layer: -1, su: 1, sv: 1 };
      const r = regionStats(t, 0, 0, 1, 1);
      t.avg = r.avg;
      t.mode = r.mode;
      stats.ctTilesCreated++;
      return t;
    });

    async function joint(key) {
      // Reserve texture layers and material table slots for base blocks & dynamic KT1d bodies
      // so connected-texture variants can never starve Copycat disguises or ships.
      if (layers >= maxLayers - Math.min(400, Math.floor(maxLayers / 4)) || nMat >= 6500) return null;
      const partsKey = key.split('|');
      const lookIdx = Number(partsKey[1]);
      const maskVal = Number(partsKey[3]);
      const fl = faceLooks[lookIdx];
      if (!fl) return null;
      const [sIdx, turn, flip, tint, tintKind, mode] = fl;
      const S = ctSheets[sIdx];
      if (!S) return null;
      const C = CELLS[S.kind];
      if (!C) return null;
      const cellIdx = C.l[C.of[maskVal & 255]];
      const t = await ctCells(`${sIdx} ${cellIdx}`);
      if (!t) return null;
      return { m: material({ t, tint, tintKind, mode, turn, flip }) };
    }

    function joints(st, name, p, list, cube, drawn) {
      if (!byCtName.size) return;
      const l = [];
      const copy = /copycat/.test(name);
      for (const x of list) {
        const o = x.t && byCtName.get(x.t.id);
        if (!o || o.I === undefined || x.t.su !== 1 || x.t.sv !== 1) continue;
        const S = ctSheets[o.I];
        const P = x.q.p, U = x.q.uv;
        const way = (i, a) => {
          let d = 0;
          for (const [e, s] of [[1, U[0][i] - U[1][i]], [3, U[0][i] - U[3][i]]]) {
            let n2 = 0;
            for (let k = 0; k < 3; k++) n2 += (P[e][k] - P[0][k]) ** 2;
            if (n2 > 1e-9) d -= (s * (P[e][a] - P[0][a])) / n2;
          }
          return d;
        };
        const code = i => {
          let b = -1, v = 0;
          for (let a = 0; a < 3; a++) {
            const d = way(i, a);
            if (Math.abs(d) > Math.abs(v) + 1e-6) { v = d; b = a; }
          }
          return b < 0 ? -1 : b * 2 + (v < 0 ? 1 : 0);
        };
        const r = code(0), d = code(1);
        if (r < 0 || d < 0 || (r >> 1) === (d >> 1)) continue;
        const flat = x.s === 2 || x.s === 3;
        const whole = x.s >= 0 && x.lo.every(v => near(v, 0)) && x.hi.every(v => near(v, 1));
        if (/_catwalk$/.test(S.name) ? !flat : /_window$|sheet_metal$/.test(S.name) && !S.name.startsWith('railways:') && flat) continue;
        if (!whole && !S.part && !copy) continue;
        const at = cube ? cube.indexOf(x) : -1;
        const qIdx = drawn.indexOf(x);
        if (at < 0 && qIdx < 0) continue;
        const tk = x.tintKind >= 1 && x.tintKind <= 3 ? x.tintKind : 0;
        const addLook = sIdx => faceLooks.push([
          sIdx,
          at >= 0 ? x.lie[0] : 0,
          at >= 0 ? x.lie[1] : 0,
          x.tint,
          tk,
          at >= 0 && st.trans ? 2 : x.r.mode,
        ]) - 1;
        l.push({
          i: at >= 0 ? at : 6 + qIdx,
          n: o.n,
          k: S.kind,
          s: x.s,
          z: x.s >= 0 ? Math.round(P[0][x.s >> 1] * 64) : 0,
          r,
          d,
          whole: whole || copy,
          mix: S.part && S.kind === 'R',
          turned: S.kind !== 'O',
          def: qIdx < 0 ? -1 : st.q[qIdx * 6],
          look: addLook(o.I),
          wide: o.L === undefined ? -1 : addLook(o.L),
        });
      }
      if (!l.length) return;
      st.ct = l;
      if (/item_vault$|_shipping_container$/.test(name)) {
        st.many = { name, axis: p.axis === 'z' ? 2 : 0, large: p.large === 'true' };
      } else if (/fluid_tank$|fuel_tank$|modular_accumulator$/.test(name)) {
        st.many = { name, axis: 1, bottom: p.bottom === 'true', top: p.top === 'true' };
      }
    }

    async function build(key) {
      if (key.startsWith('ct|')) return joint(key);
      const basePart = key.split('|')[0];
      const [name, p] = parseKey(basePart);
      if (AIRS.has(name)) return null;
      const [ns, n] = split(name);
      const kind = ns !== 'minecraft' ? '' : (n === 'water' || n === 'bubble_column') ? 'water' : n === 'lava' ? 'lava' : '';
      if (kind) {
        let l = waterCache.get(kind);
        if (!l) { l = liquid(kind); waterCache.set(kind, l); }
        return l;
      }
      if (MODDED_FLUIDS[name]) {
        let l = waterCache.get(name);
        if (!l) {
          const mf = MODDED_FLUIDS[name];
          l = customFluid(name, mf.tex, mf.rgb, mf.trans);
          waterCache.set(name, l);
        }
        return l;
      }
      const waterlogged = ALWAYS_WATERLOGGED.has(name) || p.waterlogged === 'true';
      const waterMat = waterlogged ? await ensureWaterMat() : undefined;
      if (/^(create|copycats|railways):.*copycat(?!.*(_base|_bars|_vent))/.test(name) || key.includes('|')) {
        const q = await copycat(key);
        return q.length ? finish(name, n, p, q, null, null, false, waterlogged, waterMat) : null;
      }
      const ch = await chosen(name, p);
      let quads = [], pic = null, loose = false;
      if (ch) {
        for (const v of ch.list) {
          const r = await placed(v);
          quads.push(...r.qs);
          if (r.m && !pic) pic = face0(r.m);
        }
      }
      const sp = special(name, p);
      if (sp && (n === 'bell' || !quads.length)) quads.push(...sp);
      if (quads.length && ns === 'create') quads.push(...(await heads(name, p)));
      let plain = null;
      if (!quads.length) {
        // Modded fluid block with empty model and fluid particle texture
        if (pic && /\/fluid\//.test(pic)) {
          let l = waterCache.get(name);
          if (!l) { l = customFluid(name, pic, colour(name), undefined); waterCache.set(name, l); }
          return l;
        }
        if (ns === 'minecraft' && ch) return null;
        const g = await guess(n, p);
        plain = pic ? null : colour(name);
        quads = g || (pic && ch ? cuboid([2, 0, 2], [14, 14, 14]) : cuboid([0, 0, 0], [16, 16, 16]));
        loose = !g;
        for (const q of quads) q.tex = pic;
      }
      return finish(name, n, p, quads, plain, ch, loose, waterlogged, waterMat);
    }

    async function finish(name, n, p, quads, plain, ch, loose, waterlogged, waterMat) {
      const list = [], tm = tintMeta(name, p);
      for (const q of quads) {
        const nn = normal(q.p);
        if (!nn) continue;
        const t = q.tex ? await image(q.tex) : null;
        const us = q.uv.map(v => v[0]), vs = q.uv.map(v => v[1]);
        const r = t
          ? regionStats(t, Math.min(...us), Math.min(...vs), Math.max(...us), Math.max(...vs))
          : { avg: q.rgb || plain || colour(name), seen: 1, mode: q.clear || (/glass/.test(n) ? 2 : 0) };
        if (r.seen < 0.004) continue;
        const s = sideOf(nn), ax = s >> 1;
        let on = false, lo, hi;
        if (s >= 0) {
          const [a, b] = UNIT[s];
          on = q.p.every(c => near(c[ax], s & 1 ? 0 : 1));
          lo = [Math.min(...q.p.map(c => c[a])), Math.min(...q.p.map(c => c[b]))];
          hi = [Math.max(...q.p.map(c => c[a])), Math.max(...q.p.map(c => c[b]))];
        }
        const rect = on && near(nn[3], (hi[0] - lo[0]) * (hi[1] - lo[1]));
        const whole = rect && lo.every(v => near(v, 0)) && hi.every(v => near(v, 1));
        const tk = q.tintKind !== undefined ? q.tintKind : (q.tint ? 4 : (q.ti >= 0 ? tm.tintKind : 0));
        const tRgb = q.tint || (q.ti >= 0 ? tm.tint : null);
        list.push({
          q, t, r, n: nn, s, on, lo, hi, rect, whole,
          lie: whole ? lie(q, s) : null,
          tint: tRgb,
          tintKind: tk,
        });
      }
      if (!list.length) return null;
      const cube = [0, 1, 2, 3, 4, 5].map(s => list.find(x => x.whole && x.s === s && x.lie));
      let solid = cube.every(Boolean);
      // Mixed opaque + translucent full cubes (e.g. opaque top/bottom with translucent glass sides)
      // must emit opaque faces in the opaque pass and translucent faces in the translucent pass.
      const mixedCubeTrans = solid && cube.some(x => x.r.mode === 2) && !cube.every(x => x.r.mode === 2);
      if (mixedCubeTrans) solid = false;
      const makeMat = (x, o) => material({
        t: x.t,
        rgb: x.t ? null : x.r.avg,
        tint: x.tint,
        tintKind: x.tintKind,
        mode: x.t ? x.r.mode : 3,
        ...o,
      });
      const st = {
        cube: null,
        cubeTint: [0, 0, 0, 0, 0, 0],
        trans: false,
        hide: [0, 0, 0, 0, 0, 0],
        group: loose ? groupOf('?') : 0,
        liquid: false,
        waterOcc: !!waterlogged,
        waterMat: waterlogged ? waterMat : undefined,
        q: null,
        qm: [],
        far: null,
        farTint: [0, 0, 0, 0, 0, 0],
        farTrans: false,
        farSee: ALWAYS_WATERLOGGED.has(name),
        vol: 1,
      };
      if (solid) {
        const side = (x, s, o) => makeMat(x, { turn: x.lie[0], flip: x.lie[1], random: ch && ch.rnd && (s === 2 || s === 3), ...o });
        st.trans = cube.every(x => x.r.mode === 2);
        if (cube.some(x => x.r.mode)) st.group = st.group || groupOf(name);
        st.cube = cube.map((x, s) => side(x, s, st.trans && x.t ? { mode: 2 } : null));
        st.cubeTint = cube.map(x => (x.tintKind >= 1 && x.tintKind <= 3 ? x.tintKind : 0));
        st.far = cube.map((x, s) => side(x, s, x.t && !st.trans ? { mode: 0 } : x.t ? { mode: 2 } : null));
        st.farTint = st.cubeTint.slice();
        st.farTrans = st.farSee = st.trans;
        if (/glass|window/.test(n) && !st.trans && st.group) { st.far = st.cube; st.farSee = true; }
        if (!loose) st.hide = cube.map(x => (x.r.mode ? 0 : 1));
      } else if (mixedCubeTrans || /(_pane|_bars|glass|window)$/.test(n) || n === 'nether_portal') {
        st.group = groupOf(name);
      }

      const drawn = [];
      const rows = [null, null, null, null, null, null];
      const q = [], masks = new Map();
      const bits = x => {
        const o = new Uint16Array(16);
        for (let v = 0; v < 16; v++) {
          if ((v + 0.5) / 16 > x.lo[1] && (v + 0.5) / 16 < x.hi[1]) {
            for (let u = 0; u < 16; u++) {
              if ((u + 0.5) / 16 > x.lo[0] && (u + 0.5) / 16 < x.hi[0]) o[v] |= 1 << u;
            }
          }
        }
        return o;
      };
      let vol = 0;
      const mn = [1, 1, 1], mx = [0, 0, 0];
      for (const x of list) {
        const P = x.q.p;
        for (const c of P) for (let i = 0; i < 3; i++) { mn[i] = Math.min(mn[i], c[i]); mx[i] = Math.max(mx[i], c[i]); }
        vol += (x.n[3] * (x.n[0] * (P[0][0] + P[2][0]) + x.n[1] * (P[0][1] + P[2][1]) + x.n[2] * (P[0][2] + P[2][2]))) / 6;
        if (solid && cube.includes(x)) continue;
        let cull = -1, mi = -1, pts = P;
        if (x.on && !x.q.two) {
          cull = x.s;
          const b = bits(x);
          if (b.some(v => v !== 0xffff)) {
            const k = b.join();
            mi = masks.get(k);
            if (mi === undefined) { mi = st.qm.length; masks.set(k, mi); st.qm.push(b); }
          }
          if (!solid && !loose && x.rect && x.r.mode === 0) {
            const r = rows[x.s] || (rows[x.s] = new Uint16Array(16));
            for (let i = 0; i < 16; i++) r[i] |= b[i];
          }
        } else if (x.q.cull >= 0) {
          cull = x.q.cull;
        }
        if (solid && x.on) pts = P.map(c => c.map((v, i) => v + x.n[i] * 0.008));
        const cu = (Math.min(...x.q.uv.map(v => v[0])) + Math.max(...x.q.uv.map(v => v[0]))) / 2;
        const cv = (Math.min(...x.q.uv.map(v => v[1])) + Math.max(...x.q.uv.map(v => v[1]))) / 2;
        const su = x.t ? x.t.su : 1, sv = x.t ? x.t.sv : 1;
        const uv = x.q.uv.map(v => [(cu + (v[0] - cu) * 0.996) * su, (cv + (v[1] - cv) * 0.996) * sv]);
        const N = x.n;
        const shade = x.q.shade === false ? 1 : N[0] * N[0] * 0.6 + N[1] * N[1] * (N[1] > 0 ? 1 : 0.5) + N[2] * N[2] * 0.8;
        const tk = x.tintKind >= 1 && x.tintKind <= 3 ? x.tintKind : 0;
        drawn.push(x);
        q.push(
          allocDef(pts, uv, N, x.q.two ? -shade : shade),
          makeMat(x, null),
          cull,
          x.r.mode === 2 ? 1 : 0,
          mi,
          tk,
        );
      }
      if (!solid) {
        st.hide = rows.map(r => (!r ? 0 : r.every(v => v === 0xffff) ? 1 : r));
        const bb = (mx[0] - mn[0]) * (mx[1] - mn[1]) * (mx[2] - mn[2]);
        st.vol = Math.max(0.01, Math.min(1, vol < 0.02 ? Math.max(vol, bb * 0.15) : vol));
        st.farTint = [0, 0, 0, 0, 0, 0];
        st.far = NRM.map((d, fIdx) => {
          let best = null, ba = -1;
          for (const x of list) {
            const k = x.n[0] * d[0] + x.n[1] * d[1] + x.n[2] * d[2];
            const a = x.n[3] * x.r.seen * (x.q.two ? Math.abs(k) : k) + (k > 0.5 ? 0.001 : 0);
            if (a > ba) { ba = a; best = x; }
          }
          const tk = best.tintKind >= 1 && best.tintKind <= 3 ? best.tintKind : 0;
          st.farTint[fIdx] = tk;
          if (best.r.mode === 2) {
            st.farTrans = st.farSee = true;
            return makeMat(best, null);
          }
          return material({
            rgb: best.r.avg,
            tint: best.tint,
            tintKind: best.tintKind,
            mode: 3,
          });
        });
      }
      st.q = Int32Array.from(q);
      joints(st, name, p, list, solid ? cube : null, drawn);
      stats.statesResolved++;
      return st;
    }

    const compile = memo(key => build(key).catch(() => null));

    return {
      async states(keys) {
        const res = await Promise.all(keys.map(compile));
        flush();
        return res;
      },
      fetchAsset,
      stats,
    };
  }

  /* ── Worker Message Loop ── */
  if (typeof WorkerGlobalScope !== 'undefined' && G instanceof WorkerGlobalScope) {
    let lib = null;
    let resolveReady = null;
    const ready = new Promise(r => { resolveReady = r; });

    async function handlePortMessage(port, msg) {
      await ready;
      let states;
      try {
        states = await lib.states(msg.keys);
      } catch (_e) {
        states = msg.keys.map(() => null);
      }
      port.postMessage({ id: msg.id, states });
    }

    G.onmessage = async e => {
      const m = e.data;
      if (m.baseUrl) BASE = String(m.baseUrl).replace(/\/?$/, '/');
      if (m.port) {
        const port = m.port;
        port.onmessage = ev => handlePortMessage(port, ev.data);
        return;
      }
      if (!m.init) return;
      let ctIndex = [];
      try {
        const res = await fetch(BASE + 'api/assets/ct-index', { cache: 'no-store' });
        if (res.ok) ctIndex = await res.json();
      } catch (_e) { /* optional */ }
      lib = createLibrary(
        o => G.postMessage(o, [o.mats.d.buffer, o.defs.d.buffer, ...o.tex.map(t => t[1].buffer)]),
        m.maxLayers || 2048,
        ctIndex,
      );
      try {
        const beamBytes = await lib.fetchAsset('assets/minecraft/textures/entity/beacon_beam.png');
        if (beamBytes instanceof Uint8Array) {
          const im = decodePng(beamBytes);
          G.postMessage({ beam: { w: im.w, h: im.h, d: im.d.buffer } }, [im.d.buffer]);
        }
      } catch (_e) { /* optional */ }
      resolveReady();
      G.postMessage({ ready: true, stats: { ...lib.stats } });
    };
  }
})(typeof self !== 'undefined' ? self : globalThis);
