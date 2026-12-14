// Badge showing how far the audit of a declaration has got (shared by the investigator and head investigator lists).
import type { AuditProgress } from "@/lib/audit-status";

const STYLES: Record<AuditProgress["state"], string> = {
  NONE: "bg-gray-100 text-gray-500",
  FAILED_VISIT: "bg-red-100 text-red-800",
  PARTIAL: "bg-amber-100 text-amber-800",
  COMPLETE: "bg-green-100 text-green-800"
};

export default function AuditStatusBadge({ progress }: { progress: AuditProgress }) {
  const text =
    progress.state === "COMPLETE"
      ? "مكتمل"
      : progress.state === "PARTIAL"
      ? `جزئي (${progress.done} من ${progress.total})`
      : progress.state === "FAILED_VISIT"
      ? "تعذّرت الزيارة"
      : "لم يُدقّق";
  return (
    <span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${STYLES[progress.state]}`}>
      {text}
    </span>
  );
}
