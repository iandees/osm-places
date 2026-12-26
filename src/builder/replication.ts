/** Downloading OSM replication diffs (https://wiki.openstreetmap.org/wiki/Planet.osm/diffs). */
import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export const DAILY_REPLICATION_URL = "https://planet.openstreetmap.org/replication/day";
export const USER_AGENT = "osm-places-update";

export interface ReplicationState {
  sequence: number;
  /** ISO time the diff runs up to. */
  timestamp: string;
}

export function parseState(text: string): ReplicationState {
  const sequence = /^sequenceNumber=(\d+)/m.exec(text)?.[1];
  const timestamp = /^timestamp=(\S+)/m.exec(text)?.[1]?.replace(/\\/g, "");
  if (!sequence || !timestamp) throw new Error("unrecognized replication state file");
  return { sequence: Number(sequence), timestamp };
}

/** 5199 -> "000/005/199" */
export function sequencePath(sequence: number): string {
  return String(sequence).padStart(9, "0").replace(/(\d{3})(\d{3})(\d{3})/, "$1/$2/$3");
}

async function fetchOk(url: string, fetcher: typeof fetch): Promise<Response> {
  const res = await fetcher(url, { headers: { "user-agent": USER_AGENT } });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
  return res;
}

/**
 * The diffs that end after `since`, oldest first. The first may overlap data already applied, which is harmless:
 * applying an object's latest version twice gives the same result.
 */
export async function diffsSince(since: string, baseUrl: string, maxDiffs: number, fetcher: typeof fetch = fetch): Promise<ReplicationState[]> {
  const from = Date.parse(since);
  if (!Number.isFinite(from)) throw new Error(`bad timestamp ${since}`);
  const state = async (path: string) => parseState(await (await fetchOk(`${baseUrl}/${path}`, fetcher)).text());
  const found: ReplicationState[] = [];
  let next = await state("state.txt");
  while (Date.parse(next.timestamp) > from) {
    found.push(next);
    if (found.length > maxDiffs) throw new Error(`more than ${maxDiffs} diffs since ${since}: run a full build instead`);
    next = await state(`${sequencePath(next.sequence - 1)}.state.txt`);
  }
  return found.reverse();
}

export async function downloadDiff(sequence: number, baseUrl: string, dir: string): Promise<string> {
  const res = await fetchOk(`${baseUrl}/${sequencePath(sequence)}.osc.gz`, fetch);
  const path = join(dir, `${sequence}.osc.gz`);
  await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream), createWriteStream(path));
  return path;
}
