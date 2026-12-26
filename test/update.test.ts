/**
 * Updating a build with a diff must give what a full build of the new data gives. Both are made with the real
 * tools (osmium derive-changes for the diff) and compared file by file.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ApiElement, FetchElements } from "../src/builder/osm-api";
import { openTiles } from "../src/builder/pmtiles-read";
import { diffsSince, parseState, sequencePath } from "../src/builder/replication";
import { parseOpl, update, type UpdateResult } from "../src/builder/update";
import { PlacesStore } from "../src/shared/query";
import type { Place } from "../src/shared/place";
import { FsStore } from "./fs-store";

type Tags = Record<string, string>;
interface Node { id: number; lat: number; lon: number; tags?: Tags; v?: number }
interface Way { id: number; refs: number[]; tags?: Tags; v?: number }
interface Rel { id: number; ways: number[]; tags: Tags; v?: number }
interface Data { nodes: Node[]; ways: Way[]; rels: Rel[] }

const attr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
const tagXml = (t: Tags = {}) => Object.entries(t).map(([k, v]) => `<tag k="${attr(k)}" v="${attr(v)}"/>`).join("");
const meta = (v = 1) => `version="${v}" timestamp="2026-12-0${v}T00:00:00Z"`;
const toXml = (d: Data) =>
  `<osm version="0.6">\n` +
  [...d.nodes].sort((a, b) => a.id - b.id).map((n) => `<node id="${n.id}" ${meta(n.v)} lat="${n.lat}" lon="${n.lon}">${tagXml(n.tags)}</node>`).join("\n") +
  [...d.ways].sort((a, b) => a.id - b.id).map((w) => `<way id="${w.id}" ${meta(w.v)}>${w.refs.map((r) => `<nd ref="${r}"/>`).join("")}${tagXml(w.tags)}</way>`).join("\n") +
  [...d.rels].sort((a, b) => a.id - b.id).map((r) => `<relation id="${r.id}" ${meta(r.v)}>${r.ways.map((w) => `<member type="way" ref="${w}" role="outer"/>`).join("")}${tagXml(r.tags)}</relation>`).join("\n") +
  `\n</osm>\n`;

/** Corner nodes of a square, and the closed way ref list over them. */
function square(firstId: number, lat: number, lon: number, size: number): { nodes: Node[]; refs: number[] } {
  const at = [[0, 0], [0, 1], [1, 1], [1, 0]];
  const nodes = at.map(([y, x], i) => ({ id: firstId + i, lat: +(lat + y * size).toFixed(6), lon: +(lon + x * size).toFixed(6) }));
  return { nodes, refs: [...nodes.map((n) => n.id), firstId] };
}

const cafe = (id: number, lat: number, lon: number, name: string, extra: Tags = {}, v = 1): Node => ({ id, lat, lon, v, tags: { amenity: "cafe", name, ...extra } });

const park = square(100, 40.01, -100.01, 0.002);
const loose = square(200, 40.02, -100.02, 0.002); // untagged nodes and no way yet
const ring = square(300, 40.03, -100.03, 0.002); // an untagged way, later used by a new relation
const campus = square(400, 40.05, -100.05, 0.008);
const closing = square(500, 40.07, -100.07, 0.008);
const newPark = square(600, 40.09, -100.09, 0.002);
const newUni = square(700, 40.11, -100.11, 0.008);

const before: Data = {
  nodes: [
    // Far corners that never change, so the dataset bounds stay put.
    cafe(1, 39, -101, "South West Cafe"),
    cafe(2, 41, -99, "North East Cafe"),
    cafe(3, 40.0, -100.0, "Old Name", { opening_hours: "24/7" }),
    cafe(4, 40.0001, -100.0001, "Goes Away"),
    cafe(5, 40.0002, -100.0002, "Moves"),
    cafe(6, 40.0003, -100.0003, "Loses Its Name"),
    { id: 7, lat: 40.0004, lon: -100.0004, tags: { shop: "convenience" } },
    cafe(8, 40.2, -100.2, "Alone In Its Tile"),
    cafe(9, 40.054, -100.046, "Campus Cafe"),
    ...park.nodes, ...loose.nodes, ...ring.nodes, ...campus.nodes, ...closing.nodes,
  ],
  ways: [
    { id: 10, refs: park.refs, tags: { leisure: "park", name: "Old Park" } },
    { id: 30, refs: ring.refs },
    { id: 40, refs: campus.refs, tags: { amenity: "university", name: "State University" } },
    { id: 50, refs: closing.refs, tags: { amenity: "college", name: "Closing College" } },
  ],
  rels: [],
};

const after: Data = {
  nodes: [
    before.nodes[0],
    before.nodes[1],
    cafe(3, 40.0, -100.0, "New Name, = 100% “new”", { opening_hours: "24/7", "name:ja": "新しい" }, 2),
    cafe(5, 40.15, -100.15, "Moves", {}, 2),
    { id: 6, lat: 40.0003, lon: -100.0003, v: 2, tags: { amenity: "cafe" } },
    { id: 7, lat: 40.0004, lon: -100.0004, v: 2, tags: { shop: "convenience", name: "Now Named" } },
    cafe(9, 40.054, -100.046, "Campus Cafe", { cuisine: "coffee_shop" }, 2),
    cafe(20, 40.0005, -100.0005, "Brand New Cafe"),
    cafe(21, 40.114, -100.106, "New Campus Cafe"),
    ...park.nodes, ...loose.nodes, ...ring.nodes, ...campus.nodes, ...closing.nodes, ...newPark.nodes, ...newUni.nodes,
  ],
  ways: [
    { id: 10, refs: park.refs, v: 2, tags: { leisure: "park", name: "Renamed Park" } },
    { id: 20, refs: loose.refs, tags: { leisure: "park", name: "Park From Old Nodes" } },
    { id: 30, refs: ring.refs },
    { id: 40, refs: campus.refs, v: 2, tags: { amenity: "university", name: "Tech University" } },
    { id: 60, refs: newPark.refs, tags: { leisure: "park", name: "Park From New Nodes" } },
    { id: 70, refs: newUni.refs, tags: { amenity: "university", name: "New University" } },
  ],
  rels: [{ id: 80, ways: [30], tags: { type: "multipolygon", leisure: "garden", name: "Relation Garden" } }],
};

const root = mkdtempSync(join(tmpdir(), "osm-places-update-"));
const p = (...parts: string[]) => join(root, ...parts);
const fetched: Array<[string, number[]]> = [];
/** Stands in for the OSM API, answering from the new data. */
const api: FetchElements = async (type, ids) => {
  if (ids.length) fetched.push([type, [...ids].sort((a, b) => a - b)]);
  return ids.map((id): ApiElement => {
    if (type === "node") {
      const n = after.nodes.find((x) => x.id === id)!;
      return { type, id, lat: n.lat, lon: n.lon };
    }
    return { type, id, nodes: after.ways.find((x) => x.id === id)!.refs };
  });
};
let result: UpdateResult;

beforeAll(async () => {
  for (const [name, data] of [["before", before], ["after", after]] as const) {
    writeFileSync(p(`${name}.osm`), toXml(data));
    execFileSync("osmium", ["cat", p(`${name}.osm`), "-o", p(`${name}.osm.pbf`), "--output-header=osmosis_replication_timestamp=2026-12-01T00:00:00Z"]);
  }
  execFileSync("osmium", ["derive-changes", p("before.osm.pbf"), p("after.osm.pbf"), "-o", p("changes.osc.gz")]);
  const build = (name: string, out: string) =>
    execFileSync("npx", ["tsx", "src/builder/build.ts", "--input", p(`${name}.osm.pbf`), "--out", p(out), "--work", p(`work-${out}`), "--version", "v2"], { stdio: "ignore" });
  build("before", "base");
  build("after", "full");
  result = (await update({ base: p("base", "v2"), out: p("patched"), work: p("work"), version: "v2", changes: [p("changes.osc.gz")], fetchElements: api }))!;
  for (const d of ["patched", "full"]) writeFileSync(p(d, "current.json"), JSON.stringify({ version: "v2" }));
}, 120_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const read = (dir: string, file: string) => readFileSync(p(dir, "v2", file));
const json = (dir: string) => JSON.parse(read(dir, "meta.json").toString());

describe("update", () => {
  it("counts what it did", () => {
    expect(result).toMatchObject({ added: 7, changed: 5, removed: 4, unresolved: 0 });
  });

  it.each(["places.pmtiles", "ids.bin", "ids.idx", "names.idx", "names.dict", "names.post"])("writes the same %s as a full build", (file) => {
    expect(read("patched", file).equals(read("full", file))).toBe(true);
  });

  it("has the same areas and counts as a full build", () => {
    const areas = (dir: string) => {
      const t = openTiles(p(dir, "v2", "areas.pmtiles"));
      const out = Array.from(t.ids, (id, i) => [id, (JSON.parse(t.read(i).toString()) as Place[]).sort((a, b) => (a.id < b.id ? -1 : 1))]);
      t.close();
      return out;
    };
    expect(areas("patched")).toEqual(areas("full"));
    const { places, tiles, id_blocks, bounds, search, areas: a } = json("full");
    expect(json("patched")).toMatchObject({ places, tiles, id_blocks, bounds, search, areas: a, base_version: "v2", source_timestamp: "2026-12-02T00:00:00Z" });
  });

  it("asks the API only for what the changes do not contain", () => {
    expect(fetched).toEqual([["way", [30]], ["node", [...loose.nodes, ...ring.nodes].map((n) => n.id)]]);
  });

  it("answers queries from the patched data", async () => {
    const store = new PlacesStore(new FsStore(root), "patched");
    expect((await store.get("n4")).place).toBeNull();
    expect((await store.get("w50")).place).toBeNull();
    expect((await store.get("r80")).place?.name).toBe("Relation Garden");
    expect((await store.get("n21")).place?.within?.map((w) => w.name)).toEqual(["New University"]);
    expect((await store.search({ q: "brand new" })).places.map((x) => x.id)).toEqual(["n20"]);
  });

  it("will not apply planet diffs to a regional build", async () => {
    await expect(update({ base: p("base", "v2"), out: p("other"), work: p("work"), version: "v3" })).rejects.toThrow(/cover the planet/);
  });

  it("refuses to overwrite a version", async () => {
    await expect(update({ base: p("base", "v2"), out: p("patched"), work: p("work"), version: "v2", changes: [p("changes.osc.gz")] })).rejects.toThrow(/already exists/);
  });
});

describe("replication", () => {
  const state = (seq: number, day: number) => `#comment\nsequenceNumber=${seq}\ntimestamp=2026-12-${String(day).padStart(2, "0")}T00\\:00\\:00Z\n`;
  const files: Record<string, string> = { "state.txt": state(5002, 10), "000/005/001.state.txt": state(5001, 9), "000/005/000.state.txt": state(5000, 8) };
  const fetcher = (async (url: string) => new Response(files[url.slice("http://r/".length)])) as typeof fetch;

  it("reads state files and sequence paths", () => {
    expect(parseState(state(5199, 7))).toEqual({ sequence: 5199, timestamp: "2026-12-07T00:00:00Z" });
    expect(sequencePath(5199)).toBe("000/005/199");
  });

  it("lists the diffs after a timestamp, oldest first", async () => {
    expect((await diffsSince("2026-12-08T00:00:00Z", "http://r", 14, fetcher)).map((d) => d.sequence)).toEqual([5001, 5002]);
    expect(await diffsSince("2026-12-10T00:00:00Z", "http://r", 14, fetcher)).toEqual([]);
    await expect(diffsSince("2026-12-08T00:00:00Z", "http://r", 1, fetcher)).rejects.toThrow(/full build/);
  });
});

describe("parseOpl", () => {
  it("reads escaped tags, refs, members and deletions", () => {
    expect(parseOpl("w5 v2 dV c1 t2026-12-02T00:00:00Z i1 u Tname=a%2c%%20%b Nn1,n2")).toMatchObject({ type: "w", id: 5, deleted: false, tags: { name: "a, b" }, refs: [1, 2] });
    expect(parseOpl("r6 v2 dV T Mw1@outer,n2@").members).toEqual([{ type: "w", ref: 1, role: "outer" }, { type: "n", ref: 2, role: "" }]);
    expect(parseOpl("n7 v3 dD c1 t i0 u T x y")).toMatchObject({ deleted: true });
    expect(parseOpl("n7 v3 dD c1 t i0 u T x y").lon).toBeUndefined();
  });
});
