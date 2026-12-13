// Count places per group and category in a build: tsx scripts/category-stats.ts build/<v>
import { join } from "node:path";
import { openTiles } from "../src/builder/pmtiles-read";
import type { Place } from "../src/shared/place";

const tiles = openTiles(join(process.argv[2], "places.pmtiles"));
const cats = new Map<string, { group: string; n: number }>();
const groups = new Map<string, number>();
for (let i = 0; i < tiles.ids.length; i++) {
  for (const p of JSON.parse(tiles.read(i).toString("utf8")) as Place[]) {
    groups.set(p.group, (groups.get(p.group) ?? 0) + 1);
    const c = cats.get(p.category) ?? { group: p.group, n: 0 };
    c.n++;
    cats.set(p.category, c);
  }
}
const sorted = [...cats.entries()].sort((a, b) => b[1].n - a[1].n);
console.log(JSON.stringify({
  groups: Object.fromEntries([...groups.entries()].sort((a, b) => b[1] - a[1])),
  categories: sorted.length,
  over1000: sorted.filter(([, v]) => v.n >= 1000).length,
  over100: sorted.filter(([, v]) => v.n >= 100).length,
  top: sorted.slice(0, 25).map(([k, v]) => `${k} (${v.group}) ${v.n}`),
  long_tail_sample: sorted.slice(-12).map(([k, v]) => `${k} (${v.group}) ${v.n}`),
}, null, 1));
