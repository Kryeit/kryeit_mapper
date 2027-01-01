/* Kryeit Spectrum UI — First-Class Extensibility / Plugin Host
   Exposed as `window.KryeitMapUI` so new Kryeit features (Create trains,
   GriefDefender claims, Stock Market overlays, Player trackers, Admin tools,
   custom markers, themes) plug in cleanly with ZERO edits to core UI code. */

const SETTINGS_STORAGE_PREFIX = 'kryeitMapUI:settings:';

function safeStorageGet(key) {
  try {
    const raw = window.localStorage.getItem(key);
    return raw === null ? undefined : JSON.parse(raw);
  } catch (_err) {
    return undefined;
  }
}

function safeStorageSet(key, val) {
  try {
    window.localStorage.setItem(key, JSON.stringify(val));
  } catch (_err) {
    // Ignore quota or disabled storage errors
  }
}

function safeStorageRemove(key) {
  try {
    window.localStorage.removeItem(key);
  } catch (_err) {}
}

function normalizeShortcut(combo) {
  const parts = String(combo || '')
    .split('+')
    .map(p => p.trim())
    .filter(Boolean);
  const mods = [];
  let key = '';
  for (const p of parts) {
    const low = p.toLowerCase();
    if (low === 'ctrl' || low === 'control') mods.push('Ctrl');
    else if (low === 'alt') mods.push('Alt');
    else if (low === 'shift') mods.push('Shift');
    else if (low === 'meta' || low === 'cmd') mods.push('Meta');
    else key = p;
  }
  const uniqMods = [...new Set(mods)].sort();
  return [...uniqMods, key].filter(Boolean).join('+');
}

function eventToShortcut(e) {
  const mods = [];
  if (e.ctrlKey) mods.push('Ctrl');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  if (e.metaKey) mods.push('Meta');
  mods.sort();
  return [...mods, e.code].join('+');
}

export class ExtensionHost {
  constructor({ engine, i18n, toast = null }) {
    this.engine = engine;
    this.i18n = i18n;
    this.toast = toast;

    this._listeners = new Map();
    this._plugins = new Map(); // id -> record
    this._menuPages = new Map(); // id -> pageDef
    this._controlBarItems = new Map(); // id -> itemDef
    this._settingSections = new Map(); // sectionId -> { id, title, order, items: Map }
    this._settingValues = new Map(); // fullKey -> value
    this._markerProviders = new Map(); // id -> providerDef
    this._providerSetVisibility = new Map(); // setId -> boolean
    this._statusWidgets = new Map(); // id -> widgetDef
    this._contextActions = new Map(); // id -> actionDef
    this._shortcuts = new Map(); // normalizedCombo -> entry
    this._loadedExternalUrls = new Set();

    /** Shared service registry so plugins can expose helpers (e.g. buildShareUrl). */
    this.services = {};

    this._onKeyDown = e => this._handleKeyDown(e);
    window.addEventListener('keydown', this._onKeyDown);
  }

  /* ── Host Events ── */
  on(event, fn) {
    if (!this._listeners.has(event)) this._listeners.set(event, new Set());
    this._listeners.get(event).add(fn);
    return () => this.off(event, fn);
  }

  off(event, fn) {
    const s = this._listeners.get(event);
    if (s) s.delete(fn);
  }

  emit(event, payload) {
    const s = this._listeners.get(event);
    if (!s) return;
    for (const fn of [...s]) {
      try {
        fn(payload);
      } catch (err) {
        console.error(`[KryeitMapUI] event listener error (${event}):`, err);
      }
    }
  }

  notify(message, level = 'info', durationMs = 2600) {
    if (this.toast) {
      this.toast.show(message, level, durationMs);
    }
    this.emit('toast', { message, level, durationMs });
  }

  /* ── Safe Execution Boundary ── */
  runIsolated(pluginId, label, fn, ...args) {
    try {
      const res = fn(...args);
      if (res && typeof res.then === 'function') {
        return res.catch(err => {
          this._recordPluginError(pluginId, label, err);
          return undefined;
        });
      }
      return res;
    } catch (err) {
      this._recordPluginError(pluginId, label, err);
      return undefined;
    }
  }

  _recordPluginError(pluginId, label, err) {
    const rec = this._plugins.get(pluginId);
    const msg = err?.message || String(err);
    if (rec) {
      rec.status = 'error';
      rec.lastError = `${label}: ${msg}`;
    }
    console.warn(`[KryeitMapUI] isolated error in plugin "${pluginId}" (${label}):`, err);
    this.emit('extension:error', { pluginId, label, error: err, message: msg });
    this.emit('extensions:changed', this.getExtensions());
  }

  /* ── Plugin Registration & Lifecycle ── */
  use(plugin) {
    if (!plugin || typeof plugin !== 'object') {
      throw new Error('Plugin must be an object with { id, setup }');
    }
    const id = String(plugin.id || '').trim();
    if (!id) throw new Error('Plugin must provide a non-empty `id`');
    if (this._plugins.has(id)) {
      this.remove(id);
    }

    const record = {
      id,
      name: plugin.name || id,
      version: plugin.version || '1.0.0',
      description: plugin.description || '',
      author: plugin.author || '',
      plugin,
      status: 'active',
      lastError: null,
      disposers: [],
    };
    this._plugins.set(id, record);

    const ctx = this._createContext(record);
    if (typeof plugin.setup === 'function') {
      try {
        const res = plugin.setup(ctx);
        if (res && typeof res.then === 'function') {
          res.catch(err => this._recordPluginError(id, 'setup(async)', err));
        }
      } catch (err) {
        this._recordPluginError(id, 'setup', err);
      }
    }

    this.emit('extensions:changed', this.getExtensions());
    return {
      id,
      status: record.status,
      error: record.lastError,
      remove: () => this.remove(id),
    };
  }

  remove(pluginId) {
    const rec = this._plugins.get(pluginId);
    if (!rec) return false;
    if (typeof rec.plugin.teardown === 'function') {
      this.runIsolated(pluginId, 'teardown', () => rec.plugin.teardown());
    }
    for (const dispose of rec.disposers.reverse()) {
      try {
        dispose();
      } catch (_err) {}
    }
    this._plugins.delete(pluginId);
    this.emit('extensions:changed', this.getExtensions());
    return true;
  }

  getExtensions() {
    return [...this._plugins.values()].map(r => ({
      id: r.id,
      name: r.name,
      version: r.version,
      description: r.description,
      author: r.author,
      status: r.status,
      lastError: r.lastError,
    }));
  }

  _createContext(record) {
    const pid = record.id;
    const track = fn => {
      record.disposers.push(fn);
      return fn;
    };

    const ctx = {
      pluginId: pid,
      host: this,
      engine: this.engine,
      i18n: this.i18n,
      services: this.services,
      notify: (msg, level, ms) => this.notify(msg, level, ms),
      on: (ev, fn) => {
        const unsub = this.on(ev, payload => this.runIsolated(pid, `on:${ev}`, fn, payload));
        return track(unsub);
      },
      onEngine: (ev, fn) => {
        const unsub = this.engine.on(ev, payload => this.runIsolated(pid, `engine:${ev}`, fn, payload));
        return track(unsub);
      },
      registerTranslations: (locale, dict) => {
        this.i18n.merge(locale, dict);
      },
      registerMenuPage: pageDef => track(this.registerMenuPage(pageDef, pid)),
      registerControlBarItem: itemDef => track(this.registerControlBarItem(itemDef, pid)),
      registerSetting: (sectionId, settingDef) => track(this.registerSetting(sectionId, settingDef, pid)),
      getSetting: (sectionId, settingId) => this.getSetting(sectionId, settingId),
      setSetting: (sectionId, settingId, value) => this.setSetting(sectionId, settingId, value),
      registerMarkerProvider: providerDef => track(this.registerMarkerProvider(providerDef, pid)),
      registerStatusWidget: widgetDef => track(this.registerStatusWidget(widgetDef, pid)),
      registerContextAction: actionDef => track(this.registerContextAction(actionDef, pid)),
      registerShortcut: (combo, handlerOrDef) => track(this.registerShortcut(combo, handlerOrDef, pid)),
      loadExternalExtensions: urls => this.loadExternalExtensions(urls),
      openMenu: pageId => this.emit('ui:openMenu', { pageId }),
      closeMenu: () => this.emit('ui:closeMenu', {}),
    };
    return ctx;
  }

  /* ── 1. Menu Pages ── */
  registerMenuPage(pageDef, pluginId = 'core') {
    if (!pageDef || !pageDef.id) throw new Error('Menu page requires an `id`');
    const entry = {
      id: pageDef.id,
      parentId: pageDef.parentId || 'main',
      label: pageDef.label || pageDef.id,
      icon: pageDef.icon || null,
      order: Number.isFinite(pageDef.order) ? pageDef.order : 100,
      badge: pageDef.badge || null,
      render: pageDef.render,
      update: pageDef.update || null,
      unmount: pageDef.unmount || null,
      pluginId,
    };
    this._menuPages.set(entry.id, entry);
    this.emit('menuPages:changed', this.getMenuPages());
    return () => {
      this._menuPages.delete(entry.id);
      this.emit('menuPages:changed', this.getMenuPages());
    };
  }

  getMenuPages(parentId = null) {
    const all = [...this._menuPages.values()].sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));
    return parentId ? all.filter(p => p.parentId === parentId) : all;
  }

  getMenuPage(id) {
    return this._menuPages.get(id) || null;
  }

  /* ── 2. Control Bar Items ── */
  registerControlBarItem(itemDef, pluginId = 'core') {
    if (!itemDef || !itemDef.id) throw new Error('Control bar item requires an `id`');
    const entry = {
      id: itemDef.id,
      group: itemDef.group || 'extensions',
      order: Number.isFinite(itemDef.order) ? itemDef.order : 100,
      title: itemDef.title || itemDef.label || itemDef.id,
      label: itemDef.label || '',
      icon: itemDef.icon || null,
      active: !!itemDef.active,
      onClick: itemDef.onClick || (() => {}),
      onUpdate: itemDef.onUpdate || null,
      pluginId,
    };
    this._controlBarItems.set(entry.id, entry);
    this.emit('controlBar:changed', this.getControlBarItems());
    return () => {
      this._controlBarItems.delete(entry.id);
      this.emit('controlBar:changed', this.getControlBarItems());
    };
  }

  getControlBarItems(group = null) {
    const all = [...this._controlBarItems.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    return group ? all.filter(i => i.group === group) : all;
  }

  /* ── 3. Typed Persisted Settings ── */
  registerSetting(sectionId, settingDef, pluginId = 'core') {
    if (!sectionId || !settingDef || !settingDef.id) {
      throw new Error('registerSetting requires (sectionId, { id, type, ... })');
    }
    if (!this._settingSections.has(sectionId)) {
      this._settingSections.set(sectionId, {
        id: sectionId,
        title: settingDef.sectionTitle || sectionId,
        order: Number.isFinite(settingDef.sectionOrder) ? settingDef.sectionOrder : 50,
        items: new Map(),
      });
    }
    const sec = this._settingSections.get(sectionId);
    if (settingDef.sectionTitle) sec.title = settingDef.sectionTitle;
    if (Number.isFinite(settingDef.sectionOrder)) sec.order = settingDef.sectionOrder;

    const fullKey = `${sectionId}.${settingDef.id}`;
    const storageKey = `${SETTINGS_STORAGE_PREFIX}${fullKey}`;
    const persist = settingDef.persist !== false && settingDef.type !== 'button';

    const entry = {
      ...settingDef,
      sectionId,
      fullKey,
      storageKey,
      persist,
      order: Number.isFinite(settingDef.order) ? settingDef.order : 50,
      pluginId,
    };
    sec.items.set(settingDef.id, entry);

    if (entry.type !== 'button') {
      const saved = persist ? safeStorageGet(storageKey) : undefined;
      const initial = saved !== undefined ? saved : entry.defaultValue;
      this._settingValues.set(fullKey, initial);
      if (entry.engineKey) {
        this.engine.setSetting(entry.engineKey, initial);
      }
      if (saved !== undefined && typeof entry.onChange === 'function') {
        this.runIsolated(pluginId, `settingInit:${fullKey}`, entry.onChange, initial, this);
      }
    }

    this.emit('settings:schemaChanged', this.getSettingSections());
    return () => {
      sec.items.delete(settingDef.id);
      if (sec.items.size === 0) this._settingSections.delete(sectionId);
      this.emit('settings:schemaChanged', this.getSettingSections());
    };
  }

  getSettingSections() {
    return [...this._settingSections.values()]
      .sort((a, b) => a.order - b.order || a.title.localeCompare(b.title))
      .map(sec => ({
        id: sec.id,
        title: sec.title,
        items: [...sec.items.values()].sort((a, b) => a.order - b.order || a.label.localeCompare(b.label)),
      }));
  }

  getSetting(sectionId, settingId) {
    const fullKey = settingId ? `${sectionId}.${settingId}` : sectionId;
    return this._settingValues.get(fullKey);
  }

  setSetting(sectionId, settingId, value) {
    const fullKey = `${sectionId}.${settingId}`;
    const sec = this._settingSections.get(sectionId);
    const entry = sec?.items.get(settingId);
    this._settingValues.set(fullKey, value);
    if (entry?.persist) {
      safeStorageSet(entry.storageKey, value);
    }
    if (entry?.engineKey) {
      this.engine.setSetting(entry.engineKey, value);
    }
    if (typeof entry?.onChange === 'function') {
      this.runIsolated(entry.pluginId, `settingChange:${fullKey}`, entry.onChange, value, this);
    }
    this.emit('settings:changed', { sectionId, settingId, fullKey, value });
  }

  resetAllSettings() {
    for (const sec of this._settingSections.values()) {
      for (const entry of sec.items.values()) {
        if (entry.type === 'button') continue;
        if (entry.persist) safeStorageRemove(entry.storageKey);
        this.setSetting(sec.id, entry.id, entry.defaultValue);
      }
    }
    this.emit('settings:reset', {});
    this.notify('Settings reset to defaults', 'info');
  }

  /* ── 4. Marker Providers ── */
  registerMarkerProvider(providerDef, pluginId = 'core') {
    if (!providerDef || !providerDef.id) throw new Error('Marker provider requires an `id`');
    const entry = { ...providerDef, pluginId };
    this._markerProviders.set(entry.id, entry);
    let unsub = null;
    if (typeof providerDef.subscribe === 'function') {
      unsub = this.runIsolated(pluginId, `markerSubscribe:${entry.id}`, providerDef.subscribe, () => {
        this.emit('markers:changed', this.getAllMarkerSets());
      });
    }
    this.emit('markers:changed', this.getAllMarkerSets());
    return () => {
      if (typeof unsub === 'function') {
        try { unsub(); } catch (_err) {}
      }
      this._markerProviders.delete(entry.id);
      this.emit('markers:changed', this.getAllMarkerSets());
    };
  }

  getAllMarkerSets() {
    const sets = [];
    const engineSets = this.engine.getMarkerSets() || [];
    for (const s of engineSets) {
      sets.push({ ...s, source: 'engine', providerId: null });
    }
    for (const prov of this._markerProviders.values()) {
      const provided = this.runIsolated(prov.pluginId, `getMarkerSets:${prov.id}`, () =>
        typeof prov.getMarkerSets === 'function' ? prov.getMarkerSets() : []
      );
      if (Array.isArray(provided)) {
        for (const s of provided) {
          const vis = this._providerSetVisibility.has(s.id)
            ? this._providerSetVisibility.get(s.id)
            : (s.visible !== false);
          sets.push({
            ...s,
            visible: vis,
            source: 'provider',
            providerId: prov.id,
          });
        }
      }
    }
    return sets;
  }

  setMarkerSetVisible(setId, visible) {
    const sets = this.getAllMarkerSets();
    const target = sets.find(s => s.id === setId);
    if (target?.source === 'provider') {
      this._providerSetVisibility.set(setId, !!visible);
      this.emit('markers:changed', this.getAllMarkerSets());
    } else {
      this.engine.setMarkerSetVisible(setId, !!visible);
      this.emit('markers:changed', this.getAllMarkerSets());
    }
  }

  getMarkerProvider(providerId) {
    return this._markerProviders.get(providerId) || null;
  }

  /* ── 5. Status Widgets ── */
  registerStatusWidget(widgetDef, pluginId = 'core') {
    if (!widgetDef || !widgetDef.id) throw new Error('Status widget requires an `id`');
    const entry = {
      id: widgetDef.id,
      order: Number.isFinite(widgetDef.order) ? widgetDef.order : 50,
      render: widgetDef.render,
      update: widgetDef.update || null,
      pluginId,
    };
    this._statusWidgets.set(entry.id, entry);
    this.emit('statusWidgets:changed', this.getStatusWidgets());
    return () => {
      this._statusWidgets.delete(entry.id);
      this.emit('statusWidgets:changed', this.getStatusWidgets());
    };
  }

  getStatusWidgets() {
    return [...this._statusWidgets.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  }

  /* ── 6. Context Menu Actions ── */
  registerContextAction(actionDef, pluginId = 'core') {
    if (!actionDef || !actionDef.label || typeof actionDef.run !== 'function') {
      throw new Error('Context action requires { label, run }');
    }
    const id = actionDef.id || `${pluginId}:${actionDef.label}`;
    const entry = {
      id,
      label: actionDef.label,
      icon: actionDef.icon || null,
      group: actionDef.group || 'default',
      order: Number.isFinite(actionDef.order) ? actionDef.order : 50,
      when: actionDef.when || (() => true),
      run: actionDef.run,
      pluginId,
    };
    this._contextActions.set(id, entry);
    this.emit('contextActions:changed', this.getContextActions());
    return () => {
      this._contextActions.delete(id);
      this.emit('contextActions:changed', this.getContextActions());
    };
  }

  getContextActions(hit = null) {
    const all = [...this._contextActions.values()].sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));
    if (!hit) return all;
    return all.filter(act => {
      const ok = this.runIsolated(act.pluginId, `contextWhen:${act.id}`, act.when, hit);
      return ok !== false;
    });
  }

  /* ── 7. Keyboard Shortcuts ── */
  registerShortcut(keyCombo, handlerOrDef, pluginId = 'core') {
    const normalized = normalizeShortcut(keyCombo);
    const isFn = typeof handlerOrDef === 'function';
    const handler = isFn ? handlerOrDef : handlerOrDef?.handler;
    if (typeof handler !== 'function') {
      throw new Error(`Shortcut "${keyCombo}" requires a handler function`);
    }
    if (this._shortcuts.has(normalized)) {
      const prev = this._shortcuts.get(normalized);
      console.warn(
        `[KryeitMapUI] shortcut conflict on "${normalized}" (replacing "${prev.pluginId}" with "${pluginId}")`
      );
    }
    const entry = {
      combo: normalized,
      display: keyCombo,
      description: isFn ? normalized : (handlerOrDef.description || normalized),
      category: isFn ? 'Shortcuts' : (handlerOrDef.category || 'Shortcuts'),
      handler,
      pluginId,
    };
    this._shortcuts.set(normalized, entry);
    this.emit('shortcuts:changed', this.getShortcuts());
    return () => {
      if (this._shortcuts.get(normalized) === entry) {
        this._shortcuts.delete(normalized);
        this.emit('shortcuts:changed', this.getShortcuts());
      }
    };
  }

  getShortcuts() {
    return [...this._shortcuts.values()];
  }

  _handleKeyDown(e) {
    if (e.target && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
    const combo = eventToShortcut(e);
    const entry = this._shortcuts.get(combo);
    if (!entry) return;
    e.preventDefault();
    this.runIsolated(entry.pluginId, `shortcut:${entry.combo}`, entry.handler, e, this);
  }

  /* ── 8. Dynamic External Extension Loader (BlueMap scripts/styles model) ── */
  async loadExternalExtensions(input) {
    const scripts = [];
    const styles = [];
    if (Array.isArray(input)) {
      for (const u of input) {
        if (typeof u !== 'string') continue;
        if (u.endsWith('.css')) styles.push(u);
        else scripts.push(u);
      }
    } else if (input && typeof input === 'object') {
      if (Array.isArray(input.scripts)) scripts.push(...input.scripts);
      if (Array.isArray(input.styles)) styles.push(...input.styles);
    }

    const results = { loadedScripts: [], loadedStyles: [], errors: [] };

    for (const href of styles) {
      if (this._loadedExternalUrls.has(href)) continue;
      try {
        await new Promise((resolve, reject) => {
          const link = document.createElement('link');
          link.rel = 'stylesheet';
          link.href = href;
          link.onload = () => resolve();
          link.onerror = () => reject(new Error(`Failed to load stylesheet: ${href}`));
          document.head.appendChild(link);
        });
        this._loadedExternalUrls.add(href);
        results.loadedStyles.push(href);
      } catch (err) {
        results.errors.push({ url: href, error: err.message });
      }
    }

    for (const url of scripts) {
      if (this._loadedExternalUrls.has(url)) continue;
      try {
        const mod = await import(/* @vite-ignore */ url);
        const plugin = mod.default || mod.plugin || null;
        if (plugin && typeof plugin === 'object' && plugin.id) {
          this.use(plugin);
        } else if (typeof plugin === 'function') {
          const created = plugin(this);
          if (created && created.id) this.use(created);
        }
        this._loadedExternalUrls.add(url);
        results.loadedScripts.push(url);
      } catch (err) {
        results.errors.push({ url, error: err.message });
        console.warn(`[KryeitMapUI] failed to load external extension "${url}":`, err);
      }
    }

    return results;
  }

  destroy() {
    window.removeEventListener('keydown', this._onKeyDown);
    for (const id of [...this._plugins.keys()]) {
      this.remove(id);
    }
    this._listeners.clear();
  }
}
