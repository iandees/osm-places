/**
 * The place object stored in tiles and returned by the API.
 *
 * Field names are snake_case so the JSON reads the same in any client language.
 */
/** Outline of a campus-class area (GeoJSON geometry, lon/lat, simplified to about a meter or more). */
export type Shape =
  | { type: "Polygon"; coordinates: number[][][] }
  | { type: "MultiPolygon"; coordinates: number[][][][] };

/** A campus-class area a place lies inside. */
export interface ParentRef {
  id: string;
  name: string;
  category: string;
}

export interface Place {
  /** Stable OSM reference: "n123" (node), "w456" (way) or "r789" (relation). */
  id: string;
  /** Primary display name (`name`, falling back to `brand`). */
  name: string;
  /** Localized names keyed by language code, from `name:xx` tags. */
  names?: Record<string, string>;
  /** Other names people may search by (alt_name, short_name, old_name, official_name). */
  alt_names?: string[];
  /** Fine-grained category, e.g. "cafe", "museum", "supermarket". */
  category: string;
  /** Coarse group, e.g. "food_drink", "shopping", "culture". */
  group: string;
  /** The OSM tag the category came from, e.g. "amenity=cafe". */
  osm_tag: string;
  /** Representative point: the node itself, or a point guaranteed inside the area. */
  lat: number;
  lon: number;
  /** Bounding box [west, south, east, north] for places mapped as areas. */
  bbox?: [number, number, number, number];
  address?: Address;
  phone?: string;
  website?: string;
  email?: string;
  opening_hours?: string;
  cuisine?: string[];
  brand?: string;
  brand_wikidata?: string;
  wikidata?: string;
  wikipedia?: string;
  /**
   * Outline, only for campus-class areas (airports, universities, hospitals, malls, stadiums, theme parks, golf
   * courses, nature reserves) at least 300 m across. Other areas have just `bbox`.
   */
  shape?: Shape;
  /** Campus-class areas this place lies inside, smallest first. */
  within?: ParentRef[];
  /** 0.01-1: how widely the place (or its brand) is documented on Wikipedia. Absent when unknown. Used to rank ambiguous names. */
  importance?: number;
  /** Raw OSM tags, minus name:*, addr:* (see names/address) and editor bookkeeping such as source/note/fixme. */
  tags: Record<string, string>;
}

export interface Address {
  housenumber?: string;
  street?: string;
  unit?: string;
  place?: string;
  suburb?: string;
  city?: string;
  district?: string;
  state?: string;
  province?: string;
  postcode?: string;
  country?: string;
  full?: string;
}

export type OsmType = "node" | "way" | "relation";

const TYPE_CODE: Record<string, number> = { n: 0, w: 1, r: 2 };
const TYPE_PREFIX = ["n", "w", "r"];

export function placeId(type: OsmType, id: number): string {
  return type[0] + id;
}

/**
 * Packs a place id into a single number for the sorted id index.
 * OSM ids are below 2^40, so id * 4 + type stays an exact float64 integer.
 */
export function placeIdToKey(placeId: string): number | null {
  const m = /^([nwr])(\d{1,15})$/.exec(placeId);
  if (!m) return null;
  return Number(m[2]) * 4 + TYPE_CODE[m[1]];
}

export function keyToPlaceId(key: number): string {
  const code = key % 4;
  return TYPE_PREFIX[code] + (key - code) / 4;
}
