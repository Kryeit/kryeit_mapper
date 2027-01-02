/* Create's train signals: a small drop beside the rail that points the way it is for. A chain signal has a hole.
   Where they are comes with the tracks. What they show comes live from the server's own mod, as late as the trains, so both fit together.
   They keep their size on the screen, are left out from far away, and shine faintly through whatever is in front of them. */
const OLD = 20000,
  SIDE = 1.3,
  UP = 0.9,
  SIZE = [0.75, 4.5, 15],
  FADE = [1.1, 2]; // SIZE: blocks, and the least and most pixels. FADE: pixels per block
const COLS = ['#b9b5c6', '#ff4a3d', '#ffd23d', '#3ddc6a', '#8d8999'],
  SAYS = [
    ['Not known right now'],
    ['Red', 'the track ahead is taken'],
    ['Yellow', 'only some of the ways ahead are free'],
    ['Green', 'the track ahead is free'],
    ['Nothing', 'it splits no track here'],
  ];
const VS = `#version 300 es
  layout(location=0) in vec3 a;layout(location=1) in vec2 d;layout(location=2) in uvec2 s;uniform mat4 VP;uniform vec3 off;uniform vec2 view;uniform float one,k;uniform vec3 size,F;uniform vec2 fade;uniform int sel;
  out vec2 at;flat out float R,al,w,room,cur;flat out uvec2 st;
  vec2 way(vec4 P,vec3 x){vec4 D=VP*vec4(x,0.);return(D.xy*P.w-P.xy*D.w)/(P.w*P.w)*view*.5;}
  void main(){
    vec4 P=VP*vec4(a+off,1.);float pp=one/P.w;al=smoothstep(fade.x*k,fade.y*k,pp);if(P.w<.2||al<=0.){gl_Position=vec4(2.,2.,2.,1.);return;}
    R=clamp(size.x*pp,size.y*k,size.z*k);room=3.+R/pp*1.5;w=dot(a+off,F);st=s;cur=gl_InstanceID==sel?1.:0.;
    vec2 f=way(P,vec3(d.x,0.,d.y)),r=way(P,vec3(-d.y,0.,d.x));float n=length(r);r=n>.01?r/n:vec2(1.,0.);f=length(f)>.01?normalize(f):vec2(-r.y,r.x);
    vec2 c=vec2(gl_VertexID&1,gl_VertexID>>1)*2.-1.;at=c*(R*1.1+4.*k);vec2 g=P.xy/P.w*view*.5+r*max(n*${SIDE.toFixed(1)},R+1.5*k)+vec2(f.y,-f.x)*at.x+f*at.y;gl_Position=vec4(g/view*2.,0.,1.);}`;
const FS = `#version 300 es
  precision highp float;uniform highp sampler2D dt;uniform vec2 px,nf;uniform float k,O;uniform vec3 cols[5];in vec2 at;flat in float R,al,w,room,cur;flat in uvec2 st;out vec4 o;
  float drop(vec2 p,float a,float b,float h){p.x=abs(p.x);float s=(a-b)/h,c=sqrt(1.-s*s),q=dot(p,vec2(-s,c));return q<0.?length(p)-a:q>c*h?length(p-vec2(0.,h))-b:dot(p,vec2(c,s))-a;}
  void main(){vec2 p=vec2(at.x,at.y+R*.3);float d=drop(p,R*.62,R*.1,R*1.2),z=textureLod(dt,gl_FragCoord.xy*px,0.).r,rim=1.4*k;z=z>=1.?1e9:O>.5?mix(nf.x,nf.y,z):nf.x*nf.y/(nf.y-z*(nf.y-nf.x));
    float a=clamp(rim+(cur>0.?1.6*k:0.)+.5-d,0.,1.);if(a<.01)discard;vec3 c=cols[min(st.x,4u)],edge=vec3(.04,.035,.07);
    if(st.y>0u)c=mix(edge,c,clamp(length(p)-R*.27+.5,0.,1.));c=mix(c,edge,clamp(d+.5,0.,1.));if(cur>0.)c=mix(c,vec3(1.),clamp(d-rim+.5,0.,1.));
    o=vec4(c,a*al*(z<w-room&&cur<1.?.3:1.));}`;

export class Signals {
  constructor(map, hub) {
    this.map = map;
    this.hub = hub;
    this.list = [];
    this.n = 0;
    this.queue = [];
    this.now = null;
    const gl = map.gl;
    this.P = map.prog('signals', VS, FS, [
      'VP',
      'off',
      'view',
      'one',
      'k',
      'size',
      'fade',
      'sel',
      'dt',
      'px',
      'nf',
      'cols',
      'F',
      'O',
    ]);
    this.va = gl.createVertexArray();
    this.vb = gl.createBuffer();
    this.vs = gl.createBuffer();
    gl.bindVertexArray(this.va);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vb);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 20, 0);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 20, 12);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vs);
    gl.vertexAttribIPointer(2, 2, gl.UNSIGNED_BYTE, 2, 0);
    for (let i = 0; i < 3; i++) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribDivisor(i, 1);
    }
    gl.bindVertexArray(null);
    hub.signals = this;
  }
  /** l: [{key, at, d: [x, z] the way it is for, chain}] of the world on the map, or null */
  set(l) {
    const gl = this.map.gl,
      M = this.hub;
    if (M.sel && M.sel.k === 'signals') M.select(null);
    this.list = l || [];
    this.n = this.list.length;
    const o = (this.o = this.n ? this.list[0].at.map(Math.round) : [0, 0, 0]);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vb);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array(this.list.flatMap(s => [s.at[0] - o[0], s.at[1] - o[1] + UP, s.at[2] - o[2], ...s.d])),
      gl.STATIC_DRAW,
    );
    this.show(true);
    M.changed();
    this.map.touch();
  }

  /** what the mod sent, true at time t: all but the green ones, as their keys in one text */
  take(b, t) {
    if (!b || !Number.isFinite(t) || !(t > (this.last || 0))) return;
    this.last = t;
    const keys = s => {
      const l = new Set();
      if (typeof s === 'string') for (let i = 0; i + 5 <= s.length && i < 2e5; i += 5) l.add(s.slice(i, i + 5));
      return l;
    };
    this.queue.push({ t, by: [null, keys(b.r), keys(b.y), null, keys(b.x)] });
    if (this.queue.length > 20) this.queue.shift();
  }
  /** → whether one of them changed */
  tick(T) {
    let c = this.now;
    const q = this.queue;
    while (q.length && q[0].t <= T) c = q.shift();
    if (c && (T - c.t > OLD || c.t > T + 60000)) c = null;
    if (c === this.now) return false;
    this.now = c;
    return this.show();
  }
  show(all) {
    const by = this.now && this.now.by;
    let fresh = !!all;
    for (const s of this.list) {
      const n = !by ? 0 : by[1].has(s.key) ? 1 : by[2].has(s.key) ? 2 : by[4].has(s.key) ? 4 : 3;
      if (n !== s.s) {
        s.s = n;
        s.c2 = COLS[n];
        fresh = true;
      }
    }
    if (fresh) {
      const gl = this.map.gl,
        d = new Uint8Array(this.n * 2);
      this.list.forEach((s, i) => {
        d[i * 2] = s.s;
        d[i * 2 + 1] = s.chain;
      });
      gl.bindBuffer(gl.ARRAY_BUFFER, this.vs);
      gl.bufferData(gl.ARRAY_BUFFER, d, gl.DYNAMIC_DRAW);
    }
    return fresh;
  }

  paint(v) {
    if (!this.n) return;
    const m = this.map,
      gl = m.gl,
      P = this.P,
      k = m.cv.height / v.h,
      sel = this.hub.sel;
    gl.useProgram(P.p);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, m.tDep);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(P.dt, 1);
    gl.uniform3f(P.F, ...v.f);
    gl.uniform1f(P.O, v.ortho ? 1 : 0);
    gl.uniformMatrix4fv(P.VP, false, v.m);
    gl.uniform3f(P.off, ...this.o.map((x, i) => x - v.p[i]));
    gl.uniform2f(P.view, m.cv.width, m.cv.height);
    gl.uniform1f(P.one, m.cv.height / (2 * (v.ortho ? v.halfH : v.t)));
    gl.uniform1f(P.k, k);
    gl.uniform3f(P.size, ...SIZE);
    gl.uniform2f(P.fade, ...FADE);
    gl.uniform1i(P.sel, sel && sel.k === 'signals' ? this.list.indexOf(sel) : -1);
    gl.uniform2f(P.px, 1 / m.cv.width, 1 / m.cv.height);
    gl.uniform2f(P.nf, v.near, v.far);
    gl.uniform3fv(
      P.cols,
      COLS.flatMap(c => [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16) / 255)),
    );
    gl.bindVertexArray(this.va);
    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.n);
    gl.disable(gl.BLEND);
    gl.bindVertexArray(m.empty);
  }
  /** where one is on the screen, the same sums as above: [x, y, how big], or null */
  spot(s) {
    const v = this.map.lastView,
      M = v.m,
      a = s.at[0] - v.p[0],
      b = s.at[1] + UP - v.p[1],
      c = s.at[2] - v.p[2],
      row = (i, x, y, z, w) => M[i] * x + M[i + 4] * y + M[i + 8] * z + M[i + 12] * w,
      W = row(3, a, b, c, 1),
      pp = v.h / (2 * (v.ortho ? v.halfH : v.t)) / W;
    if (W < 0.2 || pp < (FADE[0] + FADE[1]) / 2) return null;
    const X = row(0, a, b, c, 1),
      Y = row(1, a, b, c, 1),
      x = -s.d[1],
      z = s.d[0],
      dw = row(3, x, 0, z, 0);
    let r = (((row(0, x, 0, z, 0) * W - X * dw) / (W * W)) * v.w) / 2,
      q = (((row(1, x, 0, z, 0) * W - Y * dw) / (W * W)) * v.h) / 2;
    const n = Math.hypot(r, q),
      R = Math.min(SIZE[2], Math.max(SIZE[1], SIZE[0] * pp)),
      far = Math.max(n * SIDE, R + 1.5);
    if (n > 0.01) {
      r /= n;
      q /= n;
    } else {
      r = 1;
      q = 0;
    }
    return [((X / W + 1) * v.w) / 2 + r * far, ((1 - Y / W) * v.h) / 2 - q * far, R];
  }
  hit(x, y) {
    let best = null,
      bd = 1e9;
    if (this.map.lastView)
      for (const s of this.list) {
        const p = this.spot(s);
        if (!p) continue;
        const d = Math.hypot(p[0] - x, p[1] - y);
        if (d < Math.max(9, p[2] * 1.2) && d < bd) {
          bd = d;
          best = s;
        }
      }
    return best;
  }
  about(s) {
    const [x, z] = s.d,
      to =
        Math.abs(x) > 2.4 * Math.abs(z)
          ? x > 0
            ? 'east'
            : 'west'
          : Math.abs(z) > 2.4 * Math.abs(x)
            ? z > 0
              ? 'south'
              : 'north'
            : (z > 0 ? 'south' : 'north') + (x > 0 ? 'east' : 'west'),
      [c, why] = SAYS[s.s];
    return [
      s.text,
      '',
      [['Shows', c], why && ['Means', why], ['For trains', 'going ' + to], ['Place', s.at.map(Math.floor).join(' ')]],
    ];
  }
}
