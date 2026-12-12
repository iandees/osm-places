import { zxyToTileId } from "pmtiles";

const EARTH_RADIUS_M = 6_371_008.8;
const MAX_LAT = 85.05112878;

export function lonToTileX(lon: number, z: number): number {
  const n = 2 ** z;
  return Math.min(n - 1, Math.max(0, Math.floor(((lon + 180) / 360) * n)));
}

export function latToTileY(lat: number, z: number): number {
  const n = 2 ** z;
  const clamped = Math.max(-MAX_LAT, Math.min(MAX_LAT, lat));
  const rad = (clamped * Math.PI) / 180;
  const y = Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n);
  return Math.min(n - 1, Math.max(0, y));
}

export function tileIdFor(lon: number, lat: number, z: number): number {
  return zxyToTileId(z, lonToTileX(lon, z), latToTileY(lat, z));
}

export function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Tiles [z, x, y] whose area may hold points within radiusM of (lat, lon). */
export function tilesCoveringCircle(
  lat: number,
  lon: number,
  radiusM: number,
  z: number,
): Array<[number, number, number]> {
  const dLat = (radiusM / EARTH_RADIUS_M) * (180 / Math.PI);
  const cosLat = Math.max(0.01, Math.cos((lat * Math.PI) / 180));
  const dLon = Math.min(180, dLat / cosLat);
  const n = 2 ** z;
  const yMin = latToTileY(Math.min(MAX_LAT, lat + dLat), z);
  const yMax = latToTileY(Math.max(-MAX_LAT, lat - dLat), z);
  const tiles: Array<[number, number, number]> = [];
  const west = lon - dLon;
  const east = lon + dLon;
  // Walk x across the antimeridian if needed.
  const xStart = Math.floor(((west + 180) / 360) * n);
  const xEnd = Math.floor(((east + 180) / 360) * n);
  const seen = new Set<number>();
  for (let xi = xStart; xi <= xEnd; xi++) {
    const x = ((xi % n) + n) % n;
    if (seen.has(x)) continue;
    seen.add(x);
    for (let y = yMin; y <= yMax; y++) tiles.push([z, x, y]);
  }
  return tiles;
}
