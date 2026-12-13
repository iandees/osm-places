import type { Place, Shape } from "./place";

export interface Feature {
  type: "Feature";
  id: string;
  geometry: { type: "Point"; coordinates: [number, number] } | Shape;
  bbox?: [number, number, number, number];
  properties: Record<string, unknown>;
}

export interface FeatureCollection {
  type: "FeatureCollection";
  version: string;
  features: Feature[];
}

/**
 * A place as a GeoJSON Feature. The geometry is the outline for campus-class areas (airports, universities, ...)
 * and a Point at the representative point otherwise; `bbox` is set for areas; everything else is in properties.
 * Outlined areas also carry their representative point as `properties.center` [lon, lat].
 */
export function toFeature(place: Place & { distance_m?: number }): Feature {
  const { id, lat, lon, bbox, shape, ...rest } = place;
  const properties: Record<string, unknown> = rest;
  const f: Feature = { type: "Feature", id, geometry: shape ?? { type: "Point", coordinates: [lon, lat] }, properties };
  if (shape) properties.center = [lon, lat];
  if (bbox) f.bbox = bbox;
  return f;
}

export function toFeatureCollection(version: string, places: Place[]): FeatureCollection {
  return { type: "FeatureCollection", version, features: places.map(toFeature) };
}
