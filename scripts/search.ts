/**
 * Try the name search against a local build.
 *   tsx scripts/search.ts --dir build/nl --q "albert heijn" [--lat 52.37 --lon 4.89] [--limit 10] [--category cafe]
 */
import { mkdtempSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ChunkedStore } from "../src/shared/chunked";
import { PlacesStore } from "../src/shared/query";
import { FsStore } from "../test/fs-store";

const { values: a } = parseArgs({
  options: { dir: { type: "string" }, q: { type: "string" }, lat: { type: "string" }, lon: { type: "string" }, limit: { type: "string" }, category: { type: "string" }, chunk: { type: "boolean" } },
});
if (!a.dir || !a.q) {
  console.error('usage: search.ts --dir build/<v> --q "text" [--lat N --lon N] [--limit N] [--category a,b]');
  process.exit(2);
}
const root = mkdtempSync(join(tmpdir(), "osm-search-"));
mkdirSync(join(root, "places"));
symlinkSync(resolve(a.dir), join(root, "places", "v"));
writeFileSync(join(root, "places", "current.json"), JSON.stringify({ version: "v" }));
const fs = new FsStore(root);
const byFile: Record<string, number> = {};
const origRange = fs.getRange.bind(fs);
fs.getRange = (key, offset, length) => {
  const f = key.split("/").pop()!;
  byFile[f] = (byFile[f] ?? 0) + 1;
  return origRange(key, offset, length);
};
// Model R2: LAT_MS per read, CONC reads at once (set LAT_MS to enable).
const latMs = Number(process.env.LAT_MS ?? 0);
if (latMs) {
  const conc = Number(process.env.CONC ?? 6);
  let active = 0;
  const waiting: Array<() => void> = [];
  const inner = fs.getRange.bind(fs);
  fs.getRange = async (key, offset, length) => {
    if (active >= conc) await new Promise<void>((r) => waiting.push(r));
    active++;
    await new Promise((r) => setTimeout(r, latMs));
    try {
      return await inner(key, offset, length);
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}
const store = new PlacesStore(a.chunk ? new ChunkedStore(fs, { chunkSize: Number(process.env.CHUNK ?? 524288) }) : fs, "places"); // --chunk: read as the Worker does
const t0 = performance.now();
const { places } = await store.search({
  q: a.q,
  lat: a.lat ? Number(a.lat) : undefined,
  lon: a.lon ? Number(a.lon) : undefined,
  limit: a.limit ? Number(a.limit) : 10,
  categories: a.category?.split(","),
});
console.log(`${places.length} results in ${(performance.now() - t0).toFixed(0)} ms, reads: ${JSON.stringify(byFile)}`);
for (const p of places) console.log(`${p.id.padEnd(12)} ${p.name.slice(0, 40).padEnd(40)} ${p.category.padEnd(16)} ${p.address?.city ?? ""} ${p.distance_m !== undefined ? `${(p.distance_m / 1000).toFixed(1)} km` : ""}`);
