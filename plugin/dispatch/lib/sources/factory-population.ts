/**
 * The issues assigned to the factory identity, in every state the epic walk
 * reads, and the part of them in the repository's dispatch states that the
 * pickup report covers.
 */
import { failedBy, outboundFailure } from "../../../shared/outbound/failure.ts";
import { failed, ok, type Outcome } from "../../../shared/outcome.ts";
import { currentMs } from "../../../shared/time.ts";
import type {
  CanonicalState,
  PoolIssue,
  Tracker,
} from "../../../skills/do-item/scripts/lib/tracker/port.ts";
import { failureText } from "../text.ts";
import type { DispatchSection, FacetRecord } from "../types.ts";
import { passedBefore, within } from "./bounded.ts";
import { servedOpenStates, type ServedView } from "./served-reads.ts";
import { assignmentReport, type FacetBound } from "./tracker-facets.ts";

/**
 * The items assigned to `identity`, held to `bound` when there is one: not
 * started once it has ended (`stopped`), and given its signal so the
 * detection the read waits on ends with it; `unreadable` with what the
 * tracker's read threw.
 */
async function readAssigned(
  tracker: Tracker,
  identity: string,
  states: readonly CanonicalState[],
  bound: FacetBound | undefined,
): Promise<Outcome<PoolIssue[], "stopped" | "unreadable">> {
  if (
    bound !== undefined &&
    (bound.signal.aborted || currentMs() >= bound.deadline)
  )
    return failedBy(
      "stopped",
      outboundFailure("unreachable", passedBefore("the read could start")),
      passedBefore("the read could start"),
    );
  try {
    return ok(
      bound === undefined
        ? await tracker.assignedIssues(identity, states)
        : await within(
            tracker.assignedIssues(identity, states, {
              signal: bound.signal,
              deadline: bound.deadline,
            }),
            bound,
          ),
    );
  } catch (error) {
    return failed("unreadable", failureText(error), error);
  }
}

/** Every issue a view holds, in whatever state. */
export function population(view: ServedView): PoolIssue[] {
  return (
    view.all?.() ?? [...view.open().map((h) => h.issue), ...view.progress()]
  );
}

/** The repository's dispatch states applied to its own projection of the native queue. */
function factoryItems(
  tracker: Tracker,
  section: DispatchSection,
  all: PoolIssue[],
): PoolIssue[] {
  return all.filter((issue) =>
    section.states.some(
      (state) =>
        tracker
          .stateName(state as CanonicalState, issue.nativeType ?? null)
          ?.trim()
          .toLowerCase() === issue.state.name.trim().toLowerCase(),
    ),
  );
}

/** Keep all assigned epic states for the walk and use dispatch states for the pickup report. */
export async function factoryPopulation(
  tracker: Tracker,
  section: DispatchSection,
  identity: string,
  view: ServedView | undefined,
  bound: FacetBound | undefined,
  stores: FacetRecord | undefined,
) {
  const states = [
    ...new Set([
      ...((section.states ?? []) as CanonicalState[]),
      ...servedOpenStates(tracker),
    ]),
  ];
  const listed =
    view === undefined
      ? await readAssigned(tracker, identity, states, bound)
      : ok(population(view));
  if (!listed.ok) return listed;
  const assigned = await assignmentReport(
    tracker,
    ok(factoryItems(tracker, section, listed.value)),
    stores,
    bound,
  );
  return assigned.ok
    ? ok({ ...assigned.value, queue: listed.value })
    : assigned;
}
