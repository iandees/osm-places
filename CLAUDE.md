# osm-places

OSM planet → place/POI objects in a PMTiles archive + id index on Cloudflare R2, served by a Worker. Read `HANDOFF.md` for history, decisions and the remaining work. Read `README.md` for the design and API.

## Commands

- `npm test`: vitest (pipeline test shells out to `osmium`, which must be installed)
- `npm run typecheck`: checks both `tsconfig.json` (Node: shared, builder, tests) and `tsconfig.worker.json` (Worker types)
- `npm run build:places -- --input X.osm.pbf [--version v]` → `build/<version>/`
- `npm run upload -- --dir build/<version> [--target local|r2] [--prune-keep N]`
- `npm run dev`: `wrangler dev` against local R2

## Conventions

- `src/shared` must run in both Node and Workers: no `node:` imports there.
- Changing the on-R2 layout or the Place shape means bumping `FORMAT` in `src/shared/layout.ts`.
- Category rules live only in `src/builder/categories.ts` (they also generate the osmium filter).
