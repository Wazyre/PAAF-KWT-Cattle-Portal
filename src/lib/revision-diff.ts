// What changed between two versions of a declaration. Stored in DeclarationRevision.changes when a farmer (or Sahel, which
// makes the farmer retype everything) submits again, so a reviewer sees the difference instead of comparing two full copies.

export interface DiffLocation {
  gatheringPoint: string;
  latitude: number;
  longitude: number;
  locationLink: string;
  chippedCount: number;
  males: number;
  females: number;
  numTenders: number;
}

export interface DiffInput {
  mobile: string;
  mobile2: string | null;
  groups: Array<{ animalType: string; locations: DiffLocation[] }>;
}

export type Change<T> = { from: T; to: T };
export type LocationFieldChanges = Partial<{ [K in keyof DiffLocation]: Change<DiffLocation[K]> }>;

export type LocationChange =
  | { status: "added"; to: DiffLocation }
  | { status: "removed"; from: DiffLocation }
  | { status: "changed"; at: { latitude: number; longitude: number }; fields: LocationFieldChanges };

export type GroupChange =
  | { animalType: string; status: "added"; locations: DiffLocation[] }
  | { animalType: string; status: "removed"; locations: DiffLocation[] }
  | { animalType: string; status: "changed"; locations: LocationChange[] };

export interface DeclarationChanges {
  mobile?: Change<string>;
  mobile2?: Change<string | null>;
  groups: GroupChange[];
}

const LOCATION_FIELDS: Array<keyof DiffLocation> = ["gatheringPoint", "latitude", "longitude", "locationLink", "chippedCount", "males", "females", "numTenders"];

const siteKey = (l: DiffLocation) => `${l.latitude.toFixed(6)},${l.longitude.toFixed(6)}`;

function fieldChanges(a: DiffLocation, b: DiffLocation): LocationFieldChanges {
  const out: Record<string, Change<unknown>> = {};
  for (const f of LOCATION_FIELDS) if (a[f] !== b[f]) out[f] = { from: a[f], to: b[f] };
  return out as LocationFieldChanges;
}

/** Sites of one animal type: same coordinates = same site, then the leftovers are paired in order (a moved site), the rest are removed or added. */
function diffLocations(before: DiffLocation[], after: DiffLocation[]): LocationChange[] {
  const changes: LocationChange[] = [];
  const unmatchedBefore: DiffLocation[] = [];
  const pool = [...after];
  for (const old of before) {
    const i = pool.findIndex((n) => siteKey(n) === siteKey(old));
    if (i < 0) {
      unmatchedBefore.push(old);
      continue;
    }
    const [now] = pool.splice(i, 1);
    const fields = fieldChanges(old, now);
    if (Object.keys(fields).length) changes.push({ status: "changed", at: { latitude: old.latitude, longitude: old.longitude }, fields });
  }
  const paired = Math.min(unmatchedBefore.length, pool.length);
  for (let i = 0; i < paired; i++) {
    changes.push({ status: "changed", at: { latitude: unmatchedBefore[i].latitude, longitude: unmatchedBefore[i].longitude }, fields: fieldChanges(unmatchedBefore[i], pool[i]) });
  }
  for (const old of unmatchedBefore.slice(paired)) changes.push({ status: "removed", from: old });
  for (const now of pool.slice(paired)) changes.push({ status: "added", to: now });
  return changes;
}

/** Everything that differs between the stored version and the new one. `groups` is empty and no phone field is present when nothing differs. */
export function diffDeclarations(before: DiffInput, after: DiffInput): DeclarationChanges {
  const changes: DeclarationChanges = { groups: [] };
  if (before.mobile !== after.mobile) changes.mobile = { from: before.mobile, to: after.mobile };
  if ((before.mobile2 ?? null) !== (after.mobile2 ?? null)) changes.mobile2 = { from: before.mobile2 ?? null, to: after.mobile2 ?? null };

  const types = [...new Set([...before.groups.map((g) => g.animalType), ...after.groups.map((g) => g.animalType)])];
  for (const animalType of types) {
    const old = before.groups.find((g) => g.animalType === animalType);
    const now = after.groups.find((g) => g.animalType === animalType);
    if (!old && now) changes.groups.push({ animalType, status: "added", locations: now.locations });
    else if (old && !now) changes.groups.push({ animalType, status: "removed", locations: old.locations });
    else if (old && now) {
      const locations = diffLocations(old.locations, now.locations);
      if (locations.length) changes.groups.push({ animalType, status: "changed", locations });
    }
  }
  return changes;
}