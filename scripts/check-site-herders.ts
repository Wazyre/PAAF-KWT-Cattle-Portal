// Read-only check of how herders (numTenders) are stored where one place holds several animal types.
// Run via `npm run check:herders [-- --all] [--limit 20]`. Nothing is changed.
//
// Sahel asks for herders once per place, but our rows are animal type -> locations, so a place with three animal types is three
// rows. This lists every such place and says whether the rows repeat the same figure, carry it on one row only, or disagree,
// so you can see how Sahel fills the rows (and which declarations were entered differently, e.g. by hand in the portal).
import "dotenv/config";
import { prisma } from "../src/lib/prisma";
import { buildSites, totalHerders, type HerderPattern } from "../src/lib/sites";

const args = process.argv.slice(2);
const showAll = args.includes("--all");
const limitAt = args.indexOf("--limit");
const limit = limitAt >= 0 ? Math.max(1, Number(args[limitAt + 1]) || 20) : 20;

const PATTERN_TEXT: Record<HerderPattern, string> = {
  single: "one row only",
  repeated: "same figure on every row",
  "one-row": "figure on one row, 0 on the others",
  different: "rows disagree"
};

async function main() {
  const declarations = await prisma.declaration.findMany({
    select: {
      id: true,
      civilId: true,
      animalGroups: {
        orderBy: { id: "asc" },
        select: {
          animalType: true,
          locations: {
            orderBy: { id: "asc" },
            select: { gatheringPoint: true, latitude: true, longitude: true, numTenders: true }
          }
        }
      }
    },
    orderBy: { id: "asc" }
  });

  const counts: Record<HerderPattern, number> = { single: 0, repeated: 0, "one-row": 0, different: 0 };
  let declarationsWithShared = 0;
  let naiveTotal = 0;
  let siteTotal = 0;
  const examples: string[] = [];

  for (const d of declarations) {
    const sites = buildSites(d.animalGroups);
    let shared = false;
    for (const s of sites) {
      counts[s.pattern] += 1;
      if (s.pattern !== "single") {
        shared = true;
        if (showAll || s.pattern === "different") {
          const rows = d.animalGroups
            .flatMap((g) => g.locations.filter((l) => buildSites([{ animalType: g.animalType, locations: [l] }])[0].key === s.key).map((l) => `${g.animalType}=${l.numTenders}`))
            .join(", ");
          examples.push(`  #${d.id} (${d.civilId}) ${s.gatheringPoint} ${s.latitude.toFixed(6)},${s.longitude.toFixed(6)}: ${rows}  [${PATTERN_TEXT[s.pattern]}]`);
        }
      }
    }
    if (shared) declarationsWithShared += 1;
    naiveTotal += d.animalGroups.reduce((sum, g) => sum + g.locations.reduce((s2, l) => s2 + l.numTenders, 0), 0);
    siteTotal += totalHerders(sites);
  }

  const sharedSites = counts.repeated + counts["one-row"] + counts.different;
  console.log(`Declarations: ${declarations.length}`);
  console.log(`Places held by more than one animal type: ${sharedSites} (in ${declarationsWithShared} declarations)`);
  for (const p of ["repeated", "one-row", "different"] as const) console.log(`  ${PATTERN_TEXT[p].padEnd(36)} ${counts[p]}`);
  console.log(`Places held by one animal type: ${counts.single}`);
  console.log(`Herders, adding every row:        ${naiveTotal}`);
  console.log(`Herders, each place counted once: ${siteTotal}`);
  if (naiveTotal !== siteTotal) console.log(`Difference: ${naiveTotal - siteTotal} herders would be counted twice or more by adding the rows.`);

  if (examples.length > 0) {
    console.log(`\n${showAll ? "Shared places" : "Places where the rows disagree"} (first ${Math.min(limit, examples.length)} of ${examples.length}):`);
    for (const line of examples.slice(0, limit)) console.log(line);
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
