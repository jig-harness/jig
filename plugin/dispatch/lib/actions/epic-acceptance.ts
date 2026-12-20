/** The owner host admits an acceptance pass, then starts it under its tracker claim. */
import type { Failure } from "../../../shared/outcome.ts";
import { digest } from "../../../shared/records/writer.ts";
import { currentIso, currentMs } from "../../../shared/time.ts";
import type { Tracker } from "../../../skills/do-item/scripts/lib/tracker/port.ts";
import { admittedVendor, codexLaunchFields } from "../accounts.ts";
import {
  claimEpicAcceptance,
  endOfEpicRecord,
  epicClaimHost,
  epicLeaseSeconds,
  readEpicClaimHistory,
  settleEpicAcceptanceClaim,
  settleEpicRecordClaim,
  settleKnownEpicClaims,
} from "../epic-acceptance-claims.ts";
import {
  activeEpicClaim,
  sameEpicBinding,
} from "../epic-acceptance-decision.ts";
import {
  holds,
  newRecordId,
  newToken,
  settleEnds,
  settledEnds,
  type LaunchRecord,
  type ReadRecord,
} from "../launches.ts";
import type { OwnerPermit } from "../owner-effects.ts";
import { epicAcceptanceEnabled } from "../plan-epic-acceptance.ts";
import { readFailureOf } from "../read-failures.ts";
import { dispatched } from "../runtime/port.ts";
import { sessionIdFor } from "../session.ts";
import type { EpicAcceptanceInspection } from "../sources/epic-acceptance-inspection.ts";
import { stageModel } from "../stage-model.ts";
import type { RepoObservation } from "../tick-observe.ts";
import type { MachineAccount } from "../machine-config.ts";
import type { Action, LaunchOutcome, RepoTarget } from "../types.ts";
import {
  accountBlock,
  admitAccount,
  dropPendingRecord,
  holdRecord,
  launchHeld,
  openedFor,
  openWithinBudget,
  replay,
  replayable,
  RESERVATION_NOT_KEPT,
  waits,
  workerOverfill,
  type ApplyState,
} from "./launch.ts";
import { startupThresholdField } from "./pickup.ts";
import {
  accountPassDeadlineSec,
  readRoomMs,
  timeLeftMs,
} from "./launch-deadline.ts";

const STAGE = "epic-accept";
const CALL_MS = 30_000;
const MAX_BACKSTOP_READS = 5;
/** A claim's lease needs an end, so a host that turned the pass deadline off still bounds this pass. */
const UNBOUNDED_PASS_SEC = 90 * 60;

function boundTo(room: number | null): AbortSignal {
  return AbortSignal.timeout(Math.max(0, Math.min(room ?? CALL_MS, CALL_MS)));
}

function forget(epic: EpicAcceptanceInspection): void {
  epic.view.judged?.drop(epic.issue.identifier, epic.factKind);
}

/** Report what a claim's own read or write left undone, with the class of the call that failed it. */
function noteFailure(
  { opened }: RepoObservation,
  target: string,
  reason: string,
  cause: Failure,
): void {
  const failure = readFailureOf(cause);
  opened.report.unplaced.push({
    target,
    record: "tracker",
    reason,
    ...(failure === undefined ? {} : { readFailed: true, failure }),
  });
}

/** A reservation that cannot start safely gives its slot back without starting its wrapper. */
function discardExpired(state: ApplyState, observation: RepoObservation): void {
  for (const { record, state: status } of [...state.records]) {
    if (
      record.repo !== observation.opened.repo.slug ||
      record.action !== STAGE ||
      status.kind !== "pending"
    )
      continue;
    if (
      record.launchCalled !== true ||
      epicLeaseSeconds(record.epicAccept?.leaseExpiresAt, currentMs()) <= 0
    )
      dropPendingRecord(state, record);
  }
}

/** What one tick's settlement works over, and what it learned. */
interface Settlement {
  tracker: Tracker;
  host: string;
  /** This repository's acceptance records on this host. */
  local: ReadRecord[];
  /** The records an earlier tick settled. */
  done: ReadonlySet<string>;
  settled: Set<string>;
  failures: { key: string; failure: Failure }[];
}

/** End this host's open claims on the epics the tick read. */
async function settleVisible(
  state: ApplyState,
  epics: readonly EpicAcceptanceInspection[],
  permit: OwnerPermit | undefined,
  run: Settlement,
): Promise<void> {
  const { tracker, host, local, done } = run;
  for (const epic of epics) {
    const { claims } = epic.comments;
    const open = claims.some(
      ({ payload }) => payload.host === host && !done.has(payload.launchId),
    );
    if (!open) continue;
    const key = epic.issue.identifier;
    const { records, failures, written } = await settleKnownEpicClaims(
      tracker,
      {
        key,
        host,
        claims,
        records: local,
        nowMs: currentMs(),
        signal: boundTo(timeLeftMs(state)),
        permit,
        alreadySettled: done,
      },
    );
    if (written) forget(epic);
    for (const id of records) run.settled.add(id);
    for (const failure of failures) run.failures.push({ key, failure });
  }
}

/** End the claims of records whose epic has since left the queue, or whose claim its reading does not show. */
async function settleOffscreen(
  state: ApplyState,
  epics: readonly EpicAcceptanceInspection[],
  permit: OwnerPermit | undefined,
  run: Settlement,
): Promise<void> {
  const { tracker, host, local, done } = run;
  const shown = new Set(
    epics.flatMap((epic) =>
      epic.comments.claims
        .filter(({ payload }) => payload.host === host)
        .map(({ payload }) => payload.launchId),
    ),
  );
  const offscreen = local.filter(
    (r) =>
      r.record.epicAccept !== undefined &&
      !done.has(r.record.id) &&
      !shown.has(r.record.id) &&
      endOfEpicRecord(r, currentIso()) !== null,
  );
  for (const r of offscreen.slice(0, MAX_BACKSTOP_READS)) {
    const signal = boundTo(timeLeftMs(state));
    const result = await settleEpicRecordClaim(
      tracker,
      r,
      host,
      signal,
      permit,
    );
    if (result.ok) run.settled.add(r.record.id);
    else
      run.failures.push({
        key: r.record.item ?? r.record.id,
        failure: result.failure,
      });
  }
}

/** Write the ends this host's wrappers could not, for every acceptance claim it still owes one. */
async function reconcile(
  state: ApplyState,
  observation: RepoObservation,
  tracker: Tracker,
): Promise<void> {
  const { opened, tracked, ctx } = observation;
  const run: Settlement = {
    tracker,
    host: epicClaimHost(ctx.host),
    local: state.records.filter(
      (r) => r.record.repo === opened.repo.slug && r.record.action === STAGE,
    ),
    done: settledEnds(state.root),
    settled: new Set(),
    failures: [],
  };
  // An older reading may miss a settlement its wrapper wrote since.
  const epics = (tracked.epicAcceptances ?? []).filter(
    ({ stale }) => stale !== true,
  );
  await settleVisible(state, epics, opened.ownerPermit, run);
  await settleOffscreen(state, epics, opened.ownerPermit, run);
  // An orphan has no local launch row to mark settled. Its edited tracker comment is the durable answer.
  settleEnds(
    run.local.map((r) => r.record.id).filter((id) => run.settled.has(id)),
    currentIso(),
    state.root,
  );
  for (const { key, failure } of run.failures)
    noteFailure(
      observation,
      key,
      `epic acceptance claim settlement waits (${failure.reason})`,
      failure,
    );
}

async function replayPending(
  state: ApplyState,
  observation: RepoObservation,
  tracker: Tracker,
): Promise<void> {
  const { opened, tracked, ctx } = observation;
  for (const record of replayable(state, opened.repo.slug, [STAGE])) {
    const epic = tracked.epicAcceptances?.find(
      (row) => row.issue.identifier === record.item,
    );
    if (epic === undefined || record.item === null) continue;
    const room = readRoomMs(state, 0);
    if (room !== null && room <= 0) return;
    const read = await readEpicClaimHistory(
      tracker,
      record.item,
      epicClaimHost(ctx.host),
      boundTo(room),
    );
    if (!read.ok) {
      noteFailure(
        observation,
        record.item,
        `the acceptance launch waits for its claim (${read.failure.reason})`,
        read.failure,
      );
      continue;
    }
    const winner = activeEpicClaim(
      read.value.claims,
      epic.binding.childWatermark,
      currentMs(),
    );
    if (
      winner?.payload.host !== epicClaimHost(ctx.host) ||
      winner.payload.launchId !== record.id ||
      winner.comment.id !== record.epicAccept?.comment ||
      !sameEpicBinding(winner.payload, epic.binding)
    )
      continue;
    const action: Action = {
      stage: STAGE,
      target: record.item,
      record: "tracker",
      reason: "retry the acceptance launch under its existing claim",
      evidence: {},
    };
    opened.report.launches.push(
      await replay(state, record, action, await accountBlock(state, record)),
    );
  }
}

/** The person's request the planned pass answers, if any. */
function requestOf({ evidence }: Action): string | null {
  return typeof evidence.requestUrl === "string" ? evidence.requestUrl : null;
}

/** Whether a pass for this epic already holds a slot on this host. */
function heldHere(state: ApplyState, repo: string, key: string): boolean {
  return state.records.some(
    ({ record, state: status }) =>
      record.repo === repo &&
      record.item === key &&
      record.action === STAGE &&
      holds(status),
  );
}

/** The launch record of a headless acceptance pass on one epic. */
function acceptanceRecord(
  state: ApplyState,
  launch: Pick<LaunchRecord, "id" | "workspace" | "facts" | "vendor"> & {
    key: string;
    repo: RepoTarget;
    account: MachineAccount;
    model: string | null;
    mark: string;
  },
): LaunchRecord & { passTimeoutSec: number } {
  const { id, key, repo, vendor, account, model, mark, workspace, facts } =
    launch;
  return {
    version: 1,
    id,
    action: STAGE,
    token: newToken(),
    repo: repo.slug,
    repoPath: repo.path,
    item: key,
    pr: null,
    headless: true,
    // The owner lease fences the claim and the launch. The claim then keeps
    // every other host out, so the pass runs under its account's own deadline.
    passTimeoutSec:
      accountPassDeadlineSec(account, state) || UNBOUNDED_PASS_SEC,
    facts,
    ...codexLaunchFields(state.codexOptIn),
    account: account.name,
    configDir: account.configDir,
    vendor,
    wallBackoffMs: state.machine.wallBackoffMs,
    ...startupThresholdField(state.machine),
    createdAt: currentIso(),
    workspace,
    mark,
    agentId: null,
    sessionId: sessionIdFor(vendor),
    attempts: [],
    model,
    effort: null,
    replaces: null,
    released: false,
    command: null,
    marker: null,
  };
}

async function launchAcceptance(
  state: ApplyState,
  observation: RepoObservation,
  tracker: Tracker,
  action: Action,
  epic: EpicAcceptanceInspection,
): Promise<LaunchOutcome> {
  const { opened, ctx } = observation;
  const { repo } = opened;
  const key = action.target;
  if (heldHere(state, repo.slug, key))
    return waits(
      action,
      "another acceptance pass still holds this epic on the host",
    );
  const admission = await admitAccount(state, repo.slug, action);
  if ("outcome" in admission) return admission.outcome;
  const { slots } = admission;
  const vendor = admittedVendor(slots.account);
  const model = stageModel(opened.values, vendor, undefined, "standard");
  if (!model.ok) {
    delete state.admitting;
    return waits(action, model.failure.reason);
  }
  const id = newRecordId();
  const named = dispatched(STAGE, key, id);
  const workspace = await openedFor(
    state,
    action,
    slots,
    openWithinBudget(
      state,
      repo,
      {
        notices: `jig-dispatch-epic-accept-${digest(key).slice(7)}`,
        dispatched: named,
      },
      false,
      false,
    ),
  );
  if ("outcome" in workspace) return workspace.outcome;
  const room = readRoomMs(state, 0);
  if (room !== null && room <= 0)
    return waits(action, "the tick deadline has no room to reserve the pass");
  const record = acceptanceRecord(state, {
    id,
    key,
    repo,
    vendor,
    account: slots.account,
    model: model.value,
    mark: named.mark,
    workspace: workspace.workspace,
    facts: JSON.stringify(epic.binding),
  });
  if (!holdRecord(state, record, slots))
    return {
      ...waits(action, RESERVATION_NOT_KEPT, record.account),
      outcome: "refused",
    };
  const overfull = workerOverfill(state, slots);
  if (overfull !== null) {
    dropPendingRecord(state, record);
    return waits(action, overfull, record.account, "accounts");
  }

  const claim = await claimEpicAcceptance(tracker, {
    key,
    host: epicClaimHost(ctx.host),
    binding: epic.binding,
    requestUrl: requestOf(action),
    launchId: id,
    passDeadlineSec: record.passTimeoutSec,
    signal: boundTo(room),
    permit: opened.ownerPermit,
  });
  forget(epic);
  if (!claim.ok) {
    dropPendingRecord(state, record);
    if (claim.failure.code === "unreadable")
      noteFailure(observation, key, claim.failure.reason, claim.failure);
    return waits(action, claim.failure.reason, record.account);
  }
  record.epicAccept = {
    comment: claim.value.comment.id,
    leaseExpiresAt: claim.value.payload.leaseExpiresAt,
    defaultBranch: repo.defaultBranch,
  };
  // launchHeld writes the verified reservation onto the record before the runtime is called.
  const launched = await launchHeld(state, record);
  if (state.records.some((r) => r.record.id === id)) return launched;
  const marked = await settleEpicAcceptanceClaim(
    tracker,
    key,
    claim.value,
    { state: "died", at: currentIso() },
    boundTo(timeLeftMs(state)),
    opened.ownerPermit,
  );
  if (!marked.ok)
    noteFailure(observation, key, marked.failure.reason, marked.failure);
  return launched;
}

/** Only this repository's owner works its acceptance claims, including after the stage is disabled. */
export async function applyEpicAcceptances(
  state: ApplyState,
  observation: RepoObservation,
): Promise<void> {
  const { opened, tracked } = observation;
  const tracker = tracked.tracker;
  discardExpired(state, observation);
  if (!opened.owner || tracker === null) return;
  await reconcile(state, observation, tracker);
  if (!epicAcceptanceEnabled(opened)) return;
  await replayPending(state, observation, tracker);
  for (const action of opened.report.actions) {
    if (action.stage !== STAGE) continue;
    const epic = tracked.epicAcceptances?.find(
      (row) => row.issue.identifier === action.target,
    );
    if (epic !== undefined)
      opened.report.launches.push(
        await launchAcceptance(state, observation, tracker, action, epic),
      );
  }
}
