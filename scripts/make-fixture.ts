/**
 * Writes test/fixtures/sample.osm (hand-made OSM data covering the cases the pipeline must handle)
 * and converts it to test/fixtures/sample.osm.pbf with osmium.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";

type Tags = Record<string, string>;
const nodes: Array<{ id: number; xml: string }> = [];
const ways: string[] = [];
const rels: string[] = [];

const tagXml = (tags: Tags) =>
  Object.entries(tags)
    .map(([k, v]) => `    <tag k="${k}" v="${v.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"/>`)
    .join("\n");

function node(id: number, lat: number, lon: number, tags: Tags = {}) {
  const t = tagXml(tags);
  const xml = t
    ? `  <node id="${id}" version="1" lat="${lat}" lon="${lon}">\n${t}\n  </node>`
    : `  <node id="${id}" version="1" lat="${lat}" lon="${lon}"/>`;
  nodes.push({ id, xml });
}
function way(id: number, refs: number[], tags: Tags = {}) {
  ways.push(`  <way id="${id}" version="1">\n${refs.map((r) => `    <nd ref="${r}"/>`).join("\n")}\n${tagXml(tags)}\n  </way>`);
}
function rel(id: number, members: Array<[string, number, string]>, tags: Tags) {
  rels.push(
    `  <relation id="${id}" version="1">\n${members
      .map(([type, ref, role]) => `    <member type="${type}" ref="${ref}" role="${role}"/>`)
      .join("\n")}\n${tagXml(tags)}\n  </relation>`,
  );
}
/** Closed ring of nodes starting at firstId; returns the refs including the closing ref. */
function ring(firstId: number, coords: Array<[number, number]>): number[] {
  coords.forEach(([lat, lon], i) => node(firstId + i, lat, lon));
  const refs = coords.map((_, i) => firstId + i);
  return [...refs, refs[0]];
}

// ---- San Francisco
node(1, 37.776, -122.423, {
  amenity: "cafe", name: "Blue Bottle Coffee", "name:ja": "ブルーボトルコーヒー", cuisine: "coffee_shop;donut",
  opening_hours: "Mo-Su 07:00-18:00", website: "https://example.com/bb", "addr:housenumber": "315",
  "addr:street": "Linden Street", "addr:city": "San Francisco", "addr:postcode": "94102", source: "survey",
});
node(2, 37.7761, -122.4231, { amenity: "bench", name: "Memorial Bench" }); // excluded category
node(3, 37.7762, -122.4232, { shop: "convenience" }); // unnamed
node(4, 37.7614, -122.4241, { amenity: "restaurant", name: "Tartine Bakery", alt_name: "Tartine" });
node(5, 37.7796, -122.4141, { railway: "station", name: "Civic Center", public_transport: "station" });
node(6, 37.7797, -122.4142, { tourism: "information", information: "board", name: "History board" }); // not an office
node(7, 37.7788, -122.4148, { shop: "supermarket", brand: "Safeway", "brand:wikidata": "Q1508234" }); // brand only
node(8, 37.7765, -122.4235, { amenity: "café", name: "Café Ümlaut" }); // non-ASCII value -> default group

// Park as a closed way: centroid is inside.
way(100, ring(10, [[37.7755, -122.4355], [37.7755, -122.4325], [37.7775, -122.4325], [37.7775, -122.4355]]), {
  leisure: "park", name: "Alamo Square",
});
// U-shaped museum: the centroid of the outline lies in the notch, outside the building.
way(101, ring(20, [
  [37.7700, -122.4500], [37.7700, -122.4470], [37.7730, -122.4470], [37.7730, -122.4475],
  [37.7705, -122.4475], [37.7705, -122.4495], [37.7730, -122.4495], [37.7730, -122.4500],
]), { tourism: "museum", name: "U Museum", building: "yes" });
// Multipolygon relation with a hole.
way(102, ring(30, [[37.7800, -122.4700], [37.7800, -122.4600], [37.7880, -122.4600], [37.7880, -122.4700]]));
way(103, ring(34, [[37.7820, -122.4680], [37.7820, -122.4620], [37.7860, -122.4620], [37.7860, -122.4680]]));
rel(200, [["way", 102, "outer"], ["way", 103, "inner"]], {
  type: "multipolygon", leisure: "garden", name: "Ring Garden", wikidata: "Q42",
});

// ---- Tokyo
node(50, 35.6595, 139.7005, { amenity: "cafe", name: "スターバックス", "name:en": "Starbucks", brand: "Starbucks" });
node(51, 35.658, 139.7016, { place: "neighbourhood", name: "渋谷", "name:en": "Shibuya" });

// osmium expects nodes, then ways, then relations, each sorted by id.
const xml = `<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6" generator="osm-places fixture">
${[...nodes.sort((a, b) => a.id - b.id).map((n) => n.xml), ...ways, ...rels].join("\n")}
</osm>
`;

mkdirSync("test/fixtures", { recursive: true });
writeFileSync("test/fixtures/sample.osm", xml);
execFileSync("osmium", [
  "cat", "test/fixtures/sample.osm", "-o", "test/fixtures/sample.osm.pbf", "--overwrite",
  "--output-header=osmosis_replication_timestamp=2026-12-07T00:00:00Z",
]);
console.log("wrote test/fixtures/sample.osm.pbf");
