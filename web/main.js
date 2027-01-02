/* Kryeit Map — Lightweight Main-Thread Coordinator
   Connects the zero-Three.js Spectrum WebGL2 worker renderer (`webgl-renderer.js`)
   to the extensible BlueMap-based UI shell (`ui/index.js`). */

import { appUrl } from './base-url.js';
import { TerrainRenderer } from './webgl-renderer.js';
import { SpectrumEngineAdapter, createKryeitMapUI } from './ui/index.js';
import { ClientAnalytics, createPrivacyExtension } from './analytics.js';
import { PreviewTourExtension, shouldAutoStartTour } from './preview-tour.js';

function parseSkyColor(sky) {
  if (Array.isArray(sky) && sky.length === 3) {
    return sky[0] > 1 || sky[1] > 1 || sky[2] > 1 ? sky.map(v => v / 255) : sky;
  }
  if (typeof sky === 'string' && /^#[0-9a-f]{6}$/i.test(sky.trim())) {
    const h = sky.trim();
    return [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255);
  }
  return [0.49, 0.67, 1.0];
}

class App {
  constructor() {
    this.initialUrlHash = window.location.hash;
    this.pendingAutoStart = shouldAutoStartTour(this.initialUrlHash);

    this.canvas = document.getElementById('cv');
    this.regions = [];
    this.markerSetsCount = 0;
    this.markerCount = 0;
    this.borderBounds = null;
    this.showBorder = true;
    this.sseConnected = false;
    this.sseUpdateCount = 0;
    this.lastSseEvent = null;
    this.lastHudUpdate = 0;

    this.renderer = new TerrainRenderer(this.canvas, {
      onStatus: st => this.onRendererStatus(st),
      onCoords: (pos, clicked) => this.onCoords(pos, clicked),
      onMove: () => this.onCameraMove(),
      onFrame: () => this.onFrameTick(),
      onAssetReady: () => this.syncDebug(),
      onTelemetrySample: sample => this.analytics?.recordTileSample(sample),
    });

    this.analytics = new ClientAnalytics({ renderer: this.renderer });

    this.adapter = new SpectrumEngineAdapter({
      renderer: this.renderer,
      app: this,
      canvas: this.canvas,
    });

    this.ui = createKryeitMapUI({
      engine: this.adapter,
      theme: 'dark',
      builtinExtensions: true,
      extensions: [PreviewTourExtension, createPrivacyExtension(this.analytics)],
    });

    const tour = this.ui?.host?.services?.previewTour;
    if (tour && this.pendingAutoStart) {
      tour.setPendingAutoStart(true);
    }

    this.init();
  }

  async init() {
    const fetchJson = async (url, fallback) => {
      try {
        const r = await fetch(url, { cache: 'no-store' });
        if (!r.ok) {
          this.analytics?.recordFetchError();
          return fallback;
        }
        return await r.json();
      } catch (_e) {
        this.analytics?.recordFetchError();
        return fallback;
      }
    };

    try {
      const [cfg, regions, markers, bodies] = await Promise.all([
        fetchJson(appUrl('api/config'), {}),
        fetchJson(appUrl('api/regions'), []),
        fetchJson(appUrl('api/markers'), {}),
        fetch(appUrl('api/bodies'), { cache: 'no-store' })
          .then(r => (r.ok ? r.json() : {}))
          .catch(() => ({})),
      ]);

      this.config = cfg;
      this.adapter.setConfig(cfg);
      this.regions = Array.isArray(regions) ? regions : [];
      const sky = parseSkyColor(cfg.skyColor);
      this.renderer.setSky(sky);
      this.renderer.setRegions(this.regions, { sky, cut: 0 });
      this.renderer.setBodies(bodies.bodies || []);
      this.adapter.setRegions(this.regions);

      const tour = this.ui?.host?.services?.previewTour;
      if (tour && this.pendingAutoStart && tour.pendingAutoStart) {
        const started = await tour.start(0);
        if (!started && (!this.initialUrlHash || !this.initialUrlHash.startsWith('#world:')) && !tour.userInterrupted) {
          this.frameInitialCamera();
        }
      } else if (!this.initialUrlHash || !this.initialUrlHash.startsWith('#world:')) {
        // Only apply default camera if URL hash didn't already position the camera
        if (!tour?.userInterrupted) {
          this.frameInitialCamera();
        }
      }
      this.applyMarkers(markers);
      this.connectSse();
      this.syncDebug();
    } catch (err) {
      this.ui?.host?.services?.previewTour?.setPendingAutoStart(false);
      this.analytics?.recordFetchError();
      this.adapter.setConfig({});
      console.error('[App] Init failed:', err);
      this.ui?.host?.notify?.(`Init failed: ${err.message}`, 'err');
    }
  }

  frameInitialCamera() {
    if (!this.regions.length) return;
    const hasPrimary = this.regions.some(r => r.rx === -1 && r.rz === 0);
    const hasSecondary = this.regions.some(r => r.rx === 0 && r.rz === 0);
    if (hasPrimary && hasSecondary) {
      this.renderer.setMode('map');
      Object.assign(this.renderer.cam, { x: -40, y: 72, z: 256, dist: 380, yaw: 0, pitch: 48 });
      this.renderer.moved();
    } else if (hasPrimary) {
      this.renderer.setMode('map');
      Object.assign(this.renderer.cam, { x: -256, y: 72, z: 256, dist: 340, yaw: 0, pitch: 48 });
      this.renderer.moved();
    } else {
      this.renderer.fit();
    }
    this.adapter.emit('camera', this.adapter.getCamera());
  }

  applyMarkers(raw) {
    let totalMarkers = 0;
    let setsCount = 0;
    let borderBounds = null;

    for (const [setId, setObj] of Object.entries(raw || {})) {
      if (!setObj || typeof setObj !== 'object') continue;
      setsCount++;
      const markers = setObj.markers || {};
      for (const m of Object.values(markers)) {
        if (!m || typeof m !== 'object') continue;
        totalMarkers++;
        if (setId === 'world-border' && Array.isArray(m.line) && m.line.length >= 2) {
          let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
          for (const pt of m.line) {
            if (Number.isFinite(pt.x) && Number.isFinite(pt.z)) {
              minX = Math.min(minX, pt.x);
              minZ = Math.min(minZ, pt.z);
              maxX = Math.max(maxX, pt.x);
              maxZ = Math.max(maxZ, pt.z);
            }
          }
          if (Number.isFinite(minX)) borderBounds = [minX, minZ, maxX, maxZ];
        }
      }
    }

    this.markerSetsCount = setsCount;
    this.markerCount = totalMarkers;
    // without one in the markers, the border that came with /api/claims stays
    if (borderBounds) {
      this.borderBounds = borderBounds;
      this.renderer.setBorder(borderBounds, this.showBorder);
    }
    this.adapter.setRawMarkers(raw);
    this.syncDebug();
  }

  connectSse() {
    if (this.es) this.es.close();
    const es = (this.es = new EventSource(appUrl('api/events')));
    es.onopen = () => {
      this.sseConnected = true;
      this.syncDebug();
    };
    es.onerror = () => {
      this.sseConnected = false;
      this.syncDebug();
    };
    es.addEventListener('region_updated', ev => {
      try {
        const data = JSON.parse(ev.data);
        this.sseUpdateCount++;
        this.lastSseEvent = data;
        const idx = this.regions.findIndex(r => r.rx === data.rx && r.rz === data.rz);
        if (idx >= 0) {
          this.regions[idx] = { ...this.regions[idx], version: data.version, updatedAtMs: data.updatedAtMs };
        } else {
          this.regions.push({
            rx: data.rx,
            rz: data.rz,
            key: `${data.rx}.${data.rz}`,
            version: data.version,
            updatedAtMs: data.updatedAtMs,
          });
        }
        this.renderer.updateRegion(data.rx, data.rz, data.version, data.updatedAtMs);
        this.adapter.setRegions(this.regions);
        this.syncDebug();
      } catch (_e) { /* ignore malformed event */ }
    });
    es.addEventListener('markers_updated', async () => {
      try {
        const markers = await fetch(appUrl('api/markers'), { cache: 'no-store' }).then(r => (r.ok ? r.json() : null));
        if (markers) this.applyMarkers(markers);
      } catch (_e) {}
    });
    es.addEventListener('heartbeat', () => {
      this.sseConnected = true;
    });
  }

  flyTo(x, y, z) {
    this.adapter.flyTo({ x, y, z });
    this.syncDebug();
  }

  async triggerRepack(rx, rz) {
    const target = Number.isFinite(rx) && Number.isFinite(rz)
      ? { rx, rz }
      : (this.regions[0] || { rx: -1, rz: 0 });
    const res = await fetch(appUrl(`api/repack?rx=${target.rx}&rz=${target.rz}`), { method: 'POST' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  }

  onRendererStatus(st) {
    if (st.lost) {
      this.ui?.host?.notify?.('WebGL2 context lost', 'err');
    }
  }

  onCoords(pos) {
    this.adapter.notifyHover(pos);
  }

  onCameraMove() {
    this.adapter.emit('camera', this.adapter.getCamera());
  }

  onFrameTick() {
    const now = performance.now();
    if (now - this.lastHudUpdate > 160) {
      this.lastHudUpdate = now;
      this.syncDebug(this.renderer.getStats());
    }
  }

  syncDebug(stats) {
    const s = stats || this.renderer.getStats();
    const visiblePins = document.querySelectorAll('.bm-marker-html').length;
    window.__SPECTRUM_DEBUG__ = {
      threeJsUsed: false,
      uiReady: !!window.KryeitMapUI,
      workerCount: s.workerCount,
      assetWorkerReady: s.assetWorkerReady,
      connectedTextures: s.connectedTextures,
      regionsTotal: s.regionsTotal,
      regionsReady: s.regionsReady,
      fineCellsReady: s.fineCellsReady,
      quadCount: s.quadCount,
      drawCalls: s.drawCalls,
      levels: s.levels,
      fps: s.fps,
      lastFrameMs: s.lastFrameMs,
      markerSets: this.markerSetsCount,
      markerCount: this.markerCount,
      visiblePins,
      borderLoaded: !!this.borderBounds,
      assetStats: s.assetStats,
      sseConnected: this.sseConnected,
      sseUpdateCount: this.sseUpdateCount,
      lastSseEvent: this.lastSseEvent,
      vramBytes: s.vramBytes,
      bodiesTotal: s.bodiesTotal,
      bodiesEnabled: s.bodiesEnabled,
      capabilities: this.config?.capabilities || null,
      tour: this.ui?.host?.services?.previewTour?.getStatus?.() || null,
      analytics: this.analytics?.getStatus?.() || null,
      camera: s.camera,
    };
  }
}

window.__SPECTRUM_APP__ = new App();
