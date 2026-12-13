// Domain enum values (ASCII, persisted) paired with Arabic display labels, plus proximity thresholds.
// Central Arabic labels for all enums. UI reads from here; DB stores ASCII enums.

export const GATHERING_POINTS = [
  { value: "WAFRA", label: "الوفرة" },
  { value: "JAHRA", label: "الجهراء" },
  { value: "KABD", label: "كبد" },
  { value: "ABDALI", label: "العبدلي" },
  { value: "MINA_ABDULLAH", label: "ميناء عبدالله" }
] as const;

export const ANIMAL_TYPES = [
  { value: "SHEEP_GOATS", label: "أغنام وماعز" },
  { value: "CAMELS", label: "إبل" },
  { value: "COWS", label: "أبقار" }
] as const;

export const VIOLATION_STATUSES = [
  { value: "NONE", label: "لا توجد مخالفة" },
  { value: "VIOLATION", label: "توجد مخالفة" }
] as const;

export const DIFFERENCE_REASONS = [
  { value: "DECLARED_MANUAL_MISMATCH", label: "فرق بين العدد المُصرَّح به والعدد اليدوي" },
  { value: "NOT_CHIPPED", label: "لم يتم ترقيم جميع الحيوانات" },
  { value: "MULTIPLE_CHIPS", label: "الحيوان يحمل أكثر من شريحة" },
  { value: "SCANNED_ELSEWHERE", label: "شرائح مقروءة في مواقع أخرى" },
  { value: "CHIP_DOESNT_BELONG", label: "أرقام الشرائح ليست مسجلة باسم المربي" }
] as const;

export const VISIT_FAILURE_REASONS = [
  { value: "FARMER_NOT_FOUND", label: "لم يتم العثور على المربّي في الموقع" },
  { value: "LOCATION_NOT_READY", label: "الموقع غير جاهز للزيارة الميدانية" },
  { value: "TEAM_STOPPED", label: "تم إيقاف فريق التدقيق" },
  { value: "OTHER", label: "أخرى" }
] as const;

// Generic enum value to Arabic label lookup; returns the value itself if no label is registered.
function labelOf(
  list: ReadonlyArray<{ value: string; label: string }>,
  value: string | null | undefined
): string {
  if (!value) return "";
  return list.find((x) => x.value === value)?.label ?? value;
}

export const gatheringPointLabel = (v: string | null | undefined) =>
  labelOf(GATHERING_POINTS, v);
export const animalTypeLabel = (v: string | null | undefined) =>
  labelOf(ANIMAL_TYPES, v);
export const violationStatusLabel = (v: string | null | undefined) =>
  labelOf(VIOLATION_STATUSES, v);
export const differenceReasonLabel = (v: string | null | undefined) =>
  labelOf(DIFFERENCE_REASONS, v);

export const visitFailureReasonLabel = (v: string | null | undefined) =>
  labelOf(VISIT_FAILURE_REASONS, v);

// Proximity threshold for "too close" farmer locations / readings.
export const PROXIMITY_METERS = 5;
export const PROXIMITY_SECONDS = 5;

// A farmer declaring fewer heads than this (in total) is flagged Declaration.lowHeadCount.
export const LOW_HEAD_THRESHOLD = 50;

/** A farmer with more chipped heads than this at a gathering point gets a SOLO group; the rest are bundled as SMALL. */
export const HEAD_THRESHOLD = 750;

// Minimum distance between two locations declared by the same farmer for the same animal type.
export const MIN_SITE_DISTANCE_METERS = 100;

// Males allowed per animal type of a declaration: at most this share of the declared heads ...
export const MALE_RATIO_LIMIT = 0.05;
// ... except that up to this many heads (per animal type) the limit is a flat number of males instead of a share.
export const SMALL_HERD_HEADS = 100;
export const SMALL_HERD_MAX_MALES = 5;
