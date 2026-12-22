// Makes the receipt PDF by printing the receipt page (/r/<token>) with a headless Chromium-based browser (Microsoft Edge or
// Google Chrome, both normally present on Windows). Printing the page we already show on screen gives correct Arabic
// shaping, right-to-left layout and the same fonts, which PDF libraries do not do reliably. Certificate checking is not
// involved: the browser loads the portal on the same computer (http://127.0.0.1:<port>).
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const CANDIDATES = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"
];

/** Browsers to try, best first: PDF_BROWSER from .env alone when it is set, else every Edge / Chrome found. */
export function findBrowsers(): string[] {
  const chosen = process.env.PDF_BROWSER?.trim();
  if (chosen) return existsSync(/*turbopackIgnore: true*/ chosen) ? [chosen] : [];
  return CANDIDATES.filter((p) => existsSync(/*turbopackIgnore: true*/ p));
}

/** Where the portal can be reached from this computer (the browser loads the receipt page from here). */
export function renderBaseUrl(): string {
  return (process.env.RECEIPT_RENDER_URL?.trim() || `http://127.0.0.1:${process.env.PORT || "3000"}`).replace(/\/+$/, "");
}

interface RunFailure extends Error {
  code?: number | string;
  signal?: string;
  killed?: boolean;
}

// What went wrong, in a line: exit code, whether it timed out, and the end of what the browser printed.
function explain(e: RunFailure, stdout: string, stderr: string): string {
  const said = `${stderr}\n${stdout}`.trim().split(/\r?\n/).filter(Boolean).slice(-4).join(" | ").slice(-350);
  return `${e.killed ? "timed out" : `exit ${e.code ?? e.signal ?? "?"}`}${said ? `: ${said}` : e.killed ? "" : ` (${e.message.split("\n")[0].slice(0, 120)})`}`;
}

function run(browser: string, headless: string, dir: string, url: string): Promise<Buffer> {
  const out = path.join(dir, "receipt.pdf");
  return new Promise<Buffer>((resolve, reject) => {
    // turbopackIgnore: the browser path is only known at run time; without this the build traces the whole project into the server bundle.
    execFile(
      /*turbopackIgnore: true*/ browser,
      [
        headless,
        "--disable-gpu",
        "--no-sandbox", // the service may run as SYSTEM, where the browser's sandbox cannot start; it only ever opens our own page
        "--no-first-run",
        "--disable-extensions",
        `--user-data-dir=${path.join(dir, "profile")}`,
        "--no-pdf-header-footer",
        "--run-all-compositor-stages-before-draw",
        "--virtual-time-budget=15000", // gives the page's font time to load before printing
        `--print-to-pdf=${out}`,
        url
      ],
      { timeout: 45_000, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) return reject(new Error(explain(error as RunFailure, String(stdout), String(stderr))));
        readFile(out).then(
          (pdf) => (pdf.length < 1000 || pdf.subarray(0, 4).toString("latin1") !== "%PDF" ? reject(new Error("it wrote no valid PDF")) : resolve(pdf)),
          () => reject(new Error("it exited normally but wrote no file"))
        );
      }
    );
  });
}

/**
 * Prints `url` to a PDF and returns its bytes. Every installed browser is tried, each in the new and then the old headless
 * mode; when all fail the error lists what each one said. The page is fetched first, so a portal that is not answering
 * gives an error instead of a PDF of the browser's "can't reach this page" screen.
 */
export async function renderPdf(url: string): Promise<Buffer> {
  const browsers = findBrowsers();
  if (browsers.length === 0) {
    throw new Error("No browser found to make the PDF: install Microsoft Edge or Google Chrome, or set PDF_BROWSER in .env to its full path.");
  }
  const page = await fetch(url, { signal: AbortSignal.timeout(15_000) }).catch((e: Error) => {
    throw new Error(`the receipt page ${url} cannot be reached from this computer (${e.message}); set RECEIPT_RENDER_URL or PORT if the portal is not on port 3000`);
  });
  if (!page.ok) throw new Error(`the receipt page ${url} answered HTTP ${page.status}`);
  await page.arrayBuffer();

  const failures: string[] = [];
  for (const browser of browsers) {
    for (const headless of ["--headless=new", "--headless=old"]) {
      const dir = await mkdtemp(path.join(os.tmpdir(), "receipt-pdf-"));
      try {
        return await run(browser, headless, dir, url);
      } catch (e) {
        failures.push(`${path.basename(browser)} ${headless.slice(11)}: ${(e as Error).message}`);
      } finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => {});
      }
    }
  }
  throw new Error(`PDF could not be made (running as ${os.userInfo().username}). ${failures.join(" || ")}`);
}
