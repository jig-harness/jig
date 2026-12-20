/**
 * The part of a repository's `dispatch` section that picking an item up reads:
 * the factory identity and the states whose items are pickups. Kept code reads
 * it without loading the dispatcher; the dispatcher's own section builds on it.
 */
import { isMapping } from "../../../../../plugin/shared/config-layers.ts";
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../plugin/shared/outcome.ts";
import type { TrackerConfig } from "../../../../../plugin/shared/tracker/config.ts";
import { CANONICAL_STATES } from "../../../../../plugin/shared/tracker/port.ts";

export const DEFAULT_DISPATCH_STATES = ["todo"];

/** Every key the `dispatch` section accepts: a misspelt one would silently keep the default it was written to change. */
const DISPATCH_KEYS = [
  "identity",
  "person",
  "states",
  "followup_command",
  "stalled_after",
  "stalled_scope",
  "stalled_relaunch",
  "red_base_failures",
  "red_base_window",
  "red_base_resume_at",
  "missing_priority",
  "blocked_after",
  "drive_rounds_flat",
  "reviewer_failures_before_escalation",
  "pickup_within",
  "pickup_deadline",
  "followup_within",
  "followup_stale_after",
  "followup_routine",
  "notices_linger",
  "notices_branch",
  "renotify_after",
  "labels",
  "adopt",
  "pool",
  "epic_width",
  "overlap",
  "redrive",
  "allowed_providers",
];

export function pickupStates(
  value: unknown,
  tracker: Pick<TrackerConfig, "states">,
  field = "states",
): Outcome<string[], "invalid"> {
  if (value === undefined || value === null) return ok(DEFAULT_DISPATCH_STATES);
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((s) => !(CANONICAL_STATES as readonly unknown[]).includes(s))
  )
    return failed(
      "invalid",
      `dispatch.${field} must be a nonempty list of canonical states (${CANONICAL_STATES.join(", ")})`,
    );
  if (new Set(value).size !== value.length)
    return failed("invalid", `dispatch.${field} lists a state twice`);
  // `do-item`'s claim moves an item there: a claimed item is never a pickup.
  if (value.includes("in_progress"))
    return failed(
      "invalid",
      `dispatch.${field} cannot list in_progress, the state do-item's claim moves an item to`,
    );
  // An item there has a pull request open: it is claimed work, never a pickup.
  if (value.includes("pr_open"))
    return failed(
      "invalid",
      `dispatch.${field} cannot list pr_open, the state of an item whose pull request is open`,
    );
  // Only the drive-ledger projection or a person moves an item out of it.
  if (value.includes("blocked"))
    return failed(
      "invalid",
      `dispatch.${field} cannot list blocked, the state of an item whose drive stopped on parked work`,
    );
  const prOpen = tracker.states.pr_open?.trim().toLowerCase();
  const alias =
    prOpen === undefined
      ? undefined
      : (value as string[]).find(
          (state) =>
            tracker.states[state as keyof TrackerConfig["states"]]
              ?.trim()
              .toLowerCase() === prOpen,
        );
  if (alias !== undefined)
    return failed(
      "invalid",
      `dispatch.${field} cannot list ${alias}, which shares the '${tracker.states.pr_open}' state name with pr_open; items there have a pull request open and are never pickups`,
    );
  return ok(value as string[]);
}

/** `dispatch.identity` and `dispatch.states` of a repository's configuration `values`. */
export function startSection(
  values: Record<string, unknown>,
  tracker: Pick<TrackerConfig, "states">,
): Outcome<{ identity: string | null; states: string[] }, "invalid"> {
  const raw = values.dispatch;
  if (raw !== undefined && raw !== null && !isMapping(raw))
    return failed("invalid", "dispatch must be a mapping");
  const section = (raw ?? {}) as Record<string, unknown>;
  const unknown = Object.keys(section).filter(
    (k) => !DISPATCH_KEYS.includes(k),
  );
  if (unknown.length > 0)
    return failed(
      "invalid",
      `dispatch has unknown key(s): ${unknown.join(", ")} (known: ${DISPATCH_KEYS.join(", ")})`,
    );
  const identity = section.identity;
  if (
    identity !== undefined &&
    identity !== null &&
    (typeof identity !== "string" || identity.trim() === "")
  )
    return failed("invalid", "dispatch.identity must be a nonempty string");
  const states = pickupStates(section.states, tracker);
  if (!states.ok) return states;
  return ok({
    identity: typeof identity === "string" ? identity.trim() : null,
    states: states.value,
  });
}
