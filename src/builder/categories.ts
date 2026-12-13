/**
 * Which OSM features become places, and how they are categorized.
 *
 * Keys are checked in PRIORITY order; the first key whose value is not excluded decides the category.
 * The osmium pre-filter (osmiumFilterExpressions) is derived from this same table so the two stay in sync.
 * Edit freely: the only contract is { category, group } strings.
 */

export interface Classification {
  category: string;
  group: string;
  osm_tag: string;
}

interface KeyRule {
  key: string;
  /** Group used when a value has no explicit entry. Omit to only accept listed values. */
  defaultGroup?: string;
  /** value -> group, or value -> [category, group] to rename the category. */
  values?: Record<string, string | [string, string]>;
  /** Values never turned into places, even when named. */
  exclude?: string[];
  /** Custom acceptance check on the whole tag set. */
  accept?: (value: string, tags: Record<string, string>) => boolean;
}

const g = (group: string, values: string[]) => Object.fromEntries(values.map((v) => [v, group]));

const RULES: KeyRule[] = [
  {
    key: "amenity",
    defaultGroup: "other",
    values: {
      ...g("food_drink", ["restaurant", "cafe", "fast_food", "bar", "pub", "biergarten", "ice_cream", "food_court"]),
      ...g("nightlife", ["nightclub", "casino", "stripclub", "hookah_lounge", "gambling"]),
      ...g("education", [
        "school", "university", "college", "kindergarten", "language_school", "music_school",
        "driving_school", "prep_school", "research_institute", "training", "dancing_school",
      ]),
      ...g("health", ["hospital", "clinic", "doctors", "dentist", "pharmacy", "veterinary", "nursing_home"]),
      ...g("culture", [
        "theatre", "cinema", "arts_centre", "library", "planetarium", "studio", "events_venue",
        "conference_centre", "exhibition_centre", "concert_hall", "public_bookcase",
      ]),
      ...g("community", ["community_centre", "social_centre", "social_facility", "childcare", "youth_centre", "coworking_space"]),
      ...g("civic", [
        "townhall", "courthouse", "police", "fire_station", "post_office", "embassy", "prison",
        "public_building", "ranger_station", "marketplace",
      ]),
      ...g("religion", ["place_of_worship", "monastery", "grave_yard"]),
      ...g("finance", ["bank", "bureau_de_change", "money_transfer"]),
      ...g("transport", ["bus_station", "ferry_terminal", "car_rental", "bicycle_rental", "boat_rental", "car_sharing", "fuel"]),
      ...g("services", ["car_wash", "internet_cafe", "animal_boarding", "animal_shelter", "crematorium", "funeral_hall"]),
      ...g("landmark", ["fountain", "clock_tower"]),
    },
    exclude: [
      "bench", "waste_basket", "waste_disposal", "recycling", "vending_machine", "parking", "parking_space",
      "parking_entrance", "bicycle_parking", "motorcycle_parking", "post_box", "telephone", "drinking_water",
      "toilets", "shelter", "atm", "clock", "hunting_stand", "grit_bin", "water_point", "charging_station",
      "loading_dock", "letter_box", "parcel_locker", "taxi", "bbq", "give_box", "compressed_air",
      "vacuum_cleaner", "payment_terminal", "ticket_validator", "smoking_area", "dog_toilet", "feeding_place",
      "lounger", "photo_booth", "watering_place", "bicycle_repair_station", "sanitary_dump_station",
      "device_charging_station", "locker", "mailroom", "table", "trolley_bay", "emergency_phone", "yes",
      "waste_transfer_station", "kneipp_water_cure", "baby_hatch", "bus_stop", "garbage_can", "reception_desk",
    ],
  },
  { key: "shop", defaultGroup: "shopping", exclude: ["vacant", "no", "disused"] },
  {
    key: "tourism",
    values: {
      ...g("lodging", [
        "hotel", "motel", "hostel", "guest_house", "apartment", "camp_site", "caravan_site", "chalet",
        "alpine_hut", "wilderness_hut",
      ]),
      ...g("culture", ["museum", "gallery", "artwork"]),
      ...g("attraction", ["attraction", "viewpoint", "theme_park", "zoo", "aquarium", "picnic_site"]),
      information: ["visitor_center", "attraction"],
    },
    accept: (value, tags) => value !== "information" || tags.information === "office",
  },
  {
    key: "leisure",
    defaultGroup: "sports_recreation",
    values: {
      ...g("outdoors", ["park", "garden", "nature_reserve", "dog_park", "common", "recreation_ground", "beach_resort"]),
      ...g("nightlife", ["adult_gaming_centre", "dance"]),
    },
    exclude: [
      "picnic_table", "firepit", "slipway", "outdoor_seating", "bleachers", "fitness_station", "bird_hide",
      "schoolyard", "yes", "swimming_area", "sunbathing", "fishing", "hackerspace_disused",
    ],
  },
  {
    key: "historic",
    defaultGroup: "landmark",
    exclude: ["boundary_stone", "milestone", "yes", "district", "wayside_cross", "wayside_shrine", "citywalls"],
  },
  { key: "office", defaultGroup: "work", exclude: ["vacant", "no"] },
  { key: "craft", defaultGroup: "services", exclude: ["no"] },
  { key: "healthcare", defaultGroup: "health", exclude: ["no", "yes"] },
  { key: "club", defaultGroup: "community", exclude: ["no"] },
  { key: "railway", values: { station: "transport", halt: "transport", tram_stop: "transport" } },
  { key: "public_transport", values: { station: "transport" } },
  { key: "aeroway", values: { aerodrome: ["airport", "transport"], terminal: ["airport_terminal", "transport"] } },
  { key: "aerialway", values: { station: ["aerialway_station", "transport"] } },
  {
    key: "natural",
    values: g("nature", [
      "peak", "volcano", "beach", "cave_entrance", "spring", "hot_spring", "glacier", "arch", "bay", "cape",
      "saddle", "rock", "stone",
    ]),
  },
  { key: "waterway", values: { waterfall: "nature" } },
  {
    key: "man_made",
    values: g("landmark", ["lighthouse", "pier", "windmill", "observatory", "watermill", "obelisk"]),
  },
  { key: "boundary", values: { national_park: "outdoors" } },
  {
    key: "place",
    values: g("place", [
      "city", "town", "village", "hamlet", "suburb", "neighbourhood", "quarter", "borough", "island", "islet",
      "square", "locality",
    ]),
  },
];

const compiled = RULES.map((r) => ({ ...r, excludeSet: new Set(r.exclude ?? []) }));

export function classify(tags: Record<string, string>): Classification | null {
  for (const rule of compiled) {
    const raw = tags[rule.key];
    if (!raw) continue;
    // Multi-valued tags ("cafe;bar"): the first value decides.
    const value = raw.split(";")[0].trim();
    if (!value || rule.excludeSet.has(value)) continue;
    if (rule.accept && !rule.accept(value, tags)) continue;
    const entry = rule.values?.[value];
    let category: string;
    let group: string;
    if (Array.isArray(entry)) [category, group] = entry;
    else if (typeof entry === "string") [category, group] = [value, entry];
    else if (rule.defaultGroup) [category, group] = [value === "yes" ? rule.key : value, rule.defaultGroup];
    else continue;
    return { category, group, osm_tag: `${rule.key}=${value}` };
  }
  return null;
}

/** Expressions for `osmium tags-filter` that keep a superset of what classify() can accept. */
export function osmiumFilterExpressions(): string[] {
  return RULES.map((r) =>
    r.defaultGroup ? `nwr/${r.key}` : `nwr/${r.key}=${Object.keys(r.values ?? {}).join(",")}`,
  );
}

/**
 * Categories whose areas are kept as outlines (Place.shape) and indexed for point-in-area lookups, when they
 * are at least 300 m across. These are places people are "in" rather than "at".
 */
export const CAMPUS_CATEGORIES: ReadonlySet<string> = new Set([
  "airport",
  "university",
  "college",
  "hospital",
  "mall",
  "stadium",
  "theme_park",
  "golf_course",
  "nature_reserve",
]);
