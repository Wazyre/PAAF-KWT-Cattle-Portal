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

/** The browser used for printing: PDF_BROWSER from .env, else the first Edge / Chrome found. */
export function findBrowser(): string | null {
  const chosen = process.env.PDF_BROWSER?.trim();
  if (chosen) return existsSync(chosen) ? chosen : null;
  return CANDIDATES.find((p) => existsSync(p)) ?? null;
}

/** Where the portal can be reached from this computer (the browser loads the receipt page from here). */
export function renderBaseUrl(): string {
  return (process.env.RECEIPT_RENDER_URL?.trim() || `http://127.0.0.1:${process.env.PORT || "3000"}`).replace(/\/+$/, "");
}

/** Prints `url` to a PDF and returns its bytes. Throws with a readable message when the browser is missing or fails. */
export async function renderPdf(url: string): Promise<Buffer> {
  const browser = findBrowser();
  if (!browser) {
    throw new Error("No browser found to make the PDF: install Microsoft Edge or Google Chrome, or set PDF_BROWSER in .env to its full path.");
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), "receipt-pdf-"));
  const out = path.join(dir, "receipt.pdf");
  try {
    await new Promise<void>((resolve, reject) => {
      execFile(
        browser,
        [
          "--headless=new",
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
        { timeout: 60_000, windowsHide: true },
        (error, _stdout, stderr) => (error ? reject(new Error(`${path.basename(browser)} failed: ${error.message} ${stderr}`.slice(0, 400))) : resolve())
      );
    });
    const pdf = await readFile(out);
    if (pdf.length < 1000 || pdf.subarray(0, 4).toString("latin1") !== "%PDF") throw new Error("The browser did not produce a valid PDF.");
    return pdf;
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => {});
  }
}
