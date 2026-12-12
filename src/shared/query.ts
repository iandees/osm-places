import { PMTiles, SharedPromiseCache, tileIdToZxy, type Source } from "pmtiles";
import { haversineMeters, tilesCoveringCircle } from "./geo";
import {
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

export const NEARBY_DEFAULT_RADIUS = 250;
export const NEARBY_MAX_RADIUS = 2000;
export const NEARBY_DEFAULT_LIMIT = 20;
export const NEARBY_MAX_LIMIT = 100;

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
    const metaBuf = await this.store.get(this.key(version, META_FILE));
    if (!metaBuf) throw new QueryError(`Dataset ${version} is missing ${META_FILE}`, 503);
    const meta = JSON.parse(new TextDecoder().decode(metaBuf)) as BuildMeta;
    if (meta.format !== FORMAT) throw new QueryError(`Unsupported dataset format ${meta.format}`, 503);
    const archiveKey = this.key(version, PLACES_FILE);
    const source: Source = {
      getKey: () => archiveKey,
      getBytes: async (offset, length) => ({ data: await this.store.getRange(archiveKey, offset, length) }),
    };
    const archive = new PMTiles(source, new SharedPromiseCache(1024));
    return { version, meta, archive, tiles: new Map() };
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

    const ds = await this.dataset();
    const tiles = tilesCoveringCircle(lat, lon, radius, ds.meta.zoom);
    const batches = await Promise.all(
      tiles.map(([z, x, y]) => this.tile(ds, z, x, y, zxyKey(z, x, y))),
    );

    const matcher = query.q ? textMatcher(query.q) : null;
    const cats = query.categories?.length ? new Set(query.categories) : null;
    const hits: Array<{ place: PlaceWithDistance; score: number }> = [];
    for (const batch of batches) {
      for (const place of batch) {
        if (cats && !cats.has(place.category) && !cats.has(place.group)) continue;
        const d = haversineMeters(lat, lon, place.lat, place.lon);
        if (d > radius) continue;
        const score = matcher ? matcher(place) : 0;
        if (matcher && score === 0) continue;
        hits.push({ place: { ...place, distance_m: Math.round(d) }, score });
      }
    }
    hits.sort((a, b) => b.score - a.score || a.place.distance_m - b.place.distance_m);
    return { version: ds.version, places: hits.slice(0, limit).map((h) => h.place) };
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

function zxyKey(z: number, x: number, y: number): number {
  // Unique per (z, x, y) for z <= 20; only used as an in-memory cache key.
  return (z * 2 ** 21 + x) * 2 ** 21 + y;
}

export function normalizeText(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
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
