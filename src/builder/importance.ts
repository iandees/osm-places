/**
 * Place importance from Wikidata: how many Wikipedia language editions have an article about the item.
 * A famous place has hundreds, a village a handful, and most things none, which is exactly the ranking
 * wanted when a name matches many places (champion lists in the name index, tie-breaks in search).
 *
 *   tsx src/builder/importance.ts --dump wikidatawiki-latest-wb_items_per_site.sql.gz --out importance.bin
 *
 * The dump is the official Wikimedia one: https://dumps.wikimedia.org/wikidatawiki/latest/ (about 2 GB).
 *
 * importance.bin is gzip of: u32 n, n x u32 item number (ascending), n x u8 score (1..100).
 */
import { createReadStream, readFileSync, writeFileSync } from "node:fs";
import { createGunzip, gunzipSync, gzipSync } from "node:zlib";
import { parseArgs } from "node:util";
import { resolve } from "node:path";

/** Sitelinks to these are not Wikipedia articles. */
const NOT_WIKIPEDIA = new Set([
  "commonswiki",
  "specieswiki",
  "metawiki",
  "wikidatawiki",
  "mediawikiwiki",
  "incubatorwiki",
  "foundationwiki",
  "outreachwiki",
  "sourceswiki",
  "strategywiki",
  "wikimaniawiki",
  "testwiki",
  "test2wiki",
  "testwikidatawiki",
  "labswiki",
  "nostalgiawiki",
]);

/** Articles at which importance saturates at 1. */
const SATURATION = 200;

/** 0 for no articles, rising with the logarithm of the article count; 1..100. */
export function scoreFromSitelinks(count: number): number {
  if (count <= 0) return 0;
  return Math.max(1, Math.min(100, Math.round((100 * Math.log(1 + count)) / Math.log(1 + SATURATION))));
}

/** "Q42" or "Q42;Q43" -> 42, else null. */
export function parseQid(tag: string | undefined): number | null {
  const m = tag ? /^\s*Q(\d{1,10})\b/.exec(tag) : null;
  return m ? Number(m[1]) : null;
}

/** Counts Wikipedia sitelinks per item number from the wb_items_per_site SQL dump (gzip). */
export async function countSitelinks(dumpPath: string, log: (m: string) => void = () => {}): Promise<Uint8Array> {
  let counts = new Uint8Array(1 << 28);
  // One row per line: (row_id,item_id,'site','page title'),   Only the first three fields are needed.
  const ROW = /\((\d+),(\d+),'([a-z0-9_-]+)',/g;
  let carry = "";
  let bytes = 0;
  let rows = 0;
  const started = Date.now();
  const stream = createReadStream(dumpPath).pipe(createGunzip());
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    // latin1 keeps one char per byte, so titles in UTF-8 cannot confuse the scan; ids and site names are ASCII.
    const text = carry + chunk.toString("latin1");
    // Only scan up to the last newline: a row never spans lines, so the rest waits for the next chunk.
    const cut = text.lastIndexOf("\n");
    if (cut < 0) {
      carry = text;
      continue;
    }
    carry = text.slice(cut + 1);
    ROW.lastIndex = 0;
    const body = text.slice(0, cut);
    let m: RegExpExecArray | null;
    while ((m = ROW.exec(body))) {
      const site = m[3];
      if (!site.endsWith("wiki") || NOT_WIKIPEDIA.has(site)) continue;
      const id = Number(m[2]);
      if (id >= counts.length) {
        const next = new Uint8Array(Math.max(counts.length * 2, id + 1));
        next.set(counts);
        counts = next;
      }
      if (counts[id] < 255) counts[id]++;
      rows++;
    }
    if (bytes % (1 << 30) < chunk.length) log(`  ${(bytes / 2 ** 30).toFixed(0)} GB of SQL read, ${rows.toLocaleString()} Wikipedia sitelinks, ${((Date.now() - started) / 1000).toFixed(0)}s`);
  }
  log(`${rows.toLocaleString()} Wikipedia sitelinks counted`);
  return counts;
}

export function writeImportanceFile(path: string, counts: Uint8Array): number {
  let n = 0;
  for (let i = 0; i < counts.length; i++) if (counts[i]) n++;
  const out = Buffer.alloc(4 + n * 5);
  out.writeUInt32LE(n, 0);
  let k = 0;
  for (let i = 0; i < counts.length; i++) {
    if (!counts[i]) continue;
    out.writeUInt32LE(i, 4 + k * 4);
    out[4 + n * 4 + k] = scoreFromSitelinks(counts[i]);
    k++;
  }
  writeFileSync(path, gzipSync(out, { level: 6 }));
  return n;
}

/** Looks up a Wikidata tag value ("Q42" or "Q42;Q43", first wins) in the table; 0..100, 0 when unknown. */
export type ImportanceLookup = (wikidataTag: string | undefined) => number;

export function loadImportance(path: string): ImportanceLookup {
  const raw = gunzipSync(readFileSync(path));
  const n = raw.readUInt32LE(0);
  let max = 0;
  for (let k = 0; k < n; k++) max = Math.max(max, raw.readUInt32LE(4 + k * 4));
  const scores = new Uint8Array(max + 1);
  for (let k = 0; k < n; k++) scores[raw.readUInt32LE(4 + k * 4)] = raw[4 + n * 4 + k];
  return (tag) => {
    const id = parseQid(tag);
    return id === null || id > max ? 0 : scores[id];
  };
}

/**
 * A place's importance in [0.01, 1], or undefined. Its own item counts in full; a brand item counts for half,
 * so a chain's stores outrank unlinked places but not a landmark with the same name.
 */
export function placeImportance(
  wikidata: string | undefined,
  brandWikidata: string | undefined,
  lookup: ImportanceLookup,
): number | undefined {
  const score = Math.max(lookup(wikidata), Math.round(lookup(brandWikidata) / 2));
  return score > 0 ? score / 100 : undefined;
}

if (process.argv[1] && /importance\.[tj]s$/.test(process.argv[1])) {
  const { values } = parseArgs({ options: { dump: { type: "string" }, out: { type: "string" } } });
  if (!values.dump || !values.out) {
    console.error("usage: importance.ts --dump wikidatawiki-latest-wb_items_per_site.sql.gz --out importance.bin");
    process.exit(2);
  }
  const log = (m: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);
  const counts = await countSitelinks(resolve(values.dump), log);
  const n = writeImportanceFile(resolve(values.out), counts);
  log(`wrote ${n.toLocaleString()} items to ${values.out}`);
}
