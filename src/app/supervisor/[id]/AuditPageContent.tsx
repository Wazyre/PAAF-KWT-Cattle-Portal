// Shared audit page body for both /supervisor and /head-supervisor: loads the declaration, runs alerts (proximity, male ratio), renders saved readings, and mounts AuditForm.
import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { requireRole } from "@/lib/session";
import { mayAudit } from "@/lib/assignments";
import { findProximityHits } from "@/lib/proximity";
import { exceedsMaleLimit } from "@/lib/heads";
import type { DeclarationChanges } from "@/lib/revision-diff";
import DeclarationView from "@/components/DeclarationView";
import { IconCheckCircle, IconAlertTriangle } from "@/components/icons";
import { GATHERING_POINTS, ANIMAL_TYPES, animalTypeLabel } from "@/lib/constants";
import { reopenDeclaration, setAuditApproval } from "@/app/head-supervisor/actions";
import { closeDeclaration } from "./actions";
import AuditForm from "./AuditForm";
import ChipFlagsTable from "./ChipFlagsTable";

// Gathering point Arabic label, falling back to the raw value if not found.
function gpLabel(value: string): string {
  return GATHERING_POINTS.find((g) => g.value === value)?.label ?? value;
}

// Animal type Arabic label, falling back to the raw value if not found.
function atLabel(value: string): string {
  return ANIMAL_TYPES.find((a) => a.value === value)?.label ?? value;
}

// Format a Date as "YYYY-MM-DD HH:mm:ss" using its ISO representation.
function fmtDate(d: Date): string {
  return new Date(d).toISOString().replace("T", " ").slice(0, 19);
}

const FIELD_LABELS: Record<string, string> = {
  gatheringPoint: "نقطة التجمّع",
  latitude: "خط العرض",
  longitude: "خط الطول",
  locationLink: "رابط الموقع",
  chippedCount: "مُرقّم",
  males: "ذكور",
  females: "إناث",
  numTenders: "عمال/رعاة"
};

// One Arabic line per difference stored in DeclarationRevision.changes (old value ← new value). Empty for revisions made before it was recorded.
function describeChanges(changes: DeclarationChanges | null): string[] {
  if (!changes) return [];
  const show = (field: string, v: unknown) => (field === "gatheringPoint" ? gpLabel(String(v)) : v === null || v === "" ? "—" : String(v));
  const lines: string[] = [];
  if (changes.mobile) lines.push(`الهاتف: ${changes.mobile.to} ← ${changes.mobile.from}`);
  if (changes.mobile2) lines.push(`الهاتف الثاني: ${changes.mobile2.to ?? "—"} ← ${changes.mobile2.from ?? "—"}`);
  for (const g of changes.groups ?? []) {
    const type = atLabel(g.animalType);
    if (g.status === "added") lines.push(`${type}: تمت إضافة النوع (${g.locations.length} موقع)`);
    else if (g.status === "removed") lines.push(`${type}: تمت إزالة النوع (${g.locations.length} موقع)`);
    else {
      for (const l of g.locations) {
        if (l.status === "added") lines.push(`${type}: موقع جديد ${l.to.latitude.toFixed(6)}, ${l.to.longitude.toFixed(6)} (${l.to.chippedCount} حيوان)`);
        else if (l.status === "removed") lines.push(`${type}: تمت إزالة الموقع ${l.from.latitude.toFixed(6)}, ${l.from.longitude.toFixed(6)} (${l.from.chippedCount} حيوان)`);
        else {
          const fields = Object.entries(l.fields).map(([f, c]) => `${FIELD_LABELS[f] ?? f}: ${show(f, c.to)} ← ${show(f, c.from)}`);
          lines.push(`${type} / ${l.at.latitude.toFixed(6)}, ${l.at.longitude.toFixed(6)} — ${fields.join("، ")}`);
        }
      }
    }
  }
  return lines;
}

interface AnimalGroupSnapshot {
  animalType: string;
  locations: Array<{
    gatheringPoint: string;
    latitude: number;
    longitude: number;
    chippedCount: number;
    males: number;
    females: number;
    numTenders: number;
  }>;
}

// Count contiguous runs of star-flagged readings; each run represents one animal carrying multiple chips.
function computeMultipleChipsCount(readings: { readAt: Date; flaggedSymbol: boolean }[]): number {
  const sorted = [...readings].sort((a, b) => a.readAt.getTime() - b.readAt.getTime());
  let count = 0;
  let inStarGroup = false;
  for (const r of sorted) {
    if (!r.flaggedSymbol) { inStarGroup = false; }
    else if (!inStarGroup) { count++; inStarGroup = true; }
  }
  return count;
}

// Loads the declaration with its audit, computes proximity and male-ratio alerts, renders saved readings, and mounts the AuditForm.
export default async function AuditPageContent({
  backHref,
  headSupervisorMode = false,
  ...props
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ saved?: string; animalType?: string; closeError?: string }>;
  backHref: string;
  headSupervisorMode?: boolean;
}) {
  const params = await props.params;
  const searchParams = await props.searchParams;
  const id = Number(params.id);
  if (!Number.isInteger(id)) return <NotFoundCard backHref={backHref} />;

  // Investigators only see declarations in their assigned groups (shown as "not found", same as a missing one).
  const session = await requireRole("SUPERVISOR", "HEAD");
  if (!(await mayAudit(session, id))) return <NotFoundCard backHref={backHref} />;

  const decl = await prisma.declaration.findUnique({
    where: { id },
    include: {
      // Fixed order: audit results refer to a site by its position in this list.
      animalGroups: { orderBy: { id: "asc" }, include: { locations: { orderBy: { id: "asc" } } } },
      audit: {
        include: {
          animalResults: {
            orderBy: [{ animalType: "asc" }, { siteIndex: "asc" }],
            include: { readings: { orderBy: { readAt: "asc" } } }
          }
        }
      },
      revisions: { orderBy: { revisedAt: "desc" } },
      closures: { orderBy: { closedAt: "desc" } }
    }
  });
  if (!decl) return <NotFoundCard backHref={backHref} />;

  // Names of the staff who closed / reopened it (their civil ID is shown when they are not on the investigators list).
  const staffIds = [...new Set(decl.closures.flatMap((c) => [c.closedByCivilId, c.reopenedByCivilId].filter((x): x is string => !!x)))];
  const staffNames = new Map(
    staffIds.length
      ? (await prisma.supervisor.findMany({ where: { civilId: { in: staffIds } }, select: { civilId: true, name: true } })).map((s) => [s.civilId, s.name] as const)
      : []
  );
  const who = (civilId: string | null) => (civilId ? (staffNames.get(civilId) ? `${staffNames.get(civilId)} (${civilId})` : civilId) : "—");

  const hits = await findProximityHits(id);

  const maleAlerts = decl.animalGroups
    .map((group) => {
      const totalChipped = group.locations.reduce((sum, l) => sum + l.chippedCount, 0);
      const totalMales = group.locations.reduce((sum, l) => sum + l.males, 0);
      if (exceedsMaleLimit(totalMales, totalChipped)) {
        return { animalType: group.animalType as string, totalMales, totalChipped };
      }
      return null;
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  const audit = decl.audit;

  const allReadings = audit?.animalResults.flatMap((r) => r.readings) ?? [];
  const offending = Array.from(
    new Set(
      allReadings
        .filter(
          (r) =>
            r.flaggedSymbol ||
            r.flaggedProximity ||
            r.flaggedMultipleChips ||
            r.flaggedDoesntBelong
        )
        .map((r) => r.rawChip)
    )
  );

  const requestedType = searchParams.animalType;
  const allAnimalTypes = [...new Set(decl.animalGroups.map((g) => g.animalType))];

  const animalTypes = allAnimalTypes
    .filter((type) => !requestedType || requestedType === type)
    .map((type) => {
      const group = decl.animalGroups.find((g) => g.animalType === type)!;
      return {
        type,
        label: animalTypeLabel(type),
        sites: group.locations.map((loc, siteIndex) => ({
          siteIndex,
          gatheringPointLabel: gpLabel(loc.gatheringPoint),
          declaredCount: loc.chippedCount
        }))
      };
    });

  // Cross-declaration chip lookup: find chip numbers from this audit that also
  // appear in any other declaration's readings (scanned at another location).
  const allChipNumbers = audit
    ? [...new Set(audit.animalResults.flatMap((r) => r.readings.map((c) => c.chipNumber)))]
    : [];

  let crossMatchSet = new Set<string>();
  if (allChipNumbers.length > 0) {
    const crossMatches = await prisma.chipReading.findMany({
      where: {
        chipNumber: { in: allChipNumbers },
        animalResult: { audit: { declarationId: { not: decl.id } } }
      },
      select: { chipNumber: true }
    });
    crossMatchSet = new Set(crossMatches.map((r) => r.chipNumber));
  }

  const defaults = audit
    ? {
        visitFailure: {
          reason: audit.visitFailureReason ?? "",
          note: audit.visitFailureNote ?? ""
        },
        animalResults: Object.fromEntries(
          allAnimalTypes.map((type) => {
            const group = decl.animalGroups.find((g) => g.animalType === type)!;
            return [
              type,
              group.locations.map((_, siteIndex) => {
                const result = audit.animalResults.find(
                  (r) => r.animalType === type && r.siteIndex === siteIndex
                );
                if (!result) return undefined;
                const nonStarCount = result.readings.filter((r) => !r.flaggedSymbol).length;
                const multipleChipsCount = computeMultipleChipsCount(result.readings);
                const scannedElsewhereCount = new Set(
                  result.readings.map((r) => r.chipNumber).filter((c) => crossMatchSet.has(c))
                ).size;
                return {
                  violationStatus: result.violationStatus,
                  differenceReasons: result.differenceReasons as string[],
                  locationLink: result.locationLink,
                  readingCount: result.readings.length,
                  manualCount: result.manualCount ?? null,
                  nonStarCount,
                  multipleChipsCount,
                  scannedElsewhereCount,
                  doesntBelongCount: result.doesntBelongCount ?? 0
                };
              })
            ];
          })
        )
      }
    : undefined;

  // Locations (per animal type + site) that already have an audit result.
  const totalLocations = decl.animalGroups.reduce((n, g) => n + g.locations.length, 0);
  const auditedLocations = decl.animalGroups.reduce(
    (n, g) =>
      n +
      g.locations.filter((_, siteIndex) =>
        audit?.animalResults.some(
          (r) => r.animalType === g.animalType && r.siteIndex === siteIndex
        )
      ).length,
    0
  );

  const visibleResults = audit?.animalResults.filter(
    (r) => !requestedType || r.animalType === requestedType
  ) ?? [];

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-bold text-gov-dark">
          تدقيق المعاملة رقم {decl.id}
        </h1>
        <Link href={backHref} className="text-sm font-semibold text-gov no-print">
          تدقيق معاملة أخرى
        </Link>
      </div>

      {searchParams.saved && (
        <div className="flex items-center gap-2 rounded-lg border border-green-400 bg-green-50 p-4 text-green-900">
          <IconCheckCircle className="h-5 w-5 shrink-0" />
          <span>تم حفظ بيانات التدقيق بنجاح.</span>
        </div>
      )}

      {maleAlerts.length > 0 && (
        <div className="danger-box space-y-2">
          <div className="flex items-center gap-2 font-bold">
            <IconAlertTriangle className="h-5 w-5 shrink-0" />
            <span>تنبيه: عدد الذكور يتجاوز الحد المسموح (5% من إجمالي الحيوانات المُرقّمة، وبحد أقصى 5 ذكور إذا كان الإجمالي 100 حيوان أو أقل)</span>
          </div>
          <ul className="space-y-1 text-sm">
            {maleAlerts.map((a, i) => (
              <li key={i}>
                {atLabel(a.animalType)}: {a.totalMales} ذكراً من أصل {a.totalChipped} حيوان مُرقّم ({((a.totalMales / a.totalChipped) * 100).toFixed(1)}%)
              </li>
            ))}
          </ul>
        </div>
      )}

      {hits.length > 0 && (
        <div className="danger-box space-y-2">
          <div className="flex items-center gap-2 font-bold">
            <IconAlertTriangle className="h-5 w-5 shrink-0" />
            <span>
              تنبيه: يوجد مربّون آخرون على بُعد 5 أمتار أو أقل من موقع هذا المربّي
            </span>
          </div>
          <ul className="space-y-1 text-sm">
            {hits.map((h, i) => (
              <li key={i}>
                {atLabel(h.thisAnimalType)} — الموقع رقم {h.thisSiteIndex + 1} ({h.thisLat.toFixed(6)},{" "}
                {h.thisLng.toFixed(6)}) يبعد {h.distance.toFixed(2)} م عن المربّي{" "}
                <strong>{h.otherName}</strong> — الرقم المدني{" "}
                <strong>{h.otherCivilId}</strong> (معاملة {h.otherDeclarationId}) — موقعه (
                {h.otherLat.toFixed(6)}, {h.otherLng.toFixed(6)})
              </li>
            ))}
          </ul>
        </div>
      )}

      <DeclarationView decl={decl} />

      {audit && offending.length > 0 && (
        <div className="warn-box space-y-1">
          <div className="font-bold">تحذير: أرقام شرائح تستوجب المراجعة ({offending.length})</div>
          <div className="text-sm">
            وُجد رمز/نجمة، أو تقارب زمني ≤ 5 ثوانٍ، أو مُصنَّف كـ"أكثر من شريحة / ليست باسم المربي":
          </div>
          <div className="text-sm font-mono break-all">{offending.join(" ، ")}</div>
        </div>
      )}

      {visibleResults.length > 0 && (
        <div className="card space-y-6">
          <h2 className="text-lg font-bold text-gov-dark">قراءات الشرائح المحفوظة</h2>
          {visibleResults.map((ar) => {
            const label = `${atLabel(ar.animalType)} — ${
              decl.animalGroups
                .find((g) => g.animalType === ar.animalType)
                ?.locations[ar.siteIndex]
                ? gpLabel(
                    decl.animalGroups.find((g) => g.animalType === ar.animalType)!
                      .locations[ar.siteIndex].gatheringPoint
                  )
                : `الموقع ${ar.siteIndex + 1}`
            }`;
            return (
              <div key={ar.id} className="space-y-2">
                {ar.latitude !== null && ar.longitude !== null && (
                  <p className="text-xs text-gray-500">
                    موقع القراءة:{" "}
                    <a
                      href={`https://www.openstreetmap.org/?mlat=${ar.latitude}&mlon=${ar.longitude}#map=17/${ar.latitude}/${ar.longitude}`}
                      target="_blank"
                      rel="noreferrer"
                      className="font-semibold text-gov hover:underline"
                    >
                      {ar.latitude.toFixed(6)}, {ar.longitude.toFixed(6)} ↗
                    </a>
                  </p>
                )}
                {ar.readings.length > 0 ? (
                  <ChipFlagsTable
                    resultId={ar.id}
                    label={label}
                    readings={ar.readings.map((r) => ({
                      id: r.id,
                      rawChip: r.rawChip,
                      readAt: fmtDate(r.readAt),
                      flaggedSymbol: r.flaggedSymbol,
                      flaggedProximity: r.flaggedProximity,
                      flaggedMultipleChips: r.flaggedMultipleChips,
                      flaggedDoesntBelong: r.flaggedDoesntBelong
                    }))}
                  />
                ) : (
                  <p className="text-sm text-gray-500">{label} — لا توجد قراءات محفوظة.</p>
                )}
              </div>
            );
          })}
        </div>
      )}

      {decl.closedAt ? (
        <div className="warn-box space-y-2">
          <div className="font-bold">هذه المعاملة مغلقة (أُغلقت قبل اكتمال التدقيق)</div>
          <p className="text-sm">
            تاريخ الإغلاق: {fmtDate(decl.closedAt)}
            {decl.closedByCivilId && <> — بواسطة الرقم المدني {decl.closedByCivilId}</>}
          </p>
          <p className="whitespace-pre-wrap text-sm">سبب الإغلاق: {decl.closeComment}</p>
          {headSupervisorMode ? (
            <form action={reopenDeclaration} className="no-print">
              <input type="hidden" name="declarationId" value={decl.id} />
              <button type="submit" className="btn-secondary">إعادة فتح المعاملة</button>
            </form>
          ) : (
            <p className="text-xs text-gray-600">لا يمكن إضافة بيانات تدقيق حتى يعيد رئيس المفتشين فتحها.</p>
          )}
        </div>
      ) : (
        <>
          <AuditForm
            declarationId={decl.id}
            animalTypes={animalTypes}
            animalTypeFilter={requestedType}
            defaults={defaults}
            headSupervisorMode={headSupervisorMode}
          />

          <div className="card space-y-3 no-print">
            <h2 className="text-lg font-bold text-gov-dark">إغلاق المعاملة مبكراً</h2>
            <p className="text-sm text-gray-600">
              استخدم هذا الخيار لإنهاء المعاملة قبل تدقيق جميع المواقع. كتابة سبب الإغلاق إلزامية، ولا يمكن إضافة بيانات تدقيق بعد الإغلاق إلا بعد أن يعيد رئيس المفتشين فتحها.
            </p>
            {searchParams.closeError && (
              <p className="text-sm font-semibold text-red-600">يرجى كتابة سبب الإغلاق.</p>
            )}
            <form action={closeDeclaration} className="space-y-3">
              <input type="hidden" name="declarationId" value={decl.id} />
              <input type="hidden" name="returnTo" value={`${headSupervisorMode ? "/head-supervisor" : "/supervisor"}/${decl.id}`} />
              <textarea
                name="closeComment"
                required
                maxLength={1000}
                rows={3}
                className="field-input"
                placeholder="سبب إغلاق المعاملة (إلزامي)"
              />
              <button type="submit" className="btn-secondary">إغلاق المعاملة</button>
            </form>
          </div>
        </>
      )}

      {headSupervisorMode && audit && (
        <div className="card space-y-3 no-print">
          <h2 className="text-lg font-bold text-gov-dark">اعتماد رئيس المفتشين</h2>
          <p className="text-sm text-gray-600">
            المواقع المُدقَّقة: {auditedLocations} من {totalLocations}. أي حفظ لاحق
            لبيانات التدقيق يُلغي الاعتماد.
          </p>
          <form action={setAuditApproval} className="flex flex-wrap items-center gap-3">
            <input type="hidden" name="declarationId" value={decl.id} />
            {audit.approvedAt ? (
              <>
                <span className="rounded-full bg-green-100 px-3 py-1 text-sm font-semibold text-green-800">
                  معتمد بتاريخ {fmtDate(audit.approvedAt)}
                </span>
                <input type="hidden" name="approve" value="0" />
                <button type="submit" className="btn-secondary">إلغاء الاعتماد</button>
              </>
            ) : (
              <>
                <span className="rounded-full bg-gray-100 px-3 py-1 text-sm font-semibold text-gray-600">
                  غير معتمد
                </span>
                <input type="hidden" name="approve" value="1" />
                <button
                  type="submit"
                  className="btn-primary"
                  disabled={audit.animalResults.length === 0 && !audit.visitFailureReason}
                >
                  اعتماد التدقيق
                </button>
              </>
            )}
          </form>
        </div>
      )}

      {decl.closures.length > 0 && (
        <div className="card space-y-3 no-print">
          <h2 className="text-lg font-bold text-gov-dark">سجل إغلاق المعاملة ({decl.closures.length})</h2>
          <ul className="space-y-2">
            {decl.closures.map((c) => (
              <li key={c.id} className="rounded-lg border border-gray-200 bg-gray-50 px-4 py-3 text-sm space-y-1">
                <div>
                  <span className="font-semibold text-gov-dark">أُغلقت</span> بتاريخ {fmtDate(c.closedAt)} — بواسطة {who(c.closedByCivilId)}
                </div>
                <div className="whitespace-pre-wrap text-gray-700">السبب: {c.comment || "—"}</div>
                <div className="text-xs text-gray-600">
                  {c.reopenedAt
                    ? `أُعيد فتحها بتاريخ ${fmtDate(c.reopenedAt)} — بواسطة ${who(c.reopenedByCivilId)}`
                    : "الإغلاق ساري حالياً"}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {decl.revisions.length > 0 && (
        <div className="card space-y-3 no-print">
          <h2 className="text-lg font-bold text-gov-dark">
            سجل التغييرات ({decl.revisions.length})
          </h2>
          <p className="text-sm text-gray-500">
            كل إدخال يمثّل النسخة السابقة من الإقرار قبل آخر تعديل.
          </p>
          <div className="space-y-2">
            {decl.revisions.map((rev, idx) => {
              const groups = rev.locations as unknown as AnimalGroupSnapshot[];
              const totalAnimals = groups.reduce(
                (sum, g) => sum + g.locations.reduce((s, l) => s + l.chippedCount, 0),
                0
              );
              const totalLocs = groups.reduce((sum, g) => sum + g.locations.length, 0);
              const changeLines = describeChanges(rev.changes as unknown as DeclarationChanges | null);
              return (
                <details
                  key={rev.id}
                  className="rounded-lg border border-gray-200 bg-gray-50"
                >
                  <summary className="cursor-pointer select-none px-4 py-3 text-sm font-semibold text-gov-dark">
                    النسخة {decl.revisions.length - idx} — تعديل بتاريخ{" "}
                    {new Date(rev.revisedAt).toISOString().replace("T", " ").slice(0, 16)} —
                    هاتف: {rev.mobile} — {totalLocs} موقع / {totalAnimals} حيوان
                  </summary>
                  <div className="border-t border-gray-200 px-4 pb-4 pt-3 space-y-3">
                    {changeLines.length > 0 && (
                      <div className="rounded-md bg-amber-50 px-3 py-2 text-xs text-gray-700">
                        <div className="mb-1 font-semibold text-gov-dark">ما تغيّر في هذا التعديل (القيمة الجديدة ← القيمة في هذه النسخة)</div>
                        <ul className="list-disc space-y-0.5 pr-4">
                          {changeLines.map((line, i) => (
                            <li key={i}>{line}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {groups.map((grp, gi) => (
                      <div key={gi} className="space-y-2">
                        <div className="text-sm font-semibold text-gov-dark">
                          {atLabel(grp.animalType)}
                        </div>
                        {grp.locations.map((loc, li) => (
                          <div key={li} className="space-y-1">
                            {grp.locations.length > 1 && (
                              <div className="text-xs text-gray-600 font-medium">
                                الموقع {li + 1}
                              </div>
                            )}
                            <div className="text-xs text-gray-500">
                              {gpLabel(loc.gatheringPoint)} —{" "}
                              {loc.latitude.toFixed(6)}, {loc.longitude.toFixed(6)}
                            </div>
                            <div className="overflow-x-auto">
                              <table className="w-full border-collapse text-xs">
                                <thead>
                                  <tr className="bg-gov-light text-gov-dark">
                                    <th className="border border-gray-300 px-2 py-1">مُرقّم</th>
                                    <th className="border border-gray-300 px-2 py-1">ذكور</th>
                                    <th className="border border-gray-300 px-2 py-1">إناث</th>
                                    <th className="border border-gray-300 px-2 py-1">عمال/رعاة</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  <tr className="text-center">
                                    <td className="border border-gray-300 px-2 py-1">{loc.chippedCount}</td>
                                    <td className="border border-gray-300 px-2 py-1">{loc.males}</td>
                                    <td className="border border-gray-300 px-2 py-1">{loc.females}</td>
                                    <td className="border border-gray-300 px-2 py-1">{loc.numTenders}</td>
                                  </tr>
                                </tbody>
                              </table>
                            </div>
                          </div>
                        ))}
                      </div>
                    ))}
                  </div>
                </details>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

// Fallback card shown when the requested declaration id is missing or invalid.
function NotFoundCard({ backHref }: { backHref: string }) {
  return (
    <div className="space-y-4">
      <div className="danger-box">
        لم يتم العثور على معاملة بهذا الرقم. تأكّد من رقم المعاملة.
      </div>
      <Link href={backHref} className="btn-secondary">
        رجوع
      </Link>
    </div>
  );
}
