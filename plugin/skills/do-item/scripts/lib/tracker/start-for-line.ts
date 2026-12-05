/** Prepare an existing item for a pickup through the same tracker port the tick reads. */
import { type Clock, systemClock } from "../../../../../shared/clock.ts";
import {
  failureOf,
  type OutboundFailure,
} from "../../../../../shared/outbound/failure.ts";
import { isoFromMs } from "../../../../../shared/time.ts";
import { claimLockKey, withClaimLock } from "../claim-lock.ts";
import { AssignerUnknown } from "./assigner-unknown.ts";
import {
  assignableFromMs,
  waitBeforeAssigning,
  WINDOW_MARGIN_MS,
} from "./assignment-window.ts";
import {
  CLOSED_STATE_TYPES,
  OPEN_STATE_TYPES,
  TrackerRequestError,
  type CanonicalState,
  type IssueState,
  type PoolIssue,
  type Tracker,
  type TrackerUser,
} from "./port.ts";

export type StartTracker = Pick<
  Tracker,
  | "creationQuietMs"
  | "poolIssue"
  | "stateName"
  | "user"
  | "assignees"
  | "transition"
  | "assignUnassigned"
  | "assignedBy"
>;

export interface StartResult {
  issue: string;
  to: string;
  outcome: "started" | "refused" | "failed";
  state: string | null;
  moved: boolean;
  assigned: boolean;
  assignedBy?: string;
  reason?: string;
  until?: string;
  failure?: OutboundFailure["code"];
  /** A request which left the client may have taken effect despite a lost response. */
  sent?: true;
}

/** The writes a compatibility wrapper needs to name in its failure message. */
export function startWriteDetails(result: StartResult): string[] {
  return [
    ...(result.moved ? [`${result.issue} was moved to ${result.state}`] : []),
    ...(result.assigned
      ? [`${result.issue} was assigned to ${result.to}`]
      : []),
    ...(result.sent === true ? ["the request may have been applied"] : []),
  ];
}

type StateOf = Pick<PoolIssue, "nativeType"> & { state: IssueState };
const WORK_BUDGET_MS = 120_000;
const READY_STATES = new Set<CanonicalState>(["triage", "backlog", "todo"]);
const WORK_STATES = ["in_progress", "pr_open", "blocked"] as const;
const PARKED_STATES = new Set<CanonicalState>(["in_review", "ops_pending"]);
const END_STATES = ["done", "canceled", "duplicate"] as const;

export function startDeadlineMs(wait: boolean, quietMs: number): number {
  return (
    WORK_BUDGET_MS + (wait && quietMs > 0 ? quietMs + WINDOW_MARGIN_MS : 0)
  );
}

/** The first usable dispatch state, unless the issue is already in one. */
export function lineMove(
  tracker: Pick<StartTracker, "stateName">,
  issue: StateOf,
  states: readonly CanonicalState[],
  factory = false,
): { move: CanonicalState | null; name: string } | null {
  const available = states.flatMap((state) => {
    const factoryParked = factory && PARKED_STATES.has(state);
    if (!READY_STATES.has(state) && !factoryParked) return [];
    const name = tracker.stateName(state, issue.nativeType ?? null);
    return name === null ||
      stateRefusal(
        tracker,
        issue.nativeType,
        { name, type: "unstarted" },
        factoryParked,
      ) !== null
      ? []
      : [{ move: state, name }];
  });
  const current = available.find(({ name }) => same(name, issue.state.name));
  return current === undefined
    ? (available[0] ?? null)
    : { move: null, name: current.name };
}

function same(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

/** The state names and categories safe to move or assign. */
function stateRefusal(
  tracker: Pick<StartTracker, "stateName">,
  nativeType: StateOf["nativeType"],
  { name, type }: IssueState,
  permitParked = false,
): string | null {
  const namesState = (canonical: CanonicalState) => {
    const configured = tracker.stateName(canonical, nativeType ?? null);
    return configured !== null && same(configured, name);
  };
  if (
    (CLOSED_STATE_TYPES as readonly string[]).includes(type) ||
    END_STATES.some(namesState)
  )
    return `${name} is a closed state`;
  if (
    WORK_STATES.some(namesState) ||
    (!permitParked &&
      (type === "started" || [...PARKED_STATES].some(namesState)))
  )
    return `${name} is a state of work in progress`;
  return (OPEN_STATE_TYPES as readonly string[]).includes(type)
    ? null
    : `the tracker did not identify ${name} as an open state`;
}

export function startStateRefusal(
  tracker: Pick<StartTracker, "stateName">,
  { nativeType, state }: StateOf,
): string | null {
  return stateRefusal(tracker, nativeType, state);
}

export interface StartOptions {
  states: readonly CanonicalState[];
  /** A factory identity can have a dispatch state outside the served queue. */
  factory?: boolean;
  wait: boolean;
  clock?: Pick<Clock, "now" | "sleep">;
  signal?: AbortSignal;
  /** For a send with a preview, refuse a move different from the one previewed. */
  expectedMove?: CanonicalState | null;
  /** A batch can share the identity lookup across items. */
  resolveUser?: StartTracker["user"];
  serialize?: (write: () => Promise<StartResult>) => Promise<StartResult>;
}

function otherHolder(
  holders: readonly TrackerUser[],
  target: TrackerUser,
): string | null {
  return holders.length > 0 &&
    (holders.length !== 1 || holders[0]?.id !== target.id)
    ? `it is assigned to ${holders.map(({ name }) => name).join(", ")}`
    : null;
}

function unfit(
  tracker: StartTracker,
  issue: PoolIssue | null,
  factory = false,
): string | null {
  return issue === null
    ? "the tracker has no such issue"
    : stateRefusal(
        tracker,
        issue.nativeType,
        issue.state,
        factory &&
          [...PARKED_STATES].some((state) =>
            same(
              tracker.stateName(state, issue.nativeType ?? null) ?? "",
              issue.state.name,
            ),
          ),
      );
}

interface StartRun {
  tracker: StartTracker;
  result: StartResult;
  states: readonly CanonicalState[];
  factory: boolean;
  clock: Pick<Clock, "now" | "sleep">;
  expectedMove: CanonicalState | null | undefined;
  signal: AbortSignal | undefined;
  writeUnverified: boolean;
}

interface PlannedMove {
  move: CanonicalState | null;
  name: string;
}

function refuse(run: StartRun, reason: string): StartResult {
  return {
    ...run.result,
    reason,
    ...(run.writeUnverified ? { sent: true } : {}),
  };
}

async function readIssue(run: StartRun): Promise<PoolIssue | null> {
  const { signal, tracker, result } = run;
  signal?.throwIfAborted();
  const issue = await tracker.poolIssue(result.issue, signal);
  result.state = issue?.state.name ?? null;
  return issue;
}

async function readPlan(
  run: StartRun,
  enforceExpectedMove = true,
): Promise<{ issue: PoolIssue; ready: PlannedMove } | StartResult> {
  const { tracker, states, factory, expectedMove } = run;
  const issue = await readIssue(run);
  const refused = unfit(tracker, issue, factory);
  if (issue === null || refused !== null)
    return refuse(run, refused ?? "the tracker has no such issue");
  const ready = lineMove(tracker, issue, states, factory);
  if (ready === null)
    return refuse(run, "the issue's workflow has no dispatch state");
  if (
    enforceExpectedMove &&
    expectedMove !== undefined &&
    expectedMove !== ready.move
  )
    return refuse(
      run,
      "the item's state now needs a different move from the preview",
    );
  return { issue, ready };
}

async function waitForHistory(
  run: StartRun,
  from: number | null,
  wait: boolean,
): Promise<StartResult | null> {
  const window = waitBeforeAssigning(from, run.clock.now());
  if (window.until === null) return null;
  if (!wait)
    return {
      ...refuse(
        run,
        "the issue is inside its tracker's assignment history creation window",
      ),
      until: window.until,
    };
  await run.clock.sleep(window.waitMs, run.signal);
  return null;
}

function assignees(run: StartRun): Promise<TrackerUser[]> {
  return run.tracker.assignees(run.result.issue, run.signal);
}

async function confirmAssigner(run: StartRun): Promise<StartResult | null> {
  const { tracker, result, signal } = run;
  signal?.throwIfAborted();
  const by = await tracker.assignedBy(result.issue, result.to, signal);
  if (!by.trusted)
    return refuse(
      run,
      `${by.name} made the assignment and may not start work in this repository`,
    );
  result.assignedBy = by.name;
  return null;
}

async function checkAssignment(
  run: StartRun,
  user: TrackerUser,
  holders: TrackerUser[],
  from: number | null,
): Promise<StartResult | null> {
  const held = otherHolder(holders, user);
  if (held !== null) return refuse(run, held);
  if (holders.length > 0) return confirmAssigner(run);
  const window = waitBeforeAssigning(from, run.clock.now());
  if (window.until !== null)
    return {
      ...refuse(
        run,
        "the item became unassigned inside its history creation window",
      ),
      until: window.until,
    };
  return run.tracker.assignUnassigned === undefined
    ? refuse(run, "the tracker cannot safely assign an unassigned item")
    : null;
}

async function ensureAssignment(
  run: StartRun,
  user: TrackerUser,
  holders: TrackerUser[],
): Promise<StartResult | null> {
  const took = otherHolder(holders, user);
  if (took !== null) return refuse(run, took);
  if (holders.length > 0) return confirmAssigner(run);

  const { tracker, result, signal } = run;
  signal?.throwIfAborted();
  run.writeUnverified = true;
  const wrote = await tracker.assignUnassigned?.(result.issue, user);
  run.writeUnverified = false;
  if (wrote?.assigned !== true)
    return {
      ...refuse(
        run,
        `the tracker did not confirm the requested assignment (${wrote?.reason ?? "unsupported"}); read the current assignment before retrying`,
      ),
      ...(wrote === undefined ? {} : { sent: true }),
    };
  result.assigned = true;
  return confirmAssigner(run);
}

async function verifySoleAssignee(
  run: StartRun,
  user: TrackerUser,
): Promise<StartResult | null> {
  const fresh = await assignees(run);
  return fresh.length === 1 && fresh[0]?.id === user.id
    ? null
    : refuse(
        run,
        "the issue is no longer assigned solely to the requested identity",
      );
}

async function recheckAssignedMove(
  run: StartRun,
  move: CanonicalState,
  user: TrackerUser,
): Promise<StartResult | null> {
  const issue = await readIssue(run);
  const refused = unfit(run.tracker, issue);
  if (issue === null || refused !== null)
    return refuse(
      run,
      refused ?? "the tracker has no such issue before the move",
    );
  const refreshed = lineMove(run.tracker, issue, run.states, run.factory);
  if (refreshed?.move !== move)
    return refuse(run, "the issue now needs a different state move");
  return verifySoleAssignee(run, user);
}

async function moveIssue(
  run: StartRun,
  move: CanonicalState,
  name: string,
): Promise<StartResult | null> {
  const { tracker, result, states, factory, signal } = run;
  signal?.throwIfAborted();
  run.writeUnverified = true;
  await tracker.transition(result.issue, move, signal);
  const after = await readIssue(run);
  if (after === null)
    return refuse(run, "the tracker has no such issue after the move");
  const refusal = stateRefusal(
    tracker,
    after.nativeType,
    after.state,
    factory && PARKED_STATES.has(move),
  );
  if (refusal !== null) return refuse(run, refusal);
  const afterMove = lineMove(tracker, after, states, factory);
  if (afterMove?.move !== null || !same(after.state.name, name))
    return refuse(
      run,
      "the tracker did not read back the requested dispatch state after the move",
    );
  result.moved = true;
  run.writeUnverified = false;
  return null;
}

async function applyMove(
  run: StartRun,
  { move, name }: PlannedMove,
  user: TrackerUser,
  assignedBeforeMove: boolean,
): Promise<StartResult | null> {
  if (move === null) return null;
  if (assignedBeforeMove) {
    const changed = await recheckAssignedMove(run, move, user);
    if (changed !== null) return changed;
  }
  return moveIssue(run, move, name);
}

async function finishAssignment(
  run: StartRun,
  move: PlannedMove["move"],
  user: TrackerUser,
  holders: TrackerUser[],
  assignedBeforeMove: boolean,
): Promise<StartResult | null> {
  if (assignedBeforeMove) {
    if (move !== null) {
      const verified = await verifySoleAssignee(run, user);
      if (verified !== null) return verified;
    }
    // The write phase may have made several tracker reads. Re-read the
    // combined state before reporting success so a concurrent move cannot
    // turn a successful result into a stale pickup claim.
    const plan = await readPlan(run, false);
    if ("outcome" in plan) return plan;
    return plan.ready.move === null
      ? null
      : refuse(run, "the issue is no longer in its requested dispatch state");
  }
  const fresh = move === null ? holders : await assignees(run);
  const assigned = await ensureAssignment(run, user, fresh);
  if (assigned !== null) return assigned;
  const plan = await readPlan(run, false);
  if ("outcome" in plan) return plan;
  return plan.ready.move === null
    ? null
    : refuse(run, "the issue is no longer in its requested dispatch state");
}

async function writeStart(
  run: StartRun,
  user: TrackerUser,
  from: number | null,
): Promise<StartResult> {
  const plan = await readPlan(run, false);
  if ("outcome" in plan) return plan;
  const { move } = plan.ready;
  const holders = await assignees(run);
  const assignmentRefusal = await checkAssignment(run, user, holders, from);
  if (assignmentRefusal !== null) return assignmentRefusal;

  // A parked factory destination is already started from the tracker's
  // perspective. Publish and verify the assignment before entering it.
  const assignFirst = run.factory && move !== null && PARKED_STATES.has(move);
  if (assignFirst && holders.length === 0) {
    const incomplete = await ensureAssignment(run, user, holders);
    if (incomplete !== null) return incomplete;
  }
  const assignedBeforeMove = holders.length > 0 || assignFirst;
  const moveRefusal = await applyMove(
    run,
    plan.ready,
    user,
    assignedBeforeMove,
  );
  if (moveRefusal !== null) return moveRefusal;
  const finalRefusal = await finishAssignment(
    run,
    move,
    user,
    holders,
    assignedBeforeMove,
  );
  if (finalRefusal !== null) return finalRefusal;
  return { ...run.result, outcome: "started" };
}

function failedStart(run: StartRun, error: unknown): StartResult {
  if (error instanceof AssignerUnknown || error instanceof TrackerRequestError)
    return refuse(run, error.message);
  const failure = failureOf(error);
  return {
    ...run.result,
    outcome: "failed",
    reason: failure.reason,
    failure: failure.code,
    ...(run.writeUnverified || failure.sent === true ? { sent: true } : {}),
    ...(failure.until === undefined ? {} : { until: isoFromMs(failure.until) }),
  };
}

/**
 * Move an item before publishing its assignment in the served queue. A parked
 * factory destination needs its assignment first, so an assignment failure
 * leaves an item that can still be retried.
 */
export async function startForLine(
  tracker: StartTracker,
  key: string,
  identity: string,
  {
    states,
    factory = false,
    wait,
    clock = systemClock,
    signal,
    expectedMove,
    resolveUser = (target, stop) => tracker.user(target, stop),
    serialize = (write) => write(),
  }: StartOptions,
): Promise<StartResult> {
  const run: StartRun = {
    tracker,
    result: blankResult(key, identity),
    states,
    factory,
    clock,
    expectedMove,
    signal,
    writeUnverified: false,
  };
  try {
    const first = await readPlan(run);
    if ("outcome" in first) return first;
    const user = await resolveUser(identity, signal);
    const from = assignableFromMs(tracker, first.issue.createdAt);
    if (!from.ok) return refuse(run, from.failure.reason);
    if (first.issue.assignee === null) {
      const waiting = await waitForHistory(run, from.value, wait);
      if (waiting !== null) return waiting;
    }
    return await serialize(() => writeStart(run, user, from.value));
  } catch (error) {
    return failedStart(run, error);
  }
}

function blankResult(key: string, identity: string): StartResult {
  return {
    issue: key,
    to: identity,
    outcome: "refused",
    state: null,
    moved: false,
    assigned: false,
  };
}

/** Keep the write phase from overlapping a pickup claim on this host. */
export function startWithClaimLock(
  tracker: StartTracker & Pick<Tracker, "adapter" | "team">,
  key: string,
  identity: string,
  options: Omit<StartOptions, "serialize">,
): Promise<StartResult> {
  const lock = claimLockKey(tracker, key);
  return startForLine(tracker, key, identity, {
    ...options,
    serialize: async (write) => {
      const result = await withClaimLock(lock, key, write);
      return result.outcome === "retry"
        ? { ...blankResult(key, identity), reason: result.reason }
        : result;
    },
  });
}
