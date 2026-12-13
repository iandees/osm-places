/** Reader for the name search index (format in names-format.ts). Runs in the Worker and in Node tests. */
import {
  ByteReader,
  CHAMPIONS,
  NAMES_DICT_FILE,
  NAMES_INDEX_FILE,
  NAMES_POST_FILE,
  POSTING_HEADER_READ,
  decodeIds,
  inRanges,
  overlapsRanges,
  readPostingHeader,
  splitChampions,
  type Champion,
} from "./names-format";
import type { ObjectStore } from "./query";

export interface TermEntry {
  term: string;
  /** Number of tiles holding the term. */
  count: number;
  postOffset: number;
  postLength: number;
}

type Ranges = ReadonlyArray<readonly [number, number]>;

interface IdxData {
  firstTerms: string[];
  dictOffsets: Uint32Array;
  postOffsets: Uint32Array;
}

const MAX_PREFIX_BLOCKS = 16;
const PREFIX_FETCH_PARALLEL = 4;
const BLOCK_CACHE = 256;
const LIST_CACHE = 2000;

export class NameIndex {
  private idx?: Promise<IdxData>;
  private blocks = new Map<number, Promise<TermEntry[]>>();
  private lists = new Map<number, Promise<number[]>>();
  /** Champions of posting lists read whole so far, by posting offset. */
  private champs = new Map<number, Champion[]>();

  /** `keyOf` maps a file name (names.dict, ...) to its object key. */
  constructor(
    private readonly store: ObjectStore,
    private readonly keyOf: (file: string) => string,
    /** Whether long posting lists end with a champion trailer (meta.search.champions). */
    private readonly hasChampions = false,
  ) {}

  /**
   * Most important tiles of a term, known once its whole list has been read (tiles() with no location window).
   * Empty for rare terms, for indexes without champions, and before the list was read.
   */
  champions(entry: TermEntry): Champion[] {
    return this.champs.get(entry.postOffset) ?? [];
  }

  /** The list proper of a whole posting list, remembering its champions. */
  private whole(entry: TermEntry, buf: Uint8Array): Uint8Array {
    if (!this.hasChampions || entry.count <= CHAMPIONS) return buf;
    const { list, champions } = splitChampions(buf);
    this.champs.set(entry.postOffset, champions);
    while (this.champs.size > LIST_CACHE) this.champs.delete(this.champs.keys().next().value!);
    return list;
  }

  private loadIdx(): Promise<IdxData> {
    this.idx ??= this.store.get(this.keyOf(NAMES_INDEX_FILE)).then((buf) => {
      if (!buf) throw new Error("name index is missing");
      const dv = new DataView(buf);
      const n = dv.getUint32(0, true);
      const dictOffsets = new Uint32Array(n + 1);
      const postOffsets = new Uint32Array(n + 1);
      for (let i = 0; i <= n; i++) {
        dictOffsets[i] = dv.getUint32(4 + i * 8, true);
        postOffsets[i] = dv.getUint32(8 + i * 8, true);
      }
      const bytes = new Uint8Array(buf);
      const dec = new TextDecoder();
      const firstTerms: string[] = [];
      let pos = 4 + (n + 1) * 8;
      for (let i = 0; i < n; i++) {
        const len = bytes[pos++];
        firstTerms.push(dec.decode(bytes.subarray(pos, pos + len)));
        pos += len;
      }
      return { firstTerms, dictOffsets, postOffsets };
    });
    this.idx.catch(() => (this.idx = undefined));
    return this.idx;
  }

  /** Index of the last block whose first term is <= term, or -1. */
  private findBlock(idx: IdxData, term: string): number {
    let lo = 0;
    let hi = idx.firstTerms.length - 1;
    if (hi < 0 || term < idx.firstTerms[0]) return -1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (idx.firstTerms[mid] <= term) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  private block(idx: IdxData, b: number): Promise<TermEntry[]> {
    let p = this.blocks.get(b);
    if (p) return p;
    p = this.store
      .getRange(this.keyOf(NAMES_DICT_FILE), idx.dictOffsets[b], idx.dictOffsets[b + 1] - idx.dictOffsets[b])
      .then((buf) => {
        const r = new ByteReader(new Uint8Array(buf));
        const dec = new TextDecoder();
        const out: TermEntry[] = [];
        let prev = new Uint8Array(0);
        let postOffset = idx.postOffsets[b];
        while (!r.done) {
          const shared = r.varint();
          const suffix = r.bytes(r.varint());
          const cur = new Uint8Array(shared + suffix.length);
          cur.set(prev.subarray(0, shared));
          cur.set(suffix, shared);
          const count = r.varint();
          const postLength = r.varint();
          out.push({ term: dec.decode(cur), count, postOffset, postLength });
          postOffset += postLength;
          prev = cur;
        }
        return out;
      });
    this.blocks.set(b, p);
    p.catch(() => this.blocks.delete(b));
    while (this.blocks.size > BLOCK_CACHE) this.blocks.delete(this.blocks.keys().next().value!);
    return p;
  }

  async lookup(term: string): Promise<TermEntry | null> {
    const idx = await this.loadIdx();
    const b = this.findBlock(idx, term);
    if (b < 0) return null;
    return (await this.block(idx, b)).find((e) => e.term === term) ?? null;
  }

  /**
   * Indexed terms starting with `prefix`, the `max` most widespread first. Scans at most
   * MAX_PREFIX_BLOCKS dictionary blocks, so very short prefixes are best effort.
   */
  async expand(prefix: string, max: number): Promise<TermEntry[]> {
    const idx = await this.loadIdx();
    const start = Math.max(0, this.findBlock(idx, prefix));
    const found: TermEntry[] = [];
    const last = Math.min(idx.firstTerms.length, start + MAX_PREFIX_BLOCKS);
    for (let b = start; b < last; b += PREFIX_FETCH_PARALLEL) {
      const group = Array.from({ length: Math.min(PREFIX_FETCH_PARALLEL, last - b) }, (_, i) => this.block(idx, b + i));
      for (const entries of await Promise.all(group)) {
        for (const e of entries) if (e.term.startsWith(prefix)) found.push(e);
      }
      const next = idx.firstTerms[b + group.length];
      if (next !== undefined && next > prefix && !next.startsWith(prefix)) break;
    }
    return found.sort((a, b) => b.count - a.count).slice(0, max);
  }

  /** Ascending tile ids holding the term, limited to `ranges` (null = anywhere). */
  async tiles(entry: TermEntry, ranges: Ranges | null): Promise<number[]> {
    const post = this.keyOf(NAMES_POST_FILE);
    if (entry.postLength <= POSTING_HEADER_READ) {
      let p = this.lists.get(entry.postOffset);
      if (!p) {
        p = this.store.getRange(post, entry.postOffset, entry.postLength).then((buf) => decodeWhole(this.whole(entry, new Uint8Array(buf))));
        this.lists.set(entry.postOffset, p);
        p.catch(() => this.lists.delete(entry.postOffset));
        while (this.lists.size > LIST_CACHE) this.lists.delete(this.lists.keys().next().value!);
      }
      const all = await p;
      return ranges ? all.filter((id) => inRanges(ranges, id)) : all;
    }

    const head = new Uint8Array(await this.store.getRange(post, entry.postOffset, Math.min(entry.postLength, POSTING_HEADER_READ)));
    let header = readPostingHeader(head);
    if (!ranges || !header?.blocks) {
      const whole = header && head.length === entry.postLength ? head : new Uint8Array(await this.store.getRange(post, entry.postOffset, entry.postLength));
      const all = decodeWhole(this.whole(entry, whole));
      return ranges ? all.filter((id) => inRanges(ranges, id)) : all;
    }

    const { blocks, bodyStart } = header;
    const out: number[] = [];
    // Blocks that may hold ids in range, merged into byte runs so each run is one read.
    let b = 0;
    while (b < blocks.length) {
      const hiOf = (i: number) => (i + 1 < blocks.length ? blocks[i + 1].first - 1 : Infinity);
      if (!overlapsRanges(ranges, blocks[b].first, hiOf(b))) {
        b++;
        continue;
      }
      let e = b;
      while (e + 1 < blocks.length && overlapsRanges(ranges, blocks[e + 1].first, hiOf(e + 1))) e++;
      const from = bodyStart + blocks[b].bodyOffset;
      const to = bodyStart + blocks[e].bodyOffset + blocks[e].bodyLength;
      const bytes =
        to <= head.length
          ? head.subarray(from, to)
          : new Uint8Array(await this.store.getRange(post, entry.postOffset + from, to - from));
      for (let i = b; i <= e; i++) {
        const o = blocks[i].bodyOffset - blocks[b].bodyOffset;
        decodeIds(bytes.subarray(o, o + blocks[i].bodyLength), blocks[i].count, blocks[i].first, ranges, out);
      }
      b = e + 1;
    }
    return out;
  }
}

function decodeWhole(buf: Uint8Array): number[] {
  const header = readPostingHeader(buf);
  if (!header) throw new Error("corrupt posting list");
  const out: number[] = [];
  if (!header.blocks) {
    const r = new ByteReader(buf);
    r.pos = 0;
    const n = r.varint();
    let id = 0;
    for (let i = 0; i < n; i++) {
      id += r.varint();
      out.push(id);
    }
    return out;
  }
  for (const blk of header.blocks) {
    const start = header.bodyStart + blk.bodyOffset;
    decodeIds(buf.subarray(start, start + blk.bodyLength), blk.count, blk.first, null, out);
  }
  return out;
}

/** Intersection of two ascending lists. */
export function intersectSorted(a: number[], b: number[]): number[] {
  const out: number[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] < b[j]) i++;
    else if (a[i] > b[j]) j++;
    else {
      out.push(a[i]);
      i++;
      j++;
    }
  }
  return out;
}

/** Union of ascending lists, without duplicates. */
export function unionSorted(lists: number[][]): number[] {
  if (lists.length === 1) return lists[0];
  const all = lists.flat().sort((x, y) => x - y);
  return all.filter((v, i) => i === 0 || v !== all[i - 1]);
}
