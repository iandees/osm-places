// Exploratory: how big/skewed would a name-token search index be?
// tsx --max-old-space-size=40000 scripts/name-index-stats.ts build/<v>/places.pmtiles
import { openSync, readSync } from "node:fs";
import { gunzipSync } from "node:zlib";

const fd = openSync(process.argv[2], "r");
const read = (off: number, len: number) => { const b = Buffer.alloc(len); readSync(fd, b, 0, len, off); return b; };
const hb = read(0, 127);
const dv = new DataView(hb.buffer, hb.byteOffset, hb.byteLength);
const u64 = (o: number) => Number(dv.getBigUint64(o, true));
const [rootOff, rootLen, leafOff, dataOff] = [u64(8), u64(16), u64(40), u64(56)];

function parseDir(off: number, len: number) {
  const raw = gunzipSync(read(off, len));
  let p = 0;
  const varint = () => { let r = 0, m = 1, b: number; do { b = raw[p++]; r += (b & 0x7f) * m; m *= 128; } while (b & 0x80); return r; };
  const n = varint();
  const e = Array.from({ length: n }, () => ({ id: 0, run: 0, len: 0, off: 0 }));
  let id = 0;
  for (const x of e) { id += varint(); x.id = id; }
  for (const x of e) x.run = varint();
  for (const x of e) x.len = varint();
  e.forEach((x, i) => { const v = varint(); x.off = v === 0 && i > 0 ? e[i - 1].off + e[i - 1].len : v - 1; });
  return e;
}
const tiles: { id: number; off: number; len: number }[] = [];
(function walk(es: ReturnType<typeof parseDir>) {
  for (const e of es) e.run === 0 ? walk(parseDir(leafOff + e.off, e.len)) : tiles.push(e);
})(parseDir(rootOff, rootLen));

const norm = (s: string) => s.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase();
const tokenize = (s: string) => norm(s).match(/[\p{L}\p{N}]+/gu) ?? [];

const postings = new Map<string, number[]>(); // token -> tile ordinal per place (non-decreasing)
// V8 caps a Map at ~16.7M entries, so shard the full-name counter
const SH = 16;
const fullShards = Array.from({ length: SH }, () => new Map<string, number>());
const shard = (s: string) => { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return fullShards[(h >>> 0) % SH]; };
let places = 0, withTokens = 0, totalPostings = 0, cjkTokens = 0;
const t0 = Date.now();
tiles.forEach((t, ord) => {
  const arr = JSON.parse(gunzipSync(read(dataOff + t.off, t.len)).toString());
  for (const p of arr) {
    places++;
    const names = new Set<string>([p.name]);
    if (p.brand) names.add(p.brand);
    for (const a of p.alt_names ?? []) names.add(a);
    for (const v of Object.values(p.names ?? {})) names.add(v as string);
    const toks = new Set<string>();
    for (const n of names) for (const tk of tokenize(n)) toks.add(tk);
    if (toks.size) withTokens++;
    for (const tk of toks) {
      let l = postings.get(tk);
      if (!l) postings.set(tk, (l = []));
      if (l[l.length - 1] !== ord) l.push(ord); // distinct tiles per token
      totalPostings++;
      if (/[぀-ヿ㐀-鿿가-힯]/.test(tk)) cjkTokens++;
    }
    const fn = norm(p.name);
    const m = shard(fn);
    m.set(fn, (m.get(fn) ?? 0) + 1);
  }
  if (ord % 500000 === 0) console.error(`${ord}/${tiles.length} tiles, ${postings.size} tokens, ${((Date.now() - t0) / 1000) | 0}s`);
});

// size of "token -> sorted tile-id deltas (varint)" and per-token stats
const vlen = (n: number) => (n < 128 ? 1 : n < 16384 ? 2 : n < 2097152 ? 3 : n < 268435456 ? 4 : 5);
let bytesTileDelta = 0, tokenBytes = 0;
const rows: [string, number, number][] = [];
for (const [tk, ords] of postings) {
  let prev = 0, b = 0;
  for (const o of ords) { b += vlen(tiles[o].id - prev); prev = tiles[o].id; }
  bytesTileDelta += b; tokenBytes += Buffer.byteLength(tk) + 4;
  rows.push([tk, ords.length, b]);
}
rows.sort((a, b) => b[2] - a[2]);
const prefix = new Map<string, number>(); // 3-char prefix -> bytes
for (const [tk, , b] of rows) { const k = [...tk].slice(0, 3).join(""); prefix.set(k, (prefix.get(k) ?? 0) + b); }
const pv = [...prefix.entries()].sort((a, b) => b[1] - a[1]);
const top = (m: Map<string, number>, n: number) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
const sizes = rows.map((r) => r[2]).sort((a, b) => a - b);
const q = (f: number) => sizes[Math.floor(f * (sizes.length - 1))];

console.log(JSON.stringify({
  places, withTokens, distinctTokens: postings.size, totalPostings, cjkTokenPostings: cjkTokens,
  distinctFullNames: fullShards.reduce((a, m) => a + m.size, 0),
  topFullNames: fullShards.flatMap((m) => top(m, 15)).sort((a, b) => b[1] - a[1]).slice(0, 15),
  tileDeltaIndexBytes: bytesTileDelta, tokenDictBytes: tokenBytes,
  perTokenBytes: { p50: q(0.5), p90: q(0.9), p99: q(0.99), p999: q(0.999), max: sizes[sizes.length - 1] },
  heaviestTokens: rows.slice(0, 20).map(([t, tl, b]) => ({ t, tiles: tl, bytes: b })),
  prefix3: { distinct: pv.length, top: pv.slice(0, 10), over1MB: pv.filter((x) => x[1] > 1e6).length, over10MB: pv.filter((x) => x[1] > 1e7).length },
}, null, 1));
