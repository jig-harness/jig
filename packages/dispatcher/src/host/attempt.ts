// Scope: one offer, from asking whether this host may run it to giving its
// lease back. Every step is on disk before it is taken (slot.ts). The launch
// itself goes through the effect ledger, which never hands it over twice.
import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  EffectReconcileRequest,
  EffectReserveRequest,
} from "@jig/protocol/contract";
import { HubRefusal } from "@jig/protocol/enrollment-failure";
import { type HostClock, randomId } from "@jig/protocol/hub-client";
import type { HostConfig, Runner } from "./config.ts";
import {
  type Answer,
  type CancelReason,
  CLEANUP_MS,
  type Delivery,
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
  isDisowned,
  mayAnswerLater,
  type ReleaseReason,
} from "./hub.ts";
import {
  FOLLOWUP_PROCEDURE,
  type FollowupTarget,
  readMerge,
} from "./followup.ts";
import {
  clip,
  type Issue,
  readIssueFields,
  readOpenIssue,
  readOpenIssueWithLabels,
} from "./issue.ts";
import { keepLease, type KeptLease, pause } from "./lease.ts";
import { type Group, openGroup, ProgramFailed, ToolFailed } from "./process.ts";
import { PROCEDURES, roundOf, roundReader } from "./round.ts";
import { tierOf } from "./pickup-tier.ts";
import {
  outsideRoute,
  REASON_LIMIT,
  type Route,
  stageOf,
} from "./runner-choice.ts";
import type { Runners } from "./runners.ts";
import type { Seat, Seats } from "./seats.ts";
import type { Offer, Slot, Slots } from "./slot.ts";
import {
  attemptWorkspace,
  type Evidence,
  OUTPUT,
  type Workspace,
  workspaceDigest,
  WORKSPACE,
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

type Reserve = EffectReserveRequest["payload"];
type Launch = Pick<
  Extract<Reserve, { effectKind: "launch" }>,
  "effectKind" | "target"
>;
type AppliedProof = Extract<
  EffectReconcileRequest["payload"],
  { appliedProof: unknown }
>["appliedProof"];
type RefusalProof = Extract<
  EffectReconcileRequest["payload"],
  { refusalProof: unknown }
>["refusalProof"];

/** What this host does for one kind of offer. */
interface Assignment {
  readonly workflow: Workflow;
  /** The commit the worker starts from. */
  readonly commit: string;
  /** The commit of the base branch whose settings prepare the workspace. */
  readonly base: string;
  /** What the source says now. Throws when the work may not start on it. */
  readonly read: (signal: AbortSignal, timeoutMs: number) => Promise<Evidence>;
  /** Optional idempotent tracker claim before taking the initial snapshot. */
  readonly beforeRead?: (signal: AbortSignal) => Promise<void>;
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
    lease: {
      readonly workId: string;
      readonly attempt: number;
      readonly leaseId: string;
      readonly grantRevision: number;
      readonly evidenceRevision: number;
    },
    effect: Launch,
    handOver: () => Promise<
      { readonly applied: AppliedProof } | { readonly refused: RefusalProof }
    >,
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

/** What ends an attempt before its answer, and the first reason it was given. */
interface Halt {
  readonly signal: AbortSignal;
  readonly stop: (reason: CancelReason) => void;
}

/** A finished attempt whose lease is still held. */
export interface Finished {
  readonly offer: Offer;
  readonly grant: Grant;
  readonly answer: Answer;
  readonly executionMeta?: NonNullable<
    import("@jig/protocol/contract").WorkResultRequest["payload"]["executionMeta"]
  >;
  /** What the agent left, if it proposed. It outlives the attempt. */
  readonly files: string;
  /** Ends when the attempt may do nothing more. */
  readonly signal: AbortSignal;
  /** Why the attempt may not act now, although it is not over. */
  readonly obstacle: KeptLease["obstacle"];
  /** Ask the hub about the lease now. */
  readonly recheck: KeptLease["renewNow"];
}

function executionDetails(
  hub: HostHub,
  answer: Answer,
  { procedure, model, effort }: Order["payload"]["execution"],
  exitCode: number | null,
  elapsedMs: number,
): Pick<Finished, "executionMeta"> {
  if (
    answer.kind !== "proposed" ||
    exitCode === null ||
    !hub.acceptsExecutionPlace()
  )
    return {};
  return {
    executionMeta: {
      procedure,
      model,
      ...(effort ? { effort } : {}),
      exitCode,
      durationMs: Math.min(86_400_000, Math.max(0, elapsedMs)),
      place: "process",
    },
  };
}

export interface HostPorts {
  readonly mergeTick?: (signal: AbortSignal) => Promise<void>;
  readonly publicationApproved?: (
    event: import("@jig/protocol/contract").WorkPublicationApprovedEvent,
  ) => void;
  readonly config: HostConfig;
  readonly hub: HostHub;
  readonly slots: Slots;
  /** Without one nothing can be started, so nothing is claimed. */
  readonly ledger?: LaunchLedger;
  /** Publish what an attempt proposed and tell the hub its result. Returns
   * early when the attempt's signal ends. */
  readonly finish: (finished: Finished) => Promise<void>;
  /** Why this host could not publish the work of an offer, or undefined. */
  readonly refuses?: (offer: Offer) => string | undefined;
  /** Whether the next process of this host can publish a result that this one
   * leaves behind. */
  readonly outlives?: (held: Pick<Finished, "offer" | "grant">) => boolean;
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
    ) => Promise<void>;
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

/** Ask until the hub answers or `signal` ends. */
async function untilAnswered<T>(
  ask: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  for (;;)
    try {
      return await ask();
    } catch (error) {
      if (!mayAnswerLater(error) || signal.aborted) throw error;
      await pause(RETRY_MS, signal);
    }
}

/** Whether the work is an issue of Linear and not of GitHub. */
const isLinear = (workId: string) =>
  workId.startsWith("issue:") && !workId.startsWith("issue:github.com:");

export function hostAttempts(
  ports: HostPorts,
  seats: Seats,
  runners: Runners,
  shutdown: AbortSignal,
  /** Tells the Hub why no runner takes a work, or that one does. False when it
   * knew that. */
  place: (workId: string, reason?: string, untilMs?: number) => boolean = () =>
    true,
) {
  const { config, hub, slots, clock, log } = ports;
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

  /** Why this host takes no such offer, or undefined. */
  function unfit(offer: Offer): string | undefined {
    if (!ports.ledger) return "This build cannot reserve a launch";
    if (!workflowOf(offer))
      return `This host does not take ${offer.actionKind} work`;
    if (
      offer.target.targetKind === "pickup" &&
      isLinear(offer.workId) &&
      !ports.linear
    )
      return "This host reads only GitHub issues for pickup";
    if (offer.contextBundles?.length || offer.requiredConnectors?.length)
      return "This host has no context bundles or connectors";
    if (!config.repositories[offer.repo])
      return "No checkout of the repository is set up on this host";
    return ports.refuses?.(offer);
  }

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
  }: Offer): Promise<{ wish: string | undefined; route: Route }> {
    if (target.targetKind !== "pickup") {
      const stage = stageOf(target.targetKind, actionKind);
      return { wish: undefined, route: { stage } };
    }
    const previous = wishes.get(offerId);
    if (previous) return previous;
    const limits = { signal: shutdown, timeoutMs: READ_MS };
    const linear = isLinear(workId) ? ports.linear : undefined;
    const source = linear
      ? await linear
          .readIssue(workId, repo, limits, { openOnly: true })
          .then((issue) => ({ issue, labels: issue.labels, nativeType: null }))
      : await readOpenIssueWithLabels(config.gh, repo, target.itemId, limits);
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
    const route: Route = { stage: "pickup", ...(tier ? { tier } : {}) };
    if (wish !== undefined) {
      const runner = config.runners.find(
        (candidate) => candidate.name === wish,
      );
      if (!runner)
        throw new ProgramFailed(`This host has no runner named ${wish}`);
      const reason = outsideRoute(runner, route);
      if (reason)
        throw new ProgramFailed(`The issue pins ${wish}, but ${reason}`);
    }
    const result = { wish, route };
    wishes.set(offerId, result);
    return result;
  }

  /** An answer that did not come may come later. Any other needs a person, who
   * reads it in Work. */
  function unroutable(workId: string, error: ProgramFailed): NotTaken {
    if (error instanceof ToolFailed) return "refused-for-now";
    place(workId, clip(error.message, REASON_LIMIT));
    return "refused";
  }

  function unavailableRunner(
    workId: string,
    wish: string | undefined,
    route: Route,
  ) {
    const reason = seats.explain(wish, route);
    const candidates = config.runners.filter(
      (runner) =>
        runner.weight !== 0 &&
        (wish === undefined || runner.name === wish) &&
        !outsideRoute(runner, route),
    );
    const untilMs = runners.capacityUntil(candidates);
    if (place(workId, reason, untilMs) && reason)
      log("runner-unavailable", { workId, reason });
    return "no-runner" as const;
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
    slot.write({ phase: "ending", offer, grant, reason });
    ports.over?.(grant);
    try {
      await workspaceOf(offer, grant).remove();
    } catch (error) {
      // What is left takes up space and nothing else: no attempt reuses it.
      log("cleanup-failed", { workId: grant.workId, reason: String(error) });
    }
    const { workId, attempt } = grant;
    try {
      await untilAnswered(async () => {
        // The worker may have exited while the Hub was unreachable. Replay its
        // journaled proof before releasing the lease and its targets.
        await ports.ledger?.recover();
        await hub.release(grant, reason);
      }, shutdown);
      log("released", { workId, attempt, reason });
    } catch (error) {
      // A fenced process leaves the lease to the one that comes after it.
      if (
        !(error instanceof HubRefusal) ||
        mayAnswerLater(error) ||
        isDisowned(error)
      )
        throw error;
      // The hub ended the lease already, so there is nothing to give back.
      log("release-refused", { workId, attempt, code: error.code });
    }
    slot.clear();
  }

  const execution = (
    { model, effort, minutes }: Runner,
    procedure: string,
  ) => ({
    workspaceRef: WORKSPACE,
    outputDir: OUTPUT,
    procedure,
    model,
    ...(effort ? { effort } : {}),
    deadlineAtMs: clock.now() + minutes * 60_000,
  });

  function pickup(
    offer: Offer,
    grant: Grant,
    target: Extract<Offer["target"], { targetKind: "pickup" }>,
  ): Assignment {
    const { itemId, baseSha } = target;
    const linear = isLinear(grant.workId) ? ports.linear : undefined;
    return {
      workflow: "pickup",
      commit: baseSha,
      base: baseSha,
      ...(linear
        ? {
            beforeRead: (signal: AbortSignal) =>
              linear.claim(offer, grant, signal),
          }
        : {}),
      async read(signal, timeoutMs) {
        const limits = { signal, timeoutMs };
        return {
          tracker: linear
            ? await linear.readIssue(grant.workId, offer.repo, limits, {
                openOnly: true,
              })
            : await readOpenIssue(config.gh, offer.repo, itemId, limits),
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
          execution: execution(runner, runner.procedure),
          publicationMode: "proposal-only",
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
      async read(signal, timeoutMs) {
        const limits = { signal, timeoutMs };
        return await readMerge(
          config,
          offer.repo,
          target,
          limits,
          ports.linear?.readIssue,
        );
      },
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
          execution: execution(runner, FOLLOWUP_PROCEDURE),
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
    let found: Evidence | undefined;
    return {
      workflow: kind,
      commit: target.headSha,
      // The pull request's own files do not say how its workspace is made.
      base: target.baseSha,
      /** A round answers what it was given, so it is read once. */
      async read(signal, timeoutMs) {
        const limits = { signal, timeoutMs };
        const read = roundReader(config, offer.repo, limits);
        for (let tries = 1; !found; tries += 1)
          try {
            found = await read(await hub.world(workId), target);
          } catch (error) {
            // The lease is given back, so nothing is lost but this round.
            if (signal.aborted || tries === READ_TRIES)
              throw new ProgramFailed(
                `The round could not be read: ${String(error)}`,
              );
            await pause(RETRY_MS, signal);
          }
        return found;
      },
      order({ snapshot, delivery }, runner) {
        const order = driveOrder(
          randomId(),
          offer,
          {
            attempt,
            authorityGeneration,
            snapshot: delivery,
            execution: execution(runner, PROCEDURES[kind]),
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
  function assign(offer: Offer, grant: Grant): Assignment {
    const { target } = grant;
    if (
      "targetKind" in target &&
      target.targetKind === offer.target.targetKind
    ) {
      if (target.targetKind === "pickup") return pickup(offer, grant, target);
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
    { workflow, commit, order: orderOf }: Assignment,
    frozen: Parameters<Assignment["order"]>[0],
    {
      signIn,
      signal,
      beforeHandOver,
    }: {
      signIn: SignIn;
      signal: AbortSignal;
      beforeHandOver: () => Promise<void>;
    },
  ) {
    const { workId, attempt, leaseId, grantRevision, evidenceRevision } = grant;
    const runId = randomId();
    const runnerChoice = seat.reason();
    let session: HarnessSession | undefined;
    let order: Order | undefined;
    let mismatch: string | undefined;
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
    const outcome = await ledger
      .perform(
        { workId, attempt, leaseId, grantRevision, evidenceRevision },
        {
          effectKind: "launch",
          target: {
            workflow,
            model: seat.runner().model,
            ...(runnerChoice ? { runnerChoice } : {}),
            workspaceDigest: workspaceDigest(offer.repo, commit),
            bindingAuthorityGeneration: grant.authorityGeneration,
          },
        },
        async () => {
          // The ledger may have been busy with another attempt meanwhile.
          if (signal.aborted) return notLaunched("The attempt ended first");
          slot.write({ phase: "launched", offer, grant });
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
              signIn,
              group && { group, clock },
              config.git,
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
      )
      .catch(async (error: unknown) => {
        await session?.end();
        throw error;
      });
    if (session && order && outcome.state === "running")
      return { session, order, runId, mismatch };
    await session?.end();
    const { state, code } = outcome;
    log("launch-refused", { workId, attempt, state, code });
    return undefined;
  }

  /** Run the order to its answer, or cancel it when the attempt must stop. */
  async function answerOrHalt(
    session: HarnessSession,
    order: Order,
    refresh: () => Promise<Delivery>,
    { signal, stop }: Halt,
  ): Promise<Answer> {
    const { promise: halted, resolve } = Promise.withResolvers<Answer>();
    const cancel = () => {
      session.cancel(order.payload, signal.reason as CancelReason, clock.now());
      // A cancelled harness answers nothing more. Its end is waited for.
      resolve({ kind: "ended" });
    };
    signal.addEventListener("abort", cancel, { once: true });
    // The harness keeps the deadline itself. This is for one that does not.
    const leftMs =
      order.payload.execution.deadlineAtMs - clock.now() + CLEANUP_MS;
    const late = setTimeout(() => stop("deadline"), leftMs);
    try {
      return await Promise.race([session.run(order, refresh), halted]);
    } finally {
      clearTimeout(late);
      signal.removeEventListener("abort", cancel);
    }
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
    while (!signal.aborted) {
      const ready = await readyToLaunch(claimed, signal, async () => {
        if (!sourceClaimed) {
          await assignment.beforeRead?.(signal);
          sourceClaimed = true;
        }
        return read(READ_MS);
      });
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
    const { offer, grant, seat } = claimed;
    const { signal } = halt;
    const { workId, attempt } = grant;
    const assignment = assign(offer, grant);
    const staleConflict = (afterAdmission: boolean) =>
      ports.conflictRefusal?.(offer, grant, signal, afterAdmission);
    const beforeSetup = await staleConflict(false);
    if (beforeSetup) {
      await beforeSetup();
      return "refused-before-launch";
    }
    const workspace: Workspace = workspaceOf(offer, grant);
    const evidence = async (name: string, timeoutMs: number) =>
      workspace.freeze(
        name,
        offer,
        grant,
        await assignment.read(signal, timeoutMs),
        clock.now(),
      );
    const { commit, base } = assignment;
    await workspace.create({ sha: commit, base }, signal);
    let reads = 0;
    const read = (timeoutMs: number) => {
      reads += 1;
      return evidence(String(reads), timeoutMs);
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
      if (error !== prevented) throw error;
      if (refusal) await refusal();
      else log("launch-refused", { workId, attempt, state: "refused" });
      return undefined;
    });
    if (!started) return "refused-before-launch";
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
    const refresh = async () => (await read(REFRESH_MS)).delivery;
    const answer: Answer =
      mismatch || signal.aborted
        ? { kind: "ended" }
        : await answerOrHalt(session, order, refresh, halt);
    const exitCode = await session.end();
    const elapsedMs = clock.now() - beganAtMs;
    runners.learn(runner, answer);
    seat.agentEnded();
    log("ended", { workId, attempt, answer: answer.kind, exitCode });
    await ledger.exited(workId, attempt, {
      kind: "launch-exited",
      workerRunId: runId,
      exitCode,
      zeroLiveProcesses: true,
      exitedAtMs: clock.now(),
    });
    if (mismatch) throw new ProgramFailed(mismatch);
    lease.workerEnded();
    const { obstacle, renewNow: recheck } = lease;
    const files = join(config.unpublished, grant.leaseId);
    // The attempt's directory goes with the attempt, whatever ends it.
    if (answer.kind === "proposed") {
      mkdirSync(config.unpublished, { recursive: true, mode: 0o700 });
      renameSync(join(rootOf(grant), OUTPUT), files);
    }
    if (!signal.aborted)
      await ports.finish({
        offer,
        grant,
        answer,
        ...executionDetails(
          hub,
          answer,
          order.payload.execution,
          exitCode,
          elapsedMs,
        ),
        files,
        signal,
        obstacle,
        recheck,
      });
    if (!signal.aborted) return "completed";
    if (signal.reason !== "host-shutdown") return "stopped";
    return ports.outlives?.({ offer, grant }) ? undefined : "host-shutdown";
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
          log("not-started", { workId: grant.workId, reason: error.message });
        } finally {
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
    /** Claim an offer for a free slot and start on it, unless something stands
     * against it. `no-runner` says that it may be taken later. */
    async take(offer: Offer): Promise<Taken | NotTaken | "no-runner"> {
      const { ledger } = ports;
      const refuse = (
        reason: string | undefined,
        how: NotTaken = "refused",
      ) => {
        log("not-claimed", { workId: offer.workId, reason });
        return how;
      };
      const against = unfit(offer);
      const workflow = workflowOf(offer);
      if (against || !ledger || !workflow) return refuse(against);
      let routing: Awaited<ReturnType<typeof wishOf>>;
      try {
        routing = await wishOf(offer);
      } catch (error) {
        if (!(error instanceof ProgramFailed)) throw error;
        return refuse(error.message, unroutable(offer.workId, error));
      }
      const { wish, route } = routing;
      const seat = seats.take(wish, route);
      if (!seat) return unavailableRunner(offer.workId, wish, route);
      let taken: Taken | undefined;
      try {
        const signIn = await signInAt(seat, shutdown);
        if (!signIn) return unavailableRunner(offer.workId, wish, route);
        place(offer.workId);
        const problem = await harnessProblem(workflow, signIn);
        if (problem) return refuse(problem);
        if (shutdown.aborted || config.isPaused()) return "refused";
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
