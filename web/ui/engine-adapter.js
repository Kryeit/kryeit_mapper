/* Decoupled Engine Adapter Layer for Kryeit Spectrum UI.
   Isolates all BlueMap-based UI components and plugins from renderer internals.
   Provides:
     - MapEngineAdapter: documented base interface & event emitter
     - SpectrumEngineAdapter: concrete bridge to webgl-renderer.js / main.js
     - MockEngineAdapter: standalone mock engine for testing & development */

import { appUrl } from '../base-url.js';

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

export class MapEngineAdapter {
  constructor() {
    this._listeners = new Map();
    this._config = null;
    this._capabilities = {};
    this._settings = {
      renderQuality: 'medium',
      nearLodRadius: 256,
      farLodRadius: 2048,
      connectedBlocks: true,
      edlOutlines: true,
      trainsAndAeronautics: true,
      sunlight: 1.0,
      ambientLight: 0.35,
      fov: 50,
      showBorder: true,
      showMarkers: true,
      theme: 'dark',
      showZoomButtons: true,
      mouseSensitivity: 1.0,
      invertMouseY: false,
    };
  }

  getConfig() {
    return this._config;
  }

  getCapabilities() {
    return this._capabilities;
  }

  setConfig(cfg) {
    this._config = cfg || {};
    this._capabilities = (cfg && cfg.capabilities) ? { ...cfg.capabilities } : {};
    this.emit('config', this._config);
  }

  /* ── Events ── */
  on(event, handler) {
    if (!this._listeners.has(event)) this._listeners.set(event, new Set());
    this._listeners.get(event).add(handler);
    return () => this.off(event, handler);
  }

  off(event, handler) {
    const set = this._listeners.get(event);
    if (set) set.delete(handler);
  }

  emit(event, payload) {
    const set = this._listeners.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(payload);
      } catch (err) {
        console.error(`[MapEngineAdapter] listener error on "${event}":`, err);
      }
    }
  }

  /* ── Maps ── */
  getMaps() {
    return [{ id: 'world', name: 'Overworld', skyColor: '#7dabff' }];
  }

  getActiveMap() {
    return this.getMaps()[0]?.id || 'world';
  }

  setActiveMap(_mapId) {}

  /* ── Camera Controls ── */
  getCamera() {
    return { x: 0, y: 72, z: 0, distance: 340, yaw: 0, pitch: 48, tilt: 0, mode: 'perspective' };
  }

  setCamera(_state) {}

  flyTo(_target) {}

  setCameraMode(_mode) {}

  resetNorth() {
    this.setCamera({ yaw: 0 });
  }

  fitRegions() {}

  zoomBy(_delta) {}

  /* ── Markers & Projection ── */
  getMarkerSets() {
    return [];
  }

  setMarkerSetVisible(_setId, _visible) {}

  focusMarker(marker) {
    if (!marker) return;
    this.flyTo({ x: marker.x, y: marker.y, z: marker.z, distance: 160 });
  }

  projectWorldToScreen(_x, _y, _z) {
    return null;
  }

  pickAtScreen(_clientX, _clientY) {
    return null;
  }

  /* ── Players (extensible) ── */
  getPlayers() {
    return [];
  }

  followPlayer(_playerId) {}

  /* ── Regions & Metrics ── */
  getRegions() {
    return [];
  }

  getMetrics() {
    return {
      fps: 0,
      quads: 0,
      drawCalls: 0,
      regionsLoaded: 0,
      regionsTotal: 0,
      sseConnected: false,
      sseUpdates: 0,
    };
  }

  async repackRegion(_rx, _rz) {
    return { ok: false, message: 'Not supported by engine' };
  }

  /* ── Settings ── */
  getSettings() {
    return { ...this._settings };
  }

  setSetting(key, value) {
    this._settings[key] = value;
    this.emit('settings', { key, value, settings: this.getSettings() });
  }

  getCanvas() {
    return null;
  }

  destroy() {
    this._listeners.clear();
  }
}

/**
 * Concrete adapter bridging Kryeit Spectrum's custom WebGL2 TerrainRenderer
 * (`web/webgl-renderer.js`) and `main.js` coordinator to the UI layer.
 * Feature-detects newer renderer methods so engine upgrades integrate seamlessly.
 */
export class SpectrumEngineAdapter extends MapEngineAdapter {
  /**
   * @param {object} opts
   * @param {object} opts.renderer - TerrainRenderer instance
   * @param {object} [opts.app] - Optional App instance from main.js
   * @param {HTMLCanvasElement} [opts.canvas] - Map canvas element
   * @param {Array} [opts.maps] - Optional list of available maps
   */
  constructor({ renderer, app = null, canvas = null, maps = null } = {}) {
    super();
    this.renderer = renderer;
    this.app = app;
    this.canvas = canvas || renderer?.cv || null;
    this._capabilities = null;
    this._maps = maps || [{ id: 'world', name: 'Overworld', skyColor: '#7dabff' }];
    this._activeMap = this._maps[0].id;
    this._mode = renderer?.cam?.mode === 'fly' ? 'free' : 'perspective';
    this._prevPitch = 48;
    this._markerSets = [];
    this._setVisibility = new Map();
    this._regions = [];
    this._players = [];
    this._metrics = super.getMetrics();
    this._lastHover = null;
    this._lastCamKey = '';
    this._pollTimer = null;

    if (this.renderer) {
      this._settings.edlOutlines = !!this.renderer.lines;
      this._bindPoll();
    }
  }

  _bindPoll() {
    // Lightweight UI sync cadence (~12Hz) without blocking render loop
    this._pollTimer = setInterval(() => {
      if (!this.renderer) return;
      const cam = this.getCamera();
      const key = `${cam.x.toFixed(1)},${cam.y.toFixed(1)},${cam.z.toFixed(1)},${cam.distance.toFixed(1)},${cam.yaw.toFixed(1)},${cam.pitch.toFixed(1)},${cam.mode}`;
      if (key !== this._lastCamKey) {
        this._lastCamKey = key;
        this.emit('camera', cam);
      }
      if (typeof this.renderer.getStats === 'function') {
        const s = this.renderer.getStats();
        this._metrics = {
          fps: s.fps || 0,
          quads: s.quadCount || 0,
          drawCalls: s.drawCalls || 0,
          regionsLoaded: s.regionsReady || 0,
          regionsTotal: s.regionsTotal || 0,
          fineCellsReady: s.fineCellsReady || 0,
          workerCount: s.workerCount || 0,
          sseConnected: !!this.app?.sseConnected,
          sseUpdates: this.app?.sseUpdateCount || 0,
        };
        this.emit('metrics', { ...this._metrics });
      }
    }, 85);
  }

  /** Push hover coordinate updates from renderer `onCoords` callback. */
  notifyHover(pos, extra = {}) {
    if (!pos) {
      this._lastHover = null;
      this.emit('hover', null);
      return;
    }
    const hover = {
      x: Math.floor(pos[0]),
      y: Math.floor(pos[1]),
      z: Math.floor(pos[2]),
      block: extra.block || null,
      biome: extra.biome || null,
    };
    this._lastHover = hover;
    this.emit('hover', hover);
  }

  /** Push raw `/api/markers` payload or normalized marker sets into the adapter. */
  setRawMarkers(raw) {
    const sets = [];
    for (const [setId, setObj] of Object.entries(raw || {})) {
      if (!setObj || typeof setObj !== 'object') continue;
      const visible = this._setVisibility.has(setId) ? this._setVisibility.get(setId) : !setObj.defaultHidden;
      this._setVisibility.set(setId, visible);
      const list = [];
      for (const [mId, m] of Object.entries(setObj.markers || {})) {
        if (!m || typeof m !== 'object') continue;
        const p = m.position;
        if (p && Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z)) {
          list.push({
            id: `${setId}:${mId}`,
            setId,
            type: m.type || 'poi',
            label: String(m.label || mId).replace(/<[^>]*>/g, '').replace(/[&§][0-9a-fk-or]/gi, '').trim() || mId,
            x: p.x,
            y: p.y,
            z: p.z,
            detail: String(m.detail || ''),
            icon: m.icon || null,
            meta: m,
          });
        }
      }
      sets.push({
        id: setId,
        label: setObj.label || setId,
        toggleable: setObj.toggleable !== false,
        visible,
        markers: list,
      });
    }
    this._markerSets = sets;
    this.emit('markers', this.getMarkerSets());
  }

  /** Push `/api/regions` payload into the adapter. */
  setRegions(regions) {
    this._regions = Array.isArray(regions) ? regions.map(r => ({ ...r })) : [];
    this.emit('regions', this.getRegions());
  }

  /** Push live player list (for future player-tracker integration). */
  setPlayers(players) {
    this._players = Array.isArray(players) ? players.map(p => ({ ...p })) : [];
    this.emit('players', this.getPlayers());
  }

  getMaps() {
    return this._maps.map(m => ({ ...m }));
  }

  getActiveMap() {
    return this._activeMap;
  }

  setActiveMap(mapId) {
    if (this._activeMap === mapId) return;
    this._activeMap = mapId;
    this.emit('map', { mapId });
  }

  getCamera() {
    const c = this.renderer?.cam || { x: 0, y: 72, z: 0, dist: 340, yaw: 0, pitch: 48, mode: 'map' };
    const mode = c.mode === 'fly' ? 'free' : (this.renderer?.flat ? 'flat' : 'perspective');
    this._mode = mode;
    return {
      x: c.x ?? 0,
      y: c.y ?? 72,
      z: c.z ?? 0,
      distance: c.dist ?? 340,
      yaw: c.yaw ?? 0,
      pitch: c.pitch ?? 48,
      tilt: c.tilt ?? 0,
      mode,
    };
  }

  setCamera(state = {}) {
    if (!this.renderer?.cam) return;
    const c = this.renderer.cam;
    if (state.mode) this.setCameraMode(state.mode);
    if (Number.isFinite(state.x)) c.x = state.x;
    if (Number.isFinite(state.y)) c.y = state.y;
    if (Number.isFinite(state.z)) c.z = state.z;
    if (Number.isFinite(state.distance)) c.dist = clamp(state.distance, 12, 60000);
    if (Number.isFinite(state.yaw)) c.yaw = ((state.yaw % 360) + 360) % 360;
    if (Number.isFinite(state.pitch)) {
      c.pitch = clamp(state.pitch, c.mode === 'fly' ? -89 : 12, 89.5);
    }
    if (typeof this.renderer.moved === 'function') this.renderer.moved();
    this.emit('camera', this.getCamera());
  }

  flyTo({ x, y, z, distance, yaw, pitch } = {}) {
    if (!this.renderer) return;
    if (typeof this.renderer.flyTo === 'function') {
      this.renderer.flyTo(x, y, z);
    }
    this.setCamera({ x, y, z, distance, yaw, pitch });
  }

  setCameraMode(mode) {
    if (!this.renderer) return;
    const normalized = mode === 'flat' ? 'flat' : mode === 'free' ? 'free' : 'perspective';
    const prev = this._mode;
    this._mode = normalized;
    if (normalized === 'free') {
      if (typeof this.renderer.setFlat === 'function' && this.renderer.flat) {
        this.renderer.setFlat(false);
      }
      if (typeof this.renderer.setMode === 'function') this.renderer.setMode('fly');
      document.body.classList.add('fly');
    } else {
      if (typeof this.renderer.setMode === 'function') this.renderer.setMode('map');
      document.body.classList.remove('fly');
      if (normalized === 'flat') {
        if (prev !== 'flat') this._prevPitch = this.renderer.cam.pitch || 48;
        if (typeof this.renderer.setFlat === 'function') {
          this.renderer.setFlat(true);
        } else {
          this.renderer.cam.pitch = 89.5;
        }
      } else {
        if (typeof this.renderer.setFlat === 'function') {
          this.renderer.setFlat(false);
        } else if (prev === 'flat') {
          this.renderer.cam.pitch = clamp(this._prevPitch || 48, 12, 89.5);
        }
      }
      if (typeof this.renderer.moved === 'function') this.renderer.moved();
    }
    this.emit('camera', this.getCamera());
  }

  resetNorth() {
    this.setCamera({ yaw: 0 });
  }

  fitRegions() {
    if (typeof this.renderer?.fit === 'function') {
      this.renderer.fit();
      this._mode = 'perspective';
      document.body.classList.remove('fly');
      this.emit('camera', this.getCamera());
    }
  }

  zoomBy(delta) {
    if (!this.renderer) return;
    const factor = delta > 0 ? 0.78 : 1.28;
    const rect = this.canvas?.getBoundingClientRect();
    const cx = rect ? rect.width / 2 : 0;
    const cy = rect ? rect.height / 2 : 0;
    if (typeof this.renderer.zoomAt === 'function') {
      this.renderer.zoomAt(factor, cx, cy);
    } else if (this.renderer.cam) {
      this.renderer.cam.dist = clamp((this.renderer.cam.dist || 340) * factor, 12, 60000);
      this.renderer.moved?.();
    }
    this.emit('camera', this.getCamera());
  }

  getMarkerSets() {
    return this._markerSets.map(s => ({ ...s, markers: [...s.markers] }));
  }

  setMarkerSetVisible(setId, visible) {
    this._setVisibility.set(setId, !!visible);
    const set = this._markerSets.find(s => s.id === setId);
    if (set) set.visible = !!visible;
    if (setId === 'world-border' && this.renderer?.setBorder) {
      this.renderer.setBorder(this.app?.borderBounds || this.renderer.borderBounds, !!visible);
    }
    this.emit('markers', this.getMarkerSets());
  }

  projectWorldToScreen(x, y, z) {
    if (typeof this.renderer?.project !== 'function') return null;
    const sp = this.renderer.project([x, y, z]);
    return sp ? { x: sp[0], y: sp[1] } : null;
  }

  pickAtScreen(clientX, clientY) {
    if (!this.canvas || typeof this.renderer?.pick !== 'function') return null;
    const r = this.canvas.getBoundingClientRect();
    const pos = this.renderer.pick(clientX - r.left, clientY - r.top);
    if (!pos) return null;
    return { x: Math.floor(pos[0]), y: Math.floor(pos[1]), z: Math.floor(pos[2]) };
  }

  getPlayers() {
    return this._players.map(p => ({ ...p }));
  }

  getRegions() {
    return this._regions.map(r => ({ ...r }));
  }

  getMetrics() {
    return { ...this._metrics };
  }

  async repackRegion(rx, rz) {
    if (this.app && typeof this.app.triggerRepack === 'function' && rx === undefined) {
      await this.app.triggerRepack();
      return { ok: true };
    }
    const target = Number.isFinite(rx) && Number.isFinite(rz)
      ? { rx, rz }
      : (this._regions[0] || { rx: -1, rz: 0 });
    const res = await fetch(appUrl(`api/repack?rx=${target.rx}&rz=${target.rz}`), { method: 'POST' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  }

  setSetting(key, value) {
    super.setSetting(key, value);
    const r = this.renderer;
    if (!r) return;
    switch (key) {
      case 'renderQuality':
        r.setQuality?.(value);
        break;
      case 'edlOutlines':
        r.setLines?.(!!value);
        break;
      case 'trainsAndAeronautics':
        r.setBodiesEnabled?.(!!value);
        break;
      case 'showBorder':
        r.setBorder?.(this.app?.borderBounds || r.borderBounds, !!value);
        break;
      case 'connectedBlocks':
        if (typeof r.setConnectedTextures === 'function') {
          r.setConnectedTextures(!!value);
        } else {
          r.setConnectedBlocks?.(!!value);
        }
        break;
      case 'nearLodRadius':
        r.setNearLodRadius?.(Number(value));
        break;
      case 'farLodRadius':
        r.setFarLodRadius?.(Number(value));
        break;
      case 'sunlight':
        r.setSunlight?.(Number(value));
        break;
      case 'ambientLight':
        r.setAmbientLight?.(Number(value));
        break;
      case 'fov':
        r.setFov?.(Number(value));
        break;
      case 'mouseSensitivity':
        r.setFreeFlightSensitivity?.(Number(value));
        break;
      case 'invertMouseY':
        r.setInvertMouseY?.(!!value);
        break;
      default:
        break;
    }
  }

  getCanvas() {
    return this.canvas;
  }

  destroy() {
    if (this._pollTimer) clearInterval(this._pollTimer);
    super.destroy();
  }
}

/**
 * Fully functional standalone MockEngineAdapter for testing the BlueMap UI
 * and all extensions without requiring a live WebGL2 server.
 * Optionally draws an interactive pseudo-3D Overworld grid on a 2D canvas.
 */
export class MockEngineAdapter extends MapEngineAdapter {
  constructor({ canvas = null } = {}) {
    super();
    this.canvas = canvas;
    this._maps = [
      { id: 'world', name: 'Kryeit Overworld', skyColor: '#7dabff' },
      { id: 'world_nether', name: 'Nether Hub', skyColor: '#4c1818' },
      { id: 'world_the_end', name: 'The End', skyColor: '#1b132b' },
    ];
    this._activeMap = 'world';
    this._cam = {
      x: -40,
      y: 72,
      z: 256,
      distance: 360,
      yaw: 0,
      pitch: 48,
      tilt: 0,
      mode: 'perspective',
    };
    this._regions = [
      { rx: -1, rz: 0, key: '-1.0', version: 3, chunks: 1024, culledBlocks: 184210, kt1rBytes: 412800, kt1fBytes: 1294000 },
      { rx: 0, rz: 0, key: '0.0', version: 2, chunks: 1024, culledBlocks: 171900, kt1rBytes: 398100, kt1fBytes: 1180500 },
      { rx: -1, rz: -1, key: '-1.-1', version: 1, chunks: 980, culledBlocks: 152300, kt1rBytes: 361200, kt1fBytes: 1044200 },
    ];
    this._markerSets = [
      {
        id: 'teleposts',
        label: 'Teleposts',
        toggleable: true,
        visible: true,
        markers: [
          { id: 'teleposts:spawn', setId: 'teleposts', type: 'poi', label: 'Spawn Plaza', x: 0, y: 74, z: 0, detail: 'Owner: Kryeit Staff\nStatus: Public' },
          { id: 'teleposts:central', setId: 'teleposts', type: 'poi', label: 'Central Station', x: -120, y: 70, z: 220, detail: 'Owner: MuriPlz\nStatus: Public' },
          { id: 'teleposts:harbor', setId: 'teleposts', type: 'poi', label: 'Ironworks Harbor', x: -280, y: 65, z: 310, detail: 'Owner: BrassGuild\nStatus: Public' },
          { id: 'teleposts:market', setId: 'teleposts', type: 'poi', label: 'Grand Bazaar', x: 96, y: 72, z: 180, detail: 'Owner: TradeUnion\nStatus: Open' },
        ],
      },
      {
        id: 'landmarks',
        label: 'Landmarks',
        toggleable: true,
        visible: true,
        markers: [
          { id: 'landmarks:windmill', setId: 'landmarks', type: 'poi', label: 'Clockwork Windmill', x: -200, y: 98, z: 140, detail: 'Owner: Cogsmith\nBiome: Meadow' },
          { id: 'landmarks:lighthouse', setId: 'landmarks', type: 'poi', label: 'North Lighthouse', x: 45, y: 88, z: 360, detail: 'Owner: Navigator\nBiome: Stony Shore' },
        ],
      },
    ];
    this._players = [
      { id: 'p-1', name: 'Ikelo', x: -42, y: 76, z: 248, world: 'world' },
      { id: 'p-2', name: 'MuriPlz', x: 14, y: 72, z: 18, world: 'world' },
    ];
    this._followingPlayer = null;
    this._metrics = {
      fps: 60,
      quads: 428150,
      drawCalls: 42,
      regionsLoaded: 3,
      regionsTotal: 3,
      sseConnected: true,
      sseUpdates: 1,
    };
    this._drag = null;

    if (this.canvas) {
      this._bindMockCanvas();
      this._drawMockCanvas();
    }
    this._metricsTimer = setInterval(() => {
      this._metrics.fps = 58 + Math.floor(Math.random() * 4);
      this.emit('metrics', this.getMetrics());
    }, 1000);
  }

  _bindMockCanvas() {
    const cv = this.canvas;
    cv.addEventListener('pointerdown', e => {
      if (e.button === 0 || e.button === 2) {
        this._drag = { x: e.clientX, y: e.clientY, btn: e.button, moved: false };
      }
    });
    window.addEventListener('pointermove', e => {
      if (this._drag) {
        const dx = e.clientX - this._drag.x;
        const dy = e.clientY - this._drag.y;
        if (Math.hypot(dx, dy) > 3) this._drag.moved = true;
        this._drag.x = e.clientX;
        this._drag.y = e.clientY;
        if (this._drag.btn === 2 || e.shiftKey) {
          this.setCamera({
            yaw: this._cam.yaw + dx * 0.4,
            pitch: clamp(this._cam.pitch + dy * 0.3, 15, 89.5),
          });
        } else {
          const scale = this._cam.distance / 320;
          const rad = (this._cam.yaw * Math.PI) / 180;
          this.setCamera({
            x: this._cam.x - (dx * Math.cos(rad) + dy * Math.sin(rad)) * scale,
            z: this._cam.z - (dy * Math.cos(rad) - dx * Math.sin(rad)) * scale,
          });
        }
        return;
      }
      const hit = this.pickAtScreen(e.clientX, e.clientY);
      if (hit) this.emit('hover', hit);
    });
    window.addEventListener('pointerup', () => {
      this._drag = null;
    });
    cv.addEventListener('wheel', e => {
      e.preventDefault();
      this.zoomBy(e.deltaY < 0 ? 1 : -1);
    }, { passive: false });
    window.addEventListener('resize', () => this._drawMockCanvas());
  }

  _drawMockCanvas() {
    if (!this.canvas) return;
    const cv = this.canvas;
    const rect = cv.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width || window.innerWidth));
    const h = Math.max(1, Math.round(rect.height || window.innerHeight));
    if (cv.width !== w || cv.height !== h) {
      cv.width = w;
      cv.height = h;
    }
    const ctx = cv.getContext('2d');
    if (!ctx) return;

    const mapObj = this._maps.find(m => m.id === this._activeMap) || this._maps[0];
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, mapObj.skyColor || '#7dabff');
    grad.addColorStop(0.45, '#1d3326');
    grad.addColorStop(1, '#12221a');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    // Draw projected 64-block terrain grid
    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.lineWidth = 1;
    const baseX = Math.floor(this._cam.x / 64) * 64;
    const baseZ = Math.floor(this._cam.z / 64) * 64;
    for (let i = -8; i <= 8; i++) {
      const p1 = this.projectWorldToScreen(baseX + i * 64, 64, baseZ - 512);
      const p2 = this.projectWorldToScreen(baseX + i * 64, 64, baseZ + 512);
      if (p1 && p2) {
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.stroke();
      }
      const q1 = this.projectWorldToScreen(baseX - 512, 64, baseZ + i * 64);
      const q2 = this.projectWorldToScreen(baseX + 512, 64, baseZ + i * 64);
      if (q1 && q2) {
        ctx.beginPath();
        ctx.moveTo(q1.x, q1.y);
        ctx.lineTo(q2.x, q2.y);
        ctx.stroke();
      }
    }

    // Draw region boxes
    for (const r of this._regions) {
      const corners = [
        this.projectWorldToScreen(r.rx * 512, 64, r.rz * 512),
        this.projectWorldToScreen((r.rx + 1) * 512, 64, r.rz * 512),
        this.projectWorldToScreen((r.rx + 1) * 512, 64, (r.rz + 1) * 512),
        this.projectWorldToScreen(r.rx * 512, 64, (r.rz + 1) * 512),
      ];
      if (corners.every(Boolean)) {
        ctx.fillStyle = 'rgba(72, 168, 104, 0.18)';
        ctx.strokeStyle = 'rgba(92, 200, 255, 0.45)';
        ctx.beginPath();
        ctx.moveTo(corners[0].x, corners[0].y);
        for (let k = 1; k < 4; k++) ctx.lineTo(corners[k].x, corners[k].y);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }
    }
  }

  getMaps() {
    return this._maps.map(m => ({ ...m }));
  }

  getActiveMap() {
    return this._activeMap;
  }

  setActiveMap(mapId) {
    if (!this._maps.some(m => m.id === mapId)) return;
    this._activeMap = mapId;
    this._drawMockCanvas();
    this.emit('map', { mapId });
  }

  getCamera() {
    return { ...this._cam };
  }

  setCamera(state = {}) {
    if (state.mode) this._cam.mode = state.mode;
    if (Number.isFinite(state.x)) this._cam.x = state.x;
    if (Number.isFinite(state.y)) this._cam.y = state.y;
    if (Number.isFinite(state.z)) this._cam.z = state.z;
    if (Number.isFinite(state.distance)) this._cam.distance = clamp(state.distance, 20, 25000);
    if (Number.isFinite(state.yaw)) this._cam.yaw = ((state.yaw % 360) + 360) % 360;
    if (Number.isFinite(state.pitch)) this._cam.pitch = clamp(state.pitch, -89, 89.5);
    if (Number.isFinite(state.tilt)) this._cam.tilt = state.tilt;
    this._drawMockCanvas();
    this.emit('camera', this.getCamera());
  }

  flyTo({ x, y, z, distance, yaw, pitch } = {}) {
    this.setCamera({
      x: Number.isFinite(x) ? x : this._cam.x,
      y: Number.isFinite(y) ? y : this._cam.y,
      z: Number.isFinite(z) ? z : this._cam.z,
      distance: Number.isFinite(distance) ? distance : Math.min(this._cam.distance, 240),
      yaw: Number.isFinite(yaw) ? yaw : this._cam.yaw,
      pitch: Number.isFinite(pitch) ? pitch : this._cam.pitch,
    });
  }

  setCameraMode(mode) {
    const normalized = mode === 'flat' ? 'flat' : mode === 'free' ? 'free' : 'perspective';
    const nextPitch = normalized === 'flat' ? 89.5 : normalized === 'free' ? 20 : 48;
    this.setCamera({ mode: normalized, pitch: nextPitch });
  }

  fitRegions() {
    this.setCamera({ x: -64, y: 72, z: 192, distance: 480, yaw: 0, pitch: 48, mode: 'perspective' });
  }

  zoomBy(delta) {
    const factor = delta > 0 ? 0.8 : 1.25;
    this.setCamera({ distance: this._cam.distance * factor });
  }

  getMarkerSets() {
    return this._markerSets.map(s => ({ ...s, markers: s.markers.map(m => ({ ...m })) }));
  }

  setMarkerSetVisible(setId, visible) {
    const s = this._markerSets.find(ms => ms.id === setId);
    if (s) s.visible = !!visible;
    this.emit('markers', this.getMarkerSets());
  }

  projectWorldToScreen(x, y, z) {
    const w = this.canvas?.clientWidth || window.innerWidth || 1280;
    const h = this.canvas?.clientHeight || window.innerHeight || 720;
    const dx = x - this._cam.x;
    const dz = z - this._cam.z;
    const dy = (y - this._cam.y) * 0.6;
    const rad = (-this._cam.yaw * Math.PI) / 180;
    const rx = dx * Math.cos(rad) - dz * Math.sin(rad);
    const rz = dx * Math.sin(rad) + dz * Math.cos(rad);
    const pitchFactor = this._cam.mode === 'flat' ? 1.0 : Math.sin((clamp(this._cam.pitch, 15, 89.5) * Math.PI) / 180);
    const scale = Math.min(w, h) / Math.max(80, this._cam.distance * 1.45);
    return {
      x: w / 2 + rx * scale,
      y: h / 2 + rz * scale * pitchFactor - dy * scale * (1 - pitchFactor * 0.65),
    };
  }

  pickAtScreen(clientX, clientY) {
    const rect = this.canvas?.getBoundingClientRect() || { left: 0, top: 0, width: window.innerWidth || 1280, height: window.innerHeight || 720 };
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    const scale = Math.min(rect.width, rect.height) / Math.max(80, this._cam.distance * 1.45);
    const pitchFactor = this._cam.mode === 'flat' ? 1.0 : Math.sin((clamp(this._cam.pitch, 15, 89.5) * Math.PI) / 180);
    const rx = (sx - rect.width / 2) / scale;
    const rz = (sy - rect.height / 2) / (scale * pitchFactor);
    const rad = (this._cam.yaw * Math.PI) / 180;
    const wx = Math.floor(this._cam.x + rx * Math.cos(rad) - rz * Math.sin(rad));
    const wz = Math.floor(this._cam.z + rx * Math.sin(rad) + rz * Math.cos(rad));
    const wy = 64 + Math.floor(Math.sin(wx * 0.02) * 8 + Math.cos(wz * 0.02) * 8);
    const biomes = ['minecraft:plains', 'minecraft:meadow', 'minecraft:birch_forest', 'minecraft:river'];
    const blocks = ['minecraft:grass_block', 'minecraft:stone', 'minecraft:oak_planks', 'minecraft:andesite'];
    const hash = Math.abs((wx >> 4) * 31 + (wz >> 4) * 17);
    return {
      x: wx,
      y: wy,
      z: wz,
      block: blocks[hash % blocks.length],
      biome: biomes[hash % biomes.length],
    };
  }

  getPlayers() {
    return this._players.map(p => ({ ...p, following: this._followingPlayer === p.id }));
  }

  followPlayer(playerId) {
    this._followingPlayer = this._followingPlayer === playerId ? null : playerId;
    const p = this._players.find(pl => pl.id === this._followingPlayer);
    if (p) this.flyTo({ x: p.x, y: p.y, z: p.z, distance: 120 });
    this.emit('players', this.getPlayers());
  }

  getRegions() {
    return this._regions.map(r => ({ ...r }));
  }

  getMetrics() {
    return { ...this._metrics };
  }

  async repackRegion(rx = -1, rz = 0) {
    const r = this._regions.find(reg => reg.rx === rx && reg.rz === rz) || this._regions[0];
    if (r) r.version = (r.version || 1) + 1;
    this._metrics.sseUpdates++;
    this.emit('regions', this.getRegions());
    this.emit('metrics', this.getMetrics());
    return { ok: true, rx: r?.rx ?? rx, rz: r?.rz ?? rz, version: r?.version ?? 2, packMs: 42 };
  }

  getCanvas() {
    return this.canvas;
  }

  destroy() {
    if (this._metricsTimer) clearInterval(this._metricsTimer);
    super.destroy();
  }
}
