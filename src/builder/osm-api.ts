/**
 * Fetching the few nodes and ways a diff refers to but does not contain (a way that is new to the dataset usually
 * reuses nodes that did not change), through the OSM API's multi-fetch calls.
 */
import { USER_AGENT } from "./replication";

export const OSM_API_URL = "https://api.openstreetmap.org/api/0.6";
const BATCH = 500; // keeps the URL well under the server's limit

export interface ApiElement {
  type: "node" | "way" | "relation";
  id: number;
  lat?: number;
  lon?: number;
  nodes?: number[];
  /** false for deleted objects, which then have no coordinates or refs. */
  visible?: boolean;
}

export type FetchElements = (type: "node" | "way", ids: number[]) => Promise<ApiElement[]>;

export function osmApi(baseUrl = OSM_API_URL): FetchElements {
  return async (type, ids) => {
    const out: ApiElement[] = [];
    for (let i = 0; i < ids.length; i += BATCH) {
      const url = `${baseUrl}/${type}s.json?${type}s=${ids.slice(i, i + BATCH).join(",")}`;
      for (let attempt = 1; ; attempt++) {
        const res = await fetch(url, { headers: { "user-agent": USER_AGENT } }).catch((err: Error) => err);
        if (!(res instanceof Error) && res.ok) {
          for (const e of ((await res.json()) as { elements: ApiElement[] }).elements) out.push(e);
          break;
        }
        const why = res instanceof Error ? res.message : `${res.status} ${res.statusText}`;
        const retry = res instanceof Error || res.status === 429 || res.status >= 500;
        if (!retry || attempt >= 6) throw new Error(`OSM API: ${why} fetching ${ids.length} ${type}s`);
        await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
      }
    }
    return out;
  };
}
