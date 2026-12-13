/** Outlines for campus-class areas: simplified so a shape costs a few hundred bytes, not kilobytes. */
import type { BBox } from "../shared/areas";
import type { Shape } from "../shared/place";

type Ring = number[][];
type Polygon = Ring[];

/** Areas smaller than this (their longer bbox side, in meters) keep only a bbox. */
export const MIN_SHAPE_SPAN_M = 300;
/** Simplification tolerance: this fraction of the area's span, but at least MIN_TOLERANCE_M. */
const TOLERANCE_FRACTION = 0.002;
const MIN_TOLERANCE_M = 2;
/** More vertices than this and the tolerance is raised until it fits. */
export const MAX_SHAPE_VERTICES = 400;

const round5 = (n: number) => Math.round(n * 1e5) / 1e5;

/** Longer side of the bbox in meters. */
export function spanMeters(bbox: BBox): number {
  const midLat = (bbox[1] + bbox[3]) / 2;
  const h = (bbox[3] - bbox[1]) * 110_574;
  const w = (bbox[2] - bbox[0]) * 111_320 * Math.cos((midLat * Math.PI) / 180);
  return Math.max(h, w);
}

function segDist2(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  const cx = ax + t * dx - px;
  const cy = ay + t * dy - py;
  return cx * cx + cy * cy;
}

/**
 * Douglas-Peucker on a closed ring (first point == last). Works in local meters. Closed rings are split at the point
 * farthest from the start, because the start and end coincide and so define no line to measure against.
 * Returns null when fewer than 3 distinct points survive.
 */
export function simplifyRing(ring: Ring, toleranceM: number, lat0: number): Ring | null {
  const n = ring.length - 1;
  if (n < 3) return null;
  const kx = 111_320 * Math.cos((lat0 * Math.PI) / 180);
  const ky = 110_574;
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    xs[i] = ring[i][0] * kx;
    ys[i] = ring[i][1] * ky;
  }
  let far = 1;
  let farD = -1;
  for (let i = 1; i < n; i++) {
    const d = (xs[i] - xs[0]) ** 2 + (ys[i] - ys[0]) ** 2;
    if (d > farD) [far, farD] = [i, d];
  }
  const keep = new Uint8Array(n);
  keep[0] = keep[far] = 1;
  const tol2 = toleranceM * toleranceM;
  const stack: Array<[number, number]> = [[0, far], [far, n]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    if (b - a < 2) continue;
    const ax = xs[a % n], ay = ys[a % n], bx = xs[b % n], by = ys[b % n];
    let best = -1;
    let bestD = tol2;
    for (let i = a + 1; i < b; i++) {
      const d = segDist2(xs[i], ys[i], ax, ay, bx, by);
      if (d > bestD) [best, bestD] = [i, d];
    }
    if (best >= 0) {
      keep[best] = 1;
      stack.push([a, best], [best, b]);
    }
  }
  const out: Ring = [];
  for (let i = 0; i < n; i++) {
    if (!keep[i]) continue;
    const p = [round5(ring[i][0]), round5(ring[i][1])];
    const last = out[out.length - 1];
    if (!last || last[0] !== p[0] || last[1] !== p[1]) out.push(p);
  }
  if (out.length < 3) return null;
  out.push([...out[0]]);
  return out.length >= 4 ? out : null;
}

function vertexCount(polys: Polygon[]): number {
  return polys.reduce((n, poly) => n + poly.reduce((m, r) => m + r.length, 0), 0);
}

function simplifyPolygons(polys: Polygon[], toleranceM: number, lat0: number): Polygon[] {
  const out: Polygon[] = [];
  for (const poly of polys) {
    const outer = simplifyRing(poly[0], toleranceM, lat0);
    if (!outer) continue;
    const holes = poly.slice(1).flatMap((h) => {
      const s = simplifyRing(h, toleranceM, lat0);
      return s ? [s] : [];
    });
    out.push([outer, ...holes]);
  }
  return out;
}

/**
 * The simplified outline of a polygon or multipolygon, or null if it degenerates. Parts that vanish under
 * simplification are dropped; the vertex count is kept under MAX_SHAPE_VERTICES by raising the tolerance.
 */
export function simplifyShape(polys: Polygon[], bbox: BBox): Shape | null {
  const lat0 = (bbox[1] + bbox[3]) / 2;
  let tol = Math.max(MIN_TOLERANCE_M, spanMeters(bbox) * TOLERANCE_FRACTION);
  let out = simplifyPolygons(polys, tol, lat0);
  for (let i = 0; i < 8 && vertexCount(out) > MAX_SHAPE_VERTICES; i++) {
    tol *= 1.6;
    out = simplifyPolygons(polys, tol, lat0);
  }
  if (!out.length) return null;
  return out.length === 1 ? { type: "Polygon", coordinates: out[0] } : { type: "MultiPolygon", coordinates: out };
}
