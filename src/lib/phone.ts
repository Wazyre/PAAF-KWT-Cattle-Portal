// Kuwait phone validation and normalization (strips country code, enforces 8-digit 2/5/6/9 prefix).
// Kuwait numbers: 8 digits beginning with 2 (landline), 5, 6, or 9 (mobile).
import { toAsciiDigits } from "./digits";

export const KUWAIT_MOBILE_RE = /^[2569]\d{7}$/;

/** Strip spaces/dashes and an optional Kuwait country code (965 / 00965). */
export function normalizeKuwaitMobile(input: string): string {
  let d = toAsciiDigits(input ?? "").replace(/\D/g, "");
  if (d.startsWith("00965")) d = d.slice(5);
  else if (d.length === 11 && d.startsWith("965")) d = d.slice(3);
  return d;
}

// True if the input (after country-code stripping) is a valid Kuwait mobile number.
export function isValidKuwaitMobile(input: string): boolean {
  return KUWAIT_MOBILE_RE.test(normalizeKuwaitMobile(input));
}

/** True when two entries are the same number once written the same way (spaces, +965 and Arabic digits do not make them different). */
export function isSameMobile(a: string, b: string): boolean {
  const x = normalizeKuwaitMobile(a);
  return x !== "" && x === normalizeKuwaitMobile(b);
}

export const SAME_MOBILE_ERROR = "رقم الهاتف الإضافي يجب أن يختلف عن رقم الهاتف الشخصي.";

export const KUWAIT_MOBILE_ERROR =
  "يرجى إدخال رقم هاتف كويتي صحيح مكوّن من 8 أرقام يبدأ بـ 2 أو 5 أو 6 أو 9.";
