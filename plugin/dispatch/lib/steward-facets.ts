/** A steward fills only a missing facet of an assignment it observed. */
import { withScreenCoverage } from "../../skills/do-item/scripts/lib/tracker/facets/screens.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import type {
  Facet,
  IssuePatch,
  PoolIssue,
  Tracker,
} from "../../skills/do-item/scripts/lib/tracker/port.ts";
import { queueHold } from "./queue-rank.ts";
import {
  OWNER_WAIT,
  ownerEffectSignal,
  type OwnerPermit,
} from "./owner-effects.ts";

interface FacetRecord {
  kind: "facet";
  target: string;
  facet: Facet;
  value: string | number;
  reason: string;
}
type FacetTracker = Pick<
  Tracker,
  "poolIssue" | "unavailableFacets" | "postComment" | "updateIssue"
>;

/** The durable outcome an interrupted facet write can prove from the tracker. */
export async function reconcileStewardFacet(
  tracker: Pick<Tracker, "poolIssue">,
  record: FacetRecord,
): Promise<Outcome<"applied" | "skipped" | null>> {
  const patch = facetPatch(record);
  if (patch === null)
    return failed("invalid", "the steward facet or assigned target is invalid");
  const signal = AbortSignal.timeout(60_000);
  try {
    const current = await tracker.poolIssue(record.target, signal);
    if (current === null) return ok("skipped");
    const actual =
      record.facet === "priority" ? current.priority : current[record.facet];
    if (actual === record.value) return ok("applied");
    if (record.facet === "priority" ? actual !== 0 : actual !== null)
      return ok("skipped");
    return ok(null);
  } catch (cause) {
    return failed(
      "tracker",
      `the steward could not reconcile the missing facet: ${cause instanceof Error ? cause.message : String(cause)}`,
      cause,
    );
  }
}

/**
 * Record intent before the mutation, then re-read at the write boundary.
 * A changed assignment, a partial read or a nonempty unmapped store refuses
 * the write. Tracker failures stay visible rather than looking like a skip.
 */
export async function applyStewardFacet(
  tracker: FacetTracker,
  record: FacetRecord,
  queue: readonly PoolIssue[],
  policy: { hitl?: string; manualOps?: string } = {},
  permit?: OwnerPermit,
): Promise<Outcome<"applied" | "skipped">> {
  const observed = queue.find((i) => i.identifier === record.target);
  const patch = facetPatch(record);
  if (!observed || patch === null)
    return failed("invalid", "the steward facet or assigned target is invalid");
  if (!writable(observed, observed, record.facet, policy)) return ok("skipped");
  const signal = AbortSignal.timeout(60_000);
  const stillWritable = async () => {
    const issue = await tracker.poolIssue(record.target, signal);
    if (!issue || !writable(issue, observed, record.facet, policy))
      return false;
    const checked = await withScreenCoverage(tracker, issue, signal, [
      record.facet,
    ]);
    return !checked.unavailableFacets?.includes(record.facet);
  };
  try {
    if (!(await stillWritable())) return ok("skipped");
    if (permit !== undefined && !(await permit("steward")))
      return failed("owner-unavailable", OWNER_WAIT);
    await tracker.postComment(
      record.target,
      `Steward proposes filling the missing ${record.facet} with ${String(record.value)}. ${record.reason}\n\nThe value is written only if it is still empty when read immediately before the update.`,
      permit === undefined ? signal : ownerEffectSignal(signal),
    );
    if (!(await stillWritable())) return ok("skipped");
    if (permit !== undefined && !(await permit("steward")))
      return failed("owner-unavailable", OWNER_WAIT);
    await tracker.updateIssue(
      record.target,
      patch,
      permit === undefined ? signal : ownerEffectSignal(signal),
    );
    return ok("applied");
  } catch (cause) {
    return failed(
      "tracker",
      `the steward could not read or fill the missing facet: ${cause instanceof Error ? cause.message : String(cause)}`,
      cause,
    );
  }
}

/** The facets a steward record could fill on an assigned issue as read: empty, mapped and not held. */
export function missingFacets(
  issue: PoolIssue,
  policy: { hitl?: string; manualOps?: string } = {},
): Facet[] {
  return (["priority", "type", "size"] as const).filter((facet) =>
    writable(issue, issue, facet, policy),
  );
}

function emptyFacet(issue: PoolIssue, facet: Facet) {
  return (
    !issue.unmappedFacets?.includes(facet) &&
    !issue.unavailableFacets?.includes(facet) &&
    (facet === "priority" ? issue.priority === 0 : issue[facet] === null)
  );
}

function writable(
  issue: PoolIssue | null,
  observed: PoolIssue,
  facet: Facet,
  policy: { hitl?: string; manualOps?: string },
): boolean {
  return (
    issue !== null &&
    issue.identifier === observed.identifier &&
    observed.assignee !== null &&
    issue.assignee?.id === observed.assignee.id &&
    ["triage", "backlog", "unstarted"].includes(issue.state.type) &&
    emptyFacet(issue, facet) &&
    queueHold({ issue, blockers: [], unblocks: 0 }, policy) === null
  );
}

function facetPatch(record: FacetRecord): IssuePatch | null {
  if (!record.reason.trim() || record.reason.length > 4_000) return null;
  if (record.facet === "priority")
    return typeof record.value === "number" &&
      Number.isInteger(record.value) &&
      record.value >= 1 &&
      record.value <= 4
      ? { priority: record.value }
      : null;
  if (
    (record.facet === "type" || record.facet === "size") &&
    typeof record.value === "string" &&
    record.value.trim() === record.value &&
    record.value.length > 0 &&
    record.value.length <= 100 &&
    !/[\r\n]/.test(record.value)
  )
    return { [record.facet]: record.value };
  return null;
}
