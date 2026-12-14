/**
 * `--apply` for pickups: start a headless `do-item` pass for each item the
 * plan wants picked up, once. The pass runs through the wrapper a
 * follow-up's pass runs through (`run.ts`), bound to the admitted account
 * by its configuration directory, so it needs no runtime that binds an
 * interactive session. For each one:
 *
 * 0. what the host can tell alone: an account with a free slot, and a
 *    host load that does not hold the launch (`localHold`), so a launch
 *    these hold spends no tracker read;
 * 1. the fresh read: the item still assigned to the factory identity in a
 *    dispatch state, no running session joined to it, no launch record
 *    holding it;
 * 2. derive the item's (or batch's) complexity tier (`pickup-tier.ts`) and
 *    admit an account that serves it, with a free slot and no wall, as a
 *    headless pass under the pickup's own deadline (`dispatch.pickup_deadline`), and
 *    check that the wrapper's environment resolves to that account's
 *    identity; a Codex account only on a host opted in to its bypass;
 * 3. the item's workspace: the one joined to it, else a new branch named
 *    by the repository's branch rule with the issue linked, the workspace
 *    named for the pickup and the item (`dispatched` in `runtime/port.ts`)
 *    under the launch record's id minted here;
 * 4. the fresh read again, now that the workspace is open, with the tier
 *    derived again (the launch ends where the account no longer serves
 *    it), and the route's
 *    model and effort, which the record keeps for the report and the
 *    line: the pass itself keeps the agent's own, and `do-item` forwards
 *    the route to its implementer (`session.ts`);
 * 5. write the launch record, then `launch` the pass under the record's
 *    token.
 *
 * Before any of that, a pending pickup whose launch got no answer is
 * retried once, under its own record and token, never as a fresh launch.
 * The tick writes nothing to the tracker: `do-item`'s claim does.
 */
import { inHostPlace } from "../apply-order.ts";
import { leftBehind } from "./followup-lane.ts";
import { renderBranchName } from "../../../skills/drive-pr/scripts/lib/pr-policy.ts";
import { carried, returnCarried } from "../station-answer-store.ts";
import type { IssueKeys } from "../../../skills/do-item/scripts/lib/tracker/keys.ts";
import type {
  PoolIssue,
  Tracker,
} from "../../../skills/do-item/scripts/lib/tracker/port.ts";
import {
  ancestorsOf,
  batchItemsOf,
  batchRecordFields,
} from "../queue-batch.ts";
import { admittedVendor, codexLaunchFields } from "../accounts.ts";
import { tierRefusal } from "../account-tiers.ts";
import {
  type TierReader,
  tierReader,
  type TierVerdict,
} from "../pickup-tier.ts";
import { holding } from "../holding.ts";
import { sessionIdFor } from "../session.ts";
import { type LaunchRecord, newRecordId, newToken } from "../launches.ts";
import { changedAtField } from "../launch-record-options.ts";
import { personPickupHolds, pickupHoldReason } from "../person-pickup-holds.ts";
import { conditionalRecords } from "../plan-pickup-conditions.ts";
import { pickupRoute, type PickupRoute } from "../route.ts";
import { stageModel } from "../stage-model.ts";
import {
  type Dispatched,
  dispatched,
  type SessionsReport,
  type Workspace,
} from "../runtime/port.ts";
import { freshServedPickup } from "../sources/served.ts";
import { expeditedPickup, keptRedBases } from "../red-base.ts";
import { freshPickup } from "../sources/tracker.ts";
import { unrankedHold } from "../pickup-priority.ts";
import { failureText } from "../text.ts";
import type {
  Action,
  DispatchSection,
  LaunchOutcome,
  RepoReport,
  RepoTarget,
  WantedItem,
} from "../types.ts";
import {
  accountBlock,
  admitAccount,
  type ApplyState,
  type Opened,
  openedFor,
  openWithinBudget,
  outOfTime,
  type ReplayBlock,
  replay,
  rotated,
  replayable,
  startRecord,
  timeLeftMs,
  waits,
} from "./launch.ts";
import { localHold } from "./local-hold.ts";
import {
  holdingRecords,
  leftBehindWorkspaces,
  pickupHold,
} from "./pickup-hold.ts";
import { applyRelaunches } from "./pickup-relaunch.ts";
import { currentIso } from "../../../shared/time.ts";

/** What a repository's pickups need beyond the apply state. */
export interface PickupContext {
  /** The overlap walk controls the order of new attempts once recovery has run. */
  admit?: (
    wanted: Action[],
    launch: (action: Action) => Promise<LaunchOutcome>,
  ) => Promise<void>;
  servedPolicy?: import("../sources/served.ts").ServedPolicy;
  section: DispatchSection;
  /** Repository values read from the default branch. */
  values?: Record<string, unknown>;
  /** The repository's tier derivation for this apply (`pickup-tier.ts`). */
  tiers?: TierReader;
  tracker: Tracker;
  keys: IssueKeys;
  /** `pull_requests.branch_name`. */
  branchPattern: string;
  /** The runtime's answer read afresh, for the read just before a launch. */
  sessions: () => Promise<SessionsReport>;
  /** Why the host's recovery gate is closed, if it is. */
  rerunsHeld?: string | null;
  /** Why serialization could not be decided this tick: no pending launch is replayed then, as no pickup is placed. */
  serialUndecided?: string | null;
  redBase?: string;
  recoveredRedRuns?: ReadonlySet<string>;
  /** Fresh forge check that no linked pull request opened before a failed pickup retries. */
  linkedPrChanged: (item: string) => Promise<string | null>;
  /** The hub claim on the item's work key before its workspace opens (`pickup-claims.ts`); absent for a repository one host dispatches. */
  claimPickup?: import("../pickup-claims.ts").PickupClaimer;
}

/** Whether a workspace is `key`'s: joined to it, and not one a batch pickup left it out of. */
function joinedTo(
  state: ApplyState,
  repo: RepoTarget,
  key: string,
): (w: Workspace) => boolean {
  const left = leftBehindWorkspaces(
    key,
    state.records.filter((r) => r.record.repo === repo.slug),
  );
  return (w) => w.items.includes(key) && !left.has(w.path);
}

/**
 * Why the item must not start in `path`: opening its branch can return the
 * tree a batch left it out of, while an agent still works there.
 */
export async function leftBehindBusy(
  state: ApplyState,
  repo: RepoTarget,
  ctx: PickupContext,
  key: string,
  path: string,
): Promise<string | null> {
  const left = leftBehindWorkspaces(
    key,
    state.records.filter((r) => r.record.repo === repo.slug),
  );
  if (!left.has(path)) return null;
  let sessions: SessionsReport;
  try {
    sessions = await ctx.sessions();
  } catch (error) {
    return `the runtime cannot be read again: ${failureText(error)}`;
  }
  const held = holding(sessions, (w) => w.path === path);
  if (held.kind === "unknown") return held.reason;
  return held.kind === "running"
    ? `its branch is checked out in ${path}, the batch's workspace, where an agent is running`
    : null;
}

/** The missing-priority hold, read again from the issue as the tracker holds it now; `null` when the item may start. */
function heldForPriority(
  ctx: PickupContext,
  issue: PoolIssue,
  key: string,
  blockingFor: string | undefined,
): string | null {
  return (
    unrankedHold(
      {
        key,
        title: issue.title,
        url: issue.url ?? null,
        blockingFor,
        queueIssue: issue,
      } as WantedItem,
      ctx.section,
    )?.reason ?? null
  );
}

function pickupAdmission(
  ctx: PickupContext,
  issue: PoolIssue,
  key: string,
  blockingFor: string | undefined,
  /** The priority whose expedition lifts the red-base hold: a batch member's launch is exempt through its target's priority, never its own. */
  redBasePriority?: number,
): string | null {
  if (
    ctx.redBase !== undefined &&
    !expeditedPickup(ctx.section, redBasePriority ?? issue.priority)
  )
    return ctx.redBase;
  return heldForPriority(ctx, issue, key, blockingFor);
}

/** Why the item must not be started now; `null` when nothing changed. */
export async function changed(
  state: ApplyState,
  repo: RepoTarget,
  ctx: PickupContext,
  key: string,
  served?: {
    pooled?: boolean;
    servedPerson?: string;
    ancestorEpic?: string;
    factoryAncestor?: string;
    blockingFor?: string;
    /** The batch target's priority, when this check is a batch member's: the red-base hold reads it, not the member's own. */
    redBasePriority?: number;
  },
): Promise<{ issue: PoolIssue } | { why: string }> {
  const issue =
    served?.servedPerson === undefined
      ? await freshPickup(
          ctx.tracker,
          ctx.section,
          key,
          ctx.servedPolicy,
          served?.pooled,
          served?.factoryAncestor,
        )
      : await freshServedPickup(
          ctx.tracker,
          key,
          served.servedPerson,
          served.ancestorEpic,
          ctx.servedPolicy,
          served.blockingFor,
        );
  if (typeof issue === "string") return { why: issue };
  const unranked = pickupAdmission(
    ctx,
    issue,
    key,
    served?.blockingFor,
    served?.redBasePriority,
  );
  if (unranked !== null) return { why: unranked };
  // Item keys repeat across repositories: only this repository's records hold it.
  const local = personPickupHolds(repo.slug, state.root);
  if (!local.ok) return { why: local.failure.reason };
  const conditional = local.value.find((row) => row.item === key);
  if (conditional !== undefined && conditional.settled !== "cleared")
    return { why: pickupHoldReason(conditional) };
  const launches = state.records.filter((r) => r.record.repo === repo.slug);
  const eligible = conditionalRecords(
    { launches, conditionalHolds: local.value },
    key,
  );
  if (eligible === null) return { why: "a pickup hold still applies" };
  const hold = pickupHold(
    key,
    eligible.filter((row) => !ctx.recoveredRedRuns?.has(row.record.id)),
    issue.updatedAt,
    undefined,
    issue.assignee?.name,
    issue.state.name,
  );
  if (hold.kind !== "none") return { why: hold.why };
  let sessions: SessionsReport;
  try {
    sessions = await ctx.sessions();
  } catch (error) {
    return { why: `the runtime cannot be read again: ${failureText(error)}` };
  }
  const held = holding(sessions, joinedTo(state, repo, key));
  if (held.kind === "unknown") return { why: held.reason };
  if (held.kind === "running")
    return {
      why: `a session started for it since the plan read it: ${held.workspaces.map((w) => w.path).join(", ")}`,
    };
  return { issue };
}

/** The item's workspace: the one already joined to it, else a new one on its branch. */
async function workspaceFor(
  state: ApplyState,
  repo: RepoTarget,
  ctx: PickupContext,
  issue: PoolIssue,
  named: Dispatched,
): Promise<Opened> {
  const sessions = await ctx.sessions().catch(() => null);
  const joined = sessions?.ok
    ? sessions.workspaces.find(joinedTo(state, repo, issue.identifier))
    : undefined;
  if (joined !== undefined)
    return {
      workspace: { id: joined.id, path: joined.path, branch: joined.branch },
    };
  const branch = renderBranchName(
    ctx.branchPattern,
    ctx.keys.toBranch(issue.identifier),
    issue.title,
  );
  const opened = await openWithinBudget(state, repo, {
    item: issue.identifier,
    branch,
    tracker: ctx.tracker.adapter,
    dispatched: named,
  });
  // The first drive is armed only for the branch the record names.
  return "workspace" in opened
    ? { ...opened, workspace: { branch, ...opened.workspace } }
    : opened;
}

/** The machine file's startup-failure threshold, carried on the record when set. */
function startupThresholdField(machine: ApplyState["machine"]): {
  startupFailureThreshold?: number;
} {
  const threshold = machine.failures?.startupThreshold;
  return threshold === undefined ? {} : { startupFailureThreshold: threshold };
}

/** Resolve the batch pass's stage or the anchor's implementer within the tick deadline. */
async function pickupLaunchRoute(
  state: ApplyState,
  issue: PoolIssue,
  workspace: string,
  account: Parameters<typeof pickupRoute>[3],
  batchConfig: Record<string, unknown> | undefined,
): Promise<
  | (PickupRoute & {
      recordFields: Pick<LaunchRecord, "batchStageRoute" | "routeAgent">;
    })
  | string
> {
  const before = outOfTime(state);
  if (before !== null) return before;
  const stage = stageModel(
    batchConfig,
    account.vendor,
    "work_batch",
    "standard",
  );
  if (!stage.ok) return stage.failure.reason;
  if (stage.value !== null) {
    return (
      outOfTime(state) ?? {
        agent: null,
        model: stage.value,
        effort: null,
        detail: `work_batch configured model: ${stage.value}`,
        recordFields: { batchStageRoute: true },
      }
    );
  }
  const itemRoute = await pickupRoute(
    issue,
    workspace,
    Math.ceil(state.machine.runtimeTimeoutMs / 1000),
    account,
  );
  const recordFields =
    itemRoute.agent === null ? {} : { routeAgent: itemRoute.agent };
  return outOfTime(state) ?? { ...itemRoute, recordFields };
}

/** The tier a pickup, or its batch, is admitted under, from its fresh reads. */
function tierDeriver(repo: RepoTarget, ctx: PickupContext, batched: boolean) {
  const tiers =
    ctx.tiers ??
    tierReader({
      values: ctx.values,
      root: repo.path,
      defaultBranch: repo.defaultBranch,
    });
  return (issue: PoolIssue, members: PoolIssue[]) =>
    batched && members.length > 0 ? tiers.batch(members) : tiers.tier(issue);
}

/** `admitAccount` for a pickup of `verdict`'s tier; a wait names why an unread rule made it `complex`. */
async function admitForTier(
  state: ApplyState,
  repo: RepoTarget,
  action: Action,
  { tier, why }: TierVerdict,
  deadline: number,
) {
  const admitted = await admitAccount(
    state,
    repo.slug,
    { ...action, tier },
    deadline,
  );
  if (!("outcome" in admitted) || why === null) return admitted;
  const detail = `${admitted.outcome.detail}; taken as complex: ${why}`;
  return { outcome: { ...admitted.outcome, detail } };
}

/** One planned pickup, through its fresh reads, admission, workspace and launch. */
async function launchOne(
  state: ApplyState,
  repo: RepoTarget,
  action: Action,
  ctx: PickupContext,
): Promise<LaunchOutcome> {
  const late = outOfTime(state);
  if (late !== null) return waits(action, late);
  const batchRead = batchItemsOf(action.evidence.batchItems);
  if (!batchRead.ok) return waits(action, batchRead.failure.reason);
  const batch = batchRead.value;
  const chain = ancestorsOf(action.evidence.ancestors);
  if (!chain.ok) return waits(action, chain.failure.reason);
  // A launch the host would hold anyway spends no tracker read.
  const local = localHold(state, repo.slug, action, deadlineSec(ctx));
  if (local !== null) return local;
  const served = servedEvidence(action, chain.value);
  // The batch target's priority is read first: its expedition is what lifts
  // the red-base hold for every member's fresh checks.
  const before = await changed(state, repo, ctx, action.target, served);
  if ("why" in before) return waits(action, before.why);
  const checkBatch = async (): Promise<
    { issues: PoolIssue[] } | { why: string }
  > => {
    const issues: PoolIssue[] = [];
    for (const member of batch ?? []) {
      const fresh = await changed(state, repo, ctx, member.key, {
        servedPerson: member.person,
        ...(member.ancestor === undefined
          ? {}
          : { ancestorEpic: member.ancestor }),
        redBasePriority: before.issue.priority,
      });
      if ("why" in fresh) return { why: `${member.key}: ${fresh.why}` };
      issues.push(fresh.issue);
    }
    return { issues };
  };
  const beforeBatch = await checkBatch();
  if ("why" in beforeBatch) return waits(action, beforeBatch.why);
  const tierOf = tierDeriver(repo, ctx, batch !== undefined);
  const admitted = await admitForTier(
    state,
    repo,
    action,
    await tierOf(before.issue, beforeBatch.issues),
    deadlineSec(ctx),
  );
  if ("outcome" in admitted) return admitted.outcome;
  const slots = admitted.slots;
  const id = newRecordId();
  const named = dispatched("pickup", action.target, id);
  // Every member of the batch is reserved: the hub keys each pickup grant
  // to one item, so a second host cannot take a member of this batch.
  const claimed = await claimedThenOpened(
    ctx,
    action,
    id,
    reservedItems(action, batch),
    slots,
    () =>
      openedFor(
        state,
        action,
        slots,
        workspaceFor(state, repo, ctx, before.issue, named),
      ),
  );
  const opened = claimed.opened;
  if ("outcome" in opened) return opened.outcome;
  const { workspace } = opened;
  // A wait after the open still names the checkout it detached, and the
  // reservation is released: nothing was launched under it.
  const waitsAfterOpen = async (why: string) => {
    await claimed.release();
    return leftBehind(waits(action, why, slots.account.name), opened.detached);
  };
  const busy = await leftBehindBusy(
    state,
    repo,
    ctx,
    action.target,
    workspace.path,
  );
  if (busy !== null) return waitsAfterOpen(busy);
  const after = await changed(state, repo, ctx, action.target, served);
  if ("why" in after) return waitsAfterOpen(after.why);
  const afterBatch = await checkBatch();
  if ("why" in afterBatch) return waitsAfterOpen(afterBatch.why);
  const { tier: afterTier } = await tierOf(after.issue, afterBatch.issues);
  const tierBlock = tierRefusal(slots.account, afterTier);
  if (tierBlock !== null)
    return waitsAfterOpen(
      `${slots.account.name} (${tierBlock}) after the item changed while the workspace opened`,
    );
  const vendor = admittedVendor(slots.account);
  const route = await pickupLaunchRoute(
    state,
    after.issue,
    workspace.path,
    { vendor, configDir: slots.account.configDir },
    batch === undefined ? undefined : ctx.values,
  );
  if (typeof route === "string") return waitsAfterOpen(route);
  const record: LaunchRecord = {
    version: 1,
    id,
    token: newToken(),
    action: "pickup",
    repo: repo.slug,
    repoPath: repo.path,
    pr: null,
    item: action.target,
    account: slots.account.name,
    vendor,
    configDir: slots.account.configDir,
    wallBackoffMs: state.machine.wallBackoffMs,
    ...startupThresholdField(state.machine),
    passTimeoutSec: deadlineSec(ctx),
    ...codexLaunchFields(state.codexOptIn),
    headless: true,
    ...served,
    expeditedPickup: expeditedPickup(ctx.section, after.issue.priority),
    ...batchRecordFields(batch, ctx.section),
    ...route.recordFields,
    replaces: null,
    facts: `state ${after.issue.state.name}, assignee ${after.issue.assignee?.name ?? "nobody"}`,
    ...changedAtField(after.issue.updatedAt),
    createdAt: currentIso(),
    workspace,
    attempts: [],
    agentId: null,
    model: route.model,
    effort: route.effort,
    tier: afterTier,
    released: false,
    command: null,
    marker: null,
    sessionId: sessionIdFor(vendor),
    mark: named.mark,
  };
  const launched = headless(
    await startWithAnswer(state, record, batch, slots),
    record,
  );
  return leftBehind(
    { ...launched, detail: `${launched.detail}; ${route.detail}` },
    opened.detached,
  );
}

/**
 * Start `record` with the answer its pickup is handed: its target's own,
 * else a continuation naming its target or, for a batch, one of its
 * `members`. A launch that did not start hands that answer back to the
 * next one. `start` is the launch itself.
 */
export async function startWithAnswer(
  state: ApplyState,
  record: LaunchRecord,
  batch: readonly { key: string }[] | undefined,
  slots: Parameters<typeof startRecord>[2],
  start: typeof startRecord = startRecord,
): Promise<LaunchOutcome> {
  const members = batch?.map((m) => m.key) ?? [];
  Object.assign(
    record,
    carried(record.repo, record.item ?? "", record.id, state.root, members),
  );
  const started = await start(state, record, slots);
  if (started.outcome !== "launched" && started.outcome !== "retried")
    returnCarried(record.id, state.root);
  return started;
}

/** The optional served-item facts which a pickup preserves in its launch record. */
export function servedEvidence(
  action: Action,
  ancestors: string[] | undefined,
): {
  pooled?: boolean;
  servedPerson?: string;
  ancestorEpic?: string;
  factoryAncestor?: string;
  ancestors?: string[];
  blockingFor?: string;
} {
  const { ancestorEpic, factoryAncestor, blockingFor, servedPerson, pooled } =
    action.evidence;
  return {
    ...(pooled === true ? { pooled: true } : {}),
    ...(typeof servedPerson === "string" ? { servedPerson } : {}),
    ...(typeof ancestorEpic === "string" ? { ancestorEpic } : {}),
    ...(typeof factoryAncestor === "string" ? { factoryAncestor } : {}),
    ...(ancestors === undefined ? {} : { ancestors }),
    ...(typeof blockingFor === "string" ? { blockingFor } : {}),
  };
}

/** The pickup's own deadline, in whole seconds. */
function deadlineSec(ctx: PickupContext): number {
  return Math.ceil(ctx.section.pickupDeadlineMs / 1000);
}

/** A launch's outcome, saying what started: a headless pass, and the account and directory it is bound to. */
function headless(outcome: LaunchOutcome, record: LaunchRecord): LaunchOutcome {
  const started =
    outcome.outcome === "launched" || outcome.outcome === "retried";
  if (!started || record.headless !== true) return outcome;
  return {
    ...outcome,
    detail: `a headless do-item pass bound to account ${record.account} (${record.configDir}) under its ${record.passTimeoutSec}s deadline: ${outcome.detail}`,
  };
}

/**
 * Why a pending pickup must not be replayed: another record holds the item,
 * or a session other than the one in the record's own workspace has joined
 * it. `null` when nothing competes.
 */
async function competing(
  state: ApplyState,
  repo: RepoTarget,
  ctx: PickupContext,
  record: LaunchRecord,
): Promise<string | null> {
  const item = record.item as string;
  const other = holdingRecords(
    item,
    state.records.filter((r) => r.record.repo === repo.slug),
  ).find((r) => r.record.id !== record.id);
  if (other !== undefined)
    return `launch record ${other.record.id} also holds the item`;
  let sessions: SessionsReport;
  try {
    sessions = await ctx.sessions();
  } catch (error) {
    return `the runtime cannot be read again: ${failureText(error)}`;
  }
  const joined = joinedTo(state, repo, item);
  const held = holding(sessions, joined);
  if (held.kind === "unknown") return held.reason;
  // An agent the runtime reports holds the item, but a terminal it cannot
  // report beside it may be a rival's: the replay waits for that too.
  const unread = sessions.ok
    ? sessions.workspaces.find((w) => joined(w) && w.unverifiableTerminals > 0)
    : undefined;
  if (unread !== undefined)
    return `workspace ${unread.path} has ${unread.unverifiableTerminals} terminal(s) whose agents the runtime cannot report${unread.unverifiableReason === undefined ? "" : `: ${unread.unverifiableReason}`}`;
  const own = record.workspace?.id;
  const rivals =
    held.kind === "running" ? held.workspaces.filter((w) => w.id !== own) : [];
  return rivals.length === 0
    ? null
    : `a session started for it elsewhere since: ${rivals.map((w) => w.path).join(", ")}`;
}

/** What holds a pending pickup whose item was read again: the read's own refusal, its missing priority, a competitor or the account. */
async function freshBlock(
  state: ApplyState,
  repo: RepoTarget,
  ctx: PickupContext,
  record: Parameters<typeof competing>[3],
  fresh: Awaited<ReturnType<typeof freshPickup>>,
): Promise<string | ReplayBlock | null> {
  if (typeof fresh === "string") return fresh;
  return (
    pickupAdmission(ctx, fresh, record.item as string, record.blockingFor) ??
    (await competing(state, repo, ctx, record)) ??
    (await accountBlock(state, record))
  );
}

/** Retry, once and under its own key, each pending pickup of `repo` whose launch got no answer. */
async function retryPending(
  state: ApplyState,
  repo: RepoTarget,
  report: RepoReport,
  ctx: PickupContext,
): Promise<void> {
  for (const record of replayable(state, repo.slug, ["pickup"])) {
    if (record.stewardResume !== undefined || record.relaunchOf !== undefined)
      continue;
    const item = record.item as string;
    const unauthorized = servedAuthorization(state, ctx, record, item);
    const fresh =
      record.servedPerson === undefined
        ? await freshPickup(
            ctx.tracker,
            ctx.section,
            item,
            ctx.servedPolicy,
            record.pooled,
            record.factoryAncestor,
          )
        : await freshServedPickup(
            ctx.tracker,
            item,
            record.servedPerson,
            record.ancestorEpic,
            ctx.servedPolicy,
            record.blockingFor,
          );
    const batchBlock = await pendingBatchBlock(
      state,
      repo,
      ctx,
      record,
      typeof fresh === "string" ? undefined : fresh.priority,
    );
    const blocked =
      ctx.serialUndecided ??
      unauthorized ??
      batchBlock ??
      (await freshBlock(state, repo, ctx, record, fresh));
    const action = { target: item, stage: "pickup" } as Action;
    report.launches.push(
      headless(await replay(state, record, action, blocked), record),
    );
  }
}

/**
 * The order this tick launches `wanted` in. A served or pooled queue is ranked
 * (assigned before pool, then the queue's own order), and under the host's
 * `priorities.enforce` the priorities ranking set the order; both launch as
 * given. Only the unranked factory pickups rotate.
 */
export function pickupSequence(
  state: ApplyState,
  report: Partial<Pick<RepoReport, "priorities">>,
  wanted: Action[],
): Action[] {
  const ordered =
    report.priorities !== undefined &&
    "enforced" in report.priorities &&
    report.priorities.enforced !== undefined;
  return ordered ||
    wanted.some(
      (a) =>
        a.evidence.servedPerson !== undefined || a.evidence.pooled === true,
    )
    ? wanted
    : rotated(state, wanted, "targets");
}

/** Why the tracker no longer confirms the failed pickup's current claim. */
export async function retryClaimChanged(
  state: ApplyState,
  ctx: PickupContext,
  key: string,
  served: string | undefined,
): Promise<string | null> {
  const claimant = served ?? ctx.section.identity;
  if (claimant === null) return "the factory identity is no longer set";
  const left = timeLeftMs(state);
  if (left !== null && left <= 0)
    return "the tick deadline expired before the current claim could be checked";
  const signal =
    left === null ? undefined : AbortSignal.timeout(Math.max(1, left));
  try {
    const [item, holders, claimantUser] = await Promise.all([
      ctx.tracker.poolIssue(key, signal),
      ctx.tracker.assignees(key, signal),
      ctx.tracker.user(claimant, signal),
    ]);
    const active = ctx.tracker.stateName(
      "in_progress",
      item?.nativeType ?? null,
    );
    if (
      item !== null &&
      item.state.name.trim().toLowerCase() === active?.trim().toLowerCase() &&
      holders.length === 1 &&
      holders[0]?.id === claimantUser.id
    )
      return null;
    return "the tracker no longer shows the pickup's claimant actively working the item";
  } catch (error) {
    return `the current claim could not be checked: ${failureText(error)}`;
  }
}

/** The items a pickup reserves: its own target and each batch member's. */
function reservedItems(
  action: Action,
  batch: readonly { key: string }[] | undefined,
): string[] {
  return batch === undefined
    ? [action.target]
    : [action.target, ...batch.map((member) => member.key)];
}

/**
 * The pickup's workspace, opened once the hub claims on its items' work
 * keys hold (`ctx.claimPickup`, for a repository more than one host
 * dispatches); another host's claim makes the launch wait, before anything
 * is opened, and the reservation is released when nothing is launched.
 */
async function claimedThenOpened(
  ctx: PickupContext,
  action: Action,
  id: string,
  items: readonly string[],
  slots: Parameters<typeof openedFor>[2],
  open: () => ReturnType<typeof openedFor>,
): Promise<{
  opened: Awaited<ReturnType<typeof openedFor>>;
  release: () => Promise<void>;
}> {
  const none = async () => undefined;
  if (ctx.claimPickup === undefined)
    return { opened: await open(), release: none };
  const held = await ctx.claimPickup(items, id);
  if (held.wait !== null)
    return {
      opened: { outcome: waits(action, held.wait, slots.account.name) },
      release: none,
    };
  const opened = await open();
  // Nothing was launched under the claim: release it before the wait.
  if ("outcome" in opened) {
    await held.release();
    return { opened, release: none };
  }
  return { opened, release: held.release };
}

/** `--apply` for one repository's pickups. */
export async function applyPickups(
  state: ApplyState,
  repo: RepoTarget,
  report: RepoReport,
  ctx: PickupContext,
): Promise<void> {
  ctx =
    report.redBase === undefined ? ctx : { ...ctx, redBase: report.redBase };
  ctx = {
    ...ctx,
    // A red-base pause can still admit expedited pickups. Their failed runs
    // established the pause, but must not become an apply-time pickup hold.
    recoveredRedRuns: new Set(
      keptRedBases(repo.slug)?.clusters.flatMap((base) =>
        base.runs.map((run) => run.id),
      ),
    ),
  };
  const wanted = report.actions.filter(
    (a) => a.stage === "pickup" && a.relaunch === undefined,
  );
  await retryPending(state, repo, report, ctx);
  await applyRelaunches(state, repo, report, {
    sessions: ctx.sessions,
    deadlineSec: deadlineSec(ctx),
    section: ctx.section,
    rerunsHeld: ctx.rerunsHeld ?? null,
    serialUndecided: ctx.serialUndecided ?? null,
    claimChanged: (key, served) => retryClaimChanged(state, ctx, key, served),
    linkedPrChanged: ctx.linkedPrChanged,
    serves:
      state.machine.serve
        ?.map(
          (person) =>
            person.tracker[ctx.tracker.adapter as "github" | "linear" | "jira"],
        )
        .filter((person): person is string => person !== undefined) ?? [],
  });
  const ranked = inHostPlace(
    state.hostTurn,
    report.path,
    pickupSequence(state, report, wanted),
  );
  const launch = async (action: Action) => {
    await state.hostTurn?.wait(report.path, action.target);
    const outcome = await launchOne(state, repo, action, ctx);
    report.launches.push(outcome);
    return outcome;
  };
  if (ctx.admit !== undefined) await ctx.admit(ranked, launch);
  else for (const action of ranked) await launch(action);
}

export function servedAuthorization(
  state: ApplyState,
  ctx: PickupContext,
  record: LaunchRecord,
  item: string,
): string | null {
  const members =
    record.batchItems ??
    (record.servedPerson === undefined
      ? []
      : [{ key: item, person: record.servedPerson }]);
  const removed = members.find(
    (m) =>
      !(state.machine.serve ?? []).some(
        (p) =>
          p.tracker[ctx.tracker.adapter as "github" | "linear" | "jira"] ===
          m.person,
      ),
  );
  return removed === undefined
    ? null
    : `${removed.person} is no longer served by this host`;
}

export async function pendingBatchBlock(
  state: ApplyState,
  repo: RepoTarget,
  ctx: PickupContext,
  record: LaunchRecord,
  targetPriority?: number,
): Promise<string | null> {
  let batchBlock: string | null = null;
  for (const member of record.batchItems ?? []) {
    const check = await freshServedPickup(
      ctx.tracker,
      member.key,
      member.person,
      member.ancestor,
      ctx.servedPolicy,
    );
    const unranked =
      typeof check === "string"
        ? null
        : pickupAdmission(ctx, check, member.key, undefined, targetPriority);
    batchBlock =
      typeof check === "string"
        ? `${member.key}: ${check}`
        : unranked !== null
          ? `${member.key}: ${unranked}`
          : await competing(state, repo, ctx, { ...record, item: member.key });
    if (batchBlock !== null) break;
  }
  return batchBlock;
}
