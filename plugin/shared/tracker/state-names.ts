// Scope: read the repository's workflow names without opening its tracker.
import { isRecord } from "../guards.ts";
import { TrackerConfigError } from "./config-error.ts";
import {
  CANONICAL_STATES,
  OPTIONAL_STATES,
  type CanonicalState,
  type OptionalState,
  type RequiredState,
  type StateNames,
} from "./port.ts";

/** A canonical key as a display name: `in_progress` → `In Progress`. */
export function defaultStateName(state: CanonicalState): string {
  return state
    .split("_")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function isOptionalState(state: CanonicalState): state is OptionalState {
  return (OPTIONAL_STATES as readonly string[]).includes(state);
}

/** Every state at its default: each required key title-cased, each optional one unset. */
export function defaultStateNames(): StateNames {
  return Object.fromEntries(
    CANONICAL_STATES.map((s) => [
      s,
      isOptionalState(s) ? null : defaultStateName(s as RequiredState),
    ]),
  ) as StateNames;
}

/** The configured state names with unspecified entries filled from the defaults. */
export function trackerStateNames(rawStates: unknown): StateNames {
  const states = defaultStateNames();
  if (rawStates !== undefined && rawStates !== null) {
    if (!isRecord(rawStates))
      throw new TrackerConfigError(
        "issue_tracker.states",
        "issue_tracker.states must be a mapping",
      );
    for (const [key, name] of Object.entries(rawStates)) {
      if (!(CANONICAL_STATES as readonly string[]).includes(key))
        throw new TrackerConfigError(
          `issue_tracker.states.${key}`,
          `issue_tracker.states.${key} is not a canonical state (${CANONICAL_STATES.join(", ")})`,
        );
      if (typeof name !== "string" || name.trim() === "")
        throw new TrackerConfigError(
          `issue_tracker.states.${key}`,
          `issue_tracker.states.${key} must be a nonempty string`,
        );
      states[key as CanonicalState] = name;
    }
  }
  return states;
}
