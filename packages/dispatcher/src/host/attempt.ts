// Scope: one offer, from asking whether this host may run it to giving its
// lease back. Every step is on disk before it is taken (slot.ts). The launch
// itself goes through the effect ledger, which never hands it over twice.
import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  EffectReconcileRequest,
  EffectReserveRequest,
  PickupExecuteOrder,
} from "@jig/protocol/contract";
import { HubRefusal } from "@jig/protocol/enrollment-failure";
import { type HostClock, randomId } from "@jig/protocol/hub-client";
import type { HostConfig } from "./config.ts";
import {
  type Answer,
  type CancelReason,
  CLEANUP_MS,
  type HarnessSession,
  incompatibility,
  startHarness,
} from "./harness.ts";
import {
  type Grant,
  type HostHub,
  isDisowned,
  mayAnswerLater,
  type ReleaseReason,
} from "./hub.ts";
import { readIssue } from "./issue.ts";
import { keepLease, type KeptLease, pause } from "./lease.ts";
import { aloneInUnit, ProgramFailed } from "./process.ts";
import type { Offer, Slot } from "./slot.ts";
import {
  attemptWorkspace,
  OUTPUT,
  type Workspace,
  workspaceDigest,
  WORKSPACE,
} from "./workspace.ts";

const READ_MS = 20_000;
/** The harness waits five seconds for its answer. */
const REFRESH_MS = 4_000;
const RETRY_MS = 5_000;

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
  /** What the agent left, if it proposed. It outlives the attempt. */
  readonly files: string;
  /** Ends when the attempt may do nothing more. */
  readonly signal: AbortSignal;
  /** Why the attempt may not act now, although it is not over. */
  readonly obstacle: KeptLease["obstacle"];
  /** Ask the hub about the lease now. */
  readonly recheck: KeptLease["renewNow"];
}

export interface HostPorts {
  readonly config: HostConfig;
  readonly hub: HostHub;
  readonly slot: Slot;
  /** Without one nothing can be started, so nothing is claimed. */
  readonly ledger?: LaunchLedger;
  /** Publish what an attempt proposed and tell the hub its result. Returns
   * early when the attempt's signal ends. */
  readonly finish: (finished: Finished) => Promise<void>;
  /** Why this host could not publish the work of an offer, or undefined. */
  readonly refuses?: (offer: Offer) => string | undefined;
  /** An attempt is over for this host, however it ended. */
  readonly over?: (grant: Grant) => void;
  /** The agent's sign-in, for the harness alone. */
  readonly signIn?: Readonly<Record<string, string>>;
  readonly clock: HostClock;
  readonly log: (event: string, details?: object) => void;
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

export function hostAttempts(ports: HostPorts, shutdown: AbortSignal) {
  const { config, hub, slot, clock, log } = ports;

  const rootOf = ({ leaseId }: Grant) => join(config.attempts, leaseId);
  const workspaceOf = (offer: Offer, grant: Grant) =>
    attemptWorkspace(
      config.git,
      config.repositories[offer.repo] ?? "",
      rootOf(grant),
      config.registries[offer.repo] ?? [],
    );

  /** Why this host does not take an offer, or undefined. */
  async function obstacle(offer: Offer): Promise<string | undefined> {
    if (!ports.ledger) return "This build cannot reserve a launch";
    if (offer.target.targetKind !== "pickup")
      return `This host does not take ${offer.actionKind} work`;
    if (offer.contextBundles?.length || offer.requiredConnectors?.length)
      return "This host has no context bundles or connectors";
    if (!config.repositories[offer.repo])
      return "No checkout of the repository is set up on this host";
    const refused = ports.refuses?.(offer);
    if (refused) return refused;
    const scratch = mkdtempSync(join(tmpdir(), "jig-probe-"));
    try {
      return await incompatibility(config.harness, scratch, ports.signIn);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  async function claim(offer: Offer) {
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
    return await askClaim(offer, asked);
  }

  /** Ask for a claim that is on disk, as often as it takes: until the hub
   * answers, nobody knows whether this host holds the work. While the hub reads
   * a source again, as it does after each of its starts, it refuses a claim
   * that rests on that source and later serves the same offer again. */
  async function askClaim(
    offer: Offer,
    asked: Parameters<HostHub["claim"]>[0],
  ): Promise<Grant | "refused" | "refused-for-now"> {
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
  async function release(offer: Offer, grant: Grant, reason: ReleaseReason) {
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

  function orderFor(
    offer: Offer,
    grant: Grant,
    target: Extract<Offer["target"], { targetKind: "pickup" }>,
    snapshot: PickupExecuteOrder["payload"]["snapshot"],
  ): PickupExecuteOrder["payload"] {
    const { model, effort, procedure, minutes } = config.execution;
    return {
      workId: grant.workId,
      attempt: grant.attempt,
      authorityGeneration: grant.authorityGeneration,
      repo: offer.repo,
      itemId: target.itemId,
      baseSha: target.baseSha,
      snapshot,
      execution: {
        workspaceRef: WORKSPACE,
        outputDir: OUTPUT,
        procedure,
        model,
        ...(effort ? { effort } : {}),
        deadlineAtMs: clock.now() + minutes * 60_000,
      },
      publicationMode: "proposal-only",
    };
  }

  /** Start the harness under the ledger. It has no order when this returns. The
   * handshake comes first, because the harness waits only two seconds for it. */
  async function launch(
    offer: Offer,
    grant: Grant,
    ledger: LaunchLedger,
    baseSha: string,
  ) {
    const { workId, attempt, leaseId, grantRevision, evidenceRevision } = grant;
    const runId = randomId();
    let session: HarnessSession | undefined;
    let mismatch: string | undefined;
    const outcome = await ledger
      .perform(
        { workId, attempt, leaseId, grantRevision, evidenceRevision },
        {
          effectKind: "launch",
          target: {
            workflow: "pickup",
            model: config.execution.model,
            workspaceDigest: workspaceDigest(offer.repo, baseSha),
            bindingAuthorityGeneration: grant.authorityGeneration,
          },
        },
        async () => {
          slot.write({ phase: "launched", offer, grant });
          try {
            session = await startHarness(
              config.harness,
              rootOf(grant),
              ports.signIn,
            );
          } catch (error) {
            if (!(error instanceof ProgramFailed)) throw error;
            const refusedAtMs = clock.now();
            const reason = error.message.slice(0, 256);
            return {
              refused: { kind: "launch-spawn-failed", refusedAtMs, reason },
            };
          }
          const { name } = session;
          if (name)
            slot.write({ phase: "launched", offer, grant, process: name });
          const startedAtMs = clock.now();
          mismatch = await session.handshake("pickup");
          return {
            applied: {
              kind: "launch-started",
              workerRunId: runId,
              startedAtMs,
            },
          };
        },
      )
      .catch(async (error: unknown) => {
        await session?.end();
        throw error;
      });
    if (session && outcome.state === "running")
      return { session, runId, mismatch };
    await session?.end();
    const { state, code } = outcome;
    log("launch-refused", { workId, attempt, state, code });
    return undefined;
  }

  /** Run the order to its answer, or cancel it when the attempt must stop. */
  async function answerOrHalt(
    session: HarnessSession,
    order: PickupExecuteOrder["payload"],
    refresh: () => Promise<PickupExecuteOrder["payload"]["snapshot"]>,
    { signal, stop }: Halt,
  ): Promise<Answer> {
    const { promise: halted, resolve } = Promise.withResolvers<Answer>();
    const cancel = () => {
      session.cancel(order, signal.reason as CancelReason, clock.now());
      // A cancelled harness answers nothing more. Its end is waited for.
      resolve({ kind: "ended" });
    };
    signal.addEventListener("abort", cancel, { once: true });
    // The harness keeps the deadline itself. This is for one that does not.
    const leftMs = order.execution.deadlineAtMs - clock.now() + CLEANUP_MS;
    const late = setTimeout(() => stop("deadline"), leftMs);
    try {
      return await Promise.race([session.run(order, refresh), halted]);
    } finally {
      clearTimeout(late);
      signal.removeEventListener("abort", cancel);
    }
  }

  /** Carry out a granted attempt, and say how its lease ends. */
  async function work(
    offer: Offer,
    grant: Grant,
    ledger: LaunchLedger,
    halt: Halt,
    lease: KeptLease,
  ): Promise<ReleaseReason> {
    const { signal } = halt;
    const { workId, attempt, target } = grant;
    if (!("targetKind" in target) || target.targetKind !== "pickup")
      throw new ProgramFailed("The hub granted other work than it offered");
    const workspace: Workspace = workspaceOf(offer, grant);
    const evidence = async (name: string, timeoutMs: number) => {
      const limits = { signal, timeoutMs };
      const issue = await readIssue(
        config.gh,
        offer.repo,
        target.itemId,
        limits,
      );
      return workspace.freeze(name, offer, grant, issue, clock.now());
    };
    const { baseSha } = target;
    await workspace.create({ sha: baseSha, base: baseSha }, signal);
    const order = orderFor(offer, grant, target, await evidence("1", READ_MS));
    if (signal.aborted) return "refused-before-launch";
    const started = await launch(offer, grant, ledger, target.baseSha);
    if (!started) return "refused-before-launch";
    const { session, runId, mismatch } = started;
    log("started", { workId, attempt, process: session.name?.pid });
    let reads = 1;
    const refresh = () => {
      reads += 1;
      return evidence(String(reads), REFRESH_MS);
    };
    const answer: Answer =
      mismatch || signal.aborted
        ? { kind: "ended" }
        : await answerOrHalt(session, order, refresh, halt);
    const exitCode = await session.end();
    await aloneInUnit(clock);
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
        files,
        signal,
        obstacle,
        recheck,
      });
    if (signal.aborted)
      return signal.reason === "host-shutdown" ? "host-shutdown" : "stopped";
    return "completed";
  }

  return {
    /** Take an offer, unless something stands against it. True when it was
     * claimed; the attempt is over by then. */
    async take(
      offer: Offer,
      onRunning: (renewNow: () => void) => void,
    ): Promise<"done" | "refused" | "refused-for-now"> {
      const against = await obstacle(offer);
      const { ledger } = ports;
      if (against || !ledger) {
        log("not-claimed", { workId: offer.workId, reason: against });
        return "refused";
      }
      if (shutdown.aborted || config.isPaused()) return "refused";
      const grant = await claim(offer);
      if (typeof grant === "string") return grant;
      const ended = new AbortController();
      const { signal } = ended;
      const stop = (why: CancelReason) => {
        if (signal.aborted) return;
        log("stopping", { workId: grant.workId, reason: why });
        ended.abort(why);
      };
      const onShutdown = () => stop("host-shutdown");
      shutdown.addEventListener("abort", onShutdown, { once: true });
      if (shutdown.aborted) onShutdown();
      let reason: ReleaseReason = "refused-before-launch";
      {
        await using lease = keepLease(hub, clock, grant, stop);
        onRunning(lease.renewNow);
        try {
          reason = await work(offer, grant, ledger, { signal, stop }, lease);
        } catch (error) {
          if (!(error instanceof ProgramFailed)) throw error;
          log("not-started", { workId: grant.workId, reason: error.message });
        } finally {
          shutdown.removeEventListener("abort", onShutdown);
        }
      }
      await release(offer, grant, reason);
      return "done";
    },

    askClaim,
    release,
  };
}
