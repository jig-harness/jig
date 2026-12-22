// Scope: whether an issue is still the one that an agent asked a person about
// (docs/adr/ADR-0036), by the reads of it that the Hub keeps.
import type { Queries } from "./connection.ts";
import { canonicalJson } from "./records.ts";
import {
  appliedSource,
  observed,
  type SourcePosition,
  sourceEvidenceMatches,
  trackerFacts,
} from "./source.ts";

/** What the work of a hosted attempt itself changes in an issue: its claim, the
 * label of its dispatch, and what its host sets back. */
const MOVED_BY_WORK = [
  ...["state", "workflowState", "assignee", "assigneeId", "assignees"],
  ...["issueLabels", "priority"],
];

/**
 * Whether the issue is still the one that an agent asked about. A newer read
 * may differ in what the work itself moves and in how people sort the issue.
 * Any other change, such as a new title or blocker, ends the question. Without
 * a complete read of everything announced nobody can say.
 */
export function questionEvidence(
  tx: Queries,
  input: SourcePosition,
): "same" | "changed" | "unknown" {
  if (sourceEvidenceMatches(tx, input)) return "same";
  const { partition, target, watermark } = input;
  const current = appliedSource(tx, partition, target)?.watermark ?? 0;
  if (
    current <= watermark ||
    !sourceEvidenceMatches(tx, { partition, target, watermark: current })
  )
    return "unknown";
  const kept = (at: number) => {
    const read = trackerFacts(tx, partition, target, at);
    const facts = read && observed(read.facts);
    return (
      facts &&
      canonicalJson(
        Object.fromEntries(
          Object.entries(facts).filter(([key]) => !MOVED_BY_WORK.includes(key)),
        ),
      )
    );
  };
  const admitted = kept(watermark);
  const latest = kept(current);
  if (admitted === undefined || latest === undefined) return "unknown";
  return admitted === latest ? "same" : "changed";
}
