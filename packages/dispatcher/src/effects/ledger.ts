// Scope: one effect of an attempt, from asking the hub to telling it what
// happened. The dispatcher launches through this, and the publisher pushes and
// opens pull requests through it. Whatever kills this process, an effect is
// afterwards known not to have happened, known to have happened, or uncertain.
// An uncertain one is looked up again until something proves its outcome or
// the owner decides it. Nothing here repeats an effect that may have happened
// (design/hub-protocol/ordering-and-recovery.md, "Unified effect state machine").
import { type KeyObject, randomBytes, sign } from "node:crypto";
import type {
  EffectReserveRequest,
  EffectStatusReply,
  LocalBurnAttestation,
} from "@jig/protocol/contract";
import {
  burnAttestationBytes,
  canonicalText,
  effectDigest,
} from "@jig/protocol/effect-journal";
import { HubRefusal } from "@jig/protocol/enrollment-failure";
import type { SentText } from "@jig/protocol/sent-text";
import { type EffectHub, hubCode, refusedWith } from "./hub.ts";
import {
  type AppliedProof,
  DECIDED,
  type EffectJournal,
  EffectJournalError,
  type EffectTry,
  type Proof,
  type RefusalProof,
  type RuntimeFence,
} from "./journal.ts";
import { isIsolated } from "./isolation.ts";
import { rateRefusal, throttledRefusal } from "./rate-refusal.ts";
import { linuxRuntime, type Runtime } from "./runtime.ts";

/** A write was sent, and the wait for its end failed. */
class EndUnknown extends Error {}

/** An effect that failed this often in one attempt waits for a person. */
export const MAX_TRIES = 3;
const MAX_PROOF_LINKS = 256;
/** A reservation asked for again must last at least this long, so that the hub
 * can still take it when it is consumed. */
const RESERVATION_LEFT_MS = 15_000;
/** The exit code of a worker that is proved gone, when nobody saw it exit. */
const UNSEEN_EXIT = 255;

/** What the hub granted the attempt, as the claim or renewal last said it. */
export interface AttemptLease extends OwnerProof {
  readonly workId: string;
  readonly attempt: number;
  readonly leaseId: string;
  readonly grantRevision: number;
  readonly evidenceRevision: number;
  /** Stop asking about a pickup launch reservation in time to undo its claim. */
  readonly reservationSignal?: AbortSignal | undefined;
}

type Reserve = EffectReserveRequest["payload"];
type OwnerProof = Pick<Reserve, "ownerLeaseId" | "ownerGeneration">;

function ownerProof({ ownerLeaseId, ownerGeneration }: OwnerProof): OwnerProof {
  return {
    ...(ownerLeaseId === undefined ? {} : { ownerLeaseId }),
    ...(ownerGeneration === undefined ? {} : { ownerGeneration }),
  };
}

/** What to do, with the same closed kinds and targets as the hub's. */
export type Effect = Reserve extends infer Each
  ? Each extends Reserve
    ? Pick<Each, "effectKind" | "target">
    : never
  : never;

/** How a hand-over ended. If it throws, nobody knows. */
export type HandedOver =
  | {
      readonly applied: AppliedProof;
      readonly code?: typeof TRACKER_WRITE_RECEIPT;
    }
  | { readonly refused: RefusalProof };

/** A write that was sent, and whose end the destination shows only later. The
 * ledger's turn does not wait for `shown`; if that throws, nobody knows. */
export interface ShownLater {
  readonly shown: () => Promise<HandedOver>;
}

/** Local evidence that the tracker answered a mutation, rather than a read. */
export const TRACKER_WRITE_RECEIPT = "tracker-write-receipt";

/** What the destination shows of an effect that may have happened. Say nothing
 * unless it proves something: a branch that has not moved proves nothing. The
 * hub takes a fence only if its runtime handle is named after the launch's
 * invocation. */
export type Observation =
  | { readonly applied: AppliedProof }
  | { readonly fenced: RuntimeFence }
  | undefined;

type EffectOutcome =
  | {
      readonly state: "applied" | "refused" | "absent" | "running";
      readonly proof: Proof;
      readonly reported: boolean;
    }
  | {
      readonly state: "not-started" | "uncertain";
      readonly code: string;
      readonly reported: boolean;
      /** Why the hub refused the effect, in its own words. */
      readonly reason?: string;
      /** When the hub says that asking again can help. */
      readonly retryMs?: number;
    }
  /** Every try failed. Only a person decides on another. */
  | { readonly state: "waiting-for-person"; readonly tries: number };

export interface LedgerOptions {
  readonly journal: EffectJournal;
  readonly hub: EffectHub;
  readonly identity: () => {
    readonly instanceId: string;
    readonly hostId: string;
    readonly incarnation: string;
    readonly key: KeyObject;
  };
  readonly now: () => number;
  /** Look at the destination of an effect this host may have handed over. If
   * it throws, it has seen nothing. */
  readonly observe: (effect: EffectTry) => Promise<Observation>;
  /** An excerpt of the text this effect sent, and who hears that it is lost. */
  readonly sentText?: (effect: EffectTry) => SentText | undefined;
  readonly onTextLost?: (effect: EffectTry, error: unknown) => void;
  /** What the machine knows of its own restarts and the service's. A launch
   * must start its worker as a child of this process, or they prove nothing. */
  readonly runtime?: Runtime;
  /** Additional configured runner models known to run in verified isolation
   * (such as a custom-endpoint Claude Code runner's provider model). */
  readonly isolatedModels?: ReadonlySet<string>;
}

const hex = () => randomBytes(16).toString("hex");

/** The hub says it also when it stored what was asked and only its answer came
 * too late. */
const LATE = "deadline-passed";

/** Refusals and lost answers that say nothing of the effect. */
const PASSING = new Set([
  "hub-unreachable",
  "unverified-reply",
  "hub-busy",
  "rate-limited",
  "recovery-paused",
  "quarantine-active",
  LATE,
  "withdrawn-before-handoff",
  "never-reserved",
  "stale-revision",
]);

/** A transient refusal does not spend the effect's retry budget. */
const costsNothing = ({ step, code, proof }: EffectTry): boolean =>
  (step === "not-started" && PASSING.has(code ?? "")) ||
  (step === "refused" && rateRefusal(proof));

/** Whether this is the exit of the very worker that the launch started. */
const endsRun = (effect: EffectTry, proof: AppliedProof): boolean =>
  proof.kind === "launch-exited" &&
  effect.started?.kind === "launch-started" &&
  proof.workerRunId === effect.started.workerRunId;

/** An attempt does each of these once, and once for each review thread and for
 * each title of an issue that it files. */
const slotOf = ({ effectKind, target }: Effect): string =>
  [
    effectKind,
    ...("action" in target ? [target.action] : []),
    ...("threadId" in target && target.threadId ? [target.threadId] : []),
    ...("sourceInstanceId" in target && "titleDigest" in target
      ? [target.titleDigest]
      : []),
  ].join(":");

function outcome(effect: EffectTry): EffectOutcome {
  const { step, proof, code, reported } = effect;
  switch (step) {
    case "running":
    case "applied":
    case "refused":
    case "absent":
      if (proof) return { state: step, proof, reported };
      break;
    case "uncertain":
      return { state: step, code: code ?? "crash-after-handoff", reported };
    case "handed-over":
      return { state: "uncertain", code: "crash-after-handoff", reported };
  }
  return { state: "not-started", code: code ?? step, reported };
}

const withoutKey = (request: Reserve) =>
  canonicalText({ ...request, idempotencyKey: "" });

/** The last try, when it is still this process's own open question for the same
 * write: its key gets the reservation that the hub may have stored for it. */
const openTry = (
  tries: readonly EffectTry[],
  slot: string,
  incarnation: string,
  request: Reserve,
): EffectTry | undefined =>
  tries
    .slice(-1)
    .find(
      (last) =>
        slot !== "launch" &&
        last.step === "reserving" &&
        last.incarnation === incarnation &&
        withoutKey(last.request) === withoutKey(request),
    );

/** How far a try got at the hub. */
interface Asked {
  readonly effect: EffectTry;
  readonly refusal?: HubRefusal;
  readonly lapsed?: boolean;
}

/** The outcome with what the hub said of its refusal. The journal keeps only
 * the code, so a later look at the same try has no more than that. */
function explained(ended: EffectOutcome, refusal?: HubRefusal): EffectOutcome {
  if (ended.state !== "not-started" || refusal?.code !== ended.code)
    return ended;
  const { message: reason, retryMs } = refusal;
  return { ...ended, reason, ...(retryMs === undefined ? {} : { retryMs }) };
}

export function effectLedger(options: LedgerOptions) {
  const { journal, hub, now, runtime = linuxRuntime() } = options;
  let turn: Promise<unknown> = Promise.resolve();
  /** The tries whose end this process waits for outside the turn. Whoever has
   * the turn leaves them alone: they are no crash. */
  const inFlight = new Set<number>();

  /** Two calls at once could each take the other's open effect for a crash. */
  function inTurn<T>(run: () => Promise<T>): Promise<T> {
    const next = turn.then(run, run);
    turn = next.catch(() => undefined);
    return next;
  }

  function named(effect: EffectTry) {
    const { reservationId, invocationId } = effect;
    if (!reservationId || !invocationId)
      throw new EffectJournalError("out-of-order", "Nothing was consumed");
    return { reservationId, invocationId };
  }

  async function reconcile(
    effect: EffectTry,
    step: string,
    report:
      | { resolution: "confirmed-applied"; appliedProof: AppliedProof }
      | { resolution: "definite-refusal"; refusalProof: RefusalProof }
      | {
          resolution: "confirmed-absent";
          absenceEvidence: RuntimeFence | LocalBurnAttestation;
        },
  ) {
    const names = named(effect);
    return await hub.reconcile({
      idempotencyKey: `reconcile:${names.reservationId}:${step}`,
      ...names,
      ...report,
    });
  }

  async function abandon(
    effect: EffectTry,
    reservationId: string,
    signal?: AbortSignal,
  ) {
    const { workId, attempt } = effect.request;
    await hub.abandon(
      {
        idempotencyKey: `abandon:${reservationId}`,
        reservationId,
        workId,
        attempt,
        reason: "superseded-before-consume",
      },
      signal,
    );
    return journal.reported(effect);
  }

  /** Tell the hub what the write said. A person can be asked without it. */
  async function tellText(effect: EffectTry, names: ReturnType<typeof named>) {
    try {
      const sent = options.sentText?.(effect);
      if (sent) await hub.sentText({ ...names, sent });
    } catch (error) {
      options.onTextLost?.(effect, error);
    }
  }

  /** Hand an effect that nothing settles to the owner, once, and take over
   * the owner's decision when there is one. */
  async function escalate(effect: EffectTry): Promise<EffectTry> {
    const names = named(effect);
    const { state } = await hub.status({ reservationId: names.reservationId });
    if (state === DECIDED)
      return journal.reported(
        journal.move(effect, "uncertain", { code: DECIDED }),
      );
    if (state === "escalated") return journal.reported(effect);
    await tellText(effect, names);
    const damaged = effect.code === "local-journal-corrupt";
    await hub.escalate({
      idempotencyKey: `escalate:${names.reservationId}`,
      ...names,
      reason: damaged ? "local-journal-corrupt" : "crash-after-handoff",
      observedStateSummary: damaged
        ? "The host's journal does not hold what the hub has recorded of it."
        : "The effect was handed over, and nothing proves its outcome.",
      escalatedAtMs: now(),
    });
    return journal.reported(effect);
  }

  /** Sign that this invocation was burned before any hand-over, or undefined
   * when this host's journal is not one to swear by. */
  function attestation(
    effect: EffectTry,
    status: EffectStatusReply["payload"],
  ): LocalBurnAttestation | undefined {
    const { instanceId, hostId, key } = options.identity();
    const { incarnation } = effect;
    const { lastAnchoredJournalSeq: seq, lastAnchoredTipDigest: digest } =
      status;
    const links = journal.links(incarnation);
    const tip = journal.tip(incarnation);
    const burned = links.find(
      (link) =>
        link.entryKind === "burned-unused" &&
        link.invocationId === effect.invocationId,
    );
    if (seq === undefined || !digest || !burned || !journal.intact())
      return undefined;
    // The digest of the entry at `at`, as the one after it recorded it.
    const digestAt = (at: number) => links[at]?.prevDigest ?? tip.digest;
    if (seq > tip.seq || digestAt(seq) !== digest) return undefined;
    const base = Math.min(seq, burned.seq - 1);
    const chainProof = links.slice(base);
    if (chainProof.length > MAX_PROOF_LINKS) return undefined;
    const proof: Omit<LocalBurnAttestation, "signature"> = {
      kind: "local-burn-attestation",
      instanceId,
      hostId,
      incarnation,
      ...named(effect),
      baseAnchorSeq: base,
      baseAnchorDigest: digestAt(base),
      anchoredTipSeq: seq,
      anchoredTipDigest: digest,
      journalSeq: burned.seq,
      journalPrevDigest: burned.prevDigest,
      checkpointKind: "os-monotonic-counter",
      checkpointSeq: tip.seq,
      checkpointTipDigest: tip.digest,
      chainProof,
      burnedAtMs: burned.recordedAtMs,
    };
    const signature = sign(null, burnAttestationBytes(proof), key);
    return { ...proof, signature: signature.toString("base64url") };
  }

  /** Free the targets of an effect this host knows it never handed over. */
  async function settleUnstarted(
    effect: EffectTry,
    signal?: AbortSignal,
  ): Promise<EffectTry> {
    const { reservationId } = effect;
    if (!reservationId) return journal.reported(effect);
    const status = await hub.status({ reservationId }, signal);
    if (status.state === "reserved")
      return abandon(effect, reservationId, signal);
    if (status.state !== "possibly-started" && status.state !== "possibly-sent")
      return journal.reported(effect);
    const proof = attestation(effect, status);
    if (!proof)
      return escalate(
        journal.move(effect, "uncertain", { code: "local-journal-corrupt" }),
      );
    await reconcile(
      effect,
      `absent:${proof.anchoredTipSeq}:${proof.checkpointSeq}`,
      { resolution: "confirmed-absent", absenceEvidence: proof },
    );
    return journal.reported(effect);
  }

  async function reportApplied(effect: EffectTry): Promise<EffectTry> {
    const { started } = effect;
    const proof = effect.proof as AppliedProof;
    if (started)
      await reconcile(effect, "started", {
        resolution: "confirmed-applied",
        appliedProof: started,
      });
    if (effect.step === "applied")
      await reconcile(effect, started ? "exited" : "applied", {
        resolution: "confirmed-applied",
        appliedProof: proof,
      });
    return journal.reported(effect);
  }

  /** Tell the hub an outcome this host knows. Every key is fixed, so an answer
   * that was lost is simply asked for again. */
  async function report(
    effect: EffectTry,
    signal?: AbortSignal,
  ): Promise<EffectTry> {
    switch (effect.step) {
      case "running":
      case "applied":
        return await reportApplied(effect);
      case "refused":
        await reconcile(effect, "refused", {
          resolution: "definite-refusal",
          refusalProof: effect.proof as RefusalProof,
        });
        return journal.reported(effect);
      case "absent":
        await reconcile(effect, "fenced", {
          resolution: "confirmed-absent",
          absenceEvidence: effect.proof as RuntimeFence,
        });
        return journal.reported(effect);
      case "uncertain":
        return await escalate(effect);
      default:
        return await settleUnstarted(effect, signal);
    }
  }

  function applied(
    effect: EffectTry,
    proof: AppliedProof,
    code?: typeof TRACKER_WRITE_RECEIPT,
  ): EffectTry {
    return proof.kind === "launch-started"
      ? journal.move(effect, "running", { proof, started: proof })
      : journal.move(effect, "applied", { proof, ...(code && { code }) });
  }

  /** A launch by an earlier incarnation whose place has ended. Its worker and
   * its launcher are both gone, and no other process can use its spent launch:
   * nothing can still start the worker. */
  function gone(effect: EffectTry): Observation {
    const { place, started, incarnation } = effect;
    const { incarnation: current } = options.identity();
    // This process sees the end of its own launches, and their exit code.
    if (!place || incarnation === current) return undefined;
    const ended = runtime.ended(
      place,
      place.isolated === true || isIsolated(effect.request),
    );
    if (!ended) return undefined;
    const at = now();
    if (effect.step === "running" && started?.kind === "launch-started")
      return {
        applied: {
          kind: "launch-exited",
          workerRunId: started.workerRunId,
          exitCode: UNSEEN_EXIT,
          zeroLiveProcesses: true,
          exitedAtMs: at,
        },
      };
    const { invocationId } = named(effect);
    return {
      fenced: {
        kind: "runtime-fence",
        previousIncarnation: incarnation,
        currentIncarnation: current,
        workerRunId: invocationId,
        runtimeHandleId: `${ended}:${invocationId}`,
        fenceKind: "cgroup-exited",
        observedProcesses: 0,
        terminalExitObservedAtMs: at,
        checkedAtMs: at,
      },
    };
  }

  /** What proves the outcome of an effect that may have happened. */
  async function look(effect: EffectTry): Promise<Observation> {
    const seen = await options.observe(effect).catch(() => undefined);
    const usable =
      seen &&
      "applied" in seen &&
      (effect.step === "running"
        ? endsRun(effect, seen.applied)
        : // The hub lets an escalated launch end, and no longer start.
          effect.step === "handed-over" || effect.slot !== "launch");
    return usable || (seen && "fenced" in seen && effect.step !== "running")
      ? seen
      : gone(effect);
  }

  /** Write down the outcome of an effect that may have happened, if one shows. */
  async function lookedFor(effect: EffectTry): Promise<EffectTry | undefined> {
    const seen = await look(effect);
    if (!seen) return undefined;
    return "applied" in seen
      ? applied(effect, seen.applied)
      : journal.move(effect, "absent", { proof: seen.fenced });
  }

  /** A released lease or vanished harness alone says nothing about a worker. */
  function launchEnded(workId: string, attempt: number): boolean {
    const tries = journal.tries(workId, attempt, "launch");
    return (
      tries.length > 0 &&
      tries.every(
        ({ step, proof }) =>
          step === "not-started" ||
          (step === "applied" &&
            proof?.kind === "launch-exited" &&
            proof.zeroLiveProcesses) ||
          (step === "absent" && proof?.kind === "runtime-fence") ||
          (step === "refused" && proof?.kind === "launch-spawn-failed"),
      )
    );
  }

  /** Give an effect that a crash or a lost answer left open its outcome. This
   * changes only the journal; `report` tells the hub. */
  async function resolve(
    effect: EffectTry,
    signal?: AbortSignal,
  ): Promise<EffectTry> {
    switch (effect.step) {
      case "reserving": {
        const { idempotencyKey } = effect.request;
        try {
          const { reservationId } = await hub.status(
            { idempotencyKey },
            signal,
          );
          return journal.move(effect, "not-started", {
            reservation: reservationId,
            code: effect.code ?? "never-consumed",
          });
        } catch (error) {
          if (!refusedWith(error, "not-found")) throw error;
          // A reservation still on its way expires, and nobody knows its name.
          return journal.move(effect, "not-started", {
            code: effect.code ?? "never-reserved",
          });
        }
      }
      case "reserved":
        return journal.move(effect, "not-started", { code: "never-consumed" });
      case "consuming":
        return journal.burn(effect, now(), "never-handed-over");
      case "handed-over":
      case "running":
      case "uncertain": {
        const seen = await lookedFor(effect);
        if (seen) return seen;
        return effect.step === "handed-over"
          ? journal.move(effect, "uncertain", { code: "crash-after-handoff" })
          : effect;
      }
      default:
        return effect;
    }
  }

  /** Resolve and report, as far as the hub can be reached. */
  async function close(
    effect: EffectTry,
    signal?: AbortSignal,
  ): Promise<EffectTry> {
    let latest = effect;
    try {
      latest = await resolve(effect, signal);
      return await report(latest, signal);
    } catch (error) {
      // A signed refusal ends this pickup's reservation wait. Keep the
      // journal open so release can replay any unfinished settlement.
      if (
        signal &&
        error instanceof HubRefusal &&
        (effect.step === "reserving" || latest.code === "never-consumed")
      )
        return { ...latest, code: error.code };
      if (
        hubCode(error) !== "reconciliation-proof-invalid" ||
        !latest.proof ||
        latest.step === "uncertain"
      )
        return latest;
    }
    try {
      // The owner's decision closed the effect, so it needs no proof any more.
      const { reservationId } = named(latest);
      const { state } = await hub.status({ reservationId });
      if (state === DECIDED) return journal.reported(latest);
      // The hub takes a fence only from the incarnation that saw it, so one
      // that an earlier incarnation could not report is looked for again.
      const { proof } = latest;
      const isAnothers =
        proof?.kind === "runtime-fence" &&
        proof.currentIncarnation !== options.identity().incarnation;
      latest = journal.move(latest, "uncertain", { code: "proof-refused" });
      if (isAnothers) latest = await resolve(latest);
      // Without a proof that the hub takes, the owner decides.
      return await report(latest);
    } catch (error) {
      hubCode(error);
      return latest;
    }
  }

  /** Close what a crash or a lost answer left, and not what is in flight. */
  const closeIdle = async (effect: EffectTry, signal?: AbortSignal) =>
    inFlight.has(effect.tryId) ? effect : await close(effect, signal);

  /** Get the reservation of a try. Without `anchorSeq` there is none to consume.
   * `lapsed` says that the one of an earlier request can no longer be. */
  async function reserve(
    begun: EffectTry,
    isRepeat: boolean,
    signal?: AbortSignal,
  ): Promise<Asked & { readonly anchorSeq?: number }> {
    let effect = begun;
    try {
      const { reservationId, expiresAtMs } = await hub.reserve(
        begun.request,
        signal,
      );
      effect = journal.move(effect, "reserved", { reservation: reservationId });
      const { lastAnchoredJournalSeq, state, serverTimeMs } = await hub.status(
        { reservationId },
        signal,
      );
      if (
        isRepeat &&
        (state !== "reserved" ||
          expiresAtMs - serverTimeMs < RESERVATION_LEFT_MS)
      )
        return {
          effect: journal.move(effect, "not-started", { code: LATE }),
          lapsed: true,
        };
      return { effect, anchorSeq: lastAnchoredJournalSeq ?? 0 };
    } catch (error) {
      return unreserved(effect, error, isRepeat, signal);
    }
  }

  /** What a failed request for a reservation leaves of its try. */
  function unreserved(
    effect: EffectTry,
    error: unknown,
    isRepeat: boolean,
    signal?: AbortSignal,
  ): Asked {
    const code = hubCode(error);
    if (!(error instanceof HubRefusal)) return { effect };
    if (effect.step === "reserving" && (isRepeat || code === LATE) && !signal)
      // The reservation may be stored, also when the hub refuses to look for
      // it now. The try stays open until its key says.
      return {
        effect: journal.move(effect, "reserving", { code }),
        refusal: error,
      };
    return effect.step === "reserving" || signal || PASSING.has(code)
      ? {
          effect: journal.move(effect, "not-started", { code }),
          refusal: error,
        }
      : { effect };
  }

  /** Reserve and consume. Returns the try once it is admitted, or how far it
   * got. Nothing has been handed over either way. */
  async function admit(
    begun: EffectTry,
    digest: string,
    signal?: AbortSignal,
    isRepeat = false,
  ): Promise<Asked & { readonly expiresAtMs?: number }> {
    const { anchorSeq, ...held } = await reserve(begun, isRepeat, signal);
    const { reservationId } = held.effect;
    if (anchorSeq === undefined || !reservationId) return held;
    const { request } = begun;
    const invocationId = hex();
    const effect = journal.pending(held.effect, invocationId, now());
    try {
      const { incarnation } = effect;
      const tip = journal.tip(incarnation);
      const { target } = request;
      const receipt = await hub.consume({
        workId: request.workId,
        attempt: request.attempt,
        leaseId: request.leaseId,
        grantRevision: request.grantRevision,
        expectedEvidenceRevision: request.expectedEvidenceRevision,
        reservationId,
        invocationId,
        journalTipSeq: tip.seq,
        journalTipDigest: tip.digest,
        anchorExtension: journal.links(incarnation, anchorSeq),
        ...ownerProof(request),
        ...("patchDigest" in target ? { patchDigest: target.patchDigest } : {}),
      });
      const { instanceId, hostId } = options.identity();
      const admitted =
        receipt.reservationId === reservationId &&
        receipt.invocationId === invocationId &&
        receipt.effectDigest === digest &&
        receipt.instanceId === instanceId &&
        receipt.hostId === hostId &&
        receipt.incarnation === incarnation &&
        now() < receipt.receiptExpiresAtMs;
      return {
        effect,
        ...(admitted ? { expiresAtMs: receipt.receiptExpiresAtMs } : {}),
      };
    } catch (error) {
      return {
        effect: journal.burn(effect, now(), hubCode(error)),
        ...(error instanceof HubRefusal ? { refusal: error } : {}),
      };
    }
  }

  /** Ask the hub to admit a write, under the key of its open try when there is
   * one. `ended` is the outcome when it is not admitted. */
  async function ask(
    slot: string,
    request: Reserve,
    open: EffectTry | undefined,
    signal?: AbortSignal,
  ): Promise<
    | { readonly ended: EffectOutcome }
    | { readonly effect: EffectTry; readonly expiresAtMs: number }
  > {
    const { incarnation } = options.identity();
    const digest = request.effectDigest;
    const begin = () => journal.begin(slot, incarnation, request);
    let asked = await admit(open ?? begin(), digest, signal, !!open);
    if (asked.lapsed) {
      const closed = await close(asked.effect);
      // Until the hub has given it up, the reservation holds its targets.
      if (!closed.reported) return { ended: outcome(closed) };
      asked = await admit(begin(), digest);
    }
    const { expiresAtMs, effect, refusal } = asked;
    if (expiresAtMs !== undefined) return { effect, expiresAtMs };
    // The same write asks again with the same key.
    if (
      slot !== "launch" &&
      effect.step === "reserving" &&
      PASSING.has(effect.code ?? "")
    )
      return { ended: explained(outcome(effect), refusal) };
    return {
      ended: explained(outcome(await close(effect, signal)), refusal),
    };
  }

  /** The end of an effect that was tried before, if it allows no new try. */
  async function earlier(
    tries: readonly EffectTry[],
    digest: string,
    signal?: AbortSignal,
  ): Promise<EffectOutcome | undefined> {
    const last = tries.at(-1);
    if (!last) return undefined;
    const closed =
      last.reported && (last.step !== "uncertain" || last.code === DECIDED)
        ? last
        : await closeIdle(last, signal);
    const result = outcome(closed);
    if (
      result.state === "running" ||
      result.state === "applied" ||
      result.state === "absent"
    )
      return closed.request.effectDigest === digest
        ? result
        : { state: "not-started", code: "effect-forbidden", reported: true };
    // Until the hub has recorded its end, the effect still holds its targets.
    if (!closed.reported) return result;
    // The owner decided it. The hub knows how, and admits a repeat or not.
    if (result.state === "uncertain" && closed.code !== DECIDED) return result;
    if (PASSING.has(closed.code ?? "") && !closed.reservationId) {
      journal.drop(closed);
      return undefined;
    }
    const charged = [...tries.slice(0, -1), closed].filter(
      (prior) =>
        !costsNothing(prior) &&
        // A pickup still waiting on its reservation has had no launch try.
        !(signal && prior.code === "never-consumed"),
    ).length;
    return charged >= MAX_TRIES
      ? { state: "waiting-for-person", tries: charged }
      : undefined;
  }

  /** Where a launch is handed over. */
  function placeOf({ slot, request }: EffectTry) {
    const here = slot === "launch" ? runtime.here() : undefined;
    return here && isIsolated(request, options.isolatedModels)
      ? { ...here, isolated: true }
      : here;
  }

  async function run(
    lease: AttemptLease,
    asked: Effect,
    handOver: (effect: EffectTry) => Promise<HandedOver | ShownLater>,
    beforeHandOver?: () => Promise<void>,
    beforeReserve?: () => Promise<void>,
    sent?: (ShownLater & { readonly spent: EffectTry })[],
  ): Promise<EffectOutcome> {
    const { workId, attempt, reservationSignal } = lease;
    const slot = slotOf(asked);
    const digest = effectDigest({ ...asked, workId, attempt });
    const { incarnation } = options.identity();
    const request = {
      ...asked,
      workId,
      attempt,
      idempotencyKey: `reserve:${hex()}`,
      leaseId: lease.leaseId,
      grantRevision: lease.grantRevision,
      expectedEvidenceRevision: lease.evidenceRevision,
      ...ownerProof(lease),
      effectDigest: digest,
    } as Reserve;
    const tries = journal.tries(workId, attempt, slot);
    const open = reservationSignal
      ? undefined
      : openTry(tries, slot, incarnation, request);
    const before = !open && (await earlier(tries, digest, reservationSignal));
    if (before) return before;
    if (beforeReserve) await beforeReserve();
    if (reservationSignal?.aborted)
      return { state: "not-started", code: LATE, reported: true };
    const asking = await ask(slot, request, open, reservationSignal);
    if ("ended" in asking) return asking.ended;
    const { effect, expiresAtMs } = asking;
    try {
      if (beforeHandOver) await beforeHandOver();
    } catch (error) {
      // The durable journal still says consuming. Prove the admission unused
      // before returning the check's failure to its caller.
      await close(journal.burn(effect, now(), "withdrawn-before-handoff"));
      throw error;
    }
    if (now() >= expiresAtMs)
      return outcome(await close(journal.burn(effect, now(), LATE)));
    const spent = journal.spend(effect, now(), placeOf(effect));
    return await finish(spent, async () => {
      const result = await handOver(spent);
      if (!("shown" in result)) return result;
      if (!sent) return await result.shown();
      inFlight.add(spent.tryId);
      sent.push({ ...result, spent });
      return undefined;
    });
  }

  /** Write down how a hand-over ended, and tell the hub. Without an end it is
   * in flight, and another turn finishes it. */
  async function finish(
    spent: EffectTry,
    end: () => Promise<HandedOver | undefined>,
  ): Promise<EffectOutcome> {
    let ended: EffectTry;
    try {
      const result = await end();
      if (!result) return outcome(spent);
      ended =
        "applied" in result
          ? applied(spent, result.applied, result.code)
          : journal.move(spent, "refused", { proof: result.refused });
    } catch (error) {
      const { effectKind } = spent.request;
      const proof = throttledRefusal(error, effectKind, now());
      // Else it may have happened. Ask the destination, and else the owner.
      if (!proof) return outcome(await close(spent));
      ended = journal.move(spent, "refused", { proof });
    }
    return outcome(await close(ended));
  }

  return {
    /** Make one effect of an attempt, at most once. A repeated call returns
     * what is known of the first, and hands nothing over again. */
    perform: (
      lease: AttemptLease,
      effect: Effect,
      handOver: (effect: EffectTry) => Promise<HandedOver>,
      beforeHandOver?: () => Promise<void>,
      beforeReserve?: () => Promise<void>,
    ) =>
      inTurn(() => run(lease, effect, handOver, beforeHandOver, beforeReserve)),

    /** Like `perform`, for a write that its destination may show only minutes
     * later. The wait for that takes no turn, so the host's other effects go
     * on. Until it ends, nothing else settles this one effect; a process that
     * ends meanwhile leaves it to the next one's `recover`. */
    async performShownLater(
      lease: AttemptLease,
      effect: Effect,
      handOver: (effect: EffectTry) => Promise<HandedOver | ShownLater>,
      beforeHandOver?: () => Promise<void>,
    ): Promise<EffectOutcome> {
      const sent: (ShownLater & { readonly spent: EffectTry })[] = [];
      const outcome = await inTurn(() =>
        run(lease, effect, handOver, beforeHandOver, undefined, sent),
      );
      const [later] = sent;
      if (!later) return outcome;
      const { spent, shown } = later;
      // The write was sent, so no error of the wait may say that it was not.
      const end = (async () => shown())().catch((error: unknown) => {
        throw new EndUnknown("The write's end is not known", { cause: error });
      });
      await end.catch(() => undefined);
      return await inTurn(() => {
        inFlight.delete(spent.tryId);
        return finish(spent, () => end);
      });
    },

    /** The worker ended and nothing of it still runs. */
    exited: (
      workId: string,
      attempt: number,
      proof: Extract<AppliedProof, { kind: "launch-exited" }>,
    ) =>
      inTurn(async () => {
        const last = journal.tries(workId, attempt, "launch").at(-1);
        if (!last || !endsRun(last, proof))
          throw new EffectJournalError("out-of-order", "That run is unknown");
        // It is said again when the disk refused what followed.
        const isNew = last.step === "running";
        return outcome(await close(isNew ? applied(last, proof) : last));
      }),

    /** After a start, and from time to time while it returns any effect: look
     * for the end of every open effect and tell the hub. One that fails keeps
     * its `error` and its place here, and the others go on. */
    recover: () =>
      inTurn(async () => {
        const found: {
          effect: EffectTry;
          outcome: EffectOutcome;
          error?: unknown;
        }[] = [];
        for (const open of journal.unsettled())
          try {
            const effect = await closeIdle(open);
            found.push({ effect, outcome: outcome(effect) });
          } catch (error) {
            found.push({ effect: open, outcome: outcome(open), error });
          }
        return found;
      }),

    /** Every effect this host tried in an attempt, oldest first. */
    history: (workId: string, attempt: number) =>
      journal.tries(workId, attempt),

    launchEnded,

    /** Look on this machine alone whether every launch of an attempt ended, and
     * write it down. The hub hears of it from the next `recover`. It takes no
     * turn, because the one before it may wait for the hub: a move that comes
     * between is refused by the journal, and the caller looks again. */
    async lookForLaunchEnd(workId: string, attempt: number): Promise<boolean> {
      for (const launch of journal.tries(workId, attempt, "launch"))
        if (["handed-over", "running", "uncertain"].includes(launch.step))
          await lookedFor(launch);
      return launchEnded(workId, attempt);
    },
  };
}

export type EffectLedger = ReturnType<typeof effectLedger>;
