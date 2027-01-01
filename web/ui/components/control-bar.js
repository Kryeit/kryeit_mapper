/* BlueMap-familiar Control Bar (Top-Left) + Zoom Buttons (Bottom-Right)
   Includes Menu button, Position X/Z jump input, Perspective / Flat / Free-Flight
   camera mode switches, live rotating Compass (click resets North), compact Zoom +/-,
   extension button slot, and HUD status widget strip. */

import { ICONS, resolveIcon } from '../icons.js';

function makeSvgBtn({ className = '', title = '', html = '', label = '', role = '', onClick }) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `svg-button ${className} ${label ? 'with-label' : ''}`.trim();
  btn.title = title;
  if (role) btn.dataset.bmRole = role;
  btn.setAttribute('aria-label', title || label);
  if (html) {
    const wrap = document.createElement('span');
    wrap.style.display = 'inline-flex';
    wrap.style.alignItems = 'center';
    wrap.innerHTML = html;
    btn.appendChild(wrap);
  }
  if (label) {
    const span = document.createElement('span');
    span.textContent = label;
    btn.appendChild(span);
  }
  if (onClick) btn.addEventListener('click', onClick);
  return btn;
}

export class ControlBar {
  constructor({ rootEl, engine, host, i18n, onToggleMenu }) {
    this.engine = engine;
    this.host = host;
    this.i18n = i18n;
    this.onToggleMenu = onToggleMenu;
    this._extButtons = new Map();
    this._widgetContainers = new Map();

    /* ── Top-left BlueMap Control Bar ── */
    this.el = document.createElement('div');
    this.el.className = 'control-bar';
    this.el.dataset.bmRole = 'control-bar';

    // Group 1: Menu button
    const menuGroup = document.createElement('div');
    menuGroup.className = 'cb-group';
    this.menuBtn = makeSvgBtn({
      className: 'menu-button',
      title: this.i18n.t('menu.tooltip'),
      html: ICONS.menu,
      role: 'menu-toggle',
      onClick: () => this.onToggleMenu && this.onToggleMenu(),
    });
    menuGroup.appendChild(this.menuBtn);

    // Group 2: Position X/Z jump input (BlueMap signature feature)
    this.posInput = document.createElement('div');
    this.posInput.className = 'pos-input thin-hide';
    this.inputX = this._createCoordInput('X', val => {
      const cam = this.engine.getCamera();
      this.engine.flyTo({ x: val, y: cam.y, z: cam.z });
    });
    this.inputZ = this._createCoordInput('Z', val => {
      const cam = this.engine.getCamera();
      this.engine.flyTo({ x: cam.x, y: cam.y, z: val });
    });
    this.posInput.append(this.inputX.wrap, this.inputZ.wrap);

    // Group 3: Camera Mode Switch (Perspective / Flat / Free-Flight)
    const modeGroup = document.createElement('div');
    modeGroup.className = 'cb-group controls-switch';
    this.btnPerspective = makeSvgBtn({
      title: this.i18n.t('controls.perspective.tooltip'),
      html: ICONS.perspective,
      role: 'mode-perspective',
      onClick: () => this.engine.setCameraMode('perspective'),
    });
    this.btnFlat = makeSvgBtn({
      title: this.i18n.t('controls.flatView.tooltip'),
      html: ICONS.flat,
      role: 'mode-flat',
      onClick: () => this.engine.setCameraMode('flat'),
    });
    this.btnFree = makeSvgBtn({
      title: this.i18n.t('controls.freeFlight.tooltip'),
      html: ICONS.free,
      role: 'mode-free',
      onClick: () => this.engine.setCameraMode('free'),
    });
    modeGroup.append(this.btnPerspective, this.btnFlat, this.btnFree);

    // Group 4: Compass + Top-Bar Zoom +/-
    const navGroup = document.createElement('div');
    navGroup.className = 'cb-group';
    this.compassBtn = makeSvgBtn({
      className: 'compass',
      title: this.i18n.t('compass.tooltip'),
      html: ICONS.compass,
      role: 'compass',
      onClick: () => this.engine.resetNorth(),
    });
    this.compassSvg = this.compassBtn.querySelector('svg');
    const topZoomIn = makeSvgBtn({
      className: 'thin-hide',
      title: 'Zoom In',
      html: ICONS.zoomIn,
      role: 'zoom-in',
      onClick: () => this.engine.zoomBy(1),
    });
    const topZoomOut = makeSvgBtn({
      className: 'thin-hide',
      title: 'Zoom Out',
      html: ICONS.zoomOut,
      role: 'zoom-out',
      onClick: () => this.engine.zoomBy(-1),
    });
    navGroup.append(this.compassBtn, topZoomIn, topZoomOut);

    // Group 5: Extension control bar slot
    this.extGroup = document.createElement('div');
    this.extGroup.className = 'cb-group';
    this.extGroup.dataset.bmRole = 'control-bar-extensions';

    // Right-aligned HUD status widgets strip
    this.statusBar = document.createElement('div');
    this.statusBar.className = 'status-widgets-bar thin-hide';
    this.statusBar.dataset.bmRole = 'status-widgets';

    const sp1 = document.createElement('div');
    sp1.className = 'space';
    const sp2 = document.createElement('div');
    sp2.className = 'space';
    const sp3 = document.createElement('div');
    sp3.className = 'space';
    const spExt = document.createElement('div');
    spExt.className = 'space';
    const greedy = document.createElement('div');
    greedy.className = 'space greedy';

    this.el.append(
      menuGroup,
      sp1,
      this.posInput,
      sp2,
      modeGroup,
      sp3,
      navGroup,
      spExt,
      this.extGroup,
      greedy,
      this.statusBar
    );
    rootEl.appendChild(this.el);

    /* ── Bottom-right BlueMap Zoom Buttons ── */
    this.zoomBox = document.createElement('div');
    this.zoomBox.className = 'zoom-buttons';
    this.zoomBox.dataset.bmRole = 'zoom-buttons';
    const zIn = makeSvgBtn({
      title: 'Zoom In',
      html: ICONS.zoomIn,
      onClick: () => this.engine.zoomBy(1),
    });
    const zOut = makeSvgBtn({
      title: 'Zoom Out',
      html: ICONS.zoomOut,
      onClick: () => this.engine.zoomBy(-1),
    });
    this.zoomBox.append(zIn, zOut);
    rootEl.appendChild(this.zoomBox);

    /* ── Subscriptions ── */
    this._unsubs = [
      this.engine.on('camera', cam => this.syncCamera(cam)),
      this.engine.on('metrics', () => this.updateStatusWidgets()),
      this.host.on('controlBar:changed', () => this.renderExtensions()),
      this.host.on('statusWidgets:changed', () => this.renderStatusWidgets()),
      this.host.on('settings:changed', ev => {
        if (ev.fullKey === 'controls.showZoomButtons') {
          this.zoomBox.classList.toggle('hidden', !ev.value);
        }
      }),
    ];

    this.renderExtensions();
    this.renderStatusWidgets();
    this.syncCamera(this.engine.getCamera());
  }

  _createCoordInput(axis, onCommit) {
    const wrap = document.createElement('label');
    wrap.className = 'number-input';
    const lbl = document.createElement('span');
    lbl.className = 'label';
    lbl.textContent = axis;
    const input = document.createElement('input');
    input.type = 'number';
    input.step = '1';
    input.setAttribute('aria-label', `${axis} coordinate`);
    input.addEventListener('change', () => {
      const v = Number(input.value);
      if (Number.isFinite(v)) onCommit(v);
    });
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        const v = Number(input.value);
        if (Number.isFinite(v)) onCommit(v);
        input.blur();
      }
    });
    wrap.append(lbl, input);
    return { wrap, input };
  }

  syncCamera(cam) {
    if (!cam) return;
    if (document.activeElement !== this.inputX.input) {
      this.inputX.input.value = String(Math.round(cam.x || 0));
    }
    if (document.activeElement !== this.inputZ.input) {
      this.inputZ.input.value = String(Math.round(cam.z || 0));
    }
    const mode = cam.mode || 'perspective';
    this.btnPerspective.classList.toggle('active', mode === 'perspective');
    this.btnFlat.classList.toggle('active', mode === 'flat');
    this.btnFree.classList.toggle('active', mode === 'free');

    // Rotate compass needle inversely to camera yaw so N points true north
    const yaw = Number.isFinite(cam.yaw) ? cam.yaw : 0;
    if (this.compassSvg) {
      this.compassSvg.style.transform = `rotate(${(-yaw).toFixed(1)}deg)`;
    }
    this.compassBtn.dataset.yaw = String(Math.round(yaw));
  }

  renderExtensions() {
    const items = this.host.getControlBarItems();
    const frag = document.createDocumentFragment();
    this._extButtons.clear();

    for (const item of items) {
      const btn = makeSvgBtn({
        className: item.active ? 'active' : '',
        title: item.title,
        html: item.icon ? resolveIcon(item.icon) : '',
        label: item.label || '',
        onClick: () => {
          this.host.runIsolated(item.pluginId, `controlBarClick:${item.id}`, item.onClick, this.host, btn);
        },
      });
      btn.dataset.extItemId = item.id;
      this._extButtons.set(item.id, { item, el: btn });
      frag.appendChild(btn);
    }
    this.extGroup.replaceChildren(frag);
    this.extGroup.style.display = items.length ? 'inline-flex' : 'none';
  }

  renderStatusWidgets() {
    const widgets = this.host.getStatusWidgets();
    const frag = document.createDocumentFragment();
    this._widgetContainers.clear();

    for (const w of widgets) {
      const chip = document.createElement('div');
      chip.className = 'status-widget-chip';
      chip.dataset.widgetId = w.id;
      if (typeof w.render === 'function') {
        this.host.runIsolated(w.pluginId, `widgetRender:${w.id}`, w.render, chip, this.host);
      }
      this._widgetContainers.set(w.id, { widget: w, el: chip });
      frag.appendChild(chip);
    }
    this.statusBar.replaceChildren(frag);
  }

  updateStatusWidgets() {
    for (const { widget, el } of this._widgetContainers.values()) {
      if (typeof widget.update === 'function') {
        this.host.runIsolated(widget.pluginId, `widgetUpdate:${widget.id}`, widget.update, el, this.host);
      }
    }
  }

  destroy() {
    for (const u of this._unsubs) u();
    this.el.remove();
    this.zoomBox.remove();
  }
}
