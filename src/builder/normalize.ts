import polylabel from "polylabel";
import type { Address, OsmType, Place } from "../shared/place";
import { placeId } from "../shared/place";
import { CAMPUS_CATEGORIES, classify } from "./categories";
import { MIN_SHAPE_SPAN_M, simplifyShape, spanMeters } from "./shapes";
import { placeImportance, type ImportanceLookup } from "./importance";

type Ring = Array<[number, number]>;
type PolygonCoords = Ring[];

export interface OsmiumFeature {
  type: "Feature";
  geometry:
    | { type: "Point"; coordinates: [number, number] }
    | { type: "Polygon"; coordinates: PolygonCoords }
    | { type: "MultiPolygon"; coordinates: PolygonCoords[] }
    | { type: string; coordinates: unknown };
  properties: Record<string, string | number>;
}

const ADDRESS_KEYS: Record<string, keyof Address> = {
  "addr:housenumber": "housenumber",
  "addr:street": "street",
  "addr:unit": "unit",
  "addr:place": "place",
  "addr:suburb": "suburb",
  "addr:city": "city",
  "addr:district": "district",
  "addr:state": "state",
  "addr:province": "province",
  "addr:postcode": "postcode",
  "addr:country": "country",
  "addr:full": "full",
};

/** Tags that carry no information for place consumers. */
const DROP_TAG = /^(source|note|fixme|FIXME|created_by|check_date|survey|lastcheck|last_checked|import|tiger|gnis|nhd|osak|ref:bag|todo)(:|$)/;
const NAME_LANG = /^name:([a-z]{2,3}(?:[-_][A-Za-z]{2,8})*)$/;
const ALT_NAME_KEYS = ["alt_name", "short_name", "official_name", "old_name", "loc_name", "int_name"];

const round7 = (n: number) => Math.round(n * 1e7) / 1e7;

function ringArea(ring: Ring): number {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    a += (ring[j][0] + ring[i][0]) * (ring[j][1] - ring[i][1]);
  }
  return a / 2;
}

function ringCentroid(ring: Ring): [number, number] | null {
  let a = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const f = ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
    a += f;
    cx += (ring[j][0] + ring[i][0]) * f;
    cy += (ring[j][1] + ring[i][1]) * f;
  }
  if (a === 0) return null;
  return [cx / (3 * a), cy / (3 * a)];
}

function pointInRing(pt: [number, number], ring: Ring): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > pt[1] !== yj > pt[1] && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function pointInPolygon(pt: [number, number], poly: PolygonCoords): boolean {
  if (!pointInRing(pt, poly[0])) return false;
  for (let i = 1; i < poly.length; i++) if (pointInRing(pt, poly[i])) return false;
  return true;
}

/** A point inside the (largest part of the) area: its centroid when that is inside, otherwise polylabel. */
export function representativePoint(polys: PolygonCoords[]): [number, number] {
  let best = polys[0];
  let bestArea = -1;
  for (const p of polys) {
    const area = Math.abs(ringArea(p[0]));
    if (area > bestArea) [best, bestArea] = [p, area];
  }
  const c = ringCentroid(best[0]);
  if (c && pointInPolygon(c, best)) return c;
  // Precision ~1/1000 of the shape's size keeps polylabel fast on huge polygons.
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of best[0]) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  const precision = Math.max(1e-7, Math.max(maxX - minX, maxY - minY) / 1000);
  const p = polylabel(best, precision);
  return [p[0], p[1]];
}

function bboxOf(polys: PolygonCoords[]): [number, number, number, number] {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (const poly of polys)
    for (const [x, y] of poly[0]) {
      if (x < w) w = x;
      if (y < s) s = y;
      if (x > e) e = x;
      if (y > n) n = y;
    }
  return [round7(w), round7(s), round7(e), round7(n)];
}

/** Where a place is: its representative point, plus bbox and outline for areas. */
export interface PlaceGeometry {
  lon: number;
  lat: number;
  bbox?: Place["bbox"];
  shape?: Place["shape"];
}

export function normalizeFeature(f: OsmiumFeature, importance?: ImportanceLookup): Place | null {
  const props = f.properties;
  const type = props["@type"] as OsmType | undefined;
  const osmId = props["@id"] as number | undefined;
  if (!type || osmId === undefined) return null;

  const tags: Record<string, string> = {};
  for (const [k, v] of Object.entries(props)) if (k[0] !== "@") tags[k] = String(v);
  return buildPlace(type, osmId, tags, (category) => featureGeometry(f.geometry, category), importance);
}

function featureGeometry(geom: OsmiumFeature["geometry"], category: string): PlaceGeometry | null {
  if (geom.type === "Point") {
    const [lon, lat] = geom.coordinates as [number, number];
    return { lon, lat };
  }
  if (geom.type !== "Polygon" && geom.type !== "MultiPolygon") return null;
  const polys = (geom.type === "Polygon" ? [geom.coordinates] : geom.coordinates) as PolygonCoords[];
  if (!polys.length || !polys[0].length) return null;
  const [lon, lat] = representativePoint(polys);
  const bbox = bboxOf(polys);
  const shape = CAMPUS_CATEGORIES.has(category) && spanMeters(bbox) >= MIN_SHAPE_SPAN_M ? (simplifyShape(polys, bbox) ?? undefined) : undefined;
  return { lon, lat, bbox, shape };
}

/** Whether an object with these tags is a place at all, whatever its geometry. */
export function isPlace(tags: Record<string, string>): boolean {
  return !!(tags.name?.trim() || tags.brand?.trim()) && classify(tags) !== null;
}

/** The place for an object's tags; `locate` supplies the geometry once the category is known. */
export function buildPlace(
  type: OsmType,
  osmId: number,
  tags: Record<string, string>,
  locate: (category: string) => PlaceGeometry | null,
  importance?: ImportanceLookup,
): Place | null {
  const name = tags.name?.trim() || tags.brand?.trim();
  if (!name) return null;
  const cls = classify(tags);
  if (!cls) return null;

  const geometry = locate(cls.category);
  if (!geometry) return null;
  const { lon, lat, bbox, shape } = geometry;
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;

  const place: Place = {
    id: placeId(type, osmId),
    name,
    category: cls.category,
    group: cls.group,
    osm_tag: cls.osm_tag,
    lat: round7(lat),
    lon: round7(lon),
    tags: {},
  };
  if (bbox) place.bbox = bbox;
  if (shape) place.shape = shape;

  const names: Record<string, string> = {};
  const address: Address = {};
  const altNames = new Set<string>();
  for (const [k, v] of Object.entries(tags)) {
    if (DROP_TAG.test(k)) continue;
    const lang = NAME_LANG.exec(k);
    if (lang) {
      names[lang[1]] = v;
      continue;
    }
    const addrKey = ADDRESS_KEYS[k];
    if (addrKey) {
      address[addrKey] = v;
      continue;
    }
    if (k.startsWith("addr:")) continue;
    if (k === "name") continue;
    if (ALT_NAME_KEYS.includes(k)) {
      for (const n of v.split(";")) if (n.trim() && n.trim() !== name) altNames.add(n.trim());
    }
    place.tags[k] = v;
  }
  if (Object.keys(names).length) place.names = names;
  if (altNames.size) place.alt_names = [...altNames];
  if (Object.keys(address).length) place.address = address;

  const phone = tags.phone ?? tags["contact:phone"];
  const website = tags.website ?? tags["contact:website"] ?? tags.url;
  const email = tags.email ?? tags["contact:email"];
  if (phone) place.phone = phone;
  if (website) place.website = website;
  if (email) place.email = email;
  if (tags.opening_hours) place.opening_hours = tags.opening_hours;
  if (tags.cuisine) place.cuisine = tags.cuisine.split(";").map((s) => s.trim()).filter(Boolean);
  if (tags.brand) place.brand = tags.brand;
  if (tags["brand:wikidata"]) place.brand_wikidata = tags["brand:wikidata"];
  if (tags.wikidata) place.wikidata = tags.wikidata;
  if (tags.wikipedia) place.wikipedia = tags.wikipedia;
  if (importance) {
    const imp = placeImportance(place.wikidata, place.brand_wikidata, importance);
    if (imp) place.importance = imp;
  }
  return place;
}
