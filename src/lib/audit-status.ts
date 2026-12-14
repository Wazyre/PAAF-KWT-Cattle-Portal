// How far the audit of one declaration has got for one animal type, for the badges on the investigators' lists.

export type AuditState = "NONE" | "FAILED_VISIT" | "PARTIAL" | "COMPLETE";

export interface AuditProgress {
  state: AuditState;
  /** Sites of this animal type with a saved result. */
  done: number;
  /** Sites of this animal type in the declaration. */
  total: number;
}

/**
 * An audit row alone does not mean the declaration was audited: it also exists when only the reason the visit failed
 * was saved. "Complete" needs a saved result for every site of the animal type.
 */
export function auditProgress(
  audit: { visitFailureReason: string | null; animalResults: ReadonlyArray<{ animalType: string }> } | null,
  animalType: string,
  totalSites: number
): AuditProgress {
  const done = audit ? audit.animalResults.filter((r) => r.animalType === animalType).length : 0;
  if (done === 0) return { state: audit?.visitFailureReason ? "FAILED_VISIT" : "NONE", done, total: totalSites };
  return { state: done >= totalSites ? "COMPLETE" : "PARTIAL", done, total: totalSites };
}
