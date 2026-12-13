/** Rate limiting policy. The counters live in the Workers Rate Limiting bindings (see wrangler.toml). */

/** Seconds a limited client is told to wait: the binding's period. */
export const RETRY_AFTER_S = 60;

/** Longest accepted place id in /v1/places/:id (real ones are under 15 characters). */
export const MAX_ID_CHARS = 24;

/**
 * Cost of a request in units of the per-minute budget, roughly proportional to the R2 reads it can cause:
 * a lookup is one tile, nearby a few, a search up to 160 (with a location) or 40 (without) tiles.
 */
export function requestWeight(path: string, located: boolean): number {
  if (path === "/v1/places/search") return located ? 5 : 8;
  if (path === "/v1/places/nearby" || path === "/v1/places/containing") return 2;
  return 1;
}
