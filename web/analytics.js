/* Kryeit Spectrum — Privacy-Respecting Client Performance Telemetry Beacon
   Zero third-party SDKs, zero cookies, zero client/session/device IDs, zero raw User-Agent strings.
   Respects navigator.doNotTrack, window.doNotTrack, navigator.globalPrivacyControl, and
   the `privacy.analyticsEnabled` setting toggle. */

import { appUrl } from './base-url.js';

const MAX_BEACON_BYTES = 4096;
const MAX_SAMPLES = 64;
const FLUSH_INTERVAL_MS = 15000;

export function hasBrowserPrivacySignal() {
  try {
    const navDnt = String(navigator.doNotTrack ?? '').trim().toLowerCase();
    const winDnt = String(window.doNotTrack ?? '').trim().toLowerCase();
    const msDnt = String(navigator.msDoNotTrack ?? '').trim().toLowerCase();
    if (navDnt === '1' || navDnt === 'yes' || winDnt === '1' || msDnt === '1') {
      return true;
    }
    if (navigator.globalPrivacyControl === true) {
      return true;
    }
  } catch (_e) {}
  return false;
}

export function detectDeviceClass() {
  try {
    const uaData = navigator.userAgentData;
    const coarse = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
    const fine = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: fine)').matches;
    const minScreen = Math.min(window.screen?.width || window.innerWidth || 1280, window.screen?.height || window.innerHeight || 800);
    if (uaData?.mobile === true) return minScreen >= 700 ? 'tablet' : 'mobile';
    if (coarse && !fine) return minScreen >= 700 ? 'tablet' : 'mobile';
    if ((navigator.maxTouchPoints || 0) > 1 && !fine) return minScreen >= 700 ? 'tablet' : 'mobile';
  } catch (_e) {}
  return 'desktop';
}

export function detectBrowserFamily() {
  try {
    const brands = navigator.userAgentData?.brands;
    if (Array.isArray(brands) && brands.length) {
      const names = brands.map(b => String(b.brand || '').toLowerCase()).join(' ');
      if (names.includes('edge')) return 'edge';
      if (names.includes('chrom') || names.includes('google chrome') || names.includes('opera') || names.includes('brave')) return 'chrome';
    }
    const ua = String(navigator.userAgent || '').toLowerCase();
    if (ua.includes('edg/') || ua.includes('edga/') || ua.includes('edgios/')) return 'edge';
    if (ua.includes('firefox/') || ua.includes('fxios/')) return 'firefox';
    if (ua.includes('chrome/') || ua.includes('chromium/') || ua.includes('crios/')) return 'chrome';
    if (ua.includes('safari/')) return 'safari';
  } catch (_e) {}
  return 'other';
}

export function detectGpuVendor(gl) {
  if (!gl) return 'other';
  try {
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    const raw = dbg
      ? `${gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) || ''} ${gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || ''}`
      : `${gl.getParameter(gl.VENDOR) || ''} ${gl.getParameter(gl.RENDERER) || ''}`;
    const s = raw.toLowerCase();
    if (s.includes('swiftshader')) return 'swiftshader';
    if (s.includes('nvidia')) return 'nvidia';
    if (s.includes('amd') || s.includes('radeon') || s.includes('ati')) return 'amd';
    if (s.includes('intel')) return 'intel';
    if (s.includes('apple')) return 'apple';
  } catch (_e) {}
  return 'other';
}

export class ClientAnalytics {
  constructor({ renderer, host = null } = {}) {
    this.renderer = renderer;
    this.host = host;
    this.endpoint = appUrl('api/telemetry');
    this.deviceClass = detectDeviceClass();
    this.browserFamily = detectBrowserFamily();
    this.gpuVendor = detectGpuVendor(renderer?.gl);

    this._tileLoadMs = [];
    this._tileDecodeMs = [];
    this._extraFetchErrors = 0;
    this._lastRendererErrors = { webgl: 0, worker: 0, fetch: 0 };
    this._beaconsSent = 0;
    this._hiddenFlushed = false;
    this._timer = null;
    this._destroyed = false;

    this._onPageHide = () => {
      if (!this._hiddenFlushed) {
        this._hiddenFlushed = true;
        this.flush(true);
      }
    };
    this._onPageShow = () => {
      this._hiddenFlushed = false;
    };
    this._onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        if (!this._hiddenFlushed) {
          this._hiddenFlushed = true;
          this.flush(true);
        }
      } else {
        this._hiddenFlushed = false;
      }
    };
    window.addEventListener('pagehide', this._onPageHide);
    window.addEventListener('pageshow', this._onPageShow);
    document.addEventListener('visibilitychange', this._onVisibilityChange);

    this._timer = setInterval(() => {
      if (!document.hidden) {
        this._hiddenFlushed = false;
        this.flush(true);
      }
    }, FLUSH_INTERVAL_MS);
  }

  setHost(host) {
    this.host = host;
  }

  isTelemetryAllowed() {
    if (hasBrowserPrivacySignal()) return false;
    if (this.host) {
      const enabled = this.host.getSetting('privacy', 'analyticsEnabled');
      if (enabled === false) return false;
    }
    return true;
  }

  recordTileSample({ loadMs, decodeMs } = {}) {
    if (!this.isTelemetryAllowed()) return;
    if (Number.isFinite(loadMs) && loadMs >= 0 && loadMs <= 60000) {
      if (this._tileLoadMs.length < MAX_SAMPLES) {
        this._tileLoadMs.push(Number(loadMs.toFixed(2)));
      }
    }
    if (Number.isFinite(decodeMs) && decodeMs >= 0 && decodeMs <= 60000) {
      if (this._tileDecodeMs.length < MAX_SAMPLES) {
        this._tileDecodeMs.push(Number(decodeMs.toFixed(2)));
      }
    }
  }

  recordFetchError() {
    if (!this.isTelemetryAllowed()) return;
    this._extraFetchErrors++;
  }

  _consumeErrorDeltas() {
    const cur = this.renderer?.errorCounts || { webgl: 0, worker: 0, fetch: 0 };
    const deltas = {
      webgl: Math.max(0, (cur.webgl || 0) - this._lastRendererErrors.webgl),
      worker: Math.max(0, (cur.worker || 0) - this._lastRendererErrors.worker),
      fetch: Math.max(0, (cur.fetch || 0) - this._lastRendererErrors.fetch) + this._extraFetchErrors,
    };
    this._lastRendererErrors = {
      webgl: cur.webgl || 0,
      worker: cur.worker || 0,
      fetch: cur.fetch || 0,
    };
    this._extraFetchErrors = 0;
    return deltas;
  }

  buildPayload() {
    const stats = this.renderer?.getStats?.() || {};
    const errors = this._consumeErrorDeltas();
    const loadSamples = this._tileLoadMs.splice(0, MAX_SAMPLES);
    const decodeSamples = this._tileDecodeMs.splice(0, MAX_SAMPLES);

    const payload = {
      v: 1,
      deviceClass: this.deviceClass,
      browserFamily: this.browserFamily,
      gpuVendor: this.gpuVendor,
      fps: Number.isFinite(stats.fps) ? Number(stats.fps) : 0,
      frameTimeMs: Number.isFinite(stats.lastFrameMs) ? Number(stats.lastFrameMs) : 0,
      tileLoadMs: loadSamples,
      tileDecodeMs: decodeSamples,
      vramBytes: Number.isFinite(stats.vramBytes) ? stats.vramBytes : 0,
      errors,
    };

    const encoder = new TextEncoder();
    let json = JSON.stringify(payload);
    while (encoder.encode(json).length > MAX_BEACON_BYTES && (payload.tileLoadMs.length || payload.tileDecodeMs.length)) {
      if (payload.tileLoadMs.length >= payload.tileDecodeMs.length) {
        payload.tileLoadMs.length = Math.floor(payload.tileLoadMs.length / 2);
      } else {
        payload.tileDecodeMs.length = Math.floor(payload.tileDecodeMs.length / 2);
      }
      json = JSON.stringify(payload);
    }
    return { payload, json };
  }

  flush(useBeacon = true) {
    if (this._destroyed) return false;
    if (!this.isTelemetryAllowed()) {
      this._tileLoadMs.length = 0;
      this._tileDecodeMs.length = 0;
      this._consumeErrorDeltas();
      return false;
    }

    const { json } = this.buildPayload();
    if (new TextEncoder().encode(json).length > MAX_BEACON_BYTES) {
      return false;
    }

    try {
      if (useBeacon && typeof navigator.sendBeacon === 'function') {
        const ok = navigator.sendBeacon(this.endpoint, new Blob([json], { type: 'application/json' }));
        if (ok) {
          this._beaconsSent++;
          return true;
        }
      }
      fetch(this.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: json,
        keepalive: true,
        cache: 'no-store',
      }).catch(() => {});
      this._beaconsSent++;
      return true;
    } catch (_e) {
      return false;
    }
  }

  getStatus() {
    return {
      allowed: this.isTelemetryAllowed(),
      dntOrGpc: hasBrowserPrivacySignal(),
      deviceClass: this.deviceClass,
      browserFamily: this.browserFamily,
      gpuVendor: this.gpuVendor,
      beaconsSent: this._beaconsSent,
      bufferedLoadSamples: this._tileLoadMs.length,
      bufferedDecodeSamples: this._tileDecodeMs.length,
    };
  }

  destroy() {
    this._destroyed = true;
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    window.removeEventListener('pagehide', this._onPageHide);
    window.removeEventListener('pageshow', this._onPageShow);
    document.removeEventListener('visibilitychange', this._onVisibilityChange);
  }
}

export function createPrivacyExtension(analytics) {
  return {
    id: 'kryeit.privacy-analytics',
    name: 'Privacy & Telemetry',
    version: '1.0.0',
    author: 'Kryeit Spectrum',
    description: 'Anonymous-by-default WebGL2 performance telemetry with DNT/GPC and opt-out controls.',

    setup(ctx) {
      analytics.setHost(ctx.host);
      ctx.services.analytics = analytics;

      ctx.registerSetting('privacy', {
        id: 'analyticsEnabled',
        sectionTitle: 'Privacy',
        sectionOrder: 35,
        order: 10,
        label: 'Anonymous Performance Telemetry',
        type: 'toggle',
        defaultValue: true,
        persist: true,
        isDisabled: () => hasBrowserPrivacySignal(),
        getDisplayValue: val => (hasBrowserPrivacySignal() ? false : val !== false),
        notice: () =>
          hasBrowserPrivacySignal()
            ? 'Disabled automatically by your browser Do Not Track / Global Privacy Control setting.'
            : 'Anonymous WebGL2 performance metrics only (zero cookies, zero IPs, zero user IDs).',
      });
    },
  };
}
