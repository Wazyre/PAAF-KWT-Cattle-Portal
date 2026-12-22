// Runs once when the portal's server starts. Starts the worker that sends the declaration receipts (src/lib/receipts.ts),
// but only when SAHEL_AUTO_CONFIRM is "test" or "prod"; otherwise nothing is started.
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.NEXT_PHASE === "phase-production-build") return;
  const { autoConfirmMode, processReceipts, receiptButton } = await import("./lib/receipts");
  const mode = autoConfirmMode();
  if (mode === "off") return;

  const g = globalThis as { __receiptWorker?: boolean };
  if (g.__receiptWorker) return; // already running (development reloads this file)
  g.__receiptWorker = true;

  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const r = await processReceipts();
      if (r.sent || r.failed || r.retrying) console.log(`[receipts] sent ${r.sent}, failed ${r.failed}, to retry ${r.retrying}.`);
    } catch (e) {
      console.error("[receipts] worker error:", e);
    } finally {
      busy = false;
    }
  };
  console.log(`[receipts] worker started: confirmations go to the Sahel ${mode.toUpperCase()} service (receipt button: ${receiptButton()}).`);
  setTimeout(tick, 15_000).unref(); // give the server time to start answering (the PDF is made from the portal's own page)
  setInterval(tick, 30_000).unref();
}
