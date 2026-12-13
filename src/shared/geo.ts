import { tileIdToZxy, zxyToTileId } from "pmtiles";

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

/** First PMTiles tile id at zoom z (ids are laid out zoom by zoom, Hilbert order within each). */
export function tileIdBase(z: number): number {
  return (4 ** z - 1) / 3;
}

/** The whole world at zoom z, as an inclusive tile-id range. */
export function worldTileRange(z: number): [number, number] {
  return [tileIdBase(z), tileIdBase(z + 1) - 1];
}

/** Center (lat, lon) of a tile. */
export function tileCenter(tileId: number): [number, number] {
  const [z, x, y] = tileIdToZxy(tileId);
  const n = 2 ** z;
  const lon = ((x + 0.5) / n) * 360 - 180;
  const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 0.5)) / n))) * 180) / Math.PI;
  return [lat, lon];
}

/**
 * Inclusive, sorted, merged tile-id ranges at zoom `z` that cover a circle. A coarser grid (up to
 * `maxCells` cells) is used for big circles: every cell is one contiguous id range at `z`, because
 * Hilbert order keeps a cell's descendants together.
 */
export function tileIdRangesCoveringCircle(
  lat: number,
  lon: number,
  radiusM: number,
  z: number,
  maxCells = 400,
): Array<[number, number]> {
  const dLat = (radiusM / EARTH_RADIUS_M) * (180 / Math.PI);
  const cosLat = Math.max(0.01, Math.cos((Math.min(89.9, Math.abs(lat)) * Math.PI) / 180));
  const dLon = dLat / cosLat;
  const west = lon - dLon;
  const east = lon + dLon;
  for (let level = Math.min(z, 12); level >= 0; level--) {
    const n = 2 ** level;
    const yMin = latToTileY(Math.min(MAX_LAT, lat + dLat), level);
    const yMax = latToTileY(Math.max(-MAX_LAT, lat - dLat), level);
    const xs: number[] = [];
    if (east - west >= 360) for (let x = 0; x < n; x++) xs.push(x);
    else {
      const seen = new Set<number>();
      const xStart = Math.floor(((west + 180) / 360) * n);
      const xEnd = Math.floor(((east + 180) / 360) * n);
      for (let xi = xStart; xi <= xEnd; xi++) {
        const x = ((xi % n) + n) % n;
        if (!seen.has(x)) {
          seen.add(x);
          xs.push(x);
        }
      }
    }
    if (xs.length * (yMax - yMin + 1) > maxCells && level > 0) continue;
    const span = 4 ** (z - level);
    const base = tileIdBase(z);
    const levelBase = tileIdBase(level);
    const ranges: Array<[number, number]> = [];
    for (const x of xs) {
      for (let y = yMin; y <= yMax; y++) {
        const lo = base + (zxyToTileId(level, x, y) - levelBase) * span;
        ranges.push([lo, lo + span - 1]);
      }
    }
    ranges.sort((a, b) => a[0] - b[0]);
    const merged: Array<[number, number]> = [];
    for (const r of ranges) {
      const last = merged[merged.length - 1];
      if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
      else merged.push([r[0], r[1]]);
    }
    return merged;
  }
  return [worldTileRange(z)];
}
