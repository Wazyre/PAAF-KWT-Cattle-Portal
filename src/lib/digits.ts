// Arabic-Indic (٠-٩) and Persian (۰-۹) digits become ordinary 0-9, so numbers can be typed on any keyboard and are always
// stored as plain digits. The Arabic decimal separator (٫) becomes "." and the Arabic comma (،) becomes ",", so a pasted
// coordinate pair like "٢٩٫١٢٣٤، ٤٧٫٩٨٧٦" reads as "29.1234, 47.9876". Arabic thousands separators and invisible direction marks are dropped.
export function toAsciiDigits(value: string): string {
  return value
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/٫/g, ".")
    .replace(/،/g, ",")
    .replace(/[٬‎‏‪-‮⁦-⁩]/g, "");
}

/** A non-negative whole number typed as text (Arabic or ordinary digits); null when empty, NaN when it is not one. */
export function parseWholeNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isInteger(value) && value >= 0 ? value : NaN;
  if (typeof value !== "string") return NaN;
  const s = toAsciiDigits(value).trim();
  if (s === "") return null;
  return /^\d+$/.test(s) ? Number(s) : NaN;
}
