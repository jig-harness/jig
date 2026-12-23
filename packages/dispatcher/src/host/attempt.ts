// Scope: one offer, from asking whether this host may run it to giving its
// lease back. Every step is on disk before it is taken (slot.ts). The launch
// itself goes through the effect ledger, which never hands it over twice.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubRefusal } from "@jig/protocol/enrollment-failure";
import { type HostClock, randomId } from "@jig/protocol/hub-client";
import type { AppliedProof } from "../effects/journal.ts";
import type { AttemptLease, Effect, HandedOver } from "../effects/ledger.ts";
import type { HostConfig, Runner } from "./config.ts";
import {
  executionDetails,
  type FinishPorts,
  finishExecution,
  interruptedLaunch,
  orderExecution,
  questionsOf,
  type UndoClaim,
  workerEnd,
} from "./finished.ts";
import {
  type Answer,
  type CancelReason,
  answerOrHalt,
  type Halt,
  type HarnessSession,
  incompatibility,
  type Order,
  startHarness,
  type Workflow,
} from "./harness.ts";
import { driveOrder } from "../drives/order.ts";
import {
  type Grant,
  type HostHub,
  mayAnswerLater,
  type ReleaseReason,
} from "./hub.ts";
import {
  FOLLOWUP_PROCEDURE,
  type FollowupTarget,
  readFollowupEvidence,
} from "./followup.ts";
import { type Issue, IssueIneligible, readIssueFields } from "./issue.ts";
import { type ClaimRecord, freeEnd, retryLinearClaim } from "./linear-claim.ts";
import {
  keepLease,
  type KeptLease,
  mayStartLater,
  ReservationWaitEnded,
  pause,
  untilAnswered,
  untilRead,
  fewTimes,
  untilSettled,
} from "./lease.ts";
import { type Group, openGroup, ProgramFailed } from "./process.ts";
import { LinearRateLimited } from "../publisher/problem.ts";
import { workflowPushMissingFromFile } from "../publisher/workflow-right.ts";
import { PROCEDURES, readRoundEvidence, roundOf } from "./round.ts";
import { tierOf } from "./pickup-tier.ts";
import { launchSelection, routedLaunch } from "./attempt-route.ts";
import {
  type Decline,
  OfferMismatch,
  offerRefusals,
} from "./attempt-refusal.ts";
import { outsideRoute, type Route, stageOf } from "./runner-choice.ts";
import type { AttemptRunners } from "./runners.ts";
import type { Seat, Seats } from "./seats.ts";
import { launchedHeld, type Offer, type Slot, type Slots } from "./slot.ts";
import type { Measured } from "./usage.ts";
import { unreported, usageRequest } from "./usage.ts";
import {
  attemptWorkspace,
  type Evidence,
  holdLabelReads,
  issueReads,
  type Workspace,
  workspaceDigest,
} from "./workspace.ts";

const READ_MS = 20_000;
/** The harness waits five seconds for its answer. */
const REFRESH_MS = 4_000;
const RETRY_MS = 5_000;
/** A label of an issue that names the runner of its attempts. */
const NAMES_RUNNER = "runner:";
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
  /** Take that claim back, because no agent starts or the attempt was refused. */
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
  ): Promise<{ readonly state: string; readonly code?: string }>;
  exited(
    workId: string,
    attempt: number,
    proof: Extract<AppliedProof, { kind: "launch-exited" }>,
  ): Promise<unknown>;
  /** Called after a start, once nothing of an earlier process still runs. */
  recover(): Promise<unknown>;
}

export interface HostPorts extends FinishPorts {
  readonly mergeTick?: (signal: AbortSignal) => Promise<void>;
  readonly publicationApproved?: (
    event: import("@jig/protocol/contract").WorkPublicationApprovedEvent,
  ) => void;
  readonly config: HostConfig;
  readonly hub: HostHub;
  readonly slots: Slots;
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
  /** Optional Linear pickup reader and idempotent claim handler. */
  readonly linear?: {
    readonly readIssue: (
      workId: string,
      repo: string,
      limits: { readonly signal: AbortSignal; readonly timeoutMs: number },
      options: { readonly openOnly: boolean },
    ) => Promise<Issue>;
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

/** Whether the work is an issue of Linear and not of GitHub. */
const isLinear = (workId: string) =>
  workId.startsWith("issue:") && !workId.startsWith("issue:github.com:");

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
  const { refuse, unfit, unroutable, unavailableRunner } = offerRefusals(
    ports,
    seats,
    runners,
    place,
  );
  const withHolds = holdLabelReads(config);
  const readGithubIssue = issueReads(config, withHolds);
  /** The runner each offered issue names. A changed issue is a new offer. */
  const wishes = new Map<string, { wish: string | undefined; route: Route }>();
  const rootOf = ({ leaseId }: Grant) => join(config.attempts, leaseId);
  const workspaceOf = (offer: Offer, grant: Grant) =>
    attemptWorkspace(
      config.git,
      config.repositories[offer.repo] ?? "",
      rootOf(grant),
      config.registries[offer.repo] ?? [],
    );

  const workflowOf = (offer: Offer): Workflow | undefined =>
    WORKFLOWS[offer.target.targetKind] ?? roundOf(offer)?.kind;

  async function harnessProblem(
    workflow: Workflow,
    signIn: SignIn,
  ): Promise<string | undefined> {
    const scratch = mkdtempSync(join(tmpdir(), "jig-probe-"));
    try {
      return await incompatibility(config.harness, scratch, workflow, signIn);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  /** Select from the issue's pin and the same route facts used by do-item. */
  async function wishOf({
    offerId,
    workId,
    repo,
    target,
    actionKind,
    allowedProviders,
  }: Offer): Promise<{ wish: string | undefined; route: Route }> {
    const route = {
      stage: stageOf(target.targetKind, actionKind),
      repo,
      ...(allowedProviders ? { allowedProviders } : {}),
    };
    if (target.targetKind !== "pickup") return { wish: undefined, route };
    const previous = wishes.get(offerId);
    if (previous) return previous;
    const limits = { signal: shutdown, timeoutMs: READ_MS };
    const linear = isLinear(workId) ? ports.linear : undefined;
    const source = linear
      ? await linear
          .readIssue(workId, repo, limits, { openOnly: true })
          .then((issue) => ({ issue, labels: issue.labels, nativeType: null }))
      : await readGithubIssue(repo, target, limits);
    const { issue, labels, nativeType } = source;
    const named = labels
      .filter((label) => label.startsWith(NAMES_RUNNER))
      .map((label) => label.slice(NAMES_RUNNER.length));
    const [wish] = named;
    if (named.length > 1)
      throw new ProgramFailed("The issue names more than one runner");
    const tier = config.runners.some(({ tiers }) => tiers !== undefined)
      ? await tierOf(
          config,
          repo,
          target.baseSha,
          { ...issue, labels: [...labels], nativeType },
          () =>
            linear
              ? Promise.resolve({})
              : readIssueFields(config.gh, repo, target.itemId, limits),
          shutdown,
        )
      : undefined;
    const pickup = tier ? { ...route, tier } : route;
    if (wish !== undefined) {
      const runner = config.runners.find(
        (candidate) => candidate.name === wish,
      );
      if (!runner)
        throw new OfferMismatch(`This host has no runner named ${wish}`);
      const reason = outsideRoute(runner, pickup);
      if (reason)
        throw new ProgramFailed(`The issue pins ${wish}, but ${reason}`);
    }
    const result = { wish, route: pickup };
    wishes.set(offerId, result);
    return result;
  }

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

  /** Give the lease back. Until the hub heard it, the slot stays taken. */
  async function release(
    slot: Slot,
    offer: Offer,
    grant: Grant,
    reason: ReleaseReason,
  ) {
    // Read before the attempt's directory goes.
    const measured = unreported(slot.read(), rootOf(grant), grant, reason);
    slot.write({ phase: "ending", offer, grant, reason, measured });
    ports.over?.(grant);
    try {
      await workspaceOf(offer, grant).remove();
    } catch (error) {
      // What is left takes up space and nothing else: no attempt reuses it.
      log("cleanup-failed", { workId: grant.workId, reason: String(error) });
    }
    const { workId, attempt } = grant;
    const refused = (event: string) => (code: string) =>
      log(event, { workId, attempt, code });
    // After a refusal the hub ended the lease already: nothing to give back.
    const isBack = await untilSettled(
      async () => {
        // The worker may have exited while the Hub was unreachable. Replay its
        // journaled proof before releasing the lease and its targets.
        await ports.ledger?.recover();
        await hub.release(grant, reason);
      },
      shutdown,
      refused("release-refused"),
    );
    if (isBack) log("released", { workId, attempt, reason });
    // The lease is back by now, so this report ends nothing.
    if (measured)
      await untilSettled(
        fewTimes(async () => ports.measure?.(grant, measured)),
        shutdown,
        refused("usage-refused"),
      );
    slot.clear();
  }

  function pickup(
    offer: Offer,
    grant: Grant,
    target: Extract<Offer["target"], { targetKind: "pickup" }>,
    slot: Slot,
  ): Assignment {
    const { itemId, baseSha, testPostgres } = target;
    const linear = isLinear(grant.workId) ? ports.linear : undefined;
    const record: ClaimRecord = {};
    const save = () =>
      slot.write({ phase: "granted", offer, grant, claim: record });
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
        config,
        hub,
        workId,
        grant.evidenceRevision,
        offer.repo,
        target,
        ports.linear?.readIssue,
        withHolds,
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
        () => hub.world(workId),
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
    { slot, offer, grant, seat }: Claimed,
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
            ...launchSelection(seat, signIn),
            workspaceDigest: workspaceDigest(offer.repo, commit),
            bindingAuthorityGeneration: grant.authorityGeneration,
          },
        },
        async () => {
          // The ledger may have been busy with another attempt meanwhile.
          if (signal.aborted) return notLaunched("The attempt ended first");
          if (!runners.start(seat.runner(), leaseId))
            return notLaunched("The account is waiting for its trial");
          slot.write(launchedHeld(offer, grant, claim));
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
              workflowPushMissingFromFile(config.publisherFile, offer.repo)
                ? { JIG_NO_WORKFLOW_PUSH: "1" }
                : undefined,
            );
          } catch (error) {
            if (!(error instanceof ProgramFailed)) throw error;
            await group?.clear(clock);
            return notLaunched(error.message);
          }
          const { name } = session;
          if (name)
            slot.write({ phase: "launched", offer, grant, process: name });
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
      return { session, order, runId, mismatch };
    await session?.end();
    const { state, code } = outcome;
    log("launch-refused", { workId, attempt, state, code });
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
    await workspace.create({ sha: commit, base }, signal);
    let reads = 0;
    const read = async (timeoutMs: number, isRunning = false) => {
      reads += 1;
      const name = String(reads);
      const said = await assignment.read(signal, timeoutMs, isRunning);
      return workspace.freeze(name, offer, grant, said, clock.now());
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
          undefined,
          lease.live,
        );
        throw error;
      }
      if (refusal) await refusal();
      else log("launch-refused", { workId, attempt, state: "refused" });
      return undefined;
    });
    if (!started) {
      await assignment.undoClaim?.(signal, undefined, lease.live);
      // Only the Hub knows whether a launch was admitted, and then it counts.
      return assignment.undoClaim && signal.reason === "host-shutdown"
        ? "source-ineligible"
        : "refused-before-launch";
    }
    const { session, order, runId, mismatch } = started;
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
    const elapsedMs = clock.now() - beganAtMs;
    seat.agentEnded();
    log("ended", { workId, attempt, answer: answer.kind, exitCode });
    lease.workerEnded();
    await ledger.exited(workId, attempt, {
      kind: "launch-exited",
      workerRunId: runId,
      exitCode,
      zeroLiveProcesses: true,
      exitedAtMs: clock.now(),
    });
    if (mismatch && !mismatch.toolUnavailable)
      throw new ProgramFailed(mismatch.reason);
    return finishExecution(
      ports,
      {
        offer,
        grant,
        answer,
        signal,
        ...executionDetails(hub, order.payload.execution, exitCode, elapsedMs),
      },
      lease,
      assignment.undoClaim,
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
      {
        await using lease = kept;
        try {
          reason = await work(claimed, ledger, { signal, stop }, lease);
        } catch (error) {
          if (!(error instanceof ProgramFailed)) throw error;
          const free = freeEnd(error);
          if (free)
            reason = signal.reason === "work-stopped" ? "stopped" : free;
          log("not-started", { workId: grant.workId, reason: error.message });
        } finally {
          runners.ended(seat.runner(), grant.leaseId);
          shutdown.removeEventListener("abort", onShutdown);
        }
      }
      // The slot stays on disk, where the next process finds it.
      if (reason) await release(slot, offer, grant, reason);
      else
        log("left-waiting", { workId: grant.workId, attempt: grant.attempt });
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
        const problem = await harnessProblem(workflow, signIn);
        if (problem) return refuse(offer, "tool-mismatch", problem);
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
  };
}

type SignIn = Readonly<Record<string, string>>;

/** An attempt that the hub granted, and its place on this host. */
interface Claimed {
  readonly slot: Slot;
  readonly offer: Offer;
  readonly grant: Grant;
  readonly seat: Seat;
}
