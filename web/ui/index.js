/* Kryeit Spectrum — BlueMap-Based Extensible UI Entry Point
   Zero-bundler native ES module bootstrap. Attaches `window.KryeitMapUI`
   and wires ControlBar, SideMenu, CoordBar, MarkerOverlay, ContextMenu,
   ToastManager, I18n, and built-in reference extensions. */

import { I18n, EN_DEFAULTS, parseBlueMapConf } from './i18n.js';
import { MapEngineAdapter, SpectrumEngineAdapter, MockEngineAdapter } from './engine-adapter.js';
import { ExtensionHost } from './extension-api.js';
import { ToastManager } from './components/toast.js';
import { ControlBar } from './components/control-bar.js';
import { SideMenu } from './components/side-menu.js';
import { CoordBar } from './components/coord-bar.js';
import { MarkerOverlay } from './components/marker-overlay.js';
import { ContextMenu } from './components/context-menu.js';
import { SpectrumPipelineExtension } from './extensions/spectrum-pipeline.js';
import { UrlHashSyncExtension, parseBlueMapHash, formatBlueMapHash } from './extensions/url-hash-sync.js';
import { KryeitQuickActionsExtension } from './extensions/kryeit-quick-actions.js';
import { SpectrumLiveExtension } from './extensions/live/index.js';

export {
  I18n,
  EN_DEFAULTS,
  parseBlueMapConf,
  MapEngineAdapter,
  SpectrumEngineAdapter,
  MockEngineAdapter,
  ExtensionHost,
  SpectrumPipelineExtension,
  UrlHashSyncExtension,
  KryeitQuickActionsExtension,
  SpectrumLiveExtension,
  parseBlueMapHash,
  formatBlueMapHash,
};

function applyThemeClass(rootEl, theme) {
  rootEl.classList.remove('theme-dark', 'theme-light', 'theme-contrast', 'theme-default');
  const cls = ['dark', 'light', 'contrast', 'default'].includes(theme) ? `theme-${theme}` : 'theme-dark';
  rootEl.classList.add(cls);
}

/**
 * Bootstrap the BlueMap-based extensible UI onto `container` (defaults to `document.body`).
 *
 * @param {object} options
 * @param {MapEngineAdapter} options.engine - Engine adapter (SpectrumEngineAdapter or MockEngineAdapter)
 * @param {HTMLElement} [options.container=document.body]
 * @param {string} [options.locale='en']
 * @param {string} [options.theme='dark']
 * @param {boolean} [options.builtinExtensions=true]
 * @param {Array<object>} [options.extensions=[]] - Additional plugins to register on startup
 * @param {object|Array<string>} [options.externalExtensions=null] - External ES modules / CSS URLs
 * @param {boolean} [options.exposeGlobal=true] - Attach ExtensionHost to `window.KryeitMapUI`
 */
export function createKryeitMapUI({
  engine,
  container = document.body,
  locale = 'en',
  theme = 'dark',
  builtinExtensions = true,
  extensions = [],
  externalExtensions = null,
  exposeGlobal = true,
} = {}) {
  if (!engine) {
    throw new Error('createKryeitMapUI requires an `engine` (MapEngineAdapter instance)');
  }

  const rootEl = document.createElement('div');
  rootEl.className = 'bm-ui-root';
  applyThemeClass(rootEl, theme);
  container.appendChild(rootEl);

  const i18n = new I18n(locale);
  const toast = new ToastManager(rootEl);
  const host = new ExtensionHost({ engine, i18n, toast });

  /* ── Register Core BlueMap Settings ── */
  host.registerSetting('appearance', {
    id: 'theme',
    sectionTitle: i18n.t('theme.title'),
    sectionOrder: 10,
    order: 10,
    label: i18n.t('theme.title'),
    type: 'select',
    defaultValue: theme,
    engineKey: 'theme',
    options: [
      { value: 'dark', label: i18n.t('theme.dark') },
      { value: 'light', label: i18n.t('theme.light') },
      { value: 'contrast', label: i18n.t('theme.contrast') },
      { value: 'default', label: i18n.t('theme.default') },
    ],
    onChange: val => applyThemeClass(rootEl, val),
  });

  host.registerSetting('controls', {
    id: 'showZoomButtons',
    sectionTitle: i18n.t('mapControls.title'),
    sectionOrder: 15,
    order: 10,
    label: i18n.t('mapControls.showZoomButtons'),
    type: 'toggle',
    defaultValue: true,
    engineKey: 'showZoomButtons',
  });

  host.registerSetting('freeFlight', {
    id: 'mouseSensitivity',
    sectionTitle: i18n.t('freeFlightControls.title'),
    sectionOrder: 16,
    order: 10,
    label: i18n.t('freeFlightControls.mouseSensitivity'),
    type: 'slider',
    min: 0.2,
    max: 3.0,
    step: 0.1,
    unit: '×',
    defaultValue: 1.0,
    engineKey: 'mouseSensitivity',
  });

  host.registerSetting('freeFlight', {
    id: 'invertMouseY',
    sectionTitle: i18n.t('freeFlightControls.title'),
    sectionOrder: 16,
    order: 20,
    label: i18n.t('freeFlightControls.invertMouseY'),
    type: 'toggle',
    defaultValue: false,
    engineKey: 'invertMouseY',
  });

  host.registerSetting('markers', {
    id: 'showMarkers',
    sectionTitle: i18n.t('markers.title'),
    sectionOrder: 18,
    order: 10,
    label: 'Show Map Markers',
    type: 'toggle',
    defaultValue: true,
    engineKey: 'showMarkers',
  });

  host.registerSetting('experimental', {
    id: 'trainsAndAeronautics',
    sectionTitle: 'Experimental',
    sectionOrder: 25,
    order: 10,
    label: 'Trains & Aeronautics (Beta)',
    type: 'toggle',
    defaultValue: true,
    persist: true,
    engineKey: 'trainsAndAeronautics',
  });

  host.registerSetting('lighting', {
    id: 'sunlight',
    sectionTitle: i18n.t('lighting.title'),
    sectionOrder: 30,
    order: 10,
    label: i18n.t('lighting.sunlight'),
    type: 'slider',
    min: 0,
    max: 1,
    step: 0.05,
    defaultValue: 1.0,
    engineKey: 'sunlight',
  });

  host.registerSetting('lighting', {
    id: 'ambientLight',
    sectionTitle: i18n.t('lighting.title'),
    sectionOrder: 30,
    order: 20,
    label: i18n.t('lighting.ambientLight'),
    type: 'slider',
    min: 0,
    max: 1,
    step: 0.05,
    defaultValue: 0.35,
    engineKey: 'ambientLight',
  });

  host.registerSetting('lighting', {
    id: 'fov',
    sectionTitle: i18n.t('lighting.title'),
    sectionOrder: 30,
    order: 30,
    label: 'Field of View',
    type: 'slider',
    min: 30,
    max: 90,
    step: 1,
    unit: '°',
    defaultValue: 50,
    engineKey: 'fov',
  });

  // Apply persisted theme immediately
  const initialTheme = host.getSetting('appearance', 'theme');
  if (initialTheme) applyThemeClass(rootEl, initialTheme);

  /* ── Mount Core BlueMap UI Components ── */
  const sideMenu = new SideMenu({ rootEl, engine, host, i18n });
  const controlBar = new ControlBar({
    rootEl,
    engine,
    host,
    i18n,
    onToggleMenu: () => sideMenu.toggle(),
  });
  const coordBar = new CoordBar({ rootEl, engine, host, i18n });
  const markerOverlay = new MarkerOverlay({ rootEl, engine, host });
  const contextMenu = new ContextMenu({ rootEl, engine, host });

  // Sync persisted toggle states into components
  const showZoom = host.getSetting('controls', 'showZoomButtons');
  if (showZoom === false) controlBar.zoomBox.classList.add('hidden');
  const showMarkers = host.getSetting('markers', 'showMarkers');
  if (showMarkers === false) {
    markerOverlay._showMarkers = false;
    markerOverlay.scheduleRender();
  }

  /* ── Core Keyboard Shortcuts ── */
  host.registerShortcut('KeyM', {
    description: 'Toggle slide-out menu',
    category: 'UI',
    handler: () => sideMenu.toggle(),
  });
  host.registerShortcut('KeyN', {
    description: 'Reset compass to North',
    category: 'Camera',
    handler: () => engine.resetNorth(),
  });
  host.registerShortcut('Digit1', {
    description: 'Perspective view',
    category: 'Camera',
    handler: () => engine.setCameraMode('perspective'),
  });
  host.registerShortcut('Digit2', {
    description: 'Flat / Orthographic view',
    category: 'Camera',
    handler: () => engine.setCameraMode('flat'),
  });
  host.registerShortcut('Digit3', {
    description: 'Free-Flight spectator view',
    category: 'Camera',
    handler: () => engine.setCameraMode('free'),
  });
  host.registerShortcut('Equal', {
    description: 'Zoom in',
    category: 'Camera',
    handler: () => engine.zoomBy(1),
  });
  host.registerShortcut('Minus', {
    description: 'Zoom out',
    category: 'Camera',
    handler: () => engine.zoomBy(-1),
  });

  /* ── Register Built-In Reference Extensions ── */
  if (builtinExtensions) {
    host.use(UrlHashSyncExtension);
    host.use(SpectrumPipelineExtension);
    host.use(KryeitQuickActionsExtension);
    host.use(SpectrumLiveExtension);
  }

  for (const plugin of extensions) {
    host.use(plugin);
  }

  if (externalExtensions) {
    host.loadExternalExtensions(externalExtensions);
  }

  const instance = {
    rootEl,
    host,
    engine,
    i18n,
    components: {
      controlBar,
      sideMenu,
      coordBar,
      markerOverlay,
      contextMenu,
      toast,
    },
    destroy() {
      contextMenu.destroy();
      markerOverlay.destroy();
      coordBar.destroy();
      controlBar.destroy();
      sideMenu.destroy();
      toast.destroy();
      host.destroy();
      rootEl.remove();
    },
  };

  if (exposeGlobal) {
    // Expose ExtensionHost directly on `window.KryeitMapUI` with component refs attached
    host.ui = instance;
    window.KryeitMapUI = host;
  }

  return instance;
}
