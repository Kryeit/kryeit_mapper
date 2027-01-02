/* Kryeit Spectrum — Fly-In Video Preview Tour & Tour HUD
   Drives smooth cubic Hermite + log-distance camera flybys across Overworld landmarks
   from `preview-shots.json`, auto-starts under `/preview/` (or `?preview=1`) unless a
   deep-link hash is present, yields immediately to manual navigation, suppresses URL hash
   writes while active/paused, and embeds an inline Experimental Trains & Aeronautics toggle. */

import { BASE_PATH, appUrl } from './base-url.js';
import { parseBlueMapHash } from './ui/extensions/url-hash-sync.js';

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

export function isPreviewMode() {
  if (BASE_PATH.startsWith('/preview')) return true;
  if (typeof window !== 'undefined') {
    if (window.location.pathname.startsWith('/preview')) return true;
    const qs = new URLSearchParams(window.location.search);
    if (qs.get('preview') === '1' || qs.get('preview') === 'true') return true;
  }
  return false;
}

export function shouldAutoStartTour(initialHash = null) {
  if (!isPreviewMode()) return false;
  const hash = initialHash !== null
    ? String(initialHash)
    : (typeof window !== 'undefined' ? window.location.hash : '');
  if (hash && parseBlueMapHash(hash)) return false;
  return true;
}

function samePose(a, b) {
  if (!a || !b) return false;
  return (
    Math.abs(a.x - b.x) < 1e-2 &&
    Math.abs(a.y - b.y) < 1e-2 &&
    Math.abs(a.z - b.z) < 1e-2 &&
    Math.abs(a.distance - b.distance) < 1e-2
  );
}

function hermite(p0, m0, p1, m1, t) {
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    (2 * t3 - 3 * t2 + 1) * p0 +
    (t3 - 2 * t2 + t) * m0 +
    (-2 * t3 + 3 * t2) * p1 +
    (t3 - t2) * m1
  );
}

function smoothstep(u) {
  const t = clamp(u, 0, 1);
  return t * t * (3 - 2 * t);
}

function shortestYawDelta(fromDeg, toDeg) {
  return ((((toDeg - fromDeg) % 360) + 540) % 360) - 180;
}

function normalizeShot(raw) {
  const from = raw.from || {};
  const to = raw.to || from;
  const yaw0 = Number(from.yaw) || 0;
  const yaw1 = raw.orbit
    ? (Number(to.yaw) ?? yaw0)
    : yaw0 + shortestYawDelta(yaw0, Number(to.yaw) ?? yaw0);
  return {
    id: String(raw.id || 'shot'),
    title: String(raw.title || raw.id || 'Shot'),
    subtitle: String(raw.subtitle || ''),
    durationMs: Math.max(500, Number(raw.durationMs) || 6000),
    orbit: !!raw.orbit,
    from: {
      x: Number(from.x) || 0,
      y: Number(from.y) || 72,
      z: Number(from.z) || 0,
      distance: Math.max(12, Number(from.distance) || 340),
      yaw: yaw0,
      pitch: clamp(Number(from.pitch) || 30, 12, 89),
    },
    to: {
      x: Number(to.x) || 0,
      y: Number(to.y) || 72,
      z: Number(to.z) || 0,
      distance: Math.max(12, Number(to.distance) || 340),
      yaw: yaw1,
      pitch: clamp(Number(to.pitch) || 30, 12, 89),
    },
  };
}

function interpolateShot(shots, idx, rawU) {
  const shot = shots[idx];
  const prev = idx > 0 ? shots[idx - 1] : null;
  const next = idx + 1 < shots.length ? shots[idx + 1] : null;
  const linkPrev = prev && samePose(prev.to, shot.from);
  const linkNext = next && samePose(shot.to, next.from);

  const u = clamp(rawU, 0, 1);
  // Use eased u when cut-bounded, linear u when spline-linked to neighbor shots
  const t = (!linkPrev && !linkNext) ? smoothstep(u) : u;

  const sampleChannel = (key, transform = v => v) => {
    const p0 = transform(shot.from[key]);
    const p1 = transform(shot.to[key]);
    let m0 = 0;
    let m1 = 0;
    if (linkPrev) {
      const pp = transform(prev.from[key]);
      m0 = 0.5 * ((p1 - p0) + (p0 - pp) * (shot.durationMs / prev.durationMs));
    }
    if (linkNext) {
      const pn = transform(next.to[key]);
      m1 = 0.5 * ((p1 - p0) + (pn - p1) * (shot.durationMs / next.durationMs));
    }
    return hermite(p0, m0, p1, m1, t);
  };

  const logD = sampleChannel('distance', d => Math.log(Math.max(12, d)));
  const rawYaw = sampleChannel('yaw');
  const yaw = ((rawYaw % 360) + 360) % 360;

  return {
    x: sampleChannel('x'),
    y: sampleChannel('y'),
    z: sampleChannel('z'),
    distance: Math.exp(logD),
    yaw,
    pitch: clamp(sampleChannel('pitch'), 12, 89),
    mode: 'perspective',
  };
}

const NAV_KEY_CODES = new Set([
  'KeyW', 'KeyA', 'KeyS', 'KeyD',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'KeyQ', 'KeyE', 'PageUp', 'PageDown',
  'Delete', 'End', 'Insert', 'Home',
  'NumpadAdd', 'NumpadSubtract', 'Equal', 'Minus',
  'Space', 'ShiftLeft', 'ShiftRight',
]);

class PreviewTourController {
  constructor(ctx) {
    this.ctx = ctx;
    this.engine = ctx.engine;
    this.shots = [];
    this.shotIndex = 0;
    this.shotElapsedMs = 0;
    this.state = 'idle'; // 'idle' | 'playing' | 'paused'
    this.pendingAutoStart = false;
    this.userInterrupted = false;
    this.suppressingHash = false;
    this._raf = 0;
    this._lastTs = 0;
    this._loadedPromise = null;
    this._pointerDown = null;
    this._hud = null;

    this._mountHud();
    this._bindInputInterrupts();
    this._syncExperimentalUi();
  }

  _mountHud() {
    const root = document.querySelector('.bm-ui-root') || document.body;
    const hud = document.createElement('div');
    hud.className = 'kr-tour-hud hidden';
    hud.dataset.bmRole = 'preview-tour-hud';
    hud.setAttribute('role', 'region');
    hud.setAttribute('aria-label', 'Preview Tour Controls');

    const top = document.createElement('div');
    top.className = 'kr-tour-row';

    const meta = document.createElement('div');
    meta.className = 'kr-tour-meta';
    this._titleEl = document.createElement('div');
    this._titleEl.className = 'kr-tour-title';
    this._titleEl.dataset.tourRole = 'title';
    this._subEl = document.createElement('div');
    this._subEl.className = 'kr-tour-sub';
    this._subEl.dataset.tourRole = 'subtitle';
    meta.append(this._titleEl, this._subEl);

    const btns = document.createElement('div');
    btns.className = 'kr-tour-actions';
    const mkBtn = (action, text, title, extraCls = '') => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `kr-tour-btn ${extraCls}`.trim();
      b.dataset.tourAction = action;
      b.title = title;
      b.textContent = text;
      return b;
    };

    this._btnPrev = mkBtn('prev', 'Prev', 'Previous shot');
    this._btnToggle = mkBtn('toggle', 'Pause', 'Play / Pause tour', 'primary');
    this._btnNext = mkBtn('next', 'Next', 'Next shot');
    this._btnReplay = mkBtn('replay', 'Replay', 'Restart tour from beginning');
    this._btnExit = mkBtn('exit', 'Exit', 'Exit preview tour');

    this._btnPrev.addEventListener('click', () => this.prev());
    this._btnToggle.addEventListener('click', () => this.togglePlay());
    this._btnNext.addEventListener('click', () => this.next());
    this._btnReplay.addEventListener('click', () => this.replay());
    this._btnExit.addEventListener('click', () => this.exit());

    btns.append(this._btnPrev, this._btnToggle, this._btnNext, this._btnReplay, this._btnExit);

    const expBtn = document.createElement('button');
    expBtn.type = 'button';
    expBtn.className = 'kr-tour-exp';
    expBtn.dataset.tourAction = 'experimental';
    expBtn.setAttribute('role', 'switch');
    expBtn.setAttribute('aria-checked', 'true');
    expBtn.title = 'Toggle experimental trains and aeronautics';
    const expLabel = document.createElement('span');
    expLabel.className = 'kr-tour-exp-label';
    expLabel.textContent = 'Experimental: Trains & Aeronautics';
    const expSwitch = document.createElement('span');
    expSwitch.className = 'kr-tour-switch on';
    expBtn.append(expLabel, expSwitch);
    expBtn.addEventListener('click', () => {
      const cur = this.ctx.getSetting('experimental', 'trainsAndAeronautics') !== false;
      this.ctx.setSetting('experimental', 'trainsAndAeronautics', !cur);
    });
    this._btnExp = expBtn;
    this._expSwitch = expSwitch;

    top.append(meta, btns, expBtn);

    const progTrack = document.createElement('div');
    progTrack.className = 'kr-tour-progress';
    this._progFill = document.createElement('div');
    this._progFill.className = 'kr-tour-progress-fill';
    progTrack.appendChild(this._progFill);

    hud.append(top, progTrack);
    root.appendChild(hud);
    this._hud = hud;

    this._unsubExp = this.ctx.on('settings:changed', ev => {
      if (ev.fullKey === 'experimental.trainsAndAeronautics') {
        this._syncExperimentalUi();
      }
    });
  }

  _syncExperimentalUi() {
    const on = this.ctx.getSetting('experimental', 'trainsAndAeronautics') !== false;
    if (this._btnExp) this._btnExp.setAttribute('aria-checked', String(on));
    if (this._expSwitch) this._expSwitch.classList.toggle('on', on);
  }

  _bindInputInterrupts() {
    const canvas = this.engine.getCanvas?.() || document.getElementById('cv');
    if (!canvas) return;

    this._onPointerDown = e => {
      if (this.state === 'idle' && !this.pendingAutoStart) return;
      this._pointerDown = { x: e.clientX, y: e.clientY };
    };
    this._onPointerMove = e => {
      if (!this._pointerDown || (this.state === 'idle' && !this.pendingAutoStart)) return;
      if (Math.hypot(e.clientX - this._pointerDown.x, e.clientY - this._pointerDown.y) >= 4) {
        this._pointerDown = null;
        this._onUserNavigate();
      }
    };
    this._onPointerUp = () => {
      this._pointerDown = null;
    };
    this._onWheel = () => {
      if (this.state !== 'idle' || this.pendingAutoStart) this._onUserNavigate();
    };
    this._onKeyDown = e => {
      if (this.state === 'idle' && !this.pendingAutoStart) return;
      if (e.target && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
      if (NAV_KEY_CODES.has(e.code)) {
        this._onUserNavigate();
      }
    };

    canvas.addEventListener('pointerdown', this._onPointerDown, true);
    window.addEventListener('pointermove', this._onPointerMove);
    window.addEventListener('pointerup', this._onPointerUp);
    window.addEventListener('pointercancel', this._onPointerUp);
    canvas.addEventListener('wheel', this._onWheel, { passive: true, capture: true });
    window.addEventListener('keydown', this._onKeyDown, true);
  }

  setPendingAutoStart(on) {
    this.pendingAutoStart = !!on;
  }

  isSuppressingHash() {
    return this.pendingAutoStart || this.suppressingHash;
  }

  _onUserNavigate() {
    this.pendingAutoStart = false;
    this.userInterrupted = true;
    this.suppressingHash = false;
    if (this.state === 'playing') {
      this.pause(true);
    }
  }

  async ensureLoaded() {
    if (this.shots.length) return this.shots;
    if (!this._loadedPromise) {
      this._loadedPromise = fetch(appUrl('preview-shots.json'), { cache: 'no-store' })
        .then(r => {
          if (!r.ok) throw new Error(`HTTP ${r.status} loading preview-shots.json`);
          return r.json();
        })
        .then(data => {
          const list = Array.isArray(data?.shots) ? data.shots : [];
          this.shots = list.map(normalizeShot);
          return this.shots;
        })
        .catch(err => {
          this._loadedPromise = null;
          console.warn('[PreviewTour] failed loading shots:', err);
          return [];
        });
    }
    return this._loadedPromise;
  }

  async start(index = 0) {
    const shots = await this.ensureLoaded();
    this.pendingAutoStart = false;
    if (!shots.length) {
      this.suppressingHash = false;
      return false;
    }
    this.shotIndex = clamp(index, 0, shots.length - 1);
    this.shotElapsedMs = 0;
    this.state = 'playing';
    this.userInterrupted = false;
    this.suppressingHash = true;
    this._hud?.classList.remove('hidden');
    this._applyCurrentFrame();
    this._updateHud();
    this._scheduleFrame();
    return true;
  }

  replay() {
    return this.start(0);
  }

  pause(fromUserInput = false) {
    if (this.state === 'idle') return;
    this.state = 'paused';
    if (fromUserInput) this.suppressingHash = false;
    if (this._raf) {
      cancelAnimationFrame(this._raf);
      this._raf = 0;
    }
    this._updateHud();
  }

  resume() {
    if (!this.shots.length) return this.start(0);
    if (this.shotIndex >= this.shots.length - 1 && this.shotElapsedMs >= this.shots[this.shotIndex].durationMs) {
      return this.start(0);
    }
    this.state = 'playing';
    this.suppressingHash = true;
    this._hud?.classList.remove('hidden');
    this._updateHud();
    this._scheduleFrame();
  }

  togglePlay() {
    if (this.state === 'playing') this.pause(false);
    else this.resume();
  }

  prev() {
    if (!this.shots.length) return;
    const prevIdx = this.shotElapsedMs > 1200 ? this.shotIndex : Math.max(0, this.shotIndex - 1);
    this.shotIndex = prevIdx;
    this.shotElapsedMs = 0;
    this.suppressingHash = true;
    this._applyCurrentFrame();
    this._updateHud();
    if (this.state === 'idle') this.state = 'paused';
  }

  next() {
    if (!this.shots.length) return;
    this.shotIndex = Math.min(this.shots.length - 1, this.shotIndex + 1);
    this.shotElapsedMs = 0;
    this.suppressingHash = true;
    this._applyCurrentFrame();
    this._updateHud();
    if (this.state === 'idle') this.state = 'paused';
  }

  exit() {
    this.state = 'idle';
    this.pendingAutoStart = false;
    this.suppressingHash = false;
    if (this._raf) {
      cancelAnimationFrame(this._raf);
      this._raf = 0;
    }
    this._hud?.classList.add('hidden');
    this._updateHud();
  }

  _scheduleFrame() {
    if (this._raf) cancelAnimationFrame(this._raf);
    this._lastTs = performance.now();
    const step = ts => {
      if (this.state !== 'playing') {
        this._raf = 0;
        return;
      }
      const dt = Math.min(100, Math.max(0, ts - this._lastTs));
      this._lastTs = ts;
      this._advance(dt);
      if (this.state === 'playing') {
        this._raf = requestAnimationFrame(step);
      } else {
        this._raf = 0;
      }
    };
    this._raf = requestAnimationFrame(step);
  }

  _advance(dtMs) {
    if (!this.shots.length) return;
    this.shotElapsedMs += dtMs;
    let shot = this.shots[this.shotIndex];
    while (this.shotElapsedMs >= shot.durationMs) {
      if (this.shotIndex + 1 < this.shots.length) {
        this.shotElapsedMs -= shot.durationMs;
        this.shotIndex++;
        shot = this.shots[this.shotIndex];
      } else {
        this.shotElapsedMs = shot.durationMs;
        this._applyCurrentFrame();
        this.pause(false);
        return;
      }
    }
    this._applyCurrentFrame();
    this._updateHud();
  }

  _applyCurrentFrame() {
    if (!this.shots.length) return;
    const shot = this.shots[this.shotIndex];
    const u = clamp(this.shotElapsedMs / shot.durationMs, 0, 1);
    const cam = interpolateShot(this.shots, this.shotIndex, u);
    this.engine.setCamera(cam);
  }

  _updateHud() {
    if (!this._hud || !this.shots.length) return;
    const shot = this.shots[this.shotIndex];
    this._titleEl.textContent = `${this.shotIndex + 1} / ${this.shots.length} · ${shot.title}`;
    this._subEl.textContent = shot.subtitle || '';
    this._btnToggle.textContent = this.state === 'playing' ? 'Pause' : 'Play';
    this._btnPrev.disabled = this.shotIndex === 0 && this.shotElapsedMs <= 1200;
    this._btnNext.disabled = this.shotIndex >= this.shots.length - 1;

    const totalMs = this.shots.reduce((acc, s) => acc + s.durationMs, 0);
    let doneMs = 0;
    for (let i = 0; i < this.shotIndex; i++) doneMs += this.shots[i].durationMs;
    doneMs += Math.min(this.shotElapsedMs, shot.durationMs);
    const pct = totalMs > 0 ? clamp((doneMs / totalMs) * 100, 0, 100) : 0;
    this._progFill.style.width = `${pct.toFixed(2)}%`;
  }

  getStatus() {
    const shot = this.shots[this.shotIndex] || null;
    return {
      state: this.state,
      pendingAutoStart: this.pendingAutoStart,
      suppressingHash: this.isSuppressingHash(),
      shotIndex: this.shotIndex,
      shotCount: this.shots.length,
      shotId: shot?.id || null,
      shotTitle: shot?.title || null,
      shotElapsedMs: Math.round(this.shotElapsedMs),
      hudVisible: this._hud ? !this._hud.classList.contains('hidden') : false,
      experimentalEnabled: this.ctx.getSetting('experimental', 'trainsAndAeronautics') !== false,
    };
  }

  destroy() {
    this.exit();
    if (this._unsubExp) this._unsubExp();
    const canvas = this.engine.getCanvas?.() || document.getElementById('cv');
    if (canvas) {
      canvas.removeEventListener('pointerdown', this._onPointerDown, true);
      canvas.removeEventListener('wheel', this._onWheel, true);
    }
    window.removeEventListener('pointermove', this._onPointerMove);
    window.removeEventListener('pointerup', this._onPointerUp);
    window.removeEventListener('pointercancel', this._onPointerUp);
    window.removeEventListener('keydown', this._onKeyDown, true);
    this._hud?.remove();
  }
}

export const PreviewTourExtension = {
  id: 'kryeit.preview-tour',
  name: 'Preview Tour',
  version: '1.0.0',
  author: 'Kryeit Spectrum',
  description: 'Fly-in camera tour and experimental trains & aeronautics toggle.',

  setup(ctx) {
    const tour = new PreviewTourController(ctx);
    ctx.services.previewTour = tour;
    ctx.services.isTourSuppressingHash = () => tour.isSuppressingHash();
    if (typeof window !== 'undefined') {
      window.__PREVIEW_TOUR__ = tour;
    }

    ctx.registerControlBarItem({
      id: 'kryeit.replay-tour',
      order: 20,
      title: 'Replay Preview Tour',
      icon: 'play',
      onClick: () => {
        tour.replay();
      },
    });

    ctx.registerContextAction({
      id: 'kryeit.replay-tour',
      label: 'Replay Preview Tour',
      icon: 'play',
      group: 'nav',
      order: 60,
      run: () => {
        tour.replay();
      },
    });

    this.teardown = () => {
      if (typeof window !== 'undefined' && window.__PREVIEW_TOUR__ === tour) {
        delete window.__PREVIEW_TOUR__;
      }
      delete ctx.services.previewTour;
      delete ctx.services.isTourSuppressingHash;
      tour.destroy();
    };
  },
};
