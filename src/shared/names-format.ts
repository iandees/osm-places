/**
 * Name search index format, shared by the builder (encode) and the Worker (decode). No node: imports.
 *
 * The index maps a search term to the sorted PMTiles tile ids that contain a place with that term in
 * a name, brand, alt name or localized name. The query side fetches those tiles and verifies matches
 * with the same text matcher /nearby uses, so the index only has to be a good candidate generator.
 *
 *   names.idx   u32 nBlocks; then (nBlocks + 1) x { u32 dictOffset, u32 postOffset }  (last pair = file ends);
 *               then nBlocks x { u8 byteLength, utf8 bytes } = first term of each dictionary block.
 *               Loaded whole by the Worker (about 1 MB for the planet).
 *   names.dict  Blocks of up to DICT_BLOCK_ENTRIES terms in sorted (UTF-16 code unit) order, front coded:
 *               per entry varint shared-prefix-bytes, varint suffix-bytes, suffix, varint tile-count, varint posting-bytes.
 *   names.post  One posting list per term, in dictionary order. varint n, then:
 *                 n <= POSTING_BLOCK_IDS: n varint deltas (first value absolute);
 *                 else: varint nBlocks, per block { varint first-id delta from previous block's first, varint body bytes },
 *                       then the bodies: each block's (count - 1) varint deltas after its first id.
 *               The header lets a reader fetch only the blocks overlapping a location window.
 *               Lists of more than CHAMPIONS tiles may end with a champion trailer (meta.search.champions says so):
 *                 varint k, then k x { varint tile-id delta, u8 importance 1..100 } for the k tiles whose best matching
 *                 place is most important (ascending tile id), then u16le byte length of all of that. Older readers
 *                 stop at the end of the list proper and never see it.
 */
import { normalizeText } from "./text";

export const NAMES_DICT_FILE = "names.dict";
export const NAMES_POST_FILE = "names.post";
export const NAMES_INDEX_FILE = "names.idx";

export const DICT_BLOCK_ENTRIES = 256;
export const POSTING_BLOCK_IDS = 256;
/** How much of a long posting list is read up front to get its block table. */
export const POSTING_HEADER_READ = 16384;
export const MAX_TERM_CHARS = 48;
/** Most important tiles kept per term, for terms in more tiles than this. */
export const CHAMPIONS = 40;

// ---------- varints ----------

export class ByteWriter {
  buf = new Uint8Array(1 << 16);
  length = 0;
  private ensure(n: number) {
    if (this.length + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.length + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
  }
  varint(n: number) {
    this.ensure(10);
    while (n >= 128) {
      this.buf[this.length++] = (n % 128) | 128;
      n = Math.floor(n / 128);
    }
    this.buf[this.length++] = n;
  }
  bytes(b: Uint8Array) {
    this.ensure(b.length);
    this.buf.set(b, this.length);
    this.length += b.length;
  }
  u8(n: number) {
    this.ensure(1);
    this.buf[this.length++] = n;
  }
  u32(n: number) {
    this.ensure(4);
    new DataView(this.buf.buffer).setUint32(this.length, n, true);
    this.length += 4;
  }
  view(): Uint8Array {
    return this.buf.subarray(0, this.length);
  }
  reset() {
    this.length = 0;
  }
}

export class ByteReader {
  pos = 0;
  constructor(readonly buf: Uint8Array) {}
  varint(): number {
    let r = 0;
    let m = 1;
    let b: number;
    do {
      b = this.buf[this.pos++];
      r += (b & 127) * m;
      m *= 128;
    } while (b & 128);
    return r;
  }
  bytes(n: number): Uint8Array {
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  get done(): boolean {
    return this.pos >= this.buf.length;
  }
}

// ---------- terms ----------

// Han and kana have no spaces between words, so they are indexed as overlapping character pairs.
const CJK_CHAR = "\\u3040-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff\\u{20000}-\\u{2fa1f}";
const SEGMENT = new RegExp(`[${CJK_CHAR}]+|[^${CJK_CHAR}]+`, "gu");
const IS_CJK = new RegExp(`^[${CJK_CHAR}]+$`, "u");

/** Segments of one normalized word: runs of CJK characters, and everything else. */
function segments(word: string): string[] {
  return word.match(SEGMENT) ?? [];
}

/** Terms under which a name is indexed. Single non-CJK characters are skipped: too common to narrow anything. */
export function indexTerms(text: string): string[] {
  const out: string[] = [];
  for (const word of normalizeText(text).split(" ")) {
    if (!word) continue;
    for (const seg of segments(word)) {
      if (IS_CJK.test(seg)) {
        const chars = Array.from(seg);
        if (chars.length === 1) out.push(seg);
        else for (let i = 0; i + 1 < chars.length; i++) out.push(chars[i] + chars[i + 1]);
      } else if (seg.length >= 2 && seg.length <= MAX_TERM_CHARS) out.push(seg);
    }
  }
  return out;
}

export interface QueryTerm {
  text: string;
  /** Matches every indexed term starting with `text` (the word being typed). */
  prefix: boolean;
}

/**
 * Terms a query needs, all required. The last word is a prefix unless the query ends in whitespace.
 * Terms too short to be indexed are dropped (the place matcher still applies them).
 */
export function queryTerms(q: string): QueryTerm[] {
  const words = normalizeText(q).split(" ").filter(Boolean);
  const typing = !/\s$/.test(q);
  const out: QueryTerm[] = [];
  const seen = new Set<string>();
  const add = (text: string, prefix: boolean) => {
    const k = `${prefix ? "p" : "e"}:${text}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ text, prefix });
  };
  words.forEach((word, wi) => {
    const segs = segments(word);
    segs.forEach((seg, si) => {
      const last = typing && wi === words.length - 1 && si === segs.length - 1;
      if (IS_CJK.test(seg)) {
        const chars = Array.from(seg);
        if (chars.length === 1) add(seg, last);
        else for (let i = 0; i + 1 < chars.length; i++) add(chars[i] + chars[i + 1], false);
      } else if (seg.length >= 2) add(seg.slice(0, MAX_TERM_CHARS), last && seg.length < MAX_TERM_CHARS);
    });
  });
  return out;
}

// ---------- encoding (builder) ----------

/** Appends the posting list for strictly ascending `ids`. */
export function writePostingList(w: ByteWriter, ids: ArrayLike<number>, start: number, end: number) {
  const n = end - start;
  w.varint(n);
  if (n <= POSTING_BLOCK_IDS) {
    let prev = 0;
    for (let i = start; i < end; i++) {
      w.varint(ids[i] - prev);
      prev = ids[i];
    }
    return;
  }
  const nBlocks = Math.ceil(n / POSTING_BLOCK_IDS);
  const bodies: Uint8Array[] = [];
  const body = new ByteWriter();
  const firsts: number[] = [];
  for (let b = 0; b < nBlocks; b++) {
    const s = start + b * POSTING_BLOCK_IDS;
    const e = Math.min(end, s + POSTING_BLOCK_IDS);
    firsts.push(ids[s]);
    body.reset();
    for (let i = s + 1; i < e; i++) body.varint(ids[i] - ids[i - 1]);
    bodies.push(body.view().slice());
  }
  w.varint(nBlocks);
  let prevFirst = 0;
  for (let b = 0; b < nBlocks; b++) {
    w.varint(firsts[b] - prevFirst);
    prevFirst = firsts[b];
    w.varint(bodies[b].length);
  }
  for (const b of bodies) w.bytes(b);
}

export interface Champion {
  tile: number;
  /** 1..100 */
  importance: number;
}

/** Appends a champion trailer for `items` (ascending tile id). */
export function writeChampions(w: ByteWriter, items: ReadonlyArray<Champion>) {
  const start = w.length;
  w.varint(items.length);
  let prev = 0;
  for (const c of items) {
    w.varint(c.tile - prev);
    w.u8(c.importance);
    prev = c.tile;
  }
  const len = w.length - start;
  w.u8(len & 255);
  w.u8(len >> 8);
}

/** Splits a posting list that carries a champion trailer into the list proper and the champions. */
export function splitChampions(buf: Uint8Array): { list: Uint8Array; champions: Champion[] } {
  const len = buf[buf.length - 2] | (buf[buf.length - 1] << 8);
  const start = buf.length - 2 - len;
  if (start < 0) throw new Error("corrupt champion trailer");
  const r = new ByteReader(buf.subarray(start, buf.length - 2));
  const k = r.varint();
  const champions: Champion[] = [];
  let tile = 0;
  for (let i = 0; i < k; i++) {
    tile += r.varint();
    champions.push({ tile, importance: r.bytes(1)[0] });
  }
  return { list: buf.subarray(0, start), champions };
}

// ---------- decoding (Worker) ----------

export interface PostingHeader {
  n: number;
  /** Absent for short lists, which are one run of deltas. */
  blocks?: { first: number; bodyOffset: number; bodyLength: number; count: number }[];
  /** Offset of the first byte after the header. */
  bodyStart: number;
}

/** Parses the start of a posting list. Returns null if `buf` is too short to hold the whole header. */
export function readPostingHeader(buf: Uint8Array): PostingHeader | null {
  try {
    const r = new ByteReader(buf);
    const n = r.varint();
    if (n <= POSTING_BLOCK_IDS) return { n, bodyStart: r.pos };
    const nBlocks = r.varint();
    const blocks: NonNullable<PostingHeader["blocks"]> = [];
    let first = 0;
    let off = 0;
    for (let b = 0; b < nBlocks; b++) {
      first += r.varint();
      const bodyLength = r.varint();
      if (r.pos > buf.length) return null;
      blocks.push({ first, bodyOffset: off, bodyLength, count: Math.min(POSTING_BLOCK_IDS, n - b * POSTING_BLOCK_IDS) });
      off += bodyLength;
    }
    if (r.pos > buf.length) return null;
    return { n, blocks, bodyStart: r.pos };
  } catch {
    return null;
  }
}

/** Decodes a run of `count` ids whose first (absolute) id is `first`, pushing those within `ranges` onto `out`. */
export function decodeIds(
  body: Uint8Array,
  count: number,
  first: number,
  ranges: ReadonlyArray<readonly [number, number]> | null,
  out: number[],
) {
  const r = new ByteReader(body);
  let id = first;
  for (let i = 0; i < count; i++) {
    if (i > 0) id += r.varint();
    if (!ranges || inRanges(ranges, id)) out.push(id);
  }
}

/** `ranges` sorted ascending and non-overlapping. */
export function inRanges(ranges: ReadonlyArray<readonly [number, number]>, id: number): boolean {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (id < ranges[mid][0]) hi = mid - 1;
    else if (id > ranges[mid][1]) lo = mid + 1;
    else return true;
  }
  return false;
}

/** Whether any id in [lo, hi] might lie within `ranges`. */
export function overlapsRanges(ranges: ReadonlyArray<readonly [number, number]>, lo: number, hi: number): boolean {
  let a = 0;
  let b = ranges.length - 1;
  while (a <= b) {
    const mid = (a + b) >> 1;
    if (hi < ranges[mid][0]) b = mid - 1;
    else if (lo > ranges[mid][1]) a = mid + 1;
    else return true;
  }
  return false;
}
