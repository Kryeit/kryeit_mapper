/* BlueMap-familiar Hierarchical Slide-Out Side Menu.
   Features breadcrumb navigation stack, animated back/close button,
   and built-in pages: Main, Maps, Markers (search/sort/toggles/drilldown),
   Players, Settings (typed persisted controls), Controls (auto-generated
   shortcuts + mouse/touch reference), Info (BlueMap MIT attribution,
   Kryeit Spectrum credit, loaded extensions, live metrics), plus dynamic
   plugin-registered menu pages. */

import { ICONS, resolveIcon } from '../icons.js';

function makeSimpleButton({ label, icon = null, hasSubmenu = false, active = false, badge = '', onClick }) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `simple-button ${active ? 'active' : ''}`.trim();

  if (icon) {
    const ic = document.createElement('span');
    ic.className = 'btn-icon';
    ic.innerHTML = resolveIcon(icon);
    btn.appendChild(ic);
  }
  const lbl = document.createElement('span');
  lbl.className = 'label';
  lbl.textContent = label;
  btn.appendChild(lbl);

  if (badge) {
    const b = document.createElement('span');
    b.className = 'badge';
    b.textContent = badge;
    btn.appendChild(b);
  }
  if (hasSubmenu) {
    const sub = document.createElement('span');
    sub.className = 'submenu-icon';
    sub.innerHTML = ICONS.submenu;
    btn.appendChild(sub);
  }
  if (onClick) btn.addEventListener('click', onClick);
  return btn;
}

function makeSwitchRow({ label, checked, disabled = false, onChange }) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `switch-button ${disabled ? 'disabled' : ''}`.trim();
  btn.setAttribute('role', 'switch');
  btn.setAttribute('aria-checked', String(!!checked));
  if (disabled) {
    btn.disabled = true;
    btn.setAttribute('aria-disabled', 'true');
  }

  const lbl = document.createElement('span');
  lbl.className = 'label';
  lbl.textContent = label;

  const sw = document.createElement('div');
  sw.className = `switch ${checked ? 'on' : ''}`.trim();

  btn.append(lbl, sw);
  btn.addEventListener('click', () => {
    if (btn.disabled) return;
    const next = !sw.classList.contains('on');
    sw.classList.toggle('on', next);
    btn.setAttribute('aria-checked', String(next));
    onChange(next);
  });
  return btn;
}

export class SideMenu {
  constructor({ rootEl, engine, host, i18n }) {
    this.engine = engine;
    this.host = host;
    this.i18n = i18n;
    this.isOpen = false;
    this.stack = [{ id: 'main', title: this.i18n.t('menu.title') }];
    this._markerQuery = '';
    this._markerSort = 'default';
    this._activeCustomUnmount = null;

    this.el = document.createElement('aside');
    this.el.className = 'side-menu closed';
    this.el.dataset.bmRole = 'side-menu';
    this.el.setAttribute('aria-label', 'Map Menu');

    // Back / Close button (BlueMap animated hamburger -> X -> back arrow)
    this.backBtn = document.createElement('button');
    this.backBtn.type = 'button';
    this.backBtn.className = 'svg-button menu-button close';
    this.backBtn.dataset.bmRole = 'menu-back';
    this.backBtn.title = 'Back / Close';
    this.backBtn.innerHTML = ICONS.menu;
    this.backBtn.addEventListener('click', () => this.goBack());

    // Full-close X button when deep in subpages
    this.fullCloseBtn = document.createElement('button');
    this.fullCloseBtn.type = 'button';
    this.fullCloseBtn.className = 'svg-button menu-button close full-close';
    this.fullCloseBtn.dataset.bmRole = 'menu-close';
    this.fullCloseBtn.title = 'Close Menu';
    this.fullCloseBtn.innerHTML = ICONS.menu;
    this.fullCloseBtn.hidden = true;
    this.fullCloseBtn.addEventListener('click', () => this.close());

    this.titleEl = document.createElement('div');
    this.titleEl.className = 'title';
    this.titleEl.dataset.bmRole = 'menu-title';

    this.contentEl = document.createElement('div');
    this.contentEl.className = 'content';
    this.contentEl.dataset.bmRole = 'menu-content';

    this.el.append(this.backBtn, this.fullCloseBtn, this.titleEl, this.contentEl);
    rootEl.appendChild(this.el);

    this._unsubs = [
      this.host.on('ui:openMenu', ({ pageId }) => this.open(pageId || 'main')),
      this.host.on('ui:closeMenu', () => this.close()),
      this.host.on('menuPages:changed', () => this.refreshIfOpen()),
      this.host.on('settings:schemaChanged', () => this.refreshIfOpen('settings')),
      this.host.on('settings:reset', () => this.refreshIfOpen('settings')),
      this.host.on('markers:changed', () => this.refreshIfOpen('markers')),
      this.host.on('shortcuts:changed', () => this.refreshIfOpen('controls')),
      this.host.on('extensions:changed', () => this.refreshIfOpen('info')),
      this.engine.on('markers', () => this.refreshIfOpen('markers')),
      this.engine.on('players', () => this.refreshIfOpen('players')),
      this.engine.on('map', () => this.refreshIfOpen('maps')),
      this.engine.on('metrics', () => this._updateInfoMetrics()),
    ];

    this.renderCurrentPage();
  }

  open(pageId = 'main') {
    this.isOpen = true;
    this.el.classList.remove('closed');
    if (pageId === 'main') {
      this.stack = [{ id: 'main', title: this.i18n.t('menu.title') }];
    } else if (this.currentPage().id !== pageId) {
      this.stack = [{ id: 'main', title: this.i18n.t('menu.title') }];
      this.pushPage(pageId);
      return;
    }
    this.renderCurrentPage();
  }

  close() {
    this._unmountCustom();
    this.isOpen = false;
    this.el.classList.add('closed');
  }

  toggle() {
    if (this.isOpen) this.close();
    else this.open('main');
  }

  currentPage() {
    return this.stack[this.stack.length - 1];
  }

  pushPage(id, params = null, title = null) {
    const custom = this.host.getMenuPage(id);
    const resolvedTitle = title || custom?.label || this._builtinTitle(id);
    this.stack.push({ id, title: resolvedTitle, params });
    this.renderCurrentPage();
  }

  goBack() {
    if (this.stack.length > 1) {
      this.stack.pop();
      this.renderCurrentPage();
    } else {
      this.close();
    }
  }

  refreshIfOpen(onlyPageId = null) {
    if (!this.isOpen) return;
    const cur = this.currentPage();
    if (onlyPageId && cur.id !== onlyPageId && !(onlyPageId === 'markers' && cur.id === 'marker-set')) {
      return;
    }
    this.renderCurrentPage();
  }

  _builtinTitle(id) {
    const map = {
      main: this.i18n.t('menu.title'),
      maps: this.i18n.t('maps.title'),
      markers: this.i18n.t('markers.title'),
      players: this.i18n.t('players.title'),
      settings: this.i18n.t('settings.title'),
      controls: this.i18n.t('controls.title'),
      info: this.i18n.t('info.title'),
    };
    return map[id] || id;
  }

  _unmountCustom() {
    if (this._activeCustomUnmount) {
      try { this._activeCustomUnmount(); } catch (_err) {}
      this._activeCustomUnmount = null;
    }
  }

  renderCurrentPage() {
    this._unmountCustom();
    const cur = this.currentPage();
    const depth = this.stack.length;

    this.titleEl.textContent = cur.title;
    this.backBtn.classList.toggle('back', depth > 1);
    this.fullCloseBtn.hidden = depth <= 1;
    this.contentEl.dataset.pageId = cur.id;
    this.contentEl.replaceChildren();

    switch (cur.id) {
      case 'main':
        this._renderMain();
        break;
      case 'maps':
        this._renderMaps();
        break;
      case 'markers':
        this._renderMarkers();
        break;
      case 'marker-set':
        this._renderMarkerSetDetail(cur.params?.setId);
        break;
      case 'players':
        this._renderPlayers();
        break;
      case 'settings':
        this._renderSettings();
        break;
      case 'controls':
        this._renderControls();
        break;
      case 'info':
        this._renderInfo();
        break;
      default:
        this._renderCustomPage(cur.id);
        break;
    }
  }

  _renderMain() {
    const frag = document.createDocumentFragment();

    const maps = this.engine.getMaps();
    const markerSets = this.host.getAllMarkerSets();
    const markerCount = markerSets.reduce((sum, s) => sum + (s.markers?.length || 0), 0);
    const players = this.engine.getPlayers();

    const bMaps = makeSimpleButton({
      label: this.i18n.t('maps.button'),
      icon: 'maps',
      badge: String(maps.length),
      hasSubmenu: true,
      onClick: () => this.pushPage('maps'),
    });
    bMaps.dataset.navPage = 'maps';

    const bMarkers = makeSimpleButton({
      label: this.i18n.t('markers.button'),
      icon: 'markers',
      badge: String(markerCount),
      hasSubmenu: true,
      onClick: () => this.pushPage('markers'),
    });
    bMarkers.dataset.navPage = 'markers';

    const bPlayers = makeSimpleButton({
      label: this.i18n.t('players.button'),
      icon: 'players',
      badge: String(players.length),
      hasSubmenu: true,
      onClick: () => this.pushPage('players'),
    });
    bPlayers.dataset.navPage = 'players';

    frag.append(bMaps, bMarkers, bPlayers);

    // Top-level plugin menu pages
    const pluginPages = this.host.getMenuPages('main');
    if (pluginPages.length) {
      frag.appendChild(document.createElement('hr'));
      for (const page of pluginPages) {
        const badge = typeof page.badge === 'function'
          ? this.host.runIsolated(page.pluginId, `pageBadge:${page.id}`, page.badge, this.host) || ''
          : (page.badge || '');
        const btn = makeSimpleButton({
          label: page.label,
          icon: page.icon || 'pipeline',
          badge: String(badge),
          hasSubmenu: true,
          onClick: () => this.pushPage(page.id, null, page.label),
        });
        btn.dataset.navPage = page.id;
        frag.appendChild(btn);
      }
    }

    frag.appendChild(document.createElement('hr'));

    const bSettings = makeSimpleButton({
      label: this.i18n.t('settings.button'),
      icon: 'settings',
      hasSubmenu: true,
      onClick: () => this.pushPage('settings'),
    });
    bSettings.dataset.navPage = 'settings';

    const bControls = makeSimpleButton({
      label: this.i18n.t('controls.button'),
      icon: 'perspective',
      hasSubmenu: true,
      onClick: () => this.pushPage('controls'),
    });
    bControls.dataset.navPage = 'controls';

    const bInfo = makeSimpleButton({
      label: this.i18n.t('info.button'),
      icon: 'info',
      hasSubmenu: true,
      onClick: () => this.pushPage('info'),
    });
    bInfo.dataset.navPage = 'info';

    frag.append(bSettings, bControls, bInfo, document.createElement('hr'));

    frag.appendChild(
      makeSimpleButton({
        label: this.i18n.t('resetCamera.button'),
        icon: 'compass',
        onClick: () => {
          this.engine.fitRegions();
          this.host.notify('Camera reset to loaded regions', 'info');
        },
      })
    );

    frag.appendChild(
      makeSimpleButton({
        label: this.i18n.t('goFullscreen.button'),
        icon: 'flat',
        onClick: () => {
          if (!document.fullscreenElement) {
            document.documentElement.requestFullscreen?.().catch(() => {});
          } else {
            document.exitFullscreen?.().catch(() => {});
          }
        },
      })
    );

    this.contentEl.appendChild(frag);
  }

  _renderMaps() {
    const maps = this.engine.getMaps();
    const activeId = this.engine.getActiveMap();
    const frag = document.createDocumentFragment();

    for (const m of maps) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `map-button ${m.id === activeId ? 'selected' : ''}`.trim();
      btn.dataset.mapId = m.id;

      const dot = document.createElement('span');
      dot.className = 'sky';
      dot.style.backgroundColor = m.skyColor || '#7dabff';

      const name = document.createElement('span');
      name.textContent = m.name || m.id;

      const idSpan = document.createElement('span');
      idSpan.className = 'id';
      idSpan.textContent = m.id;

      btn.append(dot, name, idSpan);
      btn.addEventListener('click', () => {
        this.engine.setActiveMap(m.id);
        this.renderCurrentPage();
      });
      frag.appendChild(btn);
    }

    this.contentEl.appendChild(frag);
  }

  _renderMarkers() {
    const frag = document.createDocumentFragment();

    // Search input
    const search = document.createElement('input');
    search.type = 'search';
    search.className = 'text-input';
    search.dataset.bmRole = 'marker-search';
    search.placeholder = this.i18n.t('markers.searchPlaceholder');
    search.value = this._markerQuery;
    frag.appendChild(search);

    // BlueMap Sort ChoiceBox
    const choiceBox = document.createElement('div');
    choiceBox.className = 'choice-box';
    const cTitle = document.createElement('div');
    cTitle.className = 'title';
    cTitle.textContent = this.i18n.t('markers.sort.title');
    const choices = document.createElement('div');
    choices.className = 'choices';
    for (const key of ['default', 'label', 'distance']) {
      const ch = document.createElement('button');
      ch.type = 'button';
      ch.className = `choice ${this._markerSort === key ? 'selected' : ''}`.trim();
      ch.textContent = this.i18n.t(`markers.sort.by.${key}`);
      ch.addEventListener('click', () => {
        this._markerSort = key;
        this.renderCurrentPage();
      });
      choices.appendChild(ch);
    }
    choiceBox.append(cTitle, choices);
    frag.appendChild(choiceBox);

    const listWrap = document.createElement('div');
    listWrap.dataset.bmRole = 'marker-sets-list';
    frag.appendChild(listWrap);

    const renderList = () => {
      const q = this._markerQuery.trim().toLowerCase();
      const sets = this.host.getAllMarkerSets();
      const cam = this.engine.getCamera();
      const inner = document.createDocumentFragment();

      if (q) {
        // Flat filtered search across all marker sets
        const matches = [];
        for (const s of sets) {
          for (const m of s.markers || []) {
            const hay = `${m.label || ''} ${m.detail || ''} ${s.label || ''}`.toLowerCase();
            if (hay.includes(q)) matches.push({ m, s });
          }
        }
        this._sortMarkers(matches, cam);
        if (!matches.length) {
          const empty = document.createElement('p');
          empty.style.color = 'var(--theme-fg-light)';
          empty.textContent = this.i18n.t('markers.empty');
          inner.appendChild(empty);
        } else {
          for (const { m, s } of matches) {
            inner.appendChild(this._makeMarkerItemRow(m, s));
          }
        }
      } else {
        // BlueMap marker-set cards with toggle switch + drilldown arrow
        for (const s of sets) {
          const row = document.createElement('div');
          row.className = 'marker-set';
          row.dataset.markerSetId = s.id;

          const info = document.createElement('div');
          info.className = 'info';

          const swHead = document.createElement('div');
          swHead.className = 'marker-set-switch';
          const lbl = document.createElement('span');
          lbl.className = 'label';
          lbl.textContent = s.label || s.id;
          const sw = document.createElement('div');
          sw.className = `switch ${s.visible !== false ? 'on' : ''}`.trim();
          swHead.append(lbl, sw);

          const stats = document.createElement('div');
          stats.className = 'stats';
          const count = s.markers?.length || 0;
          stats.textContent = `${count} ${this.i18n.t('markers.marker', null, count)}`;

          info.append(swHead, stats);
          info.addEventListener('click', () => {
            const next = !(s.visible !== false);
            this.host.setMarkerSetVisible(s.id, next);
            renderList();
          });

          const openBtn = document.createElement('button');
          openBtn.type = 'button';
          openBtn.className = 'open-menu-button active';
          openBtn.title = `Open ${s.label || s.id}`;
          openBtn.innerHTML = ICONS.submenu;
          openBtn.addEventListener('click', () => {
            this.pushPage('marker-set', { setId: s.id }, s.label || s.id);
          });

          row.append(info, openBtn);
          inner.appendChild(row);
        }
      }

      listWrap.replaceChildren(inner);
    };

    search.addEventListener('input', () => {
      this._markerQuery = search.value;
      renderList();
    });

    this.contentEl.appendChild(frag);
    renderList();
  }

  _renderMarkerSetDetail(setId) {
    const sets = this.host.getAllMarkerSets();
    const set = sets.find(s => s.id === setId);
    if (!set) {
      const p = document.createElement('p');
      p.textContent = 'Marker set not found.';
      this.contentEl.appendChild(p);
      return;
    }

    const frag = document.createDocumentFragment();
    frag.appendChild(
      makeSwitchRow({
        label: `Show ${set.label || set.id}`,
        checked: set.visible !== false,
        onChange: on => this.host.setMarkerSetVisible(set.id, on),
      })
    );
    frag.appendChild(document.createElement('hr'));

    const cam = this.engine.getCamera();
    const items = (set.markers || []).map(m => ({ m, s: set }));
    this._sortMarkers(items, cam);

    for (const { m, s } of items) {
      frag.appendChild(this._makeMarkerItemRow(m, s));
    }
    this.contentEl.appendChild(frag);
  }

  _sortMarkers(list, cam) {
    if (this._markerSort === 'label') {
      list.sort((a, b) => (a.m.label || '').localeCompare(b.m.label || ''));
    } else if (this._markerSort === 'distance') {
      const dist = m => Math.hypot((m.x || 0) - cam.x, (m.z || 0) - cam.z);
      list.sort((a, b) => dist(a.m) - dist(b.m));
    }
  }

  _makeMarkerItemRow(marker, set) {
    const row = document.createElement('div');
    row.className = `marker-item ${set?.visible === false ? 'marker-hidden' : ''}`.trim();
    row.dataset.markerId = marker.id;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'marker-button';

    const info = document.createElement('div');
    info.className = 'info';
    const lbl = document.createElement('div');
    lbl.className = 'label';
    lbl.textContent = marker.label || marker.id;

    const stats = document.createElement('div');
    stats.className = 'stats';
    stats.textContent = `(${Math.floor(marker.x)} | ${Math.floor(marker.y)} | ${Math.floor(marker.z)})`;

    info.append(lbl, stats);
    btn.appendChild(info);
    btn.addEventListener('click', () => {
      this.engine.focusMarker(marker);
      this.host.emit('ui:selectMarker', { marker, set });
    });

    row.appendChild(btn);
    return row;
  }

  _renderPlayers() {
    const players = this.engine.getPlayers();
    const frag = document.createDocumentFragment();

    if (!players.length) {
      const p = document.createElement('p');
      p.style.color = 'var(--theme-fg-light)';
      p.textContent = this.i18n.t('players.empty');
      frag.appendChild(p);
    } else {
      for (const pl of players) {
        const row = document.createElement('div');
        row.className = 'marker-item';

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'marker-button';
        const info = document.createElement('div');
        info.className = 'info';
        const lbl = document.createElement('div');
        lbl.className = 'label';
        lbl.textContent = pl.name || pl.id;
        const stats = document.createElement('div');
        stats.className = 'stats';
        stats.textContent = `(${Math.floor(pl.x)} | ${Math.floor(pl.y)} | ${Math.floor(pl.z)})`;
        info.append(lbl, stats);
        btn.appendChild(info);
        btn.addEventListener('click', () => this.engine.flyTo({ x: pl.x, y: pl.y, z: pl.z, distance: 120 }));

        const followBtn = document.createElement('button');
        followBtn.type = 'button';
        followBtn.className = `follow-player-button ${pl.following ? 'active' : ''}`.trim();
        followBtn.title = this.i18n.t('markers.followPlayerTitle');
        followBtn.innerHTML = ICONS.target;
        followBtn.addEventListener('click', () => this.engine.followPlayer(pl.id));

        row.append(btn, followBtn);
        frag.appendChild(row);
      }
    }

    this.contentEl.appendChild(frag);
  }

  _renderSettings() {
    const sections = this.host.getSettingSections();
    const frag = document.createDocumentFragment();

    for (const sec of sections) {
      const group = document.createElement('div');
      group.className = 'group';
      group.dataset.settingSection = sec.id;

      const title = document.createElement('div');
      title.className = 'title';
      title.textContent = sec.title;
      group.appendChild(title);

      for (const item of sec.items) {
        const val = this.host.getSetting(sec.id, item.id);
        const isDisabled = typeof item.isDisabled === 'function' ? !!item.isDisabled(this.host) : !!item.disabled;
        const effectiveChecked = typeof item.getDisplayValue === 'function'
          ? !!item.getDisplayValue(val, this.host)
          : !!val;
        if (item.type === 'toggle') {
          const row = makeSwitchRow({
            label: item.label,
            checked: effectiveChecked,
            disabled: isDisabled,
            onChange: next => this.host.setSetting(sec.id, item.id, next),
          });
          row.dataset.settingKey = item.fullKey;
          group.appendChild(row);
        } else if (item.type === 'slider') {
          const wrap = document.createElement('div');
          wrap.className = 'slider';
          wrap.dataset.settingKey = item.fullKey;

          const head = document.createElement('div');
          head.className = 'label';
          const nameSpan = document.createElement('span');
          nameSpan.textContent = item.label;
          const valSpan = document.createElement('span');
          valSpan.className = 'value';
          const fmt = v => `${v}${item.unit || ''}`;
          valSpan.textContent = fmt(val ?? item.defaultValue);
          head.append(nameSpan, valSpan);

          const labelWrap = document.createElement('label');
          const input = document.createElement('input');
          input.type = 'range';
          input.min = String(item.min ?? 0);
          input.max = String(item.max ?? 100);
          input.step = String(item.step ?? 1);
          input.value = String(val ?? item.defaultValue ?? 0);
          input.addEventListener('input', () => {
            const num = Number(input.value);
            valSpan.textContent = fmt(num);
            this.host.setSetting(sec.id, item.id, num);
          });
          labelWrap.appendChild(input);

          wrap.append(head, labelWrap);
          group.appendChild(wrap);
        } else if (item.type === 'select') {
          const row = document.createElement('label');
          row.className = 'select-row';
          row.dataset.settingKey = item.fullKey;

          const nameSpan = document.createElement('span');
          nameSpan.textContent = item.label;
          const sel = document.createElement('select');
          for (const opt of item.options || []) {
            const o = document.createElement('option');
            o.value = String(opt.value);
            o.textContent = opt.label;
            if (String(val) === String(opt.value)) o.selected = true;
            sel.appendChild(o);
          }
          sel.addEventListener('change', () => {
            this.host.setSetting(sec.id, item.id, sel.value);
          });
          row.append(nameSpan, sel);
          group.appendChild(row);
        } else if (item.type === 'button') {
          const btn = makeSimpleButton({
            label: item.buttonLabel || item.label,
            onClick: () => {
              if (typeof item.onClick === 'function') {
                this.host.runIsolated(item.pluginId, `settingButton:${item.fullKey}`, item.onClick, this.host);
              }
            },
          });
          btn.dataset.settingKey = item.fullKey;
          group.appendChild(btn);
        }
        const noticeText = typeof item.notice === 'function' ? item.notice(this.host) : item.notice;
        if (noticeText) {
          const note = document.createElement('div');
          note.className = 'setting-notice';
          note.dataset.settingNotice = item.fullKey;
          note.textContent = noticeText;
          group.appendChild(note);
        }
      }

      frag.appendChild(group);
    }

    frag.appendChild(document.createElement('hr'));
    const resetBtn = makeSimpleButton({
      label: this.i18n.t('resetAllSettings.button'),
      onClick: () => {
        this.host.resetAllSettings();
        this.renderCurrentPage();
      },
    });
    resetBtn.dataset.bmRole = 'reset-settings';
    frag.appendChild(resetBtn);

    this.contentEl.appendChild(frag);
  }

  _renderControls() {
    const wrap = document.createElement('div');
    wrap.className = 'info-content';

    wrap.innerHTML = `
      <h2>Mouse Controls</h2>
      <table>
        <tr><th>Move / Pan</th><td><kbd>left-click</kbd> + drag</td></tr>
        <tr><th>Zoom</th><td><kbd>mousewheel</kbd> (scroll) or <kbd>double-click</kbd></td></tr>
        <tr><th>Rotate / Tilt</th><td><kbd>right-click</kbd> + drag, <kbd>middle-click</kbd> + drag, or <kbd>Alt</kbd> + <kbd>left-click</kbd> + drag</td></tr>
        <tr><th>Context Menu</th><td>stationary <kbd>right-click</kbd> on terrain</td></tr>
      </table>
      <h2>Keyboard Controls</h2>
      <table>
        <tr><th>Move / Pan</th><td><kbd>WASD</kbd> / <kbd>Arrow Keys</kbd></td></tr>
        <tr><th>Zoom</th><td>Numpad <kbd>+</kbd>/<kbd>-</kbd>, <kbd>Ins</kbd>/<kbd>Home</kbd>, or <kbd>=</kbd>/<kbd>-</kbd></td></tr>
        <tr><th>Rotate / Tilt</th><td><kbd>Left-Alt</kbd> + <kbd>WASD</kbd>/<kbd>Arrows</kbd>, <kbd>Delete</kbd>/<kbd>End</kbd>/<kbd>PageUp</kbd>/<kbd>PageDown</kbd>, or <kbd>Q</kbd>/<kbd>E</kbd></td></tr>
        <tr><th>Free-Flight</th><td><kbd>WASD</kbd>/<kbd>Arrows</kbd> fly, <kbd>Space</kbd>/<kbd>Shift</kbd> up/down, <kbd>Scroll</kbd> speed, click pointer-lock (<kbd>Esc</kbd> release)</td></tr>
      </table>
      <h2>Touch Controls</h2>
      <table>
        <tr><th>Move / Pan</th><td>1-finger touch + drag</td></tr>
        <tr><th>Zoom</th><td>2-finger pinch or 1-finger double-tap</td></tr>
        <tr><th>Rotate / Tilt</th><td>2-finger twist / parallel vertical drag</td></tr>
        <tr><th>Context Menu</th><td>1-finger long-press</td></tr>
      </table>
    `;

    const shortcuts = this.host.getShortcuts();
    const h2 = document.createElement('h2');
    h2.textContent = 'Registered Shortcuts';
    const tbl = document.createElement('table');
    tbl.dataset.bmRole = 'shortcuts-table';

    for (const sc of shortcuts) {
      const tr = document.createElement('tr');
      const th = document.createElement('th');
      const kbd = document.createElement('kbd');
      kbd.textContent = sc.display || sc.combo;
      th.appendChild(kbd);
      const td = document.createElement('td');
      td.textContent = sc.description;
      tr.append(th, td);
      tbl.appendChild(tr);
    }

    wrap.append(h2, tbl);
    this.contentEl.appendChild(wrap);
  }

  _renderInfo() {
    const wrap = document.createElement('div');
    wrap.className = 'info-content';
    wrap.dataset.bmRole = 'info-page';

    const metrics = this.engine.getMetrics();
    const exts = this.host.getExtensions();

    wrap.innerHTML = `
      <h2>Kryeit Spectrum 3D Map</h2>
      <p>Zero-bundler native WebGL2 Overworld map viewer with an extensible BlueMap-compatible UI layer.</p>

      <h2>Engine Metrics</h2>
      <table data-bm-role="info-metrics">
        <tr><th>FPS</th><td data-metric="fps">${metrics.fps ?? 0}</td></tr>
        <tr><th>Quads / Calls</th><td data-metric="quads">${(metrics.quads ?? 0).toLocaleString()} / ${metrics.drawCalls ?? 0}</td></tr>
        <tr><th>Regions</th><td data-metric="regions">${metrics.regionsLoaded ?? 0} / ${metrics.regionsTotal ?? 0}</td></tr>
        <tr><th>SSE Live</th><td data-metric="sse">${metrics.sseConnected ? 'Connected' : 'Offline'}</td></tr>
      </table>

      <h2>Loaded Extensions (${exts.length})</h2>
      <div data-bm-role="info-extensions"></div>

      <h2>Attribution &amp; License</h2>
      <p>
        UI layout, CSS design system, iconography, localization keys, and URL hash format are directly based on
        <a href="https://bluecolo.red/bluemap" target="_blank" rel="noopener noreferrer">BlueMap</a> (v5.7) by
        <strong>BlueColored</strong>, licensed under the <strong>MIT License</strong>.
      </p>
      <p>
        Uses the <em>Quicksand</em> typeface (SIL OFL 1.1). Custom WebGL2 terrain engine &amp; plugin host by
        <strong>Kryeit Spectrum</strong>. See <code>web/ui/ATTRIBUTION.md</code> for the complete MIT License text.
      </p>
      <p class="info-footer">Kryeit Spectrum &middot; BlueMap MIT UI</p>
    `;

    const extList = wrap.querySelector('[data-bm-role="info-extensions"]');
    if (!exts.length) {
      const p = document.createElement('p');
      p.textContent = 'No extensions loaded.';
      extList.appendChild(p);
    } else {
      for (const ex of exts) {
        const row = document.createElement('div');
        row.className = 'ext-row';
        row.dataset.extensionId = ex.id;

        const left = document.createElement('div');
        const name = document.createElement('div');
        name.textContent = `${ex.name} v${ex.version}`;
        const meta = document.createElement('div');
        meta.className = 'ext-meta';
        meta.textContent = ex.lastError ? `Error: ${ex.lastError}` : (ex.description || ex.id);
        left.append(name, meta);

        const pill = document.createElement('span');
        pill.className = `ext-pill ${ex.status === 'error' ? 'err' : ''}`.trim();
        pill.textContent = ex.status;

        row.append(left, pill);
        extList.appendChild(row);
      }
    }

    this.contentEl.appendChild(wrap);
  }

  _updateInfoMetrics() {
    if (!this.isOpen || this.currentPage().id !== 'info') return;
    const tbl = this.contentEl.querySelector('[data-bm-role="info-metrics"]');
    if (!tbl) return;
    const m = this.engine.getMetrics();
    const set = (k, v) => {
      const td = tbl.querySelector(`[data-metric="${k}"]`);
      if (td) td.textContent = v;
    };
    set('fps', String(m.fps ?? 0));
    set('quads', `${(m.quads ?? 0).toLocaleString()} / ${m.drawCalls ?? 0}`);
    set('regions', `${m.regionsLoaded ?? 0} / ${m.regionsTotal ?? 0}`);
    set('sse', m.sseConnected ? 'Connected' : 'Offline');
  }

  _renderCustomPage(pageId) {
    const page = this.host.getMenuPage(pageId);
    if (!page) {
      const p = document.createElement('p');
      p.textContent = `Page "${pageId}" not found.`;
      this.contentEl.appendChild(p);
      return;
    }

    // Sub-pages nested under this plugin page
    const childPages = this.host.getMenuPages(pageId);
    if (childPages.length) {
      for (const cp of childPages) {
        this.contentEl.appendChild(
          makeSimpleButton({
            label: cp.label,
            icon: cp.icon,
            hasSubmenu: true,
            onClick: () => this.pushPage(cp.id, null, cp.label),
          })
        );
      }
      this.contentEl.appendChild(document.createElement('hr'));
    }

    const mount = document.createElement('div');
    mount.dataset.pluginPage = pageId;
    this.contentEl.appendChild(mount);

    if (typeof page.render === 'function') {
      const cleanup = this.host.runIsolated(page.pluginId, `renderPage:${page.id}`, page.render, mount, this.host);
      if (typeof cleanup === 'function') {
        this._activeCustomUnmount = cleanup;
      } else if (typeof page.unmount === 'function') {
        this._activeCustomUnmount = () => this.host.runIsolated(page.pluginId, `unmountPage:${page.id}`, page.unmount);
      }
    }
  }

  destroy() {
    this._unmountCustom();
    for (const u of this._unsubs) u();
    this.el.remove();
  }
}
