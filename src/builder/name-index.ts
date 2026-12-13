/**
 * Builds the name search index (names.idx / names.dict / names.post, format in shared/names-format.ts)
 * from a finished places.pmtiles: one pass over the tiles collects (term, tile) pairs, a counting sort
 * groups them by term (tiles arrive in ascending id order, so each term's list is already sorted).
 *
 *   tsx src/builder/name-index.ts --dir build/<version>      # adds the index to an existing build
 */
import { closeSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { META_FILE, PLACES_FILE, type BuildMeta } from "../shared/layout";
import {
  ByteWriter,
  CHAMPIONS,
  DICT_BLOCK_ENTRIES,
  NAMES_DICT_FILE,
  NAMES_INDEX_FILE,
  NAMES_POST_FILE,
  indexTerms,
  writeChampions,
  writePostingList,
} from "../shared/names-format";
import type { Place } from "../shared/place";
import { openTiles } from "./pmtiles-read";

class U8Vec {
  data = new Uint8Array(1 << 20);
  length = 0;
  push(v: number) {
    if (this.length === this.data.length) {
      const next = new Uint8Array(this.data.length * 2);
      next.set(this.data);
      this.data = next;
    }
    this.data[this.length++] = v;
  }
}

class U32Vec {
  data = new Uint32Array(1 << 20);
  length = 0;
  push(v: number) {
    if (this.length === this.data.length) {
      const next = new Uint32Array(this.data.length * 2);
      next.set(this.data);
      this.data = next;
    }
    this.data[this.length++] = v;
  }
}

/** Term -> dense id. Sharded because V8 caps a Map at about 16.7M entries. */
class Interner {
  private shards = Array.from({ length: 32 }, () => new Map<string, number>());
  readonly terms: string[] = [];
  id(term: string): number {
    const m = this.shards[(term.charCodeAt(0) + term.charCodeAt(term.length - 1)) & 31];
    let id = m.get(term);
    if (id === undefined) {
      id = this.terms.length;
      this.terms.push(term);
      m.set(term, id);
    }
    return id;
  }
}

/** Names a place can be found by: the same fields the text matcher looks at. */
function placeNames(p: Place): string[] {
  const out = [p.name];
  if (p.brand) out.push(p.brand);
  if (p.alt_names) out.push(...p.alt_names);
  if (p.names) out.push(...Object.values(p.names));
  return out;
}

class FileSink {
  private fd: number;
  private w = new ByteWriter();
  /** Bytes written so far, flushed or not. */
  total = 0;
  constructor(path: string) {
    this.fd = openSync(path, "w");
  }
  get writer(): ByteWriter {
    return this.w;
  }
  /** Position the next byte will land at. */
  get pos(): number {
    return this.total + this.w.length;
  }
  maybeFlush() {
    if (this.w.length >= 4 << 20) this.flush();
  }
  flush() {
    writeSync(this.fd, this.w.view());
    this.total += this.w.length;
    this.w.reset();
  }
  close() {
    this.flush();
    closeSync(this.fd);
  }
}

export interface NameIndexStats {
  terms: number;
  postings: number;
  dict_blocks: number;
  /** Champion tiles kept per term (see names-format.ts); absent when the index has none. */
  champions?: number;
}

export function buildNameIndex(dir: string, log: (msg: string) => void = () => {}): NameIndexStats {
  const tiles = openTiles(join(dir, PLACES_FILE));
  const interner = new Interner();
  let anyImportance = false;
  const pairTerm = new U32Vec();
  const pairTile = new U32Vec();
  const pairImp = new U8Vec();
  const started = Date.now();

  for (let i = 0; i < tiles.ids.length; i++) {
    const places = JSON.parse(tiles.read(i).toString("utf8")) as Place[];
    // Per term in this tile: importance (0..100) of the most important place carrying it.
    const here = new Map<number, number>();
    for (const p of places) {
      const imp = p.importance ? Math.round(p.importance * 100) : 0;
      for (const name of placeNames(p)) {
        for (const t of indexTerms(name)) {
          const id = interner.id(t);
          const seen = here.get(id);
          if (seen === undefined || imp > seen) here.set(id, imp);
          if (imp > 0) anyImportance = true;
        }
      }
    }
    for (const [t, imp] of here) {
      pairTerm.push(t);
      pairTile.push(tiles.ids[i]);
      pairImp.push(imp);
    }
    if (i % 500_000 === 0 && i) log(`  scanned ${i.toLocaleString()}/${tiles.ids.length.toLocaleString()} tiles, ${interner.terms.length.toLocaleString()} terms`);
  }
  tiles.close();
  const terms = interner.terms;
  const nTerms = terms.length;
  const nPairs = pairTerm.length;
  log(`${nTerms.toLocaleString()} terms, ${nPairs.toLocaleString()} (term, tile) pairs in ${((Date.now() - started) / 1000).toFixed(0)}s; sorting`);

  // Terms in dictionary order; counting sort of the pairs by rank.
  const order = new Uint32Array(nTerms);
  for (let i = 0; i < nTerms; i++) order[i] = i;
  order.sort((a, b) => (terms[a] < terms[b] ? -1 : terms[a] > terms[b] ? 1 : 0));
  const rank = new Uint32Array(nTerms);
  for (let r = 0; r < nTerms; r++) rank[order[r]] = r;
  const starts = new Uint32Array(nTerms + 1);
  for (let i = 0; i < nPairs; i++) starts[rank[pairTerm.data[i]] + 1]++;
  for (let r = 0; r < nTerms; r++) starts[r + 1] += starts[r];
  const cursor = starts.slice(0, nTerms);
  const sorted = new Uint32Array(nPairs);
  const sortedImp = new Uint8Array(anyImportance ? nPairs : 0);
  for (let i = 0; i < nPairs; i++) {
    const at = cursor[rank[pairTerm.data[i]]]++;
    sorted[at] = pairTile.data[i];
    if (anyImportance) sortedImp[at] = pairImp.data[i];
  }
  pairTerm.data = new Uint32Array(0);
  pairTile.data = new Uint32Array(0);
  pairImp.data = new Uint8Array(0);

  const dict = new FileSink(join(dir, NAMES_DICT_FILE));
  const post = new FileSink(join(dir, NAMES_POST_FILE));
  const enc = new TextEncoder();
  const blockDict: number[] = [];
  const blockPost: number[] = [];
  const blockFirst: Uint8Array[] = [];
  let prev = new Uint8Array(0);
  for (let r = 0; r < nTerms; r++) {
    const term = terms[order[r]];
    const bytes = enc.encode(term);
    if (r % DICT_BLOCK_ENTRIES === 0) {
      blockDict.push(dict.pos);
      blockPost.push(post.pos);
      blockFirst.push(bytes);
      prev = new Uint8Array(0);
    }
    let shared = 0;
    while (shared < prev.length && shared < bytes.length && prev[shared] === bytes[shared]) shared++;
    const before = post.writer.length;
    writePostingList(post.writer, sorted, starts[r], starts[r + 1]);
    if (anyImportance && starts[r + 1] - starts[r] > CHAMPIONS) writeChampions(post.writer, champions(sorted, sortedImp, starts[r], starts[r + 1]));
    const postLength = post.writer.length - before;
    const w = dict.writer;
    w.varint(shared);
    w.varint(bytes.length - shared);
    w.bytes(bytes.subarray(shared));
    w.varint(starts[r + 1] - starts[r]);
    w.varint(postLength);
    prev = bytes;
    // Flush only between entries (an entry's posting bytes are already complete here).
    dict.maybeFlush();
    post.maybeFlush();
  }
  blockDict.push(dict.pos);
  blockPost.push(post.pos);
  dict.close();
  post.close();
  if (dict.total >= 2 ** 32 || post.total >= 2 ** 32) throw new Error("name index exceeds 4 GB; widen the offsets in names.idx");

  const idx = new ByteWriter();
  const nBlocks = blockFirst.length;
  idx.u32(nBlocks);
  for (let b = 0; b <= nBlocks; b++) {
    idx.u32(blockDict[b]);
    idx.u32(blockPost[b]);
  }
  for (const f of blockFirst) {
    if (f.length > 255) throw new Error("term too long for names.idx");
    idx.u8(f.length);
    idx.bytes(f);
  }
  writeFileSync(join(dir, NAMES_INDEX_FILE), idx.view());
  return { terms: nTerms, postings: nPairs, dict_blocks: nBlocks, ...(anyImportance ? { champions: CHAMPIONS } : {}) };
}

/** The CHAMPIONS most important tiles of a term's posting run [start, end), ascending by tile id. Unranked tiles never qualify. */
function champions(tiles: Uint32Array, imps: Uint8Array, start: number, end: number): Array<{ tile: number; importance: number }> {
  const top: Array<{ tile: number; importance: number }> = [];
  for (let i = start; i < end; i++) if (imps[i] > 0) top.push({ tile: tiles[i], importance: imps[i] });
  if (top.length > CHAMPIONS) {
    top.sort((a, b) => b.importance - a.importance || a.tile - b.tile);
    top.length = CHAMPIONS;
  }
  return top.sort((a, b) => a.tile - b.tile);
}

/** Builds the index for a finished build directory and records it in meta.json. */
export function addNameIndex(dir: string, log: (msg: string) => void = () => {}): NameIndexStats {
  const stats = buildNameIndex(dir, log);
  const metaPath = join(dir, META_FILE);
  const meta = JSON.parse(readFileSync(metaPath, "utf8")) as BuildMeta;
  meta.search = stats;
  writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n");
  return stats;
}

if (process.argv[1] && /name-index\.[tj]s$/.test(process.argv[1])) {
  const { values } = parseArgs({ options: { dir: { type: "string" } } });
  if (!values.dir) {
    console.error("usage: name-index.ts --dir build/<version>");
    process.exit(2);
  }
  const log = (m: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);
  const stats = addNameIndex(resolve(values.dir), log);
  log(`done: ${JSON.stringify(stats)}`);
}
