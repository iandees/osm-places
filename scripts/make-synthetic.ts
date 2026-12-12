/**
 * Synthetic load test input: N named POI nodes clustered around random "cities" worldwide, written as OPL
 * and converted to PBF. Used to measure builder throughput/memory without downloading a real extract.
 *   npx tsx scripts/make-synthetic.ts <count> <out.osm.pbf>
 */
import { execFileSync } from "node:child_process";
import { createWriteStream } from "node:fs";
import { once } from "node:events";

const count = Number(process.argv[2] ?? 1_000_000);
const out = process.argv[3] ?? "work/synthetic.osm.pbf";
let seed = 7;
const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
const gauss = () => Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());
const cities = Array.from({ length: 3000 }, () => ({
  lat: (rand() - 0.5) * 120, lon: (rand() - 0.5) * 360, w: rand() ** 3, sd: 0.02 + rand() * 0.15,
}));
const total = cities.reduce((s, c) => s + c.w, 0);
const kinds = ["amenity=cafe", "amenity=restaurant", "shop=bakery", "amenity=bench", "tourism=hotel", "leisure=park", "shop=clothes"];
const opl = out.replace(/\.osm\.pbf$/, ".opl");
const ws = createWriteStream(opl);
let id = 1;
for (const c of cities) {
  const n = Math.round((c.w / total) * count);
  for (let i = 0; i < n; i++, id++) {
    const lat = Math.max(-84, Math.min(84, c.lat + gauss() * c.sd));
    const lon = ((c.lon + gauss() * c.sd + 540) % 360) - 180;
    const [k, v] = kinds[id % kinds.length].split("=");
    const line = `n${id} v1 x${lon.toFixed(7)} y${lat.toFixed(7)} T${k}=${v},name=Place%20%${id},opening_hours=Mo-Fr%20%09:00-17:00,addr:street=Main%20%Street\n`;
    if (!ws.write(line)) await once(ws, "drain");
  }
}
ws.end();
await once(ws, "finish");
execFileSync("osmium", ["cat", opl, "-o", out, "--overwrite"]);
console.log(`${id - 1} nodes -> ${out}`);
