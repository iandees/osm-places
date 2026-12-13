/**
 * End to end: build the fixture with the real builder (osmium + TypeScript), then query the output
 * through the same PlacesStore the Worker uses.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChunkedStore } from "../src/shared/chunked";
import { writeImportanceFile } from "../src/builder/importance";
import { toFeature } from "../src/shared/geojson";
import { MAX_CATEGORIES, MAX_Q_CHARS, MAX_QUERY_TERMS, PlacesStore, QueryError } from "../src/shared/query";
import { FsStore } from "./fs-store";

const root = mkdtempSync(join(tmpdir(), "osm-places-e2e-"));
let store: PlacesStore;
let fs: FsStore;

beforeAll(() => {
  execFileSync("npx", ["tsx", "scripts/make-fixture.ts"], { stdio: "ignore" });
  execFileSync(
    "npx",
    ["tsx", "src/builder/build.ts", "--input", "test/fixtures/sample.osm.pbf", "--out", join(root, "places"),
      "--work", join(root, "work"), "--version", "v1"],
    { stdio: "ignore" },
  );
  writeFileSync(join(root, "places", "current.json"), JSON.stringify({ version: "v1" }));
  fs = new FsStore(root);
  store = new PlacesStore(fs, "places");
}, 60_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const SF = { lat: 37.7765, lon: -122.4225 };

describe("built dataset", () => {
  it("has metadata", async () => {
    const meta = await store.meta();
    expect(meta).toMatchObject({ version: "v1", zoom: 15, places: 10, source_timestamp: "2026-12-07T00:00:00Z" });
  });

  it("finds nearby places sorted by distance, without excluded or unnamed features", async () => {
    const { places, version } = await store.nearby({ ...SF, radius: 300 });
    expect(version).toBe("v1");
    expect(places.map((p) => p.id)).toEqual(["n1", "n8"]); // ~70 m and ~88 m away
    expect(places[0].distance_m).toBeLessThan(places[1].distance_m);
  });

  it("returns normalized place objects", async () => {
    const { place } = await store.get("n1");
    expect(place).toMatchObject({
      id: "n1",
      name: "Blue Bottle Coffee",
      names: { ja: "ブルーボトルコーヒー" },
      category: "cafe",
      group: "food_drink",
      osm_tag: "amenity=cafe",
      lat: 37.776,
      lon: -122.423,
      cuisine: ["coffee_shop", "donut"],
      opening_hours: "Mo-Su 07:00-18:00",
      website: "https://example.com/bb",
      address: { housenumber: "315", street: "Linden Street", city: "San Francisco", postcode: "94102" },
    });
    // Bookkeeping tags are dropped; extracted address/name tags do not repeat in tags.
    expect(place!.tags.source).toBeUndefined();
    expect(place!.tags["addr:street"]).toBeUndefined();
    expect(place!.tags.amenity).toBe("cafe");
  });

  it("handles areas: ways and multipolygon relations, with an inside point and bbox", async () => {
    const park = (await store.get("w100")).place!;
    expect(park).toMatchObject({ name: "Alamo Square", category: "park", group: "outdoors" });
    expect(park.lat).toBeCloseTo(37.7765, 4);
    expect(park.lon).toBeCloseTo(-122.434, 4);
    expect(park.bbox).toEqual([-122.4355, 37.7755, -122.4325, 37.7775]);

    const museum = (await store.get("w101")).place!;
    // The U's centroid (in the notch) would be wrong; the point must be in one of the arms or the base.
    const inNotch = museum.lon > -122.4495 && museum.lon < -122.4475 && museum.lat > 37.7705;
    expect(inNotch).toBe(false);

    const garden = (await store.get("r200")).place!;
    expect(garden).toMatchObject({ name: "Ring Garden", category: "garden", wikidata: "Q42" });
    const inHole = garden.lon > -122.468 && garden.lon < -122.462 && garden.lat > 37.782 && garden.lat < 37.786;
    expect(inHole).toBe(false);
  });

  it("uses brand when there is no name", async () => {
    expect((await store.get("n7")).place).toMatchObject({ name: "Safeway", brand: "Safeway", brand_wikidata: "Q1508234" });
  });

  it("returns null for unknown or filtered-out ids", async () => {
    expect((await store.get("n2")).place).toBeNull(); // bench
    expect((await store.get("n3")).place).toBeNull(); // unnamed
    expect((await store.get("n999999")).place).toBeNull();
    expect((await store.get("n0")).place).toBeNull();
  });

  it("filters by text, matching accents and other languages", async () => {
    const r1 = await store.nearby({ ...SF, radius: 2000, q: "cafe umlaut" });
    expect(r1.places.map((p) => p.id)).toEqual(["n8"]);
    const tokyo = await store.nearby({ lat: 35.659, lon: 139.701, radius: 500, q: "starbucks" });
    expect(tokyo.places.map((p) => p.name)).toEqual(["スターバックス"]);
  });

  it("filters by category or group", async () => {
    const r = await store.nearby({ ...SF, radius: 2000, categories: ["transport", "park"] });
    expect(r.places.map((p) => p.id).sort()).toEqual(["n5", "w100"]);
  });

  it("validates input", async () => {
    await expect(store.nearby({ lat: 91, lon: 0 })).rejects.toBeInstanceOf(QueryError);
    await expect(store.nearby({ ...SF, radius: 50_000 })).rejects.toThrow(/radius/);
    await expect(store.nearby({ ...SF, limit: 0 })).rejects.toThrow(/limit/);
    await expect(store.get("bogus")).rejects.toThrow(/id must/);
  });

  it("serves repeat queries from cache", async () => {
    await store.nearby({ ...SF, radius: 300 });
    const before = fs.rangeReads;
    await store.nearby({ ...SF, radius: 300 });
    expect(fs.rangeReads).toBe(before);
  });

  it("produces identical output when dense regions are split into sub-buckets", () => {
    execFileSync(
      "npx",
      ["tsx", "src/builder/build.ts", "--input", "test/fixtures/sample.osm.pbf", "--out", join(root, "split"),
        "--work", join(root, "work-split"), "--version", "v1", "--max-bucket-mb", "0.0000001"],
      { stdio: "ignore" },
    );
    for (const f of ["places.pmtiles", "ids.bin", "ids.idx"]) {
      expect(readFileSync(join(root, "split", "v1", f)).equals(readFileSync(join(root, "places", "v1", f)))).toBe(true);
    }
  }, 60_000);

  describe("name search", () => {
    const names = (r: { places: { name: string }[] }) => r.places.map((p) => p.name);

    it("records the index in meta", async () => {
      expect((await store.meta()).search).toMatchObject({ terms: expect.any(Number) });
    });

    it("finds by whole word, prefix of the last word, and alt name", async () => {
      expect(names(await store.search({ q: "bakery" }))).toEqual(["Tartine Bakery"]);
      expect(names(await store.search({ q: "tartine bak" }))).toEqual(["Tartine Bakery"]);
      expect(names(await store.search({ q: "tart" }))).toEqual(["Tartine Bakery"]);
    });

    it("treats a trailing space as a finished word", async () => {
      expect((await store.search({ q: "tart " })).places).toEqual([]);
      expect(names(await store.search({ q: "tartine " }))).toEqual(["Tartine Bakery"]);
    });

    it("ignores accents and case, and matches names in other languages", async () => {
      expect(names(await store.search({ q: "CAFE UMLAUT" }))).toEqual(["Café Ümlaut"]);
      expect(names(await store.search({ q: "ブルーボトル" }))).toEqual(["Blue Bottle Coffee"]);
    });

    it("finds CJK names by character pairs", async () => {
      expect(names(await store.search({ q: "渋谷" }))).toEqual(["渋谷"]);
      expect(names(await store.search({ q: "スターバ" }))).toEqual(["スターバックス"]);
    });

    it("returns nothing for unknown words, and requires every word", async () => {
      expect((await store.search({ q: "zzzzzz" })).places).toEqual([]);
      expect((await store.search({ q: "tartine alamo" })).places).toEqual([]);
    });

    it("prefers nearby matches but still finds faraway ones", async () => {
      const tokyo = await store.search({ q: "starbucks", lat: 35.66, lon: 139.7 });
      expect(tokyo.places[0].distance_m).toBeLessThan(1000);
      const fromSF = await store.search({ q: "starbucks", ...SF });
      expect(fromSF.places).toHaveLength(1);
      expect(fromSF.places[0].distance_m).toBeGreaterThan(8_000_000);
      const noLoc = await store.search({ q: "starbucks" });
      expect(noLoc.places[0].distance_m).toBeUndefined();
    });

    it("applies category filters", async () => {
      expect(names(await store.search({ q: "square", categories: ["museum"] }))).toEqual([]);
      expect(names(await store.search({ q: "alamo", categories: ["outdoors"] }))).toEqual(["Alamo Square"]);
    });

    it("validates input", async () => {
      await expect(store.search({ q: "x" })).rejects.toBeInstanceOf(QueryError);
      await expect(store.search({ q: "tartine", lat: 10 })).rejects.toThrow(/together/);
      await expect(store.search({ q: "tartine", lat: 91, lon: 0 })).rejects.toThrow(/lat/);
      await expect(store.search({ q: "tartine", limit: 0 })).rejects.toThrow(/limit/);
    });
  });
  describe("chunked reads", () => {
    // Tiny chunks force reads that span chunks and the direct-read path for long ranges.
    it.each([64, 512, 128 * 1024])("gives the same answers with %i-byte chunks", async (chunkSize) => {
      const inner = new FsStore(root);
      const chunked = new PlacesStore(new ChunkedStore(inner, { chunkSize, maxChunks: 8 }), "places");
      const near = { ...SF, radius: 2000, limit: 100 };
      expect(await chunked.nearby(near)).toEqual(await store.nearby(near));
      for (const q of ["bakery", "tartine bak", "coffee"]) {
        expect(await chunked.search({ q })).toEqual(await store.search({ q }));
        expect(await chunked.search({ q, ...SF })).toEqual(await store.search({ q, ...SF }));
      }
      const some = (await store.nearby(near)).places[0];
      expect(await chunked.get(some.id)).toEqual(await store.get(some.id));
    });
  });
});

describe("dataset loading", () => {
  it("leaves no storage read running once the dataset is loaded", async () => {
    // A read that outlives the request which started it is dropped by Workers, and anything waiting on it hangs.
    let running = 0;
    const slow = {
      get: async (k: string) => { running++; await new Promise((r) => setTimeout(r, 5)); try { return await fs.get(k); } finally { running--; } },
      getRange: async (k: string, o: number, l: number) => { running++; await new Promise((r) => setTimeout(r, 30)); try { return await fs.getRange(k, o, l); } finally { running--; } },
    };
    const fresh = new PlacesStore(slow, "places");
    await fresh.meta();
    expect(running).toBe(0);
  });
});

describe("input caps", () => {
  it("rejects over-long, over-wide and over-categorized queries", async () => {
    await expect(store.search({ q: "a".repeat(MAX_Q_CHARS + 1) })).rejects.toThrow(/at most/);
    await expect(store.search({ q: Array.from({ length: MAX_QUERY_TERMS + 1 }, (_, i) => `word${i}`).join(" ") })).rejects.toThrow(/too many terms/);
    // Chinese text makes a term per character pair, so a short-looking query can still be too wide.
    await expect(store.search({ q: "東京都千代田区丸の内" })).rejects.toThrow(/too many terms/);
    const cats = Array.from({ length: MAX_CATEGORIES + 1 }, (_, i) => `c${i}`);
    await expect(store.search({ q: "bakery", categories: cats })).rejects.toThrow(/categories/);
    await expect(store.nearby({ ...SF, q: "x".repeat(MAX_Q_CHARS + 1) })).rejects.toThrow(/at most/);
    await expect(store.nearby({ ...SF, categories: cats })).rejects.toThrow(/categories/);
  });

  it("accepts queries at the limits", async () => {
    await expect(store.search({ q: "tartine bakery san francisco cafe the one two" })).resolves.toBeDefined();
    await expect(store.search({ q: "a".repeat(MAX_Q_CHARS) })).resolves.toBeDefined();
  });
});

describe("importance and champion lists", () => {
  const root2 = mkdtempSync(join(tmpdir(), "osm-places-rank-"));
  let ranked: PlacesStore;
  let plain: PlacesStore;
  // 100 cafes with the same name word, each in its own z15 tile (more than the 40 an unlocated search reads);
  // three are linked to Wikidata items with 150, 20 and 2 Wikipedia articles.
  const LINKED: Record<number, string> = { 97: "Q9001", 61: "Q9002", 3: "Q9003" };

  beforeAll(() => {
    const nodes = Array.from({ length: 100 }, (_, i) => {
      const wd = LINKED[i] ? `<tag k="wikidata" v="${LINKED[i]}"/>` : "";
      return `<node id="${1000 + i}" version="1" lat="${(40 + i * 0.03).toFixed(4)}" lon="-100"><tag k="amenity" v="cafe"/><tag k="name" v="Springfield Cafe ${i}"/>${wd}</node>`;
    });
    writeFileSync(join(root2, "cafes.osm"), `<osm version="0.6">\n${nodes.join("\n")}\n</osm>\n`);
    execFileSync("osmium", ["cat", join(root2, "cafes.osm"), "-o", join(root2, "cafes.osm.pbf"), "--output-header=osmosis_replication_timestamp=2026-12-07T00:00:00Z"]);
    const counts = new Uint8Array(10_000);
    counts[9001] = 150;
    counts[9002] = 20;
    counts[9003] = 2;
    writeImportanceFile(join(root2, "importance.bin"), counts);
    const build = (out: string, extra: string[]) =>
      execFileSync("npx", ["tsx", "src/builder/build.ts", "--input", join(root2, "cafes.osm.pbf"), "--out", join(root2, out), "--work", join(root2, `work-${out}`), "--version", "v1", ...extra], { stdio: "ignore" });
    build("ranked", ["--importance", join(root2, "importance.bin")]);
    build("plain", []);
    for (const d of ["ranked", "plain"]) writeFileSync(join(root2, d, "current.json"), JSON.stringify({ version: "v1" }));
    ranked = new PlacesStore(new FsStore(root2), "ranked");
    plain = new PlacesStore(new FsStore(root2), "plain");
  }, 90_000);
  afterAll(() => rmSync(root2, { recursive: true, force: true }));

  it("stores importance on linked places only, and records champions in meta", async () => {
    const all = (await ranked.search({ q: "springfield cafe", lat: 41.5, lon: -100, limit: 100 })).places;
    expect(all).toHaveLength(100);
    const imp = Object.fromEntries(all.filter((p) => p.importance).map((p) => [p.name, p.importance]));
    expect(Object.keys(imp).sort()).toEqual(["Springfield Cafe 3", "Springfield Cafe 61", "Springfield Cafe 97"]);
    expect(imp["Springfield Cafe 97"]).toBeGreaterThan(imp["Springfield Cafe 61"]!);
    expect(imp["Springfield Cafe 61"]).toBeGreaterThan(imp["Springfield Cafe 3"]!);
    expect((await ranked.meta()).search?.champions).toBeGreaterThan(0);
    expect((await plain.meta()).search?.champions).toBeUndefined();
  });

  it("finds the important places first when no location is given", async () => {
    const top = (await ranked.search({ q: "springfield", limit: 3 })).places.map((p) => p.name);
    expect(top).toEqual(["Springfield Cafe 97", "Springfield Cafe 61", "Springfield Cafe 3"]);
  });

  it("still answers on an index without champions", async () => {
    const first = (await plain.search({ q: "springfield", limit: 3 })).places.map((p) => p.name);
    expect(first).toHaveLength(3);
    // Without champions the 40 tiles read are arbitrary, so the important cafes do not come first.
    expect(first).not.toEqual(["Springfield Cafe 97", "Springfield Cafe 61", "Springfield Cafe 3"]);
  });

  it("leaves located search ordered by distance", async () => {
    const r = await ranked.search({ q: "springfield", lat: 40.0, lon: -100, limit: 3 });
    expect(r.places.map((p) => p.name)).toEqual(["Springfield Cafe 0", "Springfield Cafe 1", "Springfield Cafe 2"]);
  });
});

describe("campus areas", () => {
  const root3 = mkdtempSync(join(tmpdir(), "osm-places-campus-"));
  let campus: PlacesStore;
  let noAreas: PlacesStore;

  // lon -100, lat 40: a degree of longitude is about 85 km, of latitude 111 km.
  const rect = (id: number, w: number, s: number, e: number, n: number, tags: Record<string, string>, nodeBase: number) => {
    const corners: Array<[number, number]> = [[w, s], [e, s], [e, n], [w, n]];
    const nodes = corners.map(([x, y], i) => `<node id="${nodeBase + i}" version="1" lat="${y}" lon="${x}"/>`);
    const tagXml = Object.entries(tags).map(([k, v]) => `<tag k="${k}" v="${v}"/>`).join("");
    const way = `<way id="${id}" version="1">${[0, 1, 2, 3, 0].map((i) => `<nd ref="${nodeBase + i}"/>`).join("")}${tagXml}</way>`;
    return { nodes: nodes.join("\n"), way };
  };
  const cafe = (id: number, lat: number, lon: number, name: string) =>
    `<node id="${id}" version="1" lat="${lat}" lon="${lon}"><tag k="amenity" v="cafe"/><tag k="name" v="${name}"/></node>`;

  beforeAll(() => {
    const reserve = rect(9001, -100.02, 39.99, -99.97, 40.02, { leisure: "nature_reserve", name: "Big Reserve" }, 9100); // ~4 km
    const uni = rect(9002, -100.0, 40.0, -99.992, 40.006, { amenity: "university", name: "Campus University" }, 9200); // ~700 m
    const small = rect(9003, -99.9, 40.05, -99.8978, 40.052, { amenity: "college", name: "Tiny College" }, 9300); // ~200 m
    const xml = `<osm version="0.6">
${reserve.nodes}
${uni.nodes}
${small.nodes}
${cafe(9400, 40.003, -99.996, "Cafe On Campus")}
${cafe(9401, 40.01, -99.99, "Cafe In Reserve")}
${cafe(9402, 40.1, -99.9, "Cafe Far Away")}
${cafe(9403, 40.051, -99.899, "Cafe At Tiny College")}
${reserve.way}
${uni.way}
${small.way}
</osm>
`;
    writeFileSync(join(root3, "campus.osm"), xml);
    execFileSync("osmium", ["cat", join(root3, "campus.osm"), "-o", join(root3, "campus.osm.pbf"), "--output-header=osmosis_replication_timestamp=2026-12-07T00:00:00Z"]);
    execFileSync("npx", ["tsx", "src/builder/build.ts", "--input", join(root3, "campus.osm.pbf"), "--out", join(root3, "campus"), "--work", join(root3, "work"), "--version", "v1"], { stdio: "ignore" });
    writeFileSync(join(root3, "campus", "current.json"), JSON.stringify({ version: "v1" }));
    campus = new PlacesStore(new FsStore(root3), "campus");
    // The same data with the areas archive taken away, as an older dataset would be.
    execFileSync("cp", ["-r", join(root3, "campus"), join(root3, "old")]);
    const meta = JSON.parse(readFileSync(join(root3, "old", "v1", "meta.json"), "utf8"));
    delete meta.areas;
    writeFileSync(join(root3, "old", "v1", "meta.json"), JSON.stringify(meta));
    writeFileSync(join(root3, "old", "current.json"), JSON.stringify({ version: "v1" }));
    noAreas = new PlacesStore(new FsStore(root3), "old");
  }, 90_000);
  afterAll(() => rmSync(root3, { recursive: true, force: true }));

  const byName = async (q: string) => (await campus.search({ q, lat: 40, lon: -100 })).places[0];

  it("nearby finds campus areas whose outline is within the radius, by distance to the nearest edge", async () => {
    // 0.002 degrees of longitude (about 171 m at lat 40) west of the university's west edge; inside the big reserve.
    const at = { lat: 40.003, lon: -100.002 };
    const wide = await campus.nearby({ ...at, radius: 300 });
    const uni = wide.places.find((p) => p.name === "Campus University");
    expect(uni).toBeDefined();
    expect(uni!.distance_m).toBeGreaterThan(160);
    expect(uni!.distance_m).toBeLessThan(182);
    expect(wide.places.find((p) => p.name === "Big Reserve")!.distance_m).toBe(0);
    // Nearest first, with the usual result shape.
    const ds = wide.places.map((p) => p.distance_m);
    expect(ds).toEqual([...ds].sort((a, b) => a - b));
    expect(toFeature(uni!).geometry.type).toBe("Polygon");
    // Out of reach at a smaller radius.
    const narrow = await campus.nearby({ ...at, radius: 100 });
    expect(narrow.places.find((p) => p.name === "Campus University")).toBeUndefined();
    expect(narrow.places.find((p) => p.name === "Big Reserve")).toBeDefined();
    // containing is unchanged: it only returns areas holding the point.
    expect((await campus.containing(at.lat, at.lon)).places.map((p) => p.name)).toEqual(["Big Reserve"]);
  });

  it("nearby includes the campus areas around the point at distance 0, honoring filters", async () => {
    // Near the university's corner: inside it and the reserve, far from both of their center points.
    const at = { lat: 40.0055, lon: -99.9925, radius: 30 };
    const r = await campus.nearby(at);
    expect(r.places.map((p) => [p.name, p.distance_m])).toEqual(expect.arrayContaining([["Campus University", 0], ["Big Reserve", 0]]));
    expect(new Set(r.places.map((p) => p.id)).size).toBe(r.places.length);
    expect((await campus.nearby({ ...at, categories: ["cafe"] })).places).toEqual([]);
    expect((await campus.nearby({ ...at, q: "university" })).places.map((p) => p.name)).toEqual(["Campus University"]);
    expect((await noAreas.nearby(at)).places).toEqual([]);
  });

  it("records the areas archive in meta", async () => {
    expect((await campus.meta()).areas).toMatchObject({ areas: 2, zooms: [12, 10, 8, 6] });
  });

  it("keeps an outline for campus-class areas of at least 300 m, and only a bbox for smaller ones", async () => {
    const uni = await byName("campus university");
    expect(uni.shape?.type).toBe("Polygon");
    expect(uni.bbox).toBeDefined();
    const tiny = await byName("tiny college");
    expect(tiny.bbox).toBeDefined();
    expect(tiny.shape).toBeUndefined();
    expect((await byName("big reserve")).shape).toBeDefined();
  });

  it("lists the campus-class areas a place lies inside, smallest first", async () => {
    expect((await byName("cafe on campus")).within?.map((w) => w.name)).toEqual(["Campus University", "Big Reserve"]);
    expect((await byName("cafe in reserve")).within?.map((w) => w.name)).toEqual(["Big Reserve"]);
    expect((await byName("cafe far away")).within).toBeUndefined();
    expect((await byName("cafe at tiny college")).within).toBeUndefined();
    const parent = (await byName("cafe on campus")).within![0];
    expect(parent).toEqual({ id: "w9002", name: "Campus University", category: "university" });
  });

  it("lists areas inside other areas", async () => {
    expect((await byName("campus university")).within?.map((w) => w.name)).toEqual(["Big Reserve"]);
    expect((await byName("big reserve")).within).toBeUndefined();
  });

  it("finds the areas containing a point, smallest first", async () => {
    const inside = await campus.containing(40.003, -99.996);
    expect(inside.places.map((p) => p.name)).toEqual(["Campus University", "Big Reserve"]);
    expect(inside.places[0].shape).toBeDefined();
    expect((await campus.containing(40.01, -99.99)).places.map((p) => p.name)).toEqual(["Big Reserve"]);
    // Inside the university's bbox corner region but outside it: a point just past the east edge.
    expect((await campus.containing(40.003, -99.9915)).places.map((p) => p.name)).toEqual(["Big Reserve"]);
    expect((await campus.containing(40.1, -99.9)).places).toEqual([]);
    expect((await campus.containing(-33, 151)).places).toEqual([]);
  });

  it("answers with no areas for a dataset without an areas archive, and validates coordinates", async () => {
    expect((await noAreas.containing(40.003, -99.996)).places).toEqual([]);
    await expect(campus.containing(91, 0)).rejects.toThrow(/lat/);
    await expect(campus.containing(0, 181)).rejects.toThrow(/lon/);
  });

  it("returns outlines as GeoJSON geometry", async () => {
    const f = toFeature((await campus.containing(40.003, -99.996)).places[0]);
    expect(f.geometry.type).toBe("Polygon");
    expect(f.properties.center).toEqual([expect.any(Number), expect.any(Number)]);
  });
});
