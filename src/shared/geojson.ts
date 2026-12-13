import type { Place } from "./place";

export interface Feature {
  type: "Feature";
  id: string;
  geometry: { type: "Point"; coordinates: [number, number] };
  bbox?: [number, number, number, number];
  properties: Record<string, unknown>;
}

export interface FeatureCollection {
  type: "FeatureCollection";
  version: string;
  features: Feature[];
}

/** A place as a GeoJSON Feature: Point at the representative point, `bbox` for areas, everything else in properties. */
export function toFeature(place: Place & { distance_m?: number }): Feature {
  const { id, lat, lon, bbox, ...properties } = place;
  const f: Feature = { type: "Feature", id, geometry: { type: "Point", coordinates: [lon, lat] }, properties };
  if (bbox) f.bbox = bbox;
  return f;
}

export function toFeatureCollection(version: string, places: Place[]): FeatureCollection {
  return { type: "FeatureCollection", version, features: places.map(toFeature) };
}
