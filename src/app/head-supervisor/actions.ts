"use server";
// Server actions for the head supervisor: assignGroup (link supervisor + visit date to a group), add/remove supervisor, and audit approval.

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { requireRole } from "@/lib/session";
import type { AnimalType, GatheringPoint, GroupType } from "@/generated/prisma/enums";

export interface ActionState {
  error?: string;
}

// Assign or unassign a supervisor (and visit date) to a farmer group; deletes the row when no supervisor is selected.
export async function assignGroup(formData: FormData): Promise<void> {
  await requireRole("HEAD");
  const animalType = String(formData.get("animalType") ?? "") as AnimalType;
  const gatheringPoint = String(formData.get("gatheringPoint") ?? "") as GatheringPoint;
  const groupType = String(formData.get("groupType") ?? "") as GroupType;
  const soloRaw = formData.get("soloDeclarationId");
  const soloDeclarationId = soloRaw ? Number(soloRaw) : null;
  const supervisorIdRaw = String(formData.get("supervisorId") ?? "").trim();
  const supervisorId = supervisorIdRaw !== "" ? Number(supervisorIdRaw) : null;
  const scheduledDateRaw = String(formData.get("scheduledDate") ?? "").trim();
  const scheduledDate =
    scheduledDateRaw && /^\d{4}-\d{2}-\d{2}$/.test(scheduledDateRaw)
      ? new Date(`${scheduledDateRaw}T00:00:00.000Z`)
      : null;

  if (!animalType || !gatheringPoint || !groupType) return;

  const groupKey =
    soloDeclarationId != null
      ? `${animalType}_${gatheringPoint}_SOLO_${soloDeclarationId}`
      : `${animalType}_${gatheringPoint}_SMALL`;

  if (!supervisorId) {
    await prisma.assignment.deleteMany({ where: { groupKey } });
  } else {
    await prisma.assignment.upsert({
      where: { groupKey },
      update: { supervisorId, scheduledDate },
      create: {
        supervisorId,
        animalType,
        gatheringPoint,
        groupType,
        soloDeclarationId,
        groupKey,
        scheduledDate
      }
    });
  }

  revalidatePath("/head-supervisor");
}

// Approve (approve=1) or withdraw approval (approve=0) of a declaration's audit. Saving the audit again also withdraws it.
export async function setAuditApproval(formData: FormData): Promise<void> {
  await requireRole("HEAD");
  const declarationId = Number(formData.get("declarationId"));
  if (!Number.isInteger(declarationId)) return;
  const approve = formData.get("approve") === "1";

  // An audit with no saved site and no reason for a failed visit has nothing to approve.
  if (approve) {
    const audit = await prisma.audit.findUnique({
      where: { declarationId },
      select: { visitFailureReason: true, _count: { select: { animalResults: true } } }
    });
    if (!audit || (audit._count.animalResults === 0 && !audit.visitFailureReason)) return;
  }

  await prisma.audit.updateMany({
    where: { declarationId },
    data: { approvedAt: approve ? new Date() : null }
  });

  revalidatePath(`/head-supervisor/${declarationId}`);
  revalidatePath("/head-supervisor");
}

// Reopens a declaration that was closed early, so its audit can continue. The declaration's current closing fields are
// cleared; the closing stays in DeclarationClosure, marked with who reopened it and when.
export async function reopenDeclaration(formData: FormData): Promise<void> {
  const session = await requireRole("HEAD");
  const declarationId = Number(formData.get("declarationId"));
  if (!Number.isInteger(declarationId)) return;

  await prisma.$transaction(async (tx) => {
    const decl = await tx.declaration.findUnique({
      where: { id: declarationId },
      select: { closedAt: true, closedByCivilId: true, closeComment: true }
    });
    if (!decl?.closedAt) return;

    const now = new Date();
    const open = await tx.declarationClosure.findFirst({
      where: { declarationId, reopenedAt: null },
      orderBy: { closedAt: "desc" }
    });
    if (open) {
      await tx.declarationClosure.update({
        where: { id: open.id },
        data: { reopenedAt: now, reopenedByCivilId: session.civilId }
      });
    } else {
      // Closed before the history existed: record that closing now so it is not lost.
      await tx.declarationClosure.create({
        data: {
          declarationId,
          closedAt: decl.closedAt,
          closedByCivilId: decl.closedByCivilId ?? "",
          comment: decl.closeComment ?? "",
          reopenedAt: now,
          reopenedByCivilId: session.civilId
        }
      });
    }
    await tx.declaration.update({
      where: { id: declarationId },
      data: { closedAt: null, closedByCivilId: null, closeComment: null }
    });
  });

  revalidatePath(`/head-supervisor/${declarationId}`);
  revalidatePath(`/supervisor/${declarationId}`);
  revalidatePath("/head-supervisor");
  revalidatePath("/supervisor");
}

// Add a new supervisor by Civil ID and name, or update the name if the Civil ID already exists.
export async function addSupervisor(
  _prev: ActionState,
  formData: FormData
): Promise<ActionState> {
  await requireRole("HEAD");
  const civilId = String(formData.get("civilId") ?? "").trim();
  const name = String(formData.get("name") ?? "").trim();

  if (!civilId || !name) return { error: "يرجى إدخال الرقم المدني والاسم." };
  if (!/^\d{12}$/.test(civilId))
    return { error: "الرقم المدني يجب أن يتكون من 12 رقماً." };

  await prisma.supervisor.upsert({
    where: { civilId },
    update: { name },
    create: { civilId, name }
  });

  revalidatePath("/head-supervisor");
  return {};
}

// Delete a supervisor by id; cascades to their assignments via the schema relation.
export async function removeSupervisor(formData: FormData): Promise<void> {
  await requireRole("HEAD");
  const id = Number(formData.get("supervisorId"));
  if (!Number.isFinite(id) || id <= 0) return;
  await prisma.supervisor.delete({ where: { id } });
  revalidatePath("/head-supervisor");
}
