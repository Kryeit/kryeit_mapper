/**
 * Downloaded tile files, shared by all terrain workers: every region is fetched once, ahead of the
 * workers. Files stay Blobs, so passing one to a worker copies nothing and the UI thread only waits.
 */
const ROUGH = 24; // far views (about 40 KB each) on their way or waiting for a worker
const FULL = 4;   // full regions (about 1 MB each) on their way
const STOCK = 24; // full regions kept
const RETRY_MS = 15000; // after a full region could not be had

export class TileFiles {
  /** onChange runs when files have arrived, onFail(region, error, isRough) when they could not be had. */
  constructor(baseUrl, onChange, onFail) {
    this.base = baseUrl;
    this.onChange = onChange;
    this.onFail = onFail;
    this.clear();
  }

  clear() {
    this.stop?.abort();
    this.stop = new AbortController();
    this.full = new Map(); // region -> { tag, files, error, loadMs }, longest unused first
    this.ready = [];       // far views that have arrived
    this.rough = 0;        // far views on their way
    this.busy = 0;         // full regions on their way
  }

  async load(r, kind, priority) {
    const { signal } = this.stop;
    const t0 = performance.now();
    const get = async path => {
      const url = `${this.base}${path}?v=${r.tag}`;
      const res = await fetch(url, { signal, priority });
      if (!res.ok) throw Error(`HTTP ${res.status} for ${url}`);
      return res.blob();
    };
    const files = await Promise.all([
      get(`tiles/${r.x}.${r.z}.${kind}`),
      get(`biomes/${r.x}.${r.z}.kt1b`),
    ]);
    return { files, loadMs: performance.now() - t0 };
  }

  /** Far views on their way or waiting for a worker. */
  get roughCount() { return this.rough + this.ready.length; }

  get roughRoom() { return this.roughCount < ROUGH; }

  async loadRough(r) {
    const { stop } = this, { tag } = r;
    this.rough++;
    let got, error;
    try { got = await this.load(r, 'kt1f', 'auto'); } catch (e) { error = e; }
    if (stop !== this.stop) return;
    this.rough--;
    if (tag === r.tag) { // otherwise a newer version is on its way
      if (got) this.ready.push({ r, tag, ...got });
      else this.onFail(r, error, true);
    }
    this.onChange();
  }

  nextRough() {
    for (let f; (f = this.ready.shift());) if (f.tag === f.r.tag) return f;
    return null;
  }

  hasFull(r) {
    const f = this.full.get(r);
    return !!f?.files && f.tag === r.tag;
  }

  /** The full region if it is here. `loadMs` comes with its first use only. */
  takeFull(r) {
    if (!this.hasFull(r)) return {};
    const f = this.full.get(r), { files, loadMs } = f;
    f.loadMs = null;
    this.full.delete(r);
    this.full.set(r, f);
    return { files, loadMs };
  }

  /** Fetch what the wanted cells (nearest first) need, unless a worker still has the region open. */
  wantFull(want, isOpen) {
    const near = new Set();
    for (const { r } of want) {
      if (near.size >= STOCK) break;
      if (near.has(r) || isOpen(r)) continue;
      near.add(r);
      if (this.busy < FULL && this.full.get(r)?.tag !== r.tag) this.loadFull(r);
    }
    for (const [r, f] of this.full) {
      if (this.full.size <= STOCK) break;
      if (!near.has(r) && (f.files || f.error)) this.full.delete(r);
    }
  }

  async loadFull(r) {
    const { stop } = this, f = { tag: r.tag };
    this.full.delete(r);
    this.full.set(r, f);
    this.busy++;
    try { Object.assign(f, await this.load(r, 'kt1r', 'high')); } catch (e) { f.error = e; }
    if (stop !== this.stop) return;
    this.busy--;
    if (f.error && f.tag === r.tag) {
      this.onFail(r, f.error, false);
      setTimeout(() => {
        if (this.full.get(r) !== f) return;
        this.full.delete(r);
        this.onChange();
      }, RETRY_MS);
    }
    this.onChange();
  }
}
