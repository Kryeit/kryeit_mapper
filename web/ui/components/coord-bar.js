/* BlueMap-style Bottom Coordinate & Hover Readout Bar with Click-to-Copy. */

async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (_err) {}
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    return true;
  } catch (_err) {
    return false;
  }
}

export class CoordBar {
  constructor({ rootEl, engine, host, i18n }) {
    this.engine = engine;
    this.host = host;
    this.i18n = i18n;
    this._current = null;

    this.el = document.createElement('div');
    this.el.className = 'coord-bar';
    this.el.dataset.bmRole = 'coord-bar';
    this.el.title = this.i18n.t('blockTooltip.clipboard');

    this.xyzEl = document.createElement('span');
    this.xyzEl.className = 'coord-xyz';
    this.xyzEl.textContent = 'X 0 · Y 72 · Z 0';

    this.metaEl = document.createElement('span');
    this.metaEl.className = 'coord-meta';
    this.metaEl.hidden = true;

    this.el.append(this.xyzEl, this.metaEl);
    rootEl.appendChild(this.el);

    this.el.addEventListener('click', async () => {
      const c = this._current || this.engine.getCamera();
      const txt = `${Math.floor(c.x)} ${Math.floor(c.y)} ${Math.floor(c.z)}`;
      await copyText(txt);
      this.host.notify(`Copied coordinates: ${txt}`, 'ok');
    });

    this._unsubs = [
      this.engine.on('hover', hit => this._update(hit, true)),
      this.engine.on('camera', cam => {
        if (!this._hoverActive) this._update(cam, false);
      }),
    ];

    this._hoverActive = false;
    this._update(this.engine.getCamera(), false);
  }

  _update(pos, isHover) {
    if (!pos) {
      this._hoverActive = false;
      const cam = this.engine.getCamera();
      this._current = cam;
      this.xyzEl.textContent = `X ${Math.floor(cam.x)} · Y ${Math.floor(cam.y)} · Z ${Math.floor(cam.z)}`;
      this.metaEl.hidden = true;
      return;
    }
    this._hoverActive = isHover;
    this._current = pos;
    this.xyzEl.textContent = `X ${Math.floor(pos.x)} · Y ${Math.floor(pos.y)} · Z ${Math.floor(pos.z)}`;

    const parts = [];
    if (pos.block) parts.push(String(pos.block).replace(/^minecraft:/, ''));
    if (pos.biome) parts.push(String(pos.biome).replace(/^minecraft:/, ''));
    if (parts.length) {
      this.metaEl.textContent = parts.join(' · ');
      this.metaEl.hidden = false;
    } else {
      this.metaEl.hidden = true;
    }
  }

  destroy() {
    for (const u of this._unsubs) u();
    this.el.remove();
  }
}
