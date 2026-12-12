/**
 * Streaming PMTiles v3 writer (https://github.com/protomaps/PMTiles/blob/main/spec/v3/spec.md).
 *
 * Tiles must be added in ascending tile-id order. Tile bytes are appended to a temp file as they arrive,
 * so memory use is ~16 bytes per tile entry rather than the size of the archive.
 */
import { createReadStream, createWriteStream, openSync, writeSync, closeSync, unlinkSync, rmSync, type WriteStream } from "node:fs";
import { once } from "node:events";
import { gzipSync } from "node:zlib";
import { pipeline } from "node:stream/promises";

const HEADER_BYTES = 127;
const ROOT_MAX_BYTES = 16384 - HEADER_BYTES;

export enum Compression {
  None = 1,
  Gzip = 2,
}

export interface WriterHeaderOptions {
  tileType: number;
  tileCompression: Compression;
  minZoom: number;
  maxZoom: number;
  bounds: [number, number, number, number];
  center: [number, number, number];
  metadata: Record<string, unknown>;
}

class GrowableNumbers {
  data = new Float64Array(1024);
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

function writeVarint(out: number[], value: number) {
  // Arithmetic (not bitwise) so values above 2^32 encode correctly.
  let v = value;
  while (v >= 0x80) {
    out.push((v % 0x80) | 0x80);
    v = Math.floor(v / 0x80);
  }
  out.push(v);
}

interface Entries {
  tileIds: ArrayLike<number>;
  offsets: ArrayLike<number>;
  lengths: ArrayLike<number>;
  runLengths: ArrayLike<number>;
}

function serializeDirectory(e: Entries, start: number, end: number): Buffer {
  const out: number[] = [];
  writeVarint(out, end - start);
  let last = 0;
  for (let i = start; i < end; i++) {
    writeVarint(out, e.tileIds[i] - last);
    last = e.tileIds[i];
  }
  for (let i = start; i < end; i++) writeVarint(out, e.runLengths[i]);
  for (let i = start; i < end; i++) writeVarint(out, e.lengths[i]);
  for (let i = start; i < end; i++) {
    if (i > start && e.offsets[i] === e.offsets[i - 1] + e.lengths[i - 1]) writeVarint(out, 0);
    else writeVarint(out, e.offsets[i] + 1);
  }
  return gzipSync(Buffer.from(out));
}

function buildDirectories(e: Entries, count: number): { root: Buffer; leaves: Buffer } {
  if (count === 0) throw new Error("PMTiles archive needs at least one tile");
  const root = serializeDirectory(e, 0, count);
  if (root.length <= ROOT_MAX_BYTES) return { root, leaves: Buffer.alloc(0) };

  let leafSize = Math.max(4096, Math.ceil(count / 3500));
  for (;;) {
    const leafBufs: Buffer[] = [];
    const rootE = { tileIds: [] as number[], offsets: [] as number[], lengths: [] as number[], runLengths: [] as number[] };
    let offset = 0;
    for (let i = 0; i < count; i += leafSize) {
      const leaf = serializeDirectory(e, i, Math.min(count, i + leafSize));
      rootE.tileIds.push(e.tileIds[i]);
      rootE.offsets.push(offset);
      rootE.lengths.push(leaf.length);
      rootE.runLengths.push(0);
      leafBufs.push(leaf);
      offset += leaf.length;
    }
    const rootBuf = serializeDirectory(rootE, 0, rootE.tileIds.length);
    if (rootBuf.length <= ROOT_MAX_BYTES) return { root: rootBuf, leaves: Buffer.concat(leafBufs) };
    leafSize *= 2;
  }
}

export class PMTilesWriter {
  private tileIds = new GrowableNumbers();
  private offsets = new GrowableNumbers();
  private lengths = new GrowableNumbers();
  private dataOut: WriteStream;
  private dataLength = 0;

  constructor(
    private readonly outPath: string,
    private readonly tmpDataPath = outPath + ".tiledata",
  ) {
    this.dataOut = createWriteStream(tmpDataPath);
  }

  get tileCount(): number {
    return this.tileIds.length;
  }

  async addTile(tileId: number, data: Uint8Array): Promise<void> {
    const n = this.tileIds.length;
    if (n > 0 && tileId <= this.tileIds.data[n - 1]) {
      throw new Error(`Tiles must be added in ascending order (got ${tileId} after ${this.tileIds.data[n - 1]})`);
    }
    this.tileIds.push(tileId);
    this.offsets.push(this.dataLength);
    this.lengths.push(data.length);
    this.dataLength += data.length;
    if (!this.dataOut.write(data)) await once(this.dataOut, "drain");
  }

  /** Discard the archive in progress and remove its temp file. */
  async abort(): Promise<void> {
    this.dataOut.end();
    await once(this.dataOut, "close");
    rmSync(this.tmpDataPath, { force: true });
  }

  async finish(opts: WriterHeaderOptions): Promise<void> {
    this.dataOut.end();
    await once(this.dataOut, "finish");

    const count = this.tileIds.length;
    const entries: Entries = {
      tileIds: this.tileIds.data,
      offsets: this.offsets.data,
      lengths: this.lengths.data,
      runLengths: new Uint8Array(count).fill(1),
    };
    const { root, leaves } = buildDirectories(entries, count);
    const metadata = gzipSync(Buffer.from(JSON.stringify(opts.metadata)));

    const rootOffset = HEADER_BYTES;
    const metadataOffset = rootOffset + root.length;
    const leafOffset = metadataOffset + metadata.length;
    const dataOffset = leafOffset + leaves.length;

    const h = Buffer.alloc(HEADER_BYTES);
    h.write("PMTiles", 0, "ascii");
    h.writeUInt8(3, 7);
    const u64 = (v: number, at: number) => h.writeBigUInt64LE(BigInt(v), at);
    u64(rootOffset, 8);
    u64(root.length, 16);
    u64(metadataOffset, 24);
    u64(metadata.length, 32);
    u64(leafOffset, 40);
    u64(leaves.length, 48);
    u64(dataOffset, 56);
    u64(this.dataLength, 64);
    u64(count, 72); // addressed tiles
    u64(count, 80); // tile entries
    u64(count, 88); // tile contents (no de-duplication)
    h.writeUInt8(1, 96); // clustered
    h.writeUInt8(Compression.Gzip, 97); // internal compression
    h.writeUInt8(opts.tileCompression, 98);
    h.writeUInt8(opts.tileType, 99);
    h.writeUInt8(opts.minZoom, 100);
    h.writeUInt8(opts.maxZoom, 101);
    const e7 = (v: number, at: number) => h.writeInt32LE(Math.round(v * 1e7), at);
    e7(opts.bounds[0], 102);
    e7(opts.bounds[1], 106);
    e7(opts.bounds[2], 110);
    e7(opts.bounds[3], 114);
    h.writeUInt8(opts.center[2], 118);
    e7(opts.center[0], 119);
    e7(opts.center[1], 123);

    const fd = openSync(this.outPath, "w");
    try {
      for (const b of [h, root, metadata, leaves]) writeSync(fd, b);
    } finally {
      closeSync(fd);
    }
    await pipeline(createReadStream(this.tmpDataPath), createWriteStream(this.outPath, { flags: "a" }));
    unlinkSync(this.tmpDataPath);
  }
}
