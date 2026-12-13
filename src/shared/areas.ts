/**
 * Campus-class areas (airports, universities, hospitals, malls, stadiums, theme parks, golf courses, nature
 * reserves) are stored with their outline. A place is stored only in the tile of its representative point, so a
 * point inside a big campus would never find it; areas.pmtiles instead puts each area in every tile it covers,
 * at a zoom chosen by its size, and a lookup reads the one tile per zoom that contains the point.
 * Shared by the builder (parent links, archive) and the Worker (/v1/places/containing).
 */
import { latToTileY, lonToTileX } from "./geo";
import type { Place, Shape } from "./place";

/** Zooms of areas.pmtiles, finest first. About 10 km, 40 km, 150 km and 600 km tiles. */
export const AREA_ZOOMS = [12, 10, 8, 6] as const;
/** An area goes in the finest zoom at which its bbox covers at most this many tiles. */
export const AREA_MAX_CELLS = 64;

export type BBox = [number, number, number, number];

/** Inclusive tile range covering `bbox` at zoom `z`. */
export function cellRange(bbox: BBox, z: number): { x0: number; x1: number; y0: number; y1: number } {
  return {
    x0: lonToTileX(bbox[0], z),
    x1: lonToTileX(bbox[2], z),
    y0: latToTileY(bbox[3], z), // north edge has the smaller y
    y1: latToTileY(bbox[1], z),
  };
}

export function cellCount(bbox: BBox, z: number): number {
  const r = cellRange(bbox, z);
  return (r.x1 - r.x0 + 1) * (r.y1 - r.y0 + 1);
}

/** Zoom an area is stored at, or null when even the coarsest zoom would need too many tiles. */
export function areaZoom(bbox: BBox): number | null {
  for (const z of AREA_ZOOMS) if (cellCount(bbox, z) <= AREA_MAX_CELLS) return z;
  return null;
}

export function inBBox(bbox: BBox, lon: number, lat: number): boolean {
  return lon >= bbox[0] && lon <= bbox[2] && lat >= bbox[1] && lat <= bbox[3];
}

/** Rough size for ordering areas from most to least specific; only comparisons matter. */
export function bboxSize(bbox: BBox): number {
  return (bbox[2] - bbox[0]) * (bbox[3] - bbox[1]) * Math.cos(((bbox[1] + bbox[3]) / 2) * (Math.PI / 180));
}

function inRing(lon: number, lat: number, ring: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function inPolygon(lon: number, lat: number, rings: number[][][]): boolean {
  if (!rings.length || !inRing(lon, lat, rings[0])) return false;
  for (let i = 1; i < rings.length; i++) if (inRing(lon, lat, rings[i])) return false;
  return true;
}

export function pointInShape(lon: number, lat: number, shape: Shape): boolean {
  if (shape.type === "Polygon") return inPolygon(lon, lat, shape.coordinates);
  return shape.coordinates.some((poly) => inPolygon(lon, lat, poly));
}

/** Whether `place` is an area with an outline that contains the point. */
export function placeContains(place: Place, lon: number, lat: number): boolean {
  return !!place.shape && !!place.bbox && inBBox(place.bbox, lon, lat) && pointInShape(lon, lat, place.shape);
}
