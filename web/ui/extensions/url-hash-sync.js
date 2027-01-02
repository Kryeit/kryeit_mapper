/* Built-In Extension: BlueMap-Compatible URL Hash Synchronization
   Format: #map:x:y:z:distance:yaw:pitch:tilt:mode
   Matches BlueMap's shareable coordinate link standard (MIT — BlueColored). */

export function parseBlueMapHash(hashStr) {
  const clean = String(hashStr || '').replace(/^#/, '').trim();
  if (!clean) return null;
  const parts = clean.split(':');
  if (parts.length < 4) return null;

  const mapId = decodeURIComponent(parts[0] || 'world');
  const num = idx => (parts[idx] !== undefined && parts[idx] !== '' ? Number(parts[idx]) : undefined);

  const x = num(1);
  const y = num(2);
  const z = num(3);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;

  const distance = num(4);
  const yaw = num(5);
  const pitch = num(6);
  const tilt = num(7);
  const rawMode = (parts[8] || '').toLowerCase();
  const mode = rawMode === 'flat' ? 'flat' : rawMode === 'free' ? 'free' : 'perspective';

  return {
    mapId,
    x,
    y,
    z,
    distance: Number.isFinite(distance) ? distance : undefined,
    yaw: Number.isFinite(yaw) ? yaw : undefined,
    pitch: Number.isFinite(pitch) ? pitch : undefined,
    tilt: Number.isFinite(tilt) ? tilt : undefined,
    mode,
  };
}

export function formatBlueMapHash({ mapId = 'world', x = 0, y = 72, z = 0, distance = 340, yaw = 0, pitch = 48, tilt = 0, mode = 'perspective' }) {
  const r = v => (Number.isFinite(v) ? Math.round(v) : 0);
  const f1 = v => (Number.isFinite(v) ? Number(v.toFixed(1)) : 0);
  const safeMode = mode === 'flat' ? 'flat' : mode === 'free' ? 'free' : 'perspective';
  return `#${encodeURIComponent(mapId)}:${r(x)}:${r(y)}:${r(z)}:${r(distance)}:${f1(yaw)}:${f1(pitch)}:${f1(tilt)}:${safeMode}`;
}

export const UrlHashSyncExtension = {
  id: 'bluemap.url-hash-sync',
  name: 'URL Hash Sync',
  version: '1.0.0',
  author: 'Kryeit Spectrum / BlueMap Format',
  description: 'BlueMap-compatible #map:x:y:z:distance:yaw:pitch:tilt:mode URL hash read/write.',

  setup(ctx) {
    let writeTimer = null;
    let lastWritten = '';
    let applyingHash = false;

    const applyHash = hashStr => {
      const parsed = parseBlueMapHash(hashStr);
      if (!parsed) return false;
      applyingHash = true;
      try {
        if (parsed.mapId) ctx.engine.setActiveMap(parsed.mapId);
        ctx.engine.setCamera({
          x: parsed.x,
          y: parsed.y,
          z: parsed.z,
          distance: parsed.distance,
          yaw: parsed.yaw,
          pitch: parsed.pitch,
          tilt: parsed.tilt,
          mode: parsed.mode,
        });
      } finally {
        applyingHash = false;
      }
      return true;
    };

    const scheduleWrite = () => {
      if (applyingHash || ctx.services.isTourSuppressingHash?.()) {
        clearTimeout(writeTimer);
        return;
      }
      clearTimeout(writeTimer);
      writeTimer = setTimeout(() => {
        if (applyingHash || ctx.services.isTourSuppressingHash?.()) return;
        const cam = ctx.engine.getCamera();
        const hash = formatBlueMapHash({
          mapId: ctx.engine.getActiveMap(),
          ...cam,
        });
        if (hash !== lastWritten && window.location.hash !== hash) {
          lastWritten = hash;
          try {
            window.history.replaceState(null, '', hash);
          } catch (_err) {
            window.location.hash = hash;
          }
        }
      }, 150);
    };

    // Expose shareable link builder as a host service for other plugins
    ctx.services.parseBlueMapHash = parseBlueMapHash;
    ctx.services.formatBlueMapHash = formatBlueMapHash;
    ctx.services.buildShareUrl = (override = null) => {
      const cam = ctx.engine.getCamera();
      const hash = formatBlueMapHash({
        mapId: ctx.engine.getActiveMap(),
        ...cam,
        ...(override || {}),
      });
      const base = window.location.href.split('#')[0];
      return `${base}${hash}`;
    };

    // Apply initial hash if present
    if (window.location.hash) {
      applyHash(window.location.hash);
    }

    const onHashChange = () => {
      if (window.location.hash === lastWritten) return;
      applyHash(window.location.hash);
    };
    window.addEventListener('hashchange', onHashChange);

    ctx.onEngine('camera', scheduleWrite);
    ctx.onEngine('map', scheduleWrite);

    this._cleanup = () => {
      clearTimeout(writeTimer);
      window.removeEventListener('hashchange', onHashChange);
    };
  },

  teardown() {
    if (this._cleanup) this._cleanup();
  },
};
