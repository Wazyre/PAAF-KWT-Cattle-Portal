// Feature switches for the farmer portal (new registrations / updates to existing declarations).
// Managed from the CLI with `npm run access`; read here on every request, so changes apply instantly.
import type { AccessMode, Feature } from "@/generated/prisma/enums";
import { prisma } from "./prisma";

export interface FeatureAccessState {
  mode: AccessMode;
  civilIds: string[];
  /** Shut out whatever the mode is. */
  blockedCivilIds: string[];
}

// A feature with no stored row is open to everyone.
const DEFAULT_STATE: FeatureAccessState = { mode: "ALL", civilIds: [], blockedCivilIds: [] };

export function isAllowed(state: FeatureAccessState, civilId: string): boolean {
  if (state.blockedCivilIds.includes(civilId)) return false;
  if (state.mode === "ALL") return true;
  if (state.mode === "OFF") return false;
  return state.civilIds.includes(civilId);
}

export async function getFeatureState(
  feature: Feature
): Promise<FeatureAccessState> {
  const row = await prisma.featureAccess.findUnique({ where: { feature } });
  return row
    ? { mode: row.mode, civilIds: row.civilIds, blockedCivilIds: row.blockedCivilIds }
    : DEFAULT_STATE;
}

// Whether this citizen may currently use the given feature.
export async function isFeatureAllowed(
  feature: Feature,
  civilId: string
): Promise<boolean> {
  // Superusers are never locked out by the switches, so they can always open the farmer forms.
  if (await prisma.superuser.findUnique({ where: { civilId } })) return true;
  return isAllowed(await getFeatureState(feature), civilId);
}

export async function setFeatureState(
  feature: Feature,
  state: FeatureAccessState
): Promise<void> {
  await prisma.featureAccess.upsert({
    where: { feature },
    create: { feature, ...state },
    update: state
  });
}

// A declaration whose audit has started (or that was closed early) can no longer be edited by the farmer: the audit
// results are tied to the sites as they were declared. This holds whatever the switches say.
export async function isDeclarationLocked(
  civilId: string,
  db: Pick<typeof prisma, "declaration"> = prisma
): Promise<boolean> {
  const d = await db.declaration.findUnique({
    where: { civilId },
    select: { closedAt: true, audit: { select: { id: true } } }
  });
  return !!d && (!!d.closedAt || !!d.audit);
}

export const AUDIT_STARTED_ERROR =
  "لا يمكن تعديل الإقرار بعد بدء التدقيق عليه أو إغلاق المعاملة.";
export const REGISTRATION_CLOSED_ERROR =
  "التسجيل الجديد غير متاح حالياً لهذا الرقم المدني.";
export const UPDATES_CLOSED_ERROR =
  "تعديل الإقرارات غير متاح حالياً لهذا الرقم المدني.";
