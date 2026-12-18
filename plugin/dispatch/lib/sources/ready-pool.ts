/**
 * The ready pool (`dispatch.pool`): the unassigned open items in the pool's
 * states, inside the tracker's pool scope, picked up as the factory
 * identity's. Nobody assigned them, so trust moves from who assigned an
 * item to who made it ready: the latest move into its state must be a
 * trusted person's (`stateChangedBy`), and an item someone else moved there,
 * or whose mover cannot be read, is reported with why and never planned.
 * The holds and the repository scope a served item meets apply here too, and
 * the wanted items are ranked by the queue's rules.
 *
 * The pickup's claim assigns the item to the factory identity; the claim
 * marker the pool requires decides between hosts that take the same item.
 */
import {
  EPIC_PICKUP_REASON,
  isEpicPickup,
} from "../../../shared/epic-pickup.ts";
import { Defect } from "../../../shared/outcome.ts";
import { cacheForTracker } from "./tracker-cache.ts";
import { AssignerUnknown } from "../../../skills/do-item/scripts/lib/tracker/assigner-unknown.ts";
import { readFailureOfError } from "../read-failures.ts";
import {
  isRateLimited,
  type TrackerRateLimited,
} from "../../../shared/outbound/budget.ts";
import type {
  Assigner,
  FacetReadOptions,
  IssueRelation,
  PoolIssue,
  PoolQuery,
  Tracker,
} from "../../../skills/do-item/scripts/lib/tracker/port.ts";
import type { PickupReads } from "../pickup-reads.ts";
import { queueHold, rankQueue } from "../queue-rank.ts";
import { failureText } from "../../../shared/failure-text.ts";
import { CUT_AT_BOUND, ended, within } from "./bounded.ts";
import type { FacetBound } from "./tracker-facets.ts";
import type { DispatchSection, Unplaced, WantedItem } from "../types.ts";
import type { ServedPolicy } from "./served.ts";
import {
  NEEDS_REPOSITORY_LABEL,
  otherRepoLabel,
  unlabeledOutcome,
} from "./served-repo.ts";
import { poolScope, type ServedView } from "./served-reads.ts";
import { openBlockers } from "./served-pull.ts";

export interface PoolReading {
  wanted: WantedItem[];
  unplaced: Unplaced[];
  /** The pool's states as the tracker names them, for the read's detail; `null` with no pool. */
  states: string | null;
  /** How many unassigned items the pool held. */
  read: number;
  /** Items rejected by selectors, when selectors are set. */
  excluded?: number;
  exclusionCountFailure?: string;
  /** The population and candidates came from separate reads, so this is an estimate. */
  exclusionCountEstimate?: string;
  limited?: TrackerRateLimited;
  /** Caveats from the candidate listing, for the read's detail. */
  readWarnings?: string[];
  /** The pool could not be read: its items are not known. */
  failed?: true;
  /** Some candidates could not be checked against the selectors. */
  partial?: true;
}

const NONE: PoolReading = { wanted: [], unplaced: [], states: null, read: 0 };

/** The pool's states as the tracker names them. */
function stateNames(tracker: Tracker, pool: { states: string[] }): string {
  return pool.states
    .map((s) => tracker.stateName(s as Parameters<Tracker["stateName"]>[0]))
    .filter((n): n is string => n !== null)
    .join(", ");
}

/** Why the item is not this repository's to start now, or `null` when it is; `"leave"` for another checkout's item. */
function heldOut(issue: PoolIssue, policy: ServedPolicy): string | null {
  if (policy.repoScope?.invalid !== undefined)
    return `the repository scope is invalid: ${policy.repoScope.invalid}`;
  if (otherRepoLabel(issue.labels, policy.repoScope) !== null) return "leave";
  const unlabeled = unlabeledOutcome(
    issue.labels,
    policy.repoScope,
    policy.unlabeled,
  );
  if (unlabeled === "leave") return "leave";
  if (unlabeled === "hold") return NEEDS_REPOSITORY_LABEL;
  if (isEpicPickup(issue)) return EPIC_PICKUP_REASON;
  return queueHold({ issue, blockers: [], unblocks: 0 }, policy);
}

/** Whether the type matches; `null` when labels may hide its value. */
function matchesType(issue: PoolIssue, query: PoolQuery): boolean | null {
  const types = query.facets?.oneOf?.type;
  if (types === undefined) return true;
  if (issue.type === null)
    return issue.truncated.includes("labels") ? null : false;
  return types.includes(issue.type.toLowerCase());
}

/** Whether the explicit label selectors match; `null` when they are unreadable. */
function matchesLabels(issue: PoolIssue, query: PoolQuery): boolean | null {
  const needed = query.withSomeOf.length > 0 || query.withNoneOf !== undefined;
  if (!needed) return true;
  if (issue.truncated.includes("labels")) return null;
  const labels = new Set(
    [...issue.labels, ...(issue.hiddenLabels ?? [])].map((label) =>
      label.toLowerCase(),
    ),
  );
  return (
    query.withSomeOf.every((group) =>
      group.some((label) => labels.has(label)),
    ) && !(query.withNoneOf ?? []).some((label) => labels.has(label))
  );
}

/** Whether an issue matches; `null` when a partial label read cannot say. */
function matchesSelectors(issue: PoolIssue, query: PoolQuery): boolean | null {
  const type = matchesType(issue, query);
  return type === true ? matchesLabels(issue, query) : type;
}

function selectorRejection(match: boolean | null): string {
  return match === null
    ? "its ready pool selectors cannot be verified from a partial label read"
    : "it no longer matches the ready pool selectors";
}

/** Who made `issue` ready, when that is a trusted person; else the row that says why not. */
async function madeReadyBy(
  read: (issue: PoolIssue) => Promise<Assigner>,
  team: string,
  issue: PoolIssue,
): Promise<{ by: string } | { row: Unplaced }> {
  const row = (reason: string) => rowOf(issue, reason);
  let by: Assigner;
  try {
    by = await read(issue);
  } catch (error) {
    if (isRateLimited(error)) throw error;
    return failedRow(
      issue,
      `in the ready pool (${issue.state.name}), but who made it ready cannot be read: ${failureText(error)}`,
      error,
    );
  }
  if (!by.trusted)
    return row(
      `moved to ${issue.state.name} by ${by.name}, who cannot write to ${team}; only an item a person with write access made ready is picked up from the pool`,
    );
  return { by: by.name };
}

/**
 * Who made an item ready, kept in `cache` until the item's update time
 * changes (a move changes it), as a served item's assigner is kept; a read
 * that fails is never kept, and the launch reads it again uncached.
 */
function moverReader(
  tracker: Tracker,
  stateChangedBy: NonNullable<Tracker["stateChangedBy"]>,
  cache: PickupReads | undefined,
  bound: FacetBound | undefined,
): (issue: PoolIssue) => Promise<Assigner> {
  return async (issue) => {
    const key = `${poolScope(tracker)}:pool:${issue.identifier}`;
    const kept = cache?.get<{ updatedAt: string; by: Assigner }>(key);
    if (issue.updatedAt && kept?.updatedAt === issue.updatedAt) return kept.by;
    const asked = stateChangedBy.call(tracker, issue.identifier, bound?.signal);
    const by = await (bound === undefined ? asked : within(asked, bound));
    if (issue.updatedAt) cache?.set(key, { updatedAt: issue.updatedAt, by });
    return by;
  };
}

/** A pool that picks up nothing, with the row that says why. */
function unread(
  tracker: Tracker,
  names: string,
  reason: string,
  ...thrown: [] | [unknown]
): PoolReading {
  return {
    ...NONE,
    states: names,
    failed: true,
    unplaced: [
      {
        target: `${tracker.adapter} ${tracker.team}`,
        record: "tracker",
        reason,
        ...(thrown.length === 0 ? {} : failedFields(thrown[0])),
      },
    ],
  };
}

/** A deadline that prevents a pool read is a failed, retryable read. */
function deadlineUnread(
  tracker: Tracker,
  names: string,
  reason: string,
): PoolReading {
  const result = unread(tracker, names, reason);
  const row = result.unplaced[0];
  if (row !== undefined)
    result.unplaced[0] = { ...row, readFailed: true, failure: CUT_AT_BOUND };
  return result;
}

/** The wanted item for a pool issue a trusted person made ready. */
function wantedOf(issue: PoolIssue, identity: string, by: string): WantedItem {
  return {
    key: issue.identifier,
    title: issue.title,
    url: issue.url,
    state: issue.state.name,
    assignee: identity,
    assignedBy: by,
    pooled: true,
    queueIssue: issue,
    queueRank: { unblocks: 0 },
    ...(issue.updatedAt === undefined ? {} : { updatedAt: issue.updatedAt }),
  };
}

/** One pool issue: held out (`row`), another checkout's (`null`), or who made it ready (`by`). */
async function placed(
  read: (issue: PoolIssue) => Promise<Assigner>,
  blockers: (issue: PoolIssue) => Promise<string[]>,
  team: string,
  issue: PoolIssue,
  policy: ServedPolicy,
): Promise<{ by: string } | { row: Unplaced } | null> {
  const held = heldOut(issue, policy);
  if (held === "leave") return null;
  if (held !== null)
    return rowOf(issue, `in the ready pool (${issue.state.name}), but ${held}`);
  const made = await madeReadyBy(read, team, issue);
  if ("row" in made) return made;
  return (await blockerHold(blockers, issue, policy)) ?? made;
}

/** A queue row for a pool item held out, with why. */
function rowOf(issue: PoolIssue, reason: string): { row: Unplaced } {
  return {
    row: {
      target: issue.identifier,
      title: issue.title,
      url: issue.url,
      record: "tracker",
      reason,
    },
  };
}

/** Failed calls count with their class; definite negative evidence is an answer, not a failed call. */
function failedFields(error: unknown): Partial<Unplaced> {
  if (error instanceof AssignerUnknown) return {};
  const failure = readFailureOfError(error);
  return { readFailed: true, ...(failure === undefined ? {} : { failure }) };
}

function failedRow(
  issue: PoolIssue,
  reason: string,
  error: unknown,
): { row: Unplaced } {
  const { row } = rowOf(issue, reason);
  return { row: { ...row, ...failedFields(error) } };
}

/**
 * The served queue's open-blocker rule, for a pool item: it waits while a
 * blocker is open or cannot be read (`openBlockers`, `queueHold`), and the
 * row says on which; `null` when nothing blocks it.
 */
async function blockerHold(
  blockers: (issue: PoolIssue) => Promise<string[]>,
  issue: PoolIssue,
  policy: ServedPolicy,
): Promise<{ row: Unplaced } | null> {
  let open: string[];
  try {
    open = await blockers(issue);
  } catch (error) {
    if (isRateLimited(error)) throw error;
    return failedRow(
      issue,
      `in the ready pool (${issue.state.name}), but its blockers cannot be read: ${failureText(error)}`,
      error,
    );
  }
  const held = queueHold({ issue, blockers: open, unblocks: 0 }, policy);
  return held === null
    ? null
    : rowOf(issue, `in the ready pool (${issue.state.name}), but ${held}`);
}

/** The keys of an item's open blockers, whatever relations the tracker reads as `blocked_by` (on Jira, every configured link type). */
async function openBlockerKeys(
  read: (key: string) => Promise<PoolIssue | null>,
  relations: ReadonlyArray<IssueRelation>,
): Promise<string[]> {
  return (await openBlockers(read, relations)).map((b) => b.key);
}

/** A blocker's keyed read that names the blocker when it fails (a rate limit passes as it is). */
function namedRead(
  tracker: Tracker,
  memo?: Map<string, Promise<PoolIssue | null>>,
  view?: ServedView,
): (key: string) => Promise<PoolIssue | null> {
  const ask = async (key: string) => {
    try {
      const read = () => tracker.poolIssue(key);
      return await (view?.itemFact?.(key, `pool:${poolScope(tracker)}`, read) ??
        read());
    } catch (error) {
      if (isRateLimited(error)) throw error;
      if (error instanceof Error)
        error.message = `blocker ${key}: ${error.message}`;
      throw error;
    }
  };
  return (key) => {
    if (memo === undefined) return ask(key);
    let kept = memo.get(key);
    if (kept === undefined) {
      kept = ask(key);
      memo.set(key, kept);
    }
    return kept;
  };
}

/**
 * A pool item's open blockers: its relations kept in `cache` until the item's
 * update time changes, as a served item's are, and each blocker's state
 * kept with the tick reading until its key changes or the reading refreshes.
 */
function blockerReader(
  tracker: Tracker,
  cache: PickupReads | undefined,
  bound: FacetBound | undefined,
  view?: ServedView,
): (issue: PoolIssue) => Promise<string[]> {
  const blockerReads = namedRead(tracker, new Map(), view);
  return async (issue) => {
    const key = `${poolScope(tracker)}:pool-relations:${issue.identifier}`;
    const kept = cache?.get<{
      updatedAt: string;
      relations: IssueRelation[];
    }>(key);
    let relations: IssueRelation[];
    if (issue.updatedAt && kept?.updatedAt === issue.updatedAt)
      relations = kept.relations;
    else {
      const asked = tracker.listRelations(issue.identifier);
      relations = await (bound === undefined ? asked : within(asked, bound));
      if (issue.updatedAt)
        cache?.set(key, { updatedAt: issue.updatedAt, relations });
    }
    const open = openBlockerKeys(blockerReads, relations);
    return bound === undefined ? open : within(open, bound);
  };
}

/**
 * Every pool issue placed: the rows of those held out, and the ranked
 * candidates; the rate limit, where a read met it, ends the reading there
 * with nothing wanted.
 */
async function placeAll(
  read: (issue: PoolIssue) => Promise<Assigner>,
  blockers: (issue: PoolIssue) => Promise<string[]>,
  team: string,
  issues: readonly PoolIssue[],
  policy: ServedPolicy,
  bound: FacetBound | undefined,
): Promise<{
  reading: Omit<PoolReading, "states" | "wanted">;
  ranked: Array<{ issue: PoolIssue; by: string }>;
}> {
  const reading: Omit<PoolReading, "states" | "wanted"> = {
    unplaced: [],
    read: issues.length,
  };
  const candidates: Array<{ issue: PoolIssue; by: string }> = [];
  for (const issue of issues) {
    if (ended(bound)) {
      reading.unplaced.push({
        target: issue.identifier,
        title: issue.title,
        url: issue.url,
        record: "tracker",
        reason: `in the ready pool (${issue.state.name}), but the tick's deadline passed before who made it ready was read`,
        readFailed: true,
        failure: CUT_AT_BOUND,
      });
      continue;
    }
    let one: Awaited<ReturnType<typeof placed>>;
    try {
      one = await placed(read, blockers, team, issue, policy);
    } catch (error) {
      if (!isRateLimited(error)) throw error;
      return { reading: { ...reading, limited: error }, ranked: [] };
    }
    if (one === null) continue;
    if ("row" in one) reading.unplaced.push(one.row);
    else candidates.push({ issue, by: one.by });
  }
  return {
    reading,
    ranked: rankQueue(
      candidates.map((c) => ({ ...c, blockers: [], unblocks: 0 })),
    ),
  };
}

/** The candidate listing, or the reading that explains why it cannot be used. */
async function listPoolCandidates(
  tracker: Tracker,
  pool: NonNullable<DispatchSection["pool"]>,
  identity: string,
  names: string,
  unassignedIssues: NonNullable<Tracker["unassignedIssues"]>,
  policy: ServedPolicy,
  options: FacetReadOptions | undefined,
  bound: FacetBound | undefined,
): Promise<{ issues: PoolIssue[] } | { reading: PoolReading }> {
  if (policy.repoScope?.invalid !== undefined)
    return {
      reading: unread(
        tracker,
        names,
        `the ready pool (${names}) is not read: the repository scope is invalid: ${policy.repoScope.invalid}`,
      ),
    };
  try {
    // The claim assigns the item to the credential's user: it must be the
    // identity the pool is attributed to and monitored under.
    if (ended(bound))
      return {
        reading: deadlineUnread(
          tracker,
          names,
          `the ready pool (${names}) could not be read: the tick's deadline passed before the read could start`,
        ),
      };
    const lookup = Promise.all([tracker.user(identity), tracker.viewer()]);
    const [factory, viewer] = await (bound === undefined
      ? lookup
      : within(lookup, bound));
    if (factory.id !== viewer.id)
      return {
        reading: unread(
          tracker,
          names,
          `the ready pool (${names}) is not read: the issue service credential acts as ${viewer.name}, not as the dispatch identity ${identity}, so a claim would assign pool items to the wrong user`,
        ),
      };
    if (ended(bound))
      return {
        reading: deadlineUnread(
          tracker,
          names,
          `the ready pool (${names}) could not be read: the tick's deadline passed before the read could start`,
        ),
      };
    const listing = unassignedIssues.call(
      tracker,
      pool.states,
      options,
      pool.query,
    );
    return {
      issues: await (bound === undefined ? listing : within(listing, bound)),
    };
  } catch (error) {
    return {
      reading: isRateLimited(error)
        ? { ...NONE, states: names, limited: error }
        : unread(
            tracker,
            names,
            `the ready pool (${names}) could not be read: ${failureText(error)}`,
            error,
          ),
    };
  }
}

/**
 * The pool's pickups, ranked, and the items it holds out with why; with no
 * pool configured, nothing. A tracker that cannot read the pool reports so
 * once and picks up nothing from it; the tracker's rate limit ends the
 * reading where it met it.
 */
export async function readPoolPickups(
  tracker: Tracker,
  section: DispatchSection,
  policy: ServedPolicy = {},
  cache?: PickupReads,
  bound?: FacetBound,
  view?: ServedView,
): Promise<PoolReading> {
  const { pool, identity } = section;
  if (pool === undefined || identity === null) return NONE;
  if (cache !== undefined) cache = cacheForTracker(tracker, cache);
  const names = stateNames(tracker, pool);
  const { unassignedIssues, stateChangedBy } = tracker;
  if (unassignedIssues === undefined || stateChangedBy === undefined)
    return unread(
      tracker,
      names,
      `dispatch.pool is set, but the ${tracker.adapter} adapter reads no ready pool: nothing is picked up from it`,
    );
  const options =
    bound === undefined
      ? undefined
      : { signal: bound.signal, deadline: bound.deadline };
  const warnings = new Set<string>();
  const candidates = await listPoolCandidates(
    tracker,
    pool,
    identity,
    names,
    unassignedIssues,
    policy,
    { ...options, onWarning: (message) => warnings.add(message) },
    bound,
  );
  if ("reading" in candidates)
    return {
      ...candidates.reading,
      ...(warnings.size === 0
        ? {}
        : {
            readWarnings: [
              ...new Set([
                ...(candidates.reading.readWarnings ?? []),
                ...warnings,
              ]),
            ],
          }),
    };
  const issues = candidates.issues;
  const read = moverReader(tracker, stateChangedBy, cache, bound);
  const { selected, unknown } = selectCandidates(issues, pool.query, warnings);
  const out = await placeAll(
    read,
    blockerReader(tracker, cache, bound, view),
    tracker.team,
    selected,
    policy,
    bound,
  );
  const census = await countPoolExclusions(
    tracker,
    pool,
    issues.length,
    selected.length,
    unknown.length,
    {
      options,
      bound,
      limited: out.reading.limited !== undefined,
    },
  );

  return {
    ...out.reading,
    ...census,
    unplaced: [...out.reading.unplaced, ...unknown],
    ...(unknown.length === 0 ? {} : { partial: true as const }),
    states: names,
    wanted: out.ranked.map((c) => wantedOf(c.issue, identity, c.by)),
    ...(warnings.size === 0 ? {} : { readWarnings: [...warnings] }),
  };
}

function selectCandidates(
  issues: PoolIssue[],
  query: NonNullable<DispatchSection["pool"]>["query"],
  warnings: Set<string>,
) {
  const selected: PoolIssue[] = [];
  const unknown: Unplaced[] = [];
  for (const issue of issues) {
    for (const warning of issue.readWarnings ?? []) warnings.add(warning);
    const match = query === undefined ? true : matchesSelectors(issue, query);
    if (match === true) selected.push(issue);
    else if (match === null)
      unknown.push({
        ...rowOf(issue, selectorRejection(match)).row,
        readFailed: true,
      });
  }
  return { selected, unknown };
}

async function countPoolExclusions(
  tracker: Tracker,
  pool: NonNullable<DispatchSection["pool"]>,
  candidates: number,
  selected: number,
  unknown: number,
  context: {
    options: FacetReadOptions | undefined;
    bound: FacetBound | undefined;
    limited: boolean;
  },
): Promise<
  Pick<
    PoolReading,
    | "read"
    | "excluded"
    | "exclusionCountFailure"
    | "exclusionCountEstimate"
    | "limited"
  >
> {
  if (pool.query === undefined) return { read: candidates };
  const lowerBound = (reason: string) => ({
    read: candidates,
    excluded: candidates - selected - unknown,
    exclusionCountFailure: reason,
  });
  if (tracker.unassignedCount === undefined)
    return lowerBound("the tracker has no population count");
  if (context.limited || ended(context.bound))
    return lowerBound(
      "the population count could not start within the read's bounds",
    );
  try {
    const counting = tracker.unassignedCount(pool.states, context.options);
    const count = await (context.bound === undefined
      ? counting
      : within(counting, context.bound));
    return count < candidates
      ? lowerBound("the population changed during the read")
      : {
          read: count,
          excluded: count - selected - unknown,
          exclusionCountEstimate:
            "the candidate listing and population count come from separate reads",
        };
  } catch (error) {
    if (error instanceof Defect) throw error;
    const fallback = lowerBound(failureText(error));
    return isRateLimited(error) ? { ...fallback, limited: error } : fallback;
  }
}

/** Recheck tracker scope, selectors and holds on the later listing's row. */
async function membershipIssue(
  tracker: Tracker,
  pool: NonNullable<DispatchSection["pool"]>,
  key: string,
  policy: ServedPolicy,
  fallback: PoolIssue,
): Promise<PoolIssue | string> {
  try {
    const members = await tracker.unassignedIssues?.(
      pool.states,
      undefined,
      pool.query,
    );
    if (members === undefined) return fallback;
    const current = members.find((member) => member.identifier === key);
    if (current === undefined)
      return "it is no longer in the ready pool's scope";
    if (pool.query !== undefined) {
      const match = matchesSelectors(current, pool.query);
      if (match !== true) return selectorRejection(match);
    }
    const held = heldOut(current, policy);
    if (held === "leave")
      return "it carries another repository's label, or no repository label places it here";
    return held ?? current;
  } catch (error) {
    return `the ready pool cannot be read again: ${failureText(error)}`;
  }
}

/** Why the later mover read does not establish a trusted ready transition. */
async function freshMoverProblem(
  tracker: Tracker,
  read: NonNullable<Tracker["stateChangedBy"]>,
  key: string,
  state: string,
): Promise<string | null> {
  try {
    const by = await read.call(tracker, key);
    return by.trusted
      ? null
      : `it was moved to ${state} by ${by.name}, who cannot write to ${tracker.team}`;
  } catch (error) {
    return `who made it ready cannot be read again: ${failureText(error)}`;
  }
}

/**
 * The launch-time read of a pool pickup: the item as the tracker holds it
 * while it is still open, unassigned, in a pool state, free of the holds
 * and made ready by a trusted person; else why not.
 */
export async function freshPoolPickup(
  tracker: Tracker,
  section: DispatchSection,
  key: string,
  policy: ServedPolicy = {},
): Promise<PoolIssue | string> {
  const pool = section.pool;
  if (pool === undefined) return "dispatch.pool is no longer set";
  const stateChangedBy = tracker.stateChangedBy;
  if (stateChangedBy === undefined)
    return `the ${tracker.adapter} adapter reads no ready pool`;
  let issue: PoolIssue | null;
  try {
    issue = await tracker.poolIssue(key);
  } catch (error) {
    return `the issue service cannot be read again: ${failureText(error)}`;
  }
  if (issue === null) return "it no longer exists";
  const keyed = issue;
  if (keyed.assignee !== null)
    return `it is assigned to ${keyed.assignee.name} since the plan read it`;
  const inPool = pool.states.some((s) => {
    const name = tracker.stateName(s, keyed.nativeType ?? null);
    return (
      name !== null && name.toLowerCase() === keyed.state.name.toLowerCase()
    );
  });
  if (!inPool)
    return `it is in ${keyed.state.name}, no longer in the ready pool (${stateNames(tracker, pool)})`;
  if (pool.query !== undefined) {
    const match = matchesSelectors(keyed, pool.query);
    if (match !== true) return selectorRejection(match);
  }
  const held = heldOut(keyed, policy);
  if (held === "leave")
    return "it carries another repository's label, or no repository label places it here";
  if (held !== null) return held;
  const current = await membershipIssue(tracker, pool, key, policy, keyed);
  if (typeof current === "string") return current;
  const mover = await freshMoverProblem(
    tracker,
    stateChangedBy,
    key,
    current.state.name,
  );
  if (mover !== null) return mover;
  try {
    const open = await openBlockerKeys(
      namedRead(tracker),
      await tracker.listRelations(key),
    );
    const waiting = queueHold(
      { issue: current, blockers: open, unblocks: 0 },
      policy,
    );
    if (waiting !== null) return waiting;
  } catch (error) {
    return `its blockers cannot be read again: ${failureText(error)}`;
  }
  return current;
}
