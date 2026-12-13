import { PMTiles, SharedPromiseCache, tileIdToZxy, type Source } from "pmtiles";
import { AREA_ZOOMS, bboxDistanceM, bboxSize, distanceToShapeM } from "./areas";
import { haversineMeters, latToTileY, lonToTileX, tileCenter, tileIdRangesCoveringCircle, tilesCoveringCircle, worldTileRange } from "./geo";
import { NameIndex, intersectSorted, unionSorted, type TermEntry } from "./names";
import { queryTerms } from "./names-format";
import {
  AREAS_FILE,
  CURRENT_FILE,
  FORMAT,
  IDS_FILE,
  IDS_INDEX_FILE,
  ID_BLOCK_RECORDS,
  ID_RECORD_BYTES,
  META_FILE,
  PLACES_FILE,
  type BuildMeta,
  type CurrentPointer,
} from "./layout";
import { placeIdToKey, type Place } from "./place";
import { normalizeText } from "./text";

export { normalizeText };

/** Minimal object storage interface: implemented over R2 in the Worker and over files in tests. */
export interface ObjectStore {
  /** Whole object, or null when it does not exist. */
  get(key: string): Promise<ArrayBuffer | null>;
  /** Exactly `length` bytes starting at `offset`. */
  getRange(key: string, offset: number, length: number): Promise<ArrayBuffer>;
}

export interface NearbyQuery {
  lat: number;
  lon: number;
  /** Meters. */
  radius?: number;
  limit?: number;
  /** Free text matched against names, alt names and brand. */
  q?: string;
  /** Category or group names; a place matches if it has any of them. */
  categories?: string[];
}

export type PlaceWithDistance = Place & { distance_m: number };

export interface SearchQuery {
  /** Words to find in names, alt names, brand and localized names. The last word may be a prefix. */
  q: string;
  /** Optional location preference; both or neither. Nearer matches win, and far ones are found only if needed. */
  lat?: number;
  lon?: number;
  limit?: number;
  categories?: string[];
}

export type SearchResult = Place & { distance_m?: number };

export const SEARCH_DEFAULT_LIMIT = 20;
export const SEARCH_MAX_LIMIT = 100;
/** Widening search windows around the location; after the last, the whole world. */
export const SEARCH_RINGS_M = [2_000, 10_000, 50_000, 250_000, 1_500_000];
/** Tiles read per search, across all rings. */
const SEARCH_MAX_TILES = 160;
const SEARCH_MAX_TILES_UNLOCATED = 40;
const SEARCH_TILE_BATCH = 20;
const PREFIX_EXPANSIONS = 16;

export const NEARBY_DEFAULT_RADIUS = 250;
export const NEARBY_MAX_RADIUS = 2000;
export const NEARBY_DEFAULT_LIMIT = 20;
export const NEARBY_MAX_LIMIT = 100;

/** Input caps: every term is an index lookup and CJK text makes one term per character pair, so q must stay short. */
export const MAX_Q_CHARS = 100;
export const MAX_QUERY_TERMS = 8;
export const MAX_CATEGORIES = 20;

function checkInputs(q: string | undefined, categories: string[] | undefined): void {
  if ((q ?? "").length > MAX_Q_CHARS) throw new QueryError(`q must be at most ${MAX_Q_CHARS} characters`);
  if ((categories?.length ?? 0) > MAX_CATEGORIES) throw new QueryError(`at most ${MAX_CATEGORIES} categories`);
}

export class QueryError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

interface Dataset {
  version: string;
  meta: BuildMeta;
  archive: PMTiles;
  tiles: Map<number, Promise<Place[]>>;
  idIndex?: Promise<Float64Array>;
  names?: NameIndex;
  /** areas.pmtiles, when the dataset has one. */
  areas?: { archive: PMTiles; tiles: Map<number, Promise<Place[]>> };
  metaCheckedAt?: number;
}

export interface PlacesStoreOptions {
  /** How long to trust current.json before checking for a new version. */
  pointerTtlMs?: number;
  /** Decoded tiles kept in memory per dataset. */
  tileCacheSize?: number;
}

export class PlacesStore {
  private datasets = new Map<string, Promise<Dataset>>();
  private pointer?: { version: Promise<string>; fetchedAt: number };
  private readonly pointerTtlMs: number;
  private readonly tileCacheSize: number;

  constructor(
    private readonly store: ObjectStore,
    private readonly prefix: string,
    opts: PlacesStoreOptions = {},
  ) {
    this.pointerTtlMs = opts.pointerTtlMs ?? 60_000;
    this.tileCacheSize = opts.tileCacheSize ?? 512;
  }

  private key(...parts: string[]): string {
    return [this.prefix, ...parts].filter(Boolean).join("/");
  }

  private async currentVersion(): Promise<string> {
    const now = Date.now();
    if (!this.pointer || now - this.pointer.fetchedAt > this.pointerTtlMs) {
      const version = this.store.get(this.key(CURRENT_FILE)).then((buf) => {
        if (!buf) throw new QueryError("No dataset has been published yet", 503);
        const ptr = JSON.parse(new TextDecoder().decode(buf)) as CurrentPointer;
        return ptr.version;
      });
      this.pointer = { version, fetchedAt: now };
      version.catch(() => (this.pointer = undefined));
    }
    return this.pointer.version;
  }

  async dataset(version?: string): Promise<Dataset> {
    const v = version ?? (await this.currentVersion());
    let ds = this.datasets.get(v);
    if (!ds) {
      ds = this.loadDataset(v);
      this.datasets.set(v, ds);
      ds.catch(() => this.datasets.delete(v));
      // Keep only the newest couple of versions around.
      while (this.datasets.size > 2) this.datasets.delete(this.datasets.keys().next().value!);
    }
    return ds;
  }

  private async loadDataset(version: string): Promise<Dataset> {
    const archiveKey = this.key(version, PLACES_FILE);
    const source: Source = {
      getKey: () => archiveKey,
      getBytes: async (offset, length) => ({ data: await this.store.getRange(archiveKey, offset, length) }),
    };
    const archive = new PMTiles(source, new SharedPromiseCache(1024));
    // Start reading the archive header and root directory while meta.json loads: one round trip instead of two.
    // The header read is shared with later requests through the archive's cache, so THIS request must
    // outlive it: Workers drop a promise that settles after the request that created it has ended, and
    // everyone waiting on it would hang (a /meta call that returned early did exactly that).
    const header = archive.getHeader().then(() => {}, () => {});
    const metaBuf = await this.store.get(this.key(version, META_FILE));
    if (!metaBuf) throw new QueryError(`Dataset ${version} is missing ${META_FILE}`, 503);
    const meta = JSON.parse(new TextDecoder().decode(metaBuf)) as BuildMeta;
    if (meta.format !== FORMAT) throw new QueryError(`Unsupported dataset format ${meta.format}`, 503);
    await header;
    return { version, meta, archive, tiles: new Map() };
  }

  private async refreshMeta(ds: Dataset): Promise<void> {
    const now = Date.now();
    if (ds.metaCheckedAt !== undefined && now - ds.metaCheckedAt < 30_000) return;
    ds.metaCheckedAt = now;
    const buf = await this.store.get(this.key(ds.version, META_FILE));
    if (buf) ds.meta = JSON.parse(new TextDecoder().decode(buf)) as BuildMeta;
  }

  async meta(): Promise<BuildMeta> {
    return (await this.dataset()).meta;
  }

  private tile(ds: Dataset, z: number, x: number, y: number, tileId: number): Promise<Place[]> {
    let p = ds.tiles.get(tileId);
    if (p) {
      // Refresh LRU position.
      ds.tiles.delete(tileId);
      ds.tiles.set(tileId, p);
      return p;
    }
    p = ds.archive.getZxy(z, x, y).then((res) => {
      if (!res) return [];
      return JSON.parse(new TextDecoder().decode(res.data)) as Place[];
    });
    ds.tiles.set(tileId, p);
    p.catch(() => ds.tiles.delete(tileId));
    while (ds.tiles.size > this.tileCacheSize) ds.tiles.delete(ds.tiles.keys().next().value!);
    return p;
  }

  async nearby(query: NearbyQuery): Promise<{ version: string; places: PlaceWithDistance[] }> {
    const { lat, lon } = query;
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) throw new QueryError("lat must be between -90 and 90");
    if (!Number.isFinite(lon) || lon < -180 || lon > 180) throw new QueryError("lon must be between -180 and 180");
    const radius = query.radius ?? NEARBY_DEFAULT_RADIUS;
    if (!Number.isFinite(radius) || radius <= 0 || radius > NEARBY_MAX_RADIUS)
      throw new QueryError(`radius must be between 1 and ${NEARBY_MAX_RADIUS} meters`);
    const limit = query.limit ?? NEARBY_DEFAULT_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > NEARBY_MAX_LIMIT)
      throw new QueryError(`limit must be an integer between 1 and ${NEARBY_MAX_LIMIT}`);

    checkInputs(query.q, query.categories);
    const ds = await this.dataset();
    const tiles = tilesCoveringCircle(lat, lon, radius, ds.meta.zoom);
    // Campus-class areas whose outline is within the radius (an airport you are standing in or beside) belong in
    // the list even when their representative point is far away. Read alongside the tiles; a failure here never
    // fails the call.
    const nearAreas = ds.meta.areas
      ? this.areasNear(lat, lon, radius).then((r) => r.areas, () => [] as Array<{ place: Place; distance_m: number }>)
      : Promise.resolve([] as Array<{ place: Place; distance_m: number }>);
    const [batches, areas] = await Promise.all([
      Promise.all(tiles.map(([z, x, y]) => this.tile(ds, z, x, y, zxyKey(z, x, y)))),
      nearAreas,
    ]);

    const matcher = query.q ? textMatcher(query.q) : null;
    const cats = query.categories?.length ? new Set(query.categories) : null;
    const hits: Array<{ place: PlaceWithDistance; score: number }> = [];
    const seen = new Set<string>();
    // Campus areas first, at their distance to the outline's nearest edge (0 inside); the same area met again in
    // a tile is skipped, since its representative point says little about how near you are.
    const candidates: Array<{ place: Place; d: number | null }> = [
      ...areas.map((a) => ({ place: a.place, d: a.distance_m })),
      ...batches.flat().map((place) => ({ place, d: null })),
    ];
    for (const { place, d: edge } of candidates) {
      if (seen.has(place.id)) continue;
      if (cats && !cats.has(place.category) && !cats.has(place.group)) continue;
      const d = edge ?? haversineMeters(lat, lon, place.lat, place.lon);
      if (d > radius) continue;
      seen.add(place.id);
      const score = matcher ? matcher(place) : 0;
      if (matcher && score === 0) continue;
      hits.push({ place: { ...place, distance_m: Math.round(d) }, score });
    }
    hits.sort((a, b) => b.score - a.score || a.place.distance_m - b.place.distance_m);
    return { version: ds.version, places: hits.slice(0, limit).map((h) => h.place) };
  }

  /**
   * Name search. Terms are looked up in the name index to find the tiles that can hold a match, tiles are
   * read nearest-first in widening rings around the optional location, and the text matcher verifies places.
   * Without a location, rare names work well but results for common names are arbitrary.
   */
  async search(query: SearchQuery): Promise<{ version: string; places: SearchResult[] }> {
    const { lat, lon } = query;
    const located = lat !== undefined || lon !== undefined;
    if (located) {
      if (lat === undefined || lon === undefined) throw new QueryError("lat and lon must be given together");
      if (!Number.isFinite(lat) || lat < -90 || lat > 90) throw new QueryError("lat must be between -90 and 90");
      if (!Number.isFinite(lon) || lon < -180 || lon > 180) throw new QueryError("lon must be between -180 and 180");
    }
    const limit = query.limit ?? SEARCH_DEFAULT_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > SEARCH_MAX_LIMIT)
      throw new QueryError(`limit must be an integer between 1 and ${SEARCH_MAX_LIMIT}`);
    checkInputs(query.q, query.categories);
    const terms = queryTerms(query.q ?? "");
    if (!terms.length) throw new QueryError("q needs at least one word of two or more characters");
    if (terms.length > MAX_QUERY_TERMS) throw new QueryError(`q has too many terms (at most ${MAX_QUERY_TERMS}; Chinese and Japanese count each character pair)`);

    const ds = await this.dataset();
    if (!ds.meta.search) await this.refreshMeta(ds); // an index may have been added to this version since it was loaded
    if (!ds.meta.search) throw new QueryError(`Dataset ${ds.version} has no name search index`, 503);
    const names = (ds.names ??= new NameIndex(this.store, (f) => this.key(ds.version, f), !!ds.meta.search.champions));
    const version = ds.version;

    // Resolve every term to the index entries it stands for; a missing term means no place can match.
    const resolved: TermEntry[][] = [];
    for (const t of terms) {
      const entries = t.prefix ? await names.expand(t.text, PREFIX_EXPANSIONS) : [await names.lookup(t.text)].filter((e): e is TermEntry => !!e);
      if (!entries.length) return { version, places: [] };
      resolved.push(entries);
    }

    const matcher = textMatcher(query.q);
    const cats = query.categories?.length ? new Set(query.categories) : null;
    const zoom = ds.meta.zoom;
    const seen = new Set<number>();
    const hits: Array<{ place: SearchResult; score: number }> = [];
    let budget = located ? SEARCH_MAX_TILES : SEARCH_MAX_TILES_UNLOCATED;

    const windows: Array<ReadonlyArray<readonly [number, number]> | null> = located
      ? [...SEARCH_RINGS_M.map((r) => tileIdRangesCoveringCircle(lat!, lon!, r, zoom)), null]
      : [null];
    for (const ranges of windows) {
      // A window that is the whole world needs no filtering.
      const world = worldTileRange(zoom);
      const filter = ranges && !(ranges.length === 1 && ranges[0][0] <= world[0] && ranges[0][1] >= world[1]) ? ranges : null;
      const perTerm = await Promise.all(
        resolved.map(async (entries) => unionSorted(await Promise.all(entries.map((e) => names.tiles(e, filter))))),
      );
      perTerm.sort((a, b) => a.length - b.length);
      let candidates = perTerm[0];
      for (let i = 1; i < perTerm.length && candidates.length; i++) candidates = intersectSorted(candidates, perTerm[i]);
      candidates = candidates.filter((id) => !seen.has(id));

      // No location to prefer: read the tiles holding the most important matches first, not an arbitrary few.
      // Only tiles that are champions of some query term are known to be important; the rest follow in id order.
      if (!located) candidates = rankByImportance(candidates, resolved, names);

      if (located) {
        const dist = new Map(candidates.map((id) => [id, haversineMeters(lat!, lon!, ...tileCenter(id))]));
        candidates.sort((a, b) => dist.get(a)! - dist.get(b)!);
      }
      candidates = candidates.slice(0, budget);
      let read = 0;
      const step = Math.min(SEARCH_TILE_BATCH, Math.max(4, limit));
      for (let i = 0; i < candidates.length; i += step) {
        // Located: nearest tiles come first, so once there are enough hits the rest can only be farther away.
        // Unlocated: any tiles will do.
        if (hits.length >= limit) break;
        const batch = candidates.slice(i, i + step);
        const tiles = await Promise.all(
          batch.map((id) => {
            const [z, x, y] = tileIdToZxy(id);
            return this.tile(ds, z, x, y, zxyKey(z, x, y));
          }),
        );
        read += batch.length;
        for (const places of tiles) {
          for (const place of places) {
            if (cats && !cats.has(place.category) && !cats.has(place.group)) continue;
            const score = matcher(place);
            if (!score) continue;
            const out: SearchResult = located ? { ...place, distance_m: Math.round(haversineMeters(lat!, lon!, place.lat, place.lon)) } : place;
            hits.push({ place: out, score });
          }
        }
      }
      for (const id of candidates.slice(0, read)) seen.add(id);
      budget -= read;
      if (hits.length >= limit || budget <= 0) break;
    }

    hits.sort(
      (a, b) =>
        b.score - a.score ||
        (a.place.distance_m ?? 0) - (b.place.distance_m ?? 0) ||
        (b.place.importance ?? 0) - (a.place.importance ?? 0) ||
        a.place.name.length - b.place.name.length ||
        (a.place.id < b.place.id ? -1 : 1),
    );
    return { version, places: hits.slice(0, limit).map((h) => h.place) };
  }

  /**
   * Campus-class areas whose outline is within `radius` meters of the point (0 = containing it), nearest first,
   * with the distance to the outline's nearest edge. One small read per zoom of areas.pmtiles for each tile the
   * circle touches (an area is stored in every tile its bbox covers, so a tile hit is enough to find it).
   */
  private async areasNear(lat: number, lon: number, radius: number): Promise<{ version: string; areas: Array<{ place: Place; distance_m: number }> }> {
    const ds = await this.dataset();
    if (!ds.meta.areas) return { version: ds.version, areas: [] };
    if (!ds.areas) {
      const key = this.key(ds.version, AREAS_FILE);
      const source: Source = { getKey: () => key, getBytes: async (o, l) => ({ data: await this.store.getRange(key, o, l) }) };
      ds.areas = { archive: new PMTiles(source, new SharedPromiseCache(64)), tiles: new Map() };
    }
    const { archive, tiles } = ds.areas;
    const zooms = ds.meta.areas.zooms ?? [...AREA_ZOOMS];
    const reads = zooms.flatMap((zoom) =>
      tilesCoveringCircle(lat, lon, radius, zoom).map(([z, x, y]) => {
        const id = zxyKey(z, x, y);
        let p = tiles.get(id);
        if (!p) {
          p = archive.getZxy(z, x, y).then((res) => (res ? (JSON.parse(new TextDecoder().decode(res.data)) as Place[]) : []));
          tiles.set(id, p);
          p.catch(() => tiles.delete(id));
          while (tiles.size > 128) tiles.delete(tiles.keys().next().value!);
        }
        return p;
      }),
    );
    const seen = new Set<string>();
    const found: Array<{ place: Place; distance_m: number }> = [];
    for (const place of (await Promise.all(reads)).flat()) {
      if (seen.has(place.id) || !place.shape || !place.bbox) continue;
      seen.add(place.id);
      if (bboxDistanceM(place.bbox, lon, lat) > radius) continue;
      const d = distanceToShapeM(lon, lat, place.shape);
      if (d <= radius) found.push({ place, distance_m: Math.round(d) });
    }
    found.sort((a, b) => a.distance_m - b.distance_m || bboxSize(a.place.bbox!) - bboxSize(b.place.bbox!) || (a.place.id < b.place.id ? -1 : 1));
    return { version: ds.version, areas: found };
  }

  /** Campus-class areas whose outline contains the point, smallest first. Empty when the dataset has no areas. */
  async containing(lat: number, lon: number): Promise<{ version: string; places: Place[] }> {
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) throw new QueryError("lat must be between -90 and 90");
    if (!Number.isFinite(lon) || lon < -180 || lon > 180) throw new QueryError("lon must be between -180 and 180");
    const { version, areas } = await this.areasNear(lat, lon, 0);
    return { version, places: areas.map((a) => a.place) };
  }

  async get(placeId: string): Promise<{ version: string; place: Place | null }> {
    const key = placeIdToKey(placeId);
    if (key === null) throw new QueryError("id must look like n123, w456 or r789");
    const ds = await this.dataset();
    const tileId = await this.lookupTile(ds, key);
    if (tileId === null) return { version: ds.version, place: null };
    const [z, x, y] = tileIdToZxy(tileId);
    const places = await this.tile(ds, z, x, y, zxyKey(z, x, y));
    return { version: ds.version, place: places.find((p) => p.id === placeId) ?? null };
  }

  private async lookupTile(ds: Dataset, key: number): Promise<number | null> {
    if (!ds.idIndex) {
      ds.idIndex = this.store.get(this.key(ds.version, IDS_INDEX_FILE)).then((buf) => {
        if (!buf) throw new QueryError(`Dataset ${ds.version} is missing ${IDS_INDEX_FILE}`, 503);
        return new Float64Array(buf);
      });
      ds.idIndex.catch(() => (ds.idIndex = undefined));
    }
    const firstKeys = await ds.idIndex;
    // Last block whose first key <= key.
    let lo = 0;
    let hi = firstKeys.length - 1;
    if (hi < 0 || key < firstKeys[0]) return null;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (firstKeys[mid] <= key) lo = mid;
      else hi = mid - 1;
    }
    const block = lo;
    const records = block === firstKeys.length - 1 ? ds.meta.places - block * ID_BLOCK_RECORDS : ID_BLOCK_RECORDS;
    const buf = await this.store.getRange(
      this.key(ds.version, IDS_FILE),
      block * ID_BLOCK_RECORDS * ID_RECORD_BYTES,
      records * ID_RECORD_BYTES,
    );
    const view = new DataView(buf);
    let a = 0;
    let b = records - 1;
    while (a <= b) {
      const mid = (a + b) >> 1;
      const k = view.getFloat64(mid * ID_RECORD_BYTES, true);
      if (k === key) return view.getUint32(mid * ID_RECORD_BYTES + 8, true);
      if (k < key) a = mid + 1;
      else b = mid - 1;
    }
    return null;
  }
}

/** `candidates` (ascending tile ids) with the tiles that are champions of a query term moved to the front, best first. */
function rankByImportance(candidates: number[], resolved: TermEntry[][], names: NameIndex): number[] {
  const best = new Map<number, number>();
  for (const entries of resolved) {
    for (const e of entries) {
      for (const c of names.champions(e)) if (c.importance > (best.get(c.tile) ?? 0)) best.set(c.tile, c.importance);
    }
  }
  if (!best.size) return candidates;
  const top: number[] = [];
  const rest: number[] = [];
  for (const id of candidates) (best.has(id) ? top : rest).push(id);
  top.sort((a, b) => best.get(b)! - best.get(a)! || a - b);
  return top.concat(rest);
}

function zxyKey(z: number, x: number, y: number): number {
  // Unique per (z, x, y) for z <= 20; only used as an in-memory cache key.
  return (z * 2 ** 21 + x) * 2 ** 21 + y;
}

/**
 * Returns a scorer: 4 exact name, 3 name prefix, 2 word prefix, 1 every query token found somewhere, 0 no match.
 */
export function textMatcher(q: string): (p: Place) => number {
  const needle = normalizeText(q);
  const tokens = needle.split(" ").filter(Boolean);
  return (p) => {
    if (!tokens.length) return 1;
    const candidates = [p.name, ...(p.names ? Object.values(p.names) : []), ...(p.alt_names ?? []), p.brand ?? ""];
    let best = 0;
    for (const raw of candidates) {
      if (!raw) continue;
      const hay = normalizeText(raw);
      if (hay === needle) return 4;
      if (hay.startsWith(needle)) best = Math.max(best, 3);
      else if ((" " + hay).includes(" " + needle)) best = Math.max(best, 2);
      else if (tokens.every((t) => hay.includes(t))) best = Math.max(best, 1);
    }
    return best;
  };
}
