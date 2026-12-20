import {
  CANONICAL_STATES,
  type IssueState,
  type StateMap,
} from "../../../../../plugin/shared/tracker/port.ts";

/**
 * The state categories a tracker reports. A recognized category is
 * authoritative; the name is consulted only when the tracker gives none.
 * Exported so the parent-status reconciler applies the same precedence.
 */
export const KNOWN_STATE_TYPES = new Set([
  "triage",
  "backlog",
  "unstarted",
  "started",
  "completed",
  "canceled",
  "duplicate",
]);

/**
 * The fallback's whole state names, compared exactly (case-insensitive). A
 * substring match would read "Incomplete" as complete and "Not done" as done,
 * hiding unfinished children from a parent's completion verdict; a name
 * outside these sets stays incomplete.
 */
const ABANDONED_STATE_NAMES = new Set(["canceled", "cancelled", "duplicate"]);
const COMPLETED_STATE_NAMES = new Set([
  "done",
  "complete",
  "completed",
  "finished",
  "closed",
]);

/**
 * Whether a tracker state name is the given configured name. Names compare
 * trimmed and case-insensitively everywhere a state name is matched, so the
 * child classification below and the parent-status reconciler cannot
 * disagree about one state.
 */
export function stateNameEquals(
  name: string | undefined,
  configured: string | null,
): boolean {
  return (
    configured !== null &&
    (name ?? "").trim().toLowerCase() === configured.trim().toLowerCase()
  );
}

/**
 * Which completion bucket a sub-issue's state falls in.
 *
 * `abandoned` (canceled, duplicate) is terminal but not delivered: such a
 * child will never complete, so counting it as incomplete would keep
 * `all_complete` false forever on any parent that cancelled a child.
 *
 * Category first, name second. Once the category is recognized it alone
 * decides; a state named "Canceled Backlog Items" whose category is
 * `completed` is done. Names are the fallback for a tracker answer that
 * carries no category: the consumer's own `issue_tracker.states` names
 * first, when given, so a `done` named "Shipped" is complete and an
 * `in_review` named "Closed" is not; then the common English names.
 */
export function classifyChildState(
  state: Partial<IssueState> | undefined,
  stateNames?: Readonly<StateMap>,
): "completed" | "abandoned" | "incomplete" {
  const type = (state?.type ?? "").toLowerCase();
  if (KNOWN_STATE_TYPES.has(type)) {
    if (type === "canceled" || type === "duplicate") return "abandoned";
    if (type === "completed") return "completed";
    return "incomplete";
  }
  const name = (state?.name ?? "").trim().toLowerCase();
  const configured =
    stateNames === undefined
      ? undefined
      : CANONICAL_STATES.find((s) => {
          const configured = stateNames[s];
          return configured !== null && stateNameEquals(name, configured);
        });
  if (configured === "canceled" || configured === "duplicate")
    return "abandoned";
  if (configured === "done") return "completed";
  if (configured !== undefined) return "incomplete";
  if (ABANDONED_STATE_NAMES.has(name)) return "abandoned";
  if (COMPLETED_STATE_NAMES.has(name)) return "completed";
  return "incomplete";
}
