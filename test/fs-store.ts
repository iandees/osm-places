import { openSync, readSync, closeSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { ObjectStore } from "../src/shared/query";

/** ObjectStore over a local directory; counts range reads so tests can assert on I/O. */
export class FsStore implements ObjectStore {
  rangeReads = 0;
  constructor(private readonly root: string) {}
  async get(key: string): Promise<ArrayBuffer | null> {
    const p = join(this.root, key);
    if (!existsSync(p)) return null;
    const b = readFileSync(p);
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
  }
  async getRange(key: string, offset: number, length: number): Promise<ArrayBuffer> {
    this.rangeReads++;
    const fd = openSync(join(this.root, key), "r");
    try {
      const buf = Buffer.alloc(length);
      const n = readSync(fd, buf, 0, length, offset);
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + n) as ArrayBuffer;
    } finally {
      closeSync(fd);
    }
  }
}
