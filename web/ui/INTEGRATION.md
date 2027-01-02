# Integrating `web/ui/` into `web/index.html` & `web/main.js`

Once the engine & renderer changes are finalized, wiring the BlueMap-based
extensible UI into the live Kryeit Spectrum prototype takes ~15 lines with
zero build step.

## 1. `web/index.html`

Include the BlueMap UI stylesheet alongside (or replacing) `./style.css` and keep
only the fullscreen `#cv` canvas in the body (remove legacy `.topbar`, `.hud-left`,
`.hud-right`, `.hud-bottom`, and `#markers-layer` markup):

```html
<head>
  <link rel="stylesheet" href="./ui/bluemap-ui.css">
</head>
<body style="margin:0;overflow:hidden;background:#0c0c0d;">
  <canvas id="cv" tabindex="0" style="position:fixed;inset:0;width:100%;height:100%;display:block;" aria-label="3D Overworld terrain map"></canvas>
  <script type="module" src="./main.js"></script>
</body>
```

## 2. `web/main.js`

Create a `SpectrumEngineAdapter` wrapping `TerrainRenderer` and call
`createKryeitMapUI({ engine })`:

```js
import { TerrainRenderer } from './webgl-renderer.js';
import { SpectrumEngineAdapter, createKryeitMapUI } from './ui/index.js';

const adapter = new SpectrumEngineAdapter({ renderer: this.renderer, app: this, canvas: this.canvas });
this.ui = createKryeitMapUI({
  engine: adapter,
  theme: 'dark',
  builtinExtensions: true,
  // Optional: load drop-in external plugins/styles matching BlueMap settings.json
  // externalExtensions: { scripts: cfg.scripts || [], styles: cfg.styles || [] },
});
```

Forward the three data hooks from `main.js` into `adapter`:

```js
// 1. Inside onCoords(pos, clicked, extra):
adapter.notifyHover(pos, extra);

// 2. Inside applyMarkers(rawMarkersJson):
adapter.setRawMarkers(rawMarkersJson);

// 3. After fetching /api/regions or receiving SSE region_updated:
adapter.setRegions(this.regions);
```

## 3. Adding Future Kryeit Features (Zero Core UI Edits)

Any future feature (Create live trains, GriefDefender claims, Stock Market,
Player Tracker, Admin tools) simply registers via `window.KryeitMapUI.use(...)`
or via `externalExtensions`:

```js
window.KryeitMapUI.use({
  id: 'kryeit.create-trains',
  name: 'Create Trains',
  version: '1.0.0',
  setup(ctx) {
    ctx.registerMenuPage({ id: 'trains', label: 'Trains', icon: 'train', render(el) { /* ... */ } });
    ctx.registerMarkerProvider({ id: 'trains', getMarkerSets: () => [/* ... */] });
    ctx.registerStatusWidget({ id: 'trains-chip', render(el) { /* ... */ } });
    ctx.registerSetting('trains', { id: 'showRoutes', sectionTitle: 'Create Trains', label: 'Show Track Routes', type: 'toggle', defaultValue: true });
    ctx.registerContextAction({ label: 'Find Nearest Station', run(hit) { /* ... */ } });
  },
});
```
