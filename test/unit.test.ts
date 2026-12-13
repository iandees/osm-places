import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { PMTiles, tileIdToZxy, zxyToTileId, type Source } from "pmtiles";
import { afterAll, describe, expect, it } from "vitest";
import { classify } from "../src/builder/categories";
import { representativePoint } from "../src/builder/normalize";
import { Compression, PMTilesWriter } from "../src/builder/pmtiles-writer";
import { ChunkedStore } from "../src/shared/chunked";
import { parseQid, placeImportance, scoreFromSitelinks } from "../src/builder/importance";
import { ByteWriter, CHAMPIONS, splitChampions, writeChampions, writePostingList } from "../src/shared/names-format";
import { haversineMeters, latToTileY, lonToTileX, tilesCoveringCircle } from "../src/shared/geo";
import { keyToPlaceId, placeIdToKey } from "../src/shared/place";
import { normalizeText, textMatcher } from "../src/shared/query";
import { FsStore } from "./fs-store";

const tmp = mkdtempSync(join(tmpdir(), "osm-places-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("place ids", () => {
  it("round-trips through the numeric key, including ids beyond 2^32", () => {
    for (const id of ["n1", "w456", "r789", "n12999999999", "w1400000000"]) {
      expect(keyToPlaceId(placeIdToKey(id)!)).toBe(id);
    }
    expect(placeIdToKey("x1")).toBeNull();
    expect(placeIdToKey("n")).toBeNull();
    expect(placeIdToKey("n12a")).toBeNull();
  });
  it("orders by id then type", () => {
    expect(placeIdToKey("n5")!).toBeLessThan(placeIdToKey("w5")!);
    expect(placeIdToKey("r5")!).toBeLessThan(placeIdToKey("n6")!);
  });
});

describe("classify", () => {
  it("maps known values and renames where configured", () => {
    expect(classify({ amenity: "cafe" })).toEqual({ category: "cafe", group: "food_drink", osm_tag: "amenity=cafe" });
    expect(classify({ aeroway: "aerodrome" })?.category).toBe("airport");
    expect(classify({ shop: "bakery" })).toMatchObject({ category: "bakery", group: "shopping" });
  });
  it("skips excluded values but falls through to other keys", () => {
    expect(classify({ amenity: "bench" })).toBeNull();
    expect(classify({ amenity: "parking", shop: "car" })?.osm_tag).toBe("shop=car");
  });
  it("only takes tourism=information when it is an office", () => {
    expect(classify({ tourism: "information", information: "board" })).toBeNull();
    expect(classify({ tourism: "information", information: "office" })?.category).toBe("visitor_center");
  });
  it("uses the first of multiple values", () => {
    expect(classify({ amenity: "cafe;bar" })?.category).toBe("cafe");
  });
  it("ignores keys without default group for unlisted values", () => {
    expect(classify({ railway: "rail" })).toBeNull();
  });
});

describe("representativePoint", () => {
  const inside = (pt: [number, number], ring: Array<[number, number]>) => {
    let c = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if (yi > pt[1] !== yj > pt[1] && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) c = !c;
    }
    return c;
  };
  it("uses the centroid for convex shapes", () => {
    const sq: Array<[number, number]> = [[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]];
    const [x, y] = representativePoint([[sq]]);
    expect(x).toBeCloseTo(1);
    expect(y).toBeCloseTo(1);
  });
  it("stays inside a U shape", () => {
    const u: Array<[number, number]> = [[0, 0], [3, 0], [3, 3], [2, 3], [2, 1], [1, 1], [1, 3], [0, 3], [0, 0]];
    const p = representativePoint([[u]]);
    expect(inside(p, u)).toBe(true);
  });
  it("avoids holes and picks the largest part", () => {
    const outer: Array<[number, number]> = [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]];
    const hole: Array<[number, number]> = [[2, 2], [8, 2], [8, 8], [2, 8], [2, 2]];
    const small: Array<[number, number]> = [[20, 20], [21, 20], [21, 21], [20, 21], [20, 20]];
    const p = representativePoint([[small], [outer, hole]]);
    expect(inside(p, outer) && !inside(p, hole)).toBe(true);
  });
});

describe("geo", () => {
  it("computes tiles", () => {
    expect([lonToTileX(-122.4194, 15), latToTileY(37.7749, 15)]).toEqual([5241, 12665]);
    expect(lonToTileX(180, 4)).toBe(15);
    expect(latToTileY(-90, 4)).toBe(15);
  });
  it("haversine is sane", () => {
    expect(haversineMeters(0, 0, 0, 1)).toBeGreaterThan(111_000);
    expect(haversineMeters(0, 0, 0, 1)).toBeLessThan(111_400);
  });
  it("covers a circle with the tiles that contain its edge points", () => {
    const lat = 37.7749, lon = -122.4194, r = 1500;
    const tiles = new Set(tilesCoveringCircle(lat, lon, r, 15).map((t) => t.join("/")));
    for (let a = 0; a < 360; a += 10) {
      const dLat = ((r * 0.999) / 6_371_008.8) * (180 / Math.PI) * Math.sin((a * Math.PI) / 180);
      const dLon = (((r * 0.999) / 6_371_008.8) * (180 / Math.PI) * Math.cos((a * Math.PI) / 180)) / Math.cos((lat * Math.PI) / 180);
      const key = `15/${lonToTileX(lon + dLon, 15)}/${latToTileY(lat + dLat, 15)}`;
      expect(tiles.has(key)).toBe(true);
    }
  });
  it("wraps across the antimeridian", () => {
    const xs = new Set(tilesCoveringCircle(0, 179.999, 1000, 15).map((t) => t[1]));
    expect(xs.has(0)).toBe(true);
    expect(xs.has(2 ** 15 - 1)).toBe(true);
  });
});

describe("text matching", () => {
  it("normalizes accents, case and punctuation", () => {
    expect(normalizeText("Café  Ümlaut-Bar!")).toBe("cafe umlaut bar");
  });
  it("ranks exact > prefix > word > tokens", () => {
    const base = { id: "n1", category: "cafe", group: "food_drink", osm_tag: "", lat: 0, lon: 0, tags: {} };
    const m = textMatcher("blue bottle");
    expect(m({ ...base, name: "Blue Bottle" })).toBe(4);
    expect(m({ ...base, name: "Blue Bottle Coffee" })).toBe(3);
    expect(m({ ...base, name: "The Blue Bottle" })).toBe(2);
    expect(m({ ...base, name: "Bottle of Blue" })).toBe(1);
    expect(m({ ...base, name: "Starbucks" })).toBe(0);
    expect(textMatcher("starbucks")({ ...base, name: "スターバックス", names: { en: "Starbucks" } })).toBe(4);
  });
});

describe("PMTilesWriter", () => {
  it("writes archives the reference reader can read, including leaf directories", async () => {
    // 60k scattered z15 tiles is enough to overflow the 16 KiB root and force leaf directories.
    // Irregular gaps so the directory does not compress away.
    const ids: number[] = [];
    let id = zxyToTileId(15, 0, 0);
    let seed = 42;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let i = 0; i < 60_000; i++) ids.push((id += 1 + Math.floor(rand() * 10_000)));
    const path = join(tmp, "stress.pmtiles");
    const w = new PMTilesWriter(path);
    for (const id of ids) await w.addTile(id, gzipSync(Buffer.from(`[${id}]`)));
    await w.finish({
      tileType: 0, tileCompression: Compression.Gzip, minZoom: 15, maxZoom: 15,
      bounds: [-180, -85, 180, 85], center: [0, 0, 15], metadata: { name: "stress" },
    });

    const store = new FsStore(tmp);
    const source: Source = {
      getKey: () => "stress.pmtiles",
      getBytes: async (o, l) => ({ data: await store.getRange("stress.pmtiles", o, l) }),
    };
    const archive = new PMTiles(source);
    const header = await archive.getHeader();
    expect(header.numTileEntries).toBe(60_000);
    expect(header.leafDirectoryLength).toBeGreaterThan(0);
    expect(await archive.getMetadata()).toEqual({ name: "stress" });
    for (const id of [ids[0], ids[1], ids[12345], ids[59_999]]) {
      const [z, x, y] = tileIdToZxy(id);
      const res = await archive.getZxy(z, x, y);
      expect(new TextDecoder().decode(res!.data)).toBe(`[${id}]`);
    }
    const [z, x, y] = tileIdToZxy(ids[100] + 1);
    expect(await archive.getZxy(z, x, y)).toBeUndefined();
  });

  it("rejects out-of-order tiles", async () => {
    const w = new PMTilesWriter(join(tmp, "bad.pmtiles"));
    await w.addTile(10, new Uint8Array([1]));
    await expect(w.addTile(10, new Uint8Array([1]))).rejects.toThrow(/ascending/);
    await w.abort();
  });
});

describe("geojson", () => {
  const place = { id: "w1", name: "Park", category: "park", group: "outdoors", osm_tag: "leisure=park", lat: 10, lon: 20, bbox: [19, 9, 21, 11] as [number, number, number, number], tags: {}, distance_m: 5 };
  it("puts lon,lat in the geometry and the rest in properties", async () => {
    const { toFeature, toFeatureCollection } = await import("../src/shared/geojson");
    const f = toFeature(place);
    expect(f).toMatchObject({ type: "Feature", id: "w1", geometry: { type: "Point", coordinates: [20, 10] }, bbox: [19, 9, 21, 11] });
    expect(f.properties).toMatchObject({ name: "Park", distance_m: 5 });
    expect(f.properties).not.toHaveProperty("lat");
    expect(f.properties).not.toHaveProperty("bbox");
    expect(toFeatureCollection("v1", [place])).toMatchObject({ type: "FeatureCollection", version: "v1" });
  });
});

describe("name index format", () => {
  it("tokenizes names and queries consistently", async () => {
    const { indexTerms, queryTerms } = await import("../src/shared/names-format");
    expect(indexTerms("McDonald's Café-Ümlaut 7")).toEqual(["mcdonald", "cafe", "umlaut"]);
    expect(indexTerms("東京タワー")).toEqual(["東京", "京タ", "タワ", "ワー"]);
    expect(queryTerms("cafe um")).toEqual([
      { text: "cafe", prefix: false },
      { text: "um", prefix: true },
    ]);
    expect(queryTerms("cafe ")).toEqual([{ text: "cafe", prefix: false }]);
    expect(queryTerms("東京タ")).toEqual([
      { text: "東京", prefix: false },
      { text: "京タ", prefix: false },
    ]);
    expect(queryTerms("a")).toEqual([]);
  });

  it("round-trips posting lists, reading only blocks inside a window", async () => {
    const f = await import("../src/shared/names-format");
    for (const n of [1, 5, 256, 257, 5000]) {
      const ids = Array.from({ length: n }, (_, i) => 1_000_000 + i * 37 + (i % 5));
      const w = new f.ByteWriter();
      f.writePostingList(w, ids, 0, n);
      const bytes = w.view();
      const header = f.readPostingHeader(bytes)!;
      expect(header.n).toBe(n);
      const ranges: Array<[number, number]> = [[1_000_000 + 1000 * 37, 1_000_000 + 1200 * 37]];
      const want = ids.filter((id) => f.inRanges(ranges, id));
      if (!header.blocks) continue;
      const got: number[] = [];
      for (const [i, b] of header.blocks.entries()) {
        const hi = i + 1 < header.blocks.length ? header.blocks[i + 1].first - 1 : Infinity;
        if (!f.overlapsRanges(ranges, b.first, hi)) continue;
        const start = header.bodyStart + b.bodyOffset;
        f.decodeIds(bytes.subarray(start, start + b.bodyLength), b.count, b.first, ranges, got);
      }
      expect(got).toEqual(want);
    }
  });

  it("covers every point in a circle with tile id ranges", async () => {
    const { tileIdRangesCoveringCircle, tileIdFor, worldTileRange } = await import("../src/shared/geo");
    const { inRanges } = await import("../src/shared/names-format");
    for (const [lat, lon, r] of [[37.77, -122.42, 2000], [52.37, 4.9, 50_000], [-0.5, 179.9, 250_000], [64, -20, 1_500_000]] as const) {
      const ranges = tileIdRangesCoveringCircle(lat, lon, r, 15);
      for (let k = 0; k < 200; k++) {
        const ang = Math.random() * 2 * Math.PI;
        const d = Math.sqrt(Math.random()) * r * 0.98;
        const plat = lat + ((d * Math.cos(ang)) / 111_320);
        const plon = lon + ((d * Math.sin(ang)) / (111_320 * Math.cos((lat * Math.PI) / 180)));
        const wrapped = ((plon + 540) % 360) - 180;
        expect(inRanges(ranges, tileIdFor(wrapped, plat, 15))).toBe(true);
      }
    }
    expect(tileIdRangesCoveringCircle(0, 0, 1e9, 15)).toEqual([worldTileRange(15)]);
  });
});

describe("docs page", () => {
  it("includes a playground whose script parses", async () => {
    const { docsHtml } = await import("../src/worker/docs");
    const html = docsHtml("https://example.test");
    expect(html).toContain('id="pg-send"');
    const script = /<script>([\s\S]*)<\/script>/.exec(html)![1];
    expect(() => new Function(script)).not.toThrow();
    expect(html).toContain("/v1/places/search");
  });
});

describe("ChunkedStore", () => {
  const dir = mkdtempSync(join(tmpdir(), "osm-places-chunked-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const bytes = Uint8Array.from({ length: 1000 }, (_, i) => (i * 7) % 251);
  writeFileSync(join(dir, "f.bin"), bytes);
  const read = async (s: ChunkedStore, o: number, l: number) => new Uint8Array(await s.getRange("f.bin", o, l));

  it("returns exactly the requested bytes across chunk boundaries and at the end of the object", async () => {
    const s = new ChunkedStore(new FsStore(dir), { chunkSize: 64, maxChunksPerRead: 4 });
    for (const [o, l] of [[0, 1], [10, 20], [60, 10], [63, 2], [64, 64], [100, 200], [990, 10], [995, 50], [0, 1000], [500, 0]]) {
      expect(await read(s, o, l), `${o}+${l}`).toEqual(bytes.slice(o, o + l));
    }
  });

  it("reads each chunk once and shares concurrent reads", async () => {
    const inner = new FsStore(dir);
    const s = new ChunkedStore(inner, { chunkSize: 128 });
    await Promise.all([read(s, 0, 10), read(s, 20, 10), read(s, 100, 20), read(s, 5, 5)]);
    expect(inner.rangeReads).toBe(1); // all four fall in bytes 0-127: one fetch
    await read(s, 130, 10); // next chunk
    await read(s, 0, 5); // already held
    expect(inner.rangeReads).toBe(2);
    expect(s.stats.fetches).toBe(2);
  });

  it("reads long ranges directly and evicts old chunks", async () => {
    const inner = new FsStore(dir);
    const s = new ChunkedStore(inner, { chunkSize: 16, maxChunks: 2, maxChunksPerRead: 2 });
    expect(await read(s, 0, 100)).toEqual(bytes.slice(0, 100));
    expect(inner.rangeReads).toBe(1);
    await read(s, 0, 4);
    await read(s, 16, 4);
    await read(s, 32, 4); // evicts chunk 0
    await read(s, 0, 4);
    expect(inner.rangeReads).toBe(1 + 4);
  });
});

describe("importance scores", () => {
  it("grows with the logarithm of the article count and saturates", () => {
    expect(scoreFromSitelinks(0)).toBe(0);
    const s = [1, 5, 20, 100, 200, 5000].map(scoreFromSitelinks);
    expect(s).toEqual([...s].sort((a, b) => a - b));
    expect(s[0]).toBeGreaterThanOrEqual(1);
    expect(s[4]).toBe(100);
    expect(s[5]).toBe(100);
  });

  it("parses the first item of a wikidata tag", () => {
    expect(parseQid("Q42")).toBe(42);
    expect(parseQid("Q42;Q43")).toBe(42);
    expect(parseQid("q42")).toBeNull();
    expect(parseQid("42")).toBeNull();
    expect(parseQid(undefined)).toBeNull();
  });

  it("counts a brand item for half and an own item in full", () => {
    const table: Record<string, number> = { Q1: 80, Q2: 60 };
    const lookup = (t: string | undefined) => (t ? (table[t] ?? 0) : 0);
    expect(placeImportance("Q1", undefined, lookup)).toBe(0.8);
    expect(placeImportance(undefined, "Q2", lookup)).toBe(0.3);
    expect(placeImportance("Q1", "Q2", lookup)).toBe(0.8);
    expect(placeImportance("Q9", "Q8", lookup)).toBeUndefined();
    expect(placeImportance(undefined, undefined, lookup)).toBeUndefined();
  });
});

describe("champion trailer", () => {
  it("round-trips and leaves the list proper untouched", () => {
    const ids = Array.from({ length: 300 }, (_, i) => 1000 + i * 7);
    const w = new ByteWriter();
    writePostingList(w, ids, 0, ids.length);
    const listLength = w.length;
    const champs = [
      { tile: 1007, importance: 3 },
      { tile: 3000, importance: 100 },
    ];
    writeChampions(w, champs);
    const { list, champions } = splitChampions(w.view().slice());
    expect(list.length).toBe(listLength);
    expect(champions).toEqual(champs);
    const empty = new ByteWriter();
    writePostingList(empty, ids, 0, ids.length);
    writeChampions(empty, []);
    expect(splitChampions(empty.view().slice()).champions).toEqual([]);
    expect(CHAMPIONS).toBeGreaterThan(0);
  });
});
