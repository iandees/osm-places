/**
 * Cloudflare Worker serving the places API from R2.
 *
 *   GET /v1/places/nearby?lat=..&lon=..[&radius=250][&limit=20][&q=coffee][&category=cafe,food_drink]
 *   GET /v1/places/:id          e.g. /v1/places/n1234567, /v1/places/w89, /v1/places/r42
 *   GET /v1/places/search?q=..[&lat=..&lon=..][&limit=20][&category=..]   name search, optional location preference
 *   GET /v1/places/containing?lat=..&lon=..   campus-class areas (airports, universities, ...) containing the point
 *   Place responses are always GeoJSON; campus-class areas carry their outline as the geometry.
 *   GET /v1/meta                dataset version, build time, counts
 *   GET /                       API docs (HTML); /openapi.json is the spec. Both are public even when API_TOKEN is set.
 *
 * All responses carry the dataset `version` so check-ins can record what they were matched against.
 */
import { docsHtml, openapi } from "./docs";
import { MAX_ID_CHARS, RETRY_AFTER_S, requestWeight } from "./limits";
import { toFeature, toFeatureCollection } from "../shared/geojson";
import { ChunkedStore } from "../shared/chunked";
import { PlacesStore, QueryError, type ObjectStore } from "../shared/query";

export interface Env {
  PLACES: R2Bucket;
  /** Key prefix in the bucket; datasets live at <PREFIX>/<version>/ and <PREFIX>/current.json. */
  PREFIX?: string;
  /** Optional shared secret; when set, requests need `Authorization: Bearer <API_TOKEN>`. */
  API_TOKEN?: string;
  /**
   * Optional keys for heavy users, JSON `{"name": "token"}`. A valid `Authorization: Bearer <token>` moves the request to
   * the larger RL_KEYED budget; a wrong token is a 401. Without a header the request is anonymous (budget per IP).
   */
  API_KEYS?: string;
  /** Rate limiters (wrangler.toml [[ratelimits]]). Unbound = unlimited, which is how local dev and tests run. */
  RL_ANON?: RateLimit;
  RL_KEYED?: RateLimit;
  /** Comma-separated allowed CORS origins, or "*". Unset disables CORS headers. */
  CORS_ORIGINS?: string;
}

const CACHE_ORIGIN = "https://osm-places.cache";

/**
 * R2 reads. Range reads only ever target versioned (immutable) objects, so they are also cached in the
 * colo's Cache API; cache writes happen after the response is sent (ctx.waitUntil).
 * Wrapped in a ChunkedStore, so range reads here are aligned 512 KB chunks.
 */
class R2Store implements ObjectStore {
  constructor(private readonly bucket: R2Bucket) {}

  /** Set per request; cache writes run under it so they are off the response path. */
  waitUntil?: (p: Promise<unknown>) => void;

  private defer(p: Promise<unknown>): Promise<unknown> | void {
    const t0 = Date.now();
    const safe = p
      .catch((err) => console.warn("cache put failed", err))
      .then(() => void (this.stats.putMs += Date.now() - t0));
    return this.waitUntil ? this.waitUntil(safe) : safe;
  }

  /** Diagnostics for the Server-Timing header: cumulative per isolate, diffed per request. */
  readonly stats = { r2: 0, r2Ms: 0, cacheHits: 0, putMs: 0 };

  async get(key: string): Promise<ArrayBuffer | null> {
    // The small per-version index files never change once published, so they can sit in the colo cache too.
    // (meta.json and current.json do change, and are always read from R2.)
    const immutable = /\/(names|ids)\.idx$/.test(key);
    const cacheKey = new Request(`${CACHE_ORIGIN}/${key}`);
    if (immutable) {
      const hit = await caches.default.match(cacheKey);
      if (hit) {
        this.stats.cacheHits++;
        return hit.arrayBuffer();
      }
    }
    const t0 = Date.now();
    const obj = await this.bucket.get(key);
    const buf = obj ? await obj.arrayBuffer() : null;
    this.stats.r2++;
    this.stats.r2Ms += Date.now() - t0;
    if (immutable && buf) {
      await this.defer(caches.default.put(cacheKey, new Response(buf.slice(0), { headers: { "cache-control": "public, max-age=604800, immutable" } })));
    }
    return buf;
  }

  async getRange(key: string, offset: number, length: number): Promise<ArrayBuffer> {
    const cacheKey = new Request(`${CACHE_ORIGIN}/${key}?r=${offset}-${length}`);
    const cache = caches.default;
    const hit = await cache.match(cacheKey);
    if (hit) {
      this.stats.cacheHits++;
      return hit.arrayBuffer();
    }
    const t0 = Date.now();
    const obj = await this.bucket.get(key, { range: { offset, length } });
    if (!obj) throw new Error(`R2 object not found: ${key}`);
    const data = await obj.arrayBuffer();
    this.stats.r2++;
    this.stats.r2Ms += Date.now() - t0;
    await this.defer(cache.put(cacheKey, new Response(data.slice(0), { headers: { "cache-control": "public, max-age=604800, immutable" } })));
    return data;
  }
}

// One store per isolate: keeps PMTiles directories, the id index and decoded tiles warm across requests.
let store: PlacesStore | undefined;
let r2Store: R2Store | undefined;

function getStore(env: Env, ctx: ExecutionContext): PlacesStore {
  r2Store ??= new R2Store(env.PLACES);
  r2Store.waitUntil = (p) => ctx.waitUntil(p);
  store ??= new PlacesStore(new ChunkedStore(r2Store), env.PREFIX ?? "places");
  return store;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

const GEOJSON = "application/geo+json; charset=utf-8";

function num(v: string | null): number | undefined {
  if (v === null || v === "") return undefined;
  return Number(v);
}

function corsHeaders(req: Request, env: Env): Record<string, string> {
  if (!env.CORS_ORIGINS) return {};
  const origin = req.headers.get("origin");
  const allowed = env.CORS_ORIGINS.split(",").map((s) => s.trim());
  const allow = allowed.includes("*") ? "*" : origin && allowed.includes(origin) ? origin : null;
  if (!allow) return {};
  return {
    "access-control-allow-origin": allow,
    "access-control-allow-methods": "GET, OPTIONS",
    "access-control-allow-headers": "authorization, content-type",
    vary: "origin",
  };
}

/** Constant-time for equal lengths (the length itself is not secret). Portable: Node has no crypto.subtle.timingSafeEqual. */
function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

async function route(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  const places = getStore(env, ctx);
  const cacheable = { "cache-control": env.API_TOKEN ? "private, max-age=300" : "public, max-age=300" };
  const ct = { "content-type": GEOJSON };

  if (path === "/v1/places/nearby") {
    const p = url.searchParams;
    if (!p.has("lat") || !p.has("lon")) throw new QueryError("lat and lon are required");
    const categories = (p.get("category") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const result = await places.nearby({
      lat: Number(p.get("lat")),
      lon: Number(p.get("lon")),
      radius: num(p.get("radius")),
      limit: num(p.get("limit")),
      q: p.get("q") ?? undefined,
      categories,
    });
    return json(toFeatureCollection(result.version, result.places), 200, { ...cacheable, ...ct });
  }

  if (path === "/v1/places/search") {
    const p = url.searchParams;
    if (!p.get("q")?.trim()) throw new QueryError("q is required");
    const result = await places.search({
      q: p.get("q")!,
      lat: num(p.get("lat")),
      lon: num(p.get("lon")),
      limit: num(p.get("limit")),
      categories: (p.get("category") ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    });
    return json(toFeatureCollection(result.version, result.places), 200, { ...cacheable, ...ct });
  }

  if (path === "/v1/places/containing") {
    const p = url.searchParams;
    if (!p.has("lat") || !p.has("lon")) throw new QueryError("lat and lon are required");
    const result = await places.containing(Number(p.get("lat")), Number(p.get("lon")));
    return json(toFeatureCollection(result.version, result.places), 200, { ...cacheable, ...ct });
  }

  const m = /^\/v1\/places\/([^/]+)$/.exec(path);
  if (m) {
    if (m[1].length > MAX_ID_CHARS * 3) throw new QueryError("id is too long");
    const { version, place } = await places.get(decodeURIComponent(m[1]));
    if (!place) return json({ error: "not_found", version }, 404, cacheable);
    return json({ ...toFeature(place), version }, 200, { ...cacheable, ...ct });
  }

  if (path === "/v1/meta") return json(await places.meta(), 200, { "cache-control": "public, max-age=60" });
  return json({ error: "not_found" }, 404);
}

/** Who is calling: a named key (valid bearer token) or an anonymous client identified by IP. */
function identify(req: Request, env: Env): { keyed: boolean; key: string } | "unauthorized" {
  const auth = req.headers.get("authorization");
  if (auth) {
    const keys: Record<string, string> = env.API_KEYS ? JSON.parse(env.API_KEYS) : {};
    if (env.API_TOKEN) keys["api-token"] = env.API_TOKEN;
    for (const [name, token] of Object.entries(keys)) if (timingSafeEqual(auth, `Bearer ${token}`)) return { keyed: true, key: name };
    return "unauthorized";
  }
  if (env.API_TOKEN) return "unauthorized"; // closed mode: no anonymous access at all
  return { keyed: false, key: req.headers.get("cf-connecting-ip") ?? "unknown" };
}

/**
 * Charges `weight` units to `key`, one limiter call per unit: the `delta` option is accepted by the binding but
 * did not count (observed: weight-2 requests tripped a 300 budget after 302 requests, not 150). A refused call
 * adds nothing, so stop at the first one. Fails open if the limiter itself errors, so an outage there cannot take
 * the API down.
 */
async function withinBudget(limiter: RateLimit, key: string, weight: number): Promise<boolean> {
  try {
    for (let i = 0; i < weight; i++) if (!(await limiter.limit({ key })).success) return false;
    return true;
  } catch (err) {
    console.warn("rate limiter failed", err);
    return true;
  }
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const cors = corsHeaders(req, env);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (req.method !== "GET" && req.method !== "HEAD") return json({ error: "method_not_allowed" }, 405, cors);

    const { pathname, origin } = new URL(req.url);
    if (pathname === "/" || pathname === "") {
      return new Response(docsHtml(origin), {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300", ...cors },
      });
    }
    if (pathname === "/openapi.json") return json(openapi, 200, { "cache-control": "public, max-age=300", ...cors });

    if (pathname === "/healthz") return json({ ok: true }, 200, cors);

    let res: Response;
    const before = { ...(r2Store?.stats ?? { r2: 0, r2Ms: 0, cacheHits: 0, putMs: 0 }) };
    const t0 = Date.now();
    try {
      const who = identify(req, env);
      if (who === "unauthorized") res = json({ error: "unauthorized" }, 401);
      else {
        const u = new URL(req.url);
        const limiter = who.keyed ? env.RL_KEYED : env.RL_ANON;
        const ok = limiter ? await withinBudget(limiter, who.key, requestWeight(u.pathname.replace(/\/+$/, ""), u.searchParams.has("lat"))) : true;
        res = ok
          ? await route(req, env, ctx)
          : json({ error: "rate_limited", retry_after: RETRY_AFTER_S }, 429, { "retry-after": String(RETRY_AFTER_S), "cache-control": "no-store" });
      }
    } catch (err) {
      if (err instanceof QueryError) res = json({ error: err.message }, err.status);
      else {
        console.error(err);
        res = json({ error: "internal_error" }, 500);
      }
    }
    for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
    // Counts are per isolate and so include concurrent requests; good enough to see where time goes.
    const st = r2Store?.stats;
    if (st) {
      res.headers.set(
        "server-timing",
        `app;dur=${Date.now() - t0}, r2;dur=${st.r2Ms - before.r2Ms};desc="${st.r2 - before.r2} reads", edgecache;desc="${st.cacheHits - before.cacheHits} hits", cacheput;dur=${st.putMs - before.putMs}`,
      );
    }
    return res;
  },
} satisfies ExportedHandler<Env>;
