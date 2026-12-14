// Finds farm locations from OTHER declarations that sit within PROXIMITY_METERS of this declaration's sites.
import { prisma } from "./prisma";
import { distanceMeters } from "./geo";
import { PROXIMITY_METERS } from "./constants";

export interface ProximityHit {
  distance: number;
  /** The site of this declaration that is too close, numbered the way the audit form does: within its animal type. */
  thisAnimalType: string;
  thisSiteIndex: number;
  otherName: string;
  otherCivilId: string;
  otherDeclarationId: number;
  otherLat: number;
  otherLng: number;
  thisLat: number;
  thisLng: number;
}

/**
 * Find farm locations belonging to OTHER declarations that sit within
 * PROXIMITY_METERS of any location in the given declaration.
 */
export async function findProximityHits(
  declarationId: number
): Promise<ProximityHit[]> {
  const self = await prisma.declaration.findUnique({
    where: { id: declarationId },
    include: { animalGroups: { orderBy: { id: "asc" }, include: { locations: { orderBy: { id: "asc" } } } } }
  });
  if (!self) return [];

  const selfLocations = self.animalGroups.flatMap((g) =>
    g.locations.map((location, siteIndex) => ({ ...location, animalType: g.animalType as string, siteIndex }))
  );

  const others = await prisma.farmLocation.findMany({
    where: { animalGroup: { declarationId: { not: declarationId } } },
    include: {
      animalGroup: {
        include: {
          declaration: { select: { id: true, name: true, civilId: true } }
        }
      }
    }
  });

  const hits: ProximityHit[] = [];
  selfLocations.forEach((mine) => {
    for (const other of others) {
      const d = distanceMeters(
        { lat: mine.latitude, lng: mine.longitude },
        { lat: other.latitude, lng: other.longitude }
      );
      if (d <= PROXIMITY_METERS) {
        hits.push({
          distance: d,
          thisAnimalType: mine.animalType,
          thisSiteIndex: mine.siteIndex,
          otherName: other.animalGroup.declaration.name,
          otherCivilId: other.animalGroup.declaration.civilId,
          otherDeclarationId: other.animalGroup.declaration.id,
          otherLat: other.latitude,
          otherLng: other.longitude,
          thisLat: mine.latitude,
          thisLng: mine.longitude
        });
      }
    }
  });
  return hits;
}
