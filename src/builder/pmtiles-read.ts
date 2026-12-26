import { closeSync, openSync, readSync } from "node:fs";
import { gunzipSync } from "node:zlib";

export interface TileList {
  /** Tile ids ascending, with each tile's byte offset (from the start of the file) and length. */
  ids: Float64Array;
  offsets: Float64Array;
  lengths: Uint32Array;
  /** Reads and gunzips one tile. */
  read(i: number): Buffer;
  /** The stored (gzip'd) bytes of one tile. */
  readRaw(i: number): Buffer;
  close(): void;
}

/** Walks the directories of a single-zoom, gzip-compressed PMTiles v3 archive written by PMTilesWriter. */
export function openTiles(path: string): TileList {
  const fd = openSync(path, "r");
  const pread = (off: number, len: number) => {
    const b = Buffer.alloc(len);
    const n = readSync(fd, b, 0, len, off);
    return n === len ? b : b.subarray(0, n);
  };
  const head = pread(0, 127);
  if (head.toString("latin1", 0, 7) !== "PMTiles" || head[7] !== 3) throw new Error(`${path} is not a PMTiles v3 archive`);
  const u64 = (o: number) => Number(head.readBigUInt64LE(o));
  const [rootOff, rootLen, leafOff, dataOff] = [u64(8), u64(16), u64(40), u64(56)];
  if (head[97] !== 2 || head[98] !== 2) throw new Error("expected gzip internal and tile compression");

  const ids: number[] = [];
  const offsets: number[] = [];
  const lengths: number[] = [];
  const parseDir = (off: number, len: number) => {
    const raw = gunzipSync(pread(off, len));
    let p = 0;
    const varint = () => {
      let r = 0;
      let m = 1;
      let b: number;
      do {
        b = raw[p++];
        r += (b & 0x7f) * m;
        m *= 128;
      } while (b & 0x80);
      return r;
    };
    const n = varint();
    const e = Array.from({ length: n }, () => ({ id: 0, run: 0, len: 0, off: 0 }));
    let id = 0;
    for (const x of e) {
      id += varint();
      x.id = id;
    }
    for (const x of e) x.run = varint();
    for (const x of e) x.len = varint();
    e.forEach((x, i) => {
      const v = varint();
      x.off = v === 0 && i > 0 ? e[i - 1].off + e[i - 1].len : v - 1;
    });
    for (const x of e) {
      if (x.run === 0) parseDir(leafOff + x.off, x.len);
      else {
        for (let r = 0; r < x.run; r++) {
          ids.push(x.id + r);
          offsets.push(dataOff + x.off);
          lengths.push(x.len);
        }
      }
    }
  };
  parseDir(rootOff, rootLen);

  return {
    ids: Float64Array.from(ids),
    offsets: Float64Array.from(offsets),
    lengths: Uint32Array.from(lengths),
    read: (i) => gunzipSync(pread(offsets[i], lengths[i])),
    readRaw: (i) => pread(offsets[i], lengths[i]),
    close: () => closeSync(fd),
  };
}
