// Sends Sahel notifications whose button opens the self-declaration service (or, with --link, a signed portal sign-in link). Run via `npm run notify -- <options>`.
// Nothing is sent to the production Sahel service unless --prod AND --yes are both given.
import "dotenv/config";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { entryLinkSecret, entryLinkUrl } from "../src/lib/entry-link";
import { SAHEL_SUCCESS_CODE, SERVICE_ACTION_URL, TEMPLATE_IDS, buildPayload, sahelUrl, withReceiptLink, type Button, describeTemplate, missingParams, sendNotification, type SahelParams, type TemplateId } from "../src/lib/sahel";

const TEST_URL = sahelUrl("test");
const PROD_URL = sahelUrl("prod");
const SENT_LOG = "logs/sahel-sent.csv";

const USAGE = `
Usage: npm run notify -- --template <name> [who] [message values] [options]

Templates:
${TEMPLATE_IDS.map((id) => `  ${id.padEnd(18)} ${describeTemplate(id).describe}${describeTemplate(id).needs.length ? `  (needs ${describeTemplate(id).needs.map((n) => "--" + n.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase())).join(" ")})` : ""}`).join("\n")}

Who gets it (pick one or more):
  <civil id> ...      civil IDs listed on the command line
  --file ids.txt      one civil ID per line (first column of a CSV; a header row is skipped)
  --unregistered      every citizen in the database who has not submitted a declaration
  --registered        every citizen who has submitted a declaration

Message values (fill the [placeholders] of the template):
  --deadline 10   days from today; the message shows that date, e.g. "12 ديسمبر 2026" (the English text: "12 December 2026")
  --date "..."   --start "..."   --end "..."   --update-period "..."   --reason "..."

Options:
  (default)           the button opens the self-declaration service in Sahel (actionType "service"; actionUrl "${SERVICE_ACTION_URL.test}" on the test service, "${SERVICE_ACTION_URL.prod}" on production)
                      (the "confirmed" message never carries the service button: by default it is sent without any button; "visit-failed" and "support-suspended" never have a button at all; --link still adds a link button)
  --link              the button opens the portal through a signed sign-in link instead (needs ENTRY_LINK_SECRET and --base or PORTAL_URL)
  --no-link           send a link button with an EMPTY actionUrl (the button stays, it opens nothing); needs no secret or address
  --no-button         send without any button (empty actionButtonRequestList)
  --receipt           only for "confirmed": attach a receipt page and PDF of the person's LATEST declaration, the same way the automatic confirmation does
                      (needs PORTAL_URL or --base, https for --prod; people without a declaration are skipped; button type: SAHEL_RECEIPT_BUTTON, default link;
                      can not be combined with --link, --no-link or --no-button)
  --base <address>    the portal address used in the link (default: PORTAL_URL in .env), e.g. https://selfdeclaration.paaf.gov.kw
  --dry-run           show what would be sent (first message in full) and send nothing
  --prod --yes        send through the production Sahel service (without --yes it only previews)
  --limit <n>         send to the first n people only (a careful way to start)
  --resend            send again to people who already got this template (otherwise they are skipped)
  --delay <ms>        pause between messages (default 300)

Without --prod the TEST service is used, which only accepts the Sahel test civil ID.
Settings in .env: ENTRY_LINK_SECRET and PORTAL_URL (only for --link), SAHEL_URL_TEST, SAHEL_URL_PROD, SAHEL_AUTH_HEADER ("Name: value", only if Sahel requires one).
Every send is recorded in ${SENT_LOG}.
`;

function fail(message: string): never {
  console.error(`Error: ${message}\n${USAGE}`);
  process.exit(1);
}

// ------------------------------------------------------------------ arguments

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const option = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const VALUE_OPTIONS = ["--template", "--file", "--base", "--limit", "--delay", "--deadline", "--date", "--start", "--end", "--update-period", "--reason"];

if (flag("--help") || flag("-h") || args.length === 0) {
  console.log(USAGE);
  process.exit(0);
}

const template = option("--template") as TemplateId | undefined;
if (!template || !TEMPLATE_IDS.includes(template)) fail(`--template must be one of: ${TEMPLATE_IDS.join(", ")}.`);

// --deadline is a number of days from today; the Arabic message gets the resulting date as "12 ديسمبر 2026" (day, full Arabic month, year)
// and the English message gets "12 December 2026".
const ARABIC_MONTHS = ["يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو", "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"];
const ENGLISH_MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
function deadlineFromDays(raw: string | undefined): { ar: string; en: string } | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw.trim()) || Number(raw) < 1) fail(`--deadline must be a whole number of days from today (e.g. --deadline 10), not "${raw}".`);
  const d = new Date();
  d.setDate(d.getDate() + Number(raw));
  return { ar: `${d.getDate()} ${ARABIC_MONTHS[d.getMonth()]} ${d.getFullYear()}`, en: `${d.getDate()} ${ENGLISH_MONTHS[d.getMonth()]} ${d.getFullYear()}` };
}

const deadline = deadlineFromDays(option("--deadline"));
const params: SahelParams = {
  deadline: deadline?.ar,
  deadlineEn: deadline?.en,
  date: option("--date"),
  start: option("--start"),
  end: option("--end"),
  updatePeriod: option("--update-period"),
  reason: option("--reason")
};
const missing = missingParams(template, params);
if (missing.length) fail(`The "${template}" message needs ${missing.map((m) => "--" + m.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase())).join(", ")}.`);

// Links are only needed when the message has a signed-link button.
const linkMode = flag("--no-button") ? "none" : flag("--no-link") ? "empty" : flag("--link") ? "signed" : "service";
if (["--link", "--no-link", "--no-button"].filter(flag).length > 1) fail("Use only one of --link, --no-link and --no-button.");
const receiptMode = flag("--receipt");
if (receiptMode && template !== "confirmed") fail("--receipt is only for the \"confirmed\" message.");
if (receiptMode && ["--link", "--no-link", "--no-button"].some(flag)) fail("--receipt can not be combined with --link, --no-link or --no-button: it decides the button itself.");
const secret = entryLinkSecret();
const base = option("--base") || process.env.PORTAL_URL?.trim();
if (linkMode === "signed") {
  if (!secret) fail("ENTRY_LINK_SECRET is not set in .env (it signs the sign-in links). Leave out --link to send the service button instead.");
  if (!base) fail("Pass --base https://<portal address> (or set PORTAL_URL in .env).");
}

// Narrowed copies for the functions below (TypeScript does not carry the checks above into them).
const chosen: TemplateId = template;
// The button for one person: the service button, a signed link, an empty link, or null for no button.
const buttonFor = (civilId: string): Button | null =>
  linkMode === "none" ? null : linkMode === "service" ? { type: "service", actionUrl: SERVICE_ACTION_URL[prod ? "prod" : "test"] } : { type: "link", url: linkMode === "empty" ? "" : entryLinkUrl(base!, civilId, secret!) };

const prod = flag("--prod");
const live = flag("--dry-run") ? false : prod ? flag("--yes") : true;
const limit = option("--limit") ? Number(option("--limit")) : Infinity;
const delay = Number(option("--delay") ?? 300);
if (!(limit >= 1) || !(delay >= 0)) fail("--limit must be 1 or more and --delay 0 or more.");

// Civil IDs typed on the command line are every argument that is not an option or an option's value.
const typed = args.filter((a, i) => !a.startsWith("--") && !VALUE_OPTIONS.includes(args[i - 1] ?? ""));

async function recipients(): Promise<string[]> {
  const ids = new Set<string>();
  const add = (raw: string) => {
    const id = raw.trim();
    if (/^\d{12}$/.test(id)) ids.add(id);
    else if (/^\d+$/.test(id)) fail(`"${id}" is not a civil ID (12 digits).`);
  };
  typed.forEach(add);
  const file = option("--file");
  if (file) readFileSync(file, "utf8").split(/\r?\n/).forEach((line) => add(line.split(/[,;\t]/)[0]));
  if (flag("--unregistered") || flag("--registered")) {
    const { prisma } = await import("../src/lib/prisma");
    const declared = new Set((await prisma.declaration.findMany({ select: { civilId: true } })).map((d) => d.civilId));
    const citizens = await prisma.citizen.findMany({ select: { civilId: true }, orderBy: { civilId: "asc" } });
    for (const c of citizens) if ((flag("--registered") && declared.has(c.civilId)) || (flag("--unregistered") && !declared.has(c.civilId))) ids.add(c.civilId);
    await prisma.$disconnect();
  }
  return [...ids];
}

function alreadySent(mode: string): Set<string> {
  const done = new Set<string>();
  if (!existsSync(SENT_LOG)) return done;
  for (const line of readFileSync(SENT_LOG, "utf8").split(/\r?\n/)) {
    const [, logMode, logTemplate, civilId, status] = line.split(",");
    // Earlier versions logged Sahel's refusals (HTTP 200, responseCode 901 ...) as "ok"; those people were not notified.
    const code = Number(line.match(/responseCode"?\s*:?\s*(\d+)/)?.[1] ?? SAHEL_SUCCESS_CODE);
    if (logMode === mode && logTemplate === chosen && status === "ok" && code === SAHEL_SUCCESS_CODE) done.add(civilId);
  }
  return done;
}

function record(mode: string, civilId: string, status: string, detail: string) {
  mkdirSync("logs", { recursive: true });
  appendFileSync(SENT_LOG, `${new Date().toISOString()},${mode},${chosen},${civilId},${status},${detail.replace(/[,\r\n]+/g, " ").slice(0, 120)}\n`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- --receipt: the message carries a receipt page (and PDF) of the person's latest declaration
type Receipts = typeof import("../src/lib/receipts");
let receipts: Receipts | undefined;
const receiptBase = option("--base") || process.env.PORTAL_URL?.trim() || "";
if (receiptMode) {
  if (!receiptBase) fail("--receipt needs the portal address: pass --base https://<portal address> or set PORTAL_URL in .env.");
  if (prod && !/^https:\/\//i.test(receiptBase)) fail(`--receipt on the production service needs an https portal address, not "${receiptBase}" (Sahel shows only https links).`);
}

/** The message for one person, with a receipt when --receipt is on; null when they have no declaration to send. */
async function messageFor(civilId: string, preview: boolean): Promise<{ payload: ReturnType<typeof buildPayload>; note: string } | null> {
  if (!receiptMode) return { payload: buildPayload(chosen, civilId, buttonFor(civilId), params), note: "" };
  receipts ??= await import("../src/lib/receipts");
  const issued = await receipts.issueManualReceipt(civilId, { base: receiptBase, preview });
  if (!issued) return null;
  const kind = receipts.receiptButton();
  const button: Button | null = kind === "none" ? null : { type: kind, url: issued.url };
  const payload = buildPayload(chosen, civilId, button, params);
  return {
    payload: kind === "download" ? payload : withReceiptLink(payload, issued.url),
    note: `receipt ${issued.id ?? "(preview)"}${issued.reused ? " (unchanged since the last one)" : ""} button=${kind}`
  };
}

// ----------------------------------------------------------------------- main
async function main() {

  const mode = prod ? "prod" : "test";
  const url = prod ? PROD_URL : TEST_URL;
  let everyone = await recipients();
  if (everyone.length === 0) fail("Nobody to send to: list civil IDs, or use --file, --unregistered or --registered.");

  if (!flag("--resend")) {
    const done = alreadySent(mode);
    const before = everyone.length;
    everyone = everyone.filter((id) => !done.has(id));
    if (before !== everyone.length) console.log(`Skipping ${before - everyone.length} people who already received "${chosen}" (use --resend to send again).`);
  }
  everyone = everyone.slice(0, limit);
  if (everyone.length === 0) {
    console.log("Nothing left to send.");
    process.exit(0);
  }

  let sampleId = everyone[0];
  let sample: ReturnType<typeof buildPayload> | undefined;
  if (receiptMode) {
    // The preview writes nothing; it shows the first person who has a declaration.
    for (const id of everyone) {
      const m = await messageFor(id, true);
      if (m) {
        sampleId = id;
        sample = m.payload;
        break;
      }
    }
    if (!sample) fail("None of these people has a declaration yet, so there is no receipt to attach.");
  } else {
    sample = (await messageFor(everyone[0], true))!.payload;
  }
  console.log(`${live ? "Sending" : "Preview of"} "${chosen}" to ${everyone.length} ${everyone.length === 1 ? "person" : "people"} through the ${mode.toUpperCase()} Sahel service:\n  ${url}`);

  if (!live) {
    console.log(`\nFirst message (${sampleId}):\n${JSON.stringify(sample, null, 2)}`);
    console.log(prod && !flag("--dry-run") ? "\nNothing was sent. Add --yes to send this through the PRODUCTION service." : "\nNothing was sent (dry run).");
    process.exit(0);
  }

  let ok = 0;
  let failed = 0;
  let skipped = 0;
  let streak = 0;
  for (const civilId of everyone) {
    const message = await messageFor(civilId, false);
    if (!message) {
      skipped++;
      console.log(`  skipped ${civilId}  no declaration yet, so there is nothing to attach (not logged: run again once they have one)`);
      continue;
    }
    const { payload, note } = message;
    const result = await sendNotification(url, payload, process.env.SAHEL_AUTH_HEADER);
    if (result.ok) {
      ok++;
      streak = 0;
      record(mode, civilId, "ok", `${note ? note + " " : ""}HTTP ${result.status} ${result.detail}`);
      console.log(`  sent    ${civilId}  HTTP ${result.status}  ${result.detail.slice(0, 80)}`);
    } else {
      failed++;
      streak++;
      record(mode, civilId, "failed", `${note ? note + " " : ""}HTTP ${result.status} ${result.detail}`);
      console.error(`  FAILED  ${civilId}  ${result.status ? `HTTP ${result.status} ` : ""}${result.detail.slice(0, 120)}`);
      if (streak >= 5) {
        console.error("\nStopping: 5 failures in a row. Fix the problem above and run again (people already sent to are skipped).");
        break;
      }
    }
    if (delay) await sleep(delay);
  }

  console.log(`\nDone: ${ok} sent, ${failed} failed${skipped ? `, ${skipped} skipped (no declaration)` : ""}. Log: ${SENT_LOG}`);
  process.exitCode = failed ? 1 : 0;
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (receipts) await (await import("../src/lib/prisma")).prisma.$disconnect();
  });
