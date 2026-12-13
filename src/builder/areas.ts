/**
 * In-memory index of campus-class areas, used at build time to give places a `within` list, and the writer for
 * areas.pmtiles. See shared/areas.ts for why areas get their own multi-zoom archive.
 */
import { gzipSync } from "node:zlib";
import { zxyToTileId } from "pmtiles";
import { AREA_ZOOMS, areaZoom, bboxSize, cellRange, inBBox, pointInShape, type BBox } from "../shared/areas";
import { latToTileY, lonToTileX } from "../shared/geo";
import { ATTRIBUTION, FORMAT, type BuildMeta } from "../shared/layout";
import type { ParentRef, Place } from "../shared/place";
import { Compression, PMTilesWriter } from "./pmtiles-writer";

export class AreaIndex {
  private cells = new Map<number, Place[]>();
  readonly areas: Place[] = [];
  /** Areas too large for any zoom of areas.pmtiles; they get a shape in their own result but no lookups. */
  skipped = 0;

  get size(): number {
    return this.areas.length;
  }

  add(place: Place): void {
    if (!place.shape || !place.bbox) return;
    const z = areaZoom(place.bbox);
    if (z === null) {
      this.skipped++;
      return;
    }
    this.areas.push(place);
    const r = cellRange(place.bbox, z);
    for (let x = r.x0; x <= r.x1; x++) {
      for (let y = r.y0; y <= r.y1; y++) {
        const id = zxyToTileId(z, x, y);
        const list = this.cells.get(id);
        if (list) list.push(place);
        else this.cells.set(id, [place]);
      }
    }
  }

  /** Whether any area is stored in a cell containing the tile (x, y) of zoom `zoom`; a cheap filter before parentsOf. */
  mayContain(x: number, y: number, zoom: number): boolean {
    for (const z of AREA_ZOOMS) if (this.cells.has(zxyToTileId(z, x >> (zoom - z), y >> (zoom - z)))) return true;
    return false;
  }

  /**
   * Areas containing the point, smallest first, leaving out `selfId`. For a place that is itself an area (`selfBbox`),
   * only larger areas count: its representative point can fall inside a smaller area it is not part of.
   */
  parentsOf(lon: number, lat: number, selfId: string, selfBbox?: BBox): ParentRef[] {
    const selfSize = selfBbox ? bboxSize(selfBbox) : 0;
    const found: Place[] = [];
    for (const z of AREA_ZOOMS) {
      const list = this.cells.get(zxyToTileId(z, lonToTileX(lon, z), latToTileY(lat, z)));
      if (!list) continue;
      for (const a of list) if (a.id !== selfId && bboxSize(a.bbox!) > selfSize && inBBox(a.bbox!, lon, lat) && pointInShape(lon, lat, a.shape!)) found.push(a);
    }
    found.sort((a, b) => bboxSize(a.bbox!) - bboxSize(b.bbox!) || (a.id < b.id ? -1 : 1));
    return found.map((a) => ({ id: a.id, name: a.name, category: a.category }));
  }

  /** Tiles of areas.pmtiles in ascending id order. */
  tiles(): Array<[number, Place[]]> {
    return [...this.cells.entries()].sort((a, b) => a[0] - b[0]);
  }
}

/** Writes areas.pmtiles; returns what to record in meta.areas, or undefined when there are no areas. */
export async function writeAreasArchive(index: AreaIndex, path: string, tmpPath: string): Promise<BuildMeta["areas"]> {
  if (!index.size) return undefined;
  const writer = new PMTilesWriter(path, tmpPath);
  let w = 180, s = 90, e = -180, n = -90;
  for (const a of index.areas) {
    w = Math.min(w, a.bbox![0]);
    s = Math.min(s, a.bbox![1]);
    e = Math.max(e, a.bbox![2]);
    n = Math.max(n, a.bbox![3]);
  }
  for (const [tileId, places] of index.tiles()) await writer.addTile(tileId, gzipSync(Buffer.from(JSON.stringify(places))));
  const zooms = [...AREA_ZOOMS];
  await writer.finish({
    tileType: 0,
    tileCompression: Compression.Gzip,
    minZoom: Math.min(...zooms),
    maxZoom: Math.max(...zooms),
    bounds: [w, s, e, n],
    center: [(w + e) / 2, (s + n) / 2, Math.min(...zooms)],
    metadata: { name: "osm-places-areas", format: FORMAT, attribution: ATTRIBUTION, description: "Gzip'd JSON arrays of Place objects with a shape" },
  });
  return { zooms, areas: index.size, tiles: writer.tileCount };
}
