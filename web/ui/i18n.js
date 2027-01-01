/* BlueMap-compatible i18n loader & translation store.
   Defaults derived from BlueMap 5.7 lang/en.conf (MIT License — BlueColored).
   Supports nested lookup, `{var}` interpolation, `singular | plural` forms,
   BlueMap `.conf` (HOCON-lite) loading, and extension translation merging. */

export const EN_DEFAULTS = {
  pageTitle: 'Kryeit Spectrum - {map}',
  menu: {
    title: 'Menu',
    tooltip: 'Menu',
  },
  map: {
    unloaded: 'No map loaded.',
    loading: 'Loading map...',
    errored: 'There was an error trying to load this map!',
  },
  maps: {
    title: 'Maps',
    button: 'Maps',
    tooltip: 'Map-List',
  },
  markers: {
    title: 'Markers',
    button: 'Markers',
    tooltip: 'Marker-List',
    marker: 'marker | markers',
    markerSet: 'marker-set | marker-sets',
    searchPlaceholder: 'Search...',
    followPlayerTitle: 'Follow Player',
    empty: 'No matching markers.',
    sort: {
      title: 'Sort by',
      by: {
        default: 'default',
        label: 'name',
        distance: 'distance',
      },
    },
  },
  players: {
    title: 'Players',
    button: 'Players',
    tooltip: 'Player-List',
    empty: 'No players online.',
  },
  settings: {
    title: 'Settings',
    button: 'Settings',
  },
  goFullscreen: {
    button: 'Go Fullscreen',
  },
  resetCamera: {
    button: 'Reset Camera',
    tooltip: 'Reset Camera & Position',
  },
  updateMap: {
    button: 'Update Map',
    tooltip: 'Clear Tile Cache',
  },
  lighting: {
    title: 'Lighting',
    dayNightSwitch: {
      tooltip: 'Day/Night',
    },
    sunlight: 'Sunlight',
    ambientLight: 'Ambient-Light',
  },
  resolution: {
    title: 'Resolution',
    high: 'High (SSAA x2)',
    normal: 'Normal (Native x1)',
    low: 'Low (Upscaling x0.5)',
  },
  mapControls: {
    title: 'Map Controls',
    showZoomButtons: 'Show Zoom Buttons',
  },
  renderDistance: {
    title: 'Render Distance',
    hiresLayer: 'Near LOD Radius',
    lowersLayer: 'Far LOD Radius',
    off: 'Off',
  },
  theme: {
    title: 'Theme',
    default: 'Default (System/Browser)',
    dark: 'Dark',
    light: 'Light',
    contrast: 'Contrast',
  },
  resetAllSettings: {
    button: 'Reset All Settings',
  },
  compass: {
    tooltip: 'Compass / Face North',
  },
  controls: {
    title: 'View / Controls',
    button: 'Controls',
    perspective: {
      button: 'Perspective',
      tooltip: 'Perspective-View',
    },
    flatView: {
      button: 'Flat',
      tooltip: 'Orthographic / Flat-View',
    },
    freeFlight: {
      button: 'Free-Flight',
      tooltip: 'Free-Flight / Spectator Mode',
    },
  },
  blockTooltip: {
    block: 'Block',
    biome: 'Biome',
    position: 'Position',
    chunk: 'Chunk',
    region: {
      region: 'Region',
      file: 'File',
    },
    clipboard: 'click to copy',
  },
  info: {
    title: 'Info',
    button: 'Info',
  },
  extensions: {
    title: 'Extensions',
  },
};

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function deepMerge(target, source) {
  const out = { ...target };
  for (const [k, v] of Object.entries(source || {})) {
    if (isPlainObject(v) && isPlainObject(out[k])) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Parse a BlueMap `.conf` (HOCON-lite) translation string into a nested JS object.
 * Handles unquoted keys, optional `:` before `{`, triple-quoted strings `"""..."""`,
 * and `#` / `//` comments.
 */
export function parseBlueMapConf(text) {
  if (!text || typeof text !== 'string') return {};
  // Strip triple-quoted strings into safe JSON-escaped double-quoted strings first
  let s = text.replace(/"""([\s\S]*?)"""/g, (_, inner) => JSON.stringify(inner));
  // Strip line comments outside strings
  let stripped = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      stripped += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      stripped += ch;
      continue;
    }
    if (ch === '#' || (ch === '/' && s[i + 1] === '/')) {
      while (i < s.length && s[i] !== '\n') i++;
      stripped += '\n';
      continue;
    }
    stripped += ch;
  }

  // Tokenize into keys, strings, braces, colons, numbers, booleans
  const tokens = [];
  let i = 0;
  const n = stripped.length;
  while (i < n) {
    const ch = stripped[i];
    if (/\s|,/.test(ch)) { i++; continue; }
    if (ch === '{' || ch === '}' || ch === ':') {
      tokens.push({ t: ch, v: ch });
      i++;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let e = false;
      while (j < n) {
        if (e) e = false;
        else if (stripped[j] === '\\') e = true;
        else if (stripped[j] === '"') break;
        j++;
      }
      const raw = stripped.slice(i, j + 1);
      try {
        tokens.push({ t: 'str', v: JSON.parse(raw) });
      } catch (_err) {
        tokens.push({ t: 'str', v: raw.slice(1, -1) });
      }
      i = j + 1;
      continue;
    }
    let j = i;
    while (j < n && !/[\s,:{}"\n\r]/.test(stripped[j])) j++;
    tokens.push({ t: 'id', v: stripped.slice(i, j) });
    i = j;
  }

  let pos = 0;
  function parseObj() {
    const obj = {};
    if (tokens[pos]?.t === '{') pos++;
    while (pos < tokens.length && tokens[pos].t !== '}') {
      const keyTok = tokens[pos++];
      if (!keyTok) break;
      const key = keyTok.v;
      if (tokens[pos]?.t === ':') pos++;
      if (tokens[pos]?.t === '{') {
        obj[key] = parseObj();
      } else if (tokens[pos]) {
        const valTok = tokens[pos++];
        if (valTok.t === 'id') {
          if (valTok.v === 'true') obj[key] = true;
          else if (valTok.v === 'false') obj[key] = false;
          else if (!Number.isNaN(Number(valTok.v))) obj[key] = Number(valTok.v);
          else obj[key] = valTok.v;
        } else {
          obj[key] = valTok.v;
        }
      }
    }
    if (tokens[pos]?.t === '}') pos++;
    return obj;
  }

  return parseObj();
}

export class I18n {
  constructor(locale = 'en', initialMessages = null) {
    this.locale = locale;
    this.messages = {
      en: deepMerge({}, EN_DEFAULTS),
    };
    this.listeners = new Set();
    if (initialMessages) {
      this.merge(locale, initialMessages);
    }
  }

  merge(locale, dict) {
    if (!dict || typeof dict !== 'object') return;
    this.messages[locale] = deepMerge(this.messages[locale] || {}, dict);
    this._emit();
  }

  setLocale(locale) {
    this.locale = locale || 'en';
    this._emit();
  }

  async loadFromUrl(locale, url) {
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error(`Failed to load locale ${locale} from ${url}: HTTP ${res.status}`);
    const text = await res.text();
    const parsed = url.endsWith('.json') ? JSON.parse(text) : parseBlueMapConf(text);
    this.merge(locale, parsed);
    return parsed;
  }

  _lookup(dict, key) {
    if (!dict) return undefined;
    const parts = String(key).split('.');
    let cur = dict;
    for (const p of parts) {
      if (cur == null || typeof cur !== 'object' || !(p in cur)) return undefined;
      cur = cur[p];
    }
    return typeof cur === 'string' ? cur : undefined;
  }

  /** Translate key with optional `{var}` params and `count` for BlueMap `a | b` pluralization. */
  t(key, params = null, count = null) {
    let raw = this._lookup(this.messages[this.locale], key);
    if (raw === undefined && this.locale !== 'en') {
      raw = this._lookup(this.messages.en, key);
    }
    if (raw === undefined) return key;

    if (typeof count === 'number' && raw.includes('|')) {
      const forms = raw.split('|').map(s => s.trim());
      raw = count === 1 ? forms[0] : (forms[1] ?? forms[0]);
    }

    if (params && typeof params === 'object') {
      raw = raw.replace(/\{([^}]+)\}/g, (_, k) => (k in params ? String(params[k]) : `{${k}}`));
    }
    return raw;
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _emit() {
    for (const fn of this.listeners) {
      try { fn(this.locale); } catch (_e) {}
    }
  }
}
