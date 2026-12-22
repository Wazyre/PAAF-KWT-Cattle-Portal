// Look after the declaration receipts (the automatic "confirmed" Sahel notification with the PDF). Run via `npm run receipts -- <command>`.
//
//   status                 what is waiting, sent and failed, and the latest problems
//   run                    send everything that is due now (the portal does this by itself every 30 seconds)
//   retry <civil id>...    put a failed receipt back in the queue (all failed ones with --all)
//   send-now <civil id>... send now, without waiting for the usual delay
//
// `run` and `send-now` make the PDF through the running portal, so the portal must be up.
import "dotenv/config";
import { prisma } from "../src/lib/prisma";
import { autoConfirmMode, processReceipts } from "../src/lib/receipts";

const [command, ...rest] = process.argv.slice(2);
const ids = rest.filter((a) => /^\d{12}$/.test(a));

async function main() {
  console.log(`SAHEL_AUTO_CONFIRM: ${autoConfirmMode()}   PORTAL_URL: ${process.env.PORTAL_URL || "(not set)"}`);
  if (command === "status") {
    const groups = await prisma.declarationReceipt.groupBy({ by: ["status"], _count: true });
    console.log(groups.length ? groups.map((g) => `${g.status.padEnd(8)} ${g._count}`).join("\n") : "No receipts yet.");
    const problems = await prisma.declarationReceipt.findMany({ where: { lastError: { not: null }, status: { in: ["PENDING", "FAILED"] } }, orderBy: { id: "desc" }, take: 10 });
    if (problems.length) console.log("\nLatest problems:\n" + problems.map((p) => `  #${p.id} ${p.civilId} ${p.status} (attempt ${p.attempts}) ${p.lastError}`).join("\n"));
  } else if (command === "run") {
    console.log(await processReceipts());
  } else if (command === "retry") {
    if (!rest.includes("--all") && ids.length === 0) throw new Error("Give civil IDs or --all.");
    const { count } = await prisma.declarationReceipt.updateMany({
      where: { status: "FAILED", ...(rest.includes("--all") ? {} : { civilId: { in: ids } }) },
      data: { status: "PENDING", attempts: 0, sendAfter: new Date() }
    });
    console.log(`${count} receipt(s) put back in the queue.`);
  } else if (command === "send-now") {
    if (ids.length === 0) throw new Error("Give one or more civil IDs.");
    const { count } = await prisma.declarationReceipt.updateMany({ where: { civilId: { in: ids }, status: "PENDING" }, data: { sendAfter: new Date() } });
    console.log(`${count} receipt(s) due now.`);
    console.log(await processReceipts());
  } else {
    console.log("Usage: npm run receipts -- status | run | retry <civil id>... | retry --all | send-now <civil id>...");
  }
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
