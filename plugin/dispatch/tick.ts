/**
 * One tick, in two phases. The observe phase opens every repository first,
 * reads shared tracker queues, then derives every repository's work at once
 * (the dispatch section from the default branch, the tracker, the forge's
 * pull requests and their drive ledgers, the runtime's sessions), each
 * repository under its observe lock and every read through one bounded pool
 * (lib/pool.ts). Its reads of the forge and the tracker go through the
 * tick's world view (lib/world-view.ts), which a caller of `runTick` can
 * supply (`TickOptions.world`) and which otherwise reads them directly;
 * this host's launch records, the machine view, are read beside it and
 * never written into a fact it returned. The act phase, under the act lock, then takes the
 * repositories one at a time in this tick's rotated order: plan wanted minus
 * running, report, and with `--apply` launch; then the tick writes its
 * receipt. Once every lock is given up, an applying tick refreshes the
 * conflict rates of one repository it launches pickups for whose refresh is
 * due, each at most once a day and under a deadline
 * (lib/conflict-rates-refresh.ts), so a slow replay delays no launch and
 * holds the next tick back by one refresh at most. Without `--apply` a tick starts nothing: it reports what it
 * would start, and why. With it, the re-arms and takeovers a repository's
 * machine-file entry enables are launched within each account's cap
 * (actions/drive.ts), its follow-ups as headless passes the same way
 * (actions/followup.ts) and its pickups as `do-item` passes
 * (actions/pickup.ts), its nudges are sent once per
 * waiting episode (actions/steer.ts), and its notifications are sent once
 * per cause (actions/notify.ts); everything else is still reported.
 *
 * The locks (receipts.ts) are taken in one order: each repository's observe
 * lock first, waited for only within `TickOptions.observeLockWaitMs` (the
 * timer's sweep waits; a repository another tick still holds after it is
 * left to that tick, and said on the receipt), then the act lock (`tick.lock`, the file
 * every earlier version took for its whole tick), waited for within
 * `ACT_LOCK_WAIT_MS`, and given up around each slow open and launch call
 * (lib/act-yield.ts, lib/tick-act-lock.ts). A repository's observe locks are
 * kept until its own launches and close are done, so a wake-up acts on its
 * repository while a sweep acts on others. Whatever acting depends on is read
 * again under the act lock: the launch records, from which the apply state
 * (slots, the opens' allowance, the account turn, the rotation cursor and
 * the deadline) is built, and each target just before its launch.
 *
 * Each repository's turn is its own module's (lib/tick-repo.ts), in
 * phases: observe (lib/tick-observe.ts), then, in the act phase, plan
 * (lib/tick-plan.ts), the outcome log (lib/tick-settle.ts), act
 * (lib/tick-apply.ts) and the label projection (lib/tick-labels.ts). The
 * observe phases share what the tick reads once (lib/tick-reads.ts): each
 * pull request's comment listing, the forge's login, the runtime's
 * host-wide listings, and the forge's budget, read as the tick starts; the
 * reads just before a launch never come from them. While that budget is
 * low, the optional reads (thread samples, serialization's reads) are
 * skipped, and the receipt says so.
 *
 * Control runs in every tick, `--apply` or not: before the plan, each
 * running drive's unresolved threads are recorded at its ledger's round
 * and each waiting interactive session's wall is read (expectations.ts,
 * session-walls.ts), so the plan can report the stages that drift and the
 * sessions a nudge is due for; after it, each launch record that ended gets
 * its row in the outcome log (log.ts, log-ended.ts), in the transaction that
 * writes its end, before any expired record is removed. Every record the
 * tick keeps is a row of the state database (lib/state.ts); at the end of
 * the tick the outcome log's new rows are copied into its month files
 * (lib/log-export.ts), and, after every launch, each class that recurs is
 * recorded as a reflection finding where reflection is on
 * (lib/reflection-route.ts).
 *
 * Where a repository turns dispatch labels on (lib/labels.ts), the open
 * pull requests are listed with their labels, a person's `hold` keeps
 * every stage off a pull request and `drive` asks for an arm, and, last,
 * each managed pull request's state label is set from its ledger
 * (lib/actions/labels.ts). With them off, no label is read or written.
 *
 * What fails in a row is counted in the failure ledger (lib/failures.ts),
 * with `--apply` and a machine file: each label write, notice, nudge, claim
 * end and marker answer the act phase attempts, each repository's turn and
 * the tick as a whole, the last two once the exit is decided
 * (lib/tick-settle.ts). An action that keeps failing backs off, reported as
 * waiting until its next try, and a row past `failures.notify_after` is
 * notified to a person (lib/failure-notices.ts). What is wanted is still
 * derived every tick: a row only remembers failures, and goes when its
 * action succeeds or leaves the plan.
 *
 * Another host may dispatch the same repository: every host's launch claims
 * and their ends are read beside this host's records, and with `--apply`
 * this host claims its own launches there and writes their ends
 * (lib/shared-launches.ts, lib/tick-shared.ts). Only the host that owns the
 * repository (`owner` in the machine file) notifies, writes the labels and
 * the history rows of what it did not launch.
 */
import {
  DEFAULT_DISPATCHER_SHARE,
  setDispatcherShare,
} from "../shared/outbound/budget.ts";
import { ledgerReport, withCaller } from "../shared/outbound/ledger.ts";
import { ledgerFindings, systemSpending } from "./lib/outbound-report.ts";
import { accountsReport } from "./lib/account-report.ts";
import { hostCodexOptIn } from "./lib/accounts.ts";
import { defectOf, logDefect } from "./lib/defect.ts";
import { applyInTurns } from "./lib/apply-order.ts";
import { hostTurns } from "./lib/host-order.ts";
import { beginHubTick } from "./lib/hub-tick.ts";
import { hubServed } from "./lib/hub-world.ts";
import { tickWorld, worldOf } from "./lib/world-view.ts";
import {
  type ActedRepository,
  refreshEligible,
} from "./lib/conflict-rates-refresh.ts";
import { settleFollowups } from "./lib/followup-outcomes.ts";
import { type ReadRecord, readLaunches } from "./lib/launches.ts";
import type { MachineConfig } from "./lib/machine-config.ts";
import { PhaseTimer } from "./lib/phase-timer.ts";
import { dropRepeatedItemNeeds } from "./lib/sources/served-repo.ts";
import { dropRepeatedScopeFailures } from "./lib/sources/scope-failures.ts";
import { processRuntime } from "./lib/runtime/process.ts";
import { orcaRuntime } from "./lib/runtime/orca.ts";
import { withRescueComments } from "./lib/runtime/rescue-comment.ts";
import type { SessionRuntime } from "./lib/runtime/port.ts";
import { readActInputs } from "./lib/tick-act-inputs.ts";
import { signInFallbackReport } from "./lib/actions/account-sign-in.ts";
import { retireStaleWeightsRecords } from "./lib/actions/notify.ts";
import { standingWeightsKeys } from "./lib/failure-notices.ts";
import { retireSharedAccountNotices } from "./lib/shared-account-needs.ts";
import { applyState } from "./lib/tick-apply.ts";
import { copyAppliedLoad, loadReport } from "./lib/load.ts";
import { readTickLoad } from "./lib/tick-load.ts";
import {
  allRecords,
  hostInputs,
  readHostInputs,
  deadlineOf,
  type TickContext,
  type TickOptions,
} from "./lib/tick-context.ts";
import { boundAt, heldTo } from "./lib/sources/bounded.ts";
import {
  REPOSITORY_LOCK_PREFIX,
  releaseRepositoryLocks,
  waitForLock,
} from "./lib/tick-locks.ts";
import { copyLog, recordTickHealth, writeTickLine } from "./lib/tick-line.ts";
import { actLocks, waitForActLock } from "./lib/tick-act-lock.ts";
import { rerunsHeld } from "./lib/rerun-gate.ts";
import { fillBudgets, tickReads } from "./lib/tick-reads.ts";
import {
  actTurn,
  defectReport,
  type Observed,
  openTurn,
  REOPEN,
  observeOpenedTurn,
  startTurn,
} from "./lib/tick-repo.ts";
import { noteBudget, routeReflection } from "./lib/tick-close.ts";
import { readRefused } from "./lib/tick-health.ts";
import { noCredentialExit, settleNoCredential } from "./lib/no-credential.ts";
import { tickReceiptOrigin, upgradeField } from "./lib/tick-starter.ts";
import { forgetMissingCredentials } from "../shared/outbound/missing-credential.ts";
import {
  finalizeTickFailure,
  settleFailures,
  settleOutcomes,
} from "./lib/tick-settle.ts";
import { launchedMeanwhile } from "./lib/tick-plan.ts";
import { planProjectedOverlap } from "./lib/overlap-plan.ts";
import { holdSerialPickups } from "./lib/serial-pickups.ts";
import { rankPriorities } from "./lib/tick-priorities.ts";
import { reviewAfterAct } from "./lib/progress-review-tick.ts";
import type { RepoReport } from "./lib/types.ts";
import type { ScheduledUpgrade } from "../runtime/upgrade-record.ts";
import { ExitError } from "../shared/cli.ts";
import { swallow } from "../shared/errors.ts";
import {
  heldSystems,
  holdUnanswered,
  stopHolding,
} from "../shared/outbound/hold.ts";
import { join } from "node:path";
import {
  type Lock,
  newRunId,
  pruneReceipts,
  stateRoot,
  type TickPhase,
  type TickReceipt,
  takeObserveLock,
  takeRepositoryLock,
  writeReceipt,
} from "./receipts.ts";
import { currentIso, currentMs, isoOf } from "../shared/time.ts";

export type { TickOptions } from "./lib/tick-context.ts";

export type TickResult =
  | { held: string }
  | { receipt: TickReceipt; path: string };

/** A lock this tick holds. */
type Held = Exclude<Lock, { heldBy: string }>;

/** How long the act phase waits for another tick's act lock: past it, the tick ends as one that found the lock held. */
const ACT_LOCK_WAIT_MS = 120_000;
/**
 * How long the timer's sweep waits for a repository another tick holds (a
 * woken tick, say) before leaving it to that tick: with wake-ups arriving
 * every minute or two, a sweep that never waited would skip the repository
 * on most of its ticks.
 */
export const SWEEP_OBSERVE_WAIT_MS = 120_000;

function defaultRuntime(machine: MachineConfig | null): SessionRuntime {
  if (machine?.runtime === "process")
    return withRescueComments(processRuntime(machine));
  return withRescueComments(
    machine === null ? orcaRuntime() : orcaRuntime(machine),
  );
}

/** A tick once it started: its receipt so far, the context its turns share, and, once the act phase began, why `--apply` was withheld. */
interface StartedTick {
  receipt: TickReceipt;
  context: TickContext;
  withheld: string | undefined;
  /** Whether settling the launch records' follow-up outcomes failed; each repository's turn settles its own again, and the close retries. */
  settleFailed: boolean;
  /** Retiring the stale weights notice records failed: the tick ran, but its exit says it did not run whole. */
  retireFailed: boolean;
}

/** Where the systems a tick held outlive it, for the next tick's probe (`shared/outbound/hold.ts`). */
const UNANSWERED_FILE = "unanswered.json";

/** Read this machine's launch records as the observe phase sees them, and the receipt the tick fills. */
async function startTick(
  options: TickOptions,
  runId: string,
): Promise<StartedTick> {
  // The deadline counts from here, so the startup read below spends it too.
  const startedMs = currentMs();
  const now =
    options.now === undefined
      ? Temporal.Now.instant()
      : options.now instanceof Date
        ? Temporal.Instant.from(options.now.toISOString())
        : options.now;
  const machine = options.machine ?? null;
  // The tick's own calls, to the trackers and the forge, keep to their share of each credential's budget.
  setDispatcherShare(machine?.outboundShare ?? DEFAULT_DISPATCHER_SHARE);
  // A system that does not answer is not asked again in this tick, and the next tick probes it once first.
  holdUnanswered(join(stateRoot(), UNANSWERED_FILE));
  // A tracker this run has no credential for is learnt again at its first call.
  forgetMissingCredentials();
  const runtime = options.runtime ?? defaultRuntime(machine);
  // One bound for every read the tick makes, from the launcher's deadline; none when no launcher bounds it.
  const bound = boundAt(deadlineOf(machine, startedMs));
  const read = await readLaunches();
  const receipt: TickReceipt = {
    version: 1,
    runId,
    startedAt: isoOf(now),
    finishedAt: isoOf(now),
    completed: false,
    apply: false,
    exitStatus: 0,
    ...tickReceiptOrigin(),
    unreadableLaunches: read.unreadable,
    repos: [],
  };
  const hub = await beginHubTick(machine, read.records, {
    apply: options.apply === true,
    ...(bound === undefined ? {} : { signal: bound.signal }),
  });
  const medium = machine?.sharedRecords;
  // An enrolled tick reads refs and files through its checkouts' clones.
  const reads = tickReads(runtime, options.poolSize, bound, !!hub, medium);
  const hubStatus = hub?.status();
  if (hubStatus !== undefined) receipt.hub = hubStatus;
  const context: TickContext = {
    ...(hub === undefined ? {} : { hub }),
    options,
    runtime,
    nowMs: now.epochMilliseconds,
    startedMs,
    ...(bound === undefined ? {} : { bound }),
    launches: read.records,
    ...readHostInputs(options),
    apply: null,
    lineInputs: new Map(),
    reflections: [],
    pending: [],
    reads,
    world: tickWorld(options, reads, bound, hubServed(hub, options.repos)),
    rerunsHeld: rerunsHeld(),
  };
  return {
    receipt,
    context,
    withheld: undefined,
    settleFailed: false,
    retireFailed: false,
  };
}

/** A repository's observation that was made, as opposed to one another tick held. */
type Settled = Exclude<Observed, { busy: string }>;

/** The observe phase's result: each repository's observation by path, and the repositories another tick holds. */
interface ObservedAll {
  observed: Map<string, Settled>;
  busy: Map<string, string>;
}

/**
 * Every repository observed at once, each under its observe lock, each
 * inside its boundary: a defect stops that repository's turn only. A
 * repository whose lock another tick holds is not read.
 */
async function observeAll(
  context: TickContext,
  locks: Map<string, Held>,
): Promise<ObservedAll> {
  const out: ObservedAll = { observed: new Map(), busy: new Map() };
  // The budget decides the optional reads: read once, while the first reads run.
  void context.reads.budget();
  // A repository named twice is read once.
  // Checkouts of one repository in this tick share the repository's lock: the first holds it.
  const claimed = new Set<string>();
  const acquiring = new Map<string, Promise<void>>();
  // Repositories whose lock was waited for: a checkout opened before the wait opens again.
  const waitedFor = new Set<string>();
  const prepared: Array<
    Extract<Awaited<ReturnType<typeof openTurn>>, { turn: unknown }>
  > = [];
  // Every configuration is awaited, taking its lock included, before tracker reads begin.
  await Promise.all(
    [...new Set(context.options.repos)].map(async (path) => {
      const turn = startTurn(path);
      // One wait allowance for the repository's turn, shared by both lock scopes.
      const deadline = currentMs() + (context.options.observeLockWaitMs ?? 0);
      const own: Held[] = [];
      const give = () => {
        for (const lock of own) lock.release();
        locks.delete(path);
      };
      try {
        const lock = await waitForLock(
          () => takeObserveLock(path),
          context,
          deadline,
        );
        if (lock === null) return;
        if ("heldBy" in lock) {
          out.busy.set(path, lock.heldBy);
          return;
        }
        own.push(lock);
        locks.set(path, {
          release: () => {
            for (const held of own) held.release();
          },
        });
        const observed = await openTurn(turn, context, async (slug) => {
          // A checkout of this repository still acquiring answers for the others: its lock is not reentrant.
          // A promise published meanwhile is awaited too: only a settled slug is decided on.
          let earlier = acquiring.get(slug);
          while (earlier !== undefined) {
            await earlier;
            earlier = acquiring.get(slug);
          }
          if (claimed.has(slug)) return waitedFor.has(slug) ? REOPEN : null;
          let settle: () => void = () => undefined;
          acquiring.set(
            slug,
            new Promise<void>((resolve) => {
              settle = resolve;
            }),
          );
          let waited = false;
          try {
            const repository = await waitForLock(
              () => takeRepositoryLock(slug),
              context,
              deadline,
              () => claimed.has(slug),
              () => {
                waited = true;
              },
            );
            // Another checkout of this repository took the lock while this one waited.
            if (repository === null) return null;
            if ("heldBy" in repository) return repository.heldBy;
            claimed.add(slug);
            // Sibling checkouts borrow this lock: the tick owns it, so one checkout giving up its turn never releases it.
            locks.set(`${REPOSITORY_LOCK_PREFIX}${slug}`, repository);
            // The holder may have acted during the wait: every checkout's open read of the repository is stale.
            return waited || waitedFor.has(slug) ? REOPEN : null;
          } finally {
            // A wait that gave up still let the holder act: a sibling acquiring afterwards opens again.
            if (waited) waitedFor.add(slug);
            acquiring.delete(slug);
            settle();
          }
        });
        if ("busy" in observed) {
          out.busy.set(path, observed.busy);
          give();
        } else if ("turn" in observed) prepared.push(observed);
        else out.observed.set(path, observed);
      } catch (error) {
        out.observed.set(path, { report: defectReport(turn, error) });
      }
    }),
  );
  try {
    await heldTo(
      () =>
        worldOf(context).gatherQueues(
          prepared.map(({ opened }) => opened),
          context,
        ),
      context.bound,
    );
  } catch (error) {
    // A view that never answered at the tick's deadline leaves each repository to read its own queues.
    if (context.bound?.signal.aborted !== true) throw error;
  }
  await Promise.all(
    prepared.map(async (opened) => {
      try {
        const observed = await observeOpenedTurn(opened, context);
        if (!("busy" in observed)) out.observed.set(opened.turn.path, observed);
      } catch (error) {
        out.observed.set(opened.turn.path, {
          report: defectReport(opened.turn, error),
        });
      }
    }),
  );
  return out;
}

/**
 * The act phase's start, under the act lock: this machine's launch records
 * read again, their follow-up outcomes settled, and the apply state built
 * from them, its deadline counted from the start of the invocation.
 */
async function startAct(started: StartedTick): Promise<void> {
  const { receipt, context } = started;
  const { options, runtime } = context;
  const read = await readLaunches();
  // A launch record the startup read did not hold was made by a tick that acted meanwhile, one of an
  // earlier version perhaps, which takes no observe lock: the free act lock does not say it did not.
  if (launchedMeanwhile(context.launches, read.records))
    context.actWaited = true;
  // An ended follow-up's outcome is written before its record can expire.
  try {
    settleFollowups(read.records);
  } catch (error) {
    // A failed write must not stop every repository's turn; the turns settle their own records again.
    started.settleFailed = true;
    receipt.defect = defectOf("start", error);
    logDefect("the follow-up outcomes", receipt.defect, error);
  }
  // Read again under the lock, so retirement, planning and admission share one reading of the host.
  await readActInputs(context, receipt);
  const attempt = applyState(
    options,
    runtime,
    read.records,
    context.nowMs,
    read.unreadable,
    context.startedMs,
    context.weights,
    context.drivers,
  );
  // `--apply` with a machine file that was then withheld says why.
  started.withheld =
    attempt !== null && "withheld" in attempt ? attempt.withheld : undefined;
  const apply = attempt !== null && "tick" in attempt ? attempt : null;
  context.launches = read.records;
  context.apply = apply;
  receipt.apply = apply !== null;
  // Host-local weights notice records are retired once per apply tick, whichever repositories notify.
  if (apply !== null) {
    try {
      retireStaleWeightsRecords(
        standingWeightsKeys(context.weights, options.machine),
        stateRoot(),
      );
      retireSharedAccountNotices(options.machine, context.nowMs, stateRoot());
    } catch (error) {
      started.retireFailed = true;
      receipt.defect = defectOf("start", error);
      logDefect("the weights notice records", receipt.defect, error);
    }
  }
  if (started.withheld !== undefined) receipt.applyWithheld = started.withheld;
  Object.assign(
    receipt,
    accountsReport(options.machine ?? null, {
      records: read.records,
      nowMs: context.nowMs,
      ...hostInputs(context),
      ...(apply ?? {}),
    }),
  );
  receipt.unreadableLaunches = read.unreadable;
  await readLoadUnderAct(started, read.records);
}

/**
 * The host's gauges, read once under the act lock so two ticks never spend
 * the same headroom; an `--apply` tick's launches are admitted against
 * them. A reading that fails leaves admission to the accounts, and says so.
 */
async function readLoadUnderAct(
  started: StartedTick,
  records: ReadRecord[],
): Promise<void> {
  const { receipt, context } = started;
  const machine = context.options.machine ?? null;
  if (machine === null) return;
  const { apply } = context;
  const load = readTickLoad({
    machine,
    records,
    ...(apply === null ? {} : { table: apply.table }),
    budget: await context.reads.budget(),
    codexOptIn: apply?.codexOptIn ?? hostCodexOptIn(),
    nowMs: context.nowMs,
    sample: apply !== null,
    ...hostInputs(context),
  });
  if (!load.ok) {
    receipt.loadUnread = load.failure.reason;
    return;
  }
  if (apply !== null) apply.load = load.value;
  receipt.load = loadReport(load.value);
}

/**
 * The act phase: each observed repository's act part, in this tick's
 * rotated order, inside its boundary; a repository's observe lock is given
 * up once its act part is done.
 */
async function actAll(
  started: StartedTick,
  observe: ObservedAll,
  locks: Map<string, Held>,
  act: ReturnType<typeof actLocks>,
): Promise<void> {
  await startAct(started);
  await act.attach(started.context);
  const { receipt, context } = started;
  const { apply, options } = context;
  const order = options.repos;
  const acted: string[] = [];
  const reports = [...new Set(order)].flatMap((path) => {
    const observed = observe.observed.get(path);
    if (observed === undefined) return [];
    return ["report" in observed ? observed.report : observed.opened.report];
  });
  dropRepeatedScopeFailures(reports);
  dropRepeatedItemNeeds(reports);
  for (const path of new Set(order)) {
    const observed = observe.observed.get(path);
    if (observed === undefined) continue;
    receipt.repos.push(await boundedAct(observed, context));
    acted.push(path);
  }
  // The host's lane epochs read every owned repository's ready lanes at once.
  // A tick that did not see every owned repository cannot say a lane has no ready work.
  // Only a repository this host owns is prepared, so only those are counted.
  const asked = new Set(order);
  const owned = (options.machine?.repositories ?? []).filter((r) => r.owner);
  // A listed repository this host does not own is requested but never prepared for priorities.
  const notOwned = new Set(
    (options.machine?.repositories ?? [])
      .filter((r) => !r.owner)
      .map((r) => r.path),
  );
  // Coverage is by identity: an unlisted repository is prepared too, and must not stand in for an owned one that failed.
  const preparedPaths = new Set(
    (context.priorities ?? []).map((p) => p.report.path),
  );
  // Without a machine file there is no inventory of what the host owns, so no tick can vouch for host-wide coverage.
  const complete =
    observe.busy.size === 0 &&
    options.machine != null &&
    owned.every((r) => asked.has(r.path) && preparedPaths.has(r.path)) &&
    [...asked].every((path) => notOwned.has(path) || preparedPaths.has(path));
  const host = rankPriorities(
    context.priorities ?? [],
    context.nowMs,
    complete,
    options.machine?.priorities?.enforce === true,
  );
  // Apply declared holds after ranking; the pickup stage then orders remaining attempts by overlap.
  for (const { observation } of context.overlaps ?? []) {
    holdSerialPickups(observation, allRecords(context), context.nowMs);
    await planProjectedOverlap(context, observation);
  }
  // The launches wait until every repository is gathered, so none holds the tick's time against another's.
  // A repository's observe locks are kept until its own launches and close are done.
  await act.launch(context, acted, () =>
    applyInTurns(context.pending, apply?.tick ?? 0, hostTurns(host, apply)),
  );
  for (const path of acted) {
    locks.get(path)?.release();
    locks.delete(path);
  }
  releaseRepositoryLocks(locks);
  // In the order the repositories were named, not the order their reads finished.
  const busy = [...new Set(order)].flatMap((path) => {
    const heldBy = observe.busy.get(path);
    return heldBy === undefined ? [] : [{ path, heldBy }];
  });
  if (busy.length > 0) receipt.busy = busy;
}

/** One repository's act part inside the per-repository boundary. */
async function boundedAct(
  observed: Settled,
  context: TickContext,
): Promise<RepoReport> {
  if ("report" in observed) return observed.report;
  try {
    return await actTurn(observed, context);
  } catch (error) {
    return defectReport(observed.turn, error);
  }
}

/** The closing steps: the records of repositories not read settled, the outcome log copied, the exit decided, the line written. */
async function closeTick(
  started: StartedTick,
  timer: PhaseTimer<TickPhase>,
): Promise<void> {
  const { receipt, context, withheld, settleFailed, retireFailed } = started;
  const machine = context.options.machine ?? null;
  // A tracker the tick had no credential for is named once, not as each repository's failure.
  settleNoCredential(receipt);
  // Settle again before anything expires: a record whose outcome is still unwritten is kept.
  let unsettled = settleFailed;
  if (unsettled) {
    try {
      settleFollowups(allRecords(context));
      unsettled = false;
    } catch (error) {
      logDefect("the follow-up outcomes", defectOf("close", error), error);
    }
  }
  const failed = await settleOutcomes(
    receipt,
    context,
    machine?.receiptsDays,
    unsettled,
  );
  const copied = copyLog(receipt);
  await fillBudgets(context.reads);
  await noteBudget(receipt, context);
  await routeReflection(receipt, context);
  const allRefused =
    receipt.repos.length > 0 && receipt.repos.every(readRefused);
  // Anything else that failed keeps its exit; with nothing else, a missing tracker credential has its class's.
  const otherExit =
    failed || !copied || settleFailed || retireFailed || withheld !== undefined
      ? 1
      : noCredentialExit(receipt);
  const allRefusedExit = otherExit === null && allRefused;
  receipt.exitStatus = otherExit ?? (allRefusedExit ? 1 : 0);
  Object.assign(receipt, signInFallbackReport(context.apply?.signInChecks));
  const held = [...heldSystems()].map(([system, f]) => ({
    system,
    class: f.code,
    reason: f.reason,
  }));
  if (held.length > 0) receipt.unanswered = held;
  // A defect the start kept on the receipt stays: the tick ran, but not whole.
  receipt.completed = receipt.defect === undefined;
  settleFailures(receipt, context, allRefusedExit);
  receipt.finishedAt = currentIso();
  const costs = ledgerReport({ since: context.startedMs - 3_600_000 });
  receipt.outbound = systemSpending(
    costs,
    `tick:${receipt.runId}`,
    currentMs(),
  );
  if (costs.unavailable === true) receipt.outboundUnavailable = true;
  else Object.assign(receipt, ledgerFindings(costs, context.startedMs));
  await context.hub?.report(receipt);
  const hubStatus = context.hub?.status();
  if (hubStatus !== undefined) receipt.hub = hubStatus;
  // The dashboard's copy is written here, so it carries the final hub status; the receipt file adds `close`.
  receipt.phasesMs = { ...timer.ms };
  writeTickLine(receipt, {
    machine,
    asked: context.options.repos,
    repos: readRepos(receipt, context),
    records: allRecords(context),
    inputs: context.lineInputs,
    codexOptIn: context.apply?.codexOptIn ?? hostCodexOptIn(),
    ...hostInputs(context),
  });
  // Writing the line can set the exit to 1: the tick's failure row follows it.
  finalizeTickFailure(receipt, context);
}

/** The repositories this tick read: one another tick held was not. */
function readRepos(receipt: TickReceipt, context: TickContext): string[] {
  const busy = new Set((receipt.busy ?? []).map((b) => b.path));
  return context.options.repos.filter((path) => !busy.has(path));
}

/**
 * A tick that found its repositories or the act lock held writes no receipt of
 * its own work; one its launcher ran the plugin upgrade before gets a receipt
 * holding that upgrade and the holder, so the morning report still sees it.
 */
function heldReceipt(started: StartedTick, heldBy: string): void {
  const { options } = started.context;
  const { upgrade, startedBy } = started.receipt;
  if (upgrade === undefined && startedBy === undefined) return;
  const now = options.now ?? Temporal.Now.instant();
  writeReceipt({
    version: 1,
    runId: newRunId(now),
    startedAt: isoOf(now),
    finishedAt: currentIso(),
    completed: false,
    apply: options.apply === true,
    exitStatus: 3,
    lockHeldBy: heldBy,
    repos: [],
    ...(startedBy === undefined ? {} : { startedBy }),
    ...(upgrade === undefined ? {} : { upgrade }),
  });
}

/** The dashboard's line after a tick that found every repository it was asked for held: its heartbeat and busy history, with each repository's part kept. */
function lineOfHeldTick(
  started: StartedTick,
  observe: ObservedAll,
  heldBy: string,
  timer: PhaseTimer<TickPhase>,
): void {
  const { receipt, context } = started;
  // The receipt the line stores says what the invocation did: it held back, and exits as held.
  receipt.exitStatus = 3;
  receipt.completed = false;
  receipt.apply = context.options.apply === true;
  receipt.lockHeldBy = heldBy;
  receipt.busy = [...observe.busy].map(([path, heldBy]) => ({ path, heldBy }));
  receipt.finishedAt = currentIso();
  receipt.phasesMs = { ...timer.ms };
  writeTickLine(receipt, {
    machine: context.options.machine ?? null,
    asked: context.options.repos,
    repos: [],
    records: allRecords(context),
    inputs: context.lineInputs,
    codexOptIn: context.apply?.codexOptIn ?? hostCodexOptIn(),
    ...hostInputs(context),
  });
}

/** The act phase and the close under the act lock, and the receipt written. */
async function actAndClose(
  started: StartedTick,
  observe: ObservedAll,
  locks: Map<string, Held>,
  timer: PhaseTimer<TickPhase>,
  act: ReturnType<typeof actLocks>,
): Promise<{ receipt: TickReceipt; path: string }> {
  const { receipt, context } = started;
  try {
    await timer.time("act", () => actAll(started, observe, locks, act));
    copyAppliedLoad(receipt, context.apply);
    await timer.time("close", () => closeTick(started, timer));
  } catch (error) {
    // A defect outside every repository's turn: the receipt is still written, and says the tick did not complete.
    receipt.defect = defectOf(timer.current ?? "close", error);
    receipt.completed = false;
    receipt.exitStatus = 1;
    receipt.finishedAt = currentIso();
    logDefect("the tick", receipt.defect, error);
    settleFailures(receipt, context);
    receipt.phasesMs = { ...timer.ms };
    if (context.options.machine)
      recordTickHealth(receipt, context.options.machine);
    finalizeTickFailure(receipt, context);
  }
  receipt.phasesMs = { ...timer.ms };
  const path = writeReceipt(receipt);
  pruneReceipts(currentMs(), undefined, context.options.machine?.receiptsDays);
  return { receipt, path };
}

/**
 * The receipt of a tick a throw stopped before its act phase (a state
 * database refused at the start, a lock that could not be taken), so `jig
 * status` and `jig doctor` read the failure rather than the tick before it.
 * Best effort: the throw it records is what the tick reports.
 */
function abortedReceipt(
  options: TickOptions,
  at: Temporal.Instant,
  phase: TickPhase,
  error: unknown,
  upgrade?: ScheduledUpgrade,
): void {
  try {
    writeReceipt({
      version: 1,
      runId: newRunId(at),
      startedAt: isoOf(at),
      finishedAt: currentIso(),
      completed: false,
      apply: options.apply === true,
      exitStatus: error instanceof ExitError ? error.code : 1,
      ...(upgrade === undefined ? upgradeField() : { upgrade }),
      defect: defectOf(phase, error),
      repos: [],
    });
    // A timer that fails every tick would otherwise never prune; the receipt
    // just written is the newest, so the latest failure survives.
    pruneReceipts(currentMs(), undefined, options.machine?.receiptsDays);
  } catch (unwritten) {
    swallow(unwritten, "the receipt of a tick a throw stopped");
  }
}

export function runTick(options: TickOptions): Promise<TickResult> {
  const now = options.now;
  const runId = newRunId(
    now === undefined
      ? Temporal.Now.instant()
      : now instanceof Date
        ? Temporal.Instant.from(now.toISOString())
        : now,
  );
  return withCaller(`tick:${runId}`, () => runTickWithCaller(options, runId));
}

async function runTickWithCaller(
  options: TickOptions,
  runId: string,
): Promise<TickResult> {
  // A plugin host may run inside Electron. Its Node mode and crash reporter
  // belong to that host, not to programs this tick starts.
  for (const key of Object.keys(process.env))
    if (
      key === "ELECTRON_RUN_AS_NODE" ||
      key.startsWith("ELECTRON_CRASH") ||
      key === "CHROME_CRASHPAD_PIPE_NAME"
    )
      delete process.env[key];
  const timer = new PhaseTimer<TickPhase>();
  const at = options.now ?? Temporal.Now.instant();
  // The act phase writes its own receipt, a defect's included.
  const tick: { acting: boolean; upgrade?: ScheduledUpgrade } = {
    acting: false,
  };
  try {
    return await lockedTick(options, timer, tick, runId);
  } catch (error) {
    if (!tick.acting)
      abortedReceipt(
        options,
        at,
        timer.current ?? "start",
        error,
        tick.upgrade,
      );
    throw error;
  } finally {
    stopHolding();
  }
}

/** What the act phase leaves for the work that runs after it. */
interface Acted {
  started?: StartedTick;
  observe?: ObservedAll;
}

/** The tick under its locks, then, with every lock given up, what runs after the act phase. */
async function lockedTick(
  options: TickOptions,
  timer: PhaseTimer<TickPhase>,
  tick: { acting: boolean; upgrade?: ScheduledUpgrade },
  runId: string,
): Promise<TickResult> {
  const acted: Acted = {};
  const result = await underLocks(options, timer, tick, runId, acted);
  if (acted.started !== undefined && acted.observe !== undefined) {
    // The progress review proposes from what the ranking read and changes no plan.
    await reviewAfterAct(acted.started.receipt, acted.started.context);
    await afterAct(acted.started, acted.observe, runId);
  }
  return result;
}

/**
 * The work after the act phase, once its receipt is written and its locks
 * are given up, so nothing here delays a launch: after the progress review, the daily
 * refresh of the acted-on repositories' conflict rates. A defect here stops
 * this work only; the tick's receipt and exit stand.
 */
async function afterAct(
  started: StartedTick,
  observe: ObservedAll,
  runId: string,
): Promise<void> {
  const { context } = started;
  const repos: ActedRepository[] = [...observe.observed.values()].flatMap(
    (o) =>
      "opened" in o
        ? [
            {
              slug: o.opened.repo.slug,
              path: o.opened.repo.path,
              listed: o.opened.listed,
              stages: [...o.opened.stages],
            },
          ]
        : [],
  );
  const run = context.options.afterAct ?? refreshEligible;
  try {
    await run(repos, {
      apply: context.apply !== null,
      deadlineMs: deadlineOf(context.options.machine, context.startedMs),
      caller: `tick:${runId}`,
    });
  } catch (error) {
    logDefect("the work after the act phase", defectOf("after", error), error);
  }
}

/** The tick under its observe and act locks: every repository read, then acted on and closed. */
async function underLocks(
  options: TickOptions,
  timer: PhaseTimer<TickPhase>,
  tick: { acting: boolean; upgrade?: ScheduledUpgrade },
  runId: string,
  acted: Acted,
): Promise<TickResult> {
  const started = await timer.time("start", () => startTick(options, runId));
  // The scheduled upgrade is taken once, so a throw after this carries it.
  if (started.receipt.upgrade !== undefined)
    tick.upgrade = started.receipt.upgrade;
  const locks = new Map<string, Held>();
  try {
    const read = () => observeAll(started.context, locks);
    const observe = await timer.time(
      "observe",
      () => started.context.hub?.observe(read) ?? read(),
    );
    // Another tick holds every repository: it reads and acts on them, and this one has nothing to do.
    if (
      options.repos.length > 0 &&
      observe.busy.size === new Set(options.repos).size
    ) {
      const heldBy = [...observe.busy.values()].join("; ");
      lineOfHeldTick(started, observe, heldBy, timer);
      // A line that could not be written is the tick's own failure: its receipt says why the dashboard stays stale.
      if (started.receipt.lineFailed !== undefined)
        return {
          receipt: started.receipt,
          path: writeReceipt(started.receipt),
        };
      heldReceipt(started, heldBy);
      return { held: heldBy };
    }
    const act = await timer.time("wait", () =>
      waitForActLock(
        options.actLockWaitMs ?? ACT_LOCK_WAIT_MS,
        started.context,
      ),
    );
    if ("heldBy" in act) {
      heldReceipt(started, act.heldBy);
      return { held: act.heldBy };
    }
    tick.acting = true;
    const bound = actLocks({
      act,
      context: started.context,
      runId,
      receipt: started.receipt,
      locks,
      observed: observe.observed,
    });
    try {
      const closed = await actAndClose(started, observe, locks, timer, bound);
      acted.started = started;
      acted.observe = observe;
      return closed;
    } finally {
      bound.yielder.release();
    }
  } finally {
    for (const lock of locks.values()) lock.release();
  }
}
