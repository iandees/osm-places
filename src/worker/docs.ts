/** API documentation served at `/` (HTML) and `/openapi.json`. Keep in sync with src/worker/index.ts and src/shared/query.ts. */
import {
  NEARBY_DEFAULT_LIMIT,
  NEARBY_DEFAULT_RADIUS,
  NEARBY_MAX_LIMIT,
  NEARBY_MAX_RADIUS,
  SEARCH_DEFAULT_LIMIT,
  SEARCH_MAX_LIMIT,
} from "../shared/query";

const REPO_URL = "https://github.com/iandees/osm-places";

const GROUPS = [
  "attraction", "civic", "community", "culture", "education", "finance", "food_drink", "health", "landmark",
  "lodging", "nature", "nightlife", "other", "outdoors", "place", "religion", "services", "shopping",
  "sports_recreation", "transport", "work",
];

const placeSchema = {
  type: "object",
  required: ["id", "name", "category", "group", "osm_tag", "lat", "lon", "tags"],
  properties: {
    id: { type: "string", example: "w94400143", description: "OSM reference: n=node, w=way, r=relation." },
    name: { type: "string", description: "`name`, falling back to `brand`." },
    names: { type: "object", additionalProperties: { type: "string" }, description: "Localized names by language code (`name:xx`)." },
    alt_names: { type: "array", items: { type: "string" }, description: "alt_name, short_name, old_name, official_name." },
    category: { type: "string", example: "cafe" },
    group: { type: "string", enum: GROUPS, example: "food_drink" },
    osm_tag: { type: "string", example: "amenity=cafe", description: "The OSM tag the category came from." },
    lat: { type: "number" },
    lon: { type: "number" },
    bbox: { type: "array", items: { type: "number" }, minItems: 4, maxItems: 4, description: "[west, south, east, north]; only for places mapped as areas." },
    address: {
      type: "object",
      description: "Present when the place has addr:* tags.",
      properties: Object.fromEntries(
        ["housenumber", "street", "unit", "place", "suburb", "city", "district", "state", "province", "postcode", "country", "full"].map((k) => [k, { type: "string" }]),
      ),
    },
    phone: { type: "string" },
    website: { type: "string" },
    email: { type: "string" },
    opening_hours: { type: "string", description: "OSM opening_hours syntax." },
    cuisine: { type: "array", items: { type: "string" } },
    brand: { type: "string" },
    brand_wikidata: { type: "string" },
    wikidata: { type: "string" },
    wikipedia: { type: "string" },
    shape: { type: "object", description: "Outline (GeoJSON Polygon or MultiPolygon) of campus-class areas at least 300 m across. In GeoJSON responses it is the feature's geometry instead." },
    within: {
      type: "array",
      description: "Campus-class areas this place lies inside, smallest first.",
      items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, category: { type: "string" } } },
    },
    importance: { type: "number", description: "0.01-1: how widely the place (or its brand) is covered on Wikipedia. Absent when unknown. Ranks ambiguous names in search." },
    tags: { type: "object", additionalProperties: { type: "string" }, description: "Raw OSM tags (minus name:*, addr:* and editor bookkeeping)." },
    distance_m: { type: "integer", description: "Only on /nearby results: meters from the query point." },
  },
};

/** What a GeoJSON feature carries in `properties`: the place object minus what moved to the feature itself. */
const { id: _id, lat: _lat, lon: _lon, bbox: _bbox, shape: _shape, ...placeProperties } = placeSchema.properties;
const propertiesSchema = {
  type: "object",
  required: ["name", "category", "group", "osm_tag", "tags"],
  properties: {
    ...placeProperties,
    center: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2, description: "[lon, lat] representative point. Only on features whose geometry is an outline." },
  },
};

const error = (description: string) => ({
  description,
  content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
});

export const openapi = {
  openapi: "3.0.3",
  info: {
    title: "osm-places API",
    version: "1",
    description:
      "Places and points of interest from OpenStreetMap, served from a PMTiles archive on Cloudflare R2. Data © OpenStreetMap contributors, ODbL 1.0. Source code and issue tracker: " + REPO_URL,
    contact: { name: "osm-places on GitHub", url: REPO_URL + "/issues" },
    license: { name: "MIT (code)", url: REPO_URL + "/blob/main/LICENSE" },
  },
  externalDocs: { description: "Source code, issues and pull requests", url: REPO_URL },
  servers: [{ url: "/" }],
  paths: {
    "/v1/places/nearby": {
      get: {
        summary: "Places near a point",
        description: "Sorted by text-match quality (when `q` is given), then distance. Campus-class areas (airports, universities, hospitals, malls, stadiums, theme parks, golf courses, nature reserves; at least 300 m across) whose outline is within `radius` are included, even when their representative point is farther away. Their `distance_m` is the distance to the nearest edge of the outline, and 0 when the point is inside.",
        parameters: [
          { name: "lat", in: "query", required: true, schema: { type: "number", minimum: -90, maximum: 90 } },
          { name: "lon", in: "query", required: true, schema: { type: "number", minimum: -180, maximum: 180 } },
          { name: "radius", in: "query", schema: { type: "number", minimum: 1, maximum: NEARBY_MAX_RADIUS, default: NEARBY_DEFAULT_RADIUS }, description: "Meters." },
          { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: NEARBY_MAX_LIMIT, default: NEARBY_DEFAULT_LIMIT } },
          { name: "q", in: "query", schema: { type: "string" }, description: "Text filter. Case- and accent-insensitive; matches names in every language, alt names and brand." },
          { name: "category", in: "query", schema: { type: "string" }, description: "Comma-separated categories and/or groups, e.g. `cafe,lodging`." },
        ],
        responses: {
          "200": {
            description: "Matching places as a GeoJSON FeatureCollection",
            content: {
              "application/geo+json": {
                schema: { $ref: "#/components/schemas/FeatureCollection" },
              },
            },
          },
          "400": error("Invalid parameters"),
          "503": error("No dataset published"),
        },
      },
    },
    "/v1/places/search": {
      get: {
        summary: "Search places by name",
        description:
          "Finds places whose name, brand, alternate or localized name contains every word of `q`; the last word may be a prefix. Give `lat` and `lon` to prefer nearby matches: nearer places are searched first and the search widens (to about 2, 10, 50, 250 and 1500 km, then the world) only until `limit` matches are found.",
        parameters: [
          { name: "q", in: "query", required: true, schema: { type: "string" }, example: "albert heij", description: "Words to find. Case- and accent-insensitive. End with a space to say the last word is complete." },
          { name: "lat", in: "query", schema: { type: "number", minimum: -90, maximum: 90 }, description: "Location preference. Give with `lon`." },
          { name: "lon", in: "query", schema: { type: "number", minimum: -180, maximum: 180 } },
          { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: SEARCH_MAX_LIMIT, default: SEARCH_DEFAULT_LIMIT } },
          { name: "category", in: "query", schema: { type: "string" }, description: "Comma-separated categories and/or groups." },
        ],
        responses: {
          "200": {
            description: "Matches, best first. Each has `distance_m` when a location was given.",
            content: { "application/geo+json": { schema: { $ref: "#/components/schemas/FeatureCollection" } } },
          },
          "400": error("Invalid parameters"),
          "503": error("Dataset has no name index"),
        },
      },
    },
    "/v1/places/containing": {
      get: {
        summary: "Campus-class areas containing a point",
        description:
          "Airports, universities, colleges, hospitals, malls, stadiums, theme parks, golf courses and nature reserves (at least 300 m across) whose outline contains the point, smallest first. Their outlines are the feature geometries. Answers \"which campus is this point in?\", which /nearby cannot, because an area is found only near its representative point.",
        parameters: [
          { name: "lat", in: "query", required: true, schema: { type: "number", minimum: -90, maximum: 90 } },
          { name: "lon", in: "query", required: true, schema: { type: "number", minimum: -180, maximum: 180 } },
        ],
        responses: {
          "200": { description: "Containing areas (possibly none)", content: { "application/geo+json": { schema: { $ref: "#/components/schemas/FeatureCollection" } } } },
          "400": error("Invalid parameters"),
        },
      },
    },
    "/v1/places/{id}": {
      get: {
        summary: "A place by OSM id",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", pattern: "^[nwr][0-9]+$" }, example: "w94400143" }],
        responses: {
          "200": {
            description: "The place as a GeoJSON Feature",
            content: { "application/geo+json": { schema: { $ref: "#/components/schemas/Feature" } } },
          },
          "400": error("Malformed id"),
          "404": error("Not a place in this dataset version"),
        },
      },
    },
    "/v1/meta": {
      get: {
        summary: "Dataset version and counts",
        responses: { "200": { description: "Build metadata", content: { "application/json": { schema: { $ref: "#/components/schemas/Meta" } } } } },
      },
    },
    "/healthz": { get: { summary: "Liveness check", responses: { "200": { description: '{"ok":true}' } } } },
  },
  components: {
    schemas: {
      Place: placeSchema,
      PlaceProperties: propertiesSchema,
      Feature: {
        type: "object",
        required: ["type", "id", "geometry", "properties"],
        properties: {
          type: { type: "string", enum: ["Feature"] },
          id: { type: "string", example: "w94400143" },
          version: { type: "string", description: "Only on /places/{id}." },
          geometry: {
            type: "object",
            description: "A Point at the representative point, or the outline (Polygon or MultiPolygon) for campus-class areas.",
            properties: { type: { type: "string", enum: ["Point", "Polygon", "MultiPolygon"] }, coordinates: { type: "array", items: {}, description: "[lon, lat] for a Point" } },
          },
          bbox: { type: "array", items: { type: "number" }, description: "[west, south, east, north]; areas only." },
          properties: { $ref: "#/components/schemas/PlaceProperties" },
        },
      },
      FeatureCollection: {
        type: "object",
        properties: { type: { type: "string", enum: ["FeatureCollection"] }, version: { type: "string" }, features: { type: "array", items: { $ref: "#/components/schemas/Feature" } } },
      },
      Error: { type: "object", properties: { error: { type: "string" } } },
      Meta: {
        type: "object",
        properties: {
          format: { type: "string" },
          version: { type: "string" },
          built_at: { type: "string", format: "date-time" },
          source_timestamp: { type: "string" },
          attribution: { type: "string" },
          zoom: { type: "integer" },
          places: { type: "integer" },
          tiles: { type: "integer" },
          bounds: { type: "array", items: { type: "number" } },
          areas: { type: "object", description: "Present when the dataset has campus-class area outlines (for /places/containing)." },
        },
      },
    },
    securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
  },
};

const PLAYGROUND_JS = "\n(function () {\n  var EP = {\n    search: { path: \"/v1/places/search\", fields: [\"q\", \"lat\", \"lon\", \"limit\", \"category\"] },\n    nearby: { path: \"/v1/places/nearby\", fields: [\"lat\", \"lon\", \"radius\", \"q\", \"limit\", \"category\"] },\n    containing: { path: \"/v1/places/containing\", fields: [\"lat\", \"lon\"] },\n    place: { path: \"/v1/places/{id}\", fields: [\"id\"] },\n    meta: { path: \"/v1/meta\", fields: [] }\n  };\n  var FIELDS = {\n    q: { ph: \"albert heij\" }, lat: { ph: \"52.3676\" }, lon: { ph: \"4.9041\" }, radius: { ph: \"250 (max 2000)\" },\n    limit: { ph: \"20\" }, category: { ph: \"cafe,lodging\" }, id: { ph: \"w94400143\" }\n  };\n  var EXAMPLES = [\n    { label: \"Starbucks near Chicago\", ep: \"search\", v: { q: \"starbucks\", lat: \"41.8827\", lon: \"-87.6233\", limit: \"5\" } },\n    { label: \"Albert Heij\u2026 (typing)\", ep: \"search\", v: { q: \"albert heij\", lat: \"52.3676\", lon: \"4.9041\", limit: \"5\" } },\n    { label: \"Eiffel Tower, from anywhere\", ep: \"search\", v: { q: \"eiffel tower\", limit: \"5\" } },\n    { label: \"\u6771\u4eac\u30bf\u30ef\u30fc\", ep: \"search\", v: { q: \"\u6771\u4eac\u30bf\u30ef\u30fc\", limit: \"5\" } },\n    { label: \"Cafes near Monaco\", ep: \"nearby\", v: { lat: \"43.7384\", lon: \"7.4246\", radius: \"500\", category: \"cafe\", limit: \"5\" } },\n    { label: \"Inside Schiphol airport\", ep: \"containing\", v: { lat: \"52.3086\", lon: \"4.7639\" } },\n    { label: \"A place by id\", ep: \"place\", v: { id: \"w94400143\" } }\n  ];\n  var $ = function (id) { return document.getElementById(id); };\n  var values = {};\n  var current = \"search\";\n  var lastText = \"\", lastJson = null;\n\n  function el(tag, props, children) {\n    var e = document.createElement(tag);\n    for (var k in props || {}) { if (k === \"class\") e.className = props[k]; else e.setAttribute(k, props[k]); }\n    (children || []).forEach(function (c) { e.appendChild(typeof c === \"string\" ? document.createTextNode(c) : c); });\n    return e;\n  }\n\n\n  // ---- Map (Leaflet, loaded on first use; tiles from tile.openstreetmap.org) ----\n  var LF = { css: \"https://unpkg.com/leaflet@1.9.4/dist/leaflet.css\", cssSri: \"sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=\",\n             js: \"https://unpkg.com/leaflet@1.9.4/dist/leaflet.js\", jsSri: \"sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=\" };\n  var map = null, resultLayer = null, queryLayer = null, markers = {}, loading = null, pendingFit = true;\n\n  function withLeaflet() {\n    if (window.L && window.L.map) return Promise.resolve(window.L);\n    if (loading) return loading;\n    loading = new Promise(function (resolve, reject) {\n      var css = el(\"link\", { rel: \"stylesheet\", href: LF.css, integrity: LF.cssSri, crossorigin: \"\" });\n      document.head.appendChild(css);\n      var sc = el(\"script\", { src: LF.js, integrity: LF.jsSri, crossorigin: \"\" });\n      sc.onload = function () { resolve(window.L); };\n      sc.onerror = function () { loading = null; reject(new Error(\"could not load Leaflet\")); };\n      document.head.appendChild(sc);\n    });\n    return loading;\n  }\n\n  function num(v) { var n = parseFloat(v); return isFinite(n) ? n : null; }\n  function queryPoint() {\n    if (EP[current].fields.indexOf(\"lat\") < 0) return null;\n    var la = num(values.lat), lo = num(values.lon);\n    return la !== null && lo !== null && Math.abs(la) <= 90 && Math.abs(lo) <= 180 ? [la, lo] : null;\n  }\n\n  function ensureMap() {\n    return withLeaflet().then(function (L) {\n      if (!map) {\n        map = L.map(\"pg-map\", { worldCopyJump: true }).setView([20, 0], 2);\n        L.tileLayer(\"https://tile.openstreetmap.org/{z}/{x}/{y}.png\", {\n          maxZoom: 19, attribution: \"&copy; <a href=\\\"https://www.openstreetmap.org/copyright\\\">OpenStreetMap</a> contributors\"\n        }).addTo(map);\n        resultLayer = L.layerGroup().addTo(map);\n        queryLayer = L.layerGroup().addTo(map);\n        map.on(\"click\", function (e) { var w = e.latlng.wrap(); setPoint(w.lat, w.lng); });\n      }\n      return L;\n    });\n  }\n\n  function setPoint(lat, lon) {\n    if (EP[current].fields.indexOf(\"lat\") < 0) return;\n    values.lat = lat.toFixed(5); values.lon = lon.toFixed(5);\n    [\"lat\", \"lon\"].forEach(function (f) { var i = $(\"pg-\" + f); if (i) i.value = values[f]; });\n    showRequest();\n    drawQuery();\n    // Re-run when the request is complete enough to mean something; keep the map where the user put it.\n    if (current === \"nearby\" || current === \"containing\" || (current === \"search\" && (values.q || \"\").trim())) { pendingFit = false; send(); }\n  }\n\n  function drawQuery() {\n    if (!map) return;\n    var L = window.L; queryLayer.clearLayers();\n    var pt = queryPoint();\n    if (!pt) return;\n    L.marker(pt, { icon: L.divIcon({ className: \"pg-pin\", html: \"<span></span>\", iconSize: [18, 18], iconAnchor: [9, 9] }), keyboard: false, interactive: false }).addTo(queryLayer);\n    var r = current === \"nearby\" ? num(values.radius) || 250 : null;\n    if (r) L.circle(pt, { radius: r, color: \"#cf222e\", weight: 1, fillOpacity: 0.04, interactive: false }).addTo(queryLayer);\n  }\n\n  function popup(f) {\n    var p = f.properties || {};\n    var box = el(\"div\", {}, [el(\"b\", {}, [p.name || \"(unnamed)\"]), el(\"br\", {}, []), el(\"small\", {}, [[p.category, f.id].filter(Boolean).join(\" \u00b7 \")])]);\n    return box;\n  }\n\n  function drawResults(json) {\n    if (!map) return;\n    var L = window.L; resultLayer.clearLayers(); markers = {};\n    var feats = json && json.type === \"FeatureCollection\" ? json.features : json && json.type === \"Feature\" ? [json] : [];\n    var bounds = [];\n    feats.forEach(function (f) {\n      var g = f.geometry, p = f.properties || {}, layer;\n      if (!g) return;\n      if (g.type === \"Point\") {\n        var ll = [g.coordinates[1], g.coordinates[0]];\n        layer = L.circleMarker(ll, { radius: 7, color: \"#fff\", weight: 2, fillColor: \"#0b6bcb\", fillOpacity: 0.95 });\n        bounds.push(ll);\n      } else {\n        layer = L.geoJSON(g, { style: { color: \"#0b6bcb\", weight: 2, fillOpacity: 0.12 } });\n        var b = layer.getBounds(); bounds.push(b.getSouthWest(), b.getNorthEast());\n      }\n      layer.bindPopup(popup(f)).bindTooltip(p.name || \"(unnamed)\", { sticky: true });\n      layer.addTo(resultLayer);\n      markers[f.id] = layer;\n    });\n    var pt = queryPoint();\n    if (pt) bounds.push(pt);\n    if (pendingFit && bounds.length) map.fitBounds(bounds, { padding: [30, 30], maxZoom: 17 });\n    pendingFit = true;\n  }\n\n  function syncMap(json) {\n    var show = current !== \"meta\";\n    $(\"pg-map\").hidden = !show;\n    $(\"pg-maphint\").hidden = !show || EP[current].fields.indexOf(\"lat\") < 0;\n    if (!show) return;\n    ensureMap().then(function () {\n      map.invalidateSize();\n      drawQuery();\n      if (json !== undefined) drawResults(json);\n      else if (!resultLayer.getLayers().length) { var pt = queryPoint(); if (pt) map.setView(pt, Math.max(map.getZoom(), 12)); }\n    }, function () { $(\"pg-map\").hidden = true; });\n  }\n\n  function buildTabs() {\n    var tabs = $(\"pg-tabs\");\n    Object.keys(EP).forEach(function (name) {\n      var b = el(\"button\", { type: \"button\", \"data-ep\": name, class: \"pg-tab\" }, [name]);\n      b.onclick = function () { setEndpoint(name); };\n      tabs.appendChild(b);\n    });\n    var ex = $(\"pg-examples\");\n    EXAMPLES.forEach(function (x) {\n      var b = el(\"button\", { type: \"button\", class: \"pg-chip\" }, [x.label]);\n      b.onclick = function () { values = {}; for (var k in x.v) values[k] = x.v[k]; setEndpoint(x.ep); send(); };\n      ex.appendChild(b);\n    });\n  }\n\n  function setEndpoint(name) {\n    current = name;\n    Array.prototype.forEach.call(document.querySelectorAll(\".pg-tab\"), function (b) {\n      b.setAttribute(\"aria-pressed\", b.getAttribute(\"data-ep\") === name ? \"true\" : \"false\");\n    });\n    var form = $(\"pg-fields\");\n    form.textContent = \"\";\n    EP[name].fields.forEach(function (f) {\n      var spec = FIELDS[f], input;\n      if (spec.options) {\n        input = el(\"select\", { id: \"pg-\" + f }, spec.options.map(function (o) { return el(\"option\", { value: o }, [o]); }));\n      } else {\n        input = el(\"input\", { id: \"pg-\" + f, type: \"text\", placeholder: spec.ph, autocomplete: \"off\", spellcheck: \"false\" });\n      }\n      if (values[f] !== undefined) input.value = values[f];\n      input.oninput = input.onchange = function () { values[f] = input.value; showRequest(); if (map && (f === \"lat\" || f === \"lon\" || f === \"radius\")) drawQuery(); };\n      var label = el(\"label\", { \"for\": \"pg-\" + f }, [f]);\n      form.appendChild(el(\"div\", { class: \"pg-field\" }, [label, input]));\n    });\n    $(\"pg-loc\").hidden = EP[name].fields.indexOf(\"lat\") < 0;\n    showRequest();\n    if (map) { resultLayer.clearLayers(); }\n    syncMap();\n  }\n\n  function requestUrl() {\n    var ep = EP[current], path = ep.path, qs = [];\n    ep.fields.forEach(function (f) {\n      var v = (values[f] || \"\").trim();\n      if (f === \"id\") { path = path.replace(\"{id}\", encodeURIComponent(v || \"w94400143\")); return; }\n      if (v !== \"\") qs.push(encodeURIComponent(f) + \"=\" + encodeURIComponent(v));\n    });\n    return path + (qs.length ? \"?\" + qs.join(\"&\") : \"\");\n  }\n\n  function showRequest() {\n    var u = requestUrl();\n    $(\"pg-url\").textContent = location.origin + u;\n    var parts = [];\n    EP[current].fields.forEach(function (f) { var v = (values[f] || \"\").trim(); if (v !== \"\") parts.push(encodeURIComponent(f) + \"=\" + encodeURIComponent(v)); });\n    try { history.replaceState(null, \"\", \"#\" + current + \"|\" + parts.join(\"&\")); } catch (e) {}\n  }\n\n  function osmUrl(id) {\n    var t = { n: \"node\", w: \"way\", r: \"relation\" }[id.charAt(0)];\n    return t ? \"https://www.openstreetmap.org/\" + t + \"/\" + id.slice(1) : null;\n  }\n\n  function renderList(items) {\n    var box = $(\"pg-list\");\n    box.textContent = \"\";\n    if (!items.length) { box.appendChild(el(\"p\", { class: \"pg-empty\" }, [\"No matches.\"])); return; }\n    items.forEach(function (it) {\n      var name = it.name || \"(unnamed)\";\n      var meta = [it.category, it.group && it.group !== it.category ? it.group : null].filter(Boolean).join(\" \u00b7 \");\n      var where = it.address ? [it.address.city, it.address.country].filter(Boolean).join(\", \") : \"\";\n      var dist = typeof it.distance_m === \"number\" ? (it.distance_m >= 1000 ? (it.distance_m / 1000).toFixed(1) + \" km\" : it.distance_m + \" m\") : \"\";\n      var url = osmUrl(it.id);\n      var title = url ? el(\"a\", { href: url, target: \"_blank\", rel: \"noopener\" }, [name]) : el(\"span\", {}, [name]);\n      box.appendChild(el(\"div\", { class: \"pg-item\" }, [\n        el(\"div\", { class: \"pg-name\" }, [title, el(\"code\", {}, [it.id])]),\n        el(\"div\", { class: \"pg-sub\" }, [[meta, where].filter(Boolean).join(\" \u2014 \")]),\n        el(\"div\", { class: \"pg-dist\" }, [dist])\n      ]));\n    });\n  }\n\n  function flatten(json) {\n    if (json && Array.isArray(json.features)) return json.features.map(function (f) { var o = {}; for (var k in f.properties) o[k] = f.properties[k]; o.id = f.id; return o; });\n    if (json && Array.isArray(json.places)) return json.places;\n    if (json && json.type === \"Feature\") { var o = {}; for (var k in json.properties) o[k] = json.properties[k]; o.id = json.id; return [o]; }\n    if (json && json.place && typeof json.place === \"object\") return [json.place];\n    return null;\n  }\n\n  function showTab(which) {\n    $(\"pg-list\").hidden = which !== \"list\";\n    $(\"pg-raw\").hidden = which !== \"raw\";\n    $(\"pg-t-list\").setAttribute(\"aria-pressed\", which === \"list\");\n    $(\"pg-t-raw\").setAttribute(\"aria-pressed\", which === \"raw\");\n  }\n\n  function send() {\n    var u = requestUrl();\n    showRequest();\n    var status = $(\"pg-status\");\n    status.textContent = \"Loading\u2026\";\n    status.className = \"pg-status\";\n    var t0 = performance.now();\n    fetch(u).then(function (res) {\n      return res.text().then(function (text) { return { res: res, text: text }; });\n    }).then(function (r) {\n      var ms = Math.round(performance.now() - t0);\n      status.textContent = r.res.status + \" \" + (r.res.statusText || \"\") + \" \u00b7 \" + ms + \" ms \u00b7 \" + (r.text.length / 1024).toFixed(1) + \" KB\";\n      status.className = \"pg-status \" + (r.res.ok ? \"ok\" : \"bad\");\n      var json = null;\n      try { json = JSON.parse(r.text); } catch (e) {}\n      lastText = json ? JSON.stringify(json, null, 2) : r.text;\n      $(\"pg-raw\").textContent = lastText;\n      var items = flatten(json);\n      $(\"pg-t-list\").hidden = !items;\n      if (items) { renderList(items); showTab(\"list\"); }\n      else {\n        if (json && json.error) { $(\"pg-list\").textContent = \"\"; }\n        showTab(\"raw\");\n      }\n      $(\"pg-out\").hidden = false;\n      syncMap(json || null);\n    }).catch(function (err) {\n      status.textContent = \"Request failed: \" + err.message;\n      status.className = \"pg-status bad\";\n      $(\"pg-out\").hidden = false;\n    });\n  }\n\n  function init() {\n    buildTabs();\n    var h = location.hash.slice(1);\n    var m = /^(search|nearby|containing|place|meta)\\|(.*)$/.exec(h);\n    if (m) {\n      m[2].split(\"&\").forEach(function (kv) {\n        if (!kv) return;\n        var i = kv.indexOf(\"=\"); if (i < 0) return;\n        values[decodeURIComponent(kv.slice(0, i))] = decodeURIComponent(kv.slice(i + 1));\n      });\n      setEndpoint(m[1]);\n      send();\n    } else {\n      values = { q: \"starbucks\", lat: \"41.8827\", lon: \"-87.6233\", limit: \"5\" };\n      setEndpoint(\"search\");\n    }\n    $(\"pg-send\").onclick = send;\n    $(\"pg-fields\").onkeydown = function (e) { if (e.key === \"Enter\") send(); };\n    $(\"pg-t-list\").onclick = function () { showTab(\"list\"); };\n    $(\"pg-t-raw\").onclick = function () { showTab(\"raw\"); };\n    $(\"pg-copy\").onclick = function () {\n      var curl = \"curl '\" + location.origin + requestUrl() + \"'\";\n      if (navigator.clipboard) navigator.clipboard.writeText(curl).then(function () { $(\"pg-copy\").textContent = \"Copied\"; setTimeout(function () { $(\"pg-copy\").textContent = \"Copy curl\"; }, 1200); });\n    };\n    $(\"pg-loc\").onclick = function () {\n      if (!navigator.geolocation) { alert(\"Geolocation is not available in this browser.\"); return; }\n      navigator.geolocation.getCurrentPosition(function (p) {\n        values.lat = p.coords.latitude.toFixed(5); values.lon = p.coords.longitude.toFixed(5);\n        setEndpoint(current);\n        if (map) map.setView([p.coords.latitude, p.coords.longitude], 15);\n      }, function (e) { alert(\"Could not get your location: \" + e.message); });\n    };\n  }\n  init();\n})();\n";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");

export function docsHtml(origin: string): string {
  const base = `${origin}/v1`;
  const ex = `${base}/places/nearby?lat=43.7384&lon=7.4246&radius=500&q=casino&limit=3`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>osm-places API</title>
<style>
:root{color-scheme:light dark;--fg:#1c1c1e;--bg:#fff;--mut:#666;--line:#ddd;--code:#f4f4f5;--acc:#0b6bcb}
@media(prefers-color-scheme:dark){:root{--fg:#e8e8ea;--bg:#161618;--mut:#999;--line:#333;--code:#232326;--acc:#6cb2ff}}
body{font:16px/1.55 system-ui,sans-serif;color:var(--fg);background:var(--bg);margin:0}
main{max-width:50rem;margin:0 auto;padding:2rem 1.25rem 4rem}
h1{margin:0 0 .25rem}h2{margin:2.5rem 0 .5rem;padding-top:1rem;border-top:1px solid var(--line)}h3{margin:1.5rem 0 .25rem}
a{color:var(--acc)}p.lead{color:var(--mut);margin-top:0}p.repo{margin:.25rem 0 0;font-size:15px}
code,pre{font:13px/1.45 ui-monospace,Menlo,monospace;background:var(--code);border-radius:4px}
code{padding:.1em .35em}pre{padding:.8rem 1rem;overflow:auto}pre code{padding:0;background:none}
table{border-collapse:collapse;width:100%;margin:.5rem 0}th,td{text-align:left;vertical-align:top;padding:.4rem .6rem;border-bottom:1px solid var(--line)}th{color:var(--mut);font-weight:600}
.get{font-weight:700;color:#1a7f37}
.pg{border:1px solid var(--line);border-radius:8px;padding:1rem;margin:1rem 0}
.pg-bar{display:flex;gap:.4rem;flex-wrap:wrap;margin-bottom:.75rem}
.pg button{font:inherit;font-size:14px;cursor:pointer;border:1px solid var(--line);background:var(--bg);color:var(--fg);border-radius:6px;padding:.3rem .7rem}
.pg button:hover{border-color:var(--acc)}
.pg-tab[aria-pressed=true],.pg-sw[aria-pressed=true]{background:var(--acc);border-color:var(--acc);color:#fff}
.pg-chip{border-radius:999px!important;font-size:13px!important}
#pg-fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(11rem,1fr));gap:.6rem;margin:.75rem 0}
.pg-field{display:flex;flex-direction:column;gap:.15rem}.pg-field label{font:12px ui-monospace,Menlo,monospace;color:var(--mut)}
.pg-field input,.pg-field select{font:inherit;font-size:14px;padding:.35rem .5rem;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--fg)}
#pg-send{background:var(--acc);border-color:var(--acc);color:#fff;font-weight:600}
.pg-url{display:block;margin:.75rem 0 .25rem;word-break:break-all;padding:.5rem .7rem}
.pg-status{font:13px ui-monospace,Menlo,monospace;color:var(--mut);margin:.5rem 0}.pg-status.ok{color:#1a7f37}.pg-status.bad{color:#cf222e}
.pg-item{display:grid;grid-template-columns:1fr auto;gap:0 1rem;padding:.45rem 0;border-bottom:1px solid var(--line)}
.pg-name{font-weight:600}.pg-name code{margin-left:.5rem;font-weight:400;font-size:11px;color:var(--mut)}
.pg-sub{color:var(--mut);font-size:14px}.pg-dist{grid-row:1/3;grid-column:2;align-self:center;font:13px ui-monospace,Menlo,monospace}
#pg-raw{max-height:26rem;overflow:auto}.pg-empty{color:var(--mut)}
#pg-map{height:22rem;margin:.75rem 0;border:1px solid var(--line);border-radius:8px;z-index:0}#pg-map[hidden]{display:none}
.pg-pin span{display:block;width:14px;height:14px;border:2px solid #fff;border-radius:50%;background:#cf222e;box-shadow:0 0 0 1px #cf222e}
.pg-maphint{font-size:13px;color:var(--mut);margin:.25rem 0 0}

</style></head><body><main>
<h1>osm-places API</h1>
<p class="lead">Places and points of interest from OpenStreetMap for the whole planet. Read-only GeoJSON over HTTPS. Base URL: <code>${esc(base)}</code></p>
<p class="repo"><a href="${REPO_URL}">Source code on GitHub</a> &middot; <a href="${REPO_URL}/issues">Report a bug or request a feature</a> &middot; <a href="${REPO_URL}/pulls">Pull requests welcome</a></p>

<h2 id="try">Try it</h2>
<div class="pg">
  <div class="pg-bar" id="pg-tabs" role="group" aria-label="Endpoint"></div>
  <div class="pg-bar" id="pg-examples" role="group" aria-label="Examples"></div>
  <div id="pg-fields"></div>
  <div class="pg-bar">
    <button type="button" id="pg-send">Send</button>
    <button type="button" id="pg-loc">Use my location</button>
    <button type="button" id="pg-copy">Copy curl</button>
  </div>
  <code class="pg-url" id="pg-url"></code>
  <div class="pg-status" id="pg-status">Pick an example or press Send.</div>
  <div id="pg-map" role="application" aria-label="Map of the results. Click to set lat and lon." hidden></div>
  <p class="pg-maphint" id="pg-maphint" hidden>Click the map to set <code>lat</code> and <code>lon</code>.</p>
  <div id="pg-out" hidden>
    <div class="pg-bar">
      <button type="button" class="pg-sw" id="pg-t-list" aria-pressed="true">Results</button>
      <button type="button" class="pg-sw" id="pg-t-raw" aria-pressed="false">JSON</button>
    </div>
    <div id="pg-list"></div>
    <pre id="pg-raw" hidden></pre>
  </div>
</div>

<h2>Quick start</h2>
<pre><code>curl '${esc(ex)}'</code></pre>
<p>Every response includes the dataset <code>version</code>. Machine-readable spec: <a href="/openapi.json">/openapi.json</a>.</p>

<h2>Endpoints</h2>

<h3><span class="get">GET</span> /v1/places/nearby</h3>
<p>Places within a radius of a point, sorted by text-match quality (when <code>q</code> is given), then by distance. Campus-class areas whose outline is within the radius (the airport you are standing in or beside) are included even if their center is farther away. Their <code>distance_m</code> is the distance to the nearest edge of the outline, <code>0</code> inside it, and they honor <code>q</code> and <code>category</code> like any other result.</p>
<table>
<tr><th>Parameter</th><th>Description</th></tr>
<tr><td><code>lat</code>, <code>lon</code></td><td><b>Required.</b> WGS84 degrees.</td></tr>
<tr><td><code>radius</code></td><td>Meters, 1&ndash;${NEARBY_MAX_RADIUS}. Default ${NEARBY_DEFAULT_RADIUS}.</td></tr>
<tr><td><code>limit</code></td><td>1&ndash;${NEARBY_MAX_LIMIT}. Default ${NEARBY_DEFAULT_LIMIT}.</td></tr>
<tr><td><code>q</code></td><td>Text filter. Case- and accent-insensitive. Matches the name in any language, alternate names and brand.</td></tr>
<tr><td><code>category</code></td><td>Comma-separated categories and/or groups, e.g. <code>cafe,lodging</code>.</td></tr>
</table>
<pre><code>{
  "type": "FeatureCollection",
  "version": "planet",
  "features": [
    {
      "type": "Feature",
      "id": "n4416197079",
      "geometry": { "type": "Point", "coordinates": [7.4276, 43.7396] },
      "properties": {
        "name": "Casino de Monte Carlo",
        "category": "casino",
        "group": "nightlife",
        "osm_tag": "amenity=casino",
        "address": { "city": "Monaco", "country": "MC" },
        "tags": { "amenity": "casino" },
        "distance_m": 288
      }
    }
  ]
}</code></pre>

<h3><span class="get">GET</span> /v1/places/search</h3>
<p>Search by name, anywhere in the world, with an optional location preference. A place matches when every word of <code>q</code> appears in its name, brand, alternate name or a localized name; the last word may be unfinished (<code>albert heij</code> finds Albert Heijn). Matching ignores case and accents, and Chinese, Japanese and kana names match by character pairs.</p>
<table>
<tr><th>Parameter</th><th>Description</th></tr>
<tr><td><code>q</code></td><td><b>Required.</b> Words to find. End with a space to mark the last word as complete (<code>tart </code> doesn't match Tartine). Words shorter than 2 characters are ignored for lookup.</td></tr>
<tr><td><code>lat</code>, <code>lon</code></td><td>Optional, together. Prefer matches near this point (see below).</td></tr>
<tr><td><code>limit</code></td><td>1&ndash;${SEARCH_MAX_LIMIT}. Default ${SEARCH_DEFAULT_LIMIT}.</td></tr>
<tr><td><code>category</code></td><td>As for <code>/nearby</code>.</td></tr>
</table>
<p><b>Location preference.</b> With <code>lat</code> and <code>lon</code>, the search looks near you first (about 2 km), then widens to 10 km, 50 km, 250 km, 1,500 km and finally the whole world, stopping as soon as it has <code>limit</code> matches. Results are ordered by how well the name matches (exact, then prefix, then contains), then by distance, and each carries <code>distance_m</code>. So "Starbucks" in Chicago returns the closest ones, while "Eiffel Tower" from Chicago still finds Paris.</p>
<p>Without a location, rare names work well, but for common names (<code>starbucks</code>) you get an arbitrary sample of the matches, so pass a location when you have one. Very short unfinished words (two or three letters) are matched against a limited set of the most widespread completions.</p>
<pre><code>curl '${esc(base)}/places/search?q=albert%20heij&amp;lat=52.3676&amp;lon=4.9041&amp;limit=5'</code></pre>

<h3><span class="get">GET</span> /v1/places/containing</h3>
<p>Campus-class areas whose outline contains a point: airports, universities and colleges, hospitals, malls, stadiums, theme parks, golf courses and nature reserves that are at least 300 m across, smallest first. Each feature's geometry is the outline. Use it to learn which campus a location is in, which <code>/nearby</code> can't tell you, because an area is only found near its representative point. Parameters: <code>lat</code> and <code>lon</code>, both required. Returns an empty collection when the point is in none.</p>
<pre><code>curl '${esc(base)}/places/containing?lat=52.3086&amp;lon=4.7639'</code></pre>

<h3><span class="get">GET</span> /v1/places/{id}</h3>
<p>One place by OSM id: <code>n123</code> (node), <code>w456</code> (way) or <code>r789</code> (relation). Returns a GeoJSON <code>Feature</code> (with <code>version</code>), or 404 if the object isn't a place in this dataset version.</p>
<pre><code>curl '${esc(base)}/places/w94400143'</code></pre>

<h3><span class="get">GET</span> /v1/meta</h3>
<p>Dataset <code>version</code>, <code>built_at</code>, <code>source_timestamp</code> (the OSM snapshot), place and tile counts, bounds and attribution.</p>

<h3><span class="get">GET</span> /healthz</h3>
<p>Returns <code>{"ok":true}</code>.</p>

<h2 id="place">The place object</h2>
<p>A place is a GeoJSON <code>Feature</code>. The feature itself carries identity and location; everything else is in <code>properties</code>. Optional fields are left out, never <code>null</code>, so a missing key means &ldquo;not mapped&rdquo;.</p>

<h3>On the feature</h3>
<table>
<tr><th>Field</th><th>Description</th></tr>
<tr><td><code>id</code></td><td>OSM reference: <code>n</code> (node), <code>w</code> (way) or <code>r</code> (relation) plus the OSM id, e.g. <code>w94400143</code>. Stable across data updates unless the object is deleted or remapped; see <a href="#checkins">Storing check-ins</a>.</td></tr>
<tr><td><code>geometry</code></td><td>A <code>Point</code> (<code>[lon, lat]</code>, longitude first) at the node itself, or for areas a point guaranteed to be inside them. Campus-class areas (see Outlines below) get their outline here instead, as a <code>Polygon</code> or <code>MultiPolygon</code>.</td></tr>
<tr><td><code>bbox</code></td><td><code>[west, south, east, north]</code>. Only for places mapped as areas.</td></tr>
</table>

<h3>In <code>properties</code></h3>
<table>
<tr><th>Field</th><th>Description</th></tr>
<tr><td colspan="2"><b>Always present</b></td></tr>
<tr><td><code>name</code></td><td>The <code>name</code> tag, falling back to <code>brand</code>. Places with neither are not included.</td></tr>
<tr><td><code>category</code></td><td>Fine-grained type, e.g. <code>cafe</code>, <code>museum</code>, <code>airport</code>.</td></tr>
<tr><td><code>group</code></td><td>Coarse type, e.g. <code>food_drink</code>. One of: ${GROUPS.map((g) => `<code>${g}</code>`).join(", ")}.</td></tr>
<tr><td><code>osm_tag</code></td><td>The OSM tag the category came from, e.g. <code>amenity=cafe</code>.</td></tr>
<tr><td><code>tags</code></td><td>The raw OSM tags, minus <code>name:*</code>, <code>addr:*</code> and editor notes (<code>source</code>, <code>note</code>, <code>fixme</code>). The other fields are derived from these; use them for anything not covered here.</td></tr>
<tr><td colspan="2"><b>Names</b></td></tr>
<tr><td><code>names</code></td><td>Localized names by language code, from <code>name:xx</code> tags: <code>{"de": "&hellip;", "zh-Hans": "&hellip;"}</code>. All of them are searchable.</td></tr>
<tr><td><code>alt_names</code></td><td>Other names people may search by: <code>alt_name</code>, <code>short_name</code>, <code>old_name</code>, <code>official_name</code>.</td></tr>
<tr><td colspan="2"><b>Contact and details, when mapped</b></td></tr>
<tr><td><code>address</code></td><td>An object with any of <code>housenumber</code>, <code>street</code>, <code>unit</code>, <code>place</code>, <code>suburb</code>, <code>city</code>, <code>district</code>, <code>state</code>, <code>province</code>, <code>postcode</code>, <code>country</code> (ISO code), <code>full</code>. Built from <code>addr:*</code> tags; the parts are as mapped, not geocoded.</td></tr>
<tr><td><code>phone</code>, <code>website</code>, <code>email</code></td><td>As mapped.</td></tr>
<tr><td><code>opening_hours</code></td><td>OSM <a href="https://wiki.openstreetmap.org/wiki/Key:opening_hours">opening_hours</a> syntax, e.g. <code>Mo-Fr 08:00-17:00</code>. Not parsed or checked against the current time.</td></tr>
<tr><td><code>cuisine</code></td><td>List of cuisines, e.g. <code>["italian", "pizza"]</code>.</td></tr>
<tr><td colspan="2"><b>Links to other data</b></td></tr>
<tr><td><code>wikidata</code>, <code>wikipedia</code></td><td>Wikidata item (<code>Q1779905</code>) and Wikipedia article (<code>fr:Casino de Monte-Carlo</code>).</td></tr>
<tr><td><code>brand</code>, <code>brand_wikidata</code></td><td>The chain, and its Wikidata item.</td></tr>
<tr><td><code>importance</code></td><td>0.01 to 1: how widely the place is covered on Wikipedia (the number of articles about its Wikidata item, log-scaled; half that when only its brand has one). Only places linked to Wikidata have it, a minority of places. Ranks <code>/search</code> results when you give no location.</td></tr>
<tr><td colspan="2"><b>Campus areas</b></td></tr>
<tr><td><code>center</code></td><td><code>[lon, lat]</code>: the representative point. Only when <code>geometry</code> is an outline, since the geometry then no longer says where the place &ldquo;is&rdquo;.</td></tr>
<tr><td><code>within</code></td><td>The campus areas this place lies inside, smallest first: <code>[{"id", "name", "category"}]</code>. A cafe on a campus lists the university, then the nature reserve around it. Absent when there are none. Fetch the parent with <code>/places/{id}</code>.</td></tr>
<tr><td colspan="2"><b>Query-specific</b></td></tr>
<tr><td><code>distance_m</code></td><td>Only in <code>/nearby</code>: meters from the query point, rounded. For campus areas it is the distance to the nearest edge of the outline, and <code>0</code> means the point is inside.</td></tr>
</table>
<p><b>Outlines.</b> Airports, universities and colleges, hospitals, malls, stadiums, theme parks, golf courses and nature reserves that are at least 300 m across come with their outline as the feature's geometry, simplified to a few meters and capped at 400 vertices. Smaller or other areas have a point and a <code>bbox</code> only.</p>

<h3>Example</h3>
<pre><code>{
  "type": "Feature",
  "id": "n4416197079",
  "geometry": { "type": "Point", "coordinates": [7.428023, 43.7391605] },
  "properties": {
    "name": "Casino de Monte Carlo",
    "category": "casino",
    "group": "nightlife",
    "osm_tag": "amenity=casino",
    "names": { "de": "Casino Monte Carlo", "en": "Monte-Carlo Casino and Opera House", "zh": "蒙特卡洛大赌场" },
    "address": { "street": "Place du Casino", "postcode": "98000", "city": "Monaco", "country": "MC" },
    "phone": "+377 98 06 21 21",
    "website": "https://www.casinomontecarlo.com/",
    "opening_hours": "14:00-04:00",
    "wikidata": "Q1779905",
    "wikipedia": "fr:Casino de Monte-Carlo",
    "importance": 0.63,
    "tags": { "amenity": "casino", "tourism": "attraction", "wheelchair": "limited", "...": "..." }
  }
}</code></pre>
<p>An airport, for comparison: <code>geometry</code> is a <code>Polygon</code>, <code>bbox</code> is set, and <code>properties.center</code> holds its representative point.</p>

<h2 id="geojson">Response format</h2>
<p>Every place endpoint returns GeoJSON (<code>application/geo+json</code>): a <code>FeatureCollection</code> with a top-level <code>version</code>, or for <code>/places/{id}</code> a single <code>Feature</code> with <code>version</code>. Each feature has the OSM id as its <code>id</code> and every other place field in <code>properties</code>. The geometry is a <code>Point</code> (<code>[lon, lat]</code>) for most places, and the outline (<code>Polygon</code> or <code>MultiPolygon</code>) for campus-class areas; areas also have a <code>bbox</code>, and outlined ones a <code>center</code> property with the representative point.</p>

<h2>Errors</h2>
<p>Errors are JSON, <code>{"error": "message"}</code>. <code>400</code> for invalid parameters, <code>404</code> for an unknown id or route, <code>405</code> for non-GET methods, <code>401</code> for a missing or wrong bearer token (only when the deployment requires one, or you sent one), <code>429</code> when you are over your request budget, <code>503</code> if no dataset is published.</p>

<h2 id="limits">Limits</h2>
<p>Requests are budgeted per client (by IP address) per minute, weighted by cost: a lookup by id counts 1, <code>/nearby</code> 2, <code>/search</code> with a location 5 and without one 8. Over budget you get <code>429</code> with a <code>Retry-After</code> header (seconds); wait that long, then retry. Budgets are counted per Cloudflare location, so they are approximate. Identical requests are cheap for us, so cache what you can and don't poll.</p>
<p>Input limits: <code>q</code> up to 100 characters and 8 terms (Chinese and Japanese count each pair of characters as a term), up to 20 <code>category</code> values, <code>limit</code> up to 100, <code>radius</code> up to 2000 m.</p>
<p>Heavy or scheduled use: ask for an API key and send it as <code>Authorization: Bearer &lt;key&gt;</code> for a larger budget. A wrong key is a <code>401</code>, never silently anonymous. Please send a descriptive <code>User-Agent</code> from scripts.</p>

<h2 id="checkins">Storing check-ins</h2>
<p>OSM ids aren't perfectly stable: a node may be redrawn as a building, and the data is replaced by periodic full re-imports. Store the <code>version</code> with each check-in, plus the place's <code>id</code>, <code>name</code>, <code>lat</code> and <code>lon</code> at that time. If a later lookup returns 404, re-match with <code>/nearby?q=&lt;old name&gt;</code> around the saved coordinates.</p>

<h2>Caching and CORS</h2>
<p>Responses are cacheable for 5 minutes (<code>/meta</code>: 1 minute). CORS is enabled only for origins configured on the deployment.</p>

<h2 id="source">Source code and feedback</h2>
<p>This API is open source: <a href="${REPO_URL}">github.com/iandees/osm-places</a>. Read the code, <a href="${REPO_URL}/issues">file an issue</a> for a bug, a wrong or missing place, or a feature you need, or send a pull request. The code is MIT licensed.</p>

<h2>License</h2>
<p>Data &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>, <a href="https://opendatacommons.org/licenses/odbl/1-0/">ODbL 1.0</a>. Attribute OpenStreetMap wherever you display this data.</p>
</main><script>${PLAYGROUND_JS}</script></body></html>`;
}
