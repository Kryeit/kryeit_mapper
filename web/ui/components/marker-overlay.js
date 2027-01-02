/* BlueMap-style Screen-Projected Marker Overlay & Detail Popup Card.
   Uses BlueMap's `assets/poi.svg` icon, hover labels, overlap culling, and
   supports extensible popup renderers & action buttons from marker providers. */

import { appUrl } from '../../base-url.js';

const POI_ICON_URL = new URL('../assets/poi.svg', import.meta.url).href;

function resolveIconUrl(rawIcon) {
  if (!rawIcon || rawIcon === 'assets/poi.svg' || rawIcon === '/assets/poi.svg') {
    return POI_ICON_URL;
  }
  if (/^(https?:|data:|blob:)/i.test(rawIcon)) {
    return rawIcon;
  }
  return appUrl(rawIcon);
}

function stripHtml(s) {
  return String(s || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/[&§][0-9a-fk-or]/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export class MarkerOverlay {
  constructor({ rootEl, engine, host }) {
    this.engine = engine;
    this.host = host;
    this.pinEls = new Map();
    this.selectedMarker = null;
    this.selectedSet = null;
    this._pendingFrame = false;
    this._showMarkers = true;

    this.layer = document.createElement('div');
    this.layer.className = 'bm-markers-layer';
    this.layer.dataset.bmRole = 'markers-layer';
    rootEl.appendChild(this.layer);

    /* ── BlueMap-style Detail Popup Card ── */
    this.card = document.createElement('div');
    this.card.className = 'bm-marker-popup-card hidden';
    this.card.dataset.bmRole = 'marker-popup';

    const head = document.createElement('div');
    head.className = 'bm-popup-head';
    const titleWrap = document.createElement('div');
    this.cardTitle = document.createElement('div');
    this.cardTitle.className = 'bm-popup-title';
    this.cardSub = document.createElement('div');
    this.cardSub.className = 'bm-popup-sub';
    titleWrap.append(this.cardTitle, this.cardSub);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'bm-popup-close';
    closeBtn.textContent = '×';
    closeBtn.setAttribute('aria-label', 'Close marker popup');
    closeBtn.addEventListener('click', () => this.selectMarker(null));
    head.append(titleWrap, closeBtn);

    this.cardBody = document.createElement('div');
    this.cardBody.className = 'bm-popup-body';

    this.cardActions = document.createElement('div');
    this.cardActions.className = 'bm-popup-actions';

    this.card.append(head, this.cardBody, this.cardActions);
    rootEl.appendChild(this.card);

    this._unsubs = [
      this.engine.on('camera', () => this.scheduleRender()),
      this.engine.on('markers', () => this.scheduleRender()),
      this.host.on('markers:changed', () => this.scheduleRender()),
      this.host.on('ui:selectMarker', ({ marker, set }) => this.selectMarker(marker, set)),
      this.host.on('settings:changed', ev => {
        if (ev.fullKey === 'markers.showMarkers') {
          this._showMarkers = !!ev.value;
          this.scheduleRender();
        }
      }),
    ];
    this._onResize = () => this.scheduleRender();
    window.addEventListener('resize', this._onResize);

    this.scheduleRender();
  }

  scheduleRender() {
    if (this._pendingFrame) return;
    this._pendingFrame = true;
    requestAnimationFrame(() => {
      this._pendingFrame = false;
      this.renderPins();
    });
  }

  renderPins() {
    if (!this._showMarkers) {
      for (const el of this.pinEls.values()) el.remove();
      this.pinEls.clear();
      return;
    }

    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    const cam = this.engine.getCamera();
    const sets = this.host.getAllMarkerSets();

    const candidates = [];
    for (const set of sets) {
      if (set.visible === false) continue;
      for (const m of set.markers || []) {
        if (!Number.isFinite(m.x) || !Number.isFinite(m.y) || !Number.isFinite(m.z)) continue;
        const sp = this.engine.projectWorldToScreen(m.x, m.y + 2, m.z);
        if (!sp || sp.x < -30 || sp.y < -30 || sp.x > vw + 30 || sp.y > vh + 30) continue;
        const dist = Math.hypot(m.x - cam.x, m.y - cam.y, m.z - cam.z);
        candidates.push({ marker: m, set, x: sp.x, y: sp.y, dist });
      }
    }

    candidates.sort((a, b) => {
      if (this.selectedMarker && a.marker.id === this.selectedMarker.id) return -1;
      if (this.selectedMarker && b.marker.id === this.selectedMarker.id) return 1;
      return a.dist - b.dist;
    });

    const placed = [];
    const used = new Set();
    const maxPins = 100;

    for (const item of candidates) {
      if (placed.length >= maxPins) break;
      const isSel = this.selectedMarker && item.marker.id === this.selectedMarker.id;
      const box = { x0: item.x - 14, y0: item.y - 26, x1: item.x + 14, y1: item.y + 4 };
      const overlaps = placed.some(b => box.x0 < b.x1 && b.x0 < box.x1 && box.y0 < b.y1 && b.y0 < box.y1);
      if (overlaps && !isSel) continue;
      placed.push(box);
      used.add(item.marker.id);

      let el = this.pinEls.get(item.marker.id);
      if (!el) {
        el = document.createElement('div');
        el.className = 'bm-marker-html';
        el.dataset.markerId = item.marker.id;

        const img = document.createElement('img');
        img.className = 'bm-marker-poi-icon';
        img.src = resolveIconUrl(item.marker.icon);
        img.alt = item.marker.label || 'Marker';

        const lbl = document.createElement('div');
        lbl.className = 'bm-marker-poi-label';
        lbl.textContent = item.marker.label || item.marker.id;

        el.append(img, lbl);
        el.addEventListener('click', e => {
          e.stopPropagation();
          this.selectMarker(item.marker, item.set);
          this.engine.focusMarker(item.marker);
        });
        this.pinEls.set(item.marker.id, el);
        this.layer.appendChild(el);
      }

      el.classList.toggle('selected', !!isSel);
      el.style.transform = `translate3d(${item.x.toFixed(1)}px, ${item.y.toFixed(1)}px, 0)`;
    }

    for (const [id, el] of this.pinEls) {
      if (!used.has(id)) {
        el.remove();
        this.pinEls.delete(id);
      }
    }
  }

  selectMarker(marker, set = null) {
    this.selectedMarker = marker || null;
    this.selectedSet = set || null;
    this.host.emit('marker:selected', { marker: this.selectedMarker, set: this.selectedSet });
    if (!marker) {
      this.card.classList.add('hidden');
      this.scheduleRender();
      return;
    }

    this.cardTitle.textContent = marker.label || marker.id;
    this.cardSub.textContent = set?.label || marker.setId || 'Marker';

    // Allow marker provider custom popup renderer
    this.cardBody.replaceChildren();
    let customRendered = false;
    const provider = set?.providerId ? this.host.getMarkerProvider(set.providerId) : null;
    if (provider && typeof provider.renderPopup === 'function') {
      const ok = this.host.runIsolated(
        provider.pluginId,
        `renderPopup:${provider.id}`,
        provider.renderPopup,
        marker,
        this.cardBody,
        this.host
      );
      if (ok !== false && this.cardBody.childNodes.length > 0) {
        customRendered = true;
      }
    }

    if (!customRendered) {
      const dl = document.createElement('dl');
      dl.className = 'bm-popup-kv';
      const addRow = (k, v) => {
        const dt = document.createElement('dt');
        dt.textContent = k;
        const dd = document.createElement('dd');
        dd.textContent = v;
        dl.append(dt, dd);
      };
      addRow('Coords', `${Math.floor(marker.x)}, ${Math.floor(marker.y)}, ${Math.floor(marker.z)}`);
      if (marker.detail) {
        const clean = stripHtml(marker.detail);
        if (clean) addRow('Detail', clean);
      }
      this.cardBody.appendChild(dl);
    }

    // Actions: Fly To + Copy /tp + extensible provider actions
    this.cardActions.replaceChildren();
    const flyBtn = document.createElement('button');
    flyBtn.type = 'button';
    flyBtn.className = 'bm-action-btn primary';
    flyBtn.textContent = 'Fly To';
    flyBtn.addEventListener('click', () => this.engine.focusMarker(marker));
    this.cardActions.appendChild(flyBtn);

    const tpBtn = document.createElement('button');
    tpBtn.type = 'button';
    tpBtn.className = 'bm-action-btn';
    tpBtn.textContent = 'Copy /tp';
    tpBtn.addEventListener('click', async () => {
      const cmd = `/tp ${Math.floor(marker.x)} ${Math.floor(marker.y)} ${Math.floor(marker.z)}`;
      try { await navigator.clipboard?.writeText(cmd); } catch (_e) {}
      this.host.notify(`Copied ${cmd}`, 'ok');
    });
    this.cardActions.appendChild(tpBtn);

    if (provider && typeof provider.getActions === 'function') {
      const extra = this.host.runIsolated(
        provider.pluginId,
        `markerActions:${provider.id}`,
        provider.getActions,
        marker,
        this.host
      );
      if (Array.isArray(extra)) {
        for (const act of extra) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'bm-action-btn';
          b.textContent = act.label || 'Action';
          b.addEventListener('click', () => {
            this.host.runIsolated(provider.pluginId, `markerActionRun:${act.label}`, act.run, marker, this.host);
          });
          this.cardActions.appendChild(b);
        }
      }
    }

    this.card.classList.remove('hidden');
    this.scheduleRender();
  }

  destroy() {
    for (const u of this._unsubs) u();
    window.removeEventListener('resize', this._onResize);
    this.layer.remove();
    this.card.remove();
  }
}
