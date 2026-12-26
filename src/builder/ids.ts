/** Writer for ids.bin / ids.idx (layout in shared/layout.ts). Records must be added in ascending key order. */
import { closeSync, openSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { ID_BLOCK_RECORDS, ID_RECORD_BYTES, IDS_FILE, IDS_INDEX_FILE } from "../shared/layout";

export class IdIndexWriter {
  private fd: number;
  private chunk = Buffer.alloc(ID_BLOCK_RECORDS * ID_RECORD_BYTES);
  private inChunk = 0;
  private firstKeys: number[] = [];
  private lastKey = -1;
  count = 0;
  duplicates = 0;

  constructor(private readonly dir: string) {
    this.fd = openSync(join(dir, IDS_FILE), "w");
  }

  add(key: number, tileId: number): void {
    if (key === this.lastKey) this.duplicates++;
    this.lastKey = key;
    if (this.inChunk === 0) this.firstKeys.push(key);
    const o = this.inChunk * ID_RECORD_BYTES;
    this.chunk.writeDoubleLE(key, o);
    this.chunk.writeUInt32LE(tileId, o + 8);
    this.count++;
    if (++this.inChunk === ID_BLOCK_RECORDS) this.flush();
  }

  private flush(): void {
    if (this.inChunk) writeSync(this.fd, this.chunk, 0, this.inChunk * ID_RECORD_BYTES);
    this.inChunk = 0;
  }

  /** Writes what is buffered and ids.idx; returns the number of blocks. */
  finish(): number {
    this.flush();
    closeSync(this.fd);
    writeFileSync(join(this.dir, IDS_INDEX_FILE), Buffer.from(Float64Array.from(this.firstKeys).buffer));
    return this.firstKeys.length;
  }
}
