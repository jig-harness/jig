/**
 * How the Jira adapter reads the port's vocabulary off a Jira issue: its
 * workflow state and its priority.
 *
 * A Jira status belongs to the project's workflow and sits in one of three
 * categories: `new` (To Do), `indeterminate` (In Progress) and `done`. A
 * status reads as the canonical state `issue_tracker.states` names like it,
 * ignoring case; a status no state names keeps its own name, with the type
 * its category gives (`unstarted`, `started`, `completed`), so a workflow
 * needs no mapping for every status it has.
 *
 * A status in the done category is always closed one way or another. One
 * `Done` status with the resolutions Done, Won't Do and Duplicate is the
 * common Jira shape, so when the status name does not tell `done`,
 * `canceled` and `duplicate` apart, the resolution
 * (`issue_tracker.jira.resolutions`, any of a state's names) does; with
 * neither, it is `done`.
 *
 * Priority is the issue's priority name, numbered by
 * `issue_tracker.jira.priorities`, any of a priority's names; any other name
 * reads as 0 (none). A priority or a resolution is written as its first name.
 */

import type {
  CanonicalState,
  IssueState,
  StateNameOf,
  StateNames,
  StateMap,
  StateContext,
} from "../../../../../../../plugin/shared/tracker/port.ts";
import {
  OPEN_STATES,
  STATE_TYPES,
} from "../../../../../../../plugin/shared/tracker/github/model.ts";
import {
  PRIORITY_NAMES,
  priorityName,
  priorityNumber,
} from "../../../../../../../plugin/shared/tracker/facets/values.ts";
import {
  type JiraSettings,
  RESOLVED_STATES,
  type ResolvedState,
} from "../../../../../../../plugin/shared/tracker/jira/settings-pure.ts";

import {
  statesForType,
  jiraStateMaps,
} from "../../../../../../../plugin/shared/tracker/jira/state-maps.ts";

/** A status as an issue carries it. */
export interface JiraStatus {
  id: string;
  name: string;
  /** `new`, `indeterminate` or `done`; anything else reads as `new`. */
  category: string;
}

/** What the model needs of one issue. */
export interface StateInput {
  status: JiraStatus;
  issueType?: { name: string } | null;
  /** The resolution's name; `null` when unresolved. */
  resolution: string | null;
}

/** The state an issue is in: its canonical state when one names it. */
export interface ReadState {
  /** `null` = an open status no state names. */
  canonical: CanonicalState | null;
  /** The port's view: a named state's configured name, else the status's own. */
  state: IssueState;
}

const CATEGORY_TYPES: Record<string, string> = {
  new: "unstarted",
  indeterminate: "started",
  done: "completed",
};

const same = (a: string, b: string) =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

/** Whether `name` is one of `names`, ignoring case. */
const listed = (names: ReadonlyArray<string>, name: string) =>
  names.some((n) => same(n, name));

/** The categories an open state's type belongs to. */
const OPEN_CATEGORY: Record<string, string> = {
  triage: "new",
  backlog: "new",
  unstarted: "new",
  started: "indeterminate",
};

export interface JiraModel {
  stateName: StateNameOf;
  stateNames(state: CanonicalState): string[];
  stateMaps(): StateMap[];
  /** The state an issue is in. */
  read(issue: StateInput): ReadState;
  /** The closed state of a done-category issue. */
  closedState(issue: StateInput): ResolvedState;
  /** 0 = none, then 1 (urgent) to 4 (low). */
  priorityOf(name: string | null): number;
  /** The priority name a number stands for; `null` for 0. */
  priorityName(priority: number): string | null;
  /** The resolution a closed state is given on its transition. */
  resolutionOf(state: ResolvedState): string;
}

export function isResolvedState(s: CanonicalState): s is ResolvedState {
  return (RESOLVED_STATES as readonly string[]).includes(s);
}

export function jiraModel(
  states: StateNames,
  settings: JiraSettings,
): JiraModel {
  const maps = [states, ...Object.values(jiraStateMaps(states, settings))];
  const namesFor = (issue: StateInput) =>
    statesForType(states, settings, issue.issueType?.name ?? null);
  function closedState(issue: StateInput): ResolvedState {
    const states = namesFor(issue);
    const named = RESOLVED_STATES.filter(
      (s) => states[s] !== null && same(states[s], issue.status.name),
    );
    if (named.length === 1) return named[0] as ResolvedState;
    const resolution = issue.resolution;
    if (resolution !== null) {
      if (listed(settings.resolutions.canceled, resolution)) return "canceled";
      if (listed(settings.resolutions.duplicate, resolution))
        return "duplicate";
    }
    return "done";
  }

  /**
   * The open state named like the status, furthest along among those whose
   * type fits the status's category (else among all named like it); a name
   * `pr_open` shares with `in_review` reads as `pr_open`.
   */
  function openState(
    status: JiraStatus,
    states: StateMap,
  ): CanonicalState | null {
    const named = OPEN_STATES.filter((s) => {
      const name = states[s];
      return name !== null && same(name, status.name);
    });
    const category =
      status.category === "indeterminate" ? "indeterminate" : "new";
    const fitting = named.filter(
      (s) => OPEN_CATEGORY[STATE_TYPES[s]] === category,
    );
    const candidates = fitting.length > 0 ? fitting : named;
    return candidates.includes("pr_open")
      ? "pr_open"
      : (candidates.at(-1) ?? null);
  }

  return {
    stateName: ((state: CanonicalState, context?: StateContext) =>
      context === undefined
        ? states[state]
        : statesForType(states, settings, context)[state]) as StateNameOf,
    stateNames: (state) => [
      ...new Set(
        maps
          .map((map) => map[state])
          .filter((name): name is string => name !== null),
      ),
    ],
    stateMaps: () => maps.map((map) => ({ ...map })),
    closedState,
    read(issue) {
      const states = namesFor(issue);
      // A status configured as blocked stays blocked whatever category the site files it under.
      const blocked = states.blocked;
      if (
        issue.status.category === "done" &&
        blocked !== null &&
        blocked !== undefined &&
        same(blocked, issue.status.name)
      )
        return {
          canonical: "blocked",
          state: { name: blocked, type: STATE_TYPES.blocked },
        };
      if (issue.status.category === "done") {
        const s = closedState(issue);
        return {
          canonical: s,
          state: { name: states[s] ?? issue.status.name, type: STATE_TYPES[s] },
        };
      }
      const s = openState(issue.status, states);
      if (s !== null)
        return {
          canonical: s,
          state: { name: states[s] ?? "", type: STATE_TYPES[s] },
        };
      return {
        canonical: null,
        state: {
          name: issue.status.name,
          type: CATEGORY_TYPES[issue.status.category] ?? "unstarted",
        },
      };
    },
    priorityOf(name) {
      if (name === null) return 0;
      const rank = PRIORITY_NAMES.find((p) =>
        listed(settings.priorities[p], name),
      );
      return rank === undefined ? 0 : priorityNumber(rank);
    },
    priorityName(priority) {
      const rank = priorityName(priority);
      return rank === null ? null : (settings.priorities[rank][0] as string);
    },
    resolutionOf: (s) => settings.resolutions[s][0] as string,
  };
}
