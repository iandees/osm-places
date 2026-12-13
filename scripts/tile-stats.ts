// Print tile size distribution for a built places.pmtiles: tsx scripts/tile-stats.ts build/<v>/places.pmtiles
import { openSync, readSync } from "node:fs";
import { gunzipSync } from "node:zlib";

const fd = openSync(process.argv[2], "r");
const read = (off: number, len: number) => {
  const b = Buffer.alloc(len);
  readSync(fd, b, 0, len, off);
  return b;
};
const buf = read(0, 127);
const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
const u64 = (o: number) => Number(dv.getBigUint64(o, true));
const [rootOff, rootLen, leafOff] = [u64(8), u64(16), u64(40)];
const compressed = buf[97] === 2;

function parseDir(off: number, len: number) {
  let raw = read(off, len);
  if (compressed) raw = gunzipSync(raw);
  let p = 0;
  const varint = () => {
    let r = 0, m = 1, b: number;
    do { b = raw[p++]; r += (b & 0x7f) * m; m *= 128; } while (b & 0x80);
    return r;
  };
  const n = varint();
  const e = Array.from({ length: n }, () => ({ id: 0, run: 0, len: 0, off: 0 }));
  let id = 0;
  for (const x of e) { id += varint(); x.id = id; }
  for (const x of e) x.run = varint();
  for (const x of e) x.len = varint();
  e.forEach((x, i) => {
    const v = varint();
    x.off = v === 0 && i > 0 ? e[i - 1].off + e[i - 1].len : v - 1;
  });
  return e;
}

const sizes: number[] = [];
(function walk(entries: ReturnType<typeof parseDir>) {
  for (const e of entries) {
    if (e.run === 0) walk(parseDir(leafOff + e.off, e.len));
    else sizes.push(e.len);
  }
})(parseDir(rootOff, rootLen));

sizes.sort((a, b) => a - b);
const q = (f: number) => sizes[Math.min(sizes.length - 1, Math.floor(f * sizes.length))];
const kb = (n: number) => (n / 1024).toFixed(1) + " KB";
console.log(`tiles ${sizes.length}, total ${(sizes.reduce((a, b) => a + b, 0) / 1e6).toFixed(1)} MB (gzip'd)`);
console.log(`p50 ${kb(q(0.5))}  p90 ${kb(q(0.9))}  p99 ${kb(q(0.99))}  p99.9 ${kb(q(0.999))}  max ${kb(sizes[sizes.length - 1])}`);
console.log(`tiles over 256 KB: ${sizes.filter((s) => s > 262144).length}, over 1 MB: ${sizes.filter((s) => s > 1048576).length}`);
