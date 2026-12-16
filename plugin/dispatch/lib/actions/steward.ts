/** The owner host schedules an admitted, bounded pass; the pass has no launch authority. */
import { withScreenCoverage } from "../../../skills/do-item/scripts/lib/tracker/facets/screens.ts";
import { admittedVendor, codexLaunchFields } from "../accounts.ts";
import { factsOf } from "./drive-hold.ts";
import { readFailures } from "../failures.ts";
import {
  holds,
  type LaunchRecord,
  type ReadRecord,
  newRecordId,
  newToken,
  readLaunches,
  targetOf,
} from "../launches.ts";
import { loadReport, markSpent } from "../load.ts";
import { ownerLaunchDeadline } from "../owner-effects.ts";
import { durableSummary, passOutput } from "../pass-output.ts";
import { failed, ok, type Outcome } from "../../../shared/outcome.ts";
import { questionIn, sessionIdFor } from "../session.ts";
import { stateDb } from "../state.ts";
import { NOTICES_READ } from "../notices-read.ts";
import { dispatched } from "../runtime/port.ts";
import {
  collectStewardEvidence,
  STEWARD_HISTORY_TARGET_LIMIT,
} from "../steward-evidence.ts";
import {
  backlogHash,
  forgetStewardRun,
  judgedResumes,
  keepStewardRun,
  memberKey,
  STEWARD_BUDGET_WINDOW_MS,
  STEWARD_DEADLINE_SEC,
  stewardBudgetSpent,
  stewardRuns,
  type StewardDigest,
} from "../steward.ts";
import {
  answersStewardRequest,
  countedRuns,
  pendingForStewardRequest,
  pendingStewardRequest,
  requestRow,
  STEWARD_RULES,
  type StewardRequest,
  type StewardRule,
  stewardHeld,
  takeStewardRequest,
} from "../steward-requests.ts";
import {
  type Backlog,
  type BacklogInput,
  judgedMembers,
  stewardBacklog,
  stewardTrigger,
  type StewardTrigger,
} from "../steward-backlog.ts";
import {
  collectStewardReleaseEvidence,
  type StewardReleaseEvidence,
} from "../steward-release-evidence.ts";
import { parkClassesOf } from "../steward-resume.ts";
import { stageModel } from "../stage-model.ts";
import { unreportedRuns } from "../steward-causes.ts";
import { refusedOrders, unshownRefusals } from "../steward-orders.ts";
import { refusedRearms } from "../steward-rearms.ts";
import type { StationContext } from "../line-station.ts";
import type { EvidenceRoom } from "../steward-evidence-git.ts";
import { parseTrackerLabels } from "../../../shared/tracker-labels.ts";
import type { PoolIssue } from "../../../skills/do-item/scripts/lib/tracker/port.ts";
import { addProviderNeed } from "../provider-allow.ts";
import type { RepoObservation } from "../tick-observe.ts";
import type { Tracked } from "../tick-tracker.ts";
import type { Action, LaunchOutcome, RepoReport } from "../types.ts";
import {
  admitAccount,
  type ApplyState,
  openedFor,
  openWithinBudget,
  startRecord,
  waits,
  replayable,
  replay,
  accountBlock,
  readRoomMs,
} from "./launch.ts";
import { currentIso, currentMs } from "../../../shared/time.ts";

/**
 * The tier a steward pass runs on, as a follow-up's does: the `steward` row
 * of `routing.stages`, else `routing.models`, else the runtime's default
 * (`stage-model.ts`); the agent's own model where none names one.
 */
const STEWARD_TIER = "standard";

function stewardPassLimit(
  state: ApplyState,
  repository: string,
  configured = STEWARD_DEADLINE_SEC,
): number {
  const limit = ownerLaunchDeadline(
    state.ownerPermits?.get(repository),
    "steward",
  );
  return limit === undefined ? configured : Math.min(configured, limit / 1_000);
}

/** A refusal no pass was shown is owed one, though no backlog member stands for it. */
function triggerWithRefusals(
  base: StewardTrigger,
  owed: number,
): StewardTrigger {
  if (base.kind === "due" || owed === 0) return base;
  return {
    kind: "due",
    members: base.kind === "empty" ? 0 : base.members,
    unjudged: owed,
  };
}

function triggerReason(
  trigger: Extract<StewardTrigger, { kind: "due" }>,
): string {
  return trigger.members === 0
    ? `${trigger.unjudged} refused record(s) wait on the steward's reading`
    : `${trigger.unjudged} of the judgment backlog's ${trigger.members} members, or refused records, wait on the steward's judgment`;
}

/** Pace automatic cause-only catch-up so it cannot drain the host budget. */
function causeCatchUpWaits(
  state: StewardReadState,
  repo: string,
  backlog: Backlog,
  judged: ReadonlySet<string>,
): boolean {
  if (
    backlog.members.some((m) => m.kind !== "cause" && !judged.has(memberKey(m)))
  )
    return false;
  const cutoff = currentMs() - STEWARD_BUDGET_WINDOW_MS;
  return countedRuns(state.records, stewardRuns(repo, state.root)).some(
    (run) => run.at > cutoff,
  );
}

/**
 * Read an admitted pass's digest. A read that fails or throws opens nothing,
 * so it gives back the reservation and the load admission took, which the
 * tick's later launches would otherwise be judged against.
 */
async function readAdmitted<T extends { ok: boolean }>(
  state: ApplyState,
  giveBackLoad: (() => void) | undefined,
  read: () => Promise<T>,
): Promise<T> {
  let kept = false;
  try {
    const out = await read();
    kept = out.ok;
    return out;
  } finally {
    if (!kept) {
      delete state.admitting;
      giveBackLoad?.();
    }
  }
}

/**
 * Start the steward when the judgment backlog holds a member no earlier pass
 * saw, or a person requested a pass (`steward-requests.ts`): at once, within
 * the host's hourly budget, while no other pass holds the repository. An
 * empty or already judged backlog starts nothing unless a pass was
 * requested, and the receipt says which. A request either rule refuses is
 * taken with the rule named, on the receipt and in the outcome log.
 */
export async function applySteward(
  state: ApplyState,
  observation: RepoObservation,
  station: StationContext,
  readDigest: typeof digestOf = digestOf,
  admit: typeof admitAccount = admitAccount,
): Promise<void> {
  const { opened } = observation;
  const { repo, report } = opened;
  const config = state.machine.steward;
  const skip = (status: string) => {
    report.steward = { status };
  };
  const off = notRunning(opened, config);
  if (off !== null) return skip(off);
  await replayPending(state, repo.slug, report);
  const prepared = await prepareStewardLaunch(
    state,
    observation,
    station,
    skip,
  );
  if (!prepared.ready) return;
  const { request, trigger, backlog, queue, releases } = prepared;
  const counts = countsOf(trigger);
  const hash = backlogHash(backlog.members);
  const action: Action = {
    stage: "steward",
    target: "the steward",
    record: "runtime",
    reason: `${request === null ? "" : `${request.by} requested a steward pass; `}${trigger.kind === "due" ? triggerReason(trigger) : `${counts.unjudged} of the judgment backlog's ${counts.members} members wait on the steward's judgment`}`,
    evidence: { hash },
  };
  addProviderNeed(
    report,
    state.machine.accounts,
    repo.slug,
    opened.section.allowedProviders,
    ["steward"],
  );
  // Admission first: the digest's evidence is a long run of forge reads under
  // the tick's lock, wasted on a pass the accounts or the host's load would
  // refuse. The reads that tell whether a pass is due come before it.
  const giveBackLoad = state.load && markSpent(state.load);
  const admitted = await admit(
    state,
    repo.slug,
    action,
    stewardPassLimit(state, repo.slug),
  );
  if ("outcome" in admitted) {
    report.launches.push(admitted.outcome);
    return skip(admitted.outcome.detail);
  }
  const read = await readAdmitted(state, giveBackLoad, () =>
    readDigest(state, observation, backlog, queue, releases, () =>
      readRoomMs(state, 0),
    ),
  );
  if (!read.ok) return skip(read.failure.reason);
  const digest = read.value;
  const { slots } = admitted;
  const id = newRecordId();
  const named = dispatched("steward", "line", id);
  const openedWorkspace = await openedFor(
    state,
    action,
    slots,
    openWithinBudget(
      state,
      repo,
      { notices: "jig-dispatch-steward", dispatched: named },
      false,
      false,
    ),
  );
  if ("outcome" in openedWorkspace) {
    report.launches.push(openedWorkspace.outcome);
    return skip(openedWorkspace.outcome.detail);
  }
  const vendor = admittedVendor(slots.account);
  const model = stageModel(opened.values, vendor, "steward", STEWARD_TIER);
  if (!model.ok) {
    report.launches.push(waits(action, model.failure.reason));
    return skip(model.failure.reason);
  }
  const record = stewardRecord(state, observation, {
    id,
    account: slots.account,
    vendor,
    model: model.value,
    facts: hash,
    workspace: openedWorkspace.workspace,
    mark: named.mark,
    ...(request === null ? {} : { stewardRequest: request.id }),
  });
  const launch = await startKept(state, record, slots, digest);
  report.launches.push(launch);
  const kept = state.records.some((r) => r.record.id === record.id);
  report.steward = stewardStatus(launch, kept, counts, hash, request);
  // Keep the request while its reservation is pending (even after a runtime
  // acknowledgment): only wrapper or execution evidence matching `request.id`
  // settles it (`answerRequest`), so clearing an unclaimed stuck launch leaves
  // the request to start anew.
}

/** The launch-record and machine state a read-only steward projection needs. */
export type StewardReadState = Pick<
  ApplyState,
  "machine" | "records" | "root" | "startedAt"
>;

type StewardMode = "apply" | "read";
type StewardPreparation =
  | { ready: false }
  | {
      ready: true;
      request: StewardRequest | null;
      trigger: StewardTrigger;
      backlog: Backlog;
      queue: PoolIssue[];
      releases: StewardReleaseEvidence[];
    };

/**
 * Whether this observation has steward work ready to launch, without settling
 * requests, replaying launches or changing the report.
 */
export async function stewardReady(
  state: StewardReadState,
  observation: RepoObservation,
  station: StationContext,
): Promise<boolean> {
  if (notRunning(observation.opened, state.machine.steward) !== null)
    return false;
  const prepared = await prepareStewardLaunch(
    state,
    observation,
    station,
    () => undefined,
    "read",
  );
  return prepared.ready;
}

/** The shared trigger projection behind an apply and a read-only planning tick. */
async function prepareStewardLaunch(
  state: StewardReadState,
  observation: RepoObservation,
  station: StationContext,
  skip: (status: string) => void,
  mode: StewardMode = "apply",
): Promise<StewardPreparation> {
  const { opened } = observation;
  const { repo, report } = opened;
  const prepared = await prepareRequest(state, repo.slug, skip, mode);
  if (prepared === null) return { ready: false };
  const { request, currentRecords } = prepared;
  if (!mayStart(state, observation, request, currentRecords, mode))
    return { ready: false };
  const judged = judgedMembers(
    repo.slug,
    state.root,
    new Set(
      state.records.filter((r) => holds(r.state)).map((r) => r.record.id),
    ),
  );
  const found = await backlogOf(state, observation, station, judged);
  if (!found.ok) {
    if (mode === "apply") skip(found.failure.reason);
    return { ready: false };
  }
  const { backlog } = found.value;
  const refusals = unshownRefusals(
    repo.slug,
    observation.tracked.pickups,
    undefined,
    state.root,
    refusedRearms(observation, state.root),
  );
  const trigger = triggerWithRefusals(
    stewardTrigger(backlog.members, judged),
    refusals,
  );
  if (trigger.kind !== "due" && request === null) {
    if (mode === "apply") report.steward = notStarted(trigger);
    return { ready: false };
  }
  if (
    request === null &&
    refusals === 0 &&
    causeCatchUpWaits(state, repo.slug, backlog, judged)
  ) {
    if (mode === "apply")
      skip(
        "historical cause catch-up waits an hour after this repository's last steward pass",
      );
    return { ready: false };
  }
  return { ready: true, request, trigger, ...found.value };
}

/** Why the steward does not run on this repository at all, or `null`. */
function notRunning(
  opened: RepoObservation["opened"],
  config: ApplyState["machine"]["steward"],
): string | null {
  if (!opened.owner) return "another host owns this repository";
  if (!opened.stages.has("steward") || !config?.enabled)
    return "steward is disabled on this host";
  return null;
}

/**
 * Read any pending steward request beside fresh launch rows from SQLite so
 * reconciliation and refusal rules never judge from a stale tick snapshot.
 * Returns `null` once the request is settled or kept waiting for this tick.
 */
async function prepareRequest(
  state: StewardReadState,
  slug: string,
  skip: (status: string) => void,
  mode: StewardMode,
): Promise<{
  request: StewardRequest | null;
  currentRecords: ReadRecord[] | null;
} | null> {
  const request = pendingStewardRequest(stateDb(state.root), slug);
  if (request === null) return { request: null, currentRecords: null };
  const fresh = await readLaunches(state.root);
  if (fresh.unreadable.length > 0) {
    if (mode === "apply") skip("the steward's launches did not all read");
    return null;
  }
  if (settleRequest(state, slug, request, fresh.records, skip, mode))
    return null;
  return { request, currentRecords: fresh.records };
}

/**
 * Reconcile a pending steward request by its identity: positive wrapper or
 * execution evidence on its launch settles it (`answerRequest`), while a
 * still-pending reservation or ambiguous malformed claim for that request
 * keeps it waiting so operator resolution leaves the request to start anew.
 * Whether the request needs no further handling this tick.
 */
function settleRequest(
  state: StewardReadState,
  slug: string,
  request: StewardRequest,
  records: readonly ReadRecord[],
  skip: (status: string) => void,
  mode: StewardMode,
): boolean {
  if (mode === "apply") {
    if (answerRequest(state, slug, request, records, skip)) return true;
  } else if (records.some((r) => answersStewardRequest(r, request))) {
    return true;
  }
  const pending = records.find((r) => pendingForStewardRequest(r, request));
  if (pending === undefined) return false;
  if (mode === "read") return true;
  if (pending.state.kind === "unknown") {
    skip(
      `${request.by}'s request is kept: steward launch ${pending.record.id} has an ambiguous claim (${pending.state.reason}) and awaits operator resolution`,
    );
    return true;
  }
  const ack = pending.record.attempts.some((a) => a.outcome === "sent");
  skip(
    ack
      ? `${request.by}'s request is kept: steward launch ${pending.record.id} is acknowledged and awaiting wrapper claim`
      : `${request.by}'s request is kept: steward launch ${pending.record.id} is still pending`,
  );
  return true;
}

/**
 * Settle a request once a steward launch carrying its identity has positive
 * wrapper or execution evidence. Whether it was settled.
 */
function answerRequest(
  state: StewardReadState,
  slug: string,
  request: StewardRequest,
  records: readonly ReadRecord[],
  skip: (status: string) => void,
): boolean {
  const answered = records.find((r) => answersStewardRequest(r, request));
  if (answered === undefined) return false;
  takeStewardRequest(
    request,
    requestRow(request, slug, { started: answered.record.id }),
    state.root,
  );
  skip(
    `${request.by}'s request is answered by steward pass ${answered.record.id}`,
  );
  return true;
}

/** Report or consume a rule refusal on `report`, returning `false`. */
function denyStart(
  state: StewardReadState,
  request: StewardRequest | null,
  report: RepoReport,
  rule: StewardRule,
): false {
  if (request !== null) refuseRequest(state, request, report, rule);
  else if (rule === "budget")
    report.steward = { status: STEWARD_RULES.budget, trigger: "budget" };
  else report.steward = { status: STEWARD_RULES.held };
  return false;
}

/**
 * Whether the rules let a pass start now: no pass holds the repository, the
 * digest's records all read, and the host's hourly budget is not spent.
 * When not, the receipt says why, and a request a rule refuses is taken
 * with the rule named — after checking against current database state so a
 * holder that ended before a replacement request arrived never consumes it.
 */
function mayStart(
  state: StewardReadState,
  observation: RepoObservation,
  request: StewardRequest | null,
  currentRecords: readonly ReadRecord[] | null,
  mode: StewardMode,
): boolean {
  const { opened, forge } = observation;
  const { repo, report } = opened;
  const authoritative = currentRecords ?? state.records;
  if (stewardHeld(authoritative, repo.slug))
    return mode === "apply" ? denyStart(state, request, report, "held") : false;
  if (request !== null && stewardHeld(state.records, repo.slug)) {
    if (mode === "apply")
      report.steward = {
        status: `${request.by}'s request waits for the next tick: the earlier steward holder ended during this tick`,
        requestedBy: request.by,
      };
    return false;
  }
  if (!forge.ok || report.records.some((r) => !r.ok)) {
    if (mode === "apply")
      report.steward = { status: "the digest's records did not all read" };
    return false;
  }
  const runs = countedRuns(authoritative, stewardRuns(null, state.root));
  if (!stewardBudgetSpent(runs, currentMs())) return true;
  return mode === "apply" ? denyStart(state, request, report, "budget") : false;
}

/** What a steward launch is started with, beside what every steward record holds. */
interface StewardLaunch {
  id: string;
  account: { name: string; configDir: string };
  vendor: LaunchRecord["vendor"];
  model: LaunchRecord["model"];
  facts: string;
  workspace: LaunchRecord["workspace"];
  mark: NonNullable<LaunchRecord["mark"]> | null;
  stewardRequest?: string;
}

/** The launch record of a headless steward pass on the repository `observation` opened. */
function stewardRecord(
  state: ApplyState,
  observation: RepoObservation,
  launch: StewardLaunch,
): LaunchRecord {
  const { repo } = observation.opened;
  return {
    version: 1,
    id: launch.id,
    token: newToken(),
    action: "steward",
    repo: repo.slug,
    repoPath: repo.path,
    pr: null,
    item: null,
    account: launch.account.name,
    vendor: launch.vendor,
    configDir: launch.account.configDir,
    wallBackoffMs: state.machine.wallBackoffMs,
    ...(state.machine.failures?.startupThreshold === undefined
      ? {}
      : { startupFailureThreshold: state.machine.failures.startupThreshold }),
    passTimeoutSec: stewardPassLimit(state, repo.slug),
    ...codexLaunchFields(state.codexOptIn),
    replaces: null,
    facts: launch.facts,
    createdAt: currentIso(),
    workspace: launch.workspace,
    attempts: [],
    agentId: null,
    model: launch.model,
    effort: null,
    released: false,
    command: null,
    marker: null,
    headless: true,
    sessionId: sessionIdFor(launch.vendor),
    mark: launch.mark,
    ...(launch.stewardRequest === undefined
      ? {}
      : { stewardRequest: launch.stewardRequest }),
  };
}

/** How many members the judgment backlog holds, and how many no pass has judged. */
function countsOf(trigger: StewardTrigger): BacklogCounts {
  if (trigger.kind === "due") return trigger;
  if (trigger.kind === "judged")
    return { members: trigger.members, unjudged: 0 };
  return { members: 0, unjudged: 0 };
}

type BacklogCounts = { members: number; unjudged: number };

/** Take a requested pass a rule refused, saying which on the receipt and in the outcome log. */
function refuseRequest(
  state: StewardReadState,
  request: StewardRequest,
  report: RepoReport,
  rule: StewardRule,
): void {
  const reason = STEWARD_RULES[rule];
  takeStewardRequest(
    request,
    requestRow(request, report.slug ?? request.repo, { rule, reason }),
    state.root,
  );
  report.steward = {
    status: `${request.by}'s request refused: ${reason}`,
    trigger: rule,
    requestedBy: request.by,
  };
}

/**
 * What the launch left: a run taken back started nothing, a record still
 * pending awaits a retry (the answer was lost, so a pass may or may not run),
 * and only a launch the runtime accepted is a start.
 */
function stewardStatus(
  launch: LaunchOutcome,
  kept: boolean,
  counts: BacklogCounts,
  hash: string,
  request: StewardRequest | null,
): NonNullable<RepoReport["steward"]> {
  const by = request === null ? {} : { requestedBy: request.by };
  if (!kept) return { status: `not started: ${launch.detail}`, hash, ...by };
  if (launch.outcome !== "launched" && launch.outcome !== "retried")
    return {
      status: `launch pending, a later tick retries it: ${launch.detail}`,
      hash,
      ...by,
    };
  return {
    status: `started ${request === null ? "" : `on ${request.by}'s request, `}${
      counts.members === 0 && counts.unjudged > 0
        ? `for ${counts.unjudged} refused record(s) awaiting the steward's reading`
        : `for ${counts.unjudged} unjudged of ${counts.members} in the judgment backlog`
    }`,
    hash,
    trigger: "started",
    ...by,
  };
}

/** Retry each pending steward launch under its token; one the runtime refused started no pass, so its run is taken back. */
async function replayPending(
  state: ApplyState,
  slug: string,
  report: RepoReport,
): Promise<void> {
  for (const record of replayable(state, slug, ["steward"])) {
    const action: Action = {
      stage: "steward",
      target: "the steward",
      record: "runtime",
      reason: "retry the pending steward launch under its existing token",
      evidence: {},
    };
    if (state.ownerPermits?.has(slug))
      record.passTimeoutSec = stewardPassLimit(
        state,
        slug,
        record.passTimeoutSec ?? STEWARD_DEADLINE_SEC,
      );
    const launch = await replay(
      state,
      record,
      action,
      await accountBlock(state, record),
    );
    report.launches.push(launch);
    if (!state.records.some((r) => r.record.id === record.id))
      forgetStewardRun(record.id, state.root);
  }
}

/** The judgment backlog, derived from the whole queue: a queued item the tick did not read is read now. */
async function backlogOf(
  state: StewardReadState,
  observation: RepoObservation,
  station: StationContext,
  judged: ReadonlySet<string>,
): Promise<
  Outcome<
    {
      backlog: Backlog;
      queue: PoolIssue[];
      releases: StewardReleaseEvidence[];
    },
    QueueFailure
  >
> {
  const queued = await stewardQueue(observation.tracked, () =>
    readRoomMs(state),
  );
  if (!queued.ok) return queued;
  const releases = await collectStewardReleaseEvidence(
    observation,
    () => readRoomMs(state),
    state.root,
  );
  return ok({
    backlog: stewardBacklog({
      ...backlogInput(state, observation, station, queued.value, judged),
      releases,
    }),
    queue: queued.value,
    releases,
  });
}

/**
 * Keep the run, then start its pass. A launch that threw or left no record
 * behind started no pass, so nobody judged its members: the run is taken back.
 */
export async function startKept(
  state: ApplyState,
  record: LaunchRecord,
  slots: Parameters<typeof startRecord>[2],
  digest: StewardDigest,
  start: typeof startRecord = startRecord,
): Promise<LaunchOutcome> {
  keepStewardRun(record.id, digest, currentMs(), state.root);
  try {
    const launch = await start(state, record, slots);
    if (!state.records.some((r) => r.record.id === record.id))
      forgetStewardRun(record.id, state.root);
    return launch;
  } catch (error) {
    forgetStewardRun(record.id, state.root);
    throw error;
  }
}

/** Why a backlog that is not due starts no pass, as the receipt and the dashboard say it. */
function notStarted(
  trigger: Exclude<StewardTrigger, { kind: "due" }>,
): NonNullable<RepoReport["steward"]> {
  return trigger.kind === "empty"
    ? { status: "the judgment backlog is empty", trigger: "empty" }
    : {
        status: `every member of the judgment backlog (${trigger.members}) was already judged`,
        trigger: "judged",
      };
}

/** The facts the tick already read that the judgment backlog is derived from. */
function backlogInput(
  state: StewardReadState,
  observation: RepoObservation,
  station: StationContext,
  queue: PoolIssue[],
  judged: ReadonlySet<string>,
): BacklogInput {
  const { opened } = observation;
  const labels = parseTrackerLabels(opened.values);
  return {
    slug: opened.repo.slug,
    actions: opened.report.actions,
    running: opened.report.running,
    drives: observation.drives,
    ciStates: new Map(
      observation.forge.open.map((pr) => [pr.number, pr.checkRollup]),
    ),
    failing: new Set(
      observation.forge.open
        .filter((pr) => pr.failingChecks === true)
        .map((pr) => pr.number),
    ),
    held: observation.held,
    queue,
    records: state.records,
    parkClasses: parkClassesOf(opened.values),
    labels: { hitl: labels.hitl, manualOps: labels.manualOps },
    station,
    judged,
    remit: state.machine.steward?.remit ?? [],
    ...(state.root === undefined ? {} : { root: state.root }),
  };
}

/** Why the steward's queue could not be completed this tick. */
type QueueFailure = "out-of-time" | "unread";

/** The longest one queued item's read may take. */
const QUEUE_READ_MS = 60_000;

/**
 * Reuse the tick's evidence, the queue `backlogOf` completed included, and keep the digest separate from launch
 * admission. A digest that cannot be completed is a failure, since a
 * partial queue would hash as changed input.
 */
async function digestOf(
  state: ApplyState,
  observation: RepoObservation,
  backlog: Backlog,
  queue: PoolIssue[],
  releases: StewardReleaseEvidence[],
  room: EvidenceRoom,
): Promise<Outcome<StewardDigest, QueueFailure>> {
  const { opened } = observation;
  const { repo } = opened;
  const targets = await collectStewardEvidence(
    state.records,
    observation,
    queue,
    room,
  );
  return ok({
    version: 1,
    repo: repo.slug,
    backlog: backlog.members,
    remit: state.machine.steward?.remit ?? [],
    drives: observation.drives.map((pr) => ({
      ...pr,
      evidence: { ...pr.evidence, stewardFacts: factsOf(pr) },
    })),
    needs: backlog.needs,
    framed: backlog.framed,
    queue,
    targets,
    releases,
    targetHistoryLimit: STEWARD_HISTORY_TARGET_LIMIT,
    passes: stewardPasses(
      state.records,
      repo.slug,
      judgedResumes(repo.slug, state.root),
    ),
    unreported: unreportedRuns(state.records, backlog.members, state.root),
    failures: readFailures(repo.slug, state.root),
    load: state.load === undefined ? null : loadReport(state.load),
    history: stewardHistory(repo.slug, state.root),
    refused: [
      ...refusedOrders(repo.slug, observation.tracked.pickups, state.root),
      ...refusedRearms(observation, state.root),
    ],
  });
}

/**
 * The repository's latest outcome-log rows the steward judges from: the
 * steward's own rows and the `notices_read` rows, a measure's observation
 * that lands every tick, are left out, so they never crowd out what ended.
 */
export function stewardHistory(repo: string, root?: string): unknown[] {
  return (
    stateDb(root)
      .query(
        "SELECT row FROM log WHERE repo = ? AND stage != 'steward' AND bucket != ? ORDER BY seq DESC LIMIT 50",
      )
      .all(repo, `event: ${NOTICES_READ}`) as Array<{ row: string }>
  ).map((r) => JSON.parse(r.row));
}

function needsScreenRead(tracker: Tracked["tracker"], issue: PoolIssue) {
  return (
    tracker?.unavailableFacets !== undefined &&
    issue.unavailableFacets === undefined
  );
}

/**
 * The steward's queue: a queued item the observe phase already read is not
 * read again, and the rest are read one at a time within `room`, what the
 * tick has left before its launch (`null` for a tick that keeps no start).
 * A queue that time ran out on, or whose read failed, is a failure.
 */
export async function stewardQueue(
  tracked: Pick<Tracked, "pickups" | "tracker">,
  room: () => number | null,
): Promise<Outcome<PoolIssue[], QueueFailure>> {
  const queue: PoolIssue[] = [];
  for (const item of tracked.pickups) {
    if (
      item.queueIssue !== undefined &&
      !needsScreenRead(tracked.tracker, item.queueIssue)
    ) {
      queue.push(item.queueIssue);
      continue;
    }
    if (tracked.tracker === null) continue;
    const left = room();
    if (left !== null && left <= 0)
      return failed(
        "out-of-time",
        "the tick deadline has no room for the steward's queue reads",
      );
    const signal = AbortSignal.timeout(
      Math.min(QUEUE_READ_MS, left ?? QUEUE_READ_MS),
    );
    const tracker = tracked.tracker;
    try {
      const row =
        item.queueIssue ?? (await tracker.poolIssue(item.key, signal));
      if (row !== null)
        queue.push(await withScreenCoverage(tracker, row, signal));
    } catch {
      return failed(
        "unread",
        `the queued item ${item.key} did not read for the steward's digest`,
      );
    }
  }
  return ok(queue);
}

/** The durable summary of a pass's output, or `null` when it kept none. */
function keptSummary(context: string | undefined): string | null {
  const summary = durableSummary(context ?? "");
  return summary === "" ? null : summary;
}

/**
 * Question context remains separate from each target's latest output. A pass
 * that framed a decision is a person's, and a pass whose resume the tick
 * already judged (`judged`) is settled: neither is offered for a resume.
 */
export function stewardPasses(
  records: ReadRecord[],
  slug: string,
  judged: ReadonlySet<string> = new Set(),
): StewardDigest["passes"] {
  return records.flatMap((r) => {
    if (r.record.repo !== slug || r.state.kind !== "ended") return [];
    if (r.framed || judged.has(r.record.id)) return [];
    if (r.record.action !== "pickup" && r.record.action !== "followup")
      return [];
    const { exit } = r.state;
    const kept = passOutput(
      { output: exit.context || exit.said || "", said: exit.said ?? "" },
      null,
      r.record.token ?? "",
    );
    const asked = questionIn(kept.said ?? "");
    const question = asked === null ? null : durableSummary(asked);
    return [
      {
        record: r.record.id,
        action: r.record.action,
        target: targetOf(r.record),
        question,
        said: asked === null ? null : keptSummary(kept.context),
      },
    ];
  });
}
