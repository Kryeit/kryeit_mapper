# Webtoy 2D Tile Pyramid Reference Snippets

Extracted from `kryeit_regen_helper_website/index.html` (lines 1818–1945) and `full_world_basemap_tiles/meta.json` as reference input for the `KT2d` tile layer in [HYPER_OPT_SPEC.md](HYPER_OPT_SPEC.md).

---

## 1. Pyramid Layout & Metadata (`meta.json`)

Each Anvil region `r.{rx}.{rz}.mca` (512×512 blocks) maps 1:1 to a `LOD 0` tile:

```text
<tiles_root>/
  meta.json
  0/{rx}/{rz}.png     # 1 px = 1 block (512x512)
  1/{tx}/{tz}.png     # 2x downsample (1 px = 2 blocks)
  ...
  6/{tx}/{tz}.png     # 64x downsample (e.g. -1..0 x -1..0 covers the full Overworld)
```

Actual `full_world_basemap_tiles/meta.json`:

```json
{
  "tile_size": 512,
  "max_lod": 6,
  "min_region_x": -51,
  "max_region_x": 50,
  "min_region_z": -51,
  "max_region_z": 50,
  "regions_rendered": 10246
}
```

> **Coordinate mapping:** In world space, tile `(lod, tx, tz)` covers:
> - `span = tile_size * (1 << lod)` blocks (512 at `LOD 0`, 32,768 at `LOD 6`)
> - `x ∈ [tx * span, (tx + 1) * span)`
> - `z ∈ [tz * span, (tz + 1) * span)`
>
> Note: signed negative coordinates are used directly in directory/file names (e.g. `6/-1/0.png`, `0/-10/-11.png`).

---

## 2. Existing Webtoy Leaflet `CRS.Simple` Tile Layer Setup

Verbatim snippet from `kryeit_regen_helper_website/index.html`:

```js
    /* Leaflet CRS.Simple Setup */
    async function initLeafletMap() {
      try {
        const res = await fetch('tiles/meta.json');
        if (!res.ok) throw new Error('tiles/meta.json missing');
        meta = await res.json();
      } catch (e) {
        meta = {
          min_lod: 0,
          max_lod: 7,
          tile_size: 512,
          world_bounds: { min_x: -37504, min_z: -37504, max_x: 37504, max_z: 37504 }
        };
      }

      try {
        const regenRes = await fetch('tiles/regen/meta.json');
        if (regenRes.ok) {
          regenMeta = await regenRes.json();
        }
      } catch (e) {}
      if (!regenMeta) {
        regenMeta = { max_lod: 6, tile_size: 512 };
      }

      const minZoom = -meta.max_lod;
      const maxZoom = 2;

      const minX = meta.world_bounds ? meta.world_bounds.min_x : (meta.min_region_x !== undefined ? meta.min_region_x * 512 : -37504);
      const maxX = meta.world_bounds ? meta.world_bounds.max_x : (meta.max_region_x !== undefined ? (meta.max_region_x + 1) * 512 : 37504);
      const minZ = meta.world_bounds ? meta.world_bounds.min_z : (meta.min_region_z !== undefined ? meta.min_region_z * 512 : -37504);
      const maxZ = meta.world_bounds ? meta.world_bounds.max_z : (meta.max_region_z !== undefined ? (meta.max_region_z + 1) * 512 : 37504);

      const maxBounds = L.latLngBounds(
        L.latLng(-maxZ, minX),
        L.latLng(-minZ, maxX)
      );

      // Custom Leaflet CRS.Simple TileLayers (-coords.z maps negative zoom to positive LOD)
      const maxLod = meta.max_lod || 7;
      const regenMaxLod = regenMeta.max_lod !== undefined ? regenMeta.max_lod : 6;
      const BasemapLayer = L.TileLayer.extend({
        getTileUrl: function(coords) {
          const lod = -coords.z;
          if (lod < 0 || lod > maxLod) return '';
          return `tiles/current/${lod}/${coords.x}/${coords.y}.png`;
        }
      });

      const RegenBasemapLayer = L.TileLayer.extend({
        getTileUrl: function(coords) {
          const lod = -coords.z;
          if (lod < 0 || lod > regenMaxLod) return '';
          return `tiles/regen/${lod}/${coords.x}/${coords.y}.png`;
        }
      });

      const OverlayLayer = L.TileLayer.extend({
        getTileUrl: function(coords) {
          const lod = -coords.z;
          if (lod < 0 || lod > maxLod) return '';
          const v = (serverState && serverState.overlay_version) || Date.now();
          return `overlay/${lod}/${coords.x}/${coords.y}.png?v=${v}`;
        }
      });
    }
```

---

## 3. Adapting to `kryeit_mapper` WebGL2 `KT2d`

When replacing Leaflet with WebGL2 quads (`TILE2D_PROG`):

- Keep the exact signed `(lod, tx, tz)` addressing so existing `full_world_basemap_tiles/` directories can be mounted/served directly as a zero-repack fallback albedo layer.
- Compute visible tile bounds straight from the camera frustum's XZ projection:
  ```js
  const span = tileSize << lod;
  const txMin = Math.floor(worldMinX / span);
  const txMax = Math.floor(worldMaxX / span);
  const tzMin = Math.floor(worldMinZ / span);
  const tzMax = Math.floor(worldMaxZ / span);
  ```
- Place each tile quad at `y = 0` (flat overview) or displace vertices vertically using the companion `h16` heightmap (2.5D mid-distance ring).
- Add a downward skirt along the 4 edges of displaced 2.5D tiles to hide T-junction cracks where adjacent tiles sit at different LOD levels.
