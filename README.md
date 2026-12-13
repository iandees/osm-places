# osm-places

OpenStreetMap places and POIs, built from a planet (or any) extract into tiled archives on **Cloudflare R2**, served to a check-ins app by a **Cloudflare Worker**.

```
planet.osm.pbf ──osmium tags-filter──► filtered.pbf ──osmium export──► GeoJSON lines
      ──normalize (TS)──► Place objects ──bucket by region──► sorted tiles
      ──► places.pmtiles + ids.bin/ids.idx + meta.json ──upload──► R2 ──► Worker ──► your app
```

## Why this shape

Workers can't run PostGIS, and R2 is object storage, so the data is laid out for **byte-range reads**:

- **`places.pmtiles`**: one [PMTiles v3](https://github.com/protomaps/PMTiles) archive. Every z15 tile (about 1.2 km at the equator) that has places is a gzip'd JSON array of `Place` objects. Tiles are stored in Hilbert-curve order behind a two-level directory. A cold "nearby" query costs about 3 small R2 reads (header+root, leaf directory, tile), and after that only tile reads, which are cached in the isolate and in the colo Cache API.
- **`ids.bin` / `ids.idx`**: a sorted `place id → tile` index for `GET /v1/places/:id`. The Worker keeps the small block index (8 bytes per 4096 places, about 60 KB for the planet) in memory, so a lookup is one 48 KB range read plus the tile read.
- **`areas.pmtiles`** (optional, `meta.areas`): the campus-class areas (airports, universities and colleges, hospitals, malls, stadiums, theme parks, golf courses, nature reserves; at least 300 m across) with their outlines, at zooms 12, 10, 8 and 6. A place lives only in the tile of its representative point, so a point inside a big campus would never find it. Here each area is in every tile its bbox covers, at the finest zoom where that is at most 64 tiles, so "which campus is this point in?" is one tile read per zoom plus a point-in-polygon test.
- **Versioned prefixes** (`places/<version>/…`) plus a `places/current.json` pointer, written last. Re-imports are atomic: the Worker re-reads the pointer every 60 s and keeps serving the old version until the new one is complete.

## The Place object

```jsonc
{
  "id": "n1234567",            // OSM type + id: n=node, w=way, r=relation. Stable across re-imports.
  "name": "Blue Bottle Coffee", // name, falling back to brand
  "names": { "ja": "ブルーボトルコーヒー" },   // name:xx
  "alt_names": ["…"],          // alt_name, short_name, official_name, old_name, …
  "category": "cafe",          // fine-grained
  "group": "food_drink",       // coarse: food_drink, shopping, lodging, culture, outdoors, transport, …
  "osm_tag": "amenity=cafe",
  "lat": 37.776, "lon": -122.423,  // node position, or a point guaranteed inside the area
  "bbox": [w, s, e, n],        // areas only
  "address": { "housenumber": "315", "street": "Linden Street", "city": "San Francisco", "postcode": "94102" },
  "phone": "…", "website": "…", "email": "…", "opening_hours": "…",
  "cuisine": ["coffee_shop"], "brand": "…", "brand_wikidata": "Q…", "wikidata": "Q…", "wikipedia": "…",
  "tags": { /* raw OSM tags minus name:*, addr:* and source/note/fixme-style bookkeeping */ }
}
```

Which features become places, and their category and group, is defined in one table: [`src/builder/categories.ts`](src/builder/categories.ts). The osmium pre-filter is generated from the same table. A feature needs a `name` (or `brand`) and a key/value that isn't excluded. Benches, parking, ATMs, toilets and similar are excluded.

Areas (closed ways and multipolygon relations) get a representative point: the centroid if it lies inside the shape, otherwise [polylabel](https://github.com/mapbox/polylabel). U-shaped buildings and parks with holes still get a point inside them.

## API (Worker)

| Endpoint | |
|---|---|
| `GET /v1/places/nearby?lat=&lon=` | Optional: `radius` (m, default 250, max 2000), `limit` (default 20, max 100), `q` (text; accent- and case-insensitive; matches names in every language, alt names and brand), `category` (comma-separated categories and/or groups). Sorted by text-match quality, then distance. Each result has `distance_m`. |
| `GET /v1/places/search?q=` | Name search over the whole planet. Optional `lat`+`lon` (prefer nearby: searches outward in rings, stops at `limit`), `limit` (default 20, max 100), `category`. Every word of `q` must match a name, brand, alt or localized name; the last word is a prefix unless `q` ends in a space. Needs the `names.*` index (built by `build:places`, or `npm run build:names -- --dir build/<v>`). |
| `GET /v1/places/containing?lat=&lon=` | Campus-class areas whose outline contains the point, smallest first. Features carry the outline as their geometry. |
| `GET /v1/places/:id` | `n123` / `w456` / `r789`. 404 if it isn't (or is no longer) a place. |
| `GET /v1/meta` | Dataset version, build time, source timestamp, counts. |

Responses are always GeoJSON (`application/geo+json`): a FeatureCollection, or a Feature for `/places/:id`. The geometry is the representative Point, or the outline (Polygon/MultiPolygon) for campus-class areas, which also carry `properties.center`. Places inside a campus-class area have `within: [{id, name, category}]`, smallest first. Outlines are simplified (2 m or 0.2% of the span, whichever is larger, at most 400 vertices), about 260 bytes gzipped at the median.

Every response includes `version`. Store it with each check-in, along with the place's `id`, `name`, `lat` and `lon` at check-in time (see "IDs over time" below).

Optional settings (in `wrangler.toml` or as secrets): `API_TOKEN` (requires `Authorization: Bearer …`), `CORS_ORIGINS` (`*` or a comma-separated list), `PREFIX` (default `places`).

## Running it

Prerequisites: Node 20+, [`osmium-tool`](https://osmcode.org/osmium-tool/) (`apt install osmium-tool` / `brew install osmium-tool`), a Cloudflare account.

```bash
npm install
npm test                      # unit + end-to-end tests (builds test/fixtures/sample.osm.pbf with osmium)

# Try it locally with any small extract, e.g. from https://download.geofabrik.de
npm run build:places -- --input monaco-latest.osm.pbf          # -> build/<version>/
npm run upload -- --dir build/<version> --target local          # into wrangler's local R2
npm run dev                                                     # http://localhost:8787/v1/places/nearby?lat=43.7384&lon=7.4246
```

### Production

```bash
npx wrangler r2 bucket create osm-places
npx wrangler deploy
npx wrangler secret put API_TOKEN            # optional

# Create an R2 API token (R2 → Manage API tokens) with Object Read & Write on the bucket, then:
export R2_ACCOUNT_ID=… R2_ACCESS_KEY_ID=… R2_SECRET_ACCESS_KEY=…
npm run build:places -- --input planet-latest.osm.pbf
npm run upload -- --dir build/<version> --prune-keep 2
```

`scripts/refresh.sh` does download → build → upload → prune and is meant for a weekly cron job on a build machine.

### Planet sizing

The planet build hasn't been run end to end yet. Measured numbers from this repo: **2M synthetic POIs → 46 s, about 1 GB peak RSS, on 4 cores**. Where the time goes at planet scale:

1. `osmium tags-filter` over the about 80 GB planet: I/O bound, tens of minutes.
2. `osmium export`: has to keep node locations for every way and relation it builds an area from. Use `--index-type flex_mem` with plenty of RAM, or `--index-type sparse_file_array` (disk-backed) on a smaller box.
3. Normalize + tiles: roughly linear in place count (expect tens of millions).

Suggested build box: 8+ cores, 32–64 GB RAM, 300 GB free NVMe. Build a country first (e.g. Germany from Geofabrik) to calibrate time and output size before the first planet run. Dense regions are split into smaller buckets automatically (`--max-bucket-mb`, default 256), so memory stays bounded however crowded a city is.

## IDs over time

`n123`-style IDs are as stable as OSM itself. Most POIs keep their ID for years, but mappers sometimes delete a node and redraw the place as a building outline (new `w…` ID), or merge duplicates. For a check-ins app:

- Store a snapshot (id, name, lat/lon, category, dataset version) with every check-in. Never rely only on the ID resolving later.
- A `404` from `/v1/places/:id` after a re-import means the place was removed or remapped. Re-match with `/nearby?lat=&lon=&q=<old name>`.

## Layout

```
src/shared/   place schema, storage layout, tile math, PlacesStore (query engine used by the Worker and tests)
src/builder/  build.ts (pipeline), categories.ts, normalize.ts, pmtiles-writer.ts, upload.ts
src/worker/   Cloudflare Worker (R2 + Cache API)
scripts/      make-fixture.ts, make-synthetic.ts (load test), refresh.sh (cron)
test/         unit tests, end-to-end pipeline tests
```

## Not done yet / next steps

- **Admin areas for addresses**: many POIs lack `addr:city`/`addr:country`. A point-in-polygon pass against admin boundaries at build time would fill these in.
- **Importance covers only Wikidata-linked places** (about a fifth of places in the Netherlands, mostly through brands). Among unlinked places an unlocated name search is still an arbitrary sample.
- **Typo tolerance** in name search, and infix matches (`burg` in `hamburger`): the index is word-prefix only.
- **Linear features**: only points and areas are kept. Unclosed ways (e.g. a named running track mapped as a line) are skipped.
- **Minutely or daily diffs**: the format is rebuild-oriented. Weekly full rebuilds are the intended update path.

Data © OpenStreetMap contributors, [ODbL](https://www.openstreetmap.org/copyright). If your app shows this data, it must show attribution.

## Importance

`importance` (0.01 to 1) is the log-scaled count of Wikipedia articles about a place's `wikidata` item, taken from the official Wikimedia `wb_items_per_site` dump (half that for `brand:wikidata`). `npm run build:importance -- --dump <dump.sql.gz> --out importance.bin` makes the table and `build:places --importance importance.bin` applies it; without the flag places simply have no importance. The name index keeps, for every term in more than 40 tiles, the 40 tiles whose best matching place is most important (a trailer at the end of the posting list, `meta.search.champions`). A search without a location reads those tiles first and breaks ties by importance. A search with a location still ranks by distance.

## License

The code is [MIT licensed](LICENSE). The data it builds and serves comes from OpenStreetMap and is under the ODbL (see above), and the Wikidata sitelink counts behind `importance` come from Wikimedia dumps (CC0).
