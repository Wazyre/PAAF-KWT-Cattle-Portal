// Head-count helpers shared by the declaration action, the backfill script and the exports.
import { LOW_HEAD_THRESHOLD, MALE_RATIO_LIMIT, SMALL_HERD_HEADS, SMALL_HERD_MAX_MALES } from "./constants";

// Total declared (chipped) heads across every animal group and location.
export function totalHeads(
  groups: ReadonlyArray<{ locations: ReadonlyArray<{ chippedCount: number }> }>
): number {
  return groups.reduce(
    (sum, g) => sum + g.locations.reduce((s, l) => s + l.chippedCount, 0),
    0
  );
}

export function isLowHeadCount(total: number): boolean {
  return total < LOW_HEAD_THRESHOLD;
}

/** Most males one animal type may have: 5% of the heads, but when the heads are 100 or fewer the limit is 5 males. */
export function maxAllowedMales(totalHeads: number): number {
  return totalHeads <= SMALL_HERD_HEADS ? SMALL_HERD_MAX_MALES : totalHeads * MALE_RATIO_LIMIT;
}

export function exceedsMaleLimit(totalMales: number, totalHeads: number): boolean {
  return totalHeads > 0 && totalMales > maxAllowedMales(totalHeads);
}
