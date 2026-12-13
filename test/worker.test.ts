import { describe, expect, it } from "vitest";
import worker, { type Env } from "../src/worker/index";
import { MAX_ID_CHARS, requestWeight } from "../src/worker/limits";

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const BASE = "https://osm-places.example";

/** A limiter that records calls and answers as told. */
function limiter(success = true, throws = false) {
  const calls: Array<{ key: string; delta?: number }> = [];
  const rl = {
    calls,
    async limit(o: { key: string; delta?: number }) {
      calls.push(o);
      if (throws) throw new Error("limiter down");
      return { success };
    },
  };
  return rl as unknown as RateLimit & { calls: typeof calls };
}
const env = (extra: Partial<Env> = {}) => ({ PLACES: undefined as unknown as R2Bucket, ...extra }) as Env;
const get = (path: string, headers: Record<string, string> = {}, e: Env = env()) =>
  worker.fetch(new Request(BASE + path, { headers }), e, ctx);
// An id that fails validation before any R2 access, so these tests need no bucket.
const CHEAP = "/v1/places/bogus";

describe("request weights", () => {
  it("charges searches more than lookups", () => {
    expect(requestWeight("/v1/places/search", true)).toBeGreaterThan(requestWeight("/v1/places/nearby", true));
    expect(requestWeight("/v1/places/search", false)).toBeGreaterThan(requestWeight("/v1/places/search", true));
    expect(requestWeight("/v1/places/nearby", false)).toBeGreaterThan(requestWeight("/v1/places/n1", false));
    expect(requestWeight("/v1/meta", false)).toBe(1);
    expect(requestWeight("/v1/places/containing", false)).toBe(requestWeight("/v1/places/nearby", false));
  });
});

describe("rate limiting", () => {
  it("answers 429 with Retry-After and CORS headers when the budget is spent", async () => {
    const res = await get(CHEAP, { origin: "https://app.example" }, env({ RL_ANON: limiter(false), CORS_ORIGINS: "*" }));
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(await res.json()).toMatchObject({ error: "rate_limited", retry_after: 60 });
  });

  it("charges the caller's IP one unit per point of route weight", async () => {
    const located = limiter();
    const unlocated = limiter();
    const nearby = limiter();
    const headers = { "cf-connecting-ip": "203.0.113.9" };
    await get("/v1/places/search?q=abc&lat=1&lon=2", headers, env({ RL_ANON: located }));
    await get("/v1/places/search?q=abc", headers, env({ RL_ANON: unlocated }));
    await get("/v1/places/nearby?lat=1&lon=2", headers, env({ RL_ANON: nearby }));
    expect(located.calls).toHaveLength(requestWeight("/v1/places/search", true));
    expect(unlocated.calls).toHaveLength(requestWeight("/v1/places/search", false));
    expect(nearby.calls).toHaveLength(requestWeight("/v1/places/nearby", false));
    for (const c of [...located.calls, ...unlocated.calls, ...nearby.calls]) expect(c.key).toBe("203.0.113.9");
  });

  it("stops charging at the first refused unit", async () => {
    let n = 0;
    const rl = { async limit() { return { success: ++n < 3 }; } } as unknown as RateLimit;
    expect((await get("/v1/places/search?q=abc", {}, env({ RL_ANON: rl }))).status).toBe(429);
    expect(n).toBe(3);
  });

  it("does not meter the docs, the spec or the health check", async () => {
    const rl = limiter(false);
    const e = env({ RL_ANON: rl });
    for (const p of ["/", "/openapi.json", "/healthz"]) expect((await get(p, {}, e)).status).toBe(200);
    expect(rl.calls).toHaveLength(0);
  });

  it("fails open when the limiter itself errors", async () => {
    const res = await get(CHEAP, {}, env({ RL_ANON: limiter(true, true) }));
    expect(res.status).toBe(400); // got as far as the route, which rejects the bogus id
  });

  it("runs without limiters bound (local dev)", async () => {
    expect((await get(CHEAP)).status).toBe(400);
  });
});

describe("keys", () => {
  const keys = JSON.stringify({ partner: "s3cret" });

  it("sends a valid key to the keyed budget, charged by key name", async () => {
    const anon = limiter();
    const keyed = limiter();
    const res = await get(CHEAP, { authorization: "Bearer s3cret" }, env({ API_KEYS: keys, RL_ANON: anon, RL_KEYED: keyed }));
    expect(res.status).toBe(400);
    expect(anon.calls).toHaveLength(0);
    expect(keyed.calls).toEqual([{ key: "partner" }]);
  });

  it("rejects a wrong key rather than treating the caller as anonymous", async () => {
    const res = await get(CHEAP, { authorization: "Bearer nope" }, env({ API_KEYS: keys }));
    expect(res.status).toBe(401);
  });

  it("stays open to anonymous callers when only API_KEYS is set", async () => {
    expect((await get(CHEAP, {}, env({ API_KEYS: keys }))).status).toBe(400);
  });

  it("closes the API to anonymous callers when API_TOKEN is set, but not the health check or docs", async () => {
    const e = env({ API_TOKEN: "tok" });
    expect((await get(CHEAP, {}, e)).status).toBe(401);
    expect((await get(CHEAP, { authorization: "Bearer tok" }, e)).status).toBe(400);
    expect((await get("/healthz", {}, e)).status).toBe(200);
    expect((await get("/", {}, e)).status).toBe(200);
  });
});

describe("input caps", () => {
  it("rejects an oversized id before any lookup", async () => {
    const res = await get(`/v1/places/n${"1".repeat(MAX_ID_CHARS * 3)}`);
    expect(res.status).toBe(400);
  });
});

describe("containing and GeoJSON-only", () => {
  it("requires lat and lon for /v1/places/containing before touching storage", async () => {
    const res = await get("/v1/places/containing?lat=52");
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "lat and lon are required" });
  });

  it("meters /v1/places/containing like nearby", async () => {
    const rl = limiter();
    await get("/v1/places/containing?lat=52", {}, env({ RL_ANON: rl }));
    expect(rl.calls).toHaveLength(requestWeight("/v1/places/containing", false));
  });

  it("has no format option: the parameter is ignored, not an error, and never changes the shape", async () => {
    const res = await get(`${CHEAP}?format=json`);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/id must look like/);
    expect((await get(`/v1/places/nearby?format=json`)).status).toBe(400);
    expect(((await (await get(`/v1/places/nearby?format=json`)).json()) as { error: string }).error).toBe("lat and lon are required");
  });
});
