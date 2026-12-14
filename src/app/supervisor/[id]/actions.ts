"use server";
// Server actions for the audit page: submitAudit (upserts audit + per-site results + chip readings) and updateChipFlags (toggle doesntBelong).

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import type { ViolationStatus, AnimalType, VisitFailureReason } from "@/generated/prisma/enums";
import { prisma } from "@/lib/prisma";
import { authorize, requireRole } from "@/lib/session";
import { mayAudit } from "@/lib/assignments";
import { processChipFile } from "@/lib/chips";
import { parseLatLng, isShortLink, expandShortLink } from "@/lib/geo";
import { toAsciiDigits } from "@/lib/digits";
import { VIOLATION_STATUSES, DIFFERENCE_REASONS, VISIT_FAILURE_REASONS, animalTypeLabel } from "@/lib/constants";

export interface AuditState {
  error?: string;
}


const VS = new Set<string>(VIOLATION_STATUSES.map((v) => v.value));
const DR = new Set<string>(DIFFERENCE_REASONS.map((d) => d.value));
const VFR = new Set<string>(VISIT_FAILURE_REASONS.map((v) => v.value));

// Resolve a pasted location string to coordinates, expanding short links first if needed.
async function resolveLocation(
  link: string
): Promise<{ lat: number; lng: number } | null> {
  let expanded = link;
  if (isShortLink(link)) {
    expanded = (await expandShortLink(link)) ?? link;
  }
  const coords = parseLatLng(expanded);
  return coords ?? null;
}

// Validate per-site audit inputs and chip files, then upsert the audit, its per-site results, and chip readings inside one transaction.
export async function submitAudit(
  _prev: AuditState,
  formData: FormData
): Promise<AuditState> {
  const session = await requireRole("SUPERVISOR", "HEAD");
  const declarationId = Number(formData.get("declarationId"));
  if (!Number.isInteger(declarationId)) {
    return { error: "رقم المعاملة غير صالح." };
  }
  if (!(await mayAudit(session, declarationId))) {
    return { error: "هذه المعاملة غير مسندة إليك." };
  }

  const decl = await prisma.declaration.findUnique({
    where: { id: declarationId },
    // Fixed order: audit results refer to a site by its position in this list.
    include: { animalGroups: { orderBy: { id: "asc" }, include: { locations: { orderBy: { id: "asc" } } } } }
  });
  if (!decl) return { error: "المعاملة غير موجودة." };
  if (decl.closedAt) return { error: "هذه المعاملة مغلقة. يلزم إعادة فتحها من رئيس المفتشين قبل إضافة بيانات تدقيق." };

  const rawTypesToProcess = String(formData.get("animalTypesToProcess") ?? "");
  type ParsedEntry = { type: string; sites: Array<{ siteIndex: number }> };
  let parsedEntries: ParsedEntry[] = [];
  try {
    parsedEntries = JSON.parse(rawTypesToProcess);
    if (!Array.isArray(parsedEntries)) parsedEntries = [];
  } catch {
    parsedEntries = [];
  }

  if (parsedEntries.length === 0) {
    return { error: "لم يتم تحديد أنواع الحيوانات المراد معالجتها." };
  }

  // Validate entries against the declaration
  const declGroupMap = new Map(
    decl.animalGroups.map((g) => [g.animalType as string, g])
  );
  for (const entry of parsedEntries) {
    if (!declGroupMap.has(entry.type)) {
      return { error: `نوع الحيوان "${entry.type}" غير موجود في الإقرار.` };
    }
    const group = declGroupMap.get(entry.type)!;
    for (const { siteIndex } of entry.sites) {
      if (!group.locations[siteIndex]) {
        return { error: `الموقع ${siteIndex + 1} غير موجود لنوع ${animalTypeLabel(entry.type)}.` };
      }
    }
  }

  // Check existing audit for optional chip file determination
  const existingAudit = await prisma.audit.findUnique({
    where: { declarationId },
    include: {
      animalResults: {
        include: { _count: { select: { readings: true } } }
      }
    }
  });

  type SitePayload = {
    animalType: AnimalType;
    siteIndex: number;
    violationStatus: ViolationStatus;
    differenceReasons: string[];
    locationLink: string;
    lat: number | null;
    lng: number | null;
    chipContent: string | null;
    manualCount: number;
    doesntBelongCount: number | null;
  };

  const payloads: SitePayload[] = [];

  for (const { type, sites } of parsedEntries) {
    const label = animalTypeLabel(type);
    const group = declGroupMap.get(type)!;

    for (const { siteIndex } of sites) {
      const siteLabel = `${label} — الموقع ${siteIndex + 1}`;

      const locationLink = String(
        formData.get(`locationLink_${type}_${siteIndex}`) ?? ""
      ).trim();
      const vs = String(formData.get(`violationStatus_${type}_${siteIndex}`) ?? "");
      const uploadedFiles = formData
        .getAll(`chipFile_${type}_${siteIndex}`)
        .filter((f): f is File => f instanceof File && f.size > 0);
      const hasFile = uploadedFiles.length > 0;
      const existingResult = existingAudit?.animalResults.find(
        (r) => r.animalType === type && r.siteIndex === siteIndex
      );
      const hasExistingReadings = (existingResult?._count.readings ?? 0) > 0;
      const hasReadings = hasFile || hasExistingReadings;

      const filledCount = [!!locationLink, hasReadings].filter(Boolean).length;

      if (filledCount === 0) {
        void group.locations[siteIndex];
        continue;
      }

      if (!locationLink)
        return { error: `يرجى إدخال الموقع الجغرافي لـ${siteLabel}.` };
      if (!hasReadings)
        return { error: `يرجى رفع ملف قراءات الشرائح لـ${siteLabel}.` };
      // Without the hand count the declared / scanned differences cannot be judged, so a site is not saved as "no violation" blindly.
      const manualCountRaw = toAsciiDigits(String(formData.get(`manualCount_${type}_${siteIndex}`) ?? "")).trim();
      if (!/^\d+$/.test(manualCountRaw))
        return { error: `يرجى إدخال العدد المحسوب يدوياً لـ${siteLabel}.` };
      const doesntBelongRaw = toAsciiDigits(String(formData.get(`doesntBelongManual_${type}_${siteIndex}`) ?? "")).trim();
      if (!VS.has(vs))
        return { error: `يرجى تحديد حالة المخالفة لـ${siteLabel}.` };

      const reasons = formData
        .getAll(`differenceReason_${type}_${siteIndex}`)
        .map((r) => String(r))
        .filter((r) => DR.has(r));

      let chipContent: string | null = null;
      if (hasFile) {
        try {
          const texts = await Promise.all(uploadedFiles.map(f => f.text()));
          chipContent = texts.join("\n");
        } catch {
          return {
            error: `تعذّرت قراءة ملف الشرائح لـ${siteLabel}. تأكّد من أنها ملفات نصية صالحة.`
          };
        }
      }

      const coords = await resolveLocation(locationLink);
      if (!coords) {
        return {
          error: `تعذّر استخراج الإحداثيات من موقع ${siteLabel}. أدخل إحداثيات مباشرة (مثال: 29.1234, 47.9876) أو رابط خرائط صالح.`
        };
      }

      void group.locations[siteIndex];

      payloads.push({
        animalType: type as AnimalType,
        siteIndex,
        violationStatus: vs as ViolationStatus,
        differenceReasons: reasons,
        locationLink,
        lat: coords.lat,
        lng: coords.lng,
        chipContent,
        manualCount: parseInt(manualCountRaw, 10),
        doesntBelongCount: /^\d+$/.test(doesntBelongRaw) ? parseInt(doesntBelongRaw, 10) : null
      });
    }
  }

  // Validate chip file contents before touching the DB
  const FORMAT_HINT = "الصيغة المطلوبة لكل سطر: DDMMYYYY,HHmmss ,رقم الشريحة";
  const processedFiles: Map<string, ReturnType<typeof processChipFile>> = new Map();

  for (const p of payloads) {
    if (p.chipContent === null) continue;
    const key = `${p.animalType}_${p.siteIndex}`;
    // Cows have no minimum time between chip readings, so nothing is flagged for it.
    const result = processChipFile(p.chipContent, undefined, undefined, { skipProximity: p.animalType === "COWS" });
    const siteLabel = `${animalTypeLabel(p.animalType)} — الموقع ${p.siteIndex + 1}`;

    if (result.parsedCount === 0) {
      return {
        error: `ملف ${siteLabel} لا يحتوي على أي قراءة بالصيغة المطلوبة. ${FORMAT_HINT}`
      };
    }
    if (result.invalidLines.length > 0) {
      const shown = result.invalidLines.slice(0, 10).join("، ");
      const more =
        result.invalidLines.length > 10
          ? ` (و${result.invalidLines.length - 10} أسطر أخرى)`
          : "";
      return {
        error: `ملف ${siteLabel} يحتوي على أسطر بصيغة غير صحيحة: الأسطر ${shown}${more}. ${FORMAT_HINT}`
      };
    }
    if (result.kept.length === 0) {
      return { error: `ملف ${siteLabel} لا يحتوي على قراءات صالحة.` };
    }
    processedFiles.set(key, result);
  }

  // Optional visit-failure reason; the note is only kept (and required) for OTHER.
  const failureRaw = String(formData.get("visitFailureReason") ?? "");
  const visitFailureReason = VFR.has(failureRaw)
    ? (failureRaw as VisitFailureReason)
    : null;
  const failureNote = String(formData.get("visitFailureNote") ?? "").trim().slice(0, 500);
  if (visitFailureReason === "OTHER" && !failureNote) {
    return { error: "يرجى توضيح سبب تعذّر الزيارة الميدانية." };
  }
  const visitFailureNote = visitFailureReason === "OTHER" ? failureNote : null;

  // An audit needs at least one completed site, or the reason the visit could not be made; an empty save would only
  // mark the declaration as audited.
  if (payloads.length === 0 && !visitFailureReason) {
    return { error: "لم تُدخل بيانات أي موقع. أكمل موقعاً واحداً على الأقل، أو اختر سبب تعذّر الزيارة الميدانية." };
  }

  // Upsert audit + per-site results inside a transaction
  await prisma.$transaction(async (tx) => {
    const audit = await tx.audit.upsert({
      where: { declarationId },
      update: { visitFailureReason, visitFailureNote, approvedAt: null },
      create: { declarationId, visitFailureReason, visitFailureNote }
    });

    for (const p of payloads) {
      const { manualCount, doesntBelongCount } = p;

      const result = await tx.auditAnimalResult.upsert({
        where: {
          auditId_animalType_siteIndex: {
            auditId: audit.id,
            animalType: p.animalType,
            siteIndex: p.siteIndex
          }
        },
        update: {
          violationStatus: p.violationStatus,
          differenceReasons: p.differenceReasons,
          locationLink: p.locationLink,
          latitude: p.lat,
          longitude: p.lng,
          manualCount,
          doesntBelongCount
        },
        create: {
          auditId: audit.id,
          animalType: p.animalType,
          siteIndex: p.siteIndex,
          violationStatus: p.violationStatus,
          differenceReasons: p.differenceReasons,
          locationLink: p.locationLink,
          latitude: p.lat,
          longitude: p.lng,
          manualCount,
          doesntBelongCount
        }
      });

      const chipResult = processedFiles.get(`${p.animalType}_${p.siteIndex}`);
      if (chipResult) {
        await tx.chipReading.deleteMany({ where: { animalResultId: result.id } });
        await tx.chipReading.createMany({
          data: chipResult.kept.map((r) => ({
            animalResultId: result.id,
            readAt: new Date(r.ms),
            chipNumber: r.chipNumber,
            rawChip: r.rawChip,
            flaggedSymbol: r.flaggedSymbol,
            flaggedProximity: r.flaggedProximity
          }))
        });
      }
    }
  });

  revalidatePath(`/supervisor/${declarationId}`);
  revalidatePath(`/head-supervisor/${declarationId}`);

  const returnToRaw = String(formData.get("returnTo") ?? "").trim();
  const safeReturnTo = /^\/(?:head-)?supervisor\/\d+$/.test(returnToRaw)
    ? returnToRaw
    : `/supervisor/${declarationId}`;

  const animalTypeFilter = String(formData.get("animalTypeFilter") ?? "").trim();
  const redirectUrl = animalTypeFilter
    ? `${safeReturnTo}?saved=1&animalType=${encodeURIComponent(animalTypeFilter)}`
    : `${safeReturnTo}?saved=1`;
  redirect(redirectUrl);
}

// Returns the number of distinct chip numbers (from the given list) that appear
// in any other declaration's chip readings — used for the live SCANNED_ELSEWHERE check.
export async function checkScannedElsewhere(
  declarationId: number,
  chipNumbers: string[]
): Promise<number> {
  const session = await authorize("SUPERVISOR", "HEAD");
  if (chipNumbers.length === 0 || !session || !(await mayAudit(session, declarationId))) return 0;
  const matches = await prisma.chipReading.findMany({
    where: {
      chipNumber: { in: chipNumbers },
      animalResult: { audit: { declarationId: { not: declarationId } } }
    },
    select: { chipNumber: true }
  });
  return new Set(matches.map((r) => r.chipNumber)).size;
}

const CLOSE_COMMENT_MAX = 1000;

// Closes a declaration before its audit is complete. The reason is mandatory and kept with who closed it and when.
export async function closeDeclaration(formData: FormData): Promise<void> {
  const session = await requireRole("SUPERVISOR", "HEAD");
  const declarationId = Number(formData.get("declarationId"));
  if (!Number.isInteger(declarationId) || !(await mayAudit(session, declarationId))) return;

  const comment = String(formData.get("closeComment") ?? "").trim().slice(0, CLOSE_COMMENT_MAX);
  const returnTo = headReturn(formData, declarationId);
  if (!comment) redirect(`${returnTo}?closeError=1`);

  // The declaration carries the current closing; DeclarationClosure keeps the history (it survives a reopen).
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    const closed = await tx.declaration.updateMany({
      where: { id: declarationId, closedAt: null },
      data: { closedAt: now, closedByCivilId: session.civilId, closeComment: comment }
    });
    if (closed.count === 1) {
      await tx.declarationClosure.create({
        data: { declarationId, closedAt: now, closedByCivilId: session.civilId, comment }
      });
    }
  });

  revalidatePath(`/supervisor/${declarationId}`);
  revalidatePath(`/head-supervisor/${declarationId}`);
  revalidatePath("/supervisor");
  revalidatePath("/head-supervisor");
  redirect(returnTo);
}

function headReturn(formData: FormData, declarationId: number): string {
  const raw = String(formData.get("returnTo") ?? "").trim();
  return /^\/(?:head-)?supervisor\/\d+$/.test(raw) ? raw : `/supervisor/${declarationId}`;
}
