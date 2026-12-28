// Scope: one offer, from asking whether this host may run it to giving its
// lease back. Every step is on disk before it is taken (slot.ts). The launch
// itself goes through the effect ledger, which never hands it over twice.
import { join } from "node:path";
import { HubRefusal } from "@jig/protocol/enrollment-failure";
import { type HostClock, randomId } from "@jig/protocol/hub-client";
import type { AppliedProof } from "../effects/journal.ts";
import type { AttemptLease, Effect, HandedOver } from "../effects/ledger.ts";
import { attemptCleanup, attemptRelease } from "./attempt-cleanup.ts";
import { evidenceFor } from "./author-trust.ts";
import type { HostConfig, Runner } from "./config.ts";
import { givenTo, keepFailure } from "./failures.ts";
import { refusedEnd, unspentEnd } from "./cut-off.ts";
import {
  executionDetails,
  type FinishPorts,
  finishExecution,
  interruptedLaunch,
  orderExecution,
  questionsOf,
  reportWorkerExit,
  type UndoClaim,
  workerEnd,
} from "./finished.ts";
import {
  type Answer,
  type CancelReason,
  answerOrHalt,
  type Halt,
  type HarnessSession,
  type Order,
  startHarness,
  type Workflow,
} from "./harness.ts";
import { driveOrder } from "../drives/order.ts";
import {
  type Grant,
  type HostHub,
  mayAnswerLater,
  refusesWork,
  type ReleaseReason,
} from "./hub.ts";
import {
  FOLLOWUP_PROCEDURE,
  type FollowupTarget,
  type OwnIssues,
  type ReadLinearIssue,
  readFollowupEvidence,
} from "./followup.ts";
import { IssueIneligible } from "./issue.ts";
import {
  type ClaimRecord,
  trackerKind,
  retryLinearClaim,
} from "./linear-claim.ts";
import {
  keepLease,
  type KeptLease,
  mayStartLater,
  onLapse,
  ReservationWaitEnded,
  pause,
  untilAnswered,
  untilHubRead,
  untilRead,
} from "./lease.ts";
import { type Group, openGroup, ProgramFailed } from "./process.ts";
import { LinearRateLimited } from "../publisher/problem.ts";
import { PROCEDURES, readRoundEvidence, roundOf } from "./round.ts";
import { offerRoutes, routedLaunch, spendWait } from "./attempt-route.ts";
import { launchGuidance } from "./guidance.ts";
import { type Decline, offerRefusals } from "./attempt-refusal.ts";
import { RequestLimited, retryAtOf, SpendCapped } from "./request-limit.ts";
import type { AttemptRunners } from "./runners.ts";
import type { Seat, Seats } from "./seats.ts";
import {
  launchedHeld,
  type Offer,
  type Slot,
  type Slots,
  type WorkspacePreparation,
} from "./slot.ts";
import type { Measured } from "./usage.ts";
import { usageRequest } from "./usage.ts";
import {
  attemptWorkspace,
  type Evidence,
  holdLabelReads,
  hostPreparations,
  issueReads,
  type PreparationTurns,
  type Workspace,
  workspaceDigest,
} from "./workspace.ts";

const READ_MS = 20_000;
/** The harness waits five seconds for its answer. */
const REFRESH_MS = 4_000;
const RETRY_MS = 5_000;
const READ_TRIES = 3;

class RunnerLimited extends Error {}

const WORKFLOWS: Readonly<
  Record<Offer["target"]["targetKind"], Workflow | undefined>
> = {
  pickup: "pickup",
  followup: "followup.execute",
  "pr-branch": undefined,
};

type Launch = Extract<Effect, { effectKind: "launch" }>;

/** What this host does for one kind of offer. */
interface Assignment {
  readonly workflow: Workflow;
  /** The commit the worker starts from. */
  readonly commit: string;
  /** The commit of the base branch whose settings prepare the workspace. */
  readonly base: string;
  /** What the source says now. Throws when the work may not start on it. */
  readonly read: (
    signal: AbortSignal,
    timeoutMs: number,
    isRunning: boolean,
  ) => Promise<Evidence>;
  /** Optional idempotent tracker claim before taking the initial snapshot. */
  readonly beforeRead?: (signal: AbortSignal) => Promise<void>;
  /** Take that claim back if the attempt can give the issue back. */
  readonly undoClaim?: UndoClaim;
  readonly claim?: ClaimRecord;
  /** Its time starts when this is called. */
  readonly order: (
    frozen: ReturnType<Workspace["freeze"]>,
    runner: Runner,
  ) => Order;
}

/** The reservation of a launch and the host's record that it was spent. */
export interface LaunchLedger {
  /** Call `handOver` at most once for an attempt, and only when the hub
   * admitted it. `running` says it was called and started the worker. */
  perform(
    lease: AttemptLease,
    effect: Launch,
    handOver: () => Promise<HandedOver>,
    beforeHandOver?: () => Promise<void>,
    beforeReserve?: () => Promise<void>,
  ): Promise<{
    readonly state: string;
    readonly code?: string;
    /** What the hub said of its refusal, and when asking again can help. */
    readonly reason?: string;
    readonly retryMs?: number;
  }>;
  exited(
    workId: string,
    attempt: number,
    proof: Extract<AppliedProof, { kind: "launch-exited" }>,
  ): Promise<unknown>;
  /** Called after a start, once nothing of an earlier process still runs. */
  recover(): Promise<unknown>;
  /** Whether the journal proves that all launches of this attempt ended. */
  launchEnded?(workId: string, attempt: number): boolean;
}

export interface HostPorts extends FinishPorts {
  readonly mergeTick?: (signal: AbortSignal) => Promise<void>;
  readonly publicationApproved?: (
    event: import("@jig/protocol/contract").WorkPublicationApprovedEvent,
  ) => void;
  readonly config: HostConfig;
  readonly hub: HostHub;
  readonly slots: Slots;
  /** The turns that the host's workspace preparations share. The host keeps
   * them across a reload of its runners, while earlier attempts go on. */
  readonly preparing?: PreparationTurns;
  /** Without one nothing can be started, so nothing is claimed. */
  readonly ledger?: LaunchLedger;
  /** Tell the hub what an attempt used that ended without a report. */
  readonly measure?: (grant: Grant, measured: Measured) => Promise<void>;
  /** Why this host could not publish the work of an offer, or undefined. */
  readonly refuses?: (offer: Offer) => string | undefined;
  readonly testPostgresReady?: () => boolean;
  /** An attempt is over for this host, however it ended. */
  readonly over?: (grant: Grant) => void;
  /** A refused conflict can be reported once any admitted launch is burned. */
  readonly conflictRefusal?: (
    offer: Offer,
    grant: Grant,
    signal: AbortSignal,
    afterAdmission: boolean,
  ) => Promise<(() => Promise<void>) | undefined>;
  /** Which issues the publisher's account wrote. */
  readonly ownIssues: OwnIssues;
  /** Optional Linear pickup reader and idempotent claim handler. */
  readonly linear?: {
    readonly readIssue: ReadLinearIssue;
    readonly claim: (
      offer: Offer,
      grant: Grant,
      signal: AbortSignal,
      record?: ClaimRecord,
      save?: () => void,
    ) => Promise<void>;
    /** Take the claim back, and log what it leaves on the issue. */
    readonly undoClaim: (
      grant: Grant,
      record: ClaimRecord,
      ...why: Parameters<UndoClaim>
    ) => ReturnType<UndoClaim>;
  };
  /** Files of the dashboard's merges that no agent may reach. */
  readonly mergePrivatePaths?: readonly string[];
  /** The unit's sign-in for Claude Code, for the harness alone. */
  readonly signIn?: Readonly<Record<string, string>>;
  readonly clock: HostClock;
  readonly log: (event: string, details?: object) => void;
}

/** Why an offer was not taken. One that is refused for now is asked for again:
 * the hub serves it once it can be claimed. */
type NotTaken = "refused" | "refused-for-now";

/** An attempt on its way. */
export interface Taken {
  /** Ask the hub about its lease now. */
  readonly renewNow: () => void;
  /** Settles once its lease is given back. */
  readonly ended: Promise<void>;
}

export function hostAttempts(
  ports: HostPorts,
  seats: Seats,
  runners: AttemptRunners,
  shutdown: AbortSignal,
  /** Says why no runner takes a work, or that one does, when it knows. */
  place: (
    workId: string,
    reason?: string,
    untilMs?: number,
    eligible?: readonly string[],
  ) => boolean = () => true,
) {
  const { config, hub, slots, clock, log } = ports;
  const end = workerEnd(ports, runners);
  const { refuse, unfit, unroutable, unavailableRunner, checkHarness } =
    offerRefusals(ports, seats, runners, place);
  const withHolds = holdLabelReads(config);
  const fitting = evidenceFor(config.harness);
  const readGithubIssue = issueReads(config, withHolds, clock.now);
  const wishOf = offerRoutes(ports, readGithubIssue, {
    signal: shutdown,
    timeoutMs: READ_MS,
  });
  const rootOf = ({ leaseId }: Grant) => join(config.attempts, leaseId);
  const preparing = ports.preparing ?? hostPreparations(config);
  const workspaceOf = (offer: Offer, grant: Grant, root = rootOf(grant)) =>
    attemptWorkspace(
      config.git,
      config.repositories[offer.repo] ?? "",
      root,
      config.registries[offer.repo] ?? [],
      // A pull request that waits for its repair goes before new work.
      (signal) => preparing(signal, roundOf(offer) !== undefined),
    );
  const sweepCleanup = attemptCleanup(
    ports,
    (held, root) => workspaceOf(held.offer, held.grant, root),
    shutdown,
  );

  const { release, cleanupOf, leaveToLapse } = attemptRelease(
    ports,
    workspaceOf,
    shutdown,
  );

  const workflowOf = (offer: Offer): Workflow | undefined =>
    WORKFLOWS[offer.target.targetKind] ?? roundOf(offer)?.kind;

  /** The sign-in of the seat's runner, after a move to another one if it
   * cannot work now. Undefined when none can. */
  async function signInAt(
    seat: Seat,
    signal: AbortSignal,
  ): Promise<SignIn | undefined> {
    for (;;) {
      const signIn = await runners.ready(seat.runner(), signal);
      if (signIn || !seat.move()) return signIn;
    }
  }

  /** The same for an attempt that is claimed. It has started nothing, so it
   * waits for a runner and is not given up. */
  async function waitForSignIn(
    { seat, grant }: Claimed,
    signal: AbortSignal,
  ): Promise<SignIn> {
    for (let hasWaited = false; ; hasWaited = true) {
      const signIn = await signInAt(seat, signal);
      if (signIn || signal.aborted) return signIn ?? {};
      const { workId, attempt } = grant;
      if (!hasWaited) log("waiting-for-runner", { workId, attempt });
      await pause(RETRY_MS, signal);
    }
  }

  /** A runner that can work, and what the source says now. Another attempt may
   * learn of the runner's limit while the source is read. */
  async function readyToLaunch<T>(
    claimed: Claimed,
    signal: AbortSignal,
    read: () => Promise<T>,
  ): Promise<{ signIn: SignIn; frozen: T } | undefined> {
    while (!signal.aborted) {
      const signIn = await waitForSignIn(claimed, signal);
      if (signal.aborted) break;
      const frozen = await read();
      if (signal.aborted) break;
      if (runners.isUsable(claimed.seat.runner())) return { signIn, frozen };
    }
    return undefined;
  }

  async function claim(slot: Slot, offer: Offer) {
    const { offerId, workId, evaluationGeneration, grantRevision } = offer;
    const asked = {
      idempotencyKey: `claim:${randomId()}`,
      offerId,
      workId,
      expectedEvidenceRevision: offer.evidenceRevision,
      evaluationGeneration,
      grantRevision,
    };
    slot.write({ phase: "claiming", offer, claim: asked });
    return await askClaim(slot, offer, asked);
  }

  /** Ask for a claim that is on disk, as often as it takes: until the hub
   * answers, nobody knows whether this host holds the work. While the hub reads
   * a source again, as it does after each of its starts, it refuses a claim
   * that rests on that source and later serves the same offer again. */
  async function askClaim(
    slot: Slot,
    offer: Offer,
    asked: Parameters<HostHub["claim"]>[0],
  ): Promise<Grant | NotTaken> {
    try {
      const grant = await untilAnswered(() => hub.claim(asked), shutdown);
      slot.write({ phase: "granted", offer, grant });
      log("claimed", { workId: grant.workId, attempt: grant.attempt });
      return grant;
    } catch (error) {
      if (!(error instanceof HubRefusal) || mayAnswerLater(error)) throw error;
      log("claim-refused", { workId: offer.workId, code: error.code });
      slot.clear();
      return error.code === "stale-revision" ? "refused-for-now" : "refused";
    }
  }

  function pickup(
    offer: Offer,
    grant: Grant,
    target: Extract<Offer["target"], { targetKind: "pickup" }>,
    slot: Slot,
  ): Assignment {
    const { itemId, baseSha, testPostgres } = target;
    const linear =
      trackerKind(grant.workId) === "linear" ? ports.linear : undefined;
    const record: ClaimRecord = {};
    const save = () => {
      const current = slot.read();
      const workspace =
        current?.phase === "granted" ? current.workspace : undefined;
      slot.write({ phase: "granted", offer, grant, workspace, claim: record });
    };
    return {
      workflow: "pickup",
      commit: baseSha,
      base: baseSha,
      ...(linear
        ? {
            beforeRead: (signal: AbortSignal) =>
              linear.claim(offer, grant, signal, record, save),
            undoClaim: (...why: Parameters<UndoClaim>) =>
              linear.undoClaim(grant, record, ...why),
            claim: record,
          }
        : {}),
      async read(signal, timeoutMs, isRunning) {
        const limits = { signal, timeoutMs };
        return {
          tracker: linear
            ? await linear.readIssue(grant.workId, offer.repo, limits, {
                openOnly: true,
              })
            : (await readGithubIssue(offer.repo, target, limits, isRunning))
                .issue,
        };
      },
      order: ({ delivery }, runner) => ({
        kind: "pickup.execute",
        payload: {
          workId: grant.workId,
          attempt: grant.attempt,
          authorityGeneration: grant.authorityGeneration,
          repo: offer.repo,
          itemId,
          baseSha,
          snapshot: delivery,
          execution: orderExecution(clock, runner, runner.procedure),
          publicationMode: "proposal-only",
          ...(testPostgres ? { testPostgres } : {}),
          ...questionsOf(offer),
        },
      }),
    };
  }

  function followup(
    offer: Offer,
    grant: Grant,
    target: FollowupTarget,
  ): Assignment {
    const { workId, attempt, authorityGeneration } = grant;
    const { prNumber, mergeSha, owedArms } = target;
    return {
      workflow: "followup.execute",
      commit: mergeSha,
      // The base branch has it already.
      base: mergeSha,
      read: readFollowupEvidence(
        { ...config, ownIssues: ports.ownIssues },
        hub,
        workId,
        grant.evidenceRevision,
        offer.repo,
        target,
        ports.linear?.readIssue,
        withHolds,
        clock.now,
      ),
      order: ({ delivery }, runner) => ({
        kind: "followup.execute",
        payload: {
          workId,
          attempt,
          authorityGeneration,
          repo: offer.repo,
          prNumber,
          mergeSha,
          owedArms,
          snapshot: delivery,
          execution: orderExecution(clock, runner, FOLLOWUP_PROCEDURE),
          publicationMode: "proposal-only",
          ...questionsOf(offer),
        },
      }),
    };
  }

  function repair(
    offer: Offer,
    { workId, attempt, authorityGeneration }: Grant,
    { kind, target }: NonNullable<ReturnType<typeof roundOf>>,
  ): Assignment {
    return {
      workflow: kind,
      commit: target.headSha,
      // The pull request's own files do not say how its workspace is made.
      base: target.baseSha,
      /** A round answers what it was given, so it is read once. */
      read: readRoundEvidence(
        config,
        offer.repo,
        (signal) => hub.world(workId, false, { signal }),
        target,
        withHolds,
        READ_TRIES,
        RETRY_MS,
      ),
      order({ snapshot, delivery }, runner) {
        const order = driveOrder(
          randomId(),
          offer,
          {
            attempt,
            authorityGeneration,
            snapshot: delivery,
            execution: orderExecution(clock, runner, PROCEDURES[kind]),
          },
          snapshot,
        );
        if (!order)
          throw new ProgramFailed("The round does not fit a work order");
        return order;
      },
    };
  }

  /** The hub may grant only what it offered. */
  function assign(offer: Offer, grant: Grant, slot: Slot): Assignment {
    const { target } = grant;
    if (
      "targetKind" in target &&
      target.targetKind === offer.target.targetKind
    ) {
      if (target.targetKind === "pickup")
        return pickup(offer, grant, target, slot);
      if (target.targetKind === "followup")
        return followup(offer, grant, target);
      const round = roundOf({ ...offer, target });
      if (round) return repair(offer, grant, round);
    }
    throw new ProgramFailed("The hub granted other work than it offered");
  }

  /** Start the harness under the ledger. It has no order when this returns. The
   * handshake comes first, because the harness waits only two seconds for it. */
  async function launch(
    { slot, offer, grant, seat, workspace }: Claimed,
    ledger: LaunchLedger,
    { workflow, commit, order: orderOf, claim }: Assignment,
    given: Parameters<Assignment["order"]>[0],
    {
      signIn,
      signal,
      beforeHandOver,
      readAgain,
    }: {
      signIn: SignIn;
      signal: AbortSignal;
      beforeHandOver: () => Promise<void>;
      /** The Hub had yet to read a change, which `given` may lack. */
      readAgain: () => Promise<Parameters<Assignment["order"]>[0]>;
    },
  ) {
    const { workId, attempt, leaseId, grantRevision, evidenceRevision } = grant;
    const guidance = launchGuidance(config, seat, offer.repo, signIn);
    const runId = randomId();
    let session: HarnessSession | undefined;
    let order: Order | undefined;
    let frozen = given;
    let mismatch: Awaited<ReturnType<HarnessSession["handshake"]>>;
    const verifyRunner = () => {
      if (!runners.canLaunch(seat.runner())) throw new RunnerLimited();
    };
    const prepareReserve = async () => {
      const runner = seat.runner();
      verifyRunner();
      // A slow ledger may have outlasted the governed reading. Reuse an
      // answer still in its read window and ask again once that window ends.
      if (
        (runner.reserve || runner.quotaSource) &&
        !(await runners.ready(runner, signal))
      )
        throw new RunnerLimited();
    };
    const notLaunched = (why: string) => ({
      refused: {
        kind: "launch-spawn-failed" as const,
        refusedAtMs: clock.now(),
        reason: why.slice(0, 256),
      },
    });
    const launching = routedLaunch(ledger, seat);
    const reservationSignal = workflow === "pickup" ? signal : undefined;
    const ask = () =>
      launching.perform(
        {
          workId,
          attempt,
          leaseId,
          grantRevision,
          evidenceRevision,
          reservationSignal,
        },
        {
          effectKind: "launch",
          target: {
            workflow,
            ...guidance.selection(),
            workspaceDigest: workspaceDigest(offer.repo, commit),
            bindingAuthorityGeneration: grant.authorityGeneration,
          },
        },
        async () => {
          // The ledger may have been busy with another attempt meanwhile.
          if (signal.aborted) return notLaunched("The attempt ended first");
          if (!runners.start(seat.runner(), leaseId))
            return notLaunched("The account is waiting for its trial");
          const launched = launchedHeld(offer, grant, claim, workspace);
          slot.write(launched);
          let group: Group | undefined;
          try {
            order = orderOf(frozen, seat.runner());
            group = openGroup(`attempt-${leaseId}`);
            // Charge the turn before any worker can start, even if the host
            // dies during the launch and the ledger must recover it.
            seat.started();
            session = await startHarness(
              config.harness,
              rootOf(grant),
              { ...signIn, ...usageRequest(rootOf(grant)) },
              group && { group, clock },
              config.git,
              guidance.env,
            );
          } catch (error) {
            if (!(error instanceof ProgramFailed)) throw error;
            await group?.clear(clock);
            return notLaunched(error.message);
          }
          const { name } = session;
          if (name) slot.write({ ...launched, process: name });
          const startedAtMs = clock.now();
          mismatch = await session.handshake(workflow);
          return {
            applied: {
              kind: "launch-started",
              workerRunId: runId,
              startedAtMs,
            },
          };
        },
        async () => {
          await beforeHandOver();
          verifyRunner();
        },
        prepareReserve,
      );
    const outcome = await untilRead(
      ask,
      signal,
      async () => {
        frozen = await readAgain();
      },
      reservationSignal &&
        ((code) => log("launch-retry", { workId, attempt, code })),
    ).catch(async (error: unknown) => {
      await session?.end();
      throw error;
    });
    if (session && order && outcome.state === "running")
      return {
        ...{ session, order, runId, mismatch },
        given: givenTo(seat.runner(), signIn, frozen.snapshot),
      };
    await session?.end();
    const { state, code } = outcome;
    log("launch-refused", { workId, attempt, state, code });
    const wait = spendWait(outcome, seat.runner());
    if (wait) {
      runners.spendCapped(seat.runner(), wait.reason, wait.retryMs);
      throw new SpendCapped(wait.reason);
    }
    if (workflow === "pickup" && mayStartLater(outcome))
      throw new IssueIneligible(`The launch was not admitted: ${code}`);
    return undefined;
  }

  /** Launch on a runner that can still work when its turn in the ledger comes,
   * and on another one when it cannot. */
  async function launchWhenReady(
    claimed: Claimed,
    ledger: LaunchLedger,
    assignment: Assignment,
    read: (timeoutMs: number) => Promise<ReturnType<Workspace["freeze"]>>,
    {
      signal,
      beforeHandOver,
    }: { signal: AbortSignal; beforeHandOver: () => Promise<void> },
  ) {
    let sourceClaimed = false;
    const readIssue = () =>
      retryLinearClaim(
        {
          grant: claimed.grant,
          now: clock.now,
          signal,
          pauseFile: config.pauseFile,
        },
        async (retried) => {
          if (retried || !sourceClaimed) {
            await assignment.beforeRead?.(signal);
            sourceClaimed = true;
          }
          return read(READ_MS);
        },
      );
    while (!signal.aborted) {
      const ready = await readyToLaunch(claimed, signal, readIssue);
      if (!ready) return undefined;
      const runner = claimed.seat.runner();
      const signIn =
        runner.reserve || runner.quotaSource
          ? await runners.ready(runner, signal)
          : ready.signIn;
      if (!signIn) continue;
      try {
        return await launch(claimed, ledger, assignment, ready.frozen, {
          signIn,
          signal,
          beforeHandOver,
          readAgain: readIssue,
        });
      } catch (error) {
        if (!(error instanceof RunnerLimited)) throw error;
      }
    }
    return undefined;
  }

  /** Save that the lease is left to lapse. A dispatcher killed at any later
   * point leaves the release to the Hub. */
  function saveLapse(claimed: Claimed) {
    const { slot, offer, grant } = claimed;
    claimed.finishLapse ??= leaveToLapse(slot, offer, grant);
  }

  /** Read evidence before a launch. A cancelled read may take a while to end,
   * so a lapse is saved before that. */
  async function readFromHub<T>(
    claimed: Claimed,
    evidence: (bounded: AbortSignal) => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    using _lapse = onLapse(signal, () => {
      try {
        saveLapse(claimed);
      } catch (error) {
        // The attempt tries again when the read has ended.
        log("lapse-not-saved", {
          workId: claimed.grant.workId,
          reason: String(error),
        });
      }
    });
    return await untilHubRead(evidence, signal);
  }

  /** Carry out a granted attempt, and say how its lease ends. Undefined when
   * the next process of this host carries its publication on. */
  async function work(
    claimed: Claimed,
    ledger: LaunchLedger,
    halt: Halt,
    lease: KeptLease,
  ): Promise<ReleaseReason | undefined> {
    const { slot, offer, grant, seat } = claimed;
    const { signal } = halt;
    const { workId, attempt } = grant;
    const assignment = assign(offer, grant, slot);
    const staleConflict = (afterAdmission: boolean) =>
      ports.conflictRefusal?.(offer, grant, signal, afterAdmission);
    const beforeSetup = await staleConflict(false);
    if (beforeSetup) {
      await beforeSetup();
      return "refused-before-launch";
    }
    const workspace: Workspace = workspaceOf(offer, grant);
    const { commit, base } = assignment;
    const saveWorkspace = (record: WorkspacePreparation) => {
      claimed.workspace = record;
      slot.write({
        phase: "granted",
        offer,
        grant,
        workspace: record,
        ...(assignment.claim ? { claim: assignment.claim } : {}),
      });
    };
    await workspace.create({ sha: commit, base }, signal, () => {
      saveWorkspace({
        identity: cleanupOf(grant) ?? undefined,
        setupEnded: false,
      });
    });
    saveWorkspace({ identity: claimed.workspace?.identity, setupEnded: true });
    let reads = 0;
    const fitted = fitting();
    let description: string | undefined;
    const read = async (timeoutMs: number, isRunning = false) => {
      reads += 1;
      const name = String(reads);
      const evidence = (bounded: AbortSignal) =>
        assignment.read(bounded, timeoutMs, isRunning);
      const said =
        isRunning || offer.target.targetKind === "pickup"
          ? await evidence(signal)
          : await readFromHub(claimed, evidence, signal);
      const told = await fitted(said, signal);
      description ??= said.tracker?.body;
      return workspace.freeze(name, offer, grant, told, clock.now());
    };
    const prevented = new ProgramFailed("The attempt can no longer launch");
    let refusal: (() => Promise<void>) | undefined;
    const beforeHandOver = async () => {
      refusal = await staleConflict(true);
      if (refusal || signal.aborted) throw prevented;
    };
    const started = await launchWhenReady(claimed, ledger, assignment, read, {
      signal,
      beforeHandOver,
    }).catch(async (error: unknown) => {
      if (error !== prevented) {
        // The launch cutoff keeps time to take back a claim whose reservation
        // never settled. The lease must still cover every tracker write.
        await assignment.undoClaim?.(
          error instanceof ReservationWaitEnded ? shutdown : signal,
          { live: lease.live },
        );
        throw error;
      }
      if (refusal) await refusal();
      else log("launch-refused", { workId, attempt, state: "refused" });
      return undefined;
    });
    if (!started) {
      await assignment.undoClaim?.(signal, { live: lease.live });
      // Only the Hub knows whether a launch was admitted, and then it counts.
      return assignment.undoClaim && signal.reason === "host-shutdown"
        ? "source-ineligible"
        : "refused-before-launch";
    }
    const { session, order, runId, mismatch, given } = started;
    const runner = seat.runner();
    log("started", {
      workId,
      attempt,
      runner: runner.name,
      model: runner.model,
      ...(seat.reason() ? { reason: seat.reason() } : {}),
      process: session.name?.pid,
    });
    const beganAtMs = clock.now();
    if (!mismatch && runners.accountWaiting(runner))
      return interruptedLaunch(
        ports,
        runners,
        { ...claimed, claim: assignment.claim },
        session,
        runId,
        ledger,
        lease,
        assignment.undoClaim,
        signal,
      );
    const refresh = async () => (await read(REFRESH_MS, true)).delivery;
    const answer: Answer =
      signal.aborted || (mismatch && !mismatch.toolUnavailable)
        ? { kind: "ended" }
        : (mismatch ??
          (await answerOrHalt(session, order, refresh, halt, clock.now)));
    const exitCode = await end(claimed, session, answer, assignment.claim);
    const endedAtMs = clock.now();
    const elapsedMs = endedAtMs - beganAtMs;
    seat.agentEnded();
    log("ended", { workId, attempt, answer: answer.kind, exitCode });
    const held = { offer, grant, answer, signal };
    const ended = { ...held, given, session, mismatch };
    await using _kept = keepFailure(ports, ended);
    lease.workerEnded();
    return await finishExecution(
      ports,
      {
        ...held,
        proposed: seat.proposed,
        ...(description === undefined ? {} : { description }),
        ...executionDetails(hub, order.payload.execution, exitCode, elapsedMs),
      },
      lease,
      assignment.undoClaim,
      async () => {
        await reportWorkerExit(ledger, grant, runId, exitCode, endedAtMs);
        if (mismatch && !mismatch.toolUnavailable)
          throw new ProgramFailed(mismatch.reason);
      },
    );
  }

  /** Carry out a claimed attempt and give its lease back. */
  function carryOut(claimed: Claimed, ledger: LaunchLedger): Taken {
    const { slot, offer, grant, seat } = claimed;
    const halted = new AbortController();
    const { signal } = halted;
    const stop = (why: CancelReason) => {
      if (signal.aborted) return;
      log("stopping", { workId: grant.workId, reason: why });
      halted.abort(why);
    };
    const onShutdown = () => stop("host-shutdown");
    shutdown.addEventListener("abort", onShutdown, { once: true });
    if (shutdown.aborted) onShutdown();
    const kept = keepLease(hub, clock, grant, stop);

    async function run() {
      let reason: ReleaseReason | undefined = "refused-before-launch";
      let retryAtMs: number | undefined;
      {
        await using lease = kept;
        try {
          reason = await work(claimed, ledger, { signal, stop }, lease);
        } catch (error) {
          if (refusesWork(error))
            reason = refusedEnd(claimed, error, signal, log);
          else if (!(error instanceof ProgramFailed)) throw error;
          else {
            const free = unspentEnd(error, signal);
            // Giving up the lease may wait for a renewal, so save this first.
            if (free === "lease-lapsed") saveLapse(claimed);
            else if (free) reason = free;
            if (error instanceof RequestLimited)
              retryAtMs = retryAtOf(error, grant, clock.now());
            log("not-started", { workId: grant.workId, reason: error.message });
          }
        } finally {
          runners.ended(seat.runner(), grant.leaseId);
          shutdown.removeEventListener("abort", onShutdown);
        }
      }
      if (claimed.finishLapse) await claimed.finishLapse();
      else if (reason)
        await release(slot, offer, grant, reason, true, retryAtMs);
      else {
        // The slot stays on disk, where the next process finds it.
        log("left-waiting", { workId: grant.workId, attempt: grant.attempt });
      }
      seat.leave();
    }
    return { renewNow: kept.renewNow, ended: run() };
  }

  return {
    /** Check local policy and capacity before spending a try. */
    async take(offer: Offer): Promise<Taken | NotTaken | Decline> {
      const { ledger } = ports;
      const workflow = workflowOf(offer);
      const against = unfit(offer, workflow !== undefined);
      if (against) return against;
      if (!ledger || !workflow) return "refused";
      let routing: Awaited<ReturnType<typeof wishOf>>;
      try {
        routing = await wishOf(offer);
      } catch (error) {
        if (error instanceof LinearRateLimited) {
          log("not-claimed", { workId: offer.workId, reason: error.message });
          return "refused-for-now";
        }
        if (!(error instanceof ProgramFailed)) throw error;
        return unroutable(offer, error);
      }
      const { wish, route } = routing;
      const seat = seats.take(wish, route);
      if (!seat) return unavailableRunner(offer, wish, route);
      let taken: Taken | undefined;
      try {
        const signIn = await signInAt(seat, shutdown);
        if (!signIn) return unavailableRunner(offer, wish, route);
        place(offer.workId);
        const problem = await checkHarness(
          offer,
          workflow,
          seat.runner(),
          signIn,
        );
        if (problem) return problem;
        if (shutdown.aborted) return "refused";
        if (config.isPaused())
          return refuse(offer, "draining", "The host is paused", "interrupted");
        const slot = slots.open();
        const grant = await claim(slot, offer);
        if (typeof grant === "string") return grant;
        taken = carryOut({ slot, offer, grant, seat }, ledger);
        return taken;
      } finally {
        if (!taken) seat.leave();
      }
    },

    askClaim,
    release,
    sweepCleanup,
  };
}

type SignIn = Readonly<Record<string, string>>;

/** An attempt that the hub granted, and its place on this host. */
interface Claimed {
  readonly slot: Slot;
  readonly offer: Offer;
  readonly grant: Grant;
  readonly seat: Seat;
  workspace?: WorkspacePreparation | undefined;
  /** Set once the lapse of the lease is saved. Removes the workspace. */
  finishLapse?: () => Promise<void>;
}
