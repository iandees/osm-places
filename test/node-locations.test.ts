import { describe, expect, it } from "vitest";
import { nodeLocations } from "../src/builder/node-locations";
import type { FetchElements } from "../src/builder/osm-api";

const asked: Array<[string, number[]]> = [];
const fallback: FetchElements = async (type, ids) => {
  asked.push([type, ids]);
  return ids.map((id) => ({ type, id, lon: -1, lat: -1 }));
};

describe("node location service", () => {
  it("batches sorted ids and asks the fallback for unknown ones", async () => {
    asked.length = 0;
    const batches: number[] = [];
    const fetcher = (async (_url: string, init: RequestInit) => {
      const { ids } = JSON.parse(init.body as string) as { ids: number[] };
      batches.push(ids.length);
      return Response.json({ locations: ids.map((id) => (id === 7 ? null : [id / 1000, 1])) });
    }) as typeof fetch;
    const get = nodeLocations({ token: "t", fallback, fetcher });
    const out = await get("node", Array.from({ length: 12_000 }, (_, i) => 12_000 - i));
    expect(batches.sort((a, b) => b - a)).toEqual([5000, 5000, 2000]);
    expect(out).toHaveLength(12_000);
    expect(out.find((n) => n.id === 9)).toMatchObject({ lon: 0.009, lat: 1 });
    expect(asked).toEqual([["node", [7]]]);
  });

  it("also limits the storage pages a batch touches", async () => {
    const batches: number[] = [];
    const fetcher = (async (_url: string, init: RequestInit) => {
      const { ids } = JSON.parse(init.body as string) as { ids: number[] };
      batches.push(ids.length);
      return Response.json({ locations: ids.map(() => [0, 0]) });
    }) as typeof fetch;
    await nodeLocations({ token: "t", fallback, fetcher })("node", Array.from({ length: 2500 }, (_, i) => i * 65_536));
    expect(batches.sort((a, b) => b - a)).toEqual([1000, 1000, 500]);
  });

  it("falls back when the service fails, and leaves ways to the fallback", async () => {
    asked.length = 0;
    const fetcher = (async () => new Response("no", { status: 503 })) as typeof fetch;
    const get = nodeLocations({ token: "t", fallback, fetcher, retryMs: 0 });
    expect((await get("node", [2, 1])).map((n) => n.id)).toEqual([1, 2]);
    await get("way", [5]);
    expect(asked).toEqual([["node", [1, 2]], ["way", [5]]]);
  });
});
