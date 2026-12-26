/**
 * Make a new dataset version by applying OSM changes to an existing one, without a full rebuild.
 *
 *   npm run update:places -- --base build/<version> [--changes a.osc.gz,b.osc.gz] [--importance importance.bin]
 *
 * Without --changes, the daily replication diffs since the base's source timestamp are downloaded.
 * The output is an ordinary version directory: upload it like a built one.
 * With NODE_LOCATIONS_TOKEN set, node locations the changes lack come from node-location-resolver
 * (NODE_LOCATIONS_URL to use another instance), otherwise from the OSM API.
 *
 * Only objects in the changes are looked at. A way or relation already in the dataset keeps its stored point,
 * bbox and outline and gets the new tags; one that is new has its geometry assembled from the changes plus
 * fetched node locations and ways. Geometry edits to existing areas, and `within` on places that did not change, wait for the next full
 * build (build.ts), which should still run regularly.
 */
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, openSync, writeSync, closeSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { gunzipSync, gzipSync } from "node:zlib";
import { parseArgs } from "node:util";
import { zxyToTileId } from "pmtiles";
import { latToTileY, lonToTileX } from "../shared/geo";
import { ATTRIBUTION, AREAS_FILE, FORMAT, IDS_FILE, ID_RECORD_BYTES, META_FILE, PLACES_FILE, type BuildMeta } from "../shared/layout";
import { placeIdToKey, type OsmType, type Place } from "../shared/place";
import { AreaIndex, writeAreasArchive } from "./areas";
import { CAMPUS_CATEGORIES } from "./categories";
import { IdIndexWriter } from "./ids";
import { loadImportance, type ImportanceLookup } from "./importance";
import { addNameIndex } from "./name-index";
import { buildPlace, isPlace, normalizeFeature, type OsmiumFeature, type PlaceGeometry } from "./normalize";
import { openTiles, type TileList } from "./pmtiles-read";
import { Compression, PMTilesWriter } from "./pmtiles-writer";
import { nodeLocations } from "./node-locations";
import { osmApi, type ApiElement, type FetchElements } from "./osm-api";
import { DAILY_REPLICATION_URL, diffsSince, downloadDiff } from "./replication";
import { MIN_SHAPE_SPAN_M, spanMeters } from "./shapes";

const TYPE_NAME = { n: "node", w: "way", r: "relation" } as const;

export interface UpdateOptions {
  /** Version directory to start from. */
  base: string;
  /** Parent directory of the new version. */
  out: string;
  work: string;
  version: string;
  /** .osc / .osc.gz files; downloaded from `replicationUrl` when absent. */
  changes?: string[];
  importance?: string;
  replicationUrl?: string;
  maxDiffs?: number;
  fetchElements?: FetchElements;
  log?: (msg: string) => void;
}

export interface UpdateResult {
  dir: string;
  added: number;
  changed: number;
  removed: number;
  /** New objects whose geometry could not be assembled (left for the next run or full build). */
  unresolved: number;
}

// ---------------------------------------------------------------- reading changes (OPL, one object per line)

interface OplObject {
  type: "n" | "w" | "r";
  id: number;
  deleted: boolean;
  timestamp: string;
  tags: Record<string, string>;
  lon?: number;
  lat?: number;
  /** Way node ids. */
  refs?: number[];
  /** Relation members. */
  members?: Array<{ type: "n" | "w" | "r"; ref: number; role: string }>;
  line: string;
}

const unescapeOpl = (s: string) => (s.includes("%") ? s.replace(/%([0-9a-f]+)%/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))) : s);

export function parseOpl(line: string): OplObject {
  const fields = line.split(" ");
  const o: OplObject = { type: fields[0][0] as OplObject["type"], id: Number(fields[0].slice(1)), deleted: false, timestamp: "", tags: {}, line };
  for (let i = 1; i < fields.length; i++) {
    const v = fields[i].slice(1);
    switch (fields[i][0]) {
      case "d": o.deleted = v === "D"; break;
      case "t": o.timestamp = v; break;
      case "x": if (v) o.lon = Number(v); break;
      case "y": if (v) o.lat = Number(v); break;
      case "T":
        if (v) for (const kv of v.split(",")) {
          const eq = kv.indexOf("=");
          o.tags[unescapeOpl(kv.slice(0, eq))] = unescapeOpl(kv.slice(eq + 1));
        }
        break;
      case "N": o.refs = v ? v.split(",").map((r) => Number(r.split("x")[0].slice(1))) : []; break;
      case "M":
        o.members = v ? v.split(",").map((m) => {
          const at = m.indexOf("@");
          return { type: m[0] as "n" | "w" | "r", ref: Number(m.slice(1, at)), role: unescapeOpl(m.slice(at + 1)) };
        }) : [];
        break;
    }
  }
  return o;
}

async function* objects(oplPath: string): AsyncGenerator<OplObject> {
  const child = spawn("osmium", ["cat", oplPath, "-f", "opl", "-o", "-"], { stdio: ["ignore", "pipe", "inherit"] });
  const exited = new Promise<number>((res) => child.on("close", (code) => res(code ?? 1)));
  for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) if (line) yield parseOpl(line);
  if ((await exited) !== 0) throw new Error(`osmium cat ${oplPath} failed`);
}

// ---------------------------------------------------------------- the base dataset

/** key -> tile id lookups over the whole of ids.bin. */
class BaseIds {
  readonly data: Buffer;
  readonly count: number;
  constructor(dir: string) {
    this.data = readFileSync(join(dir, IDS_FILE));
    this.count = this.data.length / ID_RECORD_BYTES;
  }
  key(i: number): number {
    return this.data.readDoubleLE(i * ID_RECORD_BYTES);
  }
  tile(i: number): number {
    return this.data.readUInt32LE(i * ID_RECORD_BYTES + 8);
  }
  lookup(key: number): number | undefined {
    let lo = 0;
    let hi = this.count - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const k = this.key(mid);
      if (k === key) return this.tile(mid);
      if (k < key) lo = mid + 1;
      else hi = mid - 1;
    }
    return undefined;
  }
}

function findTile(tiles: TileList, id: number): number {
  let lo = 0;
  let hi = tiles.ids.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (tiles.ids[mid] === id) return mid;
    if (tiles.ids[mid] < id) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

function readAreas(dir: string): Map<string, Place> {
  const areas = new Map<string, Place>();
  const path = join(dir, AREAS_FILE);
  if (!existsSync(path)) return areas;
  const tiles = openTiles(path);
  for (let i = 0; i < tiles.ids.length; i++) for (const p of JSON.parse(tiles.read(i).toString("utf8")) as Place[]) areas.set(p.id, p);
  tiles.close();
  return areas;
}

// ---------------------------------------------------------------- what the changes do

/** A changed object that is a place now, or was one in the base. */
interface Change {
  object: OplObject;
  /** Base tile, when the object is in the base. */
  oldTile?: number;
}

/** Whether `osmium export` could make an area of it: a closed way, or a multipolygon or boundary relation. */
function canBeArea(o: OplObject): boolean {
  if (o.type === "w") return !!o.refs && o.refs.length >= 4 && o.refs[0] === o.refs[o.refs.length - 1];
  return o.type === "r" && (o.tags.type === "multipolygon" || o.tags.type === "boundary");
}

/**
 * Places for ways and relations that are not in the base: write the objects with the nodes and ways they refer to,
 * and run them through `osmium export`, so their geometry is made exactly as in a full build.
 */
async function assembleNew(
  targets: OplObject[],
  changesPath: string,
  workDir: string,
  fetchElements: FetchElements,
  importance: ImportanceLookup | undefined,
  log: (m: string) => void,
): Promise<Map<string, Place>> {
  const places = new Map<string, Place>();
  if (!targets.length) return places;

  const ways = new Map<number, number[]>(); // way id -> node ids
  const memberWays = new Set<number>();
  for (const t of targets) {
    if (t.type === "w") ways.set(t.id, t.refs ?? []);
    else for (const m of t.members ?? []) if (m.type === "w") memberWays.add(m.ref);
  }
  const wanted = new Set([...memberWays].filter((id) => !ways.has(id)));
  if (wanted.size) {
    for await (const o of objects(changesPath)) {
      if (o.type === "w" && !o.deleted && wanted.delete(o.id)) ways.set(o.id, o.refs ?? []);
    }
    for (const e of await fetchElements("way", [...wanted])) if (e.visible !== false && e.nodes) ways.set(e.id, e.nodes);
  }

  const needed = new Set<number>();
  for (const refs of ways.values()) for (const r of refs) needed.add(r);
  const nodes = new Map<number, [number, number]>();
  for await (const o of objects(changesPath)) {
    if (o.type === "n" && needed.has(o.id) && !o.deleted && o.lon !== undefined) nodes.set(o.id, [o.lon, o.lat!]);
  }
  const missing = [...needed].filter((id) => !nodes.has(id));
  log(`assembling ${targets.length.toLocaleString()} new ways and relations; fetching ${missing.length.toLocaleString()} node locations`);
  for (const e of await fetchElements("node", missing)) if (e.visible !== false && e.lon !== undefined) nodes.set(e.id, [e.lon, e.lat!]);

  const targetWays = new Map(targets.filter((t) => t.type === "w").map((t) => [t.id, t]));
  const input = join(workDir, "new-areas.osm.opl");
  const fd = openSync(input, "w");
  const tagField = (line: string) => line.split(" ").find((f) => f[0] === "T") ?? "T";
  for (const id of [...nodes.keys()].sort((a, b) => a - b)) writeSync(fd, `n${id} x${nodes.get(id)![0]} y${nodes.get(id)![1]}\n`);
  for (const id of [...ways.keys()].sort((a, b) => a - b)) {
    const target = targetWays.get(id);
    writeSync(fd, `w${id} ${target ? tagField(target.line) : "T"} N${ways.get(id)!.map((r) => `n${r}`).join(",")}\n`);
  }
  for (const t of targets.filter((t) => t.type === "r").sort((a, b) => a.id - b.id)) {
    writeSync(fd, `r${t.id} ${tagField(t.line)} ${t.line.split(" ").find((f) => f[0] === "M") ?? "M"}\n`);
  }
  closeSync(fd);

  const out = join(workDir, "new-areas.geojsonseq");
  execFileSync(
    "osmium",
    ["export", input, "-f", "geojsonseq", "-x", "print_record_separator=false", "--geometry-types=point,polygon", "-a", "type,id", "-o", out, "--overwrite"],
    { stdio: ["ignore", "ignore", "ignore"] }, // unclosed rings and missing members are expected and reported per object
  );
  const ids = new Set(targets.map((t) => t.type + t.id));
  for (const line of readFileSync(out, "utf8").split("\n")) {
    if (!line) continue;
    const place = normalizeFeature(JSON.parse(line) as OsmiumFeature, importance);
    if (place && ids.has(place.id)) places.set(place.id, place);
  }
  return places;
}

/** The new tags on the geometry the base already has. */
function retag(o: OplObject, old: Place, importance: ImportanceLookup | undefined): Place | null {
  const geometry = (category: string): PlaceGeometry => ({
    lon: old.lon,
    lat: old.lat,
    bbox: old.bbox,
    shape: old.shape && CAMPUS_CATEGORIES.has(category) && spanMeters(old.bbox!) >= MIN_SHAPE_SPAN_M ? old.shape : undefined,
  });
  return buildPlace(TYPE_NAME[o.type] as OsmType, o.id, o.tags, geometry, importance);
}

// ---------------------------------------------------------------- update

export async function update(opts: UpdateOptions): Promise<UpdateResult | null> {
  const log = opts.log ?? (() => {});
  const fetchElements = opts.fetchElements ?? osmApi();
  const base = resolve(opts.base);
  const baseMeta = JSON.parse(readFileSync(join(base, META_FILE), "utf8")) as BuildMeta;
  if (baseMeta.format !== FORMAT) throw new Error(`base has format ${baseMeta.format}, this code writes ${FORMAT}`);
  const outDir = resolve(opts.out, opts.version);
  if (existsSync(outDir)) throw new Error(`${outDir} already exists; versions are never rewritten`);
  const workDir = resolve(opts.work);
  mkdirSync(workDir, { recursive: true });

  // -------- the changes, one entry per object
  let files = opts.changes;
  let sourceTimestamp: string | null = null;
  if (!files) {
    if (!baseMeta.source_timestamp) throw new Error("base has no source_timestamp; pass --changes");
    // Planet diffs on a regional build would add places from everywhere else.
    const [w, , e] = baseMeta.bounds ?? [0, 0, 0];
    if (!opts.replicationUrl && e - w < 350) throw new Error("base does not cover the planet; pass --replication-url for its extract, or --changes");
    const url = opts.replicationUrl ?? DAILY_REPLICATION_URL;
    const diffs = await diffsSince(baseMeta.source_timestamp, url, opts.maxDiffs ?? 14);
    if (!diffs.length) return null;
    files = [];
    for (const d of diffs) {
      log(`downloading diff ${d.sequence} (to ${d.timestamp})`);
      files.push(await downloadDiff(d.sequence, url, workDir));
    }
    sourceTimestamp = diffs[diffs.length - 1].timestamp;
  }
  const merged = join(workDir, "changes.osc.gz");
  execFileSync("osmium", ["merge-changes", "--simplify", ...files.map((f) => resolve(f)), "-o", merged, "--overwrite"], { stdio: "inherit" });

  const ids = new BaseIds(base);
  const changes: Change[] = [];
  let newest = "";
  for await (const o of objects(merged)) {
    if (o.timestamp > newest) newest = o.timestamp;
    const oldTile = ids.lookup(placeIdToKey(o.type + o.id)!);
    if (oldTile !== undefined || (!o.deleted && isPlace(o.tags))) changes.push({ object: o, oldTile });
  }
  sourceTimestamp ??= newest || baseMeta.source_timestamp;
  log(`${changes.length.toLocaleString()} changed objects are or were places`);

  // -------- new versions of the places
  const tiles = openTiles(join(base, PLACES_FILE));
  const oldTiles = new Map<number, Place[]>();
  const readTile = (tileId: number): Place[] => {
    let places = oldTiles.get(tileId);
    if (!places) {
      const i = findTile(tiles, tileId);
      oldTiles.set(tileId, (places = i < 0 ? [] : (JSON.parse(tiles.read(i).toString("utf8")) as Place[])));
    }
    return places;
  };
  const importance = opts.importance ? loadImportance(resolve(opts.importance)) : undefined;

  const assembled = await assembleNew(
    changes.filter(({ object: o, oldTile }) => oldTile === undefined && canBeArea(o)).map((c) => c.object),
    merged, workDir, fetchElements, importance, log,
  );

  const upserts = new Map<string, Place>();
  const gone = new Set<string>();
  const result: UpdateResult = { dir: outDir, added: 0, changed: 0, removed: 0, unresolved: 0 };
  for (const { object: o, oldTile } of changes) {
    const id = o.type + o.id;
    const old = oldTile === undefined ? undefined : readTile(oldTile).find((p) => p.id === id);
    let place: Place | null = null;
    if (!o.deleted) {
      if (o.type === "n") {
        place = buildPlace("node", o.id, o.tags, () => (o.lon === undefined ? null : { lon: o.lon, lat: o.lat! }), importance);
      } else if (old) place = retag(o, old, importance);
      else place = assembled.get(id) ?? null;
    }
    // Without a table, keep the importance of a place that still points at the same items.
    if (place && !importance && old?.importance && old.wikidata === place.wikidata && old.brand_wikidata === place.brand_wikidata) {
      place.importance = old.importance;
    }
    if (place) {
      upserts.set(id, place);
      if (oldTile === undefined) result.added++;
      else result.changed++;
    } else if (oldTile !== undefined) {
      gone.add(id);
      result.removed++;
    } else if (!o.deleted && canBeArea(o)) result.unresolved++;
  }

  // -------- campus areas, and parent links on the places that changed
  const areas = readAreas(base);
  for (const id of gone) areas.delete(id);
  for (const [id, place] of upserts) {
    if (place.shape) areas.set(id, { ...place });
    else areas.delete(id);
  }
  const areaIndex = new AreaIndex();
  for (const id of [...areas.keys()].sort()) {
    const area = areas.get(id)!;
    delete area.within;
    areaIndex.add(area);
  }
  for (const place of upserts.values()) {
    const within = areaIndex.parentsOf(place.lon, place.lat, place.id, place.bbox);
    if (within.length) place.within = within;
  }

  // -------- places.pmtiles: rewrite the touched tiles, copy the rest
  const newTile = new Map<string, number>();
  const incoming = new Map<number, Place[]>();
  const touched = new Set<number>();
  for (const { object: o, oldTile } of changes) if (oldTile !== undefined) touched.add(oldTile);
  const bounds = baseMeta.bounds ? [...baseMeta.bounds] as [number, number, number, number] : [180, 90, -180, -90] as [number, number, number, number];
  for (const [id, p] of upserts) {
    const tileId = zxyToTileId(baseMeta.zoom, lonToTileX(p.lon, baseMeta.zoom), latToTileY(p.lat, baseMeta.zoom));
    newTile.set(id, tileId);
    touched.add(tileId);
    let list = incoming.get(tileId);
    if (!list) incoming.set(tileId, (list = []));
    list.push(p);
    bounds[0] = Math.min(bounds[0], p.lon);
    bounds[1] = Math.min(bounds[1], p.lat);
    bounds[2] = Math.max(bounds[2], p.lon);
    bounds[3] = Math.max(bounds[3], p.lat);
  }
  const dirty = [...touched].sort((a, b) => a - b);
  log(`${result.added.toLocaleString()} added, ${result.changed.toLocaleString()} changed, ${result.removed.toLocaleString()} removed in ${dirty.length.toLocaleString()} tiles`);

  mkdirSync(outDir, { recursive: true });
  const writer = new PMTilesWriter(join(outDir, PLACES_FILE), join(workDir, "tiledata.tmp"));
  const key = (p: Place) => placeIdToKey(p.id)!;
  const writeDirty = async (tileId: number) => {
    const places = readTile(tileId).filter((p) => !gone.has(p.id) && !upserts.has(p.id));
    for (const p of incoming.get(tileId) ?? []) places.push(p);
    oldTiles.delete(tileId);
    if (!places.length) return;
    places.sort((a, b) => key(a) - key(b));
    await writer.addTile(tileId, gzipSync(Buffer.from(JSON.stringify(places))));
  };
  let d = 0;
  for (let i = 0; i < tiles.ids.length; i++) {
    const tileId = tiles.ids[i];
    while (d < dirty.length && dirty[d] < tileId) await writeDirty(dirty[d++]);
    if (dirty[d] === tileId) await writeDirty(dirty[d++]);
    else await writer.addTile(tileId, tiles.readRaw(i));
  }
  while (d < dirty.length) await writeDirty(dirty[d++]);
  tiles.close();
  const [w, s, e, n] = bounds;
  await writer.finish({
    tileType: 0,
    tileCompression: Compression.Gzip,
    minZoom: baseMeta.zoom,
    maxZoom: baseMeta.zoom,
    bounds,
    center: [(w + e) / 2, (s + n) / 2, baseMeta.zoom],
    metadata: { name: "osm-places", format: FORMAT, attribution: ATTRIBUTION, description: "Gzip'd JSON arrays of Place objects" },
  });

  // -------- ids: merge the base records with the new ones
  log("merging the id index");
  const fresh = [...upserts.keys()].map((id) => [placeIdToKey(id)!, newTile.get(id)!]).sort((a, b) => a[0] - b[0]);
  const dropped = new Set([...gone, ...upserts.keys()].map((id) => placeIdToKey(id)!));
  const idWriter = new IdIndexWriter(outDir);
  let f = 0;
  for (let i = 0; i < ids.count; i++) {
    const k = ids.key(i);
    while (f < fresh.length && fresh[f][0] <= k) idWriter.add(fresh[f][0], fresh[f++][1]);
    if (!dropped.has(k)) idWriter.add(k, ids.tile(i));
  }
  while (f < fresh.length) idWriter.add(fresh[f][0], fresh[f++][1]);
  const idBlocks = idWriter.finish();
  if (idWriter.duplicates) log(`warning: ${idWriter.duplicates} duplicate place ids`);

  const meta: BuildMeta = {
    format: FORMAT,
    version: opts.version,
    built_at: new Date().toISOString(),
    source_timestamp: sourceTimestamp,
    source_file: baseMeta.source_file,
    base_version: baseMeta.version,
    attribution: ATTRIBUTION,
    zoom: baseMeta.zoom,
    places: idWriter.count,
    tiles: writer.tileCount,
    id_blocks: idBlocks,
    bounds,
  };
  const areasMeta = await writeAreasArchive(areaIndexWithParents(areaIndex), join(outDir, AREAS_FILE), join(workDir, "areas.tmp"));
  if (areasMeta) meta.areas = areasMeta;
  writeFileSync(join(outDir, META_FILE), JSON.stringify(meta, null, 2) + "\n");
  log("building name search index");
  addNameIndex(outDir, log);
  return result;
}

/** Areas inside other areas say so, as every other place does. */
function areaIndexWithParents(index: AreaIndex): AreaIndex {
  for (const a of index.areas) {
    const within = index.parentsOf(a.lon, a.lat, a.id, a.bbox);
    if (within.length) a.within = within;
  }
  return index;
}

if (process.argv[1] && /update\.[tj]s$/.test(process.argv[1])) {
  const { values } = parseArgs({
    options: {
      base: { type: "string" },
      changes: { type: "string" },
      out: { type: "string", default: "build" },
      work: { type: "string", default: "work" },
      version: { type: "string" },
      importance: { type: "string" },
      "replication-url": { type: "string" },
      "max-diffs": { type: "string" },
      "keep-work": { type: "boolean", default: false },
    },
  });
  if (!values.base) {
    console.error("usage: update.ts --base build/<version> [--changes a.osc.gz,...] [--out build] [--version v] [--importance importance.bin]");
    process.exit(2);
  }
  const log = (m: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);
  const started = Date.now();
  const token = process.env.NODE_LOCATIONS_TOKEN?.trim();
  if (!token) log("NODE_LOCATIONS_TOKEN is not set: node locations come from the OSM API");
  const result = await update({
    fetchElements: token ? nodeLocations({ url: process.env.NODE_LOCATIONS_URL, token, fallback: osmApi(), log }) : undefined,
    base: values.base,
    out: values.out!,
    work: values.work!,
    version: values.version ?? new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z"),
    changes: values.changes?.split(",").map((f) => f.trim()),
    importance: values.importance,
    replicationUrl: values["replication-url"],
    maxDiffs: values["max-diffs"] ? Number(values["max-diffs"]) : undefined,
    log,
  });
  if (!result) log("no diffs newer than the base; nothing to do");
  else {
    log(`done in ${((Date.now() - started) / 1000).toFixed(1)}s, peak RSS ${(process.resourceUsage().maxRSS / 1024).toFixed(0)} MB${result.unresolved ? `; ${result.unresolved.toLocaleString()} new objects without usable geometry` : ""}`);
    console.log(result.dir);
  }
  if (!values["keep-work"]) rmSync(values.work!, { recursive: true, force: true });
}
