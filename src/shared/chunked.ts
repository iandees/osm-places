import type { ObjectStore } from "./query";

export interface ChunkedStoreOptions {
  /** Aligned chunk size in bytes. */
  chunkSize?: number;
  /** Chunks kept in memory (LRU). Memory use is about chunkSize * maxChunks. */
  maxChunks?: number;
  /** Ranges longer than this many chunks are read directly instead of chunk by chunk. */
  maxChunksPerRead?: number;
}

/**
 * Turns many small range reads into few large aligned ones.
 *
 * A cold R2 range read costs 150-300 ms whatever its size, and a Worker runs only about six at once, so a
 * request that touches 40 tiles spends its time queueing. Tiles are stored in Hilbert order and most are
 * under a kilobyte, so one 512 KB chunk usually holds a whole neighborhood: nearby tiles, their directory
 * leaf and neighboring posting lists come from one read. Concurrent callers share the same in-flight chunk.
 *
 * `inner` must return at most `length` bytes (fewer at the end of the object), as R2 and HTTP ranges do.
 */
export class ChunkedStore implements ObjectStore {
  private readonly chunkSize: number;
  private readonly maxChunks: number;
  private readonly maxChunksPerRead: number;
  private readonly chunks = new Map<string, Promise<ArrayBuffer>>();
  /** Diagnostics: chunk lookups served from memory, and chunk fetches passed to `inner`. */
  readonly stats = { memoryHits: 0, fetches: 0 };

  constructor(
    private readonly inner: ObjectStore,
    opts: ChunkedStoreOptions = {},
  ) {
    this.chunkSize = opts.chunkSize ?? 512 * 1024;
    this.maxChunks = opts.maxChunks ?? 32;
    this.maxChunksPerRead = opts.maxChunksPerRead ?? 4;
  }

  get(key: string): Promise<ArrayBuffer | null> {
    return this.inner.get(key);
  }

  private chunk(key: string, index: number): Promise<ArrayBuffer> {
    const id = `${key}\0${index}`;
    const known = this.chunks.get(id);
    if (known) {
      this.stats.memoryHits++;
      // Refresh LRU position.
      this.chunks.delete(id);
      this.chunks.set(id, known);
      return known;
    }
    this.stats.fetches++;
    const p = this.inner.getRange(key, index * this.chunkSize, this.chunkSize);
    this.chunks.set(id, p);
    p.catch(() => this.chunks.delete(id));
    while (this.chunks.size > this.maxChunks) this.chunks.delete(this.chunks.keys().next().value!);
    return p;
  }

  async getRange(key: string, offset: number, length: number): Promise<ArrayBuffer> {
    if (length <= 0) return new ArrayBuffer(0);
    const first = Math.floor(offset / this.chunkSize);
    const last = Math.floor((offset + length - 1) / this.chunkSize);
    if (last - first + 1 > this.maxChunksPerRead) return this.inner.getRange(key, offset, length);

    const parts = await Promise.all(Array.from({ length: last - first + 1 }, (_, i) => this.chunk(key, first + i)));
    const start = offset - first * this.chunkSize;
    if (parts.length === 1) return parts[0].slice(start, start + length);
    const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
    let at = 0;
    for (const p of parts) {
      out.set(new Uint8Array(p), at);
      at += p.byteLength;
    }
    return out.buffer.slice(start, start + length);
  }
}
