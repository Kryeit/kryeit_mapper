/* Trains that are running right now, sent by players with the mod. A little late on purpose:
   the places come in packets, and the picture runs smoothly between them instead of jumping. */
const LATE = 10000,
  POLL = 4000,
  SLOW = 15000,
  OLD = 30000,
  MOST = 1000,
  W = 1.45,
  H = [0.35, 3.7];
const DIMS = { 'minecraft:overworld': 'overworld', 'minecraft:the_end': 'end', 'minecraft:the_nether': 'nether' },
  COLS = [
    '#c9a2ff',
    '#ff8f8f',
    '#ffb86b',
    '#ffe066',
    '#9be36a',
    '#5fe0b0',
    '#6bd3ff',
    '#8aa8ff',
    '#e79bff',
    '#ff9bd0',
    '#d9d4c7',
    '#b8a48a',
  ];
const VS = `#version 300 es
  layout(location=0) in vec3 mid;layout(location=1) in vec4 way;layout(location=2) in vec3 col;uniform mat4 VP;uniform vec2 box;uniform float hw;uniform vec3 F;out vec4 r;flat out vec3 c;
  void main(){int k=1<<gl_VertexID;vec3 u=vec3((0x287a&k)!=0,(0x02af&k)!=0,(0x31e3&k)!=0);vec3 d=way.xyz,s=normalize(vec3(-d.z,0.,d.x)),n=cross(s,d);if(n.y<0.)n=-n;
    vec3 p=mid+s*(u.x*2.-1.)*hw+n*mix(box.x,box.y,u.y)+d*(u.z*2.-1.)*way.w;gl_Position=VP*vec4(p,1.);r=vec4(p,dot(p,F));gl_Position.z=0.;c=col;}`;
const FS = `#version 300 es
  precision highp float;uniform highp sampler2D dt;uniform vec2 px,nf;uniform vec3 F;uniform float O;in vec4 r;flat in vec3 c;out vec4 o;
  void main(){float d=textureLod(dt,gl_FragCoord.xy*px,0.).r;d=d>=1.?1e9:O>.5?mix(nf.x,nf.y,d):nf.x*nf.y/(nf.y-d*(nf.y-nf.x));vec3 n=normalize(cross(dFdx(r.xyz),dFdy(r.xyz)));if(dot(n,O>.5?F:r.xyz)>0.)n=-n;
    float l=n.y>.5?1.:.55+.25*abs(n.z);o=vec4(c*l,d<r.w-3.?.3:1.);}`; // a bit of it shows through a roof or a tunnel
const word = (x, n) => (typeof x === 'string' ? x.slice(0, n) : '');

/** where a bogey is between two looks (a, b), on a bend through the ones before and after, and which way it goes */
function curve(o, a, b, c, i, k) {
  const get = p => (p && p.v.length === a.v.length && p.dim === a.dim && p.v[i] !== null ? p.v.slice(i, i + 3) : null),
    A = get(a),
    B = get(b);
  if (!A || !B) return [[null, null, null]];
  const T = b.t - a.t,
    d = B.map((x, j) => (x - A[j]) / T),
    n = Math.hypot(...d);
  if (n * T > 200) return [A];
  if (n * 1000 < 0.05) return [A.map((x, j) => x + d[j] * T * k)];
  const tangent = (p, q, t) => {
    if (!p || !q || t > 2500) return d;
    const e = q.map((x, j) => (x - p[j]) / t),
      l = Math.hypot(...e),
      m = e.map((x, j) => (x + d[j]) / 2),
      s = Math.hypot(...m),
      most = 2 * Math.min(l, n);
    return l * t > 200 ? d : s > most ? m.map(x => (x * most) / (s || 1)) : m;
  };
  const s = tangent(get(o), A, o ? a.t - o.t : 0),
    e = tangent(B, get(c), c ? c.t - b.t : 0),
    k2 = k * k,
    k3 = k2 * k;
  const w = A.map(
      (x, j) => ((6 * k2 - 6 * k) * (x - B[j])) / T + (3 * k2 - 4 * k + 1) * s[j] + (3 * k2 - 2 * k) * e[j],
    ),
    l = Math.hypot(...w);
  return [
    A.map(
      (x, j) =>
        (2 * k3 - 3 * k2 + 1) * x + (k3 - 2 * k2 + k) * T * s[j] + (3 * k2 - 2 * k3) * B[j] + (k3 - k2) * T * e[j],
    ),
    l * 1000 > 0.3 ? w.map(x => x / l) : null,
  ];
}

export class Trains {
  /** ask: → the answer of the server */
  constructor(map, hub, ask) {
    this.map = map;
    this.hub = hub;
    this.ask = ask;
    this.all = new Map();
    this.next = 0;
    this.late = 0;
    const gl = map.gl;
    this.P = map.prog('trains', VS, FS, ['VP', 'box', 'hw', 'dt', 'px', 'nf', 'F', 'O']);
    this.va = gl.createVertexArray();
    this.vb = gl.createBuffer();
    gl.bindVertexArray(this.va);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vb);
    for (const [i, n, at] of [
      [0, 3, 0],
      [1, 4, 12],
      [2, 3, 28],
    ]) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, n, gl.FLOAT, false, 40, at);
      gl.vertexAttribDivisor(i, 1);
    }
    gl.bindVertexArray(null);
    hub.trains = this;
  }
  open(dim) {
    this.dim = dim;
    this.list = [];
    this.seen = 0;
  }
  here() {
    return this.list || [];
  }
  count() {
    return this.told ? this.here().length : null;
  }

  /** one answer: {now, at, b: what the mod sent}. All times become those of the server's clock */
  take(j, t) {
    const off = j.now - t;
    this.off = this.off === undefined || Math.abs(off - this.off) > 5000 ? off : Math.max(this.off, off);
    this.told = true;
    const b = j.b;
    if (!b || b.kryeit !== 'trains' || b.v !== 1 || !Array.isArray(b.trains) || !(j.at > (this.last || 0))) return;
    this.last = j.at;
    this.live = b.trains.length > 0;
    const o = j.at - b.t,
      M = this.hub;
    this.mod = this.mod === undefined || Math.abs(o - this.mod) > 5000 ? o : Math.min(this.mod, o);
    if (M.signals && b.signals) M.signals.take(b.signals, b.t + Math.min(0, +b.signals.t || 0) + this.mod);
    if (!M.on.trains) {
      this.all.clear();
      return;
    }
    for (const x of b.trains.slice(0, MOST)) {
      if (!x || typeof x.i !== 'string' || !Array.isArray(x.p)) continue;
      let m = this.all.get(x.i);
      if (!m) this.all.set(x.i, (m = { k: 'trains', id: x.i, at: [0, 0, 0], p: [], cars: [] }));
      m.name = word(x.n, 60) || 'Train';
      m.owner = word(x.o, 40);
      m.c2 = COLS[(x.c >>> 0) % COLS.length];
      m.state = word(x.w, 30);
      m.sign = word(x.g, 30);
      m.to = word(x.s, 60);
      m.left = +x.d || 0;
      m.sizes = Array.isArray(x.k) ? x.k.slice(0, 64).map(n => Math.min(40, Math.max(1, +n || 4))) : [];
      for (const s of x.p.slice(0, 60)) {
        const at = b.t + s[0] + this.mod,
          q = m.p[m.p.length - 1];
        if (!Array.isArray(s[2]) || !Number.isFinite(at) || (q && at <= q.t + 100)) continue;
        const v = s[2].slice(0, 384).map(n => (typeof n === 'number' && Math.abs(n) < 3e7 ? n : null));
        if (v.length < 6 || v.length % 6) continue;
        if (q && at - q.t > 2500) m.p.push({ ...q, t: at - 1000 });
        m.p.push({ t: at, dim: DIMS[s[1]] || '', v }); // it stood still in between
      }
    }
  }
  /** the time the map shows, on the server's clock */
  time(t) {
    return this.off === undefined ? 0 : t + this.off - LATE;
  }
  /** asks for news when it's time */
  poll(t, idle) {
    if (t >= this.next && !this.busy) {
      this.busy = true;
      this.next = t + 1e9;
      this.ask()
        .then(j => {
          this.take(j, performance.now());
          this.bad = 0;
        })
        .catch(e => {
          console.info('no trains:', e.message);
          this.bad = (this.bad || 0) + 1;
          this.wait = this.bad < 4 ? 5000 : 60000;
        })
        .finally(() => {
          this.busy = false;
          this.next = performance.now() + (this.wait || (this.live && !idle ? POLL : SLOW));
          this.wait = 0;
        });
    }
  }
  /** → whether the picture has to move */
  tick(t) {
    if (this.off === undefined || !this.all.size) return false;
    if (t - this.late < 30) return this.moves;
    this.late = t;
    const T = this.time(t),
      list = [],
      n = this.here().length;
    this.moves = false;
    for (const [id, m] of this.all) {
      const p = m.p;
      while (p.length > 1 && p[1].t <= T) m.old = p.shift();
      if (!p.length || T - p[p.length - 1].t > OLD - LATE) {
        this.all.delete(id);
        this.moves = true;
        if (this.hub.sel === m) this.hub.select(null);
        continue;
      }
      const a = p[0],
        b = p[1];
      if (a.t > T || a.dim !== this.dim) continue;
      const go = b && b.dim === a.dim && b.v.length === a.v.length,
        k = go ? (T - a.t) / (b.t - a.t) : 0,
        way = [];
      let v = a.v;
      if (go) {
        v = [];
        for (let i = 0; i < a.v.length; i += 3) {
          const [q, w] = curve(m.old, a, b, p[2], i, k);
          v.push(...q);
          way.push(w);
        }
      }
      m.cars = [];
      const ways = m.ways || (m.ways = []);
      way.forEach((w, i) => {
        if (w) ways[i] = w;
      });
      for (let i = 0; i < v.length; i += 6)
        if (!v.slice(i, i + 6).includes(null))
          m.cars.push({
            a: v.slice(i, i + 3),
            b: v.slice(i + 3, i + 6),
            n: m.sizes[i / 6] || 6,
            i: i / 6,
            da: ways[i / 3],
            db: ways[i / 3 + 1],
          });
      if (!m.cars.length) continue;
      const h = m.cars[0].a;
      if (m.at.some((x, i) => Math.abs(x - h[i] - (i === 1 ? 2 : 0)) > 0.002)) this.moves = true;
      m.at = [h[0], h[1] + 2, h[2]];
      m.speed = go ? (Math.hypot(b.v[0] - a.v[0], b.v[1] - a.v[1], b.v[2] - a.v[2]) / (b.t - a.t)) * 1000 : 0;
      if (!Number.isFinite(m.speed)) m.speed = 0;
      m.text = m.name + (m.to && m.speed > 0.2 ? ' → ' + m.to : '');
      list.push(m);
    }
    this.list = list;
    if (list.length !== n) {
      this.moves = true;
      this.hub.changed();
    }
    return this.moves;
  }
  paint(v) {
    const cars = [];
    for (const m of this.here()) {
      const l = m.cars;
      l.forEach((c, i) => {
        let d = [0, 1, 2].map(k => c.a[k] - c.b[k]),
          n = Math.hypot(...d),
          q = [0, 1, 2].map(k => (c.a[k] + c.b[k]) / 2);
        if (n < 0.5) {
          const o = l[i - 1] || l[i + 1];
          d = o ? [0, 1, 2].map(k => (i ? 1 : -1) * ((o.a[k] + o.b[k]) / 2 - q[k])) : [0, 0, 1];
          n = Math.hypot(...d) || 1;
        }
        if (Math.hypot(d[0], d[2]) < 0.01) d = [0, 0, (n = 1)];
        q = q.map((x, k) => x - v.p[k]);
        cars.push([
          Math.hypot(...q),
          ...q,
          d[0] / n,
          d[1] / n,
          d[2] / n,
          Math.max(1.8, c.n / 2 + 1.1),
          ...[1, 3, 5].map(k => parseInt(m.c2.slice(k, k + 2), 16) / 255),
        ]);
      });
    }
    this.seen = cars.length;
    if (!cars.length) return;
    const m = this.map,
      gl = m.gl,
      P = this.P;
    cars.sort((a, b) => b[0] - a[0]);
    gl.bindVertexArray(this.va);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vb);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(cars.flatMap(c => c.slice(1))), gl.DYNAMIC_DRAW);
    gl.useProgram(P.p);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, m.tDep);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(P.dt, 1);
    gl.uniformMatrix4fv(P.VP, false, v.m);
    gl.uniform3f(P.F, ...v.f);
    gl.uniform1f(P.O, v.ortho ? 1 : 0);
    gl.uniform2f(P.box, ...H);
    gl.uniform1f(P.hw, W);
    gl.uniform2f(P.px, 1 / m.cv.width, 1 / m.cv.height);
    gl.uniform2f(P.nf, v.near, v.far);
    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 14, cars.length);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    gl.bindVertexArray(m.empty);
  }
  about(x) {
    const stop = x.speed < 0.2,
      S = {
        DERAILED: 'Derailed',
        SCHEDULE_INTERRUPTED: 'Its schedule was interrupted',
        CONDUCTOR_MISSING: 'No driver',
        NAVIGATION_FAILED: 'Finds no way to its station',
        RUNNING_MANUALLY: stop ? 'Standing' : 'Driven by a player',
      },
      G = {
        WAITING_FOR_REDSTONE: 'Waiting for a redstone signal',
        BLOCK_SIGNAL: 'Waiting at a signal',
        CHAIN_SIGNAL: 'Waiting at a chain signal',
      };
    return [
      x.name,
      S[x.state] || (stop && G[x.sign]) || (stop ? (x.to && x.left < 1 ? 'At the station' : 'Standing') : 'On its way'),
      [
        x.owner && ['Owner', x.owner],
        x.to && [stop && x.left < 1 ? 'Station' : 'Going to', x.to],
        !stop && x.left >= 1 && ['Still to go', Math.round(x.left).toLocaleString('en-US') + ' blocks'],
        ['Speed', (x.speed < 0.2 ? 0 : x.speed).toFixed(x.speed < 10 && x.speed >= 0.2 ? 1 : 0) + ' blocks/s'],
        ['Carriages', String(x.sizes.length || x.cars.length)],
        ['Place', x.at.map(Math.floor).join(' ')],
      ],
    ];
  }
}
