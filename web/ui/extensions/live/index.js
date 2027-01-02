/* Built-In Extension: Spectrum Live
   Claims, train tracks, signals, running trains, teleposts and players on the map.
   Claims, tracks, signals and trains are drawn by the GPU as an overlay of the renderer (`renderer.overlays`),
   names and posts are normal marker sets, so they have their switches on the Markers page.
   Everything comes from `/api/claims`, `/api/tracks`, `/api/trains` and `/api/players`; what the server doesn't have stays away. */

import { appUrl } from '../../../base-url.js';
import { Claims, KINDS } from './claims.js';
import { Signals } from './signals.js';
import { Tracks } from './tracks.js';
import { Trains } from './trains.js';

const PROVIDER = 'kryeit.live';
const DIM = 'overworld';
const CLAIMS_EVERY = 600e3,
  PLAYERS_EVERY = 3e3;
const REACH = { posts: 5000, stations: 1500, trains: 6000 }; // from further away their pins are left out
const TRUST = ['Manager', 'Builder', 'Container', 'Resident', 'Access'];
const UUID = /^[0-9a-f]{8}-[0-9a-f-]{27}$/i;
const SORTS = { claims: 'Player claim', admin: 'Admin area', subs: 'Subclaim', regen: 'Grows back by itself' };
const LAYERS = { tracks: 'Train tracks', signals: 'Train signals', trains: 'Running trains' };

const num = n => Math.round(n).toLocaleString('en-US');
const pin = (color, shape) =>
  'data:image/svg+xml,' +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10.5" fill="${color}" stroke="#17141f" stroke-width="2"/><path d="${shape}" fill="#17141f"/></svg>`,
  );
const ICONS = {
  posts: pin('#5cc8ff', 'M11 6h2v2h5l2 2-2 2h-5v6h-2v-6H6V8h5z'),
  stations: pin('#c9a2ff', 'M7 6h10v9l-2 1 2 2h-2l-1-1h-4l-1 1H7l2-2-2-1zm2 2v3h6V8z'),
  trains: pin('#ffffff', 'M7 6h10v9l-2 1 2 2h-2l-1-1h-4l-1 1H7l2-2-2-1zm2 2v3h6V8z'),
};

const json = async url => {
  const r = await fetch(url, { cache: 'no-store' });
  if (!r.ok) throw Object.assign(Error(`${url}: ${r.status}`), { status: r.status });
  return r.json();
};

function el(tag, text, cls) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text; // names come from players: text only, never HTML
  return n;
}

/** title, second line and rows of what was clicked */
function about(x, live) {
  if (x.k === 'trains') return live.trains.about(x);
  if (x.k === 'signals') return live.signals.about(x);
  const place = x.at && ['Place', x.at.map(Math.floor).join(' ')];
  if (x.k === 'posts') return [x.name, x.open ? `${x.open} post` : 'Post', [x.owner && ['Owner', x.owner], place]];
  if (x.k === 'stations') return [x.name, 'Train station', [place]];
  const b = x.b,
    sort = x.k === 'towns' ? (x.plot ? 'Town plot' : 'Town') : SORTS[x.k];
  const player = x.k !== 'admin' && x.k !== 'regen';
  return [
    x.name || sort,
    sort,
    [
      player && ['Owner', x.owner || 'unknown'],
      ['Size', `${num(b[3] - b[0])} × ${num(b[5] - b[2])}`],
      x.box && ['Height', `${b[1]} to ${b[4] - 1}`],
      x.k !== 'admin' && x.seen && ['Last seen', x.seen],
    ],
  ];
}

function trustList(x) {
  const box = el('div', undefined, 'kr-trust');
  (x.trust || []).forEach((list, i) => {
    if (!list.length) return;
    const names = list
      .filter(n => !UUID.test(n) && n !== 'public')
      .sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
    const open = list.includes('public'),
      unknown = list.filter(n => UUID.test(n)).length;
    box.append(el('h4', `${TRUST[i]} trust · ${open ? 'everyone' : num(list.length)}`));
    const parts = [names.join(', '), unknown && `${unknown} without a name`].filter(Boolean);
    if (parts.length) box.append(el('p', parts.join(', and ')));
  });
  return box.firstChild ? box : el('p', 'Nobody else is trusted here');
}

class Live {
  constructor(ctx, renderer) {
    this.ctx = ctx;
    this.map = renderer;
    // what the drawing classes share: which kinds are shown, what is selected
    this.on = { regen: false };
    this.experimentalEnabled = true;
    this._caps = null;
    this._loadingTrains = false;
    this.sel = null;
    this.posts = [];
    this.stations = [];
    this.timers = [];
    this.build();
  }

  build() {
    this.claims = new Claims(this.map, this);
    this.tracks = new Tracks(this.map);
    this.signals = new Signals(this.map, this);
    this.trains = new Trains(this.map, this, () => json(appUrl('api/trains')));
    this.trains.open(DIM);
  }

  setExperimentalEnabled(on) {
    const next = !!on;
    if (this.experimentalEnabled === next) return;
    this.experimentalEnabled = next;
    if (!next) {
      if (this.sel && (this.sel.k === 'trains' || this.sel.k === 'signals' || this.sel.k === 'stations')) {
        this.select(null);
      }
      this.follow = null;
    } else if (!this.dead && this._caps?.trains !== false) {
      if (!this.hasTrains && !this._loadingTrains) {
        this.loadTrains();
      } else if (this.hasTrains) {
        this.trains.next = Math.min(this.trains.next || 0, performance.now());
      }
    }
    this.changed();
    this.map.touch();
  }

  /* ── what the drawing classes call ── */
  changed() {
    this.news?.();
  }
  select(x) {
    if (!x && this.sel) this.ctx.host.emit('ui:selectMarker', { marker: null, set: null });
  }

  /* ── overlay of the renderer ── */
  tick(t) {
    if (!this.experimentalEnabled) return false;
    if (this.hasTrains && this.on.trains) this.trains.poll(t, document.hidden);
    const T = this.trains.time(t);
    const a = T && this.on.signals && this.signals.tick(T),
      b = this.on.trains && this.trains.tick(t);
    const f = this.follow;
    if (f && b) {
      const c = this.map.cam,
        [x, y, z] = f.at;
      if (Math.hypot(c.x - x, c.y - y, c.z - z) > 0.01) {
        Object.assign(c, { x, y, z });
        this.map.moved();
      }
    }
    if (b && this.on.trains) this.changed();
    return a || b;
  }
  scene(v, fog) {
    if (this.experimentalEnabled && this.on.tracks) this.tracks.near(v, fog);
  }
  paint(v) {
    if (this.experimentalEnabled && this.on.tracks) this.tracks.lines(v);
    this.claims.paint(v);
    if (this.experimentalEnabled && this.on.signals) this.signals.paint(v);
    if (this.experimentalEnabled && this.on.trains) this.trains.paint(v);
  }

  /* ── data ── */
  async load(caps = null) {
    this._caps = caps;
    const allowClaims = !caps || caps.claims !== false;
    const allowPlayers = !caps || caps.players !== false;
    const allowTracks = !caps || caps.tracks !== false;
    const allowTrains = !caps || caps.trains !== false;

    const tasks = [];
    if (allowClaims) tasks.push(this.every(CLAIMS_EVERY, () => this.loadClaims()));
    if (allowPlayers) tasks.push(this.every(PLAYERS_EVERY, () => this.loadPlayers()));
    if (allowTracks) {
      tasks.push(
        json(appUrl(`api/tracks?d=${DIM}`))
          .then(j => this.setTracks(Tracks.read(j)))
          .catch(e => this.missing(e)),
      );
    }
    await Promise.all(tasks);
    if (allowTrains && this.experimentalEnabled) {
      await this.loadTrains();
    }
  }
  async loadTrains() {
    if (this._loadingTrains || this.dead) return;
    this._loadingTrains = true;
    try {
      // signals and trains come in one answer. A server without the trains mod says 404 and isn't asked again
      const j = await json(appUrl('api/trains'));
      this.hasTrains = true;
      this.trains.take(j, performance.now());
    } catch (e) {
      this.missing(e);
    } finally {
      this._loadingTrains = false;
    }
  }
  missing(e) {
    if (e.status !== 404) console.info('[live]', e.message);
  }
  /** runs fn now and then again and again, unless the server doesn't have it at all */
  async every(ms, fn) {
    const go = async () => {
      if (!document.hidden) {
        try {
          await fn();
        } catch (e) {
          this.missing(e);
          if (e.status === 404) return;
        }
      }
      if (!this.dead) this.timers.push(setTimeout(go, ms));
      if (this.timers.length > 50) this.timers.splice(0, 40);
    };
    await go();
  }
  async loadClaims() {
    const j = await json(appUrl('api/claims'));
    this.claims.set(j.areas || []);
    this.posts = (j.posts || []).map(p => ({
      ...p,
      k: 'posts',
      id: `post:${p.name}:${Object.values(p.p)}`,
      at: Object.values(p.p),
    }));
    if (!this.map.borderBounds && j.border?.length) {
      const xs = j.border.map(p => p[0]),
        zs = j.border.map(p => p[2]);
      this.map.setBorder([Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)], this.map.showBorder);
    }
    this.changed();
  }
  async loadPlayers() {
    const j = await json(appUrl('api/players'));
    this.ctx.engine.setPlayers(
      (j.players || []).filter(p => !p.foreign && p.position).map(p => ({ id: p.uuid, name: p.name, ...p.position })),
    );
  }
  setTracks(data) {
    this.tracks.set(data);
    this.signals.set(data ? data.si : null);
    this.stations = (data ? data.st : []).map(s => ({ ...s, k: 'stations', id: `station:${s.name}:${s.at}` }));
    this.changed();
  }

  /* ── markers, popups ── */
  sets() {
    const c = this.map.cam;
    const set = (kind, label, list) => {
      const markers = [];
      for (const x of list) {
        if (Math.hypot(x.at[0] - c.x, x.at[2] - c.z) > REACH[kind] && x !== this.sel) continue;
        markers.push(this.marker(x));
      }
      return { id: `${PROVIDER}.${kind}`, label, markers };
    };
    return [
      set('posts', 'Teleposts', this.posts),
      set('stations', 'Train stations', (this.experimentalEnabled && this.on.tracks) ? this.stations : []),
      set('trains', 'Trains', (this.experimentalEnabled && this.on.trains) ? this.trains.here() : []),
    ];
  }
  marker(x) {
    const [x0, y0, z0] = x.at || [(x.b[0] + x.b[3]) / 2, x.box ? (x.b[1] + x.b[4]) / 2 : 66, (x.b[2] + x.b[5]) / 2];
    return { id: x.id || `signal:${x.key}`, label: about(x, this)[0], x: x0, y: y0, z: z0, icon: ICONS[x.k], of: x };
  }
  open(x, also = []) {
    const marker = this.marker(x);
    marker.also = also.filter(a => a !== x);
    this.ctx.host.emit('ui:selectMarker', {
      marker,
      set: { label: about(x, this)[1] || 'Train signal', providerId: PROVIDER },
    });
  }
  popup(marker, body) {
    const x = marker.of;
    const fill = dl => {
      dl.replaceChildren();
      for (const row of about(x, this)[2]) if (row) dl.append(el('dt', row[0]), el('dd', String(row[1])));
    };
    const dl = el('dl', undefined, 'bm-popup-kv');
    fill(dl);
    body.append(dl);
    clearInterval(this.fresh);
    if (x.k === 'trains' || x.k === 'signals') {
      this.fresh = setInterval(() => (dl.isConnected && this.sel === x ? fill(dl) : clearInterval(this.fresh)), 1000);
    }
    if (KINDS[x.k] && x.k !== 'regen') body.append(trustList(x));
    if (marker.also?.length) {
      const list = el('div', undefined, 'kr-also');
      list.append(el('h4', 'Also here'));
      for (const a of marker.also.slice(0, 11)) {
        const [title, sort] = about(a, this),
          b = el('button', title === sort ? title : `${title} · ${sort}`);
        b.type = 'button';
        b.style.borderLeftColor = KINDS[a.k].c;
        b.addEventListener('click', () => this.open(a, [x, ...marker.also]));
        list.append(b);
      }
      body.append(list);
    }
  }
  selected(marker) {
    this.sel = marker?.of || null;
    if (this.follow !== this.sel) this.follow = null;
    this.map.touch();
  }

  /** a click on the map itself: a signal first, then the claims on that ground */
  click(x, y) {
    const s = this.experimentalEnabled && this.on.signals && this.signals.hit(x, y);
    if (s) return this.open(s);
    const p = this.claims.n && this.map.pick(x, y),
      here = p ? this.claims.under(p) : [];
    if (here.length) {
      this.claims.rise(here[0], p[1]);
      this.open(here[0], here);
    } else if (this.sel) this.select(null);
  }

  destroy() {
    this.dead = true;
    this.timers.forEach(clearTimeout);
    clearInterval(this.fresh);
    this.map.overlays = this.map.overlays.filter(l => l !== this);
    this.map.touch();
  }
}

export const SpectrumLiveExtension = {
  id: PROVIDER,
  name: 'Spectrum Live',
  version: '1.0.0',
  author: 'Kryeit Spectrum',
  description: 'Claims, train tracks, signals, running trains, teleposts and players.',

  setup(ctx) {
    const renderer = ctx.engine.renderer;
    if (!renderer?.overlays) return; // the mock engine of the UI tests draws nothing
    const live = new Live(ctx, renderer);
    live.setExperimentalEnabled(ctx.getSetting('experimental', 'trainsAndAeronautics') !== false);
    this.setExperimentalEnabled = on => live.setExperimentalEnabled(on);

    const toggle = (id, label, value) => {
      ctx.registerSetting('live', {
        id,
        label,
        type: 'toggle',
        defaultValue: value,
        sectionTitle: 'Claims & Trains',
        sectionOrder: 26,
      });
      live.on[id] = ctx.getSetting('live', id) !== false;
    };
    for (const k in KINDS) toggle(k, KINDS[k].name, k !== 'regen');
    for (const k in LAYERS) toggle(k, LAYERS[k], true);
    ctx.on('settings:changed', ({ fullKey, value }) => {
      if (fullKey === 'experimental.trainsAndAeronautics') {
        live.setExperimentalEnabled(!!value);
        return;
      }
      const [section, id] = String(fullKey).split('.');
      if (section !== 'live') return;
      live.on[id] = !!value;
      if (KINDS[id]) live.claims.sort();
      live.changed();
      renderer.touch();
    });

    ctx.registerMarkerProvider({
      id: PROVIDER,
      getMarkerSets: () => live.sets(),
      subscribe: fn => {
        live.news = fn;
        return () => {
          live.news = null;
        };
      },
      renderPopup: (marker, body) => live.popup(marker, body),
      getActions: marker =>
        marker.of.k !== 'trains'
          ? []
          : [
              {
                label: 'Follow / stop',
                run: () => {
                  live.follow = live.follow ? null : marker.of;
                },
              },
            ],
    });
    ctx.on('marker:selected', ({ marker }) => live.selected(marker));

    const cv = renderer.cv;
    let down = null;
    const press = e => {
      down = e.isPrimary && e.button === 0 ? [e.clientX, e.clientY] : null;
    };
    const release = e => {
      if (!down || !e.isPrimary || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 5) {
        if (down) live.follow = null;
        return;
      }
      const r = cv.getBoundingClientRect();
      if (renderer.cam.mode === 'map') live.click(e.clientX - r.left, e.clientY - r.top);
    };
    cv.addEventListener('pointerdown', press);
    cv.addEventListener('pointerup', release);

    renderer.overlays.push(live);
    let loaded = false;
    const startWithCaps = caps => {
      if (loaded || live.dead) return;
      loaded = true;
      live.load(caps);
    };
    const initialCaps = ctx.engine.getCapabilities?.();
    if (initialCaps !== null && initialCaps !== undefined) {
      startWithCaps(initialCaps);
    } else if (typeof ctx.engine.getCapabilities !== 'function') {
      startWithCaps(null);
    } else {
      const unsubCfg = ctx.onEngine('config', cfg => {
        unsubCfg();
        startWithCaps(cfg?.capabilities || {});
      });
    }
    this.teardown = () => {
      cv.removeEventListener('pointerdown', press);
      cv.removeEventListener('pointerup', release);
      live.destroy();
    };
  },
};
