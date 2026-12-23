// Automated QA for the Sahel integration (sections 1-5 of the QA outline). Run via `npm run qa:sahel -- <options>`.
//
//   1  API authentication and request basics
//   2  GET /farmers/{civilId}                 (new or update, switches, audit lock)
//   3  Helper endpoints                       (/legal, /reference, /locations/resolve, /openapi.json)
//   4  PUT /farmers/{civilId}/declaration     (validation, save semantics, concurrency, switches)
//   5  Notifications into Sahel               (message content, Sahel replies, `npm run notify`)
//
// Sections 1-4 call the running portal over HTTP and read/write the database behind it, so they need a TEST database.
// Section 5 never talks to the real Sahel: a small mock server on this machine stands in for it.
// Fake farmers have civil IDs 91000000xxxx (they cannot be real); everything the run creates is removed again.
import "dotenv/config";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { prisma } from "../src/lib/prisma";
import { generateApiKey, hashApiKey } from "../src/lib/api/auth";
import { ANIMAL_TYPES, GATHERING_POINTS, LOW_HEAD_THRESHOLD, MIN_SITE_DISTANCE_METERS } from "../src/lib/constants";
import { LEGAL_VERSION } from "../src/lib/legal";
import { verifyEntryLink } from "../src/lib/entry-link";
import { SERVICE_ACTION_URL, TEMPLATE_IDS, buildPayload, missingParams, sendNotification, type SahelParams, type TemplateId } from "../src/lib/sahel";

const USAGE = `
Usage: npm run qa:sahel -- [options]

  --base <url>        the running portal (default: QA_BASE_URL or http://127.0.0.1:3000). It must use the SAME database as this script.
  --only 1,2,5        run only these sections (default: all)
  --network           also run the tests that need the internet (expanding a Google short link)
  --slow              also run the tests that wait a long time (Sahel not answering: 20 s)
  --live-sahel        ALSO send one real message through the Sahel TEST service (to the Sahel test civil ID) and check that a
                      non-test civil ID is refused. Never touches production.
  --report <file>     write the results to a .csv or .json file
  --verbose           print the detail of passing tests too
  --force             skip the safety check below

Safety: sections 1-4 create fake farmers, API keys and feature-switch changes in the database, so this refuses to run unless the
database name in DATABASE_URL contains "test", "load" or "qa". The switches are put back as they were when the run ends.
`;

// ------------------------------------------------------------------ options

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const option = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const BASE = (option("--base") ?? process.env.QA_BASE_URL ?? "http://127.0.0.1:3000").replace(/\/+$/, "");
const ONLY = option("--only") ? new Set(option("--only")!.split(",").map((s) => Number(s.trim()))) : null;
const wanted = (n: number) => !ONLY || ONLY.has(n);
const VERBOSE = flag("--verbose");
const ROOT = process.cwd();
const PREFIX = "91000000";
const STAMP = Date.now();

// ------------------------------------------------------------------ tiny test harness

type Status = "pass" | "fail" | "info";
interface Result {
  id: string;
  section: number;
  name: string;
  status: Status;
  detail: string;
}
const results: Result[] = [];
const counters: Record<number, number> = {};

class Fail extends Error {}
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Fail(msg);
}
function eq(actual: unknown, expected: unknown, msg: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Fail(`${msg}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function record(section: number, name: string, status: Status, detail: string): void {
  counters[section] = (counters[section] ?? 0) + 1;
  const id = `${section}.${counters[section]}`;
  results.push({ id, section, name, status, detail });
  const tag = status === "pass" ? "PASS" : status === "fail" ? "FAIL" : "INFO";
  console.log(`  ${tag}  ${id.padEnd(6)} ${name}`);
  if (detail && (status !== "pass" || VERBOSE)) console.log(`          ${detail.replace(/\n/g, "\n          ")}`);
}

/** A test that must hold. The function may return a note, shown with the result. */
async function test(section: number, name: string, fn: () => Promise<string | void>): Promise<void> {
  try {
    const note = await fn();
    record(section, name, "pass", typeof note === "string" ? note : "");
  } catch (e) {
    record(section, name, "fail", e instanceof Fail ? e.message : `unexpected error: ${(e as Error).stack ?? e}`);
  }
}

/** A behaviour that is not right or wrong by itself: it is written down so that PAAF can confirm it is intended. */
async function observe(section: number, name: string, fn: () => Promise<string>): Promise<void> {
  try {
    record(section, name, "info", await fn());
  } catch (e) {
    record(section, name, "fail", e instanceof Fail ? e.message : `unexpected error: ${(e as Error).stack ?? e}`);
  }
}

function heading(title: string): void {
  console.log(`\n== ${title}`);
}

// ------------------------------------------------------------------ HTTP helpers

interface Res {
  status: number;
  headers: Headers;
  body: any;
  text: string;
}
interface CallOpts {
  /** The key sent as "Bearer <key>" (default: the valid test key). */
  key?: string;
  /** The whole Authorization header; null sends none. Overrides `key`. */
  auth?: string | null;
  body?: unknown;
  /** A raw request body, sent as is. */
  raw?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

const KEYS = { valid: "", revoked: "", clientName: `qa-sahel-valid-${STAMP}` };

async function call(method: string, p: string, o: CallOpts = {}): Promise<Res> {
  const headers: Record<string, string> = { ...(o.headers ?? {}) };
  const auth = "auth" in o ? o.auth : `Bearer ${o.key ?? KEYS.valid}`;
  if (auth !== null && auth !== undefined) headers["Authorization"] = auth;
  let body: string | undefined;
  if (o.raw !== undefined) body = o.raw;
  else if (o.body !== undefined) body = JSON.stringify(o.body);
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const url = `${BASE}/api/v1${p}`;
  const send = () => fetch(url, { method, headers, body, signal: AbortSignal.timeout(o.timeoutMs ?? 60_000) });
  let res: Response;
  try {
    res = await send();
  } catch (e) {
    // A connection that the server closed while it sat idle (keep-alive) fails once with "fetch failed"; a second try on a fresh connection tells a real outage apart.
    const code = ((e as { cause?: { code?: string } }).cause?.code ?? "") as string;
    if ((e as Error).name !== "TypeError" || !/^(UND_ERR_SOCKET|ECONNRESET|EPIPE|UND_ERR_CLOSED)$/.test(code)) {
      throw new Error(`${(e as Error).message}${code ? ` (${code})` : ""} while calling ${method} ${p}`, { cause: e });
    }
    res = await send();
  }
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, headers: res.headers, body: json, text };
}

const getStatus = (id: string, o: CallOpts = {}) => call("GET", `/farmers/${id}`, o);
const getDecl = (id: string, o: CallOpts = {}) => call("GET", `/farmers/${id}/declaration`, o);
const put = (id: string, body: unknown, o: CallOpts = {}) => call("PUT", `/farmers/${id}/declaration`, { ...o, body });

/** The response must be this API error; returns the error object. */
function failure(res: Res, status: number, code: string): any {
  eq(res.status, status, `HTTP status (body: ${res.text.slice(0, 300)})`);
  assert(res.body && res.body.error, `no error body: ${res.text.slice(0, 200)}`);
  eq(res.body.error.code, code, "error code");
  assert(typeof res.body.error.message === "string" && res.body.error.message, "error.message missing");
  return res.body.error;
}

/** The response must be a 422 VALIDATION_FAILED that lists this problem (at this path, if given). Returns all the details. */
function invalid(res: Res, code: string, p?: string): any[] {
  const err = failure(res, 422, "VALIDATION_FAILED");
  const details: any[] = err.details ?? [];
  const hit = details.filter((d) => d.code === code && (p === undefined || d.path === p));
  assert(hit.length > 0, `no problem ${code}${p ? ` at ${p}` : ""}; got ${JSON.stringify(details.map((d) => `${d.code}@${d.path}`))}`);
  assert(err.messageAr, "messageAr missing");
  assert(hit[0].message, "detail message missing");
  return details;
}

function success(res: Res, status = 200): any {
  eq(res.status, status, `HTTP status (body: ${res.text.slice(0, 300)})`);
  return res.body;
}

// ------------------------------------------------------------------ fixtures

let nextId = 1;
const newId = () => PREFIX + String(nextId++).padStart(4, "0");
const UNLISTED_ID = PREFIX + "9999";

async function farmer(o: { name?: string | null; declared?: boolean } = {}): Promise<string> {
  const civilId = newId();
  const name = o.name === undefined ? "QA Farmer" : o.name;
  await prisma.citizen.create({ data: { civilId, name } });
  if (o.declared) await seedDeclaration(civilId, name ?? "QA Farmer");
  return civilId;
}

async function seedDeclaration(civilId: string, name: string, chippedCount = 120): Promise<number> {
  const d = await prisma.declaration.create({
    data: {
      civilId,
      name,
      mobile: "99123456",
      animalGroups: {
        create: [
          {
            animalType: "SHEEP_GOATS",
            locations: {
              create: [
                { gatheringPoint: "WAFRA", latitude: 29.3375, longitude: 47.6581, locationLink: "29.3375, 47.6581", chippedCount, males: 5, females: chippedCount - 5, numTenders: 2 }
              ]
            }
          }
        ]
      }
    }
  });
  return d.id;
}

async function superuser(): Promise<string> {
  const civilId = newId();
  await prisma.superuser.create({ data: { civilId, name: "QA Superuser" } });
  return civilId;
}

type Feature = "REGISTRATION" | "UPDATES";
type Mode = "ALL" | "OFF" | "SPECIFIC";
async function setSwitch(feature: Feature, mode: Mode, civilIds: string[] = [], blockedCivilIds: string[] = []): Promise<void> {
  await prisma.featureAccess.upsert({
    where: { feature },
    create: { feature, mode, civilIds, blockedCivilIds },
    update: { mode, civilIds, blockedCivilIds }
  });
}
async function resetSwitches(): Promise<void> {
  await setSwitch("REGISTRATION", "ALL");
  await setSwitch("UPDATES", "ALL");
}

// A valid declaration, as Sahel's form would send it. Locations are ~1 km apart so they never trip the distance rule.
const coords = (i: number) => `${(29.2 + i * 0.01).toFixed(4)}, 47.6000`;
const loc = (i = 0, o: Record<string, unknown> = {}) => ({ gatheringPoint: "WAFRA", locationLink: coords(i), chippedCount: 120, males: 5, numTenders: 2, ...o });
const group = (animalType = "SHEEP_GOATS", locations: unknown[] = [loc()]) => ({ animalType, locations });
/** A first declaration (with the legal acceptance). */
const neu = (o: Record<string, unknown> = {}) => ({ mobile: "99123456", animalGroups: [group()], legal: { accepted: true, version: LEGAL_VERSION }, ...o });
/** An update (no legal acceptance needed). */
const upd = (o: Record<string, unknown> = {}) => ({ mobile: "99123456", animalGroups: [group()], ...o });

const dbDecl = (civilId: string) => prisma.declaration.findUnique({ where: { civilId }, include: { animalGroups: { orderBy: { id: "asc" }, include: { locations: { orderBy: { id: "asc" } } } }, revisions: true } });

// ------------------------------------------------------------------ setup / cleanup

let originalSwitches: Array<{ feature: Feature; mode: Mode; civilIds: string[]; blockedCivilIds: string[] }> = [];
let cleanedUp = false;

async function removeFixtures(): Promise<void> {
  await prisma.declaration.deleteMany({ where: { civilId: { startsWith: PREFIX } } });
  await prisma.citizen.deleteMany({ where: { civilId: { startsWith: PREFIX } } });
  await prisma.superuser.deleteMany({ where: { civilId: { startsWith: PREFIX } } });
  await prisma.legalAcceptance.deleteMany({ where: { civilId: { startsWith: PREFIX } } });
  await prisma.apiClient.deleteMany({ where: { name: { startsWith: "qa-sahel-" } } });
}

async function restoreSwitches(): Promise<void> {
  for (const feature of ["REGISTRATION", "UPDATES"] as Feature[]) {
    const was = originalSwitches.find((r) => r.feature === feature);
    if (was) {
      await prisma.featureAccess.upsert({
        where: { feature },
        create: { feature, mode: was.mode, civilIds: was.civilIds, blockedCivilIds: was.blockedCivilIds },
        update: { mode: was.mode, civilIds: was.civilIds, blockedCivilIds: was.blockedCivilIds }
      });
    } else {
      await prisma.featureAccess.deleteMany({ where: { feature } });
    }
  }
}

async function cleanup(): Promise<void> {
  if (cleanedUp) return;
  cleanedUp = true;
  try {
    if (needsServer()) await restoreSwitches();
    await removeFixtures();
  } catch (e) {
    console.error("\nCleanup failed (run the script again, it removes leftovers first):", e);
  }
}

const needsServer = () => [1, 2, 3, 4].some(wanted);

// ================================================================== SECTION 1 — authentication and basics

async function section1(): Promise<void> {
  heading("1. API: authentication and request basics");
  await resetSwitches();
  const id = await farmer();

  await test(1, "No Authorization header -> 401 UNAUTHENTICATED", async () => {
    failure(await call("GET", "/legal", { auth: null }), 401, "UNAUTHENTICATED");
  });
  await test(1, "Basic scheme instead of Bearer -> 401 UNAUTHENTICATED", async () => {
    failure(await call("GET", "/legal", { auth: `Basic ${Buffer.from("user:pass").toString("base64")}` }), 401, "UNAUTHENTICATED");
  });
  await test(1, '"Bearer" with no key -> 401 UNAUTHENTICATED', async () => {
    failure(await call("GET", "/legal", { auth: "Bearer" }), 401, "UNAUTHENTICATED");
  });
  await test(1, "Key followed by extra text -> 401 UNAUTHENTICATED", async () => {
    failure(await call("GET", "/legal", { auth: `Bearer ${KEYS.valid} extra` }), 401, "UNAUTHENTICATED");
  });
  await test(1, "Unknown key -> 401 INVALID_API_KEY", async () => {
    failure(await call("GET", "/legal", { key: "shp_" + "x".repeat(43) }), 401, "INVALID_API_KEY");
  });
  await test(1, "Revoked key -> 401 INVALID_API_KEY", async () => {
    failure(await call("GET", "/legal", { key: KEYS.revoked }), 401, "INVALID_API_KEY");
  });
  await test(1, "A key revoked while in use stops working on the very next request", async () => {
    const key = generateApiKey();
    const client = await prisma.apiClient.create({ data: { name: `qa-sahel-live-${STAMP}`, keyHash: hashApiKey(key) } });
    success(await call("GET", "/legal", { key }));
    await prisma.apiClient.update({ where: { id: client.id }, data: { revokedAt: new Date() } });
    failure(await call("GET", "/legal", { key }), 401, "INVALID_API_KEY");
  });
  await test(1, '"bearer" and "BEARER" in any case are accepted', async () => {
    success(await call("GET", "/legal", { auth: `bearer ${KEYS.valid}` }));
    success(await call("GET", "/legal", { auth: `BEARER ${KEYS.valid}` }));
  });
  await test(1, "Bad key together with a bad civil ID -> the 401 comes first", async () => {
    failure(await call("GET", "/farmers/123", { key: "nope" }), 401, "INVALID_API_KEY");
  });

  const badIds: Array<[string, string]> = [
    ["11 digits", "12345678901"],
    ["13 digits", "1234567890123"],
    ["letters", "abcdefghijkl"],
    ["Arabic-Indic digits", "٢٩٠٠٠٠٠٠٠٠٠٠"],
    ["a space inside", "29000000 0000"],
    ["a trailing space", "290000000000 "]
  ];
  for (const [label, bad] of badIds) {
    await test(1, `Civil ID with ${label} -> 400 INVALID_CIVIL_ID on all three endpoints`, async () => {
      const seg = encodeURIComponent(bad);
      for (const res of [await call("GET", `/farmers/${seg}`), await call("GET", `/farmers/${seg}/declaration`), await call("PUT", `/farmers/${seg}/declaration`, { body: neu() })]) {
        const err = failure(res, 400, "INVALID_CIVIL_ID");
        assert(err.messageAr, "messageAr missing");
      }
    });
  }

  await test(1, "Unknown path -> 404, not a server error", async () => {
    const res = await call("GET", "/nope");
    assert(res.status === 404, `expected 404, got ${res.status}`);
  });
  await test(1, "Wrong method (DELETE, POST) -> 404/405, never 5xx", async () => {
    for (const [m, p] of [["DELETE", `/farmers/${id}`], ["POST", "/legal"], ["DELETE", `/farmers/${id}/declaration`]]) {
      const res = await call(m, p);
      assert(res.status === 404 || res.status === 405, `${m} ${p} gave ${res.status}`);
    }
  });
  await test(1, "Errors and successes are JSON, with Cache-Control: no-store", async () => {
    for (const res of [await call("GET", "/legal", { auth: null }), await call("GET", "/legal")]) {
      assert((res.headers.get("content-type") ?? "").includes("application/json"), "content-type is not JSON");
      assert((res.headers.get("cache-control") ?? "").includes("no-store"), `Cache-Control is "${res.headers.get("cache-control")}"`);
    }
  });
  await test(1, "Every error has the same shape: error.code, error.message (English) and, for farmers, error.messageAr", async () => {
    const e = failure(await getStatus(UNLISTED_ID), 404, "NOT_REGISTERED");
    assert(/[؀-ۿ]/.test(e.messageAr ?? ""), "messageAr is not Arabic");
    assert(!/[؀-ۿ]/.test(e.message), "message should be English");
  });
}

// ================================================================== SECTION 2 — GET /farmers/{civilId}

async function section2(): Promise<void> {
  heading("2. GET /farmers/{civilId}");
  await resetSwitches();

  await test(2, "NEW farmer (named): mode NEW, allowed, legal acceptance required, no ETag", async () => {
    const id = await farmer({ name: "QA New" });
    const res = await getStatus(id);
    const b = success(res);
    eq(b.civilId, id, "civilId");
    eq(b.name, "QA New", "name");
    eq(b.mode, "NEW", "mode");
    eq(b.allowed, true, "allowed");
    eq(b.blockedReason, null, "blockedReason");
    eq([b.transactionId, b.createdAt, b.updatedAt], [null, null, null], "transactionId / createdAt / updatedAt");
    eq(b.legal.acceptanceRequired, true, "legal.acceptanceRequired");
    eq(b.legal.currentVersion, LEGAL_VERSION, "legal.currentVersion");
    eq([b.legal.acceptedVersion, b.legal.acceptedAt], [null, null], "no acceptance yet");
    assert(res.headers.get("etag") === null, "a NEW farmer must not have an ETag");
  });
  await test(2, "Nameless farmer: name is null", async () => {
    const b = success(await getStatus(await farmer({ name: null })));
    eq(b.name, null, "name");
    eq(b.mode, "NEW", "mode");
  });
  await test(2, "UPDATE farmer: mode UPDATE, transactionId, timestamps, ETag, no acceptance required", async () => {
    const id = await farmer({ declared: true });
    const dbId = (await dbDecl(id))!.id;
    const res = await getStatus(id);
    const b = success(res);
    eq(b.mode, "UPDATE", "mode");
    eq(b.transactionId, dbId, "transactionId");
    assert(!Number.isNaN(Date.parse(b.createdAt)) && !Number.isNaN(Date.parse(b.updatedAt)), "createdAt / updatedAt are not dates");
    eq(b.legal.acceptanceRequired, false, "legal.acceptanceRequired");
    assert(/^"\d+-\d+"$/.test(res.headers.get("etag") ?? ""), `ETag looks wrong: ${res.headers.get("etag")}`);
  });
  await test(2, "Earlier legal acceptance is reported (acceptedVersion, acceptedAt)", async () => {
    const id = await farmer({ declared: true });
    await prisma.legalAcceptance.create({ data: { civilId: id, version: LEGAL_VERSION, textHash: "x", source: "qa" } });
    const b = success(await getStatus(id));
    eq(b.legal.acceptedVersion, LEGAL_VERSION, "acceptedVersion");
    assert(!Number.isNaN(Date.parse(b.legal.acceptedAt)), "acceptedAt is not a date");
  });
  await test(2, "Superuser who is not on the farmer list resolves like a farmer", async () => {
    const id = await superuser();
    const b = success(await getStatus(id));
    eq([b.name, b.mode, b.allowed], ["QA Superuser", "NEW", true], "name / mode / allowed");
  });
  await test(2, "Civil ID that is not on the list -> 404 NOT_REGISTERED (with Arabic message)", async () => {
    const e = failure(await getStatus(UNLISTED_ID), 404, "NOT_REGISTERED");
    assert(e.messageAr, "messageAr missing");
  });

  // ---- the switch matrix
  const matrix: Array<{ feature: Feature; kind: "NEW" | "UPDATE"; closed: string }> = [
    { feature: "REGISTRATION", kind: "NEW", closed: "REGISTRATION_CLOSED" },
    { feature: "UPDATES", kind: "UPDATE", closed: "UPDATES_CLOSED" }
  ];
  for (const { feature, kind, closed } of matrix) {
    const cases: Array<{ label: string; mode: Mode; listed: boolean | null; blocked: boolean; allowed: boolean }> = [
      { label: "ALL", mode: "ALL", listed: null, blocked: false, allowed: true },
      { label: "OFF", mode: "OFF", listed: null, blocked: false, allowed: false },
      { label: "SPECIFIC, civil ID listed", mode: "SPECIFIC", listed: true, blocked: false, allowed: true },
      { label: "SPECIFIC, civil ID not listed", mode: "SPECIFIC", listed: false, blocked: false, allowed: false },
      { label: "ALL, civil ID blocked", mode: "ALL", listed: null, blocked: true, allowed: false },
      { label: "SPECIFIC, listed AND blocked", mode: "SPECIFIC", listed: true, blocked: true, allowed: false }
    ];
    for (const c of cases) {
      await test(2, `${feature} switch ${c.label}: ${kind} farmer is ${c.allowed ? "allowed" : closed}`, async () => {
        await resetSwitches();
        const id = await farmer({ declared: kind === "UPDATE" });
        await setSwitch(feature, c.mode, c.listed === true ? [id] : c.listed === false ? [UNLISTED_ID] : [], c.blocked ? [id] : []);
        const b = success(await getStatus(id));
        eq(b.mode, kind, "mode");
        eq([b.allowed, b.blockedReason], [c.allowed, c.allowed ? null : closed], "allowed / blockedReason");
      });
    }
  }
  await test(2, "Switches are independent: registration OFF leaves an UPDATE farmer allowed, updates OFF leaves a NEW farmer allowed", async () => {
    await resetSwitches();
    await setSwitch("REGISTRATION", "OFF");
    eq(success(await getStatus(await farmer({ declared: true }))).allowed, true, "UPDATE farmer while registration is OFF");
    await resetSwitches();
    await setSwitch("UPDATES", "OFF");
    eq(success(await getStatus(await farmer())).allowed, true, "NEW farmer while updates are OFF");
  });
  await test(2, "Superuser is never shut out by the switches (both OFF)", async () => {
    await resetSwitches();
    const su = await superuser();
    await setSwitch("REGISTRATION", "OFF", [], [su]);
    await setSwitch("UPDATES", "OFF", [], [su]);
    eq(success(await getStatus(su)).allowed, true, "superuser allowed");
  });

  // ---- audit lock
  await test(2, "Audit started: allowed=false, blockedReason AUDIT_STARTED (switches ALL)", async () => {
    await resetSwitches();
    const id = await farmer({ declared: true });
    await prisma.audit.create({ data: { declarationId: (await dbDecl(id))!.id } });
    const b = success(await getStatus(id));
    eq([b.mode, b.allowed, b.blockedReason], ["UPDATE", false, "AUDIT_STARTED"], "mode / allowed / blockedReason");
  });
  await test(2, "Closed early: AUDIT_STARTED; reopened (closing cleared, no audit): allowed again", async () => {
    await resetSwitches();
    const id = await farmer({ declared: true });
    await prisma.declaration.update({ where: { civilId: id }, data: { closedAt: new Date(), closedByCivilId: "000000000001", closeComment: "qa" } });
    eq(success(await getStatus(id)).blockedReason, "AUDIT_STARTED", "while closed");
    await prisma.declaration.update({ where: { civilId: id }, data: { closedAt: null, closedByCivilId: null, closeComment: null } });
    const b = success(await getStatus(id));
    eq([b.allowed, b.blockedReason], [true, null], "after reopening");
  });
  await test(2, "The audit lock wins over the switches: audit + updates OFF still says AUDIT_STARTED", async () => {
    await resetSwitches();
    const id = await farmer({ declared: true });
    await prisma.audit.create({ data: { declarationId: (await dbDecl(id))!.id } });
    await setSwitch("UPDATES", "OFF");
    eq(success(await getStatus(id)).blockedReason, "AUDIT_STARTED", "blockedReason");
  });
  await resetSwitches();
}

// ================================================================== SECTION 3 — helper endpoints

async function section3(): Promise<void> {
  heading("3. Helper endpoints");

  await test(3, "GET /legal: version, 64-hex textHash that matches the text, heading, sections, confirmation", async () => {
    const b = success(await call("GET", "/legal"));
    eq(b.version, LEGAL_VERSION, "version");
    assert(/^[0-9a-f]{64}$/.test(b.textHash), "textHash is not a SHA-256");
    assert(b.heading && b.confirmation, "heading / confirmation missing");
    assert(Array.isArray(b.sections) && b.sections.length > 0, "no sections");
    for (const s of b.sections) assert(s.title && Array.isArray(s.paragraphs) && s.paragraphs.length > 0, `section without title or paragraphs: ${JSON.stringify(s).slice(0, 80)}`);
    const text = [b.heading, ...b.sections.flatMap((s: any) => [s.title, ...s.paragraphs]), b.confirmation].join("\n");
    eq(createHash("sha256").update(text, "utf8").digest("hex"), b.textHash, "textHash recomputed from the text");
  });
  await test(3, "GET /reference matches the form's lists and limits", async () => {
    const b = success(await call("GET", "/reference"));
    eq(b.animalTypes.map((a: any) => a.value), ANIMAL_TYPES.map((a) => a.value), "animal types");
    eq(b.gatheringPoints.map((g: any) => g.value), GATHERING_POINTS.map((g) => g.value), "gathering points");
    assert(b.animalTypes.every((a: any) => /[؀-ۿ]/.test(a.label)) && b.gatheringPoints.every((g: any) => /[؀-ۿ]/.test(g.label)), "labels are not Arabic");
    eq(
      [b.rules.minSiteDistanceMeters, b.rules.maxLocationsPerAnimalType, b.rules.maxCount, b.rules.lowHeadThreshold],
      [MIN_SITE_DISTANCE_METERS, 50, 10_000_000, LOW_HEAD_THRESHOLD],
      "rules"
    );
    for (const ok of ["99123456", "21234567", "51234567", "61234567"]) assert(new RegExp(b.rules.mobilePattern).test(ok), `mobilePattern rejects ${ok}`);
    for (const bad of ["19123456", "9912345", "991234567"]) assert(!new RegExp(b.rules.mobilePattern).test(bad), `mobilePattern accepts ${bad}`);
  });
  await test(3, "GET /legal and /reference need a key (401 without)", async () => {
    failure(await call("GET", "/legal", { auth: null }), 401, "UNAUTHENTICATED");
    failure(await call("GET", "/reference", { auth: null }), 401, "UNAUTHENTICATED");
  });
  await test(3, "GET /openapi.json is public and lists every endpoint", async () => {
    const b = success(await call("GET", "/openapi.json", { auth: null }));
    assert(String(b.openapi).startsWith("3."), "not an OpenAPI 3 document");
    for (const p of ["/farmers/{civilId}", "/farmers/{civilId}/declaration", "/legal", "/reference", "/locations/resolve"]) assert(b.paths[p], `path ${p} is missing`);
  });

  // ---- location resolving
  const resolves: Array<[string, string, [number, number]]> = [
    ["plain pair", "29.1234, 47.9876", [29.1234, 47.9876]],
    ["Arabic digits and separators", "٢٩٫١٢٣٤، ٤٧٫٩٨٧٦", [29.1234, 47.9876]],
    ["Google @lat,lng link", "https://www.google.com/maps/@29.3375,47.6581,17z", [29.3375, 47.6581]],
    ["Google ?q=lat,lng link", "https://www.google.com/maps?q=29.3375,47.6581", [29.3375, 47.6581]],
    ["Google place data (!3d!4d)", "https://www.google.com/maps/place/Farm/data=!3d29.3375!4d47.6581", [29.3375, 47.6581]],
    ["Google /search/lat,+lng link", "https://www.google.com/maps/search/29.35,+47.99", [29.35, 47.99]],
    ["Apple Maps ll= (wins over a place-name q=)", "https://maps.apple.com/?ll=29.3375,47.6581&q=Farm", [29.3375, 47.6581]]
  ];
  for (const [label, link, [lat, lng]] of resolves) {
    await test(3, `resolve: ${label}`, async () => {
      const b = success(await call("GET", `/locations/resolve?link=${encodeURIComponent(link)}`));
      eq([b.latitude, b.longitude], [lat, lng], "coordinates");
    });
  }
  const unresolved: Array<[string, string]> = [
    ["a place name only (?q=Brandenburg+Gate)", "https://maps.apple.com/?q=Brandenburg+Gate"],
    ["whole numbers only (29, 47)", "29, 47"],
    ["out of range (95.0, 47.0)", "95.0, 47.0"],
    ["a link on an unrelated host", "https://example.com/s/abc"],
    ["a look-alike host (goo.gl.evil.com)", "https://goo.gl.evil.com/maps/abc"],
    ["a short link with a user name", "https://user:pw@maps.app.goo.gl/abc"],
    ["a short link with a port", "http://maps.app.goo.gl:8080/abc"],
    ["an internal address", "http://169.254.169.254/latest/meta-data"]
  ];
  for (const [label, link] of unresolved) {
    await test(3, `resolve: ${label} -> 422 LOCATION_UNRESOLVED, quickly, without fetching`, async () => {
      const t0 = Date.now();
      const e = failure(await call("GET", `/locations/resolve?link=${encodeURIComponent(link)}`), 422, "LOCATION_UNRESOLVED");
      assert(e.messageAr, "messageAr missing");
      assert(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms: the server may have tried to fetch it`);
    });
  }
  await test(3, "resolve: link missing or blank -> 400 LINK_REQUIRED", async () => {
    failure(await call("GET", "/locations/resolve"), 400, "LINK_REQUIRED");
    failure(await call("GET", "/locations/resolve?link=%20%20"), 400, "LINK_REQUIRED");
  });
  await test(3, "resolve: link over 2048 characters -> 400 LINK_TOO_LONG", async () => {
    failure(await call("GET", `/locations/resolve?link=${"x".repeat(2049)}`), 400, "LINK_TOO_LONG");
  });
  if (flag("--network")) {
    await test(3, "resolve (internet): a dead maps.app.goo.gl link -> 422 within 20 s, not a hang", async () => {
      const t0 = Date.now();
      failure(await call("GET", `/locations/resolve?link=${encodeURIComponent(`https://maps.app.goo.gl/qa${STAMP}`)}`), 422, "LOCATION_UNRESOLVED");
      assert(Date.now() - t0 < 20_000, `took ${Date.now() - t0} ms`);
    });
  } else {
    console.log("  (skipped: short-link expansion needs the internet; add --network)");
  }
}

// ================================================================== SECTION 4 — PUT /farmers/{civilId}/declaration

const SQUARE = 111_195; // metres in one degree of latitude

async function section4(): Promise<void> {
  heading("4. PUT /farmers/{civilId}/declaration");
  await resetSwitches();

  // ---- 4.1 order of checks and body shape
  await test(4, "A closed farmer with a malformed body gets 403 first (switches are checked before the body)", async () => {
    const id = await farmer();
    await setSwitch("REGISTRATION", "ALL", [], [id]);
    failure(await put(id, undefined, { raw: "{not json" }), 403, "REGISTRATION_CLOSED");
    await resetSwitches();
  });
  await test(4, "A civil ID that is not on the list gets 404 even with a valid body", async () => {
    failure(await put(UNLISTED_ID, neu()), 404, "NOT_REGISTERED");
  });
  const f = await farmer(); // stays NEW while its requests are refused
  await test(4, "Empty body or invalid JSON -> 400 INVALID_JSON", async () => {
    failure(await put(f, undefined, { raw: "" }), 400, "INVALID_JSON");
    failure(await put(f, undefined, { raw: "{not json" }), 400, "INVALID_JSON");
  });
  await test(4, "Body that is null, an array or a string -> 400 INVALID_BODY", async () => {
    for (const raw of ["null", "[]", '"text"', "42"]) failure(await put(f, undefined, { raw }), 400, "INVALID_BODY");
  });
  await test(4, "Body over 1 MB -> 413 BODY_TOO_LARGE", async () => {
    try {
      failure(await put(f, undefined, { raw: JSON.stringify({ mobile: "99123456", pad: "x".repeat(1_200_000) }) }), 413, "BODY_TOO_LARGE");
    } catch (e) {
      if (e instanceof Fail) throw e;
      throw new Fail(`the connection failed instead of answering 413: ${(e as Error).message}`);
    }
  });
  await test(4, "Parsing comes before the legal check: bad mobile and no legal -> 422 VALIDATION_FAILED, not LEGAL_ACCEPTANCE_REQUIRED", async () => {
    invalid(await put(f, { mobile: "123", animalGroups: [group()] }), "INVALID_MOBILE", "mobile");
  });
  await test(4, "Several mistakes are all reported together", async () => {
    const d = invalid(await put(f, neu({ mobile: "123", animalGroups: [group("SHEEP_GOATS", [loc(0, { chippedCount: -1 }), loc(1, { gatheringPoint: "NOWHERE" })])] })), "INVALID_MOBILE", "mobile");
    assert(d.length >= 3, `expected at least 3 problems, got ${d.length}`);
  });

  // ---- 4.2 animal groups
  const groupCases: Array<[string, unknown, string, string]> = [
    ["animalGroups missing", undefined, "ANIMAL_GROUPS_REQUIRED", "animalGroups"],
    ["animalGroups empty", [], "ANIMAL_GROUPS_REQUIRED", "animalGroups"],
    ["animalGroups not an array", "SHEEP_GOATS", "ANIMAL_GROUPS_REQUIRED", "animalGroups"],
    ["a group that is not an object", ["x"], "INVALID_ANIMAL_TYPE", "animalGroups[0]"],
    ["an unknown animal type", [group("HORSES")], "INVALID_ANIMAL_TYPE", "animalGroups[0].animalType"],
    ["the same animal type twice", [group(), group()], "DUPLICATE_ANIMAL_TYPE", "animalGroups[1].animalType"],
    ["a group with no locations", [{ animalType: "SHEEP_GOATS", locations: [] }], "LOCATIONS_REQUIRED", "animalGroups[0].locations"],
    ["a group with locations missing", [{ animalType: "SHEEP_GOATS" }], "LOCATIONS_REQUIRED", "animalGroups[0].locations"],
    ["a location that is not an object", [group("SHEEP_GOATS", ["x"])], "INVALID_LOCATION", "animalGroups[0].locations[0]"],
    ["51 locations in one group", [group("SHEEP_GOATS", Array.from({ length: 51 }, (_, i) => loc(i, { chippedCount: 1, males: 0 })))], "TOO_MANY_LOCATIONS", "animalGroups[0].locations"]
  ];
  for (const [label, groups, code, p] of groupCases) {
    await test(4, `Rejected: ${label} -> ${code}`, async () => {
      invalid(await put(f, neu({ animalGroups: groups })), code, p);
    });
  }
  await test(4, "50 locations in one group are accepted and stored", async () => {
    const id = await farmer();
    const b = success(await put(id, neu({ animalGroups: [group("SHEEP_GOATS", Array.from({ length: 50 }, (_, i) => loc(i, { chippedCount: 1, males: 0 })))] })), 201);
    eq(b.declaration.animalGroups[0].locations.length, 50, "stored locations");
  });
  await test(4, "Groups sent as camels, then sheep are stored and returned as sheep and goats, camels", async () => {
    const id = await farmer();
    const b = success(await put(id, neu({ animalGroups: [group("CAMELS"), group("SHEEP_GOATS", [loc(5)])] })), 201);
    eq(b.declaration.animalGroups.map((g: any) => g.animalType), ["SHEEP_GOATS", "CAMELS"], "order in the response");
    eq(success(await getDecl(id)).animalGroups.map((g: any) => g.animalType), ["SHEEP_GOATS", "CAMELS"], "order from GET");
  });
  await test(4, "All three animal types in one declaration", async () => {
    const id = await farmer();
    const b = success(await put(id, neu({ animalGroups: [group("SHEEP_GOATS"), group("CAMELS", [loc(3)]), group("COWS", [loc(6)])] })), 201);
    eq(b.declaration.animalGroups.map((g: any) => g.animalType), ["SHEEP_GOATS", "CAMELS", "COWS"], "animal types");
  });

  // ---- 4.3 name
  await test(4, "Nameless farmer: no name -> 422 NAME_REQUIRED; blank, too long or not text -> INVALID_NAME; a good name is stored", async () => {
    const id = await farmer({ name: null });
    eq(success(await getStatus(id)).nameRequired, true, "nameRequired before a name is stored");
    failure(await put(id, neu()), 422, "NAME_REQUIRED");
    failure(await put(id, neu({ name: "" })), 422, "NAME_REQUIRED");
    invalid(await put(id, neu({ name: "   " })), "INVALID_NAME", "name");
    invalid(await put(id, neu({ name: "x".repeat(201) })), "INVALID_NAME", "name");
    invalid(await put(id, neu({ name: 123 })), "INVALID_NAME", "name");
    eq(await dbDecl(id), null, "nothing may be stored by the refused requests");
    const b = success(await put(id, neu({ name: "  QA   Nameless  Farmer " })), 201);
    eq(b.declaration.name, "QA Nameless Farmer", "name is trimmed and spaces collapsed");
    eq((await prisma.citizen.findUnique({ where: { civilId: id } }))!.name, "QA Nameless Farmer", "the farmer list now has the name");
    eq(success(await getStatus(id)).nameRequired, false, "nameRequired once a name is stored");
  });
  await test(4, "A name sent for a farmer who already has one replaces it, on the declaration and the farmer list", async () => {
    const id = await farmer({ name: "Original Name" });
    const listName = async () => (await prisma.citizen.findUnique({ where: { civilId: id } }))!.name;
    const b = success(await put(id, neu({ name: "Paci Name" })), 201);
    eq(b.declaration.name, "Paci Name", "declaration name");
    eq(await listName(), "Paci Name", "farmer list name");
    // a change of name alone is still stored
    success(await put(id, upd({ name: "Newer Name" })));
    eq(success(await getDecl(id)).name, "Newer Name", "name after a name-only change");
    eq(await listName(), "Newer Name", "farmer list name after a name-only change");
    // without a name the stored one is kept
    success(await put(id, upd()));
    eq(success(await getDecl(id)).name, "Newer Name", "stored name is kept");
  });

  // ---- 4.4 phone numbers (chained updates on one farmer)
  const phoneFarmer = await farmer({ declared: true });
  const goodPhones: Array<[string, string]> = [
    ["99123456", "99123456"],
    ["+965 9912 3456", "99123456"],
    ["00965 99123456", "99123456"],
    ["96599123456", "99123456"],
    ["٩٩١٢٣٤٥٦", "99123456"],
    ["22345678", "22345678"],
    ["51234567", "51234567"],
    ["61234567", "61234567"]
  ];
  for (const [input, stored] of goodPhones) {
    await test(4, `mobile ${JSON.stringify(input)} is accepted and stored as ${stored}`, async () => {
      eq(success(await put(phoneFarmer, upd({ mobile: input }))).declaration.mobile, stored, "stored mobile");
    });
  }
  const badPhones: Array<[string, unknown, string]> = [
    ["7 digits", "9912345", "INVALID_MOBILE"],
    ["9 digits", "991234567", "INVALID_MOBILE"],
    ["prefix 1", "19123456", "INVALID_MOBILE"],
    ["prefix 3", "39123456", "INVALID_MOBILE"],
    ["prefix 4", "49123456", "INVALID_MOBILE"],
    ["prefix 7", "79123456", "INVALID_MOBILE"],
    ["prefix 8", "89123456", "INVALID_MOBILE"],
    ["letters", "abcdefgh", "INVALID_MOBILE"],
    ["965 followed by 7 digits", "9659912345", "INVALID_MOBILE"],
    ["empty text", "", "MOBILE_REQUIRED"],
    ["blank text", "   ", "MOBILE_REQUIRED"],
    ["a JSON number", 99123456, "MOBILE_REQUIRED"],
    ["null", null, "MOBILE_REQUIRED"]
  ];
  for (const [label, value, code] of badPhones) {
    await test(4, `mobile rejected: ${label} -> ${code}`, async () => {
      invalid(await put(phoneFarmer, upd({ mobile: value })), code, "mobile");
    });
  }
  await test(4, "mobile missing -> MOBILE_REQUIRED", async () => {
    invalid(await put(phoneFarmer, { animalGroups: [group()] }), "MOBILE_REQUIRED", "mobile");
  });
  await test(4, "mobile2: absent, null and empty are accepted (stored as null); a valid number is stored", async () => {
    for (const v of [undefined, null, ""]) eq(success(await put(phoneFarmer, upd({ mobile2: v }))).declaration.mobile2, null, `mobile2 ${JSON.stringify(v)}`);
    eq(success(await put(phoneFarmer, upd({ mobile2: "+965 5512 3456" }))).declaration.mobile2, "55123456", "stored mobile2");
  });
  await test(4, "mobile2 invalid (bad number, or a JSON number) -> INVALID_MOBILE at mobile2", async () => {
    invalid(await put(phoneFarmer, upd({ mobile2: "123" })), "INVALID_MOBILE", "mobile2");
    invalid(await put(phoneFarmer, upd({ mobile2: 55123456 })), "INVALID_MOBILE", "mobile2");
  });
  for (const [label, mobile, mobile2] of [
    ["the same digits", "99123456", "99123456"],
    ["the same number written with +965 and spaces", "99123456", "+965 9912 3456"],
    ["the same number with 00965", "99123456", "00965 99123456"],
    ["the same number in Arabic digits", "99123456", "٩٩١٢٣٤٥٦"]
  ] as Array<[string, string, string]>) {
    await test(4, `mobile2 equal to mobile (${label}) -> 422 SAME_MOBILE at mobile2`, async () => {
      invalid(await put(phoneFarmer, upd({ mobile, mobile2 })), "SAME_MOBILE", "mobile2");
    });
  }
  await test(4, "mobile2 that differs from mobile in the last digit is accepted", async () => {
    eq(success(await put(phoneFarmer, upd({ mobile: "99123456", mobile2: "99123457" }))).declaration.mobile2, "99123457", "stored mobile2");
  });

  // ---- 4.5 legal acceptance
  await test(4, "First declaration without legal, or legal: null -> 422 LEGAL_ACCEPTANCE_REQUIRED; nothing is stored", async () => {
    const id = await farmer();
    failure(await put(id, upd()), 422, "LEGAL_ACCEPTANCE_REQUIRED");
    failure(await put(id, upd({ legal: null })), 422, "LEGAL_ACCEPTANCE_REQUIRED");
    eq(await dbDecl(id), null, "nothing stored");
  });
  const badLegal: Array<[string, unknown]> = [
    ["accepted false", { accepted: false, version: LEGAL_VERSION }],
    ['accepted as the text "true"', { accepted: "true", version: LEGAL_VERSION }],
    ["no version", { accepted: true }],
    ["blank version", { accepted: true, version: "  " }],
    ["not an object", "yes"]
  ];
  for (const [label, legal] of badLegal) {
    await test(4, `legal rejected: ${label} -> LEGAL_ACCEPTANCE_REQUIRED at legal`, async () => {
      invalid(await put(await farmer(), neu({ legal })), "LEGAL_ACCEPTANCE_REQUIRED", "legal");
    });
  }
  await test(4, "Wrong legal version -> 409 LEGAL_VERSION_MISMATCH (new and update)", async () => {
    failure(await put(await farmer(), neu({ legal: { accepted: true, version: "0.9" } })), 409, "LEGAL_VERSION_MISMATCH");
    failure(await put(await farmer({ declared: true }), upd({ legal: { accepted: true, version: "0.9" } })), 409, "LEGAL_VERSION_MISMATCH");
  });
  await test(4, "Acceptance is recorded once per version, with the API client's name as source", async () => {
    const id = await farmer();
    success(await put(id, neu()), 201);
    success(await put(id, neu({ mobile: "55123456" })));
    const rows = await prisma.legalAcceptance.findMany({ where: { civilId: id } });
    eq(rows.length, 1, "number of acceptance rows");
    eq([rows[0].version, rows[0].source], [LEGAL_VERSION, KEYS.clientName], "version / source");
    assert(/^[0-9a-f]{64}$/.test(rows[0].textHash), "textHash not stored");
  });

  // ---- 4.6 counts (an existing farmer: updates need no legal)
  const countFarmer = await farmer({ declared: true });
  const before = (await getDecl(countFarmer)).headers.get("etag");
  type Case = [string, Record<string, unknown>, string, string];
  const countRejects: Case[] = [
    ["chippedCount 10,000,001", { chippedCount: 10_000_001 }, "INVALID_COUNT", "chippedCount"],
    ["chippedCount -1", { chippedCount: -1 }, "INVALID_COUNT", "chippedCount"],
    ["chippedCount 30.5", { chippedCount: 30.5 }, "INVALID_COUNT", "chippedCount"],
    ['chippedCount "abc"', { chippedCount: "abc" }, "INVALID_COUNT", "chippedCount"],
    ["chippedCount null", { chippedCount: null }, "INVALID_COUNT", "chippedCount"],
    ["chippedCount true", { chippedCount: true }, "INVALID_COUNT", "chippedCount"],
    ["chippedCount missing", { chippedCount: undefined }, "INVALID_COUNT", "chippedCount"],
    ["males 10,000,001", { males: 10_000_001 }, "INVALID_COUNT", "males"],
    ["males -1", { males: -1 }, "INVALID_COUNT", "males"],
    ["males 5.5", { males: 5.5 }, "INVALID_COUNT", "males"],
    ['males "abc"', { males: "abc" }, "INVALID_COUNT", "males"],
    ["males null", { males: null }, "INVALID_COUNT", "males"],
    ["males missing", { males: undefined }, "INVALID_COUNT", "males"],
    ["numTenders -1", { numTenders: -1 }, "INVALID_COUNT", "numTenders"],
    ["numTenders 1.5", { numTenders: 1.5 }, "INVALID_COUNT", "numTenders"],
    ['numTenders "x"', { numTenders: "x" }, "INVALID_COUNT", "numTenders"],
    ["numTenders missing", { numTenders: undefined }, "INVALID_COUNT", "numTenders"],
    ["females -1", { females: -1 }, "INVALID_COUNT", "females"],
    ['females "abc"', { females: "abc" }, "INVALID_COUNT", "females"],
    ["males above chippedCount, females left out", { males: 130 }, "COUNT_MISMATCH", "males"],
    ["males + females not equal to chippedCount", { males: 10, females: 100 }, "COUNT_MISMATCH", "females"]
  ];
  for (const [label, o, code, field] of countRejects) {
    await test(4, `Count rejected: ${label} -> ${code}`, async () => {
      invalid(await put(countFarmer, upd({ animalGroups: [group("SHEEP_GOATS", [loc(0, o)])] })), code, `animalGroups[0].locations[0].${field}`);
    });
  }
  await test(4, "None of the refused requests above changed the stored declaration (ETag unchanged)", async () => {
    eq((await getDecl(countFarmer)).headers.get("etag"), before, "ETag");
  });
  const countAccepts: Array<[string, Record<string, unknown>, [number, number, number]]> = [
    ['counts as text "30" and "2"', { chippedCount: "30", males: "2" }, [30, 2, 28]],
    ["counts in Arabic digits ٣٠ and ٢", { chippedCount: "٣٠", males: "٢" }, [30, 2, 28]],
    ["zero heads", { chippedCount: 0, males: 0 }, [0, 0, 0]],
    ["the maximum, 10,000,000", { chippedCount: 10_000_000, males: 0 }, [10_000_000, 0, 10_000_000]],
    ["females null is computed", { chippedCount: 120, males: 10, females: null }, [120, 10, 110]],
    ["females sent and consistent", { chippedCount: 120, males: 10, females: 110 }, [120, 10, 110]]
  ];
  for (const [label, o, [c, m, fe]] of countAccepts) {
    await test(4, `Count accepted: ${label}`, async () => {
      const l = success(await put(countFarmer, upd({ animalGroups: [group("SHEEP_GOATS", [loc(0, o)])] }))).declaration.animalGroups[0].locations[0];
      eq([l.chippedCount, l.males, l.females], [c, m, fe], "stored chipped / males / females");
    });
  }
  await test(4, `Low-head flag: ${LOW_HEAD_THRESHOLD - 1} heads is flagged, ${LOW_HEAD_THRESHOLD} is not`, async () => {
    success(await put(countFarmer, upd({ animalGroups: [group("SHEEP_GOATS", [loc(0, { chippedCount: LOW_HEAD_THRESHOLD - 1, males: 2 })])] })));
    eq((await dbDecl(countFarmer))!.lowHeadCount, true, `lowHeadCount at ${LOW_HEAD_THRESHOLD - 1}`);
    success(await put(countFarmer, upd({ animalGroups: [group("SHEEP_GOATS", [loc(0, { chippedCount: LOW_HEAD_THRESHOLD, males: 2 })])] })));
    eq((await dbDecl(countFarmer))!.lowHeadCount, false, `lowHeadCount at ${LOW_HEAD_THRESHOLD}`);
  });
  await test(4, "Male limit is not enforced at submit (50 males among 100 heads is accepted; it is only an audit warning)", async () => {
    success(await put(countFarmer, upd({ animalGroups: [group("SHEEP_GOATS", [loc(0, { chippedCount: 100, males: 50 })])] })), 200);
  });

  // ---- 4.7 gathering point, link and coordinates
  await test(4, "All five gathering points are accepted", async () => {
    const id = await farmer();
    const b = success(await put(id, neu({ animalGroups: [group("SHEEP_GOATS", GATHERING_POINTS.map((g, i) => loc(i, { gatheringPoint: g.value, chippedCount: 10, males: 1 })))] })), 201);
    eq(b.declaration.animalGroups[0].locations.map((l: any) => l.gatheringPoint), GATHERING_POINTS.map((g) => g.value), "stored points");
  });
  for (const [label, value] of [["unknown", "MARS"], ["empty", ""], ["missing", undefined], ["a number", 3]] as Array<[string, unknown]>) {
    await test(4, `Gathering point ${label} -> INVALID_GATHERING_POINT`, async () => {
      invalid(await put(f, neu({ animalGroups: [group("SHEEP_GOATS", [loc(0, { gatheringPoint: value })])] })), "INVALID_GATHERING_POINT", "animalGroups[0].locations[0].gatheringPoint");
    });
  }
  for (const [label, value] of [["missing", undefined], ["empty", ""], ["blank", "   "], ["over 2048 characters", "1".repeat(2049)], ["not text", 42]] as Array<[string, unknown]>) {
    await test(4, `locationLink ${label} -> LOCATION_LINK_REQUIRED (even when coordinates are sent)`, async () => {
      invalid(await put(f, neu({ animalGroups: [group("SHEEP_GOATS", [loc(0, { locationLink: value, latitude: 29.3375, longitude: 47.6581 })])] })), "LOCATION_LINK_REQUIRED", "animalGroups[0].locations[0].locationLink");
    });
  }
  const badCoords: Array<[string, Record<string, unknown>]> = [
    ["only latitude", { latitude: 29.3 }],
    ["only longitude", { longitude: 47.6 }],
    ["latitude as text", { latitude: "29.3", longitude: 47.6 }],
    ["latitude 91", { latitude: 91, longitude: 47.6 }],
    ["latitude -91", { latitude: -91, longitude: 47.6 }],
    ["longitude 181", { latitude: 29.3, longitude: 181 }]
  ];
  for (const [label, o] of badCoords) {
    await test(4, `Coordinates rejected: ${label} -> INVALID_COORDINATES`, async () => {
      invalid(await put(f, neu({ animalGroups: [group("SHEEP_GOATS", [loc(0, o)])] })), "INVALID_COORDINATES", "animalGroups[0].locations[0].latitude");
    });
  }
  await test(4, "A link that cannot be read, with no coordinates -> LOCATION_UNRESOLVED on that location only", async () => {
    const d = invalid(await put(f, neu({ animalGroups: [group("SHEEP_GOATS", [loc(0), loc(1, { locationLink: "https://example.com/not-a-map" })])] })), "LOCATION_UNRESOLVED", "animalGroups[0].locations[1].locationLink");
    eq(d.length, 1, "number of problems");
  });
  await test(4, "Coordinates are read from the link and stored; an Arabic-digit link is stored with plain digits", async () => {
    const id = await farmer();
    const b = success(await put(id, neu({ animalGroups: [group("SHEEP_GOATS", [loc(0, { locationLink: "٢٩٫٣٣٧٥، ٤٧٫٦٥٨١" })])] })), 201);
    const l = b.declaration.animalGroups[0].locations[0];
    eq([l.latitude, l.longitude, l.locationLink], [29.3375, 47.6581, "29.3375, 47.6581"], "latitude / longitude / locationLink");
  });
  await test(4, "Explicit coordinates are stored as sent", async () => {
    const id = await farmer();
    const l = success(await put(id, neu({ animalGroups: [group("SHEEP_GOATS", [loc(0, { locationLink: "https://maps.google.com/?q=x", latitude: 29.5, longitude: 48.1 })])] })), 201).declaration.animalGroups[0].locations[0];
    eq([l.latitude, l.longitude], [29.5, 48.1], "latitude / longitude");
  });
  await test(4, "Coordinates sent with link text: only useful text is stored (a web link or coordinates); anything else is replaced by the coordinates", async () => {
    const id = await farmer();
    const stored = async (text: string, lat: number, lng: number, status: number) =>
      success(await put(id, neu({ animalGroups: [group("SHEEP_GOATS", [loc(0, { locationLink: text, latitude: lat, longitude: lng })])] })), status).declaration.animalGroups[0].locations[0];
    eq((await stored("hello", 29.5, 48.1, 201)).locationLink, "29.500000, 48.100000", 'meaningless text "hello"');
    eq((await stored("near the big tree", 29.5, 48.1, 200)).locationLink, "29.500000, 48.100000", "a sentence without coordinates");
    eq((await stored("https://maps.app.goo.gl/AbCdEf123", 29.5, 48.1, 200)).locationLink, "https://maps.app.goo.gl/AbCdEf123", "a map link is kept as sent");
    eq((await stored("Dropped pin https://maps.app.goo.gl/AbCdEf123", 29.5, 48.1, 200)).locationLink, "https://maps.app.goo.gl/AbCdEf123", "words around a map link are dropped, the link is kept");
    eq((await stored("29.5, 48.1", 29.5, 48.1, 200)).locationLink, "29.5, 48.1", "coordinates written as text are kept as sent");
    const again = await put(id, upd({ animalGroups: [group("SHEEP_GOATS", [loc(0, { locationLink: "29.5, 48.1", latitude: 29.5, longitude: 48.1 })])] }));
    eq(success(again, 200).result, "UNCHANGED", "sending the same thing again");
    const hello = { animalGroups: [group("SHEEP_GOATS", [loc(0, { locationLink: "hello", latitude: 29.5, longitude: 48.1 })])] };
    success(await put(id, upd(hello)), 200);
    eq(success(await put(id, upd(hello)), 200).result, "UNCHANGED", "the same meaningless text sent twice is not a change");
  });
  await observe(4, "Coordinates outside Kuwait (0, 0)", async () => {
    const res = await put(await farmer(), neu({ animalGroups: [group("SHEEP_GOATS", [loc(0, { locationLink: "0, 0", latitude: 0, longitude: 0 })])] }));
    return `HTTP ${res.status}: ${res.status === 201 ? "accepted. There is no check that a site is inside Kuwait." : "refused"}`;
  });

  // ---- 4.8 minimum distance between sites
  const at = (metres: number) => ({ latitude: 29.3375 + metres / SQUARE, longitude: 47.6581 });
  await test(4, `Two sites of one type ~95 m apart -> LOCATIONS_TOO_CLOSE on both; ~105 m apart is accepted (rule: ${MIN_SITE_DISTANCE_METERS} m)`, async () => {
    const mk = (m: number) => neu({ animalGroups: [group("SHEEP_GOATS", [loc(0, { ...at(0) }), loc(1, { ...at(m) })])] });
    const d = invalid(await put(f, mk(95)), "LOCATIONS_TOO_CLOSE", "animalGroups[0].locations[0].locationLink");
    assert(d.some((x) => x.path === "animalGroups[0].locations[1].locationLink" && x.code === "LOCATIONS_TOO_CLOSE"), "the second location is not flagged");
    success(await put(await farmer(), mk(105)), 201);
  });
  await test(4, "Three sites where only 1 and 2 are close: only those two are flagged", async () => {
    const d = invalid(await put(f, neu({ animalGroups: [group("SHEEP_GOATS", [loc(0, { ...at(0) }), loc(1, { ...at(95) }), loc(2, { ...at(5000) })])] })), "LOCATIONS_TOO_CLOSE");
    eq(d.filter((x) => x.code === "LOCATIONS_TOO_CLOSE").map((x) => x.path).sort(), ["animalGroups[0].locations[0].locationLink", "animalGroups[0].locations[1].locationLink"], "flagged paths");
  });
  await test(4, "The same coordinates under different animal types are fine", async () => {
    success(await put(await farmer(), neu({ animalGroups: [group("SHEEP_GOATS", [loc(0, { ...at(0) })]), group("CAMELS", [loc(0, { ...at(0) })])] })), 201);
  });
  await observe(4, "Distance errors only appear after the other mistakes are fixed", async () => {
    const res = await put(f, neu({ animalGroups: [group("SHEEP_GOATS", [loc(0, { ...at(0), chippedCount: -1 }), loc(1, { ...at(95) })])] }));
    const d = invalid(res, "INVALID_COUNT");
    const tooClose = d.some((x) => x.code === "LOCATIONS_TOO_CLOSE");
    return tooClose ? "distance errors are reported together with the others" : "a first request reports the counts only; the distance error shows on the next request. Sahel's form must handle two rounds.";
  });

  // ---- 4.9 save semantics: created / unchanged / updated, ETags and preconditions
  await test(4, "First PUT -> 201 CREATED with ETag and Location; stored in the database; GET returns the same data and ETag", async () => {
    const id = await farmer();
    const res = await put(id, neu());
    const b = success(res, 201);
    eq(b.result, "CREATED", "result");
    const row = (await dbDecl(id))!;
    eq(b.transactionId, row.id, "transactionId");
    assert(/^"\d+-\d+"$/.test(res.headers.get("etag") ?? ""), "ETag missing or malformed");
    eq(res.headers.get("location"), `/api/v1/farmers/${id}/declaration`, "Location");
    const got = await getDecl(id);
    eq(got.headers.get("etag"), res.headers.get("etag"), "GET ETag equals the PUT ETag");
    eq(got.body.animalGroups, b.declaration.animalGroups, "GET data equals the PUT data");
  });
  await test(4, "Identical PUT again -> 200 UNCHANGED, same ETag, no revision", async () => {
    const id = await farmer();
    const first = await put(id, neu());
    const again = await put(id, neu());
    eq(success(again).result, "UNCHANGED", "result");
    eq(again.headers.get("etag"), first.headers.get("etag"), "ETag");
    eq((await dbDecl(id))!.revisions.length, 0, "revisions");
  });
  await test(4, "A change -> 200 UPDATED, new ETag, and the old version is kept as a revision with a diff", async () => {
    const id = await farmer();
    const first = await put(id, neu());
    const res = await put(id, upd({ animalGroups: [group("SHEEP_GOATS", [loc(0, { chippedCount: 200, males: 10 })])] }));
    eq(success(res).result, "UPDATED", "result");
    assert(res.headers.get("etag") !== first.headers.get("etag"), "ETag did not change");
    const revisions = (await dbDecl(id))!.revisions;
    eq(revisions.length, 1, "revisions");
    assert(revisions[0].changes !== null, "revision has no diff (changes)");
    eq((revisions[0].locations as any)[0].locations[0].chippedCount, 120, "the revision holds the old count");
  });
  await observe(4, "The same sites sent in a different order", async () => {
    const id = await farmer();
    await put(id, neu({ animalGroups: [group("SHEEP_GOATS", [loc(0), loc(1, { chippedCount: 50, males: 2 })])] }));
    const res = await put(id, upd({ animalGroups: [group("SHEEP_GOATS", [loc(1, { chippedCount: 50, males: 2 }), loc(0)])] }));
    return `result ${res.body?.result}: the order of sites is part of the content, so a reordering counts as a change (and a revision).`;
  });
  await test(4, "If-None-Match: * -> 201 on a first submission, 412 when a declaration already exists", async () => {
    const id = await farmer();
    success(await put(id, neu(), { headers: { "If-None-Match": "*" } }), 201);
    failure(await put(id, upd(), { headers: { "If-None-Match": "*" } }), 412, "PRECONDITION_FAILED");
  });
  await test(4, "A retry of a first submission whose answer was lost is safe (If-None-Match: * twice -> 201 then 412)", async () => {
    const id = await farmer();
    eq((await put(id, neu(), { headers: { "If-None-Match": "*" } })).status, 201, "first");
    eq((await put(id, neu(), { headers: { "If-None-Match": "*" } })).status, 412, "second");
    eq(await prisma.declaration.count({ where: { civilId: id } }), 1, "declarations");
  });
  await test(4, "If-Match: a stale ETag -> 412 and nothing changes; the right ETag, *, and a weak W/ copy -> 200", async () => {
    const id = await farmer();
    const created = await put(id, neu());
    const etag = created.headers.get("etag")!;
    const changed = (n: number) => upd({ animalGroups: [group("SHEEP_GOATS", [loc(0, { chippedCount: n, males: 5 })])] });
    failure(await put(id, changed(150), { headers: { "If-Match": '"1-1"' } }), 412, "PRECONDITION_FAILED");
    eq((await dbDecl(id))!.revisions.length, 0, "a refused update must not write a revision");
    eq((await getDecl(id)).headers.get("etag"), etag, "ETag after the refusal");
    eq(success(await put(id, changed(150), { headers: { "If-Match": etag } })).result, "UPDATED", "right ETag");
    eq(success(await put(id, changed(160), { headers: { "If-Match": "*" } })).result, "UPDATED", "If-Match: *");
    const current = (await getDecl(id)).headers.get("etag")!;
    eq(success(await put(id, changed(170), { headers: { "If-Match": `W/${current}` } })).result, "UPDATED", "weak ETag");
  });
  await test(4, "If-Match on a farmer with no declaration -> 412 (with a legal acceptance, so only the precondition is at fault)", async () => {
    const id = await farmer();
    failure(await put(id, neu(), { headers: { "If-Match": "*" } }), 412, "PRECONDITION_FAILED");
    failure(await put(id, neu(), { headers: { "If-Match": '"5-5"' } }), 412, "PRECONDITION_FAILED");
    eq(await dbDecl(id), null, "nothing stored");
  });

  // ---- 4.10 concurrency
  await test(4, "5 identical first submissions at the same moment: exactly one 201, the rest 200, one declaration, no 5xx (3 rounds)", async () => {
    for (let round = 1; round <= 3; round++) {
      const id = await farmer();
      const rs = await Promise.all(Array.from({ length: 5 }, () => put(id, neu())));
      assert(rs.every((r) => r.status < 500), `round ${round}: server error ${rs.map((r) => r.status)}`);
      eq(rs.filter((r) => r.status === 201).length, 1, `round ${round}: number of 201s (statuses ${rs.map((r) => r.status)})`);
      assert(rs.filter((r) => r.status !== 201).every((r) => r.status === 200), `round ${round}: unexpected statuses ${rs.map((r) => r.status)}`);
      eq(await prisma.declaration.count({ where: { civilId: id } }), 1, `round ${round}: declarations`);
      eq((await dbDecl(id))!.revisions.length, 0, `round ${round}: revisions`);
    }
  });
  await test(4, "6 different updates at the same moment: all 200, one revision per real change, final data is one of them", async () => {
    const id = await farmer({ declared: true });
    const sizes = [201, 202, 203, 204, 205, 206];
    const rs = await Promise.all(sizes.map((n) => put(id, upd({ animalGroups: [group("SHEEP_GOATS", [loc(0, { chippedCount: n, males: 5 })])] }))));
    assert(rs.every((r) => r.status === 200), `statuses ${rs.map((r) => r.status)}`);
    const row = (await dbDecl(id))!;
    eq(row.revisions.length, rs.filter((r) => r.body.result === "UPDATED").length, "revisions vs UPDATED results");
    assert(sizes.includes(row.animalGroups[0].locations[0].chippedCount), "the stored data is not any of the submissions");
  });
  await test(4, "Updates racing with the audit starting: only 200 or 403, never 5xx; afterwards edits are refused and change nothing", async () => {
    const id = await farmer({ declared: true });
    const declId = (await dbDecl(id))!.id;
    const sizes = [301, 302, 303, 304, 305, 306, 307, 308];
    const burst = Promise.all(sizes.map((n) => put(id, upd({ animalGroups: [group("SHEEP_GOATS", [loc(0, { chippedCount: n, males: 5 })])] }))));
    await new Promise((r) => setTimeout(r, 40));
    await prisma.audit.create({ data: { declarationId: declId } });
    const rs = await burst;
    assert(rs.every((r) => r.status === 200 || r.status === 403), `statuses ${rs.map((r) => r.status)}`);
    const kept = (await dbDecl(id))!.animalGroups[0].locations[0].chippedCount;
    failure(await put(id, upd({ animalGroups: [group("SHEEP_GOATS", [loc(0, { chippedCount: 999, males: 5 })])] })), 403, "AUDIT_STARTED");
    eq((await dbDecl(id))!.animalGroups[0].locations[0].chippedCount, kept, "stored count after the refused edit");
  });

  // ---- 4.11 GET declaration
  await test(4, "GET declaration: 404 DECLARATION_NOT_FOUND before any declaration (also for a civil ID not on the list)", async () => {
    failure(await getDecl(await farmer()), 404, "DECLARATION_NOT_FOUND");
    failure(await getDecl(UNLISTED_ID), 404, "DECLARATION_NOT_FOUND");
  });
  await test(4, "GET declaration still works while every switch is OFF (reading is never blocked)", async () => {
    const id = await farmer({ declared: true });
    await setSwitch("REGISTRATION", "OFF");
    await setSwitch("UPDATES", "OFF");
    const b = success(await getDecl(id));
    eq([b.civilId, b.transactionId > 0], [id, true], "civilId / transactionId");
    await resetSwitches();
  });

  // ---- 4.12 the switches at PUT time
  await test(4, "Registration OFF: a NEW farmer gets 403 REGISTRATION_CLOSED (with Arabic message), an UPDATE farmer can still edit", async () => {
    await resetSwitches();
    await setSwitch("REGISTRATION", "OFF");
    const id = await farmer();
    const e = failure(await put(id, neu()), 403, "REGISTRATION_CLOSED");
    assert(e.messageAr, "messageAr missing");
    eq(await dbDecl(id), null, "nothing stored");
    success(await put(await farmer({ declared: true }), upd({ mobile: "55123456" })));
    await resetSwitches();
  });
  await test(4, "Updates OFF: an UPDATE farmer gets 403 UPDATES_CLOSED and nothing changes; a NEW farmer can still register", async () => {
    await resetSwitches();
    await setSwitch("UPDATES", "OFF");
    const id = await farmer({ declared: true });
    const e = failure(await put(id, upd({ mobile: "55123456" })), 403, "UPDATES_CLOSED");
    assert(e.messageAr, "messageAr missing");
    eq((await dbDecl(id))!.mobile, "99123456", "mobile unchanged");
    success(await put(await farmer(), neu()), 201);
    await resetSwitches();
  });
  await test(4, "Blocked civil ID is refused even when the mode is ALL", async () => {
    const id = await farmer();
    await setSwitch("REGISTRATION", "ALL", [], [id]);
    failure(await put(id, neu()), 403, "REGISTRATION_CLOSED");
    await resetSwitches();
  });
  await test(4, "SPECIFIC mode: the listed farmer can submit, another cannot", async () => {
    const listed = await farmer();
    const other = await farmer();
    await setSwitch("REGISTRATION", "SPECIFIC", [listed]);
    success(await put(listed, neu()), 201);
    failure(await put(other, neu()), 403, "REGISTRATION_CLOSED");
    await resetSwitches();
  });
  await test(4, "Audit started or closed early -> 403 AUDIT_STARTED, for a changed AND an identical submission; reopened -> editable again", async () => {
    await resetSwitches();
    const a = await farmer();
    await put(a, neu());
    await prisma.audit.create({ data: { declarationId: (await dbDecl(a))!.id } });
    failure(await put(a, upd({ mobile: "55123456" })), 403, "AUDIT_STARTED");
    failure(await put(a, upd()), 403, "AUDIT_STARTED");
    const c = await farmer({ declared: true });
    await prisma.declaration.update({ where: { civilId: c }, data: { closedAt: new Date(), closedByCivilId: "000000000001", closeComment: "qa" } });
    failure(await put(c, upd({ mobile: "55123456" })), 403, "AUDIT_STARTED");
    await prisma.declaration.update({ where: { civilId: c }, data: { closedAt: null, closedByCivilId: null, closeComment: null } });
    success(await put(c, upd({ mobile: "55123456" })));
  });
  await test(4, "Superuser can submit while both switches are OFF", async () => {
    await resetSwitches();
    const su = await superuser();
    await setSwitch("REGISTRATION", "OFF");
    await setSwitch("UPDATES", "OFF");
    success(await put(su, neu()), 201);
    await resetSwitches();
  });
}

// ================================================================== SECTION 5 — notifications into Sahel

type MockMode = "ok" | "refuse" | "http500" | "text200" | "text500" | "str900" | "badcode" | "hang";
const MOCK_MODES: MockMode[] = ["ok", "refuse", "http500", "text200", "text500", "str900", "badcode", "hang"];
interface Seen {
  path: string;
  headers: http.IncomingHttpHeaders;
  body: any;
}

/** Stands in for the Sahel notification service. The last part of the URL picks the reply; otherwise the civil ID does (see `byCivil`). */
function startMock(): Promise<{ url: string; seen: Seen[]; byCivil: Map<string, MockMode>; close: () => void }> {
  const seen: Seen[] = [];
  const byCivil = new Map<string, MockMode>();
  const server = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      let body: any = null;
      try {
        body = JSON.parse(data);
      } catch {
        // not JSON
      }
      const pathname = (req.url ?? "").split("?")[0];
      seen.push({ path: pathname, headers: req.headers, body });
      const last = pathname.split("/").filter(Boolean).pop() as MockMode;
      const mode: MockMode = MOCK_MODES.includes(last) ? last : byCivil.get(body?.subscriberCivilId) ?? "ok";
      const json = (status: number, payload: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (mode === "hang") return;
      if (mode === "ok") return json(200, { responseCode: 900, message: "Success" });
      if (mode === "refuse") return json(200, { responseCode: 901, message: "Civil ID not allowed on the test service" });
      if (mode === "str900") return json(200, { responseCode: "900", message: "Success" });
      if (mode === "badcode") return json(200, { responseCode: "abc", message: "weird" });
      if (mode === "http500") return json(500, { message: "boom" });
      res.writeHead(mode === "text200" ? 200 : 500, { "Content-Type": "text/plain" });
      res.end(mode === "text200" ? "OK" : "Internal Server Error");
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({ url: `http://127.0.0.1:${port}`, seen, byCivil, close: () => { server.closeAllConnections(); server.close(); } });
    });
  });
}

const TSX_CLI = path.join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const NOTIFY = path.join(ROOT, "scripts", "sahel-notify.ts");
const AR_MONTHS = ["يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو", "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"];
const EN_MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const dateInDays = (days: number, months = AR_MONTHS) => {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return `${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()}`;
};
const tmpDirs: string[] = [];
const freshDir = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "qa-sahel-"));
  tmpDirs.push(d);
  return d;
};

/** Runs `npm run notify` (scripts/sahel-notify.ts) in a scratch folder so its log never touches the real one. */
function cli(cliArgs: string[], o: { cwd: string; env?: Record<string, string | undefined>; mock?: { url: string }; live?: boolean }): Promise<{ code: number; out: string }> {
  const env: Record<string, string | undefined> = { ...process.env, TSX_TSCONFIG_PATH: path.join(ROOT, "tsconfig.json") };
  if (!o.live) {
    // Whatever .env says, the run can only reach the mock.
    env.SAHEL_URL_TEST = `${o.mock!.url}/cli/notify`;
    env.SAHEL_URL_PROD = `${o.mock!.url}/prod/notify`;
    env.SAHEL_AUTH_HEADER = "X-QA-Key: qa-secret-value";
    env.ENTRY_LINK_SECRET = "qa-entry-secret";
    env.PORTAL_URL = "https://qa.example";
  }
  Object.assign(env, o.env);
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  return new Promise((resolve) => {
    execFile(process.execPath, [TSX_CLI, NOTIFY, ...cliArgs], { cwd: o.cwd, env: env as NodeJS.ProcessEnv, timeout: 180_000, maxBuffer: 50 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 1) : 0;
      resolve({ code, out: `${stdout}\n${stderr}` });
    });
  });
}

/** The first message of a --dry-run, as an object. */
function firstMessage(out: string): any {
  const from = out.indexOf("First message");
  assert(from >= 0, `no "First message" in the output:\n${out.slice(0, 600)}`);
  const start = out.indexOf("{", from);
  const end = out.lastIndexOf("}");
  return JSON.parse(out.slice(start, end + 1));
}
const logLines = (cwd: string) => {
  const file = path.join(cwd, "logs", "sahel-sent.csv");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean) : [];
};

const SAMPLE: Record<TemplateId, SahelParams> = {
  register: { deadline: "25 ديسمبر 2026", deadlineEn: "25 December 2026" },
  confirmed: {},
  reminder: { deadline: "25 ديسمبر 2026", deadlineEn: "25 December 2026" },
  "final-warning": { deadline: "25 ديسمبر 2026", deadlineEn: "25 December 2026" },
  "field-visit": { date: "الأحد 3 يناير 2027", start: "08:00", end: "12:00", updatePeriod: "3 أيام" },
  "visit-failed": { date: "3 يناير 2027", reason: "لم يتم العثور على المربي" },
  "support-suspended": {}
};
const NO_BUTTON: TemplateId[] = ["visit-failed", "support-suspended"];
// Never carries the service button (the default of `npm run notify`); a link or document button is still allowed.
const NO_SERVICE_BUTTON: TemplateId[] = ["confirmed"];

async function section5(): Promise<void> {
  heading("5. Notifications into Sahel");
  const mock = await startMock();
  try {
    // ---- 5.1 content of every template
    await test(5, "The seven agreed templates exist", async () => {
      eq([...TEMPLATE_IDS].sort(), ["confirmed", "field-visit", "final-warning", "register", "reminder", "support-suspended", "visit-failed"], "template ids");
    });
    await test(5, "Service button ids: test 1254, production 802", async () => {
      eq([SERVICE_ACTION_URL.test, SERVICE_ACTION_URL.prod], ["1254", "802"], "action urls");
    });
    for (const id of TEMPLATE_IDS) {
      await test(5, `Template "${id}": complete payload, nothing left unfilled, Arabic and English`, async () => {
        const p = buildPayload(id, "287101505009", { type: "service", actionUrl: "1254" }, SAMPLE[id]) as any;
        eq([p.subscriberCivilId, p.isForSubscriber, p.notificationType], ["287101505009", true, "livestock"], "subscriberCivilId / isForSubscriber / notificationType");
        assert(!/\{\w+\}/.test(JSON.stringify(p)), `unfilled placeholder in ${JSON.stringify(p).match(/\{\w+\}/)?.[0]}`);
        // The values filled in (an Arabic date, a reason) may be Arabic; the template's own English wording must not be.
        let englishOnly: string = p.bodyEn;
        for (const v of Object.values(SAMPLE[id])) englishOnly = englishOnly.split(v as string).join("");
        assert(/[؀-ۿ]/.test(p.bodyAr) && !/[؀-ۿ]/.test(englishOnly), "bodyAr must be Arabic and the wording of bodyEn English");
        assert(p.dataTableAr && p.dataTableEn && Object.keys(p.dataTableAr).length === Object.keys(p.dataTableEn).length, "data tables missing or different lengths");
        for (const v of Object.values(SAMPLE[id])) {
          assert(JSON.stringify(p).includes(JSON.stringify(v).slice(1, -1)), `value ${v} does not appear in the message`);
        }
        if (JSON.stringify(p.dataTableAr).includes("قناة التواصل")) eq(p.dataTableAr["قناة التواصل"], "22255776", "contact number");
      });
    }
    await test(5, "Required values: register/reminder/final-warning need deadline; field-visit date, start, end, updatePeriod; visit-failed date, reason", async () => {
      eq(missingParams("register", {}), ["deadline"], "register");
      eq(missingParams("reminder", {}), ["deadline"], "reminder");
      eq(missingParams("final-warning", {}), ["deadline"], "final-warning");
      eq(missingParams("field-visit", {}), ["date", "start", "end", "updatePeriod"], "field-visit");
      eq(missingParams("visit-failed", {}), ["date", "reason"], "visit-failed");
      eq([missingParams("confirmed", {}), missingParams("support-suspended", {})], [[], []], "confirmed / support-suspended");
      eq(missingParams("register", { deadline: "   " }), ["deadline"], "a blank value counts as missing");
      eq(missingParams("field-visit", { date: "d", start: "s", end: "e", updatePeriod: "u" }), [], "all given");
    });
    for (const id of TEMPLATE_IDS) {
      await test(5, `Buttons for "${id}": ${NO_BUTTON.includes(id) ? "never has one" : "service, link, empty link and none"}`, async () => {
        const p = (b: Parameters<typeof buildPayload>[2]) => buildPayload(id, "287101505009", b, SAMPLE[id]) as any;
        if (NO_BUTTON.includes(id)) {
          eq(p({ type: "service", actionUrl: "1254" }).actionButtonRequestList, [], "service button must be dropped");
          eq(p({ type: "link", url: "https://x.example" }).actionButtonRequestList, [], "link button must be dropped");
          assert(!p({ type: "service", actionUrl: "1254" }).bodyAr.includes("إعادة التسجيل"), "the update note must not be added without a button");
          return;
        }
        if (NO_SERVICE_BUTTON.includes(id)) {
          eq(p({ type: "service", actionUrl: "1254" }).actionButtonRequestList, [], "service button must be dropped");
          eq(p({ type: "service", actionUrl: "802" }).actionButtonRequestList, [], "production service button must be dropped");
          assert(!p({ type: "service", actionUrl: "1254" }).bodyAr.includes("إعادة التسجيل"), "the update note must not be added without a button");
        } else {
          eq(p({ type: "service", actionUrl: "1254" }).actionButtonRequestList, [{ actionType: "service", actionUrl: "1254" }], "service button");
          eq(p({ type: "service", actionUrl: "802" }).actionButtonRequestList, [{ actionType: "service", actionUrl: "802" }], "production service button");
        }
        const link = p({ type: "link", url: "https://qa.example/?c=1&k=2" }).actionButtonRequestList;
        eq([link.length, link[0].actionType, link[0].actionUrl], [1, "link", "https://qa.example/?c=1&k=2"], "link button");
        assert(link[0].labelAr && link[0].labelEn, "link button has no labels");
        eq(p({ type: "link", url: "" }).actionButtonRequestList[0].actionUrl, "", "empty link keeps the button with an empty url");
        const pdf = p({ type: "download", url: "https://qa.example/r/abc" }).actionButtonRequestList;
        eq(pdf, [{ actionType: "download", actionUrl: "https://qa.example/r/abc", viewBag: "", labelAr: "عرض الإقرار (PDF)", labelEn: "View Declaration (PDF)" }], "document (PDF) button");
        eq(p(null).actionButtonRequestList, [], "no button");
        assert(p({ type: "link", url: "https://qa.example/x" }).bodyAr.includes("إعادة التسجيل"), "the update note is missing with a button");
        assert(!p(null).bodyAr.includes("إعادة التسجيل"), "the update note must not appear without a button");
      });
    }
    await test(5, "Spelling of the link-button labels (تحديث الإقرار الذاتي)", async () => {
      const labels = TEMPLATE_IDS.map((id) => (buildPayload(id, "1", { type: "link", url: "x" }, SAMPLE[id]) as any).actionButtonRequestList[0]?.labelAr).filter(Boolean) as string[];
      assert(labels.length > 0, "no link button has a label");
      const typo = labels.filter((l) => l.includes("اللإ"));
      assert(typo.length === 0, `typo in: ${typo.join(" | ")}`);
      assert(labels.includes("تحديث الإقرار الذاتي"), `the field-visit label is not "تحديث الإقرار الذاتي": ${labels.join(" | ")}`);
    });
    await test(5, "The English text and English table use the English deadline; the Arabic ones keep the Arabic date", async () => {
      const p = buildPayload("register", "287101505009", { type: "service", actionUrl: "1254" }, { deadline: "25 ديسمبر 2026", deadlineEn: "25 December 2026" }) as any;
      assert(p.bodyEn.includes("no later than 25 December 2026"), `bodyEn: ${p.bodyEn.slice(0, 200)}`);
      eq(p.dataTableEn["Registration Deadline"], "25 December 2026", "English table");
      assert(!/[؀-ۿ]/.test(p.bodyEn) && !/[؀-ۿ]/.test(JSON.stringify(p.dataTableEn)), "Arabic characters in the English text or table");
      assert(p.bodyAr.includes("25 ديسمبر 2026"), "bodyAr lost the Arabic date");
      eq(p.dataTableAr["آخر موعد للتسجيل"], "25 ديسمبر 2026", "Arabic table");
    });
    await test(5, "Without an English deadline the English text falls back to the one given (nothing is left unfilled)", async () => {
      const p = buildPayload("register", "287101505009", null, { deadline: "25 December 2026" }) as any;
      assert(p.bodyEn.includes("25 December 2026") && !/\{\w+\}/.test(JSON.stringify(p)), "fallback failed");
    });

    // ---- 5.2 what happens with each Sahel reply
    const send = (mode: string, payload: unknown = { subscriberCivilId: "287101505009" }, auth?: string) => sendNotification(`${mock.url}/${mode}`, payload, auth);
    await test(5, "Sahel reply HTTP 200 + responseCode 900 -> ok", async () => {
      const r = await send("ok");
      eq([r.ok, r.status], [true, 200], "ok / status");
      assert(r.detail.includes("900"), `detail: ${r.detail}`);
    });
    await test(5, "Sahel reply HTTP 200 + responseCode 901 (refused) -> NOT ok, with Sahel's message", async () => {
      const r = await send("refuse");
      eq([r.ok, r.status], [false, 200], "ok / status");
      assert(r.detail.includes("901") && r.detail.includes("not allowed"), `detail: ${r.detail}`);
    });
    await test(5, 'responseCode as the text "900" -> ok; as "abc" -> not ok', async () => {
      eq((await send("str900")).ok, true, "text 900");
      eq((await send("badcode")).ok, false, "text abc");
    });
    await test(5, "HTTP 500 (JSON or plain text) -> not ok", async () => {
      eq((await send("http500")).ok, false, "json 500");
      eq((await send("text500")).ok, false, "text 500");
    });
    await test(5, "HTTP 200 with a plain-text body -> judged by the HTTP status (ok)", async () => {
      eq((await send("text200")).ok, true, "ok");
    });
    await test(5, "Nobody listening (connection refused) -> not ok, status 0, reason given", async () => {
      const dead = await startMock();
      const url = dead.url;
      dead.close();
      await new Promise((r) => setTimeout(r, 100));
      const r = await sendNotification(`${url}/ok`, {});
      eq([r.ok, r.status], [false, 0], "ok / status");
      assert(/ECONNREFUSED|refused|connect/i.test(r.detail), `detail: ${r.detail}`);
    });
    await test(5, "The message is delivered as JSON, unchanged, with the auth header when one is configured", async () => {
      mock.seen.length = 0;
      const payload = buildPayload("confirmed", "287101505009", { type: "service", actionUrl: "1254" }, {});
      await send("ok", payload, "X-QA-Auth: abc123");
      eq(mock.seen[0].body, JSON.parse(JSON.stringify(payload)), "body received by Sahel");
      eq(mock.seen[0].headers["x-qa-auth"], "abc123", "auth header");
      assert((mock.seen[0].headers["content-type"] ?? "").includes("application/json"), "content-type");
    });
    await test(5, "A malformed auth header setting (no colon, or starting with a colon) is ignored, not sent", async () => {
      for (const bad of ["NoColonHere", ":value"]) {
        mock.seen.length = 0;
        await send("ok", {}, bad);
        assert(!Object.keys(mock.seen[0].headers).some((h) => h.toLowerCase().includes("nocolonhere")), `header "${bad}" leaked`);
      }
    });
    if (flag("--slow")) {
      await test(5, "Sahel never answers -> not ok after ~20 s, saying it timed out", async () => {
        const t0 = Date.now();
        const r = await send("hang");
        eq([r.ok, r.status], [false, 0], "ok / status");
        assert(/timed out|ETIMEDOUT/i.test(r.detail), `detail: ${r.detail}`);
        assert(Date.now() - t0 >= 19_000 && Date.now() - t0 < 30_000, `gave up after ${Date.now() - t0} ms (expected about 20 000)`);
      });
    } else {
      console.log("  (skipped: Sahel-not-answering waits 20 s; add --slow)");
    }

    // ---- 5.3 the command line: arguments, values, buttons, recipients
    if (!fs.existsSync(TSX_CLI) || !fs.existsSync(NOTIFY)) {
      record(5, "Command-line tests", "fail", `cannot find ${TSX_CLI} or ${NOTIFY}; run this from the project folder after npm install`);
      return;
    }
    const ID = "287101505009";
    const dir = freshDir();
    const run = (a: string[], extra: { env?: Record<string, string | undefined>; cwd?: string } = {}) => cli(a, { cwd: extra.cwd ?? dir, env: extra.env, mock });

    await test(5, "No arguments, or --help, prints the usage and every template (exit 0)", async () => {
      for (const a of [[], ["--help"]]) {
        const r = await run(a);
        eq(r.code, 0, `exit code for ${JSON.stringify(a)}`);
        assert(r.out.includes("Usage: npm run notify"), "no usage text");
        for (const id of TEMPLATE_IDS) assert(r.out.includes(id), `usage does not list ${id}`);
      }
    });
    await test(5, "Missing or unknown --template -> exit 1 with a message", async () => {
      const a = await run([ID, "--dry-run"]);
      eq(a.code, 1, "no template");
      assert(a.out.includes("--template must be one of"), a.out.slice(0, 300));
      const b = await run(["--template", "nonsense", ID, "--dry-run"]);
      eq(b.code, 1, "unknown template");
    });
    for (const [id, needs] of [["register", "--deadline"], ["reminder", "--deadline"], ["final-warning", "--deadline"], ["field-visit", "--date, --start, --end, --update-period"], ["visit-failed", "--date, --reason"]] as Array<[TemplateId, string]>) {
      await test(5, `"${id}" without its values -> exit 1 naming ${needs}`, async () => {
        const r = await run(["--template", id, ID, "--dry-run"]);
        eq(r.code, 1, "exit code");
        assert(r.out.includes(needs), `message does not name ${needs}:\n${r.out.slice(0, 300)}`);
      });
    }
    for (const bad of ["0", "-1", "1.5", "abc", "١٠", ""]) {
      await test(5, `--deadline ${JSON.stringify(bad)} -> exit 1`, async () => {
        const r = await run(["--template", "register", "--deadline", bad, ID, "--dry-run"]);
        eq(r.code, 1, "exit code");
        assert(r.out.includes("--deadline must be a whole number"), r.out.slice(0, 300));
      });
    }
    for (const days of [10, 400]) {
      await test(5, `--deadline ${days} prints the date ${days} days from today in Arabic (day, month name, year)`, async () => {
        const r = await run(["--template", "register", "--deadline", String(days), ID, "--dry-run"]);
        eq(r.code, 0, "exit code");
        const m = firstMessage(r.out);
        const want = dateInDays(days);
        const wantEn = dateInDays(days, EN_MONTHS);
        assert(m.bodyAr.includes(want), `bodyAr lacks "${want}"`);
        assert(m.bodyEn.includes(wantEn), `bodyEn lacks "${wantEn}"`);
        eq(m.dataTableAr["آخر موعد للتسجيل"], want, "Arabic data table date");
        eq(m.dataTableEn["Registration Deadline"], wantEn, "English data table date");
        assert(!/[؀-ۿ]/.test(m.bodyEn) && !/[؀-ۿ]/.test(JSON.stringify(m.dataTableEn)), "Arabic characters in the English text or table");
      });
    }
    await test(5, "Dry run sends nothing and shows the first message; the default button is the TEST service (1254)", async () => {
      mock.seen.length = 0;
      const r = await run(["--template", "register", "--deadline", "10", ID, "--dry-run"]);
      eq(r.code, 0, "exit code");
      assert(r.out.includes("TEST Sahel service"), "does not say TEST");
      eq(firstMessage(r.out).actionButtonRequestList, [{ actionType: "service", actionUrl: "1254" }], "button");
      eq(mock.seen.length, 0, "requests that reached Sahel");
    });
    await test(5, "--prod without --yes only previews (button 802) and sends nothing", async () => {
      mock.seen.length = 0;
      const r = await run(["--template", "register", "--deadline", "10", ID, "--prod"]);
      eq(r.code, 0, "exit code");
      assert(r.out.includes("Add --yes"), "does not ask for --yes");
      eq(firstMessage(r.out).actionButtonRequestList, [{ actionType: "service", actionUrl: "802" }], "button");
      eq(mock.seen.length, 0, "requests that reached Sahel");
    });
    await test(5, "--link: a signed sign-in link on the portal address, valid for that civil ID only", async () => {
      const r = await run(["--template", "register", "--deadline", "10", ID, "--link", "--dry-run"]);
      eq(r.code, 0, "exit code");
      const b = firstMessage(r.out).actionButtonRequestList[0];
      eq(b.actionType, "link", "actionType");
      const u = new URL(b.actionUrl);
      eq(u.origin, "https://qa.example", "address");
      const old = process.env.ENTRY_LINK_SECRET;
      process.env.ENTRY_LINK_SECRET = "qa-entry-secret";
      try {
        assert(verifyEntryLink(u.searchParams.get("c") ?? "", u.searchParams.get("k") ?? ""), "the signature does not verify");
        eq(u.searchParams.get("c"), ID, "civil ID in the link");
        assert(!verifyEntryLink("287101505010", u.searchParams.get("k") ?? ""), "the signature also verifies for ANOTHER civil ID");
        assert(!verifyEntryLink(ID, "x".repeat(22)), "a made-up signature verifies");
      } finally {
        if (old === undefined) delete process.env.ENTRY_LINK_SECRET;
        else process.env.ENTRY_LINK_SECRET = old;
      }
    });
    await test(5, "--link without ENTRY_LINK_SECRET, or without an address -> exit 1", async () => {
      eq((await run(["--template", "confirmed", ID, "--link", "--dry-run"], { env: { ENTRY_LINK_SECRET: "" } })).code, 1, "no secret");
      eq((await run(["--template", "confirmed", ID, "--link", "--dry-run"], { env: { PORTAL_URL: "" } })).code, 1, "no address");
    });
    await test(5, "--receipt is refused for other messages, with --link/--no-link/--no-button, without a portal address, and over http on production", async () => {
      eq((await run(["--template", "register", "--deadline", "10", ID, "--receipt", "--dry-run"])).code, 1, "other template");
      eq((await run(["--template", "confirmed", ID, "--receipt", "--link", "--dry-run"])).code, 1, "with --link");
      eq((await run(["--template", "confirmed", ID, "--receipt", "--no-button", "--dry-run"])).code, 1, "with --no-button");
      eq((await run(["--template", "confirmed", ID, "--receipt", "--dry-run"], { env: { PORTAL_URL: "" } })).code, 1, "no address");
      eq((await run(["--template", "confirmed", ID, "--receipt", "--prod", "--base", "http://portal.example:3000"])).code, 1, "http on production");
    });
    await test(5, "--no-link keeps the button with an empty url; --no-button sends none; two of them together -> exit 1", async () => {
      eq(firstMessage((await run(["--template", "confirmed", ID, "--no-link", "--dry-run"])).out).actionButtonRequestList[0].actionUrl, "", "--no-link");
      eq(firstMessage((await run(["--template", "confirmed", ID, "--no-button", "--dry-run"])).out).actionButtonRequestList, [], "--no-button");
      eq((await run(["--template", "confirmed", ID, "--no-link", "--no-button", "--dry-run"])).code, 1, "--no-link with --no-button");
      eq((await run(["--template", "confirmed", ID, "--link", "--no-button", "--dry-run"])).code, 1, "--link with --no-button");
    });
    await test(5, "\"confirmed\" sent by hand has no service button (and so no update note); an explicit --link still adds a button", async () => {
      const plain = firstMessage((await run(["--template", "confirmed", ID, "--dry-run"])).out);
      eq(plain.actionButtonRequestList, [], "default option");
      assert(!plain.bodyAr.includes("إعادة التسجيل"), "update note without a button");
      eq(firstMessage((await run(["--template", "confirmed", ID, "--prod"])).out).actionButtonRequestList, [], "production preview");
      eq(firstMessage((await run(["--template", "confirmed", ID, "--link", "--dry-run"])).out).actionButtonRequestList[0].actionType, "link", "--link");
    });
    for (const id of NO_BUTTON) {
      await test(5, `"${id}" has no button even with the default (service) option`, async () => {
        const r = await run(["--template", id, ID, "--date", "3 يناير 2027", "--reason", "سبب", "--dry-run"]);
        eq(r.code, 0, "exit code");
        eq(firstMessage(r.out).actionButtonRequestList, [], "buttons");
      });
    }

    // ---- recipients
    const count = (out: string) => Number(/to (\d+) (?:person|people)/.exec(out)?.[1] ?? NaN);
    const dry = (extra: string[]) => run(["--template", "confirmed", "--dry-run", ...extra]);
    await test(5, "Recipients typed on the command line: duplicates are counted once; a non-numeric word is ignored", async () => {
      eq(count((await dry([ID, ID, "287101505010"])).out), 2, "two different IDs");
      eq(count((await dry([ID, ID])).out), 1, "the same ID twice");
      const only = await dry(["hello"]);
      eq(only.code, 1, "only a word");
      assert(only.out.includes("Nobody to send to"), only.out.slice(0, 200));
    });
    await test(5, "A number that is not 12 digits -> exit 1 and the number is named", async () => {
      const r = await dry(["12345678901"]);
      eq(r.code, 1, "exit code");
      assert(r.out.includes("12345678901") && r.out.includes("not a civil ID"), r.out.slice(0, 300));
    });
    await test(5, "--file: header row skipped; CSV extra columns, blank lines, duplicates, ; and tab separators, CRLF all handled", async () => {
      const file = path.join(dir, "ids.csv");
      fs.writeFileSync(file, ["civil_id,name", "287101505009,Ali", "", "287101505010;Omar", "287101505011\tSalem", "287101505009,duplicate", "   287101505012   "].join("\r\n"));
      eq(count((await dry(["--file", file])).out), 4, "people");
    });
    await test(5, "Typed IDs and a --file are combined", async () => {
      const file = path.join(dir, "more.csv");
      fs.writeFileSync(file, "287101505010\n287101505011\n");
      eq(count((await dry([ID, "--file", file])).out), 3, "people");
    });
    await test(5, "--unregistered and --registered match the database (citizens without / with a declaration)", async () => {
      const declared = new Set((await prisma.declaration.findMany({ select: { civilId: true } })).map((d: { civilId: string }) => d.civilId));
      const citizens = await prisma.citizen.findMany({ select: { civilId: true } });
      const wantRegistered = citizens.filter((c: { civilId: string }) => declared.has(c.civilId)).length;
      const wantUnregistered = citizens.length - wantRegistered;
      for (const [flagName, want] of [["--unregistered", wantUnregistered], ["--registered", wantRegistered]] as Array<[string, number]>) {
        const r = await dry([flagName]);
        if (want === 0) eq(r.code, 1, `${flagName} with nobody to send to`);
        else eq(count(r.out), want, flagName);
      }
    });
    await test(5, "--limit n sends to the first n only; --limit 0 -> exit 1", async () => {
      eq(count((await dry([ID, "287101505010", "287101505011", "--limit", "2"])).out), 2, "limit 2");
      eq((await dry([ID, "--limit", "0"])).code, 1, "limit 0");
    });

    // ---- 5.4 sending for real (to the mock): log, skipping, failures, production gate
    const A = "920000000001";
    const B = "920000000002";
    const C = "920000000003";
    const live = (extra: string[], cwd: string) => cli(["--template", "confirmed", "--delay", "0", ...extra], { cwd, mock });

    await test(5, "Live send: Sahel receives exactly the payload that --dry-run showed, with the configured auth header; the log says ok", async () => {
      const cwd = freshDir();
      mock.seen.length = 0;
      const r = await live([A, B], cwd);
      eq(r.code, 0, `exit code (output: ${r.out.slice(-300)})`);
      eq(mock.seen.length, 2, "requests received by Sahel");
      eq(mock.seen[0].path, "/cli/notify", "test service address");
      eq(mock.seen[0].body, JSON.parse(JSON.stringify(buildPayload("confirmed", A, { type: "service", actionUrl: "1254" }, {}))), "payload");
      eq(mock.seen[0].headers["x-qa-key"], "qa-secret-value", "auth header from SAHEL_AUTH_HEADER");
      const lines = logLines(cwd);
      eq(lines.length, 2, "log lines");
      assert(lines.every((l) => l.split(",")[1] === "test" && l.split(",")[2] === "confirmed" && l.split(",")[4] === "ok"), `log: ${lines.join(" | ")}`);
      assert(r.out.includes("2 sent, 0 failed"), r.out.slice(-200));
    });
    await test(5, "Running again skips people already sent to; --resend sends again", async () => {
      const cwd = freshDir();
      await live([A, B], cwd);
      mock.seen.length = 0;
      const again = await live([A, B], cwd);
      eq(again.code, 0, "exit code");
      assert(again.out.includes("Skipping 2 people") && again.out.includes("Nothing left to send"), again.out.slice(0, 300));
      eq(mock.seen.length, 0, "requests on the repeat run");
      const resend = await live([A, B, "--resend"], cwd);
      eq(resend.code, 0, "exit code");
      eq(mock.seen.length, 2, "requests with --resend");
    });
    await test(5, "Refusals (901) and errors (500) are failures: exit 1, logged as failed, retried on the next run, sent once fixed", async () => {
      const cwd = freshDir();
      mock.byCivil.set(B, "refuse");
      mock.byCivil.set(C, "http500");
      mock.seen.length = 0;
      const r = await live([A, B, C], cwd);
      eq(r.code, 1, "exit code");
      assert(r.out.includes("1 sent, 2 failed"), r.out.slice(-300));
      const status = (id: string) => logLines(cwd).filter((l) => l.split(",")[3] === id).map((l) => l.split(",")[4]);
      eq([status(A), status(B), status(C)], [["ok"], ["failed"], ["failed"]], "log statuses");
      assert(r.out.includes("901"), "Sahel's refusal code is not shown");
      mock.seen.length = 0;
      await live([A, B, C], cwd);
      eq(mock.seen.map((s) => s.body.subscriberCivilId).sort(), [B, C], "only the failed ones are retried");
      mock.byCivil.delete(B);
      mock.byCivil.delete(C);
      mock.seen.length = 0;
      const fixed = await live([A, B, C], cwd);
      eq(fixed.code, 0, "exit code once Sahel accepts");
      eq(mock.seen.map((s) => s.body.subscriberCivilId).sort(), [B, C], "B and C are sent");
    });
    await test(5, "5 failures in a row stop the run", async () => {
      const cwd = freshDir();
      const ids = Array.from({ length: 8 }, (_, i) => `92000000010${i}`);
      for (const id of ids) mock.byCivil.set(id, "http500");
      mock.seen.length = 0;
      const r = await live(ids, cwd);
      for (const id of ids) mock.byCivil.delete(id);
      eq(r.code, 1, "exit code");
      eq(mock.seen.length, 5, "requests before stopping");
      assert(r.out.includes("Stopping: 5 failures in a row"), r.out.slice(-300));
    });
    await test(5, "An old log line that says ok but carries a refusal code (901) does not count as sent; a real ok does", async () => {
      const cwd = freshDir();
      fs.mkdirSync(path.join(cwd, "logs"));
      fs.writeFileSync(
        path.join(cwd, "logs", "sahel-sent.csv"),
        [`2026-01-01T00:00:00.000Z,test,confirmed,${A},ok,HTTP 200 responseCode 901: refused`, `2026-01-01T00:00:00.000Z,test,confirmed,${B},ok,HTTP 200 responseCode 900: Success`].join("\n") + "\n"
      );
      mock.seen.length = 0;
      await live([A, B], cwd);
      eq(mock.seen.map((s) => s.body.subscriberCivilId), [A], "only the wrongly-logged one is sent again");
    });
    await test(5, "The test and production logs are separate: sent on test does not block production", async () => {
      const cwd = freshDir();
      await live([A], cwd);
      mock.seen.length = 0;
      const r = await live([A, "--prod", "--yes"], cwd);
      eq(r.code, 0, `exit code (${r.out.slice(-200)})`);
      eq(mock.seen.length, 1, "requests");
      eq(mock.seen[0].path, "/prod/notify", "production address");
      eq(mock.seen[0].body.actionButtonRequestList, [], "the confirmed message has no service button, in production too");
      assert(logLines(cwd).some((l) => l.split(",")[1] === "prod" && l.split(",")[3] === A), "no prod line in the log");
    });
    await test(5, "--prod without --yes sends nothing at all", async () => {
      mock.seen.length = 0;
      const r = await live([A, "--prod"], freshDir());
      eq(r.code, 0, "exit code");
      eq(mock.seen.length, 0, "requests that reached Sahel");
    });
    await test(5, "A message with a deadline reaches Sahel with the date filled in", async () => {
      const cwd = freshDir();
      mock.seen.length = 0;
      await cli(["--template", "register", "--deadline", "10", "--delay", "0", A], { cwd, mock });
      assert(mock.seen[0].body.bodyAr.includes(dateInDays(10)), "date missing in bodyAr");
      assert(mock.seen[0].body.bodyEn.includes(dateInDays(10, EN_MONTHS)), "English date missing in bodyEn");
    });

    // ---- 5.5 optional: the real Sahel TEST service
    if (flag("--live-sahel")) {
      heading("5b. Real Sahel TEST service (opt-in)");
      const cwd = freshDir();
      await test(5, "The Sahel test civil ID (287101505009) is accepted by the real test service", async () => {
        const r = await cli(["--template", "confirmed", "--delay", "0", "287101505009"], { cwd, live: true });
        eq(r.code, 0, `exit code (output: ${r.out.slice(-400)})`);
        assert(logLines(cwd).some((l) => l.includes(",ok,")), "not logged as ok");
      });
      await test(5, "Any other civil ID is refused by the real test service and logged as failed", async () => {
        const r = await cli(["--template", "confirmed", "--delay", "0", "920000000001"], { cwd: freshDir(), live: true });
        eq(r.code, 1, `exit code (output: ${r.out.slice(-400)})`);
      });
    } else {
      console.log("  (skipped: the real Sahel TEST service; add --live-sahel to send one real test message)");
    }
  } finally {
    mock.close();
  }
}

// ================================================================== main

async function probeServer(): Promise<void> {
  const health = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(60_000) }).catch((e: Error) => {
    throw new Fail(`cannot reach the portal at ${BASE}: ${e.message}. Start it (npm run start:local or npm run dev) or pass --base.`);
  });
  if (health.status !== 200) throw new Fail(`the portal at ${BASE} answered /api/health with ${health.status}`);
  const probe = await farmer({ name: "QA probe" });
  const res = await getStatus(probe);
  if (res.status !== 200) {
    throw new Fail(`the portal at ${BASE} does not see the database this script uses (a farmer created here is unknown there: HTTP ${res.status}). Point both at the same TEST database.`);
  }
}

function writeReport(file: string): void {
  if (file.toLowerCase().endsWith(".csv")) {
    const q = (s: string) => `"${s.replace(/"/g, '""').replace(/\r?\n/g, " ")}"`;
    const rows = ["id,section,status,name,detail", ...results.map((r) => [r.id, r.section, r.status.toUpperCase(), q(r.name), q(r.detail)].join(","))];
    fs.writeFileSync(file, "﻿" + rows.join("\r\n") + "\r\n");
  } else {
    fs.writeFileSync(file, JSON.stringify({ ranAt: new Date().toISOString(), base: BASE, results }, null, 2));
  }
  console.log(`Report written to ${file}`);
}

async function main(): Promise<void> {
  if (flag("--help") || flag("-h")) return console.log(USAGE);

  const dbName = new URL(process.env.DATABASE_URL ?? "postgresql://x/").pathname.slice(1);
  if (!flag("--force") && !/test|load|qa/i.test(dbName)) {
    console.error(`Refusing to run: the database "${dbName}" does not look like a test database (its name must contain "test", "load" or "qa").\n${USAGE}`);
    process.exit(1);
  }
  console.log(`QA run against ${BASE}, database "${dbName}", sections ${ONLY ? [...ONLY].join(",") : "1-5"}.`);

  process.on("SIGINT", () => {
    console.log("\nInterrupted: cleaning up...");
    cleanup().finally(() => process.exit(130));
  });

  try {
    await removeFixtures(); // leftovers of a run that was cut short
    if (needsServer()) {
      originalSwitches = (await prisma.featureAccess.findMany()).map((r: { feature: string; mode: string; civilIds: string[]; blockedCivilIds: string[] }) => ({ feature: r.feature as Feature, mode: r.mode as Mode, civilIds: r.civilIds, blockedCivilIds: r.blockedCivilIds }));
      KEYS.valid = generateApiKey();
      KEYS.revoked = generateApiKey();
      await prisma.apiClient.create({ data: { name: KEYS.clientName, keyHash: hashApiKey(KEYS.valid) } });
      await prisma.apiClient.create({ data: { name: `qa-sahel-revoked-${STAMP}`, keyHash: hashApiKey(KEYS.revoked), revokedAt: new Date() } });
      await probeServer();
      await resetSwitches();
    }
    if (wanted(1)) await section1();
    if (wanted(2)) await section2();
    if (wanted(3)) await section3();
    if (wanted(4)) await section4();
    if (wanted(5)) await section5();
  } catch (e) {
    record(0, "Run could not continue", "fail", e instanceof Fail ? e.message : `${(e as Error).stack ?? e}`);
  } finally {
    await cleanup();
    for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
  }

  const count = (s: Status) => results.filter((r) => r.status === s).length;
  console.log(`\n==== ${count("pass")} passed, ${count("fail")} failed, ${count("info")} to confirm with PAAF ====`);
  const failed = results.filter((r) => r.status === "fail");
  if (failed.length) {
    console.log("\nFailed:");
    for (const r of failed) console.log(`  ${r.id}  ${r.name}\n        ${r.detail.split("\n")[0]}`);
  }
  const info = results.filter((r) => r.status === "info");
  if (info.length) {
    console.log("\nTo confirm (these behave as shown; decide whether that is intended):");
    for (const r of info) console.log(`  ${r.id}  ${r.name}\n        ${r.detail}`);
  }
  if (option("--report")) writeReport(option("--report")!);
  process.exitCode = failed.length ? 1 : 0;
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
