/* Kryeit Spectrum Local Prototype — Custom WebGL2 Packed-Quad Renderer
   Zero Three.js. Uses instanced TRIANGLE_STRIP rendering of packed 8-byte quads
   plus a dedicated uint biomeTint attribute (0x01000000 | R | G<<8 | B<<16),
   EDL outline finishing pass, depth-buffer picking, WebGL2 world-border overlay,
   off-main-thread asset/terrain worker pool via MessageChannel, and atomic GPU
   buffer swaps on SSE region_updated events. */

import { BASE_URL, appUrl } from './base-url.js';
import { TileFiles } from './tile-files.js';

const VS = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp usampler2D;

layout(location=0) in uvec2 a;
layout(location=1) in uint biomeTint;

uniform mat4 VP;
uniform vec3 off;
uniform float grow, cut, S, uOrtho;
uniform usampler2D mats;
uniform sampler2D defs;

flat out uvec4 mat;
flat out vec4 ao;
flat out float shade;
flat out int face;
flat out uint vBiomeTint;
out vec2 uv;
out vec2 at;
out vec3 rel;

#ifdef BODY
// A ship: p + off is in its own blocks, then turned and placed in the world.
uniform mat3 uRot;
uniform vec3 uPos, uPivot;
vec3 place(vec3 p) { return uRot * (p + off - uPivot) + uPos; }
float lit(vec3 n) { return dot(n * n, vec3(0.6, n.y > 0.0 ? 1.0 : 0.5, 0.8)); }
#else
vec3 place(vec3 p) { return p + off; }
#endif

vec4 D(int i, int k) {
  return texelFetch(defs, ivec2((i & 255) * 6 + k, i >> 8), 0);
}

void main() {
  int f = int((a.y >> 16u) & 7u);
  int m = int(a.y >> 19u);
  mat = texelFetch(mats, ivec2(m & 127, m >> 7), 0);
  face = f;
  vBiomeTint = biomeTint;
  ao = vec4(3.0);
  at = vec2(0.0);
  uv = vec2(0.0);
  rel = vec3(0.0);
  shade = 1.0;

  uint P = a.x, K = a.y;
  vec3 p = f == 6
    ? vec3(P & 255u, (P >> 10u) & 1023u, (P >> 20u) & 255u)
    : vec3(P & 1023u, (P >> 10u) & 1023u, (P >> 20u) & 1023u);
  float Y = p.y;
  vec4 none = vec4(2.0, 2.0, 2.0, 1.0);

  if (f == 6) {
    int i = int((K & 65535u) | ((P >> 30u) << 16u) | (((P >> 8u) & 3u) << 18u) | (((P >> 28u) & 3u) << 20u));
    int c = gl_VertexID == 2 ? 3 : gl_VertexID == 3 ? 2 : gl_VertexID;
    vec4 q = D(i, c), n = D(i, 5);
    p += q.xyz;
    rel = place(p);
    shade = abs(n.w);
#ifdef BODY
    bool flatLit = abs(shade - lit(n.xyz)) > 0.01;
    n.xyz = uRot * n.xyz;
    if (!flatLit) shade = lit(n.xyz);
#endif
    if (n.w > 0.0 && (uOrtho > 0.5 ? n.y < -0.01 : dot(n.xyz, rel) >= 0.0)) {
      gl_Position = none;
      return;
    }
    vec4 vs = D(i, 4);
    uv = vec2(q.w, c == 0 ? vs.x : c == 1 ? vs.y : c == 2 ? vs.z : vs.w);
    gl_Position = VP * vec4(rel, 1.0);
    return;
  }

  vec3 q = place(p);
  float iu = float(gl_VertexID & 1);
  float iv = float(gl_VertexID >> 1);
  float w = float((K & 15u) + 1u) * S;
  float h = float(((K >> 4u) & 15u) + 1u) * S;
  bool top = ((mat.x >> 20u) & 1u) == 1u;
#ifdef BODY
  vec3 N = uRot[f < 2 ? 0 : f < 4 ? 1 : 2] * ((f & 1) == 0 ? 1.0 : -1.0);
  if (uOrtho > 0.5 ? N.y < 0.01 : dot(N, q) >= 0.0) {
    gl_Position = none;
    return;
  }
#else
  if (uOrtho > 0.5) {
    if (f != 2) {
      gl_Position = none;
      return;
    }
  } else {
    float side = f < 2 ? q.x : f < 4 ? q.y : q.z;
    if ((f & 1) == 0 ? side >= 0.0 : side <= 0.0) {
      gl_Position = none;
      return;
    }
  }
#endif
  float e = ((mat.x >> 16u) & 3u) == 2u ? 0.0 : (uOrtho > 0.5 ? grow : length(q) * grow);
  float u = iu * w + (iu * 2.0 - 1.0) * e;
  float v = iv * h + (iv * 2.0 - 1.0) * (iv > 0.5 && (f < 2 || f > 3) ? 0.0 : e);
  if (top && (f == 2 || (f != 3 && iv > 0.5))) {
    p.y -= S > 1.0 && ((mat.x >> 16u) & 3u) == 2u ? 1.111 : 0.111;
  }
  p += f < 2 ? vec3(0.0, v, u) : f < 4 ? vec3(u, 0.0, v) : vec3(u, v, 0.0);
  uv = f == 2 ? p.xz
     : f == 3 ? vec2(p.x, -p.z)
     : f == 4 ? vec2(p.x, -p.y)
     : f == 5 ? vec2(-p.x, -p.y)
     : f == 1 ? vec2(p.z, -p.y)
     : vec2(-p.z, -p.y);
  ao = vec4((K >> 8u) & 3u, (K >> 10u) & 3u, (K >> 12u) & 3u, (K >> 14u) & 3u);
  at = vec2(iu, iv);
#ifdef BODY
  shade = lit(N);
#else
  shade = f == 2 ? (cut > 0.0 && Y >= cut ? 0.38 : 1.0) : f == 3 ? 0.5 : f < 2 ? 0.6 : 0.8;
#endif
  rel = place(p);
  gl_Position = VP * vec4(rel, 1.0);
}`;

const FS = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2DArray;

flat in uvec4 mat;
flat in vec4 ao;
flat in float shade;
flat in int face;
flat in uint vBiomeTint;
in vec2 uv;
in vec2 at;
in vec3 rel;
out vec4 o;

uniform sampler2DArray tex;
uniform vec4 fog;

vec3 un(uint c) {
  return vec3(c & 255u, (c >> 8u) & 255u, (c >> 16u) & 255u) / 255.0;
}

void main() {
  vec2 dx = dFdx(uv), dy = dFdy(uv);
  uint k = (mat.x >> 16u) & 3u;
  vec4 c = vec4(0.0);
  if (k == 3u) {
    c = vec4(un(mat.z), 1.0);
  } else {
    vec2 t = uv;
    uint r = (mat.x >> 12u) & 3u;
    if (face < 6) {
      if (((mat.x >> 14u) & 1u) == 1u) t.x = 1.0 - t.x;
      t = r == 1u ? vec2(1.0 - t.y, t.x) : r == 2u ? 1.0 - t : r == 3u ? vec2(t.y, 1.0 - t.x) : t;
      if (((mat.x >> 18u) & 1u) == 1u && (face == 2 || face == 3)) {
        ivec2 i = ivec2(floor(uv)) + 4096;
        uint h = uint(i.x) * 374761393u + uint(i.y) * 668265263u;
        h = (h ^ (h >> 13u)) * 1274126177u;
        h = (h >> 14u) & 3u;
        t = h == 1u ? vec2(-t.y, t.x) : h == 2u ? -t : h == 3u ? vec2(t.y, -t.x) : t;
        r += h;
      }
      if ((r & 1u) == 1u) {
        vec2 tmp = dx; dx = dx.yx; dy = dy.yx;
        // preserve per-axis swap on both derivatives
      }
    }
    c = textureGrad(tex, vec3(t, float(mat.x & 4095u)), dx, dy);
    if (k == 1u && c.a < 0.5) discard;
    if (k == 2u && c.a < 0.01) discard;
    if (k != 2u) c.a = 1.0;
    c.rgb *= un(mat.y);
  }
  if ((vBiomeTint & 0x01000000u) != 0u) {
    c.rgb *= un(vBiomeTint);
  }
  vec4 l = mix(vec4(0.52), vec4(1.0), ao / 3.0);
  c.rgb *= shade * mix(mix(l.x, l.y, at.x), mix(l.z, l.w, at.x), at.y);
  float f = 1.0 - exp(-length(rel) * fog.a);
  o = vec4(mix(c.rgb, fog.rgb, f), c.a);
}`;

const BVS = VS.replace('\n', '\n#define BODY\n');

const PVS = `#version 300 es
void main() {
  gl_Position = vec4(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0, 0.0, 1.0);
}`;

const PFS = `#version 300 es
precision highp float;
precision highp sampler2D;

uniform sampler2D ct, dt;
uniform vec2 px, nf;
uniform float edl, uOrtho;
out vec4 o;

float z(vec2 u) {
  float d = textureLod(dt, u, 0.0).r;
  if (d >= 1.0) return 1e9;
  return uOrtho > 0.5 ? mix(nf.x, nf.y, d) : nf.x * nf.y / (nf.y - d * (nf.y - nf.x));
}

void main() {
  vec2 u = gl_FragCoord.xy * px;
  vec4 c = textureLod(ct, u, 0.0);
  if (edl > 0.0) {
    float d = z(u);
    if (d < 1e8) {
      float s = 0.0, l = log2(d);
      for (int i = 0; i < 8; i++) {
        float a = float(i) * 0.7853982;
        float r = (i & 1) == 0 ? 1.4 : 2.8;
        float k = z(u + vec2(cos(a), sin(a)) * r * px);
        if (k < 1e8) {
          if (uOrtho > 0.5) s += min(0.12, max(0.0, (d - k) * 0.012));
          else s += min(0.12, max(0.0, l - log2(k)));
        }
      }
      float atten = uOrtho > 0.5 ? 1.0 : smoothstep(150.0, 1200.0, d) * 1.6;
      c.rgb *= mix(0.55, 1.0, exp(-s * edl * atten));
    }
  }
  o = vec4(c.rgb, 1.0);
}`;

const DFS = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D dt;
uniform vec2 at;
out vec4 o;
void main() {
  float d = texelFetch(dt, ivec2(at), 0).r;
  vec3 e = fract(d * vec3(1.0, 255.0, 65025.0));
  e -= e.yzz * vec3(1.0 / 255.0, 1.0 / 255.0, 0.0);
  o = vec4(e, d >= 1.0 ? 0.0 : 1.0);
}`;

const BF = `#version 300 es
precision highp float;
uniform highp sampler2D dt;
uniform vec2 px, nf, a, b;
uniform vec3 F, R, U, c;
uniform float sea, thick, glow, uOrtho;
out vec4 o;

void main() {
  float nx = gl_FragCoord.x * px.x * 2.0 - 1.0;
  float ny = gl_FragCoord.y * px.y * 2.0 - 1.0;
  float D = textureLod(dt, gl_FragCoord.xy * px, 0.0).r;
  float z = D < 1.0
    ? (uOrtho > 0.5 ? mix(nf.x, nf.y, D) : nf.x * nf.y / (nf.y - D * (nf.y - nf.x)))
    : 1e9;
  float g = z;
  o = vec4(0.0);
  if (uOrtho > 0.5) {
    if (D >= 1.0 && sea < 0.0) g = -sea;
    vec3 p = R * nx + U * ny + F * g;
    vec2 m = min(p.xz - a, b - p.xz);
    float q = min(m.x, m.y);
    float P = 2.0 * px.y * length(U) * thick;
    float w = max(0.35, P * 1.8);
    float e = abs(q);
    float k = 1.0 - smoothstep(w * 0.8, w * 1.2, e);
    float n = 1.0 - smoothstep(w * 1.9, w * 2.5, e);
    o = vec4(c * mix(1.0, mix(0.12, 1.0, k), n), mix(q > 0.0 ? glow * 0.25 * exp(-e / max(3.0, P * 20.0)) : 0.0, mix(0.55, 1.0, k), n));
    o.rgb *= o.a;
  } else {
    vec3 d = F + R * nx + U * ny;
    float y = min(d.y, -1e-5);
    if (D >= 1.0 && sea < 0.0 && d.y < -1e-5) g = sea / d.y;
    if (g < 2e5) {
      vec3 p = d * g;
      vec2 m = min(p.xz - a, b - p.xz);
      float q = min(m.x, m.y);
      float P = g * 2.0 * px.y * length(U) * thick;
      float l = clamp(g * 2.0 * (m.x < m.y ? length(vec2(R.x * px.x, (U.x - d.x / y * U.y) * px.y)) : length(vec2(R.z * px.x, (U.z - d.z / y * U.y) * px.y))) * thick, P, P * 12.0);
      float w = max(0.35, l * 1.8);
      float e = abs(q);
      float k = 1.0 - smoothstep(w * 0.8, w * 1.2, e);
      float n = 1.0 - smoothstep(w * 1.9, w * 2.5, e);
      o = vec4(c * mix(1.0, mix(0.12, 1.0, k), n), mix(q > 0.0 ? glow * 0.25 * exp(-e / max(3.0, P * 20.0)) : 0.0, mix(0.55, 1.0, k), n));
    }
    o.rgb *= o.a;
    for (int i = 0; i < 4 && glow > 0.0; i++) {
      bool X = i < 2;
      float f = i == 0 ? a.x : i == 1 ? b.x : i == 2 ? a.y : b.y;
      float t = f / (X ? d.x : d.z);
      if (!(t > 0.0 && t < g)) continue;
      vec3 p = d * t;
      float h = X ? p.z : p.x;
      if (h < (X ? a.y : a.x) || h > (X ? b.y : b.x)) continue;
      float A = 0.2 * (1.0 - smoothstep(1.0, 18.0, p.y - sea)) * (1.0 - smoothstep(1000.0, 2200.0, length(p.xz)));
      if (A > 0.002) o = vec4(c * A, A) + o * (1.0 - A);
    }
  }
  if (o.a < 0.004) discard;
}`;

const QUALITY = {
  low: { px: 3.4, mb: 160, res: 0.8, max: 1 },
  medium: { px: 2.0, mb: 600, res: 1.0, max: 1.5 },
  high: { px: 1.25, mb: 1400, res: 1.5, max: 2.0 },
  ultra: { px: 0.8, mb: 2400, res: 2.0, max: 2.0 },
};

const ORDER = [0, 4, 1, 5, 2, 6, 3];
const CLEAR = 7;
const JOBS = 2;
const HELD = 2;
const DEFAULT_SKY = [0.49, 0.67, 1.0];
const SEA = 62;
const BODY_SHOW = 4, BODY_LOAD = 12; // size on screen in pixels: drawn from, mesh fetched from
const BODY_KEEP = 96e6; // bytes of ship meshes kept on the GPU
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

/** Names the exact file of a region in its address, so the browser may keep it for good. */
const fileTag = (version, updatedAtMs) => (updatedAtMs ? `${version}-${updatedAtMs}` : `${version}`);

export class TerrainRenderer {
  constructor(canvas, opts = {}) {
    this.cv = canvas;
    this.opt = opts;
    this.regions = new Map();
    this.loadedRegions = new Set();
    this.workers = [];
    this.want = [];
    this.gen = 0;
    this.ids = 0;
    this.connectedTextures = true;
    this.maxLoadedRough = 196;
    this.bodies = [];
    this.bodiesEnabled = true;
    this.bodyMeshes = new Map(); // content hash -> mesh, shared by equal ships
    this.farBytes = 0;
    this.errorCounts = { webgl: 0, worker: 0, fetch: 0 };
    this.files = new TileFiles(BASE_URL, () => this.pump(), (...a) => this.onFileError(...a));

    let why = '';
    const note = e => { why = e.statusMessage || why; };
    canvas.addEventListener('webglcontextcreationerror', note);
    const want = { antialias: false, alpha: false, depth: false };
    const gl = this.gl =
      canvas.getContext('webgl2', { ...want, powerPreference: 'high-performance' }) ||
      canvas.getContext('webgl2', want);
    canvas.removeEventListener('webglcontextcreationerror', note);
    if (!gl) {
      this.errorCounts.webgl++;
      throw Object.assign(Error(why || 'WebGL2 unavailable'), { noWebGL: true });
    }

    canvas.addEventListener('webglcontextlost', e => {
      e.preventDefault();
      this.dead = true;
      this.errorCounts.webgl++;
      if (opts.onStatus) opts.onStatus({ lost: true });
    });

    this.cam = { mode: 'map', x: 0, y: 80, z: 256, dist: 340, yaw: 0, pitch: 48, speed: 60 };
    this.flat = false;
    this._savedPerspPitch = 48;
    this.fov = 50;
    this.mouseSensitivity = 1.0;
    this.invertMouseY = false;
    this.keys = new Set();
    this.altDown = false;
    this.inertia = { panX: 0, panZ: 0, yaw: 0, pitch: 0, zoom: 0, zoomX: null, zoomY: null };
    this.viewAnim = null;
    this._lastRightDragged = false;
    this._lastRightDragTime = 0;
    this.q = QUALITY.medium;
    this.ease = 1;
    this.pace = [];
    this.sky = DEFAULT_SKY;
    this.cut = 0;
    this.lines = true;
    this.maxHi = 320;
    this.detail = 0;
    this.assetStats = {
      statesResolved: 0, texturesLoaded: 0, matsCount: 0, defsCount: 0,
      objModels: 0, compositeModels: 0, copycats: 0, batchRequests: 0,
    };
    this.assetReady = false;
    this.borderBounds = null;
    this.overlays = []; // what extensions draw: {tick(t) -> needs a new picture?, scene(v, fog), paint(v)}
    this.showBorder = true;

    this.setup();
    this.initAssetWorker();
    this.input();

    this.resizeObs = new ResizeObserver(() => this.touch());
    this.resizeObs.observe(canvas);
    this.dirty = true;
    this.last = 0;
    this.fpsAccum = 0;
    this.fpsFrames = 0;
    this.fps = 0;
    this.lastFrameMs = 0;
    this.info = { quads: 0, calls: 0, regions: 0, levels: [0, 0, 0, 0, 0, 0], waiting: 0 };

    document.addEventListener('visibilitychange', () => { this.drew = false; this.touch(); });
    const tick = t => {
      if (this.stopped) return;
      requestAnimationFrame(tick);
      this.frame(t);
    };
    requestAnimationFrame(tick);
  }

  touch() { this.dirty = true; }

  /** Calls one step of every overlay. One that throws is dropped, the map itself goes on. */
  runOverlays(step, ...args) {
    let any = false;
    for (const o of this.overlays) {
      try {
        if (o[step]?.(...args)) any = true;
      } catch (e) {
        console.error('[map overlay]', e);
        this.overlays = this.overlays.filter(l => l !== o);
      }
    }
    return any;
  }
  setBodiesEnabled(on) {
    const next = !!on;
    if (this.bodiesEnabled === next) return;
    this.bodiesEnabled = next;
    this.touch();
    if (next) this.pump();
  }
  setSky(rgb) { if (Array.isArray(rgb) && rgb.length === 3) { this.sky = rgb; this.touch(); } }
  setLines(on) { this.lines = !!on; this.touch(); }
  setQuality(k) { this.q = QUALITY[k] || QUALITY.medium; this.ease = 1; this.pace = []; this.touch(); }
  setConnectedTextures(on) {
    const next = !!on;
    if (this.connectedTextures === next) return;
    this.connectedTextures = next;
    for (const r of this.loadedRegions) {
      if (r.cells) {
        for (const o of r.cells) {
          if (o.lv[0]) o.lv[0].stale = true;
          o.busy &= ~1;
        }
      }
    }
    for (const g of this.bodyMeshes.values()) g.stale = true;
    this.touch();
    this.pump();
  }
  setBorder(bounds, visible = true) {
    this.borderBounds = bounds;
    this.showBorder = !!visible;
    this.touch();
  }
  setFov(deg) {
    if (Number.isFinite(deg)) {
      this.fov = clamp(deg, 25, 110);
      this.touch();
    }
  }
  setFreeFlightSensitivity(v) {
    if (Number.isFinite(v)) this.mouseSensitivity = clamp(v, 0.1, 4.0);
  }
  setInvertMouseY(on) {
    this.invertMouseY = !!on;
  }
  setFlat(on) {
    const next = !!on;
    this.cancelAnim();
    if (next) {
      if (this.cam.mode === 'fly') this.setMode('map');
      if (!this.flat) this._savedPerspPitch = this.cam.pitch || 48;
      this.flat = true;
      this.inertia.pitch = 0;
      this.moved();
    } else {
      const wasFlat = this.flat;
      this.flat = false;
      if (wasFlat && this.cam.mode === 'map') {
        this.cam.pitch = clamp(this._savedPerspPitch || 48, 12, 89.5);
      }
      this.moved();
    }
  }
  wasRightDrag() {
    return this._lastRightDragged && (performance.now() - this._lastRightDragTime) < 400;
  }
  cancelAnim() {
    this.viewAnim = null;
  }
  clearInertia() {
    this.inertia.panX = 0;
    this.inertia.panZ = 0;
    this.inertia.yaw = 0;
    this.inertia.pitch = 0;
    this.inertia.zoom = 0;
  }

  prog(name, vs, fs, names) {
    const gl = this.gl, p = gl.createProgram();
    for (const [t, s] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
      const o = gl.createShader(t);
      gl.shaderSource(o, s);
      gl.compileShader(o);
      if (!gl.getShaderParameter(o, gl.COMPILE_STATUS) && !gl.isContextLost()) {
        throw Error(`${name} ${t === gl.VERTEX_SHADER ? 'VS' : 'FS'}: ${gl.getShaderInfoLog(o)}`);
      }
      gl.attachShader(p, o);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) {
      throw Error(`${name} link: ${gl.getProgramInfoLog(p)}`);
    }
    const r = { p };
    for (const n of names) r[n] = gl.getUniformLocation(p, n);
    return r;
  }

  setup() {
    const gl = this.gl;
    this.pMain = this.prog('main', VS, FS, ['VP', 'off', 'grow', 'cut', 'S', 'uOrtho', 'mats', 'defs', 'tex', 'fog']);
    this.pBody = this.prog('body', BVS, FS, ['VP', 'off', 'grow', 'S', 'uOrtho', 'mats', 'defs', 'tex', 'fog', 'uRot', 'uPos', 'uPivot']);
    this.pPost = this.prog('finish', PVS, PFS, ['ct', 'dt', 'px', 'nf', 'edl', 'uOrtho']);
    this.pPick = this.prog('pick', PVS, DFS, ['dt', 'at']);
    this.pBorder = this.prog('border', PVS, BF, ['dt', 'px', 'nf', 'a', 'b', 'F', 'R', 'U', 'c', 'sea', 'thick', 'glow', 'uOrtho']);

    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribDivisor(0, 1);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribDivisor(1, 1);
    gl.bindVertexArray(null);

    this.empty = gl.createVertexArray();
    const makeTex = f => {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, f);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, f);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    };
    this.tMat = makeTex(gl.NEAREST);
    this.tDef = makeTex(gl.NEAREST);
    this.tCol = makeTex(gl.LINEAR);
    this.tDep = makeTex(gl.NEAREST);
    this.tOne = makeTex(gl.NEAREST);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    this.fbOne = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbOne);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.tOne, 0);

    this.fb = gl.createFramebuffer();
    this.fw = this.fh = 0;

    this.layers = Math.min(gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS) || 2048, 4096);
    const A = gl.TEXTURE_2D_ARRAY;
    this.tTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(A, this.tTex);
    gl.texStorage3D(A, 6, gl.RGBA8, 32, 32, this.layers);
    gl.texParameteri(A, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(A, gl.TEXTURE_MIN_FILTER, gl.NEAREST_MIPMAP_LINEAR);
    gl.activeTexture(gl.TEXTURE0);

    this.mats = new Uint32Array(128 * 64 * 4);
    this.defs = new Float32Array(256 * 24 * 8);
    this.matNew = true;
    this.defNew = true;
  }

  initAssetWorker() {
    const gl = this.gl;
    const aw = this.assetWorker = new Worker(appUrl('workers/asset-worker.js'));
    aw.onerror = () => {
      this.errorCounts.worker++;
    };
    aw.onmessage = e => {
      const m = e.data;
      if (m.ready) {
        this.assetReady = true;
        if (m.stats) this.assetStats = m.stats;
        if (this.opt.onAssetReady) this.opt.onAssetReady();
        return;
      }
      if (m.stats) this.assetStats = m.stats;
      if (!m.mats) return;
      this.mats.set(m.mats.d, m.mats.at * 4);
      this.matNew = true;
      const end = m.defs.at * 24 + m.defs.d.length;
      if (end > this.defs.length) {
        let n = this.defs.length;
        while (n < end) n *= 2;
        const o = new Float32Array(n);
        o.set(this.defs);
        this.defs = o;
      }
      this.defs.set(m.defs.d, m.defs.at * 24);
      if (m.defs.d.length) this.defNew = true;
      if (m.tex && m.tex.length) {
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.tTex);
        for (const [l, d] of m.tex) {
          for (let i = 0, s = 32, o = 0; s; i++, o += s * s * 4, s >>= 1) {
            gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, i, 0, 0, l, s, s, 1, gl.RGBA, gl.UNSIGNED_BYTE, d, o);
          }
        }
      }
      this.touch();
    };
    aw.postMessage({ init: true, maxLayers: this.layers, baseUrl: BASE_URL });
  }

  size() {
    const gl = this.gl, c = this.cv, r = c.getBoundingClientRect();
    const s = Math.min(window.devicePixelRatio || 1, this.q.max);
    const w = Math.max(1, Math.round(r.width * s));
    const h = Math.max(1, Math.round(r.height * s));
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    const q = this.q.res;
    const f = q > 1
      ? Math.max(1, Math.min(s > 1.5 ? q - 0.5 : q, this.ease > 1 ? 1 : 9, Math.sqrt(2.4e7 / (w * h))))
      : q;
    const fw = Math.max(1, Math.round(w * f));
    const fh = Math.max(1, Math.round(h * f));
    if (fw !== this.fw || fh !== this.fh) {
      this.fw = fw; this.fh = fh;
      gl.bindTexture(gl.TEXTURE_2D, this.tCol);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, fw, fh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindTexture(gl.TEXTURE_2D, this.tDep);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, fw, fh, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.tCol, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this.tDep, 0);
    }
  }

  spawnWorkers() {
    for (const w of this.workers) w.terminate();
    this.workers = [];
    const gen = this.gen;
    const n = clamp((navigator.hardwareConcurrency || 4) - 2, 1, 6);
    for (let i = 0; i < n; i++) {
      const w = new Worker(appUrl('workers/terrain-worker.js'));
      w.jobs = new Map();
      w.held = [];
      w.near = i < Math.ceil(n / 2);
      Object.defineProperty(w, 'idle', { get: () => !w.jobs.size });
      const ch = new MessageChannel();
      this.assetWorker.postMessage({ port: ch.port1 }, [ch.port1]);
      w.postMessage({ port: ch.port2, baseUrl: BASE_URL }, [ch.port2]);
      w.onmessage = e => { if (gen === this.gen) this.onWorkerDone(w, e.data); };
      w.onerror = () => {
        if (gen === this.gen) {
          this.errorCounts.worker++;
          for (const id of [...w.jobs.keys()]) this.onWorkerDone(w, { id, error: 'worker crash' });
        }
      };
      this.workers.push(w);
    }
  }

  dropPiece(p) {
    if (!p) return;
    if (p.buf) this.gl.deleteBuffer(p.buf);
    if (p.tintBuf) this.gl.deleteBuffer(p.tintBuf);
  }

  /** Run a synthetic voxel mesh test on a live terrain worker (used by automated verification tests). */
  runSyntheticMeshTest(blocks, connected = true) {
    if (!this.workers.length) this.spawnWorkers();
    const w = this.workers[0];
    return new Promise((resolve, reject) => {
      const id = ++this.ids;
      w.jobs.set(id, { testResolve: resolve, testReject: reject });
      w.postMessage({ id, op: 'test_mesh', blocks, connected });
    });
  }

  /** Ships from /api/bodies. Their meshes load when they come into view. */
  setBodies(list) {
    this.bodies = list.map(({ content_hash: hash, min, max, pivot, pose }) => {
      const [x, y, z, w] = pose.quat;
      // Column-major, as WebGL wants it.
      const rot = [
        1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w),
        2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w),
        2 * (x * z + y * w), 2 * (y * z - x * w), 1 - 2 * (x * x + y * y),
      ];
      const mid = [0, 1, 2].map(i => (min[i] + max[i]) / 2 - pivot[i]);
      return {
        hash,
        rot,
        pivot,
        pos: pose.pos,
        mid: [0, 1, 2].map(i => pose.pos[i] + rot[i] * mid[0] + rot[i + 3] * mid[1] + rot[i + 6] * mid[2]),
        radius: Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2 + 1,
      };
    });
    this.touch();
  }

  loadBody(hash, g) {
    const w = this.workers.reduce((a, b) => (b.jobs.size < a.jobs.size ? b : a));
    g.busy = true;
    g.stale = false;
    this.sendJob(w, { body: g }, { op: 'body', hash, connected: this.connectedTextures });
  }

  onBodyDone(g, m) {
    g.busy = false;
    if (m.error) {
      g.failed = true;
      if (/HTTP \d+|fetch/i.test(m.error)) this.errorCounts.fetch++;
      else this.errorCounts.worker++;
      console.warn('[Renderer] Ship not loaded:', m.error);
      return;
    }
    if (this.opt.onTelemetrySample) {
      this.opt.onTelemetrySample({ op: 'body', loadMs: m.loadMs, decodeMs: m.decodeMs });
    }
    const old = g.pieces;
    g.pieces = m.pieces.map(({ x, z, piece }) => ({ x, z, p: this.uploadPiece(piece, 0, 0) }));
    g.size = g.pieces.reduce((n, o) => n + o.p.size, 0);
    for (const o of old) this.dropPiece(o.p);
    this.touch();
  }

  /** Ships in view, nearest first. Asks for missing meshes and lets go of old ones. */
  pickBodies(v, seen, focal, now) {
    const show = [], want = [];
    for (const b of this.bodies) {
      const [x, y, z] = b.mid.map((c, i) => c - v.p[i]), R = b.radius;
      const d = Math.max(1, Math.hypot(x, y, z) - R);
      const px = (2 * R * focal) / (v.ortho ? this.cam.dist : d);
      if (px < BODY_SHOW || !(seen(x - R, y - R, z - R, x + R, y + R, z + R) > 0)) continue;
      let g = this.bodyMeshes.get(b.hash);
      if (!g) this.bodyMeshes.set(b.hash, g = { pieces: [], size: 0, used: 0, busy: false, stale: true, failed: false });
      g.used = now;
      if (g.stale && !g.busy && !g.failed && px >= BODY_LOAD) want.push([d, b.hash, g]);
      if (g.pieces.length) show.push({ b, g, d });
    }
    want.sort((a, b) => a[0] - b[0]);
    let busy = 0, size = 0;
    for (const g of this.bodyMeshes.values()) { busy += g.busy; size += g.size; }
    for (const [, hash, g] of want) {
      if (busy >= 4 || !this.workers.length) break;
      if (g.busy) continue; // an equal ship already asked for it
      this.loadBody(hash, g);
      busy++;
    }
    if (size > BODY_KEEP) {
      const old = [...this.bodyMeshes].filter(([, g]) => g.used < now && !g.busy).sort((a, b) => a[1].used - b[1].used);
      for (const [hash, g] of old) {
        if (size <= BODY_KEEP) break;
        size -= g.size;
        for (const o of g.pieces) this.dropPiece(o.p);
        this.bodyMeshes.delete(hash);
      }
    }
    return show.sort((a, b) => a.d - b.d);
  }

  close() {
    this.gen++;
    for (const w of this.workers) w.terminate();
    this.workers = [];
    this.files.clear();
    clearTimeout(this.restTimer);
    for (const r of this.regions.values()) {
      for (const l in r.far) this.dropPiece(r.far[l]);
      if (r.cells) for (const o of r.cells) o.lv.forEach(p => this.dropPiece(p));
    }
    for (const g of this.bodyMeshes.values()) for (const o of g.pieces) this.dropPiece(o.p);
    this.bodyMeshes.clear();
    this.bodies = [];
    this.regions.clear();
    this.loadedRegions.clear();
    this.want = [];
    this.detail = 0;
    this.farBytes = 0;
    this.scan = null;
    this.stat = null;
    this.touch();
  }

  setRegions(list, opts = {}) {
    this.close();
    if (opts.sky) this.sky = opts.sky;
    if (opts.cut !== undefined) this.cut = opts.cut;
    for (const item of list) {
      const rx = item.rx, rz = item.rz;
      const key = item.key || `${rx},${rz}`;
      this.regions.set(`${rx},${rz}`, {
        x: rx,
        z: rz,
        key,
        version: item.version ?? 1,
        tag: fileTag(item.version ?? 1, item.updatedAtMs),
        st: 0,
        far: null,
        cells: null,
        lo: -64,
        hi: 320,
        empty: false,
        gone: false,
        meta: item,
      });
    }
    this.stat = { total: list.length, done: 0, failed: 0, chunks: 0, t0: performance.now(), land: 0 };
    this.spawnWorkers();
    this.touch();
    this.pump();
    this.emitStatus();
  }

  /** Real-time SSE update: keeps old GPU buffers visible while the new version loads & meshes off-thread. */
  updateRegion(rx, rz, version, updatedAtMs) {
    const k = `${rx},${rz}`;
    let r = this.regions.get(k);
    if (!r) {
      r = {
        x: rx, z: rz, key: k, version, tag: fileTag(version, updatedAtMs), st: 0, far: null, cells: null,
        lo: -64, hi: 320, empty: false, gone: false, meta: { rx, rz, version },
      };
      this.regions.set(k, r);
      if (this.stat) this.stat.total++;
    } else {
      r.version = version;
      r.tag = fileTag(version, updatedAtMs);
      r.gone = false;
      r.pendingRough = false;
      if (r.cells) {
        for (const o of r.cells) {
          for (let L = 0; L < 3; L++) {
            if (o.lv[L]) o.lv[L].stale = true;
          }
          o.busy = 0;
        }
      }
    }
    // Kick off fresh rough fetch immediately; old buffers stay active until atomic swap in onWorkerDone.
    // A region that isn't loaded is picked up by pump() once it is near enough.
    if (r.st) {
      r.pendingRough = true;
      this.files.loadRough(r);
    } else {
      this.scan = null;
    }
    this.pump();
    this.touch();
  }

  sendJob(w, job, msg) {
    const id = ++this.ids;
    w.jobs.set(id, job);
    clearTimeout(this.restTimer);
    w.postMessage({ ...msg, id });
    return id;
  }

  onFileError(r, error, rough) {
    this.errorCounts.fetch++;
    console.warn('[Renderer] Region not loaded:', error.message);
    if (!rough) return;
    const s = this.stat;
    if (r.st !== 2) { r.st = 2; if (s) s.done++; }
    r.pendingRough = false;
    r.gone = true;
    if (s) s.failed++;
    this.touch();
    this.emitStatus();
  }

  sendRough(w, { r, files, loadMs }) {
    r.st = r.st === 2 ? 2 : 1;
    this.sendJob(w, { r, tag: r.tag, version: r.version, loadMs }, {
      op: 'rough', rx: r.x, rz: r.z, version: r.version, cut: this.cut, files,
    });
  }

  sendFine(w, { r, o, L }) {
    o.busy |= 1 << L;
    const heldKey = `${r.x},${r.z}@${r.tag}`;
    const { files, loadMs } = this.files.takeFull(r);
    const idx = w.held.indexOf(heldKey);
    if (idx >= 0) w.held.splice(idx, 1);
    else if (w.held.length >= HELD) w.held.shift();
    w.held.push(heldKey);
    this.sendJob(w, { r, o, L, tag: r.tag, version: r.version, loadMs }, {
      op: 'fine',
      key: heldKey,
      rx: r.x,
      rz: r.z,
      version: r.version,
      cell: o.c,
      level: L,
      cut: this.cut,
      connected: this.connectedTextures,
      files,
    });
  }

  evictRegion(r) {
    if (!r) return;
    if (r.far) {
      for (const l in r.far) {
        this.farBytes = Math.max(0, this.farBytes - (r.far[l].size || 0));
        this.dropPiece(r.far[l]);
      }
      r.far = null;
    }
    if (r.cells) {
      for (const o of r.cells) {
        for (let L = 0; L < o.lv.length; L++) {
          if (o.lv[L]) {
            this.detail = Math.max(0, this.detail - (o.lv[L].size || 0));
            this.dropPiece(o.lv[L]);
            o.lv[L] = null;
          }
        }
        o.busy = 0;
      }
      r.cells = null;
    }
    r.st = 0;
    r.pendingRough = false;
    if (r.counted && this.stat) {
      this.stat.done = Math.max(0, this.stat.done - 1);
      r.counted = false;
    }
    this.loadedRegions.delete(r);
  }

  evictFarRegions(cx, cz, farRadius) {
    if (this.regions.size <= 64 || !this.loadedRegions.size) return;
    const evictRadius = Math.max(farRadius * 1.25, 6500);
    const ranked = [];
    for (const r of this.loadedRegions) {
      if (r.pendingRough) continue;
      const d = Math.hypot(r.x * 512 + 256 - cx, r.z * 512 + 256 - cz);
      ranked.push([d, r]);
    }
    ranked.sort((a, b) => b[0] - a[0]);
    let evicted = 0;
    for (const [d, r] of ranked) {
      if (d > evictRadius || this.loadedRegions.size > this.maxLoadedRough - 24) {
        if (d <= evictRadius && d < 2500) break;
        this.evictRegion(r);
        evicted++;
      } else {
        break;
      }
    }
    if (evicted > 0) {
      this.want = this.want.filter(o => this.loadedRegions.has(o.r));
      this.touch();
      this.emitStatus();
    }
  }

  pump() {
    if (!this.workers.length) return;
    const c = this.cam;
    const largeWorld = this.regions.size > 64;
    const farRadius = largeWorld ? clamp(Math.max(4096, c.dist * 3.5), 4096, 18000) : Infinity;
    if (largeWorld) this.evictFarRegions(c.x, c.z, farRadius);
    const want = this.want.filter(o => !o.r.gone && (!o.o.lv[o.L] || o.o.lv[o.L].stale) && !((o.o.busy >> o.L) & 1));
    const nextScan = () => {
      if (largeWorld && this.loadedRegions.size + this.files.roughCount >= this.maxLoadedRough) return null;
      const s = this.scan;
      if (!s || Math.hypot(s.x - c.x, s.z - c.z) > 256) {
        const candidates = [];
        for (const r of this.regions.values()) {
          if (r.st !== 0 || r.gone) continue;
          const dist = Math.hypot(r.x * 512 + 256 - c.x, r.z * 512 + 256 - c.z);
          if (dist <= farRadius) candidates.push([dist, r]);
        }
        candidates.sort((a, b) => b[0] - a[0]);
        this.scan = {
          x: c.x,
          z: c.z,
          l: candidates.map(a => a[1]),
        };
      }
      while (this.scan.l.length) {
        const r = this.scan.l.pop();
        if (r.st === 0 && !r.gone) return r;
      }
      return null;
    };
    while (this.files.roughRoom) {
      const r = nextScan();
      if (!r) break;
      r.st = 1;
      this.files.loadRough(r);
    }
    const isOpen = (w, r) => w.held.includes(`${r.x},${r.z}@${r.tag}`);
    this.files.wantFull(want, r => this.workers.some(w => isOpen(w, r)));
    const nextCell = w => {
      let b = -1, bp = 1e9;
      for (let i = 0; i < want.length && want[i].p < bp; i++) {
        const { r, p } = want[i];
        const has = isOpen(w, r);
        if (!has && !this.files.hasFull(r)) continue;
        const k = p + (has ? 0 : 96);
        if (k < bp) { bp = k; b = i; }
      }
      return b < 0 ? null : want.splice(b, 1)[0];
    };
    for (let deep = 0; deep < JOBS; deep++) {
      for (const w of this.workers) {
        if (w.jobs.size > deep) continue;
        const o = w.near && nextCell(w);
        const f = !o && this.files.nextRough();
        const n = o || (!f && nextCell(w));
        if (n) this.sendFine(w, n);
        else if (f) this.sendRough(w, f);
      }
    }
  }

  uploadPiece({ q, tint, n, k, lo, hi }, L, version) {
    const gl = this.gl;
    const first = new Uint32Array(n.length + 1);
    for (let i = 0; i < n.length; i++) first[i + 1] = first[i] + n[i];
    let buf = null, tintBuf = null;
    if (q.length) {
      buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, q, gl.STATIC_DRAW);
      tintBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, tintBuf);
      gl.bufferData(gl.ARRAY_BUFFER, tint, gl.STATIC_DRAW);
    }
    return {
      buf,
      tintBuf,
      first,
      k,
      L,
      lo,
      hi,
      version,
      stale: false,
      size: q.byteLength + tint.byteLength,
      used: 0,
    };
  }

  onWorkerDone(w, m) {
    const j = w.jobs.get(m.id);
    if (!j) return;
    w.jobs.delete(m.id);
    if (j.testResolve) {
      if (m.error) j.testReject(Error(m.error));
      else j.testResolve(m);
      return;
    }
    if (j.body) {
      this.onBodyDone(j.body, m);
      this.pump();
      return;
    }
    const { r, o, L, tag, version } = j;
    const s = this.stat;

    if (o) o.busy &= ~(1 << L);
    else if (r.st !== 2) { r.st = 2; if (s) s.done++; }
    r.pendingRough = false;

    if (m.error) {
      if (/HTTP \d+|fetch/i.test(m.error)) this.errorCounts.fetch++;
      else this.errorCounts.worker++;
      if (!o) { r.gone = true; if (s) s.failed++; }
      this.touch();
      this.emitStatus();
      this.pump();
      return;
    }

    if (this.opt.onTelemetrySample) {
      this.opt.onTelemetrySample({ op: m.op, loadMs: j.loadMs ?? null, decodeMs: m.decodeMs });
    }

    // Discard superseded results if a newer SSE version arrived while in flight
    if (tag !== r.tag) {
      this.pump();
      return;
    }

    if (o) {
      const oldPiece = o.lv[L];
      const newPiece = this.uploadPiece(m.piece, L, version);
      newPiece.used = this.drawn || 0;
      // Atomic swap: bind new piece first, then delete old GPU buffers
      o.lv[L] = newPiece;
      if (oldPiece) {
        this.detail -= oldPiece.size;
        this.dropPiece(oldPiece);
      }
      this.detail += newPiece.size;
      this.touch();
      this.emitStatus();
    } else {
      let lo = 1e9, hi = -1e9;
      const oldFar = r.far;
      const nextFar = {};
      let addedFar = 0;
      for (const l in m.levels) {
        const p = nextFar[l] = this.uploadPiece(m.levels[l], +l, version);
        addedFar += p.size || 0;
        if (p.buf) { lo = Math.min(lo, p.lo); hi = Math.max(hi, p.hi); }
      }
      // Atomic swap on far buffers
      r.far = nextFar;
      this.farBytes += addedFar;
      if (oldFar) {
        for (const l in oldFar) {
          this.farBytes = Math.max(0, this.farBytes - (oldFar[l].size || 0));
          this.dropPiece(oldFar[l]);
        }
      }
      if (!r.counted && s) {
        r.counted = true;
        s.chunks += m.chunks || 0;
        if (hi > lo) s.land++;
      }
      if (hi > lo) {
        r.lo = lo;
        r.hi = hi;
        r.empty = false;
        this.loadedRegions.add(r);
        this.maxHi = Math.max(this.maxHi || 0, hi);
      } else {
        r.empty = true;
        this.loadedRegions.delete(r);
      }
      this.touch();
      this.emitStatus();
    }

    this.pump();
    if (this.workers.every(wk => wk.idle)) {
      this.restTimer = setTimeout(() => {
        for (const wk of this.workers) { wk.held = []; wk.postMessage({ drop: true }); }
      }, 6000);
    }
  }

  emitStatus() {
    if (!this.stat || !this.opt.onStatus) return;
    if (this.stat.done === this.stat.total && !this.stat.t1) this.stat.t1 = performance.now();
    let busy = 0;
    for (const w of this.workers) for (const j of w.jobs.values()) if (j.o) busy++;
    this.opt.onStatus({
      ...this.stat,
      ms: (this.stat.t1 || performance.now()) - this.stat.t0,
      busy,
      detail: this.detail,
    });
  }

  /* ── Camera & Projection ── */
  view() {
    const c = this.cam;
    const b = this.cv.getBoundingClientRect();
    const wCss = Math.max(1, b.width);
    const hCss = Math.max(1, b.height);
    const asp = wCss / hCss;
    const map = c.mode === 'map';

    if (this.flat && map) {
      const ya = (c.yaw * Math.PI) / 180;
      const f = [0, -1, 0];
      const r = [Math.cos(ya), 0, Math.sin(ya)];
      const u = [Math.sin(ya), 0, -Math.cos(ya)];
      const camY = Math.max(c.y + 600, (this.maxHi || 320) + 400, 1024);
      const p = [c.x, camY, c.z];
      const t = Math.tan(((this.fov * 0.5) * Math.PI) / 180);
      const halfH = Math.max(4, c.dist * t);
      const halfW = Math.max(4, halfH * asp);
      const near = 1;
      const far = Math.max(2500, camY + 320);
      const ix = 1 / halfW;
      const iy = 1 / halfH;
      const sz = 2 / (far - near);
      const tz = -(far + near) / (far - near);
      const m = new Float32Array([
        r[0] * ix, u[0] * iy, f[0] * sz, 0,
        r[1] * ix, u[1] * iy, f[1] * sz, 0,
        r[2] * ix, u[2] * iy, f[2] * sz, 0,
        0,         0,         tz,        1,
      ]);
      const proj = new Float32Array([
        ix, 0,  0,   0,
        0,  iy, 0,   0,
        0,  0,  -sz, 0,
        0,  0,  tz,  1,
      ]);
      return { f, r, u, p, m, proj, ortho: true, halfW, halfH, t, asp, near, far, w: wCss, h: hCss };
    }

    const ya = (c.yaw * Math.PI) / 180, pi = (c.pitch * Math.PI) / 180;
    const f = [Math.sin(ya) * Math.cos(pi), -Math.sin(pi), -Math.cos(ya) * Math.cos(pi)];
    const r = [Math.cos(ya), 0, Math.sin(ya)];
    const u = [r[1] * f[2] - r[2] * f[1], r[2] * f[0] - r[0] * f[2], r[0] * f[1] - r[1] * f[0]];
    const p = map ? [c.x - f[0] * c.dist, c.y - f[1] * c.dist, c.z - f[2] * c.dist] : [c.x, c.y, c.z];
    const t = Math.tan(((map ? this.fov * 0.5 : 35) * Math.PI) / 180);
    let near = (p[1] - (this.maxHi || 256)) * 0.55;
    // Ships can fly above everything else.
    if (this.bodiesEnabled) {
      for (const b of this.bodies) {
        near = Math.min(near, (Math.hypot(b.mid[0] - p[0], b.mid[1] - p[1], b.mid[2] - p[2]) - b.radius) * 0.55);
      }
    }
    near = Math.max(0.15, near);
    const far = Math.max(4000, (map ? c.dist * 6 : 0) + 45000);
    const a = 1 / (t * asp), e = 1 / t, z = (far + near) / (near - far), w = (2 * far * near) / (near - far);
    const m = new Float32Array([
      r[0] * a, u[0] * e, -f[0] * z, f[0],
      r[1] * a, u[1] * e, -f[1] * z, f[1],
      r[2] * a, u[2] * e, -f[2] * z, f[2],
      0, 0, w, 0,
    ]);
    const proj = new Float32Array([
      a, 0, 0,  0,
      0, e, 0,  0,
      0, 0, z, -1,
      0, 0, w,  0,
    ]);
    return { f, r, u, p, m, proj, ortho: false, halfW: 0, halfH: 0, t, asp, near, far, w: wCss, h: hCss };
  }

  ray(v, x, y) {
    if (v.ortho) return [v.f[0], v.f[1], v.f[2]];
    const a = ((x / v.w) * 2 - 1) * v.t * v.asp, b = (1 - (y / v.h) * 2) * v.t;
    return [0, 1, 2].map(i => v.f[i] + v.r[i] * a + v.u[i] * b);
  }

  ground(v, x, y, h) {
    if (v.ortho) {
      const ndcX = (x / v.w) * 2 - 1;
      const ndcY = 1 - (y / v.h) * 2;
      return [
        v.p[0] + v.r[0] * (ndcX * v.halfW) + v.u[0] * (ndcY * v.halfH),
        v.p[2] + v.r[2] * (ndcX * v.halfW) + v.u[2] * (ndcY * v.halfH),
      ];
    }
    const d = this.ray(v, x, y);
    if (d[1] > -0.02) return null;
    const k = (h - v.p[1]) / d[1];
    if (k < 0) return null;
    const g = [v.p[0] + d[0] * k, v.p[2] + d[2] * k];
    return Math.hypot(g[0] - v.p[0], g[1] - v.p[2]) > 60000 ? null : g;
  }

  pick(x, y) {
    const v = this.lastView, gl = this.gl;
    if (!v || this.dead || !this.stat) return null;
    const X = Math.floor((x / v.w) * this.fw), Y = Math.floor((1 - y / v.h) * this.fh);
    if (X < 0 || Y < 0 || X >= this.fw || Y >= this.fh) return null;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbOne);
    gl.viewport(0, 0, 1, 1);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.useProgram(this.pPick.p);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.tDep);
    gl.uniform1i(this.pPick.dt, 1);
    gl.uniform2f(this.pPick.at, X, Y);
    gl.bindVertexArray(this.empty);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const o = new Uint8Array(4);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, o);
    if (!o[3]) return null;
    const d = o[0] / 255 + o[1] / 65025 + o[2] / 16581375;
    if (v.ortho) {
      const z = v.near + d * (v.far - v.near);
      const ndcX = (x / v.w) * 2 - 1;
      const ndcY = 1 - (y / v.h) * 2;
      return [
        v.p[0] + v.r[0] * (ndcX * v.halfW) + v.u[0] * (ndcY * v.halfH) + v.f[0] * z,
        v.p[1] + v.f[1] * z,
        v.p[2] + v.r[2] * (ndcX * v.halfW) + v.u[2] * (ndcY * v.halfH) + v.f[2] * z,
      ];
    }
    const z = (v.near * v.far) / (v.far - d * (v.far - v.near));
    const k = this.ray(v, x, y);
    return [v.p[0] + k[0] * z, v.p[1] + k[1] * z, v.p[2] + k[2] * z];
  }

  project(q) {
    const v = this.lastView;
    if (!v) return null;
    const d = [q[0] - v.p[0], q[1] - v.p[1], q[2] - v.p[2]];
    const k = a => a[0] * d[0] + a[1] * d[1] + a[2] * d[2];
    if (v.ortho) {
      const depth = k(v.f);
      if (depth < v.near || depth > v.far) return null;
      return [
        ((k(v.r) / v.halfW + 1) / 2) * v.w,
        ((1 - k(v.u) / v.halfH) / 2) * v.h,
      ];
    }
    const w = k(v.f);
    if (w <= 0) return null;
    return [((k(v.r) / w / (v.t * v.asp) + 1) / 2) * v.w, ((1 - k(v.u) / w / v.t) / 2) * v.h];
  }

  moved() {
    this.touch();
    if (this.regions.size > 64 && (!this.scan || Math.hypot(this.scan.x - this.cam.x, this.scan.z - this.cam.z) > 256)) {
      this.pump();
    }
    clearTimeout(this.moveTimer);
    this.moveTimer = setTimeout(() => { if (this.opt.onMove) this.opt.onMove(this.cam); }, 250);
  }

  setMode(m) {
    const c = this.cam;
    if (c.mode === m) return;
    this.cancelAnim();
    this.clearInertia();
    const v = this.view();
    if (m === 'fly') {
      const wasFlat = this.flat;
      this.flat = false;
      const lim = Math.max(150, (this.maxHi || 100) + 40);
      [c.x, c.y, c.z] = v.p;
      if (wasFlat || c.y > lim + 200) {
        const g = this.ground(v, v.w / 2, v.h / 2, lim) || [c.x, c.z];
        c.x = g[0]; c.z = g[1]; c.y = lim;
      }
      c.pitch = wasFlat ? 25 : Math.min(c.pitch, 25);
    } else {
      if (document.pointerLockElement === this.cv) {
        try { document.exitPointerLock?.(); } catch (_e) {}
      }
      c.pitch = Math.max(35, c.pitch);
      c.dist = clamp((c.y - 64) / Math.sin((c.pitch * Math.PI) / 180), 120, 3000);
      const f = v.f, k = c.dist * Math.cos((c.pitch * Math.PI) / 180), l = Math.hypot(f[0], f[2]) || 1;
      c.x += (f[0] / l) * k; c.z += (f[2] / l) * k; c.y = 64;
    }
    c.mode = m;
    this.keys.clear();
    this.altDown = false;
    this.moved();
  }

  flyTo(x, y, z) {
    this.cancelAnim();
    this.clearInertia();
    const c = this.cam;
    c.x = x;
    c.z = z;
    if (c.mode === 'fly') {
      c.y = y === undefined ? 120 : y + 12;
    } else {
      c.y = y === undefined ? 64 : y;
      c.dist = clamp(Math.min(c.dist, 240), 40, 260);
    }
    this.scan = null;
    this.moved();
    this.pump();
  }

  fit() {
    this.cancelAnim();
    this.clearInertia();
    this.flat = false;
    if (this.regions.size > 64) {
      this.setMode('map');
      Object.assign(this.cam, { x: 0, y: 72, z: 0, yaw: 0, pitch: 48, dist: 2400 });
      this.scan = null;
      this.moved();
      this.pump();
      return;
    }
    let a = 1e9, b = -1e9, c = 1e9, d = -1e9;
    for (const r of this.regions.values()) {
      a = Math.min(a, r.x); b = Math.max(b, r.x + 1);
      c = Math.min(c, r.z); d = Math.max(d, r.z + 1);
    }
    if (b < a) return;
    this.setMode('map');
    const asp = Math.max(0.5, this.cv.clientWidth / Math.max(1, this.cv.clientHeight));
    Object.assign(this.cam, {
      x: (a + b) * 256,
      y: 72,
      z: (c + d) * 256,
      yaw: 0,
      pitch: 48,
      dist: clamp(Math.max((d - c) * 512 * 0.65, ((b - a) * 512 * 0.65) / asp), 280, 12000),
    });
    this.moved();
  }

  zoomAt(k, x, y) {
    const c = this.cam;
    if (c.mode === 'fly') {
      c.speed = clamp(c.speed / k, 4, 1200);
      return;
    }
    const g = this.ground(this.view(), x, y, c.y);
    c.dist = clamp(c.dist * k, 12, 60000);
    if (g) {
      const h = this.ground(this.view(), x, y, c.y);
      if (h) { c.x += g[0] - h[0]; c.z += g[1] - h[1]; }
    }
    this.moved();
  }

  zoomToPoint(x, y) {
    const c = this.cam;
    if (c.mode !== 'map') return;
    this.clearInertia();
    const picked = this.pick(x, y);
    const v = this.view();
    const g = picked ? [picked[0], picked[2]] : this.ground(v, x, y, c.y);
    const tx = g ? g[0] : c.x;
    const tz = g ? g[1] : c.z;
    const tDist = clamp(c.dist * 0.45, 16, 60000);
    this.viewAnim = {
      t0: performance.now(),
      dur: 340,
      x0: c.x,
      z0: c.z,
      d0: c.dist,
      x1: tx,
      z1: tz,
      d1: tDist,
    };
    this.touch();
  }

  turn(dx, dy, s) {
    const c = this.cam;
    c.yaw = (((c.yaw + dx * s) % 360) + 360) % 360;
    if (!(this.flat && c.mode === 'map')) {
      c.pitch = clamp(c.pitch + dy * s, c.mode === 'fly' ? -89 : 12, 89.5);
    }
    this.moved();
  }

  pan(x0, y0, x1, y1) {
    const c = this.cam, v = this.view();
    const a = this.ground(v, x0, y0, c.y), b = this.ground(v, x1, y1, c.y);
    let dx, dz;
    if (a && b && Math.hypot(a[0] - b[0], a[1] - b[1]) < c.dist * 3) {
      dx = a[0] - b[0]; dz = a[1] - b[1];
    } else if (v.ortho) {
      const sx = (2 * v.halfW) / v.w, sy = (2 * v.halfH) / v.h;
      dx = -(x1 - x0) * sx * v.r[0] + (y1 - y0) * sy * v.u[0];
      dz = -(x1 - x0) * sx * v.r[2] + (y1 - y0) * sy * v.u[2];
    } else {
      const s = (c.dist * 2 * v.t) / v.h, l = Math.hypot(v.f[0], v.f[2]) || 1;
      dx = -(x1 - x0) * s * v.r[0] + ((y1 - y0) * s * v.f[0]) / l;
      dz = -(x1 - x0) * s * v.r[2] + ((y1 - y0) * s * v.f[2]) / l;
    }
    c.x += dx; c.z += dz;
    this.moved();
    return [dx, dz];
  }

  input() {
    const cv = this.cv;
    const at = e => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    const P = new Map();
    let down = null, pinch = null, lastMoveT = 0;
    let velPanX = 0, velPanZ = 0, velYaw = 0, velPitch = 0;
    let lastTouchTapTime = 0, lastTouchTapPos = null;
    let longPressTimer = null;

    const clearLongPress = () => {
      if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; }
    };

    cv.addEventListener('contextmenu', e => e.preventDefault());

    // Prevent mobile browsers from hijacking touch pinch/scroll/pull-to-refresh on canvas
    cv.addEventListener('touchmove', e => {
      if (e.cancelable) e.preventDefault();
    }, { passive: false });

    cv.addEventListener('pointerdown', e => {
      cv.focus({ preventScroll: true });
      this.cancelAnim();
      this.clearInertia();
      velPanX = velPanZ = velYaw = velPitch = 0;
      const pos = at(e);
      P.set(e.pointerId, pos);
      try { cv.setPointerCapture(e.pointerId); } catch (_e) {}

      if (e.button === 2) {
        this._lastRightDragged = false;
      }

      if (P.size === 1) {
        const isRotateBtn = e.button === 2 || e.button === 1 ||
          (e.button === 0 && (e.altKey || e.ctrlKey || e.shiftKey)) ||
          this.cam.mode === 'fly';
        down = {
          p: pos,
          client: [e.clientX, e.clientY],
          t: performance.now(),
          far: false,
          b: e.button,
          pointerType: e.pointerType,
          turn: isRotateBtn,
          longPressed: false,
        };
        pinch = null;
        clearLongPress();
        if (e.pointerType === 'touch' && this.cam.mode === 'map') {
          const cx = e.clientX, cy = e.clientY;
          longPressTimer = setTimeout(() => {
            longPressTimer = null;
            if (down && !down.far && P.size === 1) {
              down.longPressed = true;
              down.far = true;
              P.clear();
              cv.dispatchEvent(new MouseEvent('contextmenu', {
                bubbles: true,
                cancelable: true,
                clientX: cx,
                clientY: cy,
                button: 2,
              }));
            }
          }, 520);
        }
      } else if (P.size === 2) {
        clearLongPress();
        if (down) down.far = true;
        const [a, b] = [...P.values()];
        pinch = {
          d: Math.hypot(a[0] - b[0], a[1] - b[1]),
          r: Math.atan2(b[1] - a[1], b[0] - a[0]),
          x: (a[0] + b[0]) / 2,
          y: (a[1] + b[1]) / 2,
        };
      } else {
        clearLongPress();
        pinch = null;
      }
    });

    cv.addEventListener('pointermove', e => {
      // Free-Flight Pointer Lock look
      if (document.pointerLockElement === cv && this.cam.mode === 'fly') {
        const sens = 0.16 * this.mouseSensitivity;
        const ySign = this.invertMouseY ? -1 : 1;
        this.turn(e.movementX, e.movementY * ySign, sens);
        return;
      }

      const p = at(e);
      if (e.pointerType === 'mouse' && !e.buttons && P.size) { P.clear(); down = null; pinch = null; }
      if (!P.has(e.pointerId)) { if (e.pointerType === 'mouse') this.hover = p; return; }
      const o = P.get(e.pointerId);
      const now = performance.now();

      if (P.size === 1 && down && !down.far) {
        const threshold = e.pointerType === 'touch' ? 6 : 5;
        if (Math.hypot(p[0] - down.p[0], p[1] - down.p[1]) < threshold) return;
        down.far = true;
        clearLongPress();
        if (down.b === 2) {
          this._lastRightDragged = true;
          this._lastRightDragTime = now;
        }
        P.set(e.pointerId, p);
        lastMoveT = now;
        // Apply initial displacement beyond threshold cleanly
        if (down.turn) {
          const sens = this.cam.mode === 'fly'
            ? (e.pointerType === 'mouse' ? 0.2 : -0.18) * this.mouseSensitivity
            : 0.3;
          const ySign = this.cam.mode === 'fly' && this.invertMouseY ? -1 : 1;
          this.turn(p[0] - o[0], (p[1] - o[1]) * ySign, sens);
        } else {
          this.pan(o[0], o[1], p[0], p[1]);
        }
        return;
      }

      P.set(e.pointerId, p);
      if (P.size === 1) {
        const moveDt = Math.max(8, now - (lastMoveT || now));
        lastMoveT = now;
        if (down && down.b === 2 && down.far) {
          this._lastRightDragged = true;
          this._lastRightDragTime = now;
        }
        if (down && down.turn) {
          const sens = this.cam.mode === 'fly'
            ? (e.pointerType === 'mouse' ? 0.2 : -0.18) * this.mouseSensitivity
            : 0.3;
          const ySign = this.cam.mode === 'fly' && this.invertMouseY ? -1 : 1;
          const dx = p[0] - o[0], dy = (p[1] - o[1]) * ySign;
          this.turn(dx, dy, sens);
          velYaw = velYaw * 0.5 + (dx * sens) * (16.67 / moveDt) * 0.5;
          velPitch = this.flat && this.cam.mode === 'map'
            ? 0
            : velPitch * 0.5 + (dy * sens) * (16.67 / moveDt) * 0.5;
        } else {
          const [wx, wz] = this.pan(o[0], o[1], p[0], p[1]);
          velPanX = velPanX * 0.5 + wx * (16.67 / moveDt) * 0.5;
          velPanZ = velPanZ * 0.5 + wz * (16.67 / moveDt) * 0.5;
        }
      } else if (P.size === 2) {
        clearLongPress();
        const [a, b] = [...P.values()];
        const n = {
          d: Math.hypot(a[0] - b[0], a[1] - b[1]),
          r: Math.atan2(b[1] - a[1], b[0] - a[0]),
          x: (a[0] + b[0]) / 2,
          y: (a[1] + b[1]) / 2,
        };
        if (pinch && this.cam.mode === 'map') {
          // 1. Two-finger pinch zoom anchored at midpoint
          if (pinch.d > 10 && n.d > 10) {
            const ratio = pinch.d / n.d;
            if (Math.abs(ratio - 1) > 0.0005) {
              this.zoomAt(clamp(ratio, 0.5, 2.0), n.x, n.y);
            }
          }
          // 2. Two-finger twist yaw rotation
          if (pinch.d > 10 && n.d > 10) {
            let dr = ((n.r - pinch.r) * 180) / Math.PI;
            if (dr > 180) dr -= 360;
            if (dr < -180) dr += 360;
            if (Math.abs(dr) > 0.01) {
              this.turn(-dr, 0, 1);
            }
          }
          // 3. Two-finger parallel vertical drag -> tilt pitch (Perspective only, locked in Flat-View)
          const dy = n.y - pinch.y;
          if (!this.flat && Math.abs(dy) > 0.05) {
            this.turn(0, dy, 0.28);
          }
        }
        pinch = n;
      }
    });

    const up = e => {
      clearLongPress();
      const had = P.delete(e.pointerId);
      const now = performance.now();

      if (P.size === 1) {
        // Transitioned from 2 fingers down to 1: reset anchor cleanly so camera does not jump
        pinch = null;
        const [remPos] = [...P.values()];
        down = {
          p: remPos,
          t: now,
          far: true,
          b: 0,
          pointerType: e.pointerType,
          turn: this.cam.mode === 'fly',
          longPressed: false,
        };
        return;
      }
      pinch = null;

      if (had && down && down.b === 2 && down.far) {
        this._lastRightDragged = true;
        this._lastRightDragTime = now;
      }

      if (had && down && !P.size && e.type === 'pointerup') {
        if (down.far && !down.longPressed && now - lastMoveT < 80) {
          // Subtle inertial coasting matching BlueMap's damped stop
          if (down.turn) {
            this.inertia.yaw = clamp(velYaw * 2.2, -30, 30);
            this.inertia.pitch = (this.flat && this.cam.mode === 'map') ? 0 : clamp(velPitch * 2.2, -20, 20);
          } else {
            this.inertia.panX = velPanX * 2.0;
            this.inertia.panZ = velPanZ * 2.0;
          }
          this.touch();
        } else if (!down.far && !down.longPressed && now - down.t < 450 && !down.b) {
          const [x, y] = at(e);
          if (this.cam.mode === 'fly' && e.pointerType === 'mouse') {
            try { cv.requestPointerLock?.(); } catch (_err) {}
          } else {
            const pos = this.pick(x, y);
            if (this.opt.onCoords) this.opt.onCoords(pos, true);
            // Touch double-tap zoom
            if (e.pointerType !== 'mouse' && this.cam.mode === 'map') {
              if (lastTouchTapTime > 0 && lastTouchTapPos &&
                  now - lastTouchTapTime < 450 &&
                  Math.hypot(x - lastTouchTapPos[0], y - lastTouchTapPos[1]) < 40) {
                lastTouchTapTime = 0;
                lastTouchTapPos = null;
                this.zoomToPoint(x, y);
              } else {
                lastTouchTapTime = now;
                lastTouchTapPos = [x, y];
              }
            }
          }
        }
      }
      if (!P.size) down = null;
    };

    cv.addEventListener('pointerup', up);
    cv.addEventListener('pointercancel', up);
    cv.addEventListener('pointerleave', () => { this.hover = null; });

    // Desktop left double-click -> smooth zoom & center toward clicked ground point (BlueMap parity)
    cv.addEventListener('dblclick', e => {
      if (e.button !== 0 || e.altKey || e.ctrlKey || e.shiftKey || this.cam.mode !== 'map') return;
      e.preventDefault();
      this.zoomToPoint(...at(e));
    });

    cv.addEventListener('wheel', e => {
      e.preventDefault();
      this.cancelAnim();
      const raw = e.deltaMode === 1 ? e.deltaY * 30 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
      const clamped = clamp(raw, -240, 240);
      if (this.cam.mode === 'fly') {
        this.cam.speed = clamp(this.cam.speed * Math.exp(-clamped * 0.0014), 4, 1200);
        return;
      }
      const [mx, my] = at(e);
      const dz = clamped * 0.0016;
      // Apply immediate responsive portion + smooth inertial remainder
      this.zoomAt(Math.exp(dz * 0.45), mx, my);
      this.inertia.zoom = clamp(this.inertia.zoom + dz * 0.55, -2.5, 2.5);
      this.inertia.zoomX = mx;
      this.inertia.zoomY = my;
      this.touch();
    }, { passive: false });

    const MOVE = {
      KeyW: 1, KeyA: 1, KeyS: 1, KeyD: 1,
      ArrowUp: 1, ArrowDown: 1, ArrowLeft: 1, ArrowRight: 1,
      Space: 1, ShiftLeft: 1, ShiftRight: 1,
      KeyQ: 1, KeyE: 1,
      Delete: 1, End: 1, PageUp: 1, PageDown: 1,
      Insert: 1, Home: 1, NumpadAdd: 1, NumpadSubtract: 1,
      Equal: 1, Minus: 1,
    };
    const typing = e => {
      const t = e.target;
      if (!t) return false;
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable) return true;
      if (e.code === 'Space' && /^(BUTTON|A)$/.test(t.tagName)) return true;
      return false;
    };

    addEventListener('keydown', e => {
      this.altDown = !!e.altKey;
      if (e.code === 'AltLeft' || e.code === 'AltRight') return;
      if (typing(e) || e.metaKey || (e.ctrlKey && this.cam.mode === 'map') || !MOVE[e.code] || !this.stat) return;
      // Allow Alt+WASD and Alt+Arrows for BlueMap rotate/tilt; ignore other Alt combos
      if (e.altKey && !/^(KeyW|KeyA|KeyS|KeyD|ArrowUp|ArrowDown|ArrowLeft|ArrowRight)$/.test(e.code)) return;
      this.cancelAnim();
      this.keys.add(e.code);
      e.preventDefault();
      e.stopImmediatePropagation();
      this.touch();
    }, true);

    addEventListener('keyup', e => {
      this.altDown = !!e.altKey;
      if (e.code === 'AltLeft' || e.code === 'AltRight') {
        this.altDown = false;
      }
      this.keys.delete(e.code);
    }, true);

    addEventListener('blur', () => {
      clearLongPress();
      this.keys.clear();
      this.altDown = false;
      this.clearInertia();
      P.clear();
      down = null;
      pinch = null;
    });
  }

  walk(dt) {
    const k = this.keys;
    if (!k.size) return;
    const c = this.cam, h = x => (k.has(x) ? 1 : 0);
    const ya = (c.yaw * Math.PI) / 180;
    const alt = this.altDown && c.mode === 'map';

    // Horizontal WASD / Arrow keys: move normally, or rotate/tilt when Alt is held (BlueMap parity)
    const upDown = h('KeyW') + h('ArrowUp') - h('KeyS') - h('ArrowDown');
    const rightLeft = h('KeyD') + h('ArrowRight') - h('KeyA') - h('ArrowLeft');

    let fw = 0, ri = 0, rotDir = 0, tiltDir = 0;
    if (alt) {
      rotDir += rightLeft;
      tiltDir += upDown;
    } else {
      fw = upDown;
      ri = rightLeft;
    }

    // BlueMap dedicated rotate keys: Delete (left) / End (right) + Q / E alias
    rotDir += h('End') + h('KeyE') - h('Delete') - h('KeyQ');
    // BlueMap dedicated tilt keys in Map mode: PageUp / PageDown
    if (c.mode === 'map') {
      tiltDir += h('PageUp') - h('PageDown');
    }

    let changed = false;
    if (rotDir) {
      this.turn(rotDir, 0, 95 * dt);
      changed = true;
    }
    if (tiltDir && c.mode === 'map' && !this.flat) {
      this.turn(0, tiltDir, 65 * dt);
      changed = true;
    }

    // BlueMap zoom keys: NumpadAdd / Insert / Equal (zoom in), NumpadSubtract / Home / Minus (zoom out)
    const zoomDir = h('NumpadSubtract') + h('Home') + h('Minus') - h('NumpadAdd') - h('Insert') - h('Equal');
    if (zoomDir) {
      const factor = Math.exp(zoomDir * 1.45 * dt);
      if (c.mode === 'fly') {
        c.speed = clamp(c.speed / factor, 4, 1200);
      } else {
        c.dist = clamp(c.dist * factor, 12, 60000);
      }
      changed = true;
    }

    const s = (c.mode === 'fly' ? c.speed : c.dist * 0.9) * dt;
    if (fw || ri) {
      c.x += (Math.sin(ya) * fw + Math.cos(ya) * ri) * s;
      c.z += (-Math.cos(ya) * fw + Math.sin(ya) * ri) * s;
      changed = true;
    }
    if (c.mode === 'fly') {
      const vert = h('Space') + h('PageUp') - h('ShiftLeft') - h('ShiftRight') - h('PageDown');
      if (vert) {
        c.y = clamp(c.y + vert * s, -60, 4000);
        changed = true;
      }
    }
    if (changed) this.moved();
  }

  stepMotion(t, dt) {
    // 1. Double-click / double-tap smooth zoom animation
    if (this.viewAnim) {
      const a = this.viewAnim;
      const u = clamp((t - a.t0) / a.dur, 0, 1);
      const ease = u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2;
      this.cam.x = a.x0 + (a.x1 - a.x0) * ease;
      this.cam.z = a.z0 + (a.z1 - a.z0) * ease;
      this.cam.dist = a.d0 + (a.d1 - a.d0) * ease;
      if (u >= 1) this.viewAnim = null;
      this.moved();
    }

    // 2. Smooth exponential damping / inertia (BlueMap stiffness feel)
    const inh = this.inertia;
    const step = 1 - Math.exp(-dt * 14);
    let active = false;

    if (Math.abs(inh.panX) > 1e-3 || Math.abs(inh.panZ) > 1e-3) {
      this.cam.x += inh.panX * step;
      this.cam.z += inh.panZ * step;
      inh.panX *= 1 - step;
      inh.panZ *= 1 - step;
      if (Math.hypot(inh.panX, inh.panZ) < 1e-2) { inh.panX = 0; inh.panZ = 0; }
      active = true;
    }
    if (Math.abs(inh.yaw) > 1e-3 || Math.abs(inh.pitch) > 1e-3) {
      const dyaw = inh.yaw * step;
      const dpitch = (this.flat && this.cam.mode === 'map') ? 0 : inh.pitch * step;
      this.turn(dyaw, dpitch, 1);
      inh.yaw *= 1 - step;
      inh.pitch *= 1 - step;
      if (Math.abs(inh.yaw) < 1e-2) inh.yaw = 0;
      if (Math.abs(inh.pitch) < 1e-2) inh.pitch = 0;
      active = true;
    }
    if (Math.abs(inh.zoom) > 1e-4) {
      const zStep = 1 - Math.exp(-dt * 18);
      const dz = inh.zoom * zStep;
      const mx = inh.zoomX ?? (this.cv.clientWidth / 2);
      const my = inh.zoomY ?? (this.cv.clientHeight / 2);
      this.zoomAt(Math.exp(dz), mx, my);
      inh.zoom *= 1 - zStep;
      if (Math.abs(inh.zoom) < 5e-4) inh.zoom = 0;
      active = true;
    }
    if (active) this.moved();
  }

  frame(t) {
    const dt = Math.min(0.1, (t - this.last) / 1000);
    this.last = t;
    if (this.dead) return;

    this.fpsAccum += t - (this.prevTick || t);
    this.prevTick = t;
    this.fpsFrames++;
    if (this.fpsAccum >= 500) {
      this.fps = Math.round((this.fpsFrames * 1000) / this.fpsAccum);
      this.fpsAccum = 0;
      this.fpsFrames = 0;
    }

    this.walk(dt);
    this.stepMotion(t, dt);
    if (this.overlays.length && this.runOverlays('tick', t)) this.touch();
    if (this.dirty && this.drew) this.paced(t - this.lastDraw);
    this.drew = this.dirty;
    this.lastDraw = t;
    if (this.dirty) {
      const f0 = performance.now();
      this.dirty = false;
      this.draw(t);
      this.lastFrameMs = performance.now() - f0;
      if (this.want.length) this.pump();
    }
    if (this.hover && this.cam.mode === 'map' && t - (this.ht || 0) > 120 && (this.hover !== this.hd || this.redrawn)) {
      this.ht = t;
      this.hd = this.hover;
      this.redrawn = false;
      if (this.opt.onCoords) this.opt.onCoords(this.pick(...this.hover), false);
    }
    if (this.opt.onFrame) this.opt.onFrame(this);
  }

  paced(ms) {
    if (ms < 1500 && this.stat && this.stat.done < this.stat.total) return;
    const p = this.pace;
    p.push(ms);
    if (p.length < 15 && (ms < 1500 || this.ease >= 4)) return;
    const mid = p.slice().sort((a, b) => a - b)[p.length >> 1];
    this.pace = [];
    if (mid > 45 && this.ease < 4) {
      this.ease = Math.min(4, this.ease * 1.5);
      this.touch();
    }
  }

  draw(now) {
    const gl = this.gl, q = this.q;
    this.size();
    const v = this.lastView = this.view();
    const focal = (v.h * Math.min(window.devicePixelRatio || 1, q.max)) / (2 * v.t);
    this.redrawn = true;

    gl.activeTexture(gl.TEXTURE0);
    if (this.matNew) {
      this.matNew = false;
      gl.bindTexture(gl.TEXTURE_2D, this.tMat);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32UI, 128, 64, 0, gl.RGBA_INTEGER, gl.UNSIGNED_INT, this.mats);
    }
    if (this.defNew) {
      this.defNew = false;
      gl.bindTexture(gl.TEXTURE_2D, this.tDef);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 1536, this.defs.length / 6144, 0, gl.RGBA, gl.FLOAT, this.defs);
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fb);
    gl.viewport(0, 0, this.fw, this.fh);
    gl.enable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.depthMask(true);
    gl.clearColor(...this.sky, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    const m = v.m;
    const pl = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([a, b]) => [
      m[3] + a * m[0] + b * m[1],
      m[7] + a * m[4] + b * m[5],
      m[11] + a * m[8] + b * m[9],
      m[15] + a * m[12] + b * m[13],
    ]);
    const seen = (x0, y0, z0, x1, y1, z1) => {
      let all = 2;
      for (const p of pl) {
        if (p[0] * (p[0] > 0 ? x1 : x0) + p[1] * (p[1] > 0 ? y1 : y0) + p[2] * (p[2] > 0 ? z1 : z0) + p[3] < 0) return 0;
        if (p[0] * (p[0] > 0 ? x0 : x1) + p[1] * (p[1] > 0 ? y0 : y1) + p[2] * (p[2] > 0 ? z0 : z1) + p[3] < 0) all = 1;
      }
      return all;
    };

    const show = [], want = [];
    const fly = this.cam.mode === 'fly';
    const level = d => clamp(Math.floor(Math.log2(Math.max(1, (q.px * this.ease * (v.ortho ? this.cam.dist : d)) / focal))), 0, 5);
    const away = (x, y0, y1, z, w) => Math.hypot(Math.max(x, 0, -x - w), Math.max(y0, 0, -y1), Math.max(z, 0, -z - w));
    let regions = 0;

    for (const r of this.loadedRegions) {
      if (r.st !== 2 || r.empty || !r.far) continue;
      const x = r.x * 512 - v.p[0], z = r.z * 512 - v.p[2], y0 = r.lo - v.p[1], y1 = r.hi - v.p[1];
      const s = seen(x, y0, z, x + 512, y1, z + 512);
      if (!s) continue;
      const d = away(x, y0, y1, z, 512), L = level(d);
      regions++;
      if (L > 2) { show.push({ p: r.far[L], x, z, w: 512, d, c: -1 }); continue; }
      if (!r.cells) r.cells = Array.from({ length: 16 }, (_, c) => ({ c, lv: [null, null, null], busy: 0 }));
      const at = show.length;
      let rough = 0;
      for (const o of r.cells) {
        const cx = x + (o.c & 3) * 128, cz = z + (o.c >> 2) * 128;
        if (s < 2 && !seen(cx, y0, cz, cx + 128, y1, cz + 128)) continue;
        const cd = away(cx, y0, y1, cz, 128), cL = level(cd);
        let use = cL;
        const cur = cL < 3 ? o.lv[cL] : null;
        if (cL < 3 && (!cur || cur.stale)) {
          if (!r.gone && !((o.busy >> cL) & 1)) {
            want.push({ r, o, L: cL, p: fly ? cd : Math.hypot(cx + 64 + v.p[0] - this.cam.x, cz + 64 + v.p[2] - this.cam.z) });
          }
          if (!cur) {
            while (use >= 0 && !o.lv[use]) use--;
            if (use < 0) for (use = cL + 1; use < 3 && !o.lv[use];) use++;
          }
        }
        if (use < 3 && o.lv[use]) {
          const p = o.lv[use];
          p.used = now;
          show.push({ p, x: cx, z: cz, w: 128, d: cd, c: -1 });
        } else {
          rough++;
          show.push({ p: r.far[3], x, z, w: 512, d: cd, c: o.c });
        }
      }
      if (rough === 16) {
        show.length = at;
        show.push({ p: r.far[3], x, z, w: 512, d, c: -1 });
      }
    }

    this.drawn = now;
    want.sort((a, b) => a.p - b.p);
    this.trim(now);
    this.want = this.detail < q.mb * 1e6 ? want : [];
    show.sort((a, b) => a.d - b.d);

    const ships = (this.bodiesEnabled && this.bodies.length) ? this.pickBodies(v, seen, focal, now) : [];
    const fog = [...this.sky, this.cam.mode === 'fly' ? 1 / 9000 : 0];
    const M = this.pMain, B = this.pBody;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tMat);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.tDef);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.tTex);
    for (const P of ships.length ? [B, M] : [M]) {
      gl.useProgram(P.p);
      gl.uniformMatrix4fv(P.VP, false, m);
      gl.uniform1i(P.mats, 0);
      gl.uniform1i(P.defs, 1);
      gl.uniform1i(P.tex, 2);
      gl.uniform4f(P.fog, ...fog);
      gl.uniform1f(P.grow, v.ortho ? (0.7 * v.halfH) / this.fh : (0.7 * v.t) / this.fh);
      gl.uniform1f(P.uOrtho, v.ortho ? 1 : 0);
    }
    gl.uniform1f(M.cut, this.cut ? this.cut + 64 : 0);
    gl.bindVertexArray(this.vao);

    let quads = 0, calls = 0;
    const quadsOf = (p, a, b) => {
      if (a === b) return;
      gl.bindBuffer(gl.ARRAY_BUFFER, p.buf);
      gl.vertexAttribIPointer(0, 2, gl.UNSIGNED_INT, 8, a * 8);
      gl.bindBuffer(gl.ARRAY_BUFFER, p.tintBuf);
      gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_INT, 4, a * 4);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, b - a);
      quads += b - a;
      calls++;
    };
    const passBodies = clear => {
      if (!ships.length) return;
      gl.useProgram(B.p);
      gl.uniform1f(B.S, 1);
      for (const { b, g } of clear ? [...ships].reverse() : ships) {
        gl.uniformMatrix3fv(B.uRot, false, b.rot);
        gl.uniform3f(B.uPos, b.pos[0] - v.p[0], b.pos[1] - v.p[1], b.pos[2] - v.p[2]);
        gl.uniform3f(B.uPivot, ...b.pivot);
        for (const { x, z, p } of g.pieces) {
          gl.uniform3f(B.off, x, 0, z);
          if (clear) quadsOf(p, p.first[CLEAR], p.first[CLEAR + 1]);
          else quadsOf(p, 0, p.first[CLEAR]);
        }
      }
      gl.useProgram(M.p);
    };
    const pass = ({ p, x, z, w, c }, clear) => {
      const { first, k } = p;
      if (!p.buf || (clear && first[CLEAR * k] === first[8 * k])) return;
      gl.uniform3f(M.off, x, -64 - v.p[1], z);
      gl.uniform1f(M.S, 1 << p.L);
      const run = (a, b) => quadsOf(p, a, b);
      const i0 = c < 0 ? 0 : c, i1 = c < 0 ? k : c + 1;
      if (clear) { run(first[CLEAR * k + i0], first[CLEAR * k + i1]); return; }
      const X = c < 0 ? x : x + (c & 3) * 128;
      const Z = c < 0 ? z : z + (c >> 2) * 128;
      const W = c < 0 ? w : 128;
      const on = v.ortho
        ? [false, false, true, false, false, false, true]
        : [X < 0, X + W > 0, p.lo < v.p[1], p.hi > v.p[1], Z < 0, Z + W > 0, true];
      let a = 0, b = 0;
      for (let g = 0; g < 7; g++) {
        if (on[ORDER[g]]) {
          const f = first[g * k + i0];
          if (f !== b) { run(a, b); a = f; }
          b = first[g * k + i1];
        }
      }
      run(a, b);
    };

    for (const o of show) pass(o, false);
    passBodies(false);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    for (let i = show.length - 1; i >= 0; i--) pass(show[i], true);
    passBodies(true);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);

    if (this.overlays.length) {
      gl.enable(gl.DEPTH_TEST);
      this.runOverlays('scene', v, fog);
      gl.disable(gl.DEPTH_TEST);
    }
    this.finish(now);
    const levels = [0, 0, 0, 0, 0, 0];
    for (const o of show) levels[o.p.L]++;
    this.info = { quads, calls, regions, levels, waiting: want.length, bodies: ships.length };
  }

  finish() {
    const gl = this.gl, v = this.lastView;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.cv.width, this.cv.height);

    const S = this.pPost;
    gl.useProgram(S.p);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tCol);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.tDep);
    gl.uniform1i(S.ct, 0);
    gl.uniform1i(S.dt, 1);
    gl.uniform2f(S.px, 1 / this.cv.width, 1 / this.cv.height);
    gl.uniform2f(S.nf, v.near, v.far);
    gl.uniform1f(S.edl, this.lines ? 9 : 0);
    gl.uniform1f(S.uOrtho, v.ortho ? 1 : 0);
    gl.bindVertexArray(this.empty);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    if (this.borderBounds && this.showBorder && this.rim(v)) {
      const B = this.pBorder, b = this.borderBounds;
      const k = v.ortho ? v.halfW : v.t * v.asp;
      const uScale = v.ortho ? v.halfH : v.t;
      gl.useProgram(B.p);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.tDep);
      gl.uniform1i(B.dt, 1);
      gl.uniform2f(B.px, 1 / this.cv.width, 1 / this.cv.height);
      gl.uniform2f(B.nf, v.near, v.far);
      gl.uniform2f(B.a, b[0] - v.p[0], b[1] - v.p[2]);
      gl.uniform2f(B.b, b[2] - v.p[0], b[3] - v.p[2]);
      gl.uniform3f(B.F, ...v.f);
      gl.uniform3f(B.R, v.r[0] * k, v.r[1] * k, v.r[2] * k);
      gl.uniform3f(B.U, v.u[0] * uScale, v.u[1] * uScale, v.u[2] * uScale);
      gl.uniform3f(B.c, 1.0, 0.12, 0.12);
      gl.uniform1f(B.sea, SEA - v.p[1]);
      gl.uniform1f(B.thick, this.cv.height / Math.max(1, v.h));
      gl.uniform1f(B.glow, 1.0);
      gl.uniform1f(B.uOrtho, v.ortho ? 1 : 0);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.disable(gl.BLEND);
    }
    gl.activeTexture(gl.TEXTURE0);
    if (this.overlays.length) this.runOverlays('paint', v);
  }

  rim(v) {
    const b = this.borderBounds;
    if (!b) return false;
    const [x0, z0, x1, z1] = b, [x, , z] = v.p;
    if (Math.min(x - x0, x1 - x, z - z0, z1 - z) < 2600) return true;
    const m = v.m;
    const P = [[x0, z0], [x1, z0], [x1, z1], [x0, z1]].map(p => {
      const X = p[0] - x, Y = SEA - v.p[1], Z = p[1] - z;
      return [0, 1, 3].map(i => m[i] * X + m[i + 4] * Y + m[i + 8] * Z + m[i + 12]);
    });
    return P.some((A, i) => {
      const B = P[(i + 1) % 4];
      let s = 0, t = 1;
      for (const f of [
        p => p[2] - 0.05,
        p => p[2] * 1.1 - p[0],
        p => p[2] * 1.1 + p[0],
        p => p[2] * 1.1 - p[1],
        p => p[2] * 1.1 + p[1],
      ]) {
        const va = f(A), vb = f(B);
        if (va < 0 && vb < 0) return false;
        if (va < 0) s = Math.max(s, va / (va - vb));
        else if (vb < 0) t = Math.min(t, va / (va - vb));
      }
      return t > s;
    });
  }

  trim(now) {
    const c = this.cam;
    // Evict distant fine cells in large worlds to keep GPU memory & draw calls bounded
    if (this.regions.size > 25) {
      const fineKeepDist = Math.max(2048, c.dist * 2.5);
      for (const r of this.loadedRegions) {
        if (!r.cells) continue;
        const dist = Math.hypot(r.x * 512 + 256 - c.x, r.z * 512 + 256 - c.z);
        if (dist > fineKeepDist) {
          for (const o of r.cells) {
            for (let l = 0; l < 3; l++) {
              const p = o.lv[l];
              if (p && p.used < now) {
                this.detail -= p.size;
                this.dropPiece(p);
                o.lv[l] = null;
              }
            }
          }
        }
      }
    }

    // Evict farthest rough regions when streaming a full 10,000+ region world
    if (this.regions.size > 64 && this.loadedRegions.size > this.maxLoadedRough) {
      const farEvict = [...this.loadedRegions]
        .map(r => [Math.hypot(r.x * 512 + 256 - c.x, r.z * 512 + 256 - c.z), r])
        .sort((a, b) => b[0] - a[0]);
      const targetCount = Math.floor(this.maxLoadedRough * 0.85);
      for (const [, r] of farEvict) {
        if (this.loadedRegions.size <= targetCount) break;
        if (r.far) {
          for (const l in r.far) {
            this.farBytes = Math.max(0, this.farBytes - (r.far[l].size || 0));
            this.dropPiece(r.far[l]);
          }
          r.far = null;
        }
        if (r.cells) {
          for (const o of r.cells) {
            for (let l = 0; l < 3; l++) {
              if (o.lv[l]) {
                this.detail -= o.lv[l].size;
                this.dropPiece(o.lv[l]);
                o.lv[l] = null;
              }
            }
          }
          r.cells = null;
        }
        r.st = 0;
        this.loadedRegions.delete(r);
      }
    }

    const max = this.q.mb * 1e6;
    if (this.detail < max) return;
    const old = [];
    for (const r of this.loadedRegions) {
      if (r.cells) {
        for (const o of r.cells) {
          for (const l of [0, 1, 2]) {
            if (o.lv[l] && o.lv[l].used < now) old.push([o.lv[l].used, o, l]);
          }
        }
      }
    }
    old.sort((a, b) => a[0] - b[0]);
    for (const [, o, l] of old) {
      if (this.detail < max * 0.85) break;
      const p = o.lv[l];
      if (p) {
        this.detail -= p.size;
        this.dropPiece(p);
        o.lv[l] = null;
      }
    }
  }

  getFineCellsReady() {
    let n = 0;
    for (const r of this.loadedRegions) {
      if (r.cells) {
        for (const o of r.cells) {
          for (let l = 0; l < 3; l++) if (o.lv[l]) n++;
        }
      }
    }
    return n;
  }

  getVramBytes() {
    let bodyBytes = 0;
    for (const g of this.bodyMeshes.values()) bodyBytes += g.size || 0;
    const texArrayBytes = 1365 * 4 * (this.layers || 0);
    const fboBytes = (this.fw || 0) * (this.fh || 0) * 8;
    return Math.max(0, Math.round((this.detail || 0) + (this.farBytes || 0) + bodyBytes + texArrayBytes + fboBytes));
  }

  getStats() {
    return {
      workerCount: this.workers.length,
      assetWorkerReady: this.assetReady,
      connectedTextures: this.connectedTextures,
      regionsTotal: this.regions.size,
      regionsReady: this.loadedRegions.size,
      fineCellsReady: this.getFineCellsReady(),
      quadCount: this.info.quads,
      drawCalls: this.info.calls,
      levels: this.info.levels,
      waitingCells: this.info.waiting,
      bodiesTotal: this.bodies.length,
      bodiesEnabled: this.bodiesEnabled,
      bodiesRendered: this.info.bodies || 0,
      vramBytes: this.getVramBytes(),
      errorCounts: { ...this.errorCounts },
      fps: this.fps,
      lastFrameMs: Number(this.lastFrameMs.toFixed(2)),
      assetStats: { ...this.assetStats },
      camera: { ...this.cam, flat: this.flat },
    };
  }
}
