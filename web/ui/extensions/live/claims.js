const IN = `#version 300 es
  layout(location=0) in vec3 lo;layout(location=1) in vec3 hi;layout(location=2) in vec4 col;layout(location=3) in float top;uniform mat4 VP;uniform vec3 off,F;uniform int sel;flat out float s;flat out vec4 c;out vec4 r;
  `,
  UP = `#version 300 es
  precision highp float;uniform highp sampler2D dt;uniform vec2 px,nf;uniform float one,O;uniform vec3 F;flat in vec4 c;flat in float s;in vec4 r;out vec4 o;
  float deep(){float d=textureLod(dt,gl_FragCoord.xy*px,0.).r;return d>=1.?1e9:O>.5?mix(nf.x,nf.y,d):nf.x*nf.y/(nf.y-d*(nf.y-nf.x));}
  `;
const VS =
  IN +
  `flat out vec3 a,b;
  void main(){int k=1<<gl_VertexID;vec3 u=vec3((0x287a&k)!=0,(0x02af&k)!=0,(0x31e3&k)!=0);
    a=vec3(lo.x,col.a<.5?max(lo.y,top-150.):lo.y,lo.z)+off;b=hi+off;c=col;s=gl_InstanceID==sel?1.:0.;vec3 p=mix(a,b,u);gl_Position=VP*vec4(p,1.);r=vec4(p,dot(p,F));gl_Position.z=0.;}`;
const FS =
  UP +
  `flat in vec3 a,b;
  void main(){float z=deep();vec3 p=O>.5?r.xyz+F*(z-r.w):r.xyz*(z/r.w),l=cross(dFdx(p),dFdy(p));if(z>1e8)discard;float e=.03+z*.0004,u=mix(.2,1.,smoothstep(.15,.5,abs(l.y)/max(length(l),1e-9)));   // a wall standing right on the border isn't all border
    if(any(lessThan(p,a-e))||any(greaterThan(p,b+e)))discard;
    vec2 m=min(p.xz-a.xz,b.xz-p.xz);float q=max(0.,min(m.x,m.y)),P=O>.5?one:z*one,w=max(.25,P*(2.2+s)),k=1.-smoothstep(w*.85,w*1.15,q),n=(1.-smoothstep(w*1.8,w*2.3,q))*u,g=exp(-q/max(3.,P*20.))*u;
    o=vec4(c.rgb*mix(1.,mix(.12,1.,k),n),mix(.1+s*.05+.32*g,mix(.55,1.,k),n));}`;
// the fence and the boxes: four sides, and a top and a bottom if it has a ceiling
const WV =
  IN +
  `flat out vec2 n;flat out float away;out vec2 t;
  void main(){int f=gl_VertexID/6,q=gl_VertexID%6;vec2 h=vec2(q==1||q==2||q==4,q==2||q==4||q==5);vec3 a=vec3(lo.x,col.a<.5?max(lo.y,top-90.):lo.y,lo.z)+off,b=vec3(hi.x,top,hi.z)+off,D=b-a;c=col;s=gl_InstanceID==sel?1.:0.;
    away=length(max(max(a,-b),0.).xz);if(D.y<=0.||col.a<.5&&(f>3||away>2500.)){gl_Position=vec4(0.);return;}
    vec3 u=f==0?vec3(0.,h.yx):f==1?vec3(1.,h.yx):f==2?vec3(h,0.):f==3?vec3(h,1.):vec3(h.x,f==4,h.y);n=f<2?D.zy:f<4?D.xy:D.xz;t=h*n;
    vec3 p=mix(a,b,u);gl_Position=VP*vec4(p,1.);r=vec4(p,dot(p,F));gl_Position.z=0.;}`;
const WF =
  UP +
  `flat in vec2 n;flat in float away;in vec2 t;uniform float thick;
  void main(){vec2 g=min(t,n-t)/max(fwidth(t),1e-5);float z=deep(),w=thick*(1.+s*.6);bool hid=z<r.w-.05-r.w*.0006;
    if(c.a<.5){if(hid)discard;float k=1.-smoothstep(w*.6,w,g.x);o=vec4(c.rgb,mix(.2+s*.15,.75,k)*smoothstep(0.,12.,n.y-t.y)*(1.-smoothstep(1200.,2500.,away)));return;}
    float k=1.-smoothstep(w,w*1.5,min(g.x,g.y));o=hid?vec4(c.rgb,.03+s*.1+k*(.35+s*.4)*step(.4,fract((gl_FragCoord.x+gl_FragCoord.y)/(thick*8.)))):vec4(c.rgb,mix(mix(.2,.07,smoothstep(30.,160.,min(n.x,n.y)))+s*.05,1.,k));}`;

const rgb = c => [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16));
export const KINDS = {
  towns: { name: 'Towns', c: '#2fe05a' },
  claims: { name: 'Player claims', c: '#ffe23d' },
  admin: { name: 'Admin areas', c: '#ff3b3b' },
  subs: { name: 'Subclaims', c: '#ff8a1f' },
  regen: { name: 'Areas that grow back', c: '#b9565f' },
};
const ORDER = ['subs', 'towns', 'claims', 'admin', 'regen'];

/** Claims as a coloured line and haze on the ground, whatever its shape, drawn from the finished depth picture.
      Claims with their own floor and ceiling are boxes. The fence of a column rises once its ground is known (rise). */
export class Claims {
  constructor(map, hub) {
    this.map = map;
    this.hub = hub;
    this.areas = [];
    this.drawn = [];
    this.n = 0;
    const gl = map.gl,
      u = ['VP', 'off', 'sel', 'dt', 'px', 'nf', 'F', 'O'];
    this.P = map.prog('claims', VS, FS, [...u, 'one']);
    this.W = map.prog('claim fences', WV, WF, [...u, 'thick']);
    this.va = gl.createVertexArray();
    this.vb = gl.createBuffer();
    gl.bindVertexArray(this.va);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vb);
    for (const [i, n, type, norm, at] of [
      [0, 3, gl.FLOAT, false, 0],
      [1, 3, gl.FLOAT, false, 12],
      [2, 4, gl.UNSIGNED_BYTE, true, 24],
      [3, 1, gl.FLOAT, false, 28],
    ]) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, n, type, norm, 32, at);
      gl.vertexAttribDivisor(i, 1);
    }
    gl.bindVertexArray(null);
  }
  /** list: the areas of /api/claims */
  set(list) {
    const tops = new Map(this.areas.map(a => [a.id, a.top]));
    this.areas = list
      .filter(a => KINDS[a.k] && Array.isArray(a.b) && a.b.length === 6 && a.b.every(Number.isFinite))
      .map(a => {
        const b = a.b,
          id = 'claim:' + a.k + ':' + b.join(','),
          box = b[4] < 319,
          top = box ? b[4] : (tops.get(id) ?? -999);
        return { ...a, id, box, top, size: (b[3] - b[0]) * (b[5] - b[2]) };
      });
    this.sort();
  }
  sort() {
    // the big ones first, so the small ones lie on top
    this.drawn = this.areas.filter(a => this.hub.on[a.k]).sort((a, b) => b.size - a.size);
    this.n = this.drawn.length;
    this.fill();
  }
  fill() {
    const gl = this.map.gl,
      d = new ArrayBuffer(this.n * 32),
      F = new Float32Array(d),
      U = new Uint8Array(d);
    this.drawn.forEach((a, i) => {
      F.set(a.b, i * 8);
      U.set([...rgb(KINDS[a.k].c), a.box ? 255 : 0], i * 32 + 24);
      F[i * 8 + 7] = a.top;
    });
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vb);
    gl.bufferData(gl.ARRAY_BUFFER, d, gl.DYNAMIC_DRAW);
    this.map.touch();
  }
  rise(a, y) {
    if (!a.box && a.top === -999) {
      a.top = y + 13;
      this.fill();
    }
  }
  /** the areas at a point of the ground, the most telling one first */
  under(p) {
    return this.drawn
      .filter(a => p.every((n, i) => n >= a.b[i] - 0.3 && n <= a.b[i + 3] + 0.3))
      .sort((a, b) => a.size - b.size || ORDER.indexOf(a.k) - ORDER.indexOf(b.k));
  }
  paint(v) {
    if (!this.n) return;
    const m = this.map,
      gl = m.gl,
      sel = this.drawn.indexOf(this.hub.sel);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, m.tDep);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindVertexArray(this.va);
    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    const use = P => {
      gl.useProgram(P.p);
      gl.uniform1i(P.dt, 1);
      gl.uniformMatrix4fv(P.VP, false, v.m);
      gl.uniform3f(P.off, -v.p[0], -v.p[1], -v.p[2]);
      gl.uniform3f(P.F, ...v.f);
      gl.uniform1f(P.O, v.ortho ? 1 : 0);
      gl.uniform2f(P.px, 1 / m.cv.width, 1 / m.cv.height);
      gl.uniform2f(P.nf, v.near, v.far);
      gl.uniform1i(P.sel, sel);
    };
    use(this.P);
    gl.uniform1f(this.P.one, (2 * (v.ortho ? v.halfH : v.t)) / v.h);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.FRONT);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 14, this.n);
    gl.disable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);
    use(this.W);
    gl.uniform1f(this.W.thick, (1.3 * m.cv.height) / v.h);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 36, this.n);
    gl.disable(gl.BLEND);
    gl.bindVertexArray(m.empty);
  }
}
