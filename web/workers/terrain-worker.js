/* Kryeit Spectrum Local Prototype — Terrain Decoding & Meshing Worker
   Runs inside a Web Worker pool off the main thread.
   Fetches KT1f/KT1r + KT1b directly, decompresses raw-deflate parts, resolves
   Copycat overrides per voxel into distinct local state IDs without mutating
   Part 0 state IDs, samples KT1b 4x4x4 biomes across LOD 0..5, runs biome-aware
   greedy meshing, and transfers Uint32Array q + Uint32Array tint Transferables. */
'use strict';

(function (G) {
  const YB = -4;
  const NY = 32;
  const AIRS = /^minecraft:(air|cave_air|void_air|light|barrier|structure_void)$/;
  const td = new TextDecoder();

  /* ── RFC 1951 Inflate + Native DecompressionStream ── */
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
  let infOut = new Uint8Array(1 << 18);
  function growOut(n) {
    if (n > 1 << 27) throw Error('deflate overflow');
    const o = new Uint8Array(Math.max(n, infOut.length * 2));
    o.set(infOut);
    infOut = o;
  }

  function inflateSync(d, p, end) {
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
      if (type === 3) throw Error('bad deflate block');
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
          if (!l) throw Error('bad huffman');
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
        if (!l) throw Error('bad litlen');
        hold >>>= l; bits -= l;
        let s = e >> 4;
        if (s < 256) { infOut[op++] = s; continue; }
        if (s === 256) break;
        s -= 257;
        const len = LB[s] + get(LX[s]);
        need(15);
        e = dt[hold & dm]; l = e & 15;
        if (!l) throw Error('bad dist');
        hold >>>= l; bits -= l;
        s = e >> 4;
        const from = op - DB[s] - get(DX[s]);
        if (from < 0) throw Error('bad back-ref');
        for (let i = 0; i < len; i++) infOut[op++] = infOut[from + i];
      }
    } while (!last);
    return infOut.slice(0, op);
  }

  let useJsUnzip = typeof DecompressionStream === 'undefined';
  async function unzipRaw(d) {
    if (!useJsUnzip) {
      try {
        const stream = new Blob([d]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
        return new Uint8Array(await new Response(stream).arrayBuffer());
      } catch (e) {
        if (e instanceof TypeError && /format|deflate-raw/i.test(e.message)) useJsUnzip = true;
        else throw e;
      }
    }
    return inflateSync(d, 0, d.length);
  }

  /* ── Block State Tables (Immutable Part 0 + Per-Voxel Copycat Joined States) ── */
  const stateId = new Map();
  const stateKeyById = [''];
  const fresh = [];
  const gone = new Uint8Array(65536);

  let nState = 1, cap = 4096, nGone = 0;
  let sMat = new Uint16Array(cap * 6), sFar = new Uint16Array(cap * 6), sHide = new Uint16Array(cap * 6);
  let sCubeTint = new Uint8Array(cap * 6), sFarTint = new Uint8Array(cap * 6);
  let sBits = new Uint8Array(cap), sGroup = new Uint16Array(cap), sVol = new Float32Array(cap);
  const sQuads = [null];
  const sCt = [null], sMany = [null];
  const joinedStates = new Map();
  let waterMatId = -1;
  const CUBE = 1, SOLID = 2, TRANS = 4, LIQUID = 8, FARSEE = 16, FARTRANS = 32, PLAIN = 64, WATER_OCC = 128;
  const sLook = new Uint8Array(65536), sLookFar = new Uint8Array(65536);

  const maskNo = new Map(), masks = [null, null], inside = new Map();
  function maskOf(m) {
    const k = m.join();
    let i = maskNo.get(k);
    if (i === undefined) { i = masks.length; masks.push(m); maskNo.set(k, i); }
    return i;
  }
  function within(a, b) {
    if (a === b) return true;
    const k = a * 65536 + b;
    let r = inside.get(k);
    if (r === undefined) {
      r = true;
      const x = masks[a], y = masks[b];
      for (let i = 0; i < 16; i++) if (x[i] & ~y[i]) { r = false; break; }
      inside.set(k, r);
    }
    return r;
  }

  function allocStateSlot() {
    const id = nState++;
    if (id >= 65535) throw Error('too many block states');
    if (id >= cap) {
      const grow = (A, o) => { const x = new A(o.length * 2); x.set(o); return x; };
      cap *= 2;
      sMat = grow(Uint16Array, sMat);
      sFar = grow(Uint16Array, sFar);
      sHide = grow(Uint16Array, sHide);
      sCubeTint = grow(Uint8Array, sCubeTint);
      sFarTint = grow(Uint8Array, sFarTint);
      sBits = grow(Uint8Array, sBits);
      sGroup = grow(Uint16Array, sGroup);
      sVol = grow(Float32Array, sVol);
    }
    return id;
  }

  function newState(key) {
    const id = allocStateSlot();
    stateId.set(key, id);
    stateKeyById[id] = key;
    fresh.push([id, key]);
    return id;
  }

  function learn(id, s) {
    if (!s) { gone[id] = 1; nGone++; return; }
    const full = s.hide.every(h => h === 1);
    sBits[id] =
      (s.cube ? CUBE : 0) |
      (full ? SOLID : 0) |
      (s.trans ? TRANS : 0) |
      (s.liquid ? LIQUID : 0) |
      (s.farSee ? FARSEE : 0) |
      (s.farTrans ? FARTRANS : 0) |
      (full && s.cube && !s.q.length ? PLAIN : 0) |
      (s.waterOcc ? WATER_OCC : 0);
    sGroup[id] = s.group;
    sVol[id] = s.vol;
    if (s.waterMat !== undefined && s.waterMat >= 0) waterMatId = s.waterMat;
    for (let f = 0; f < 6; f++) {
      if (s.cube) sMat[id * 6 + f] = s.cube[f];
      sFar[id * 6 + f] = s.far[f];
      sCubeTint[id * 6 + f] = s.cubeTint ? s.cubeTint[f] : 0;
      sFarTint[id * 6 + f] = s.farTint ? s.farTint[f] : 0;
      sHide[id * 6 + f] = typeof s.hide[f] === 'number' ? s.hide[f] : maskOf(s.hide[f]);
    }
    if (s.q.length) {
      const own = s.qm.map(maskOf);
      const q = s.q.slice();
      for (let i = 4; i < q.length; i += 6) q[i] = q[i] < 0 ? 1 : own[q[i]];
      sQuads[id] = q;
    } else {
      sQuads[id] = null;
    }
    sLook[id] = (s.cube ? 1 : 0) | (full ? 2 : 0) | (s.q.length ? 4 : 0);
    sLookFar[id] = 1 | (s.farSee ? 0 : 2);
    sCt[id] = s.ct || null;
    sMany[id] = s.many || null;
  }

  function twinState(id, overrides) {
    const k = id + ':' + overrides.map(o => `${o[0]}=${o[1]}`).join(',');
    let n = joinedStates.get(k);
    if (n !== undefined) return n;
    if (nState > 60000) return id;
    n = allocStateSlot();
    joinedStates.set(k, n);
    for (let f = 0; f < 6; f++) {
      sMat[n * 6 + f] = sMat[id * 6 + f];
      sFar[n * 6 + f] = sFar[id * 6 + f];
      sCubeTint[n * 6 + f] = sCubeTint[id * 6 + f];
      sFarTint[n * 6 + f] = sFarTint[id * 6 + f];
      sHide[n * 6 + f] = sHide[id * 6 + f];
    }
    sBits[n] = sBits[id];
    sGroup[n] = sGroup[id];
    sVol[n] = sVol[id];
    sLook[n] = sLook[id];
    sLookFar[n] = sLookFar[id];
    sCt[n] = sCt[id];
    sMany[n] = sMany[id];
    const q = sQuads[id] ? sQuads[id].slice() : null;
    for (const [i, matId] of overrides) {
      if (i < 6) sMat[n * 6 + i] = matId;
      else if (q) q[(i - 6) * 6 + 1] = matId;
    }
    sQuads[n] = q;
    return n;
  }

  let askAssetWorker = null;
  async function learnAll() {
    while (fresh.length) {
      const batch = fresh.splice(0);
      const states = await askAssetWorker(batch.map(x => x[1]));
      for (let i = 0; i < batch.length; i++) learn(batch[i][0], states[i]);
    }
  }

  /* ── KT1b Companion Biome & Copycat Parser ── */
  const KT_BIOM = 0x6231544b; // "KT1b" LE
  const FALLBACK_BIOME = { grass: [0x8e, 0xb9, 0x71], foliage: [0x71, 0xa7, 0x4d], water: [0x3f, 0x76, 0xe4] };

  async function openKt1b(buf) {
    if (!buf || buf.byteLength < 8) return null;
    const d = new Uint8Array(buf), v = new DataView(buf);
    if (v.getUint32(0, true) !== KT_BIOM) throw Error('invalid KT1b magic');
    const at = [];
    for (let p = 4; p < d.length;) {
      if (p + 4 > d.length) throw Error('damaged KT1b');
      const n = v.getUint32(p, true);
      p += 4;
      if (n > d.length - p) throw Error('damaged KT1b part');
      at.push([p, p + n]);
      p += n;
    }
    if (at.length < 2) throw Error('KT1b missing parts');
    const [p0, p1, p2] = await Promise.all([
      unzipRaw(d.subarray(at[0][0], at[0][1])),
      unzipRaw(d.subarray(at[1][0], at[1][1])),
      at[2] ? unzipRaw(d.subarray(at[2][0], at[2][1])) : Promise.resolve(null),
    ]);

    // Part 0: Biome palette + presence flags
    const v0 = new DataView(p0.buffer, p0.byteOffset, p0.byteLength);
    const biomeCount = v0.getUint16(0, true);
    const biomes = new Array(biomeCount + 1);
    biomes[0] = FALLBACK_BIOME;
    let off = 2;
    for (let i = 1; i <= biomeCount; i++) {
      const len = v0.getUint16(off, true);
      off += 2;
      const id = td.decode(p0.subarray(off, off + len));
      off += len;
      const grass = [p0[off], p0[off + 1], p0[off + 2]];
      const foliage = [p0[off + 3], p0[off + 4], p0[off + 5]];
      const water = [p0[off + 6], p0[off + 7], p0[off + 8]];
      off += 9;
      biomes[i] = { id, grass, foliage, water };
    }
    const presence = p0.subarray(off, off + 1024);

    // Part 1: 4x4x4 section biome grids
    const biomeGrid = new Array(NY * 1024).fill(0);
    const v1 = new DataView(p1.buffer, p1.byteOffset, p1.byteLength);
    let q1 = 0;
    for (let ci = 0; ci < 1024; ci++) {
      if (!presence[ci]) continue;
      if (q1 + 4 > p1.length) break;
      const secMask = v1.getUint32(q1, true);
      q1 += 4;
      for (let sy = 0; sy < NY; sy++) {
        if (!((secMask >>> sy) & 1)) continue;
        const palLen = p1[q1++];
        const pal = new Uint16Array(palLen);
        for (let j = 0; j < palLen; j++) {
          pal[j] = v1.getUint16(q1, true);
          q1 += 2;
        }
        const atSec = (sy << 10) | ci;
        if (palLen === 1) {
          biomeGrid[atSec] = pal[0];
        } else {
          const cells = new Uint16Array(64);
          for (let j = 0; j < 64; j++) {
            const idx = p1[q1++];
            cells[j] = idx < palLen ? pal[idx] : 0;
          }
          biomeGrid[atSec] = cells;
        }
      }
    }

    // Part 2: Copycat block-entity overrides grouped by section index (sy * 1024 + ci)
    const overrides = new Map();
    if (p2 && p2.length >= 4) {
      const v2 = new DataView(p2.buffer, p2.byteOffset, p2.byteLength);
      const count = v2.getUint32(0, true);
      let q2 = 4;
      for (let i = 0; i < count && q2 + 14 <= p2.length; i++) {
        const wx = v2.getInt32(q2, true);
        const wy = v2.getInt32(q2 + 4, true);
        const wz = v2.getInt32(q2 + 8, true);
        const slen = v2.getUint16(q2 + 12, true);
        q2 += 14;
        if (q2 + slen > p2.length) break;
        const str = td.decode(p2.subarray(q2, q2 + slen));
        q2 += slen;
        const ly = wy - YB * 16;
        if (ly < 0 || ly >= NY * 16) continue;
        const lx = wx & 511;
        const lz = wz & 511;
        const ci = ((lz >> 4) << 5) | (lx >> 4);
        const sy = ly >> 4;
        const secAt = (sy << 10) | ci;
        const voxelIdx = ((ly & 15) << 8) | ((lz & 15) << 4) | (lx & 15);
        let list = overrides.get(secAt);
        if (!list) overrides.set(secAt, (list = []));
        list.push({ voxelIdx, str });
      }
    }

    return { biomes, biomeGrid, overrides };
  }

  /** Sample biomeTint for region block coords (wxReg, wyReg, wzReg) and tintKind (1=grass, 2=foliage, 3=water).
   *  Encoding: 0x01000000u | r | (g << 8) | (b << 16), or 0u when untinted. */
  function sampleBiomeTint(kt1b, wxReg, wyReg, wzReg, tintKind) {
    if (tintKind < 1 || tintKind > 3) return 0;
    let rgb;
    if (kt1b) {
      const bxG = Math.max(0, Math.min(127, wxReg >> 2));
      const byG = Math.max(0, Math.min(127, wyReg >> 2));
      const bzG = Math.max(0, Math.min(127, wzReg >> 2));
      const sx = bxG >> 2, sy = byG >> 2, sz = bzG >> 2;
      const sec = kt1b.biomeGrid[(sy << 10) | (sz << 5) | sx];
      const bid = typeof sec === 'number'
        ? sec
        : sec[((byG & 3) << 4) | ((bzG & 3) << 2) | (bxG & 3)];
      const entry = kt1b.biomes[bid] || FALLBACK_BIOME;
      rgb = tintKind === 1 ? entry.grass : tintKind === 2 ? entry.foliage : entry.water;
    } else {
      rgb = tintKind === 1 ? FALLBACK_BIOME.grass : tintKind === 2 ? FALLBACK_BIOME.foliage : FALLBACK_BIOME.water;
    }
    return (0x01000000 | (rgb[0] & 255) | ((rgb[1] & 255) << 8) | ((rgb[2] & 255) << 16)) >>> 0;
  }

  /* ── LOD Downsampling (2x2x2) ── */
  const kids = new Array(8);
  function halfSection(g, level, sx, sy, sz) {
    const first = level === 1;
    let any = false, same = true;
    for (let i = 0; i < 8; i++) {
      const k = kids[i] = g.grid[((sy * 2 + (i >> 2)) * g.w + sz * 2 + ((i >> 1) & 1)) * g.w + sx * 2 + (i & 1)];
      if (k !== 0) any = true;
      if (k !== kids[0] || typeof k !== 'number') same = false;
    }
    if (!any) return 0;
    if (same) return kids[0];
    const a = new Uint16Array(4096);
    let filled = 0;
    for (let i = 0; i < 8; i++) {
      const k = kids[i];
      if (k === 0) continue;
      const oy = (i >> 2) << 3, oz = ((i >> 1) & 1) << 3, ox = (i & 1) << 3;
      if (typeof k === 'number') {
        for (let y = 0; y < 8; y++) for (let z = 0; z < 8; z++) {
          const o = ((oy + y) << 8) | ((oz + z) << 4) | ox;
          a.fill(k, o, o + 8);
        }
        filled += 512;
        continue;
      }
      for (let y = 0; y < 8; y++) for (let z = 0; z < 8; z++) for (let x = 0; x < 8; x++) {
        const o = (y << 9) | (z << 5) | (x << 1);
        const t0 = k[o + 256], t1 = k[o + 257], t2 = k[o + 272], t3 = k[o + 273];
        const b0 = k[o], b1 = k[o + 1], b2 = k[o + 16], b3 = k[o + 17];
        if (!(t0 | t1 | t2 | t3 | b0 | b1 | b2 | b3)) continue;
        let v = 0;
        const id = t0 || t1 || t2 || t3 || b0 || b1 || b2 || b3;
        if (first) {
          v = (t0 && sVol[t0]) + (t1 && sVol[t1]) + (t2 && sVol[t2]) + (t3 && sVol[t3]) +
              (b0 && sVol[b0]) + (b1 && sVol[b1]) + (b2 && sVol[b2]) + (b3 && sVol[b3]);
          if (v < 3 && v > 0.25 && !(sBits[id] & CUBE)) v = 3;
        } else {
          v = (t0 && 1) + (t1 && 1) + (t2 && 1) + (t3 && 1) + (b0 && 1) + (b1 && 1) + (b2 && 1) + (b3 && 1);
        }
        if (v < 3) continue;
        a[((oy + y) << 8) | ((oz + z) << 4) | (ox + x)] = id;
        filled++;
      }
    }
    return filled ? a : 0;
  }

  /* ── Greedy Meshing with Biome Tint ── */
  const ORDER = [0, 4, 1, 5, 2, 6, 3], GROUPS = 8, SLOT = new Uint8Array(8);
  ORDER.forEach((f, i) => { SLOT[f] = i; });
  const Q = Array.from({ length: GROUPS }, () => new Uint32Array(1 << 14));
  const T = Array.from({ length: GROUPS }, () => new Uint32Array(1 << 13));
  const qn = new Uint32Array(GROUPS);

  function pushQuad(g, pWord, kWord, biomeTint) {
    let q = Q[g], t = T[g];
    const n = qn[g];
    const ti = n >> 1;
    if (n === q.length) {
      const oq = new Uint32Array(n * 2); oq.set(q); q = Q[g] = oq;
      const ot = new Uint32Array(t.length * 2); ot.set(t); t = T[g] = ot;
    }
    q[n] = pWord; q[n + 1] = kWord;
    t[ti] = biomeTint;
    qn[g] = n + 2;
  }

  const pad = new Uint16Array(18 * 18 * 18);
  const mask = new Int32Array(4096);
  const tintMask = new Uint32Array(4096);
  const rows = new Uint16Array(256);
  const cube = new Int32Array(324), solid = new Int32Array(324);
  const PX = 1, PZ = 18, PY = 324;
  const STEP = [PX, -PX, PY, -PY, PZ, -PZ];
  const AX = [[PX, PZ, PY], [PX, PZ, PY], [PY, PX, PZ], [PY, PX, PZ], [PZ, PX, PY], [PZ, PX, PY]];

  function fillPad(g, sx, sy, sz) {
    const { grid, w, h } = g;
    pad.fill(0);
    for (let j = -1; j < 2; j++) for (let k = -1; k < 2; k++) for (let i = -1; i < 2; i++) {
      const X = sx + i, Y = sy + j, Z = sz + k;
      if (X < 0 || X >= w || Z < 0 || Z >= w || Y < 0 || Y >= h) continue;
      const s = grid[(Y * w + Z) * w + X];
      if (s === 0) continue;
      const x0 = i < 0 ? 15 : 0, x1 = i > 0 ? 1 : 16;
      const y0 = j < 0 ? 15 : 0, y1 = j > 0 ? 1 : 16;
      const z0 = k < 0 ? 15 : 0, z1 = k > 0 ? 1 : 16;
      for (let y = y0; y < y1; y++) for (let z = z0; z < z1; z++) {
        const o = (y + 1 + j * 16) * PY + (z + 1 + k * 16) * PZ + 1 + i * 16;
        if (typeof s === 'number') pad.fill(s, o + x0, o + x1);
        else { const a = (y << 8) | (z << 4); for (let x = x0; x < x1; x++) pad[o + x] = s[a | x]; }
      }
    }
  }

  function mesh(g, level, x0, x1, z0, z1, every, kt1b) {
    const { grid, w, h } = g, S = 1 << level, real = level === 0;
    const sM = real ? sMat : sFar;
    const sTK = real ? sCubeTint : sFarTint;
    const see = real ? TRANS : FARTRANS;
    const k = every ? (x1 - x0) * (z1 - z0) : 1;
    const n = new Uint32Array(GROUPS * k);
    const partsQ = [], partsT = [];
    let lo = 1e9, hi = -1e9;
    const hidesAll = s => (real ? (sBits[s] & PLAIN) !== 0 : !(sBits[s] & FARSEE));
    const look = real ? sLook : sLookFar;
    const flush = c => {
      for (let i = 0; i < GROUPS; i++) {
        const cnt = qn[i] >> 1;
        n[i * k + c] = cnt;
        partsQ[i * k + c] = qn[i] ? Q[i].slice(0, qn[i]) : null;
        partsT[i * k + c] = cnt ? T[i].slice(0, cnt) : null;
        qn[i] = 0;
      }
    };
    qn.fill(0);

    const halfS = S >> 1;
    for (let sz = z0; sz < z1; sz++) for (let sx = x0; sx < x1; sx++) {
      const e0 = sx + 1 < w && (every || sx + 1 === x1);
      const e1 = sx > 0 && (every || sx === x0);
      const e4 = sz + 1 < w && (every || sz + 1 === z1);
      const e5 = sz > 0 && (every || sz === z0);
      const edge = e0 || e1 || e4 || e5;

      for (let sy = 0; sy < h; sy++) {
        const at = (sy * w + sz) * w + sx, me = grid[at];
        if (me === 0) continue;
        if (
          typeof me === 'number' && !edge && hidesAll(me) &&
          [
            sx + 1 < w ? grid[at + 1] : 0, sx ? grid[at - 1] : 0,
            sy + 1 < h ? grid[at + w * w] : 0, sy ? grid[at - w * w] : 0,
            sz + 1 < w ? grid[at + w] : 0, sz ? grid[at - w] : 0,
          ].every(v => typeof v === 'number' && v !== 0 && hidesAll(v))
        ) continue;

        fillPad(g, sx, sy, sz);
        const bx = (sx - x0) * 16 * S, by = sy * 16 * S, bz = (sz - z0) * 16 * S;
        const regCellX = sx * 16, regCellY = sy * 16, regCellZ = sz * 16;
        let all = 0, full = -1, hasWaterlogged = false;
        for (let i = 0, p = 0; i < 324; i++) {
          let c = 0, o = 0;
          for (let x = 0; x < 18; x++, p++) {
            const st = pad[p];
            const l = look[st];
            all |= l;
            c |= (l & 1) << x;
            o |= ((l >> 1) & 1) << x;
            if (real && (sBits[st] & (WATER_OCC | LIQUID)) === WATER_OCC) hasWaterlogged = true;
          }
          cube[i] = c; solid[i] = o; full &= o;
        }
        if ((full & 0x3ffff) === 0x3ffff && !(all & 4) && !hasWaterlogged) continue;

        for (let f = 0; f < 6; f++) {
          const [, su, sv] = AX[f], step = STEP[f], up = f & 1 ? 0 : 1, back = f ^ 1;
          const rim = f === 0 ? e0 : f === 1 ? e1 : f === 4 ? e4 : f === 5 && e5;
          let layers = 0;
          const slot = SLOT[f];
          const end = f === 0 ? sx + 1 === w : f === 1 ? sx === 0 : f === 4 ? sz + 1 === w : f === 5 && sz === 0;
          for (let y = 0; y < 16; y++) for (let z = 0; z < 16; z++) {
            const i = (y + 1) * 18 + z + 1, c = cube[i];
            if (c === 0) continue;
            let l = (c & ~(f === 0 ? solid[i] >> 1 : f === 1 ? solid[i] << 1 : f === 2 ? solid[i + 18] : f === 3 ? solid[i - 18] : f === 4 ? solid[i + 1] : solid[i - 1])) >> 1 & 65535;
            const low = !rim ? 0 : (f === 0 ? c & 65536 & ~(solid[i + 18] >> 1) : f === 1 ? c & 2 & ~(solid[i + 18] << 1) : (f === 4 ? z === 15 : z === 0) ? c & ~solid[i + 18 + (f === 4 ? 1 : -1)] : 0) >> 1 & 65535;
            l |= low;
            while (l !== 0) {
              const x = 31 - Math.clz32(l & -l);
              l &= l - 1;
              const p = i * 18 + x + 1, s = pad[p], b = sBits[s], t = pad[p + step];
              let deep = false;
              if (t === 0 && end && (b & LIQUID) && (b & see) && (f === 0 ? x === 15 : f === 1 ? x === 0 : f === 4 ? z === 15 : z === 0)) continue;
              if (t !== 0) {
                if ((b & LIQUID) && (b & WATER_OCC) && (sBits[t] & WATER_OCC)) continue;
                if (sGroup[s] !== 0 && sGroup[s] === sGroup[t]) continue;
                if (real ? sHide[t * 6 + back] === 1 : !(sBits[t] & FARSEE)) {
                  if (!((low >> x) & 1) || (b & (see | LIQUID))) continue;
                  deep = true;
                }
              }
              let m = sM[s * 6 + f];
              if (b & LIQUID) {
                const o = pad[p + PY];
                const sameAbove = o !== 0 && (
                  (sGroup[o] !== 0 && sGroup[o] === sGroup[s]) ||
                  ((b & WATER_OCC) !== 0 && (sBits[o] & WATER_OCC) !== 0)
                );
                if (!sameAbove) m++;
              } else if (real && !deep) {
                const q = p + step;
                const a = (look[pad[q - su]] >> 1) & 1, c2 = (look[pad[q + su]] >> 1) & 1;
                const e = (look[pad[q - sv]] >> 1) & 1, i2 = (look[pad[q + sv]] >> 1) & 1;
                m |= ((a & e ? 0 : 3 - a - e - ((look[pad[q - su - sv]] >> 1) & 1)) << 13) |
                     ((c2 & e ? 0 : 3 - c2 - e - ((look[pad[q + su - sv]] >> 1) & 1)) << 15) |
                     ((a & i2 ? 0 : 3 - a - i2 - ((look[pad[q - su + sv]] >> 1) & 1)) << 17) |
                     ((c2 & i2 ? 0 : 3 - c2 - i2 - ((look[pad[q + su + sv]] >> 1) & 1)) << 19);
              }
              if (!real || deep || (b & LIQUID)) m |= 0x1fe000;
              const tk = sTK[s * 6 + f];
              const bt = tk ? sampleBiomeTint(kt1b, (regCellX + x) * S + halfS, (regCellY + y) * S + halfS, (regCellZ + z) * S + halfS, tk) : 0;
              const d = f < 2 ? x : f < 4 ? y : z, u = f < 2 ? z : x, v = f < 2 || f > 3 ? y : z;
              const idx = (d << 8) | (v << 4) | u;
              mask[idx] = b & see ? -m - 1 : m + 1;
              tintMask[idx] = bt;
              rows[(d << 4) | v] |= 1 << u;
              layers |= 1 << d;
            }
          }
          for (let d = 0; d < 16; d++) {
            if (!((layers >> d) & 1)) continue;
            const D = d << 8, R = d << 4;
            for (let v = 0; v < 16; v++) {
              for (let row; (row = rows[R | v]) !== 0;) {
                const u = 31 - Math.clz32(row & -row), atIdx = D | (v << 4) | u;
                const m = mask[atIdx], bt = tintMask[atIdx];
                const kVal = (m < 0 ? -m : m) - 1;
                const a0 = (kVal >> 13) & 3, a1 = (kVal >> 15) & 3, a2 = (kVal >> 17) & 3, a3 = (kVal >> 19) & 3;
                let uw = 1, vh = 1;
                if (a0 === a1 && a2 === a3) {
                  while (u + uw < 16 && ((row >> (u + uw)) & 1) === 1 && mask[atIdx + uw] === m && tintMask[atIdx + uw] === bt) uw++;
                }
                const bits = ((1 << uw) - 1) << u;
                if (a0 === a2 && a1 === a3) {
                  growLoop: while (v + vh < 16 && (rows[R | (v + vh)] & bits) === bits) {
                    for (let i = 0; i < uw; i++) {
                      const idx2 = atIdx + (vh << 4) + i;
                      if (mask[idx2] !== m || tintMask[idx2] !== bt) break growLoop;
                    }
                    vh++;
                  }
                }
                for (let j = 0; j < vh; j++) rows[R | (v + j)] &= ~bits;
                const e = (d + up) * S, us = u * S, vs = v * S;
                pushQuad(
                  m < 0 ? 7 : slot,
                  (bx + (f < 2 ? e : us)) | ((by + (f < 2 ? vs : f < 4 ? e : vs)) << 10) | ((bz + (f < 2 ? us : f < 4 ? vs : e)) << 20),
                  (uw - 1) | ((vh - 1) << 4) | (((kVal >> 13) & 255) << 8) | (f << 16) | ((kVal & 8191) << 19),
                  bt,
                );
              }
            }
          }
        }

        if (hasWaterlogged && real && waterMatId >= 0) {
          for (let y = 0; y < 16; y++) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) {
            const p = (y + 1) * PY + (z + 1) * PZ + x + 1, s = pad[p];
            if ((sBits[s] & (WATER_OCC | LIQUID)) !== WATER_OCC) continue;
            const o = pad[p + PY];
            const isTop = o === 0 || !(sBits[o] & WATER_OCC);
            const wm = (isTop ? waterMatId + 1 : waterMatId) | 0x1fe000;
            let bt = -1;
            for (let f = 0; f < 6; f++) {
              if (sHide[s * 6 + f] === 1) continue;
              const t = pad[p + STEP[f]];
              if (t !== 0 && ((sBits[t] & WATER_OCC) || sHide[t * 6 + (f ^ 1)] === 1)) continue;
              const atEdge = f === 0 ? (sx + 1 === w && x === 15)
                : f === 1 ? (sx === 0 && x === 0)
                : f === 4 ? (sz + 1 === w && z === 15)
                : f === 5 && (sz === 0 && z === 0);
              if (t === 0 && atEdge) continue;
              if (bt < 0) bt = sampleBiomeTint(kt1b, regCellX + x, regCellY + y, regCellZ + z, 3);
              const d = f < 2 ? x : f < 4 ? y : z, u = f < 2 ? z : x, v = f < 2 || f > 3 ? y : z;
              const e = d + (f & 1 ? 0 : 1);
              pushQuad(
                7,
                (bx + (f < 2 ? e : u)) | ((by + (f < 2 ? v : f < 4 ? e : v)) << 10) | ((bz + (f < 2 ? u : f < 4 ? v : e)) << 20),
                (((wm >> 13) & 255) << 8) | (f << 16) | ((wm & 8191) << 19),
                bt,
              );
            }
          }
        }

        if (all & 4) {
          for (let y = 0; y < 16; y++) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) {
            const p = (y + 1) * PY + (z + 1) * PZ + x + 1, s = pad[p];
            if (!(look[s] & 4)) continue;
            const q = sQuads[s];
            for (let i = 0; i < q.length; i += 6) {
              const c = q[i + 2];
              if (c >= 0) {
                const t = pad[p + STEP[c]];
                if (t !== 0) {
                  const kHide = sHide[t * 6 + (c ^ 1)];
                  if (kHide === 1 || (sGroup[s] !== 0 && sGroup[s] === sGroup[t]) || (kHide > 1 && q[i + 4] > 1 && within(q[i + 4], kHide))) continue;
                }
              }
              const d = q[i];
              const tk = q[i + 5];
              const bt = tk ? sampleBiomeTint(kt1b, (regCellX + x) * S + halfS, (regCellY + y) * S + halfS, (regCellZ + z) * S + halfS, tk) : 0;
              pushQuad(
                q[i + 3] ? 7 : SLOT[6],
                (bx + x) | ((by + y) << 10) | ((bz + z) << 20) | (((d >>> 16) & 3) << 30) | (((d >>> 18) & 3) << 8) | (((d >>> 20) & 3) << 28),
                (d & 65535) | (6 << 16) | (q[i + 1] << 19),
                bt,
              );
            }
          }
        }
        lo = Math.min(lo, sy);
        hi = Math.max(hi, sy + 1);
      }
      if (every) flush((sz - z0) * (x1 - x0) + sx - x0);
    }
    if (!every) flush(0);
    let total = 0;
    for (const c of n) total += c;
    const q = new Uint32Array(total * 2);
    const tint = new Uint32Array(total);
    let oq = 0, ot = 0;
    for (let i = 0; i < partsQ.length; i++) {
      const pq = partsQ[i], pt = partsT[i];
      if (pq) { q.set(pq, oq); oq += pq.length; }
      if (pt) { tint.set(pt, ot); ot += pt.length; }
    }
    return {
      q,
      tint,
      n,
      k,
      lo: total ? lo * 16 * S + YB * 16 : 0,
      hi: total ? hi * 16 * S + YB * 16 : 0,
    };
  }

  /* ── KT1r / KT1f Opening & Reading ── */
  const KT_FULL = 0x7231544b, KT_FAR = 0x6631544b;

  async function ktParseHeader(buf) {
    const d = new Uint8Array(buf), v = new DataView(buf);
    if (d.length < 8) throw Error('damaged KT file');
    const kind = v.getUint32(0, true);
    if (kind !== KT_FULL && kind !== KT_FAR) throw Error('invalid KT magic');
    const at = [];
    for (let p = 4; p < d.length;) {
      if (p + 4 > d.length) throw Error('damaged KT part');
      const n = v.getUint32(p, true);
      p += 4;
      if (n > d.length - p) throw Error('damaged KT length');
      at.push([p, p + n]);
      p += n;
    }
    if (at.length !== (kind === KT_FULL ? 33 : 3)) throw Error('unexpected KT part count');
    const part = i => unzipRaw(d.subarray(at[i][0], at[i][1]));
    const h = await part(0);
    const hv = new DataView(h.buffer, h.byteOffset, h.byteLength);
    const n = hv.getUint16(0, true);
    const ids = new Uint16Array(65536);
    let p = 2;
    for (let i = 1; i <= n; i++) {
      const l = hv.getUint16(p, true);
      const key = td.decode(h.subarray(p + 2, p + 2 + l));
      const c = key.indexOf(','), name = c < 0 ? key : key.slice(0, c);
      p += 2 + l;
      if (!AIRS.test(name)) {
        let id = stateId.get(key);
        if (id === undefined) id = newState(key);
        ids[i] = id;
      }
    }
    const time = new Int32Array(1024);
    for (let i = 0; i < 1024; i++) time[i] = hv.getInt32(p + i * 4, true);
    return { kind, part, ids, time };
  }

  function applyOverridesToSection(grid, atSec, kt1b) {
    if (!kt1b || !kt1b.overrides.size) return;
    const list = kt1b.overrides.get(atSec);
    if (!list) return;
    let sec = grid[atSec];
    if (sec === 0) return;
    if (typeof sec === 'number') {
      sec = new Uint16Array(4096).fill(sec);
      grid[atSec] = sec;
    }
    for (let i = 0; i < list.length; i++) {
      const { voxelIdx, str } = list[i];
      const baseId = sec[voxelIdx];
      if (!baseId || gone[baseId] === 1) continue;
      const baseKey = stateKeyById[baseId];
      if (!baseKey) continue;
      const joinedKey = `${baseKey}|${str}`;
      let joinedId = stateId.get(joinedKey);
      if (joinedId === undefined) joinedId = newState(joinedKey);
      sec[voxelIdx] = joinedId;
    }
  }

  async function openKtRegion(ktBuf, kt1bBuf, cut) {
    const f = await ktParseHeader(ktBuf);
    const kt1b = await openKt1b(kt1bBuf);
    if (fresh.length) await learnAll();
    for (let i = 1; i < f.ids.length; i++) if (gone[f.ids[i]] === 1) f.ids[i] = 0;

    let chunks = 0;
    for (let i = 0; i < 1024; i++) if (f.time[i] !== 0) chunks++;

    if (f.kind === KT_FAR) {
      const [c, s] = await Promise.all([f.part(1), f.part(2)]);
      const a = new Uint16Array(c.buffer, c.byteOffset, 262144);
      const v = new Float32Array(s.buffer, s.byteOffset, s.length >> 2);
      const cells = new Uint16Array(64 * 64 * 64);
      for (let i = 0; i < 262144; i++) cells[i] = f.ids[a[i]];
      const g = new Array(64).fill(0);
      for (let i = 0; i < 64; i++) {
        const sec = new Uint16Array(4096);
        const o = ((i >> 4) * 16 << 12) | (((i >> 2) & 3) * 16 << 6) | ((i & 3) * 16);
        let any = 0;
        for (let y = 0; y < 16; y++) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) {
          any |= sec[(y << 8) | (z << 4) | x] = cells[o + ((y << 12) | (z << 6) | x)];
        }
        if (any) g[i] = sec;
      }
      if (cut) {
        const cY = Math.max(0, Math.round((cut - YB * 16) / 8));
        for (let i = 0; i < 64; i++) {
          const h = (i >> 4) * 16;
          if (g[i] && h + 16 > cY) {
            if (h >= cY) g[i] = 0;
            else g[i].fill(0, (cY - h) << 8);
          }
        }
      }
      return { first: 3, g: [, , , { grid: g, w: 4, h: 4 }], kt1b, chunks, bad: 0, finds: v };
    }

    const rows = new Map();
    const list = new Uint16Array(4096);
    return {
      first: 0,
      g: [{ grid: new Array(NY * 1024).fill(undefined), w: 32, h: NY }],
      have: new Uint8Array(1024),
      kt1b,
      chunks,
      bad: 0,
      cut: cut || 0,
      async ensureRows(ciList) {
        const todo = new Set();
        for (const i of ciList) if (f.time[i] !== 0 && !rows.has(i >> 5)) todo.add(i >> 5);
        await Promise.all([...todo].map(async rowIdx => {
          const d = await f.part(rowIdx + 1), at = new Uint32Array(32);
          let p = 0;
          for (let x = 0; x < 32; x++) {
            at[x] = p;
            let m = (d[p] | (d[p + 1] << 8) | (d[p + 2] << 16) | (d[p + 3] << 24)) >>> 0;
            p += 4;
            for (; m; m = (m & (m - 1)) >>> 0) {
              const n = d[p] | (d[p + 1] << 8);
              if (n > 4096 || p > d.length) throw Error('damaged KT1r chunk');
              p += 2 + n * 2 + (n === 1 ? 0 : n > 256 ? 8192 : 4096);
            }
            if (p > d.length) throw Error('damaged KT1r row');
          }
          rows.set(rowIdx, { d, at });
        }));
      },
      readChunk(ci, grid) {
        if (f.time[ci] === 0) return;
        const r = rows.get(ci >> 5);
        if (!r) return;
        const d = r.d, ids = f.ids;
        let p = r.at[ci & 31];
        const m = (d[p] | (d[p + 1] << 8) | (d[p + 2] << 16) | (d[p + 3] << 24)) >>> 0;
        p += 4;
        for (let y = 0; y < NY; y++) {
          if (!((m >>> y) & 1)) continue;
          const n = d[p] | (d[p + 1] << 8), atSec = (y << 10) | ci;
          p += 2;
          for (let j = 0; j < n; j++, p += 2) list[j] = ids[d[p] | (d[p + 1] << 8)];
          if (n === 1) {
            grid[atSec] = list[0];
          } else {
            const a = new Uint16Array(4096);
            if (n > 256) {
              for (let j = 0; j < 4096; j++) a[j] = list[d[p + j * 2] | (d[p + j * 2 + 1] << 8)];
              p += 8192;
            } else {
              for (let j = 0; j < 4096; j++) a[j] = list[d[p + j]];
              p += 4096;
            }
            grid[atSec] = a;
          }
          applyOverridesToSection(grid, atSec, kt1b);
        }
      },
    };
  }

  async function loadChunkBox(R, x0, x1, z0, z1) {
    const list = [], grid = R.g[0].grid;
    for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) {
      const ci = (z << 5) | x;
      if (!R.have[ci]) list.push(ci);
    }
    if (!list.length) return;
    await R.ensureRows(list);
    for (const ci of list) {
      for (let y = 0; y < NY; y++) grid[(y << 10) | ci] = 0;
      R.readChunk(ci, grid);
      R.have[ci] = 1;
    }
    if (R.cut) {
      const n = R.cut - YB * 16, s0 = n >> 4, part = (n & 15) << 8;
      for (const ci of list) {
        for (let s = s0; s < NY; s++) {
          const at = (s << 10) | ci, g = grid[at];
          if (g === 0) continue;
          if (s > s0 || !part) { grid[at] = 0; continue; }
          const a = typeof g === 'number' ? new Uint16Array(4096).fill(g) : g;
          a.fill(0, part);
          grid[at] = a;
        }
      }
    }
    if (fresh.length) await learnAll();
    if (nGone) {
      for (const ci of list) for (let y = 0; y < NY; y++) {
        const at = (y << 10) | ci, s = grid[at];
        if (typeof s === 'number') { if (gone[s] === 1) grid[at] = 0; }
        else if (s) { for (let j = 0; j < 4096; j++) if (gone[s[j]] === 1) s[j] = 0; }
      }
    }
  }

  async function ensureLevel(R, level, x0, x1, z0, z1) {
    if (level === R.first) {
      if (level === 0) await loadChunkBox(R, x0, x1, z0, z1);
      return;
    }
    await ensureLevel(R, level - 1, x0 * 2, x1 * 2, z0 * 2, z1 * 2);
    const from = R.g[level - 1], w = from.w >> 1, h = from.h >> 1;
    const to = R.g[level] || (R.g[level] = { grid: new Array(h * w * w).fill(undefined), w, h });
    for (let y = 0; y < h; y++) for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) {
      const at = (y * w + z) * w + x;
      if (to.grid[at] === undefined) to.grid[at] = halfSection(from, level, x, y, z);
    }
  }

  /* ── Create Connected Textures Pass (Level 0, non-destructive shallow section copy) ── */
  async function connectGridWindow(g, x0, x1, z0, z1) {
    const { grid, w, h } = g;
    const sx0 = Math.max(0, x0 - 1), sx1 = Math.min(w, x1 + 1);
    const sz0 = Math.max(0, z0 - 1), sz1 = Math.min(w, z1 + 1);
    const X0 = sx0 * 16, X1 = sx1 * 16, Z0 = sz0 * 16, Z1 = sz1 * 16, Y1 = h * 16;
    const Wx = X1 - X0, Wz = Z1 - Z0;
    const cX0 = x0 * 16, cX1 = x1 * 16, cZ0 = z0 * 16, cZ1 = z1 * 16;

    const at = (x, y, z) => {
      if (x < X0 || x >= X1 || y < 0 || y >= Y1 || z < Z0 || z >= Z1) return 0;
      const sec = grid[((y >> 4) * w + (z >> 4)) * w + (x >> 4)];
      if (!sec) return 0;
      return typeof sec === 'number' ? sec : sec[((y & 15) << 8) | ((z & 15) << 4) | (x & 15)];
    };
    const no = (x, y, z) => (y * Wz + (z - Z0)) * Wx + (x - X0);

    const todo = [], big = [];
    for (let sy = 0; sy < h; sy++) {
      const by = sy * 16;
      for (let sz = sz0; sz < sz1; sz++) {
        const bz = sz * 16;
        const inZ = sz >= z0 && sz < z1;
        for (let sx = sx0; sx < sx1; sx++) {
          const sec = grid[(sy * w + sz) * w + sx];
          if (!sec) continue;
          const bx = sx * 16;
          const inCell = inZ && sx >= x0 && sx < x1;
          if (typeof sec === 'number') {
            if (!sCt[sec]) continue;
            const many = sMany[sec];
            if (!inCell && !many) continue;
            for (let y = 0; y < 16; y++) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) {
              if (inCell) todo.push([bx + x, by + y, bz + z, sec]);
              if (many) big.push([bx + x, by + y, bz + z, many]);
            }
          } else {
            for (let i = 0; i < 4096; i++) {
              const s = sec[i];
              if (!s || !sCt[s]) continue;
              const x = bx + (i & 15), z = bz + ((i >> 4) & 15), y = by + (i >> 8);
              if (inCell) todo.push([x, y, z, s]);
              if (sMany[s]) big.push([x, y, z, sMany[s]]);
            }
          }
        }
      }
    }
    if (!todo.length) return { g, applied: 0 };

    // Group multiblock vaults & tanks largest-first (3x3 -> 2x2 -> 1x1)
    const one = new Map(), wide = new Set();
    let lastId = 0;
    for (const [x, y, z, a] of big) {
      const keyNo = no(x, y, z);
      if (one.has(keyNo)) continue;
      const o = [x, y, z], ax = a.axis;
      const [u, v] = [0, 1, 2].filter(i => i !== ax);
      const spot = (i, j, k) => {
        const p = o.slice();
        p[u] += i; p[v] += j; p[ax] += k;
        return p;
      };
      const fits = (n, k) => {
        for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
          const p = spot(i, j, k);
          if (p[0] < X0 || p[0] >= X1 || p[1] < 0 || p[1] >= Y1 || p[2] < Z0 || p[2] >= Z1) return false;
          const b = sMany[at(p[0], p[1], p[2])];
          if (
            !b || b.name !== a.name || b.axis !== ax || b.large !== a.large ||
            one.has(no(p[0], p[1], p[2])) ||
            (ax === 1 && (k ? b.bottom : b.bottom !== a.bottom))
          ) return false;
        }
        return true;
      };
      let n = ax === 1 || a.large ? 3 : 2;
      while (n > 1 && !fits(n, 0)) n--;
      const gid = ++lastId;
      let k = 0;
      do {
        for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
          const p = spot(i, j, k);
          one.set(no(p[0], p[1], p[2]), gid);
        }
        k++;
        const prev = spot(0, 0, k - 1);
        const prevMany = sMany[at(prev[0], prev[1], prev[2])];
        const canMore = ax === 1 ? (prevMany && !prevMany.top) : k < n * 3;
        if (!canMore) break;
      } while (fits(n, k));
      if (n === 3) wide.add(gid);
    }

    const stepPos = (p, c, n) => {
      const o = p.slice();
      o[c >> 1] += c & 1 ? -n : n;
      return o;
    };
    const wants = new Map(), found = [];
    for (const [x, y, z, s] of todo) {
      if (x < cX0 || x >= cX1 || z < cZ0 || z >= cZ1) continue;
      const me = [x, y, z], gid = one.get(no(x, y, z)), l = [];
      for (const e of sCt[s]) {
        const same = p => {
          if (p[0] < X0 || p[0] >= X1 || p[1] < 0 || p[1] >= Y1 || p[2] < Z0 || p[2] >= Z1) return 0;
          const b = at(p[0], p[1], p[2]);
          if (!b || !sCt[b]) return 0;
          if (gid) return one.get(no(p[0], p[1], p[2])) === gid ? 1 : 0;
          const t = sCt[b];
          if (e.mix) return t.some(o => o.n === e.n) ? 1 : 0;
          if (e.k === 'K') return t.some(o => o.n === e.n && o.def === e.def) ? 1 : 0;
          if (!e.whole) return t.some(o => o.n === e.n) ? 1 : 0;
          if (!t.some(o => o.n === e.n && o.whole && o.s === e.s && o.z === e.z && (!e.turned || (o.r === e.r && o.d === e.d)))) return 0;
          const front = stepPos(p, e.s, 1);
          const fCt = sCt[at(front[0], front[1], front[2])];
          return fCt && fCt.some(o => o.n === e.n && o.whole) ? 0 : 1;
        };
        const U = stepPos(me, e.d, -1), B = stepPos(me, e.d, 1);
        let n = same(U) | (same(B) << 1) | (same(stepPos(me, e.r, -1)) << 2) | (same(stepPos(me, e.r, 1)) << 3);
        if (!e.turned && n) {
          n |= (same(stepPos(U, e.r, -1)) << 4) | (same(stepPos(U, e.r, 1)) << 5) |
               (same(stepPos(B, e.r, -1)) << 6) | (same(stepPos(B, e.r, 1)) << 7);
        }
        if (!n) continue;
        const lookId = gid && wide.has(gid) && e.wide >= 0 ? e.wide : e.look;
        const k = `${lookId}|${e.k}|${n}`;
        if (!wants.has(k)) wants.set(k, -1);
        l.push([e.i, k]);
      }
      if (l.length) found.push([x, y, z, s, l]);
    }
    if (!found.length) return { g, applied: 0 };

    const ks = [...wants.keys()];
    const resolved = await askAssetWorker(ks.map(k => 'ct|' + k));
    for (let i = 0; i < ks.length; i++) {
      wants.set(ks[i], resolved[i] && resolved[i].m !== undefined ? resolved[i].m : -1);
    }

    const outGrid = grid.slice();
    const clonedSecs = new Set();
    let applied = 0;
    for (const [x, y, z, s, l] of found) {
      const ov = l.map(([i, k]) => [i, wants.get(k)]).filter(e => e[1] >= 0);
      if (!ov.length) continue;
      const secAt = ((y >> 4) * w + (z >> 4)) * w + (x >> 4);
      let sec = outGrid[secAt];
      if (!clonedSecs.has(secAt)) {
        sec = typeof sec === 'number' ? new Uint16Array(4096).fill(sec) : sec.slice();
        outGrid[secAt] = sec;
        clonedSecs.add(secAt);
      }
      sec[((y & 15) << 8) | ((z & 15) << 4) | (x & 15)] = twinState(s, ov);
      applied++;
    }
    return { g: { grid: outGrid, w, h }, applied };
  }

  async function meshCell(R, cellIdx, level, connected) {
    // Levels 0..2 strictly slice 128x128 blocks (8 >> level sections) so face=6 8-bit coords never overflow.
    const g = 8 >> level, w = 32 >> level, x = (cellIdx & 3) * g, z = (cellIdx >> 2) * g;
    await ensureLevel(R, level, Math.max(0, x - 1), Math.min(w, x + g + 1), Math.max(0, z - 1), Math.min(w, z + g + 1));
    let targetGrid = R.g[level];
    if (level === 0 && connected !== false) {
      const res = await connectGridWindow(targetGrid, x, x + g, z, z + g);
      targetGrid = res.g;
    }
    return mesh(targetGrid, level, x, x + g, z, z + g, false, R.kt1b);
  }

  async function fetchBinary(url) {
    const r = await fetch(url, { cache: 'no-store' });
    if (!r.ok) throw Error(`HTTP ${r.status} for ${url}`);
    return await r.arrayBuffer();
  }

  /* ── Moving Bodies (KT1d: one ship in its own block space) ── */
  const KT_BODY = 0x6431544b; // "KT1d" LE

  async function openKt1d(buf) {
    const d = new Uint8Array(buf), v = new DataView(buf);
    if (d.length < 12 || v.getUint32(0, true) !== KT_BODY) throw Error('invalid KT1d magic');
    const parts = [];
    for (let p = 4; p < d.length;) {
      if (p + 4 > d.length) throw Error('damaged KT1d');
      const n = v.getUint32(p, true);
      p += 4;
      if (n > d.length - p) throw Error('damaged KT1d length');
      parts.push(d.subarray(p, p + n));
      p += n;
    }
    if (parts.length !== 2) throw Error('unexpected KT1d part count');
    const [head, body] = await Promise.all(parts.map(unzipRaw));

    const hv = new DataView(head.buffer, head.byteOffset, head.byteLength);
    if (hv.getUint16(0, true) !== 1) throw Error('unknown KT1d version');
    const count = hv.getUint16(39, true);
    const ids = new Uint16Array(count + 1);
    for (let i = 1, p = 41; i <= count; i++) {
      const l = hv.getUint16(p, true);
      const key = td.decode(head.subarray(p + 2, p + 2 + l));
      p += 2 + l;
      ids[i] = stateId.get(key) ?? newState(key);
    }
    if (fresh.length) await learnAll();
    for (let i = 1; i <= count; i++) if (gone[ids[i]] === 1) ids[i] = 0;

    const bv = new DataView(body.buffer, body.byteOffset, body.byteLength);
    const secs = [];
    let p = 2, w = 1, h = 1;
    for (let left = bv.getUint16(0, true); left > 0; left--) {
      const x = bv.getInt16(p, true), y = bv.getInt16(p + 2, true), z = bv.getInt16(p + 4, true);
      const n = bv.getUint16(p + 6, true);
      p += 8;
      const local = new Uint16Array(n);
      for (let i = 0; i < n; i++, p += 2) local[i] = ids[bv.getUint16(p, true)];
      let sec = local[0];
      if (n > 1) {
        sec = new Uint16Array(4096);
        const wide = n > 256;
        for (let i = 0; i < 4096; i++) sec[i] = local[wide ? bv.getUint16(p + i * 2, true) : body[p + i]];
        p += wide ? 8192 : 4096;
      }
      secs.push([x, y, z, sec]);
      w = Math.max(w, x + 1, z + 1);
      h = Math.max(h, y + 1);
    }
    const grid = new Array(w * w * h).fill(0);
    for (const [x, y, z, sec] of secs) grid[(y * w + z) * w + x] = sec;
    return { grid, w, h };
  }

  /** Mesh a ship at full detail, in the same 128x128 cells as the terrain. */
  async function meshBody(g, connected) {
    const pieces = [];
    for (let z = 0; z < g.w; z += 8) for (let x = 0; x < g.w; x += 8) {
      const x1 = Math.min(g.w, x + 8), z1 = Math.min(g.w, z + 8);
      const t = connected ? (await connectGridWindow(g, x, x1, z, z1)).g : g;
      const piece = mesh(t, 0, x, x1, z, z1, false, null);
      if (piece.q.length) pieces.push({ x: x * 16, z: z * 16, piece });
    }
    return pieces;
  }

  /* ── Worker Loop ── */
  if (typeof WorkerGlobalScope !== 'undefined' && G instanceof WorkerGlobalScope) {
    let BASE = typeof self !== 'undefined' && self.location
      ? new URL('../', self.location.href).href
      : '/';
    let port = null, lastReq = 0, line = Promise.resolve();
    const pendingAssetReqs = new Map();
    askAssetWorker = keys => new Promise(resolve => {
      const id = ++lastReq;
      pendingAssetReqs.set(id, resolve);
      port.postMessage({ id, keys });
    });

    const KEEP = 2;
    const held = new Map();

    async function handleJob(m) {
      const t0 = performance.now();
      try {
        if (m.drop) { held.clear(); return; }
        const vq = m.version !== undefined ? `?v=${m.version}` : '';
        if (m.op === 'rough') {
          const tFetch0 = performance.now();
          const [kt1fBuf, kt1bBuf] = await Promise.all([
            fetchBinary(`${BASE}tiles/${m.rx}.${m.rz}.kt1f${vq}`),
            fetchBinary(`${BASE}biomes/${m.rx}.${m.rz}.kt1b${vq}`),
          ]);
          const loadMs = performance.now() - tFetch0;
          const tDecode0 = performance.now();
          const R = await openKtRegion(kt1fBuf, kt1bBuf, m.cut || 0);
          const levels = {};
          const transfers = [];
          for (const L of [3, 4, 5]) {
            const w = 32 >> L;
            await ensureLevel(R, L, 0, w, 0, w);
            const piece = mesh(R.g[L], L, 0, w, 0, w, L === 3, R.kt1b);
            levels[L] = piece;
            transfers.push(piece.q.buffer, piece.tint.buffer);
          }
          const decodeMs = performance.now() - tDecode0;
          G.postMessage(
            { id: m.id, op: 'rough', rx: m.rx, rz: m.rz, version: m.version, levels, chunks: R.chunks, bad: R.bad, finds: R.finds, loadMs, decodeMs, ms: performance.now() - t0 },
            transfers,
          );
          return;
        }
        if (m.op === 'fine') {
          const heldKey = `${m.rx},${m.rz}@${m.version || 0}`;
          let R = held.get(heldKey);
          held.delete(heldKey);
          let loadMs = null;
          if (!R) {
            if (held.size >= KEEP) held.delete(held.keys().next().value);
            const tFetch0 = performance.now();
            R = Promise.all([
              fetchBinary(`${BASE}tiles/${m.rx}.${m.rz}.kt1r${vq}`),
              fetchBinary(`${BASE}biomes/${m.rx}.${m.rz}.kt1b${vq}`),
            ]).then(([kt1rBuf, kt1bBuf]) => {
              loadMs = performance.now() - tFetch0;
              return openKtRegion(kt1rBuf, kt1bBuf, m.cut || 0);
            });
            R.catch(() => {});
          }
          held.set(heldKey, R);
          const regionObj = await R;
          const tDecode0 = performance.now();
          const piece = await meshCell(regionObj, m.cell, m.level, m.connected !== false);
          const decodeMs = performance.now() - tDecode0;
          G.postMessage(
            { id: m.id, op: 'fine', rx: m.rx, rz: m.rz, version: m.version, cell: m.cell, level: m.level, piece, loadMs, decodeMs, ms: performance.now() - t0 },
            [piece.q.buffer, piece.tint.buffer],
          );
          return;
        }
        if (m.op === 'body') {
          const tFetch0 = performance.now();
          const r = await fetch(`${BASE}bodies/${m.hash}.kt1d`);
          if (!r.ok) throw Error(`HTTP ${r.status} for ship ${m.hash}`);
          const bodyBuf = await r.arrayBuffer();
          const loadMs = performance.now() - tFetch0;
          const tDecode0 = performance.now();
          const pieces = await meshBody(await openKt1d(bodyBuf), m.connected !== false);
          const decodeMs = performance.now() - tDecode0;
          G.postMessage(
            { id: m.id, op: 'body', pieces, loadMs, decodeMs, ms: performance.now() - t0 },
            pieces.flatMap(({ piece }) => [piece.q.buffer, piece.tint.buffer]),
          );
          return;
        }
        if (m.op === 'test_mesh') {
          // Deterministic synthetic voxel meshing harness for automated verification tests
          const w = 1, h = 1;
          const sec = new Uint16Array(4096);
          const usedKeys = new Set();
          for (const [bx, by, bz, key] of (m.blocks || [])) {
            usedKeys.add(key);
          }
          for (const key of usedKeys) {
            if (!stateId.has(key)) newState(key);
          }
          if (fresh.length) await learnAll();
          for (const [bx, by, bz, key] of (m.blocks || [])) {
            const id = stateId.get(key) || 0;
            if (id && gone[id] !== 1) {
              sec[((by & 15) << 8) | ((bz & 15) << 4) | (bx & 15)] = id;
            }
          }
          let gridObj = { grid: [sec], w, h };
          let ctApplied = 0;
          if (m.connected !== false) {
            const res = await connectGridWindow(gridObj, 0, 1, 0, 1);
            gridObj = res.g;
            ctApplied = res.applied;
          }
          const piece = mesh(gridObj, 0, 0, 1, 0, 1, false, null);
          const groupCounts = Array.from(piece.n);
          const opaqueQuads = groupCounts.slice(0, 7).reduce((a, b) => a + b, 0);
          const translucentQuads = groupCounts[7] || 0;
          const opaqueFaces = [0, 0, 0, 0, 0, 0, 0];
          const translucentFaces = [0, 0, 0, 0, 0, 0, 0];
          const opaqueMats = new Set();
          const translucentMats = new Set();
          const q = piece.q;
          const total = opaqueQuads + translucentQuads;
          for (let qi = 0; qi < total; qi++) {
            const kWord = q[qi * 2 + 1];
            const f = (kWord >>> 16) & 7;
            const matId = kWord >>> 19;
            if (qi < opaqueQuads) {
              opaqueFaces[f]++;
              opaqueMats.add(matId);
            } else {
              translucentFaces[f]++;
              translucentMats.add(matId);
            }
          }
          const stateMeta = {};
          for (const key of usedKeys) {
            const id = stateId.get(key) || 0;
            stateMeta[key] = {
              id,
              waterOcc: !!(sBits[id] & WATER_OCC),
              trans: !!(sBits[id] & TRANS),
              liquid: !!(sBits[id] & LIQUID),
              cube: !!(sBits[id] & CUBE),
              group: sGroup[id],
              hasCt: !!(sCt[id] && sCt[id].length),
              hasMany: !!sMany[id],
              cubeMats: [0, 1, 2, 3, 4, 5].map(f => sMat[id * 6 + f]),
            };
          }
          G.postMessage({
            id: m.id,
            op: 'test_mesh',
            totalQuads: total,
            opaqueQuads,
            translucentQuads,
            groupCounts,
            opaqueFaces,
            translucentFaces,
            opaqueMats: [...opaqueMats],
            translucentMats: [...translucentMats],
            ctApplied,
            waterMatId,
            stateMeta,
          });
        }
      } catch (err) {
        G.postMessage({ id: m.id, op: m.op, rx: m.rx, rz: m.rz, version: m.version, error: err.message || String(err) });
      }
    }

    G.onmessage = e => {
      const m = e.data;
      if (m.baseUrl) BASE = String(m.baseUrl).replace(/\/?$/, '/');
      if (m.port) {
        port = m.port;
        port.onmessage = x => {
          const r = pendingAssetReqs.get(x.data.id);
          pendingAssetReqs.delete(x.data.id);
          if (r) r(x.data.states);
        };
        return;
      }
      line = line.then(() => handleJob(m));
    };
  }
})(typeof self !== 'undefined' ? self : globalThis);
