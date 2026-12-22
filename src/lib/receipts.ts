// Declaration receipts: when a farmer's declaration is saved (through the Sahel API or the portal) a receipt is queued; a
// background worker then makes a PDF of the declaration as submitted and sends the "confirmed" Sahel notification whose
// link opens the receipt PDF directly (/r/<token>/receipt.pdf); the page /r/<token> shows the same receipt as HTML.
//
// Switched by SAHEL_AUTO_CONFIRM in .env: "off" (default, nothing happens), "test" (the Sahel test service, which accepts only
// its own test civil ID) or "prod". The link needs PORTAL_URL. See README, "Receipts".
//
// Design notes
// - Queueing happens after the declaration is committed and can never make a save fail; it logs and moves on.
// - A new submission replaces a receipt that has not been sent yet (SAHEL_CONFIRM_DELAY_SECONDS, default 60), so a farmer who
//   corrects something straight away gets one message, with the final data. An identical resubmission queues nothing.
// - The PDF is made before sending but never blocks it: the receipt page works without it, and the PDF is then made on first download.
// - Failed sends are retried with a growing pause, up to MAX_ATTEMPTS.
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "./prisma";
import { normalizeBase } from "./entry-link";
import { buildPayload, sahelUrl, sendNotification, withReceiptLink, type Button } from "./sahel";
import { renderBaseUrl, renderPdf } from "./receipt-pdf";

export type AutoConfirmMode = "off" | "test" | "prod";
export type ReceiptKind = "CREATED" | "UPDATED";

export interface ReceiptLocation {
  gatheringPoint: string;
  latitude: number;
  longitude: number;
  locationLink: string;
  chippedCount: number;
  males: number;
  females: number;
  numTenders: number;
}

/** The declaration as it was when the receipt was made. */
export interface ReceiptSnapshot {
  transactionId: number;
  civilId: string;
  name: string;
  mobile: string;
  mobile2: string | null;
  createdAt: string;
  groups: Array<{ animalType: string; locations: ReceiptLocation[] }>;
}

const MAX_ATTEMPTS = 5;
const STALE_CLAIM_MS = 10 * 60_000;
const SENT_LOG = "logs/sahel-sent.csv";

/**
 * How the receipt is offered in the message (SAHEL_RECEIPT_BUTTON in .env):
 * - "link" (default): a Sahel link button, plus the address as a row of the message's table
 * - "download": a Sahel document button (actionType "download"); NOT accepted by the Sahel notification service so far:
 *   it returned success and then showed the farmer nothing, so use it only after testing on the Sahel test service
 * - "none": only the address as a row of the table
 */
export type ReceiptButton = "link" | "download" | "none";
export function receiptButton(): ReceiptButton {
  const v = (process.env.SAHEL_RECEIPT_BUTTON ?? "").trim().toLowerCase();
  return v === "download" || v === "none" ? v : "link";
}

export function autoConfirmMode(): AutoConfirmMode {
  const v = (process.env.SAHEL_AUTO_CONFIRM ?? "").trim().toLowerCase();
  return v === "test" || v === "prod" ? v : "off";
}

const positiveNumber = (raw: string | undefined, fallback: number) => {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && raw?.trim() ? n : fallback;
};

/** The address of the receipt page, as written in the notification. */
/** The address put in the Sahel message: the PDF itself. PACI does not allow Sahel to send people to a portal page, so no page in between. */
export function receiptUrl(token: string, baseOverride?: string): string | null {
  const base = baseOverride?.trim() || process.env.PORTAL_URL?.trim();
  return base ? `${normalizeBase(base)}/r/${token}/receipt.pdf` : null;
}

// ---------------------------------------------------------------- queueing

const DECLARATION_INCLUDE = {
  animalGroups: { orderBy: { id: "asc" }, include: { locations: { orderBy: { id: "asc" } } } }
} as const;

function snapshotOf(d: {
  id: number;
  civilId: string;
  name: string;
  mobile: string;
  mobile2: string | null;
  createdAt: Date;
  animalGroups: Array<{ animalType: string; locations: ReceiptLocation[] }>;
}): ReceiptSnapshot {
  return {
    transactionId: d.id,
    civilId: d.civilId,
    name: d.name,
    mobile: d.mobile,
    mobile2: d.mobile2,
    createdAt: d.createdAt.toISOString(),
    groups: d.animalGroups.map((g) => ({
      animalType: g.animalType,
      locations: g.locations.map((l) => ({
        gatheringPoint: l.gatheringPoint,
        latitude: l.latitude,
        longitude: l.longitude,
        locationLink: l.locationLink,
        chippedCount: l.chippedCount,
        males: l.males,
        females: l.females,
        numTenders: l.numTenders
      }))
    }))
  };
}

/**
 * Queues the confirmation for a declaration that was just saved. Does nothing when the feature is off.
 * Never throws: a problem here must not turn a saved declaration into an error for the farmer.
 */
export async function queueReceiptSafely(declarationId: number, kind: ReceiptKind): Promise<void> {
  if (autoConfirmMode() === "off") return;
  try {
    const d = await prisma.declaration.findUnique({ where: { id: declarationId }, include: DECLARATION_INCLUDE });
    if (!d) return;
    const snapshot = snapshotOf(d);
    const contentHash = createHash("sha256").update(JSON.stringify(snapshot), "utf8").digest("hex");

    const latest = await prisma.declarationReceipt.findFirst({
      where: { civilId: d.civilId, status: { in: ["PENDING", "SENDING", "SENT"] } },
      orderBy: { id: "desc" },
      select: { contentHash: true }
    });
    if (latest?.contentHash === contentHash) return; // nothing new to confirm

    const now = Date.now();
    await prisma.$transaction([
      prisma.declarationReceipt.updateMany({
        where: { civilId: d.civilId, status: "PENDING" },
        data: { status: "SKIPPED", lastError: "replaced by a newer submission" }
      }),
      prisma.declarationReceipt.create({
        data: {
          token: randomBytes(32).toString("base64url"),
          declarationId: d.id,
          civilId: d.civilId,
          kind,
          snapshot: snapshot as unknown as Prisma.InputJsonValue,
          contentHash,
          sendAfter: new Date(now + positiveNumber(process.env.SAHEL_CONFIRM_DELAY_SECONDS, 60) * 1000),
          expiresAt: new Date(now + positiveNumber(process.env.RECEIPT_LINK_DAYS, 180) * 86_400_000)
        }
      })
    ]);
    console.log(`[receipts] queued ${kind.toLowerCase()} confirmation for transaction ${d.id}.`);
  } catch (e) {
    console.error(`[receipts] could not queue the confirmation for transaction ${declarationId}:`, e);
  }
}

// ---------------------------------------------------------------- by hand

export interface IssuedReceipt {
  id: number | null; // null in a preview
  url: string;
  reused: boolean;
}

/**
 * A receipt for the farmer's latest declaration, for a confirmation sent by hand (`npm run notify -- --template confirmed --receipt`).
 * Reuses the last SENT receipt when the declaration has not changed since, otherwise makes a new one. It is stored as SENT, so the
 * automatic worker never sends it a second time. Returns null when the person has no declaration. A preview writes nothing.
 */
export async function issueManualReceipt(civilId: string, opts: { base?: string; preview?: boolean } = {}): Promise<IssuedReceipt | null> {
  const d = await prisma.declaration.findUnique({ where: { civilId }, include: DECLARATION_INCLUDE });
  if (!d) return null;
  const snapshot = snapshotOf(d);
  const contentHash = createHash("sha256").update(JSON.stringify(snapshot), "utf8").digest("hex");
  const now = Date.now();

  const same = await prisma.declarationReceipt.findFirst({
    where: { civilId, status: "SENT", contentHash, expiresAt: { gt: new Date(now + 30 * 86_400_000) } },
    orderBy: { id: "desc" },
    select: { id: true, token: true }
  });
  if (same) {
    const url = receiptUrl(same.token, opts.base);
    if (!url) throw new Error("PORTAL_URL is not set");
    return { id: same.id, url, reused: true };
  }
  if (opts.preview) {
    const url = receiptUrl("PREVIEW-NOTHING-IS-SAVED", opts.base);
    if (!url) throw new Error("PORTAL_URL is not set");
    return { id: null, url, reused: false };
  }

  const token = randomBytes(32).toString("base64url");
  const url = receiptUrl(token, opts.base);
  if (!url) throw new Error("PORTAL_URL is not set");
  const created = await prisma.declarationReceipt.create({
    data: {
      token,
      declarationId: d.id,
      civilId,
      // The page words the receipt as new or updated: updated when the declaration was edited after it was created.
      kind: d.updatedAt.getTime() - d.createdAt.getTime() > 5000 ? "UPDATED" : "CREATED",
      snapshot: snapshot as unknown as Prisma.InputJsonValue,
      contentHash,
      status: "SENT",
      sentAt: new Date(now),
      sendAfter: new Date(now),
      lastError: "sent by hand (npm run notify)",
      expiresAt: new Date(now + positiveNumber(process.env.RECEIPT_LINK_DAYS, 180) * 86_400_000)
    },
    select: { id: true }
  });
  // Best effort: a failure here only means the PDF is made on the first download instead.
  await ensurePdf(created.id).catch((e: Error) => console.warn(`  (PDF for receipt ${created.id} not made yet, it is made on first download: ${e.message.split("\n")[0].slice(0, 160)})`));
  return { id: created.id, url, reused: false };
}

// ---------------------------------------------------------------- PDF

const inflight = new Map<number, Promise<Buffer>>();

/** The receipt's PDF: the stored one, or made now from the receipt page (and stored). */
export function ensurePdf(receiptId: number): Promise<Buffer> {
  const running = inflight.get(receiptId);
  if (running) return running;
  const job = (async () => {
    const row = await prisma.declarationReceipt.findUnique({ where: { id: receiptId }, select: { pdf: true, token: true } });
    if (!row) throw new Error("receipt not found");
    if (row.pdf) return Buffer.from(row.pdf);
    const pdf = await renderPdf(`${renderBaseUrl()}/r/${row.token}`);
    await prisma.declarationReceipt.update({ where: { id: receiptId }, data: { pdf: new Uint8Array(pdf) } });
    return pdf;
  })().finally(() => inflight.delete(receiptId));
  inflight.set(receiptId, job);
  return job;
}

// ---------------------------------------------------------------- sending

export interface RunSummary {
  sent: number;
  failed: number;
  retrying: number;
  skipped?: string;
}

function logSent(mode: string, civilId: string, status: string, detail: string) {
  // Same file and layout as `npm run notify`, so a manual "confirmed" run skips people who already got this one.
  try {
    mkdirSync("logs", { recursive: true });
    appendFileSync(SENT_LOG, `${new Date().toISOString()},${mode},confirmed,${civilId},${status},${detail.replace(/[,\r\n]+/g, " ").slice(0, 120)}\n`);
  } catch (e) {
    console.error("[receipts] could not write", SENT_LOG, e);
  }
}

async function claim(id: number): Promise<boolean> {
  const now = new Date();
  const { count } = await prisma.declarationReceipt.updateMany({
    where: {
      id,
      OR: [
        { status: "PENDING", sendAfter: { lte: now } },
        { status: "SENDING", claimedAt: { lt: new Date(now.getTime() - STALE_CLAIM_MS) } }
      ]
    },
    data: { status: "SENDING", claimedAt: now, attempts: { increment: 1 } }
  });
  return count === 1;
}

async function deliver(id: number, mode: "test" | "prod"): Promise<"sent" | "failed" | "retrying"> {
  const r = await prisma.declarationReceipt.findUnique({ where: { id }, select: { token: true, civilId: true, attempts: true } });
  if (!r) return "failed";

  // Made alongside the sending, not before it: a slow or failing browser must never hold the confirmation back.
  ensurePdf(id).catch((e: Error) => console.warn(`[receipts] PDF for receipt ${id} not made yet (it is tried again on first download): ${e.message}`));

  const link = receiptUrl(r.token);
  const kind = receiptButton();
  let result: { ok: boolean; status: number; detail: string } = { ok: false, status: 0, detail: "PORTAL_URL is not set" };
  if (link) {
    const button: Button | null = kind === "none" ? null : { type: kind, url: link };
    const payload = buildPayload("confirmed", r.civilId, button, {});
    result = await sendNotification(sahelUrl(mode), kind === "download" ? payload : withReceiptLink(payload, link), process.env.SAHEL_AUTH_HEADER);
  }

  if (result.ok) {
    await prisma.declarationReceipt.update({ where: { id }, data: { status: "SENT", sentAt: new Date(), lastError: null } });
    logSent(mode, r.civilId, "ok", `button=${kind} HTTP ${result.status} ${result.detail}`);
    return "sent";
  }

  const giveUp = r.attempts >= MAX_ATTEMPTS;
  const pauseMinutes = Math.min(2 ** r.attempts, 30);
  await prisma.declarationReceipt.update({
    where: { id },
    data: {
      status: giveUp ? "FAILED" : "PENDING",
      sendAfter: new Date(Date.now() + pauseMinutes * 60_000),
      lastError: `${result.status ? `HTTP ${result.status} ` : ""}${result.detail}`.slice(0, 300)
    }
  });
  logSent(mode, r.civilId, "failed", `button=${kind} HTTP ${result.status} ${result.detail}`);
  console.error(`[receipts] receipt ${id} not sent (attempt ${r.attempts}/${MAX_ATTEMPTS}${giveUp ? ", giving up" : `, retry in ${pauseMinutes} min`}): ${result.detail}`);
  return giveUp ? "failed" : "retrying";
}

let lastHttpWarning = "";

/** Sends every receipt that is due. Safe to run from several places at once: each receipt is claimed before it is handled. */
export async function processReceipts(): Promise<RunSummary> {
  const summary: RunSummary = { sent: 0, failed: 0, retrying: 0 };
  const mode = autoConfirmMode();
  if (mode === "off") return { ...summary, skipped: "SAHEL_AUTO_CONFIRM is off" };
  const portal = process.env.PORTAL_URL?.trim();
  if (!portal) return { ...summary, skipped: "PORTAL_URL is not set" };
  // The receipt holds the farmer's name, civil ID, phone and coordinates: on the production service it may only travel over https.
  // (Sahel also needs an https address for a document button.)
  if (mode === "prod" && !normalizeBase(portal).startsWith("https://")) {
    const message = `PORTAL_URL is ${portal}: receipt links must be https:// addresses (for example https://selfdeclaration.paaf.gov.kw), so nothing is sent.`;
    if (lastHttpWarning !== message) console.error(`[receipts] ${message}`);
    lastHttpWarning = message;
    return { ...summary, skipped: message };
  }

  const now = new Date();
  const due = await prisma.declarationReceipt.findMany({
    where: {
      OR: [
        { status: "PENDING", sendAfter: { lte: now } },
        { status: "SENDING", claimedAt: { lt: new Date(now.getTime() - STALE_CLAIM_MS) } }
      ]
    },
    orderBy: { id: "asc" },
    take: 20,
    select: { id: true }
  });
  for (const { id } of due) {
    if (!(await claim(id))) continue;
    summary[await deliver(id, mode)]++;
    await new Promise((r) => setTimeout(r, 300));
  }
  return summary;
}
