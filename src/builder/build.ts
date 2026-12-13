/**
 * Build a places dataset from an OSM PBF extract (anything from a city to the planet).
 *
 *   npx tsx src/builder/build.ts --input planet-latest.osm.pbf [--out build] [--work work] [--zoom 15]
 *
 * Stages:
 *   1. osmium tags-filter  keep only objects that can be places (plus the nodes their geometry needs)
 *   2. osmium export       build point/area geometries, stream GeoJSON lines
 *   3. normalize + bucket  Feature -> Place, spill to per-region files (z8 tiles) on disk
 *   4. tiles               each bucket is sorted in memory and appended to the PMTiles archive in Hilbert order
 *   5. id index            sorted (place id -> tile) records for lookup by id
 */
import { spawn, execFileSync } from "node:child_process";
import { createReadStream, appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, openSync, writeSync, closeSync } from "node:fs";
import { join, resolve, basename } from "node:path";
import { createInterface } from "node:readline";
import { gzipSync } from "node:zlib";
import { addNameIndex } from "./name-index";
import { AreaIndex, writeAreasArchive } from "./areas";
import { parseArgs } from "node:util";
import { tileIdToZxy, zxyToTileId } from "pmtiles";
import { latToTileY, lonToTileX } from "../shared/geo";
import { AREAS_FILE } from "../shared/layout";
import {
  ATTRIBUTION,
  FORMAT,
  IDS_FILE,
  IDS_INDEX_FILE,
  ID_BLOCK_RECORDS,
  ID_RECORD_BYTES,
  META_FILE,
  PLACES_FILE,
  type BuildMeta,
} from "../shared/layout";
import { placeIdToKey, type Place } from "../shared/place";
import { osmiumFilterExpressions } from "./categories";
import { loadImportance, type ImportanceLookup } from "./importance";
import { normalizeFeature, type OsmiumFeature } from "./normalize";
import { Compression, PMTilesWriter } from "./pmtiles-writer";

const { values: args } = parseArgs({
  options: {
    input: { type: "string" },
    out: { type: "string", default: "build" },
    work: { type: "string", default: "work" },
    zoom: { type: "string", default: "15" },
    "bucket-zoom": { type: "string", default: "8" },
    "index-type": { type: "string", default: "flex_mem" },
    version: { type: "string" },
    "skip-filter": { type: "boolean", default: false },
    "keep-work": { type: "boolean", default: false },
    "max-bucket-mb": { type: "string", default: "256" },
    importance: { type: "string" },
  },
});

if (!args.input) {
  console.error("usage: build.ts --input <file.osm.pbf> [--out build] [--work work] [--zoom 15] [--index-type flex_mem] [--importance importance.bin]");
  process.exit(2);
}

const input = resolve(args.input);
const zoom = Number(args.zoom);
const bucketZoom = Number(args["bucket-zoom"]);
if (!(bucketZoom > 0 && bucketZoom < zoom && zoom <= 20)) throw new Error("need 0 < bucket-zoom < zoom <= 20");
const workDir = resolve(args.work!);
const bucketDir = join(workDir, "buckets");
const version = args.version ?? new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
const outDir = resolve(args.out!, version);

const log = (msg: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);

function sourceTimestamp(): string | null {
  try {
    const ts = execFileSync("osmium", ["fileinfo", "-g", "header.option.osmosis_replication_timestamp", input], {
      encoding: "utf8",
    }).trim();
    return ts || null;
  } catch {
    return null;
  }
}

function run(cmd: string, cmdArgs: string[]) {
  log(`$ ${cmd} ${cmdArgs.join(" ")}`);
  execFileSync(cmd, cmdArgs, { stdio: "inherit" });
}

// ---------------------------------------------------------------- stage 1: filter
function filterStage(): string {
  if (args["skip-filter"]) return input;
  const filtered = join(workDir, "filtered.osm.pbf");
  run("osmium", ["tags-filter", input, ...osmiumFilterExpressions(), "-o", filtered, "--overwrite"]);
  return filtered;
}

// ---------------------------------------------------------------- stage 2+3: export, normalize, bucket
class BucketSpiller {
  private buffers = new Map<number, string[]>();
  private sizes = new Map<number, number>();
  private total = 0;
  constructor(
    private readonly dir: string,
    private readonly perBucketLimit = 1 << 20,
    private readonly totalLimit = 256 << 20,
  ) {}
  add(bucket: number, line: string) {
    let buf = this.buffers.get(bucket);
    if (!buf) this.buffers.set(bucket, (buf = []));
    buf.push(line);
    const size = (this.sizes.get(bucket) ?? 0) + line.length;
    this.sizes.set(bucket, size);
    this.total += line.length;
    if (size > this.perBucketLimit) this.flush(bucket);
    else if (this.total > this.totalLimit) this.flushAll();
  }
  private flush(bucket: number) {
    const buf = this.buffers.get(bucket);
    if (!buf?.length) return;
    appendFileSync(join(this.dir, `${bucket}.tsv`), buf.join(""));
    this.total -= this.sizes.get(bucket) ?? 0;
    this.buffers.delete(bucket);
    this.sizes.delete(bucket);
  }
  flushAll() {
    for (const b of [...this.buffers.keys()]) this.flush(b);
  }
}

type Bounds = [number, number, number, number];

/** Campus-class areas, collected during export and used when tiling (parent links) and for areas.pmtiles. */
const areaIndex = new AreaIndex();

async function exportStage(pbf: string): Promise<{ features: number; places: number; bounds: Bounds }> {
  rmSync(bucketDir, { recursive: true, force: true });
  mkdirSync(bucketDir, { recursive: true });
  const spiller = new BucketSpiller(bucketDir);
  const osmiumArgs = [
    "export", pbf,
    "-f", "geojsonseq",
    "-x", "print_record_separator=false",
    "--geometry-types=point,polygon",
    "-a", "type,id",
    "-i", args["index-type"]!,
  ];
  log(`$ osmium ${osmiumArgs.join(" ")}`);
  const child = spawn("osmium", osmiumArgs, { stdio: ["ignore", "pipe", "inherit"] });
  const exited = new Promise<number>((res) => child.on("close", (code) => res(code ?? 1)));

  let importance: ImportanceLookup | undefined;
  if (args.importance) {
    importance = loadImportance(resolve(args.importance));
    log(`loaded importance table ${args.importance}`);
  } else log("no --importance table: places get no importance and unlocated name search stays unranked");
  let features = 0;
  let places = 0;
  let ranked = 0;
  const bounds: Bounds = [Infinity, Infinity, -Infinity, -Infinity];
  const shift = zoom - bucketZoom;
  for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
    if (!line) continue;
    features++;
    if (features % 1_000_000 === 0) log(`  ${features.toLocaleString()} features, ${places.toLocaleString()} places`);
    const place = normalizeFeature(JSON.parse(line) as OsmiumFeature, importance);
    if (place?.importance) ranked++;
    if (!place) continue;
    if (place.shape) areaIndex.add(place);
    places++;
    if (place.lon < bounds[0]) bounds[0] = place.lon;
    if (place.lat < bounds[1]) bounds[1] = place.lat;
    if (place.lon > bounds[2]) bounds[2] = place.lon;
    if (place.lat > bounds[3]) bounds[3] = place.lat;
    const x = lonToTileX(place.lon, zoom);
    const y = latToTileY(place.lat, zoom);
    const tileId = zxyToTileId(zoom, x, y);
    const bucket = zxyToTileId(bucketZoom, x >> shift, y >> shift);
    spiller.add(bucket, `${tileId}\t${placeIdToKey(place.id)}\t${JSON.stringify(place)}\n`);
  }
  spiller.flushAll();
  const code = await exited;
  if (code !== 0) throw new Error(`osmium export exited with ${code}`);
  log(`exported ${features.toLocaleString()} features -> ${places.toLocaleString()} places (${ranked.toLocaleString()} with importance, ${areaIndex.size.toLocaleString()} campus areas${areaIndex.skipped ? `, ${areaIndex.skipped} too large to index` : ""})`);
  return { features, places, bounds };
}

// ---------------------------------------------------------------- stage 4+5: tiles and id index
class GrowableF64 {
  data = new Float64Array(1 << 16);
  length = 0;
  push(v: number) {
    if (this.length === this.data.length) {
      const next = new Float64Array(this.data.length * 2);
      next.set(this.data);
      this.data = next;
    }
    this.data[this.length++] = v;
  }
}

const maxBucketBytes = Number(args["max-bucket-mb"]) * 1e6;

/**
 * Yields bucket files small enough to sort in memory, in ascending tile-id order. A bucket over the size
 * limit (a dense metro area) is split into its 16 child regions two zoom levels down; Hilbert order keeps
 * each child's tiles contiguous, so processing children in id order preserves global order.
 */
async function* bucketParts(path: string, z: number): AsyncGenerator<string> {
  if (statSync(path).size <= maxBucketBytes || z + 2 >= zoom) {
    yield path;
    return;
  }
  const childZ = z + 2;
  const shift = zoom - childZ;
  const dir = `${path}.split`;
  mkdirSync(dir, { recursive: true });
  const spiller = new BucketSpiller(dir);
  for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
    if (!line) continue;
    const [, x, y] = tileIdToZxy(Number(line.slice(0, line.indexOf("\t"))));
    spiller.add(zxyToTileId(childZ, x >> shift, y >> shift), line + "\n");
  }
  spiller.flushAll();
  rmSync(path);
  const children = readdirSync(dir)
    .filter((f) => f.endsWith(".tsv"))
    .map((f) => Number(f.slice(0, -4)))
    .sort((a, b) => a - b);
  for (const c of children) yield* bucketParts(join(dir, `${c}.tsv`), childZ);
  rmSync(dir, { recursive: true, force: true });
}

async function tileStage(bounds: Bounds): Promise<Omit<BuildMeta, "format" | "version" | "built_at" | "source_timestamp" | "source_file" | "attribution">> {
  mkdirSync(outDir, { recursive: true });
  const buckets = readdirSync(bucketDir)
    .filter((f) => f.endsWith(".tsv"))
    .map((f) => Number(f.slice(0, -4)))
    .sort((a, b) => a - b);

  const writer = new PMTilesWriter(join(outDir, PLACES_FILE), join(workDir, "tiledata.tmp"));
  const idKeys = new GrowableF64();
  const idTiles = new GrowableF64();

  let done = 0;
  for (const bucket of buckets) {
    for await (const part of bucketParts(join(bucketDir, `${bucket}.tsv`), bucketZoom)) {
      const rows = readFileSync(part, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const t1 = line.indexOf("\t");
          const t2 = line.indexOf("\t", t1 + 1);
          return { tileId: Number(line.slice(0, t1)), key: Number(line.slice(t1 + 1, t2)), json: line.slice(t2 + 1) };
        });
      rows.sort((a, b) => a.tileId - b.tileId || a.key - b.key);
      for (let i = 0; i < rows.length; ) {
        const tileId = rows[i].tileId;
        let j = i;
        const parts: string[] = [];
        const [, tx, ty] = tileIdToZxy(tileId);
        const annotate = areaIndex.size > 0 && areaIndex.mayContain(tx, ty, zoom);
        for (; j < rows.length && rows[j].tileId === tileId; j++) {
          if (annotate) {
            const p = JSON.parse(rows[j].json) as Place;
            const within = areaIndex.parentsOf(p.lon, p.lat, p.id, p.bbox);
            if (within.length) {
              p.within = within;
              rows[j].json = JSON.stringify(p);
            }
          }
          parts.push(rows[j].json);
          idKeys.push(rows[j].key);
          idTiles.push(tileId);
        }
        await writer.addTile(tileId, gzipSync(Buffer.from(`[${parts.join(",")}]`)));
        i = j;
      }
    }
    if (++done % 500 === 0) log(`  ${done}/${buckets.length} regions, ${writer.tileCount.toLocaleString()} tiles`);
  }
  const places = idKeys.length;
  if (!places) throw new Error("No places found in the input");
  const [w, s, e, n] = bounds;
  log(`wrote ${writer.tileCount.toLocaleString()} tiles; finishing archive`);
  await writer.finish({
    tileType: 0, // unknown: gzip'd JSON arrays of Place
    tileCompression: Compression.Gzip,
    minZoom: zoom,
    maxZoom: zoom,
    bounds,
    center: [(w + e) / 2, (s + n) / 2, zoom],
    metadata: { name: "osm-places", format: FORMAT, attribution: ATTRIBUTION, description: "Gzip'd JSON arrays of Place objects" },
  });

  log(`sorting ${places.toLocaleString()} ids`);
  const perm = new Uint32Array(places);
  for (let i = 0; i < places; i++) perm[i] = i;
  const keys = idKeys.data;
  perm.sort((a, b) => keys[a] - keys[b]);

  const blocks = Math.ceil(places / ID_BLOCK_RECORDS);
  const firstKeys = new Float64Array(blocks);
  const fd = openSync(join(outDir, IDS_FILE), "w");
  const chunk = Buffer.alloc(ID_BLOCK_RECORDS * ID_RECORD_BYTES);
  let duplicates = 0;
  try {
    for (let b = 0; b < blocks; b++) {
      const start = b * ID_BLOCK_RECORDS;
      const end = Math.min(places, start + ID_BLOCK_RECORDS);
      firstKeys[b] = keys[perm[start]];
      for (let i = start; i < end; i++) {
        if (i > 0 && keys[perm[i]] === keys[perm[i - 1]]) duplicates++;
        const o = (i - start) * ID_RECORD_BYTES;
        chunk.writeDoubleLE(keys[perm[i]], o);
        chunk.writeUInt32LE(idTiles.data[perm[i]], o + 8);
      }
      writeSync(fd, chunk, 0, (end - start) * ID_RECORD_BYTES);
    }
  } finally {
    closeSync(fd);
  }
  if (duplicates) log(`warning: ${duplicates} duplicate place ids`);
  writeFileSync(join(outDir, IDS_INDEX_FILE), Buffer.from(firstKeys.buffer));

  return { zoom, places, tiles: writer.tileCount, id_blocks: blocks, bounds };
}

// ---------------------------------------------------------------- main
async function main() {
  if (!existsSync(input)) throw new Error(`No such file: ${input}`);
  mkdirSync(workDir, { recursive: true });
  const started = Date.now();
  const source_timestamp = sourceTimestamp();
  log(`building ${version} from ${input} (${(statSync(input).size / 1e6).toFixed(1)} MB), zoom ${zoom}`);

  const filtered = filterStage();
  const exported = await exportStage(filtered);
  const stats = await tileStage(exported.bounds);

  const meta: BuildMeta = {
    format: FORMAT,
    version,
    built_at: new Date().toISOString(),
    source_timestamp,
    source_file: basename(input),
    attribution: ATTRIBUTION,
    ...stats,
  };
  for (const a of areaIndex.areas) {
    // Areas inside other areas (a hospital on a campus) say so, as every other place does.
    const within = areaIndex.parentsOf(a.lon, a.lat, a.id, a.bbox);
    if (within.length) a.within = within;
  }
  const areas = await writeAreasArchive(areaIndex, join(outDir, AREAS_FILE), join(workDir, "areas.tmp"));
  if (areas) {
    meta.areas = areas;
    log(`wrote ${AREAS_FILE}: ${areas.areas.toLocaleString()} areas in ${areas.tiles.toLocaleString()} tiles`);
  }
  writeFileSync(join(outDir, META_FILE), JSON.stringify(meta, null, 2) + "\n");
  log("building name search index");
  meta.search = addNameIndex(outDir, log);
  if (!args["keep-work"]) rmSync(workDir, { recursive: true, force: true });

  const size = readdirSync(outDir).reduce((sum, f) => sum + statSync(join(outDir, f)).size, 0);
  const peakMb = process.resourceUsage().maxRSS / 1024;
  log(`done in ${((Date.now() - started) / 1000).toFixed(1)}s: ${outDir} (${(size / 1e6).toFixed(1)} MB), peak RSS ${peakMb.toFixed(0)} MB`);
  log(`${meta.places.toLocaleString()} places in ${meta.tiles.toLocaleString()} tiles`);
  console.log(outDir);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
