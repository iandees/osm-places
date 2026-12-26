/**
 * Node locations from node-location-resolver (https://github.com/iandees/node-location-resolver), a Worker that
 * serves every OSM node from R2 and follows the minutely diffs. Anything it cannot answer (an id it does not know,
 * or a failed request) is asked of the fallback, the OSM API.
 */
import type { ApiElement, FetchElements } from "./osm-api";
import { USER_AGENT } from "./replication";

export const NODE_LOCATIONS_URL = "https://node-location-resolver.93b6cf.workers.dev";
// A request's time and memory grow with the storage pages (65,536 ids each) it touches, so both are capped.
const BATCH_IDS = 5000;
const BATCH_PAGES = 1000;
const PAGE_IDS = 65_536;
const PARALLEL = 4;
const ATTEMPTS = 3;

export interface NodeLocationsOptions {
  url?: string;
  token: string;
  fallback: FetchElements;
  log?: (msg: string) => void;
  fetcher?: typeof fetch;
  retryMs?: number;
}

export function nodeLocations(opts: NodeLocationsOptions): FetchElements {
  const { token, fallback, log = () => {}, fetcher = fetch, retryMs = 2000 } = opts;
  const url = `${(opts.url ?? NODE_LOCATIONS_URL).replace(/\/+$/, "")}/v1/lookup`;

  /** [lon, lat] or null per id, in order. A deleted node may still have its last location, which is good enough. */
  async function lookup(ids: number[]): Promise<Array<[number, number] | null>> {
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await fetcher(url, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": USER_AGENT },
          body: JSON.stringify({ ids }),
          signal: AbortSignal.timeout(60_000),
        });
        if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
        return ((await res.json()) as { locations: Array<[number, number] | null> }).locations;
      } catch (err) {
        if (attempt >= ATTEMPTS) {
          log(`node location service failed (${(err as Error).message}); using the OSM API for ${ids.length.toLocaleString()} nodes`);
          return ids.map(() => null);
        }
        await new Promise((r) => setTimeout(r, retryMs * attempt));
      }
    }
  }

  return async (type, ids) => {
    if (type !== "node") return fallback(type, ids);
    const sorted = [...ids].sort((a, b) => a - b);
    const batches: number[][] = [];
    let pages = 0;
    let page = -1;
    for (const id of sorted) {
      const p = Math.floor(id / PAGE_IDS);
      let batch = batches[batches.length - 1];
      if (!batch || batch.length >= BATCH_IDS || (p !== page && pages >= BATCH_PAGES)) {
        batches.push((batch = []));
        pages = 0;
        page = -1;
      }
      if (p !== page) pages++;
      page = p;
      batch.push(id);
    }
    const found: ApiElement[] = [];
    const unknown: number[] = [];
    let next = 0;
    const worker = async () => {
      while (next < batches.length) {
        const batch = batches[next++];
        const locations = await lookup(batch);
        batch.forEach((id, i) => {
          const at = locations[i];
          if (at) found.push({ type: "node", id, lon: at[0], lat: at[1] });
          else unknown.push(id);
        });
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, worker));
    if (!unknown.length) return found;
    log(`${unknown.length.toLocaleString()} of ${ids.length.toLocaleString()} nodes not answered by the node location service; asking the OSM API`);
    return found.concat(await fallback("node", unknown));
  };
}
