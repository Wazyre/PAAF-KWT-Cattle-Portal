// Sites as the farmer thinks of them: one physical place, possibly holding several animal types.
//
// The API and the database store animal type -> locations, so a place with three animal types is three rows.
// Sahel asks for the herders (numTenders) once per place, not once per animal type, so those three rows describe
// ONE set of herders. Summing numTenders over the rows would count them up to three times.
// This groups the rows back into places. A place's herders are the LARGEST value among its rows, which is right
// whether Sahel repeats the figure on every row or puts it on one row and zero on the others.
// Nothing here is stored: the rows stay exactly as they were sent.

export interface SiteRow {
  gatheringPoint: string;
  latitude: number;
  longitude: number;
  numTenders: number;
}

export interface SiteGroup {
  animalType: string;
  locations: SiteRow[];
}

/**
 * How the herder figures of a shared place relate:
 * - single: the place has one row, nothing to compare
 * - repeated: every row carries the same figure (Sahel repeats the place's figure on each animal type)
 * - one-row: one row carries a figure, the others are 0
 * - different: rows carry different non-zero figures (e.g. entered by hand in the portal, which asks per animal type)
 */
export type HerderPattern = "single" | "repeated" | "one-row" | "different";

export interface Site {
  key: string;
  gatheringPoint: string;
  latitude: number;
  longitude: number;
  animalTypes: string[];
  rows: number;
  herders: number;
  pattern: HerderPattern;
}

// Same gathering point and same coordinates (to about 0.1 m, so the same link always matches itself) = same place.
export function siteKey(loc: Pick<SiteRow, "gatheringPoint" | "latitude" | "longitude">): string {
  return `${loc.gatheringPoint}|${loc.latitude.toFixed(6)}|${loc.longitude.toFixed(6)}`;
}

function patternOf(values: number[]): HerderPattern {
  if (values.length < 2) return "single";
  if (values.every((v) => v === values[0])) return "repeated";
  if (values.filter((v) => v !== 0).length === 1) return "one-row";
  return "different";
}

// The distinct places of a declaration, in the order they first appear.
export function buildSites(groups: SiteGroup[]): Site[] {
  const byKey = new Map<string, { site: Site; values: number[] }>();
  for (const g of groups) {
    for (const l of g.locations) {
      const key = siteKey(l);
      let entry = byKey.get(key);
      if (!entry) {
        entry = {
          site: { key, gatheringPoint: l.gatheringPoint, latitude: l.latitude, longitude: l.longitude, animalTypes: [], rows: 0, herders: 0, pattern: "single" },
          values: []
        };
        byKey.set(key, entry);
      }
      if (!entry.site.animalTypes.includes(g.animalType)) entry.site.animalTypes.push(g.animalType);
      entry.site.rows += 1;
      entry.values.push(l.numTenders);
    }
  }
  return [...byKey.values()].map(({ site, values }) => ({
    ...site,
    herders: Math.max(...values),
    pattern: patternOf(values)
  }));
}

// Herders of the whole declaration, each place counted once.
export function totalHerders(sites: Site[]): number {
  return sites.reduce((sum, s) => sum + s.herders, 0);
}
