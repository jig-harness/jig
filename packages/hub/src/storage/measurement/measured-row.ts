// Scope: one measured fact as a reader sees it. The report of a run comes with
// the rows beside it. The whole report of an item is cut down to the facts that
// are measured, because the rest can name items the reader may not see.
import type { Queries } from "../connection.ts";
import { type BoundaryReader, maySee, type Sight } from "./boundary.ts";
import { type Evidence, type Fields, fields } from "./model.ts";
import {
  type AppliedBundle,
  appliedBundles,
  type LearningSignal,
  learningSignals,
  type TokenLine,
  tokenLines,
} from "./run-parts.ts";
import { reportsOf } from "./samples.ts";

/** What a report listed, or that the host left the list out. */
type Listed<Item> =
  | {
      readonly kind: "measured";
      readonly items: readonly Item[];
      /** How many more there are that the reader may not see. */
      readonly hidden: number;
    }
  | { readonly kind: "absent" };

export interface MeasuredRow extends Omit<Evidence, "boundary"> {
  /** The parts of a run's report. */
  readonly run?: {
    readonly tokens: Listed<TokenLine>;
    readonly bundles: Listed<AppliedBundle>;
    readonly signals: readonly LearningSignal[];
  };
}

function listed<Item>(
  all: readonly Item[] | undefined,
  maySee: (item: Item) => boolean = () => true,
): Listed<Item> {
  if (!all) return { kind: "absent" };
  const items = all.filter(maySee);
  return { kind: "measured", items, hidden: all.length - items.length };
}

const ITEM_FACTS: readonly string[] = [
  "state",
  "closedAtMs",
  "headSha",
  "baseSha",
  "additions",
  "deletions",
  "changedFiles",
  "unresolvedThreadCount",
];
const APPROVAL_FACTS: readonly string[] = [
  "forgeDecision",
  "requirementsDigest",
  "decisionChangedAtMs",
  "baseRef",
  "coverage",
];

const only = (names: readonly string[], value: unknown): Fields =>
  Object.fromEntries(
    Object.entries(fields(value) ?? {}).filter(([name]) =>
      names.includes(name),
    ),
  );

function itemDetails({
  source,
  details,
}: Pick<Evidence, "source" | "details">): Fields {
  if (source === "forge-review-page")
    return { page: fields(details.page) ?? {} };
  const observation = fields(details.observation) ?? {};
  const { approvalEvidence: approval } = observation;
  return {
    trust: details.trust,
    observation: only(ITEM_FACTS, observation),
    ...(approval ? { approval: only(APPROVAL_FACTS, approval) } : {}),
  };
}

/** Leave the name of a parent run out when the reader may not see that run. */
function withoutHiddenParent(
  tx: Queries,
  { boundary: _repositories, ...row }: Evidence,
  sight: Sight,
  boundaries: BoundaryReader,
): MeasuredRow {
  const parents =
    row.parentRunId === null ? [] : reportsOf(tx, row.parentRunId);
  if (parents.every((parent) => maySee(sight, boundaries, parent))) return row;
  const { parentRunId: _parent, ...run } = fields(row.details.run) ?? {};
  return {
    ...row,
    parentRunId: null,
    details: { ...row.details, ...(row.kind === "run" ? { run } : {}) },
  };
}

export function measuredRow(
  tx: Queries,
  evidence: Evidence,
  sight: Sight,
  boundaries: BoundaryReader,
): MeasuredRow {
  const row = withoutHiddenParent(tx, evidence, sight, boundaries);
  if (row.kind === "report") return { ...row, details: itemDetails(row) };
  if (row.kind !== "run") return row;
  const lines = tokenLines(tx, row);
  return {
    ...row,
    run: {
      tokens: listed(lines.length > 0 ? lines : undefined),
      // A run can apply the context of another repository than its own.
      bundles: listed(
        appliedBundles(tx, row),
        ({ repoId }) => sight.of([repoId.toLowerCase()]) === "visible",
      ),
      signals: learningSignals(tx, row),
    },
  };
}
