/**
 * Storage layout shared by the builder and the Worker.
 *
 *   <prefix>/current.json            -> { "version": "<version>" }   (written last; flips readers over)
 *   <prefix>/<version>/meta.json     -> BuildMeta
 *   <prefix>/<version>/places.pmtiles
 *       PMTiles v3 archive, single zoom level (meta.zoom). Each tile is gzip'd JSON: Place[].
 *   <prefix>/<version>/ids.bin
 *       Sorted fixed-width records: float64 key (placeIdToKey) + uint32 PMTiles tile id, little-endian.
 *   <prefix>/<version>/ids.idx
 *       float64 first key of every block of ID_BLOCK_RECORDS records in ids.bin.
 *   <prefix>/<version>/areas.pmtiles   (optional; present when meta.areas is set)
 *       Campus-class areas (Place with `shape`) for point-in-area lookups, at the zooms in meta.areas.zooms: each
 *       area is in every tile its bbox covers at the finest of those zooms where that is at most AREA_MAX_CELLS tiles.
 *       Each tile is gzip'd JSON: Place[]. See areas.ts.
 *   <prefix>/<version>/names.idx, names.dict, names.post   (optional; present when meta.search is set)
 *       Name search index: term -> tile ids. See names-format.ts.
 */

export const FORMAT = "osm-places/1";
export const PLACES_FILE = "places.pmtiles";
export const IDS_FILE = "ids.bin";
export const IDS_INDEX_FILE = "ids.idx";
export const AREAS_FILE = "areas.pmtiles";
export const META_FILE = "meta.json";
export const CURRENT_FILE = "current.json";

export const ID_RECORD_BYTES = 12;
export const ID_BLOCK_RECORDS = 4096;

export interface BuildMeta {
  format: string;
  version: string;
  built_at: string;
  /** Replication timestamp of the source extract, when it has one. */
  source_timestamp: string | null;
  source_file: string;
  /** Set when the version was made by applying changes to another version (builder/update.ts). */
  base_version?: string;
  zoom: number;
  places: number;
  tiles: number;
  id_blocks: number;
  /** Present when the dataset has a name search index (names.*). Additive: FORMAT is unchanged. */
  search?: { terms: number; postings: number; dict_blocks: number; champions?: number };
  /** Present when the dataset has areas.pmtiles. Additive: FORMAT is unchanged. */
  areas?: { zooms: number[]; areas: number; tiles: number };
  bounds: [number, number, number, number] | null;
  attribution: string;
}

export interface CurrentPointer {
  version: string;
}

export const ATTRIBUTION = "© OpenStreetMap contributors, ODbL 1.0. https://www.openstreetmap.org/copyright";
