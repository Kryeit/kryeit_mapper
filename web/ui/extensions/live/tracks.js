/* Kryeit Spectrum: Create's train tracks, as /api/tracks gives them.
   Two things: the turns, diagonals and slopes as real tracks near the camera (the server map leaves those out),
   and a track map from further away, one line per track in the colour of its network.
   Steam 'n' Rails: every wood, wide and narrow tracks, tracks without sleepers and the monorail. No pictures of the mods are needed: sleepers are brown, rails grey. */
const CELL = 128,
  STEP = 0.5,
  PIECE = 32,
  NEAR = 300,
  MOST = 400000,
  PICS = 31;
const TV = `#version 300 es
precision highp float;layout(location=0) in vec3 a;layout(location=1) in vec4 b;uniform mat4 VP;uniform vec3 off;out vec3 rel;flat out float sh;flat out int w;
void main(){rel=a+off;sh=b.z;w=int(b.w*255.+.5);gl_Position=VP*vec4(rel,1);}`;
const TF = `#version 300 es
precision highp float;in vec3 rel;flat in float sh;flat in int w;uniform vec4 fog;out vec4 o;
void main(){vec3 c=w>127?vec3(.6,.6,.63):vec3(.37,.33,.28);o=vec4(mix(c*sh,fog.rgb,1.-exp(-length(rel)*fog.w)),1);}`;
// one track of the map: a line that stays as wide on the screen, with round ends
const LV = `#version 300 es
precision highp float;layout(location=0) in vec3 a;layout(location=1) in vec3 b;layout(location=2) in vec4 c;uniform mat4 VP;uniform vec3 off;uniform vec2 view;uniform float hw;uniform vec2 fade;
out vec2 at;flat out float len;flat out vec3 col;out float al;
void main(){
  vec4 P=VP*vec4(a+off,1),Q=VP*vec4(b+off,1);float p=P.z+P.w,q=Q.z+Q.w;
  if(p<=0.&&q<=0.){gl_Position=vec4(2,2,2,1);return;}
  if(p<0.)P=mix(P,Q,p/(p-q)+1e-4);else if(q<0.)Q=mix(Q,P,q/(q-p)+1e-4);
  vec2 s=P.xy/P.w*view*.5,e=Q.xy/Q.w*view*.5,d=e-s;len=length(d);d=len>.001?d/len:vec2(1,0);
  float x=float(gl_VertexID&1),y=float(gl_VertexID>>1)*2.-1.,r=hw+1.;at=vec2(mix(-r,len+r,x),y*r);
  vec2 g=s+d*at.x+vec2(-d.y,d.x)*at.y;col=c.rgb;al=smoothstep(fade.x,fade.y,mix(P.w,Q.w,x));gl_Position=vec4(g/view*2.,0,1);
}`;
const LF = `#version 300 es
precision highp float;in vec2 at;flat in float len;flat in vec3 col;in float al;uniform float hw;uniform float dark;out vec4 o;
void main(){float d=length(vec2(at.x-clamp(at.x,0.,len),at.y)),a=clamp(hw+.5-d,0.,1.)*al;if(a<.01)discard;o=vec4(mix(col,vec3(.04,.035,.07),dark),a*mix(1.,.8,dark));}`;

const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = a => {
  const l = Math.hypot(...a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};

/* Shapes. Sleeper: pieces [from, to, u, u] across the track, and its end. Rails: how far from the middle */
const GAUGE = {
  '': {
    r: 0.965,
    s: [
      [-1.37, 0, 11, 0],
      [0, 1.37, 0, 11],
    ],
  },
  wide: {
    r: 1.465,
    s: [
      [-1.87, -0.5, 11, 0],
      [-0.5, 0.5, 0, 8],
      [0.5, 1.87, 0, 11],
    ],
  },
  narrow: {
    r: 0.5275,
    s: [
      [-0.934, 0, 11, 3.5],
      [0, 0.934, 3.5, 11],
    ],
  },
};
/** a material of the game (railways:spruce_wide) → {g: shape, ties, mono, pic: its picture} */
function style(m) {
  m = typeof m === 'string' && /^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(m) ? m : 'create:andesite';
  const [, ns, name, g] = /^(.+?):(.+?)(?:_(wide|narrow))?$/.exec(m),
    mono = name === 'monorail';
  return {
    g: GAUGE[g || ''],
    ties: name !== 'tieless',
    mono,
    pic: mono
      ? ns + ':block/monorail/monorail'
      : /^(create_)?andesite$/.test(name)
        ? 'create:block/standard_track'
        : `${ns}:block/track/${name}/standard_track_${name}`,
  };
}

/** one track: straight, or a turn with its two pulling points. at(s) = point and directions s blocks along it */
class Rail {
  constructor(p) {
    this.p = p;
    if (p.length === 6) this.len = Math.hypot(p[3] - p[0], p[4] - p[1], p[5] - p[2]);
    else this.len = this.arc();
  }
  pt(t) {
    const p = this.p,
      u = 1 - t,
      a = u * u * u,
      b = 3 * u * u * t,
      c = 3 * u * t * t,
      d = t * t * t;
    return [0, 1, 2].map(i => a * p[i] + b * p[i + 3] + c * p[i + 6] + d * p[i + 9]);
  }
  arc() {
    const p = this.p,
      n = Math.min(512, 8 + Math.ceil(2 * Math.hypot(p[9] - p[0], p[10] - p[1], p[11] - p[2]))),
      l = [0];
    let a = this.pt(0);
    for (let i = 1; i <= n; i++) {
      const b = this.pt(i / n);
      l.push(l[i - 1] + Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]));
      a = b;
    }
    this.l = l;
    return l[n];
  }
  at(s) {
    const p = this.p;
    let o, d;
    if (!this.l) {
      const t = s / this.len;
      o = [0, 1, 2].map(i => p[i] + (p[i + 3] - p[i]) * t);
      d = [0, 1, 2].map(i => p[i + 3] - p[i]);
    } else {
      const l = this.l;
      let a = 0,
        b = l.length - 1;
      while (b - a > 1) {
        const m = (a + b) >> 1;
        if (l[m] <= s) a = m;
        else b = m;
      }
      const t = (a + Math.min(1, (s - l[a]) / (l[b] - l[a] || 1))) / (l.length - 1),
        u = 1 - t;
      o = this.pt(t);
      d = [0, 1, 2].map(
        i => u * u * (p[i + 3] - p[i]) + 2 * u * t * (p[i + 6] - p[i + 3]) + t * t * (p[i + 9] - p[i + 6]),
      );
    }
    d = unit(d);
    const side = unit(cross([0, 1, 0], d));
    return { o, d, side, up: cross(d, side) };
  }
}

export class Tracks {
  constructor(map) {
    this.map = map;
    this.pics = [];
    this.styles = new Map();
    this.on = true;
    this.data = null;
    this.cells = new Map();
    this.all = false;
    const gl = (this.gl = map.gl);
    this.p3 = map.prog('tracks', TV, TF, ['VP', 'off', 'fog']);
    this.pL = map.prog('track lines', LV, LF, ['VP', 'off', 'view', 'hw', 'fade', 'dark']);
    this.vL = gl.createVertexArray();
    this.bL = gl.createBuffer();
    gl.bindVertexArray(this.vL);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bL);
    for (let i = 0; i < 3; i++) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribDivisor(i, 1);
      if (i < 2) gl.vertexAttribPointer(i, 3, gl.FLOAT, false, 28, i * 12);
      else gl.vertexAttribPointer(i, 4, gl.UNSIGNED_BYTE, true, 28, 24);
    }
    gl.bindVertexArray(null);
    this.ix = gl.createBuffer();
    this.nix = 0;
  }

  style(m) {
    let s = this.styles.get(m);
    if (s) return s;
    s = style(m);
    this.styles.set(m, s);
    let i = this.pics.indexOf(s.pic);
    if (i < 0) {
      i = this.pics.length;
      if (i < PICS) this.pics.push(s.pic);
      else i = PICS;
    }
    s.layer = i;
    return s;
  }
  /** what /api/tracks answers → what set() takes. Throws when it is something else */
  static read(j) {
    if (!j || j.kryeit !== 'tracks' || j.v !== 1 || !Array.isArray(j.nets)) throw Error('not a track file');
    const ok = (a, i, n) => {
        for (let k = 0; k < n; k++) if (typeof a[i + k] !== 'number' || !(Math.abs(a[i + k]) <= 3e7)) return false;
        return true;
      },
      list = x => (Array.isArray(x) ? x : []);
    const rails = [],
      st = [],
      si = [],
      mats = list(j.mats).slice(0, 999);
    let len = 0;
    for (const net of j.nets) {
      const c = (net.c >>> 0) & 0xffffff;
      for (const [l, m] of [
        [list(net.s), 6],
        [list(net.t), 12],
      ])
        for (let i = 0; i + m < l.length && rails.length < MOST; i += m + 1)
          if (ok(l, i, m)) {
            const e = new Rail(l.slice(i, i + m));
            if (!(e.len > 0.01 && e.len < 1e5)) continue;
            e.c = c;
            e.m = mats[l[i + m]];
            rails.push(e);
            len += e.len;
          }
      const s = list(net.st);
      for (let i = 0; i + 3 < s.length && st.length < 5000; i += 4)
        if (typeof s[i] === 'string' && ok(s, i + 1, 3))
          st.push({ name: s[i].slice(0, 80), at: [s[i + 1], s[i + 2], s[i + 3]], c });
      const g = list(net.si);
      for (let i = 0; i + 6 < g.length && si.length < 20000; i += 7)
        if (/^[\w-]{5}$/.test(g[i]) && ok(g, i + 1, 6))
          si.push({
            k: 'signals',
            key: g[i],
            at: g.slice(i + 1, i + 4),
            d: g.slice(i + 4, i + 6),
            chain: g[i + 6] ? 1 : 0,
            text: g[i + 6] ? 'Chain signal' : 'Signal',
          });
    }
    return rails.length ? { rails, st, si, len } : null;
  }

  clear() {
    for (const c of this.cells.values())
      if (c.b) {
        this.gl.deleteBuffer(c.b);
        this.gl.deleteVertexArray(c.va);
      }
    this.cells = new Map();
    this.data = null;
    this.n = 0;
  }
  set(data, all) {
    this.clear();
    this.data = data;
    this.all = !!all;
    this.map.touch();
    if (!data) return;
    const gl = this.gl;
    const o = (this.o = [0, 1, 2].map(i => Math.round(data.rails[0].p[i]))),
      f = [],
      c = [];
    for (const r of data.rails) {
      const p = r.p,
        turn = p.length > 6,
        put = (a, b) => {
          for (const q of [a, b]) for (let i = 0; i < 3; i++) f.push(q[i] - o[i]);
          c.push(r.c);
        };
      if (!turn) put(p, p.slice(3));
      else {
        const n = Math.max(4, Math.min(24, Math.round(r.len / 3)));
        let a = r.pt(0);
        for (let i = 1; i <= n; i++) {
          const b = r.pt(i / n);
          put(a, b);
          a = b;
        }
      }
      if (!turn && !all && p[1] === p[4] && (Math.abs(p[0] - p[3]) < 0.01 || Math.abs(p[2] - p[5]) < 0.01)) continue; // already there as blocks
      const n = Math.max(1, Math.round(r.len / STEP));
      for (let i = 0; i < n; i += PIECE) {
        const e = Math.min(n, i + PIECE),
          m = r.at(((i + e) / 2 / n) * r.len).o,
          x = Math.floor(m[0] / CELL),
          z = Math.floor(m[2] / CELL),
          k = x + ',' + z;
        let q = this.cells.get(k);
        if (!q) this.cells.set(k, (q = { x: x * CELL, z: z * CELL, y: Math.round(m[1]), l: [] }));
        q.l.push([r, i, e, n]);
      }
    }
    const d = new ArrayBuffer(c.length * 28),
      F = new Float32Array(d),
      U = new Uint8Array(d);
    this.n = c.length;
    c.forEach((v, i) => {
      F.set(f.slice(i * 6, i * 6 + 6), i * 7);
      const k = 255 / Math.max(120, v >> 16, (v >> 8) & 255, v & 255);
      U[i * 28 + 24] = (v >> 16) * k;
      U[i * 28 + 25] = ((v >> 8) & 255) * k;
      U[i * 28 + 26] = (v & 255) * k;
    });
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bL);
    gl.bufferData(gl.ARRAY_BUFFER, d, gl.STATIC_DRAW);
  }

  /** sleepers and rails of one cell. Sizes and the places on the picture are those of Create's straight track */
  build(c) {
    const gl = this.gl;
    let n = 0,
      pic = 0;
    for (const [r, a, b] of c.l) {
      const s = this.style(r.m);
      n += (b - a) * (s.mono ? 10 : (s.ties ? s.g.s.length * 4 + 2 : 0) + 8);
    }
    const d = new ArrayBuffer(n * 64),
      F = new Float32Array(d),
      U = new Uint8Array(d);
    let v = 0;
    const quad = (q, u0, v0, u1, v1, rail) => {
      const m = unit(
          cross(
            [0, 1, 2].map(i => q[1][i] - q[0][i]),
            [0, 1, 2].map(i => q[3][i] - q[0][i]),
          ),
        ),
        s = m[0] * m[0] * 0.642 + m[2] * m[2] * 0.821 + m[1] * m[1] * (m[1] > 0 ? 1 : 0.4);
      for (let i = 0; i < 4; i++, v++) {
        F[v * 4] = q[i][0] - c.x;
        F[v * 4 + 1] = q[i][1] - c.y;
        F[v * 4 + 2] = q[i][2] - c.z;
        const o = v * 16 + 12;
        U[o] = (i === 1 || i === 2 ? u1 : u0) * 8;
        U[o + 1] = (i > 1 ? v1 : v0) * 8;
        U[o + 2] = s * 255;
        U[o + 3] = pic | (rail ? 128 : 0);
      }
    };
    const on = (f, s, u, d) => [0, 1, 2].map(i => f.o[i] + f.side[i] * s + f.up[i] * u + f.d[i] * (d || 0));
    for (const [r, a, b, n] of c.l) {
      let f = r.at((a / n) * r.len);
      const {
        g: { r: R, s: tie },
        ties,
        mono,
        layer,
      } = this.style(r.m);
      pic = layer;
      if (mono) {
        // a beam with a wider plate below and above it
        for (let k = a; k < b; k++) {
          const g = r.at(((k + 1) / n) * r.len);
          const wall = (w, lo, hi, u, v0, v1, w0, w1) => {
            quad([on(g, -w, hi), on(f, -w, hi), on(f, -w, lo), on(g, -w, lo)], u, v0, u + 2, v1, 1);
            quad([on(f, w, hi), on(g, w, hi), on(g, w, lo), on(f, w, lo)], u, w0, u + 2, w1, 1);
          };
          wall(0.5, 0, 0.1875, 8, 6, 6.75, 4.5, 5.25);
          wall(0.375, 0.1875, 0.8125, 0, 7.75, 10.25, 7.75, 10.25);
          wall(0.5, 0.8125, 1, 8, 6, 6.75, 4.5, 5.25);
          for (const [y, v0, v1] of [
            [1, 0, 4],
            [0.1875, 4, 8],
          ])
            quad([on(f, -0.5, y), on(g, -0.5, y), on(g, 0.5, y), on(f, 0.5, y)], 1, v0, 3, v1, 1);
          for (const [y, v0, v1] of [
            [0.8125, 4, 8],
            [0, 0, 4],
          ])
            quad([on(g, -0.5, y), on(f, -0.5, y), on(f, 0.5, y), on(g, 0.5, y)], 1, v0, 3, v1, 1);
          f = g;
        }
        continue;
      }
      for (let k = a; k < b; k++) {
        const m = r.at(((k + 0.5) / n) * r.len),
          g = r.at(((k + 1) / n) * r.len),
          D = 0.125,
          lo = -0.122,
          hi = 0.134;
        if (ties)
          for (const [l, e, p, q] of tie) {
            quad([on(m, l, hi, D), on(m, e, hi, D), on(m, e, hi, -D), on(m, l, hi, -D)], p, 4, q, 6);
            quad([on(m, l, lo, -D), on(m, e, lo, -D), on(m, e, lo, D), on(m, l, lo, D)], p, 4, q, 6);
            quad([on(m, l, hi, -D), on(m, e, hi, -D), on(m, e, lo, -D), on(m, l, lo, -D)], p, 2, q, 4);
            quad([on(m, e, hi, D), on(m, l, hi, D), on(m, l, lo, D), on(m, e, lo, D)], q, 2, p, 4);
          }
        if (ties) {
          const S = -tie[0][0];
          quad([on(m, S, hi, -D), on(m, S, hi, D), on(m, S, lo, D), on(m, S, lo, -D)], 0, 2, 2, 4);
          quad([on(m, -S, hi, D), on(m, -S, hi, -D), on(m, -S, lo, -D), on(m, -S, lo, D)], 0, 2, 2, 4);
        }
        for (const x of [-R, R]) {
          const u = (k % 2) * 4;
          quad(
            [on(f, x - 0.131, 0.071), on(g, x - 0.131, 0.071), on(g, x + 0.131, 0.071), on(f, x + 0.131, 0.071)],
            u,
            8.5,
            u + 4,
            10.5,
            1,
          );
          quad(
            [on(g, x - 0.097, 0.346), on(f, x - 0.097, 0.346), on(f, x - 0.097, 0.071), on(g, x - 0.097, 0.071)],
            u,
            6,
            u + 4,
            8,
            1,
          );
          quad(
            [on(f, x + 0.097, 0.346), on(g, x + 0.097, 0.346), on(g, x + 0.097, 0.071), on(f, x + 0.097, 0.071)],
            u,
            6,
            u + 4,
            8,
            1,
          );
          quad(
            [on(f, x - 0.125, 0.346), on(g, x - 0.125, 0.346), on(g, x + 0.125, 0.346), on(f, x + 0.125, 0.346)],
            u,
            11.5,
            u + 4,
            13.5,
            1,
          );
        }
        f = g;
      }
    }
    const q = v / 4;
    c.n = q * 6;
    c.va = gl.createVertexArray();
    c.b = gl.createBuffer();
    gl.bindVertexArray(c.va);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ix);
    if (q > this.nix) {
      this.nix = Math.max(q, 4096, this.nix * 2);
      const ix = new Uint32Array(this.nix * 6);
      for (let i = 0; i < this.nix; i++)
        ix.set(
          [0, 1, 2, 0, 2, 3].map(k => k + i * 4),
          i * 6,
        );
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, ix, gl.STATIC_DRAW);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, c.b);
    gl.bufferData(gl.ARRAY_BUFFER, d, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.UNSIGNED_BYTE, true, 16, 12);
  }

  /** the real tracks near the camera */
  near(v, fog) {
    if (!this.data || (v.ortho && v.halfH > NEAR)) return;
    const gl = this.gl,
      P = this.p3;
    let set = false,
      room = 1;
    const l = [],
      [X, Z] = v.ortho ? [this.map.cam.x, this.map.cam.z] : [v.p[0], v.p[2]];
    for (const c of this.cells.values()) {
      const d = Math.hypot(Math.max(c.x - X, 0, X - c.x - CELL), Math.max(c.z - Z, 0, Z - c.z - CELL));
      if (d < NEAR && (v.ortho || Math.abs(v.p[1] - c.y) < 700)) l.push([d, c]);
    }
    for (const [, c] of l.sort((a, b) => a[0] - b[0])) {
      if (!c.b) {
        if (!room) {
          this.map.touch();
          continue;
        }
        room = 0;
        this.build(c);
      }
      if (!set) {
        set = true;
        gl.useProgram(P.p);
        gl.uniformMatrix4fv(P.VP, false, v.m);
        gl.uniform4f(P.fog, ...fog);
      }
      gl.uniform3f(P.off, c.x - v.p[0], c.y - v.p[1], c.z - v.p[2]);
      gl.bindVertexArray(c.va);
      gl.drawElements(gl.TRIANGLES, c.n, gl.UNSIGNED_INT, 0);
    }
    return set;
  }

  /** the track map, on top of the finished picture. Close by it makes room for the real tracks */
  lines(v) {
    if (!this.on || !this.n || (v.ortho && v.halfH < 90)) return;
    const gl = this.gl,
      L = this.pL,
      k = gl.drawingBufferWidth / v.w,
      w = 1.5 * k;
    gl.useProgram(L.p);
    gl.uniformMatrix4fv(L.VP, false, v.m);
    gl.uniform3f(L.off, this.o[0] - v.p[0], this.o[1] - v.p[1], this.o[2] - v.p[2]);
    gl.uniform2f(L.view, gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.uniform2f(L.fade, ...(v.ortho ? [-2, -1] : [140, 320]));
    gl.bindVertexArray(this.vL);
    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    for (const dark of [1, 0]) {
      gl.uniform1f(L.dark, dark);
      gl.uniform1f(L.hw, w + dark * 1.5 * k);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.n);
    }
    gl.disable(gl.BLEND);
    gl.bindVertexArray(this.map.empty);
  }
}
