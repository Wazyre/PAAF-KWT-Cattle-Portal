// Removes the "readings too close in time" flag from chip readings already saved for cows (that rule does not apply to cows).
// New uploads no longer set it. Run once after deploying that change: `npm run db:clear-cow-proximity` (add --dry-run to only count).
import "dotenv/config";
import { prisma } from "../src/lib/prisma";

async function main() {
  const where = { flaggedProximity: true, animalResult: { animalType: "COWS" as const } };
  if (process.argv.includes("--dry-run")) {
    console.log(`Would clear the flag on ${await prisma.chipReading.count({ where })} cow reading(s). Nothing changed.`);
    return;
  }
  const { count } = await prisma.chipReading.updateMany({ where, data: { flaggedProximity: false } });
  console.log(`Cleared the flag on ${count} cow reading(s).`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
