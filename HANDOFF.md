# Handoff: osm-places

This project was started in a Claude Code cloud session and is moving to local Claude Code. This file covers what was asked, what was decided, what exists, what's verified, and what's left.

## Original request

> I'd like to build a system that collects OSM data into place/poi objects that I can query with my OSM-powered check-ins app.

Answers to the scoping questions:

| Question | Answer |
|---|---|
| Coverage | **Whole planet** |
| How the app queries | **HTTP JSON API** |
| Stack | **TypeScript, with storage on R2 for fast queries from Cloudflare Workers** |
| Freshness | **Periodic full re-import** (weekly), not minutely diffs |

Follow-up: push to a new GitHub repo in the `iandees` org. **Not done**: the cloud session's GitHub token was invalid. See "What's left" step 1.

## Design decisions (and why)

- **No database.** Workers can't run PostGIS, so the data is laid out for R2 byte-range reads.
- **Tiles: PMTiles v3 archive, single zoom (z15, about 1.2 km tiles).** Each tile is a gzip'd JSON array of `Place`. Hilbert ordering and a two-level directory give about 3 small R2 reads for a cold query. The official `pmtiles` npm library is the reader (Worker and tests). The writer is ours (`src/builder/pmtiles-writer.ts`); the JS library has no writer.
- **ID lookup: `ids.bin` + `ids.idx`.** `ids.bin` is sorted 12-byte records (float64 key = `osmId*4 + type`, uint32 tile id), in blocks of 4096. `ids.idx` holds each block's first key. The Worker keeps `ids.idx` in memory (about 60 KB for the planet), so a lookup is one range read plus the tile read.
- **Versioning:** `places/<version>/…` plus `places/current.json`, written last. The Worker re-reads the pointer every 60 s. `upload.ts --prune-keep N` deletes old versions.
- **osmium-tool does the heavy lifting** (C++: tags-filter, export with a node-location index). TypeScript does normalization, tiling and indexing. Parsing the planet PBF in pure JS isn't practical.
- **Place IDs** are OSM `n123`/`w456`/`r789`. They aren't perfectly stable (nodes get redrawn as buildings), so the app should store a snapshot per check-in. Documented in the README.
- **Categories:** one table in `src/builder/categories.ts` drives both classification and the osmium pre-filter. A place needs `name` (or `brand`) and a non-excluded key/value.
- **Area points:** centroid if inside, else polylabel on the largest part. Only points and areas are kept; linestrings are dropped.
- **Memory bounding:** places are spilled to per-z8-region files. Regions over `--max-bucket-mb` (default 256) are recursively split two zoom levels down. A test verifies the output is byte-identical whether or not splitting happens.

## What exists

```
src/shared/    place.ts (schema + id keys), layout.ts (R2 layout), geo.ts (tile math), query.ts (PlacesStore: nearby/get/meta)
src/builder/   build.ts (pipeline CLI), categories.ts, normalize.ts, pmtiles-writer.ts, upload.ts (R2 via S3 API, or local wrangler)
src/worker/    index.ts (routes, R2 + Cache API, optional API_TOKEN bearer auth, CORS)
scripts/       make-fixture.ts (hand-made OSM test data), make-synthetic.ts (N-node load test), refresh.sh (weekly cron)
test/          unit.test.ts, pipeline.test.ts (builds fixture with real osmium, queries via PlacesStore), fs-store.ts
```

API: `GET /v1/places/nearby?lat&lon[&radius≤2000][&limit≤100][&q][&category=a,b]`, `GET /v1/places/:id`, `GET /v1/meta`.

## Verified (in the cloud session)

- `npm test`: 29/29 pass. `npm run typecheck`: clean (two tsconfigs: Node and Worker types conflict, so `tsconfig.worker.json` is separate).
- Fixture built, loaded into wrangler's **local** R2 and queried over HTTP via `wrangler dev`. nearby, get by id, `q` with non-Latin names, category filter, 404 and 400 all correct.
- PMTiles writer: 60k-tile archive with leaf directories reads correctly with the official reader.
- Load test: 2M synthetic POI nodes → 1.7M places, 1M tiles, 46 s, about 1 GB peak RSS, 4 cores (osmium 1.16).

## NOT verified

- Any **real OSM extract** (Geofabrik was blocked from the sandbox). Real data will surface category and tag-edge cases the fixture doesn't.
- **Real R2**: multipart upload, HeadObject size check, `--prune-keep`, and the deployed Worker reading R2 and the Cache API in production. Only local wrangler R2 was used.
- **Planet** time, size and memory. README numbers are estimates.

## What's left (suggested order)

1. **Push to GitHub:** create `iandees/osm-places` (empty), then `git remote add origin git@github.com:iandees/osm-places.git && git push -u origin main`.
2. **Local smoke test with a real small extract:** `npm install`, install `osmium-tool`, download e.g. Monaco or a city from Geofabrik, then `npm run build:places -- --input X.osm.pbf`, `npm run upload -- --dir build/<v> --target local`, `npm run dev`, and query. Review the categories and the place objects it produces; adjust `categories.ts`.
3. **Country build** (e.g. Germany, about 4 GB) to calibrate time, RAM and output size. Check the densest-tile sizes (big gzip'd JSON tiles hurt latency; consider z16 or capping tile size if any are over about 1 MB).
4. **Cloudflare setup:** `wrangler r2 bucket create osm-places`, `wrangler deploy`, optionally `wrangler secret put API_TOKEN`, create an R2 S3 API token, then upload with the real target. Verify latency from the deployed Worker.
5. **Planet build** on a dedicated box (8+ cores, 32–64 GB RAM, 300 GB NVMe). Use `--index-type sparse_file_array` if RAM is tight. Then schedule `scripts/refresh.sh` weekly.
6. **Wire up the check-ins app:** store `{id, name, lat, lon, category, version}` with each check-in. On a 404 after a re-import, re-match via `/nearby?q=<old name>`.

## Possible future work

- Fill missing `addr:city`/`addr:country` with a point-in-polygon pass against admin boundaries at build time.
- Global name search (not tied to a location): a separate index (prefix-sharded on R2, or D1/Vectorize).
- Keep linear features (unclosed ways) using a midpoint.
- A Worker integration test using `@cloudflare/vitest-pool-workers` instead of the manual `wrangler dev` check.
- De-duplicate a POI node that sits inside a building way with the same name and tags.

## Gotchas learned

- `pmtiles` `getZxy()` **already decompresses** gzip tiles (uses `DecompressionStream`); don't gunzip again.
- PMTiles root directory must fit in the first 16 KiB (the reader fetches 16384 bytes for header+root); the writer enforces this with leaf directories.
- z15 tile ids span about 1.07e9 values; ids above that decode as z16.
- `osmium export` emits areas as `MultiPolygon` with the real `@type`/`@id` (way or relation), and skips untagged nodes.
- `build.ts` prints the output directory as its last stdout line; `refresh.sh` depends on that.
