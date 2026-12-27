// Scope: whether the newest read of a merged pull request says enough to act
// on the merge without a person: who opened it, the merge and all its labels.
import type { PullReadinessFacts } from "../core/pull-readiness.ts";
import type { Queries } from "./connection.ts";
import { readinessFacts } from "./pull-readiness.ts";
import { settlementOf } from "./pull-settlement.ts";
import type { SourceItemView } from "./source-model.ts";
import { readUpToDate } from "./source-reads.ts";

/** The facts of that read, or undefined when it missed something. A read that
 * leaves the labels out keeps the older ones on the item, so a hold can be
 * missing there however fresh the read is. */
export function completeMergeRead(
  tx: Queries,
  item: SourceItemView,
  nowMs: number,
  mayBeOlder: boolean,
): PullReadinessFacts | undefined {
  const facts = readinessFacts(tx, item, nowMs, mayBeOlder);
  const settlement = settlementOf(tx, item);
  const { comparison, pullLabels, state } = item.families;
  if (
    !facts?.mergeSha ||
    facts.author === undefined ||
    settlement?.outcome !== "merged" ||
    facts.mergeSha !== settlement.mergeSha ||
    comparison?.coverage !== "complete"
  )
    return undefined;
  const sameRead = [pullLabels, state].every(
    (family) => family?.revision === comparison.revision,
  );
  return sameRead &&
    readUpToDate(tx, { partition: item.partition, target: item.item })
    ? facts
    : undefined;
}
