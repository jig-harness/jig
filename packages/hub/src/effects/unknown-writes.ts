// Scope: settling a write whose outcome nobody saw. The Hub looks at GitHub
// again and records by itself only that the write is there. What is missing
// proves nothing, so then a person who may operate the repository answers, bound
// to that write and to what GitHub shows at that moment. Both go through the
// owner's one decision (storage/operator-resolution.ts), which frees what the
// write held and never makes it.
import {
  WRITE_LINE_LENGTH,
  WRITE_LINES,
  type WriteAnswer,
} from "@jig/protocol/write-check";
import { digestBytes } from "../recovery-log/integrity.ts";
import type { RecoveredHubStorage } from "../storage/recovered.ts";
import { canonicalJson } from "../storage/records.ts";
import type { ForgeReader } from "./forge-reading.ts";
import {
  type ReadingBounds,
  readWrite,
  sentLines,
  type WriteReading,
} from "./write-reading.ts";

/** Who decided when the Hub found the write itself. No person can have it. */
export const FOUND_BY_HUB = "jig:hub";

/** A host waits five minutes for a push and twenty seconds for any other write.
 * Git can go on with a push after the host gave up, but it moves the branch only
 * from where it was, so it is never made twice. Before the host writes again it
 * looks for the first write once more. */
export const ARRIVES_WITHIN_MS = 600_000;

type Storage = Pick<
  RecoveredHubStorage,
  "describedEffect" | "commitBehind" | "resolveEffect"
>;
type Described = NonNullable<ReturnType<Storage["describedEffect"]>>;
type Bounds = Omit<ReadingBounds, "nowMs">;

export interface UnknownWritesOptions {
  readonly hub: Storage;
  readonly forge?: ForgeReader | undefined;
  readonly now: () => number;
}

/** What a person sees of the write before they answer. */
export interface CheckedWrite {
  readonly state: "waiting" | "settled";
  readonly sent: string[];
  readonly sentAtMs: number | null;
  readonly shown: { lines: string[]; url: string | null } | null;
  readonly evidence: string | null;
  readonly answers: WriteAnswer[];
  readonly absentFromMs: number | null;
  readonly machineRevoked: boolean;
}

export type AnswerRefusal =
  /** GitHub shows something else now, or someone settled it first. */
  | "stale-revision"
  /** GitHub gave no answer to compare with. */
  | "dependency-unavailable"
  | "effect-forbidden";

const clipped = (lines: readonly string[]) =>
  lines.slice(0, WRITE_LINES).map((line) => line.slice(0, WRITE_LINE_LENGTH));

/** A launch is settled by its host, and a merge by its own card. */
const isWrite = ({ effectKind }: Described) =>
  effectKind !== "launch" && effectKind !== "pr.merge";

const summaryOf = (reading: WriteReading) =>
  `GitHub: ${reading.lines.join(" ")}`
    .slice(0, WRITE_LINE_LENGTH)
    .toWellFormed();

/** Why nothing of a missing write can still depart, and none can arrive. */
const absenceOf = ({ effectKind, hostRevoked, invocationId }: Described) => ({
  senderExclusionProof: hostRevoked
    ? "The host is revoked. The person who answered confirmed that its machine is off or that nothing on it still sends this write."
    : "The host itself reported the write as ended without an answer, and the person who answered confirmed that nothing still sends it.",
  destinationExclusionProof:
    invocationId === null
      ? "The Hub never let the machine begin this write."
      : `It was handed over more than ${ARRIVES_WITHIN_MS / 60_000} minutes before the answer, longer than a host waits for any request, and GitHub did not show it then.${effectKind === "git.push" ? " Should Git still go on with this push, its lease moves the branch only from where it was before, so it cannot be made twice." : ""}`,
});

export function unknownWrites({ hub, forge, now }: UnknownWritesOptions) {
  async function read(
    reservationId: string,
    { target, handedOverAtMs, invocationId }: Described,
    bounds: Bounds,
  ): Promise<WriteReading | undefined> {
    if (!forge) return undefined;
    const reading = await readWrite(
      forge,
      {
        target,
        sentAtMs: handedOverAtMs,
        pushedCommit: hub.commitBehind(reservationId),
      },
      { ...bounds, nowMs: now() },
    );
    if (!reading || invocationId !== null) return reading;
    // The Hub never let the machine begin it, so nothing there is this write.
    const { proof: _, ...rest } = reading;
    return { ...rest, plain: false };
  }

  /** Record that the write is there, when GitHub shows this very write. */
  async function found(
    reservationId: string,
    reading: WriteReading | undefined,
  ): Promise<boolean> {
    const { invocationId, state } = hub.describedEffect(reservationId) ?? {};
    if (!reading?.plain || !reading.proof || state !== "escalated")
      return false;
    const result = await hub.resolveEffect({
      reservationId,
      invocationId: invocationId ?? null,
      operatorId: FOUND_BY_HUB,
      externalCheckSummary: summaryOf(reading),
      decision: "applied",
      proof: reading.proof,
    });
    return result.ok;
  }

  const evidenceOf = (
    reservationId: string,
    { invocationId, hostRevoked }: Described,
    { lines, url, facts, proof }: WriteReading,
  ) =>
    digestBytes(
      new TextEncoder().encode(
        canonicalJson([
          reservationId,
          invocationId,
          hostRevoked,
          lines,
          url,
          facts,
          // The moment of the look is no part of what it showed.
          proof ? { ...proof, observedAtMs: 0 } : null,
        ]),
      ),
    );

  function absentFrom({ handedOverAtMs, invocationId }: Described) {
    const from =
      invocationId === null ? 0 : (handedOverAtMs ?? 0) + ARRIVES_WITHIN_MS;
    return from > now() ? from : null;
  }

  function answersTo(
    effect: Described,
    reading: WriteReading | undefined,
  ): WriteAnswer[] {
    if (!reading) return [];
    return [
      ...(reading.proof ? (["arrived"] as const) : []),
      ...(!reading.plain && absentFrom(effect) === null
        ? (["did-not-arrive"] as const)
        : []),
    ];
  }

  function told(
    reservationId: string,
    effect: Described,
    reading: WriteReading | undefined,
  ): CheckedWrite {
    const waits = effect.state === "escalated";
    return {
      state: waits ? "waiting" : "settled",
      sent: clipped(sentLines(effect.target)),
      sentAtMs: effect.handedOverAtMs,
      shown: reading
        ? { lines: clipped(reading.lines), url: reading.url }
        : null,
      evidence:
        waits && reading ? evidenceOf(reservationId, effect, reading) : null,
      answers: waits ? answersTo(effect, reading) : [],
      absentFromMs: waits && reading ? absentFrom(effect) : null,
      machineRevoked: effect.hostRevoked,
    };
  }

  return {
    /** Look at a write that is about to become a question. `settle` records
     * what the look proved, once the write is one. A look that fails never
     * keeps the write from becoming one, and one whose record fails leaves it
     * to the next look. */
    async before(reservationId: string, bounds: Bounds) {
      const effect = hub.describedEffect(reservationId);
      const reading =
        effect?.state === "possibly-sent" && isWrite(effect)
          ? await read(reservationId, effect, bounds).catch(() => undefined)
          : undefined;
      return {
        settle: () => found(reservationId, reading).catch(() => false),
      };
    },

    /** Look again at a write that waits. Tells whether that settled it. */
    async again(reservationId: string, bounds: Bounds): Promise<boolean> {
      const effect = hub.describedEffect(reservationId);
      return (
        effect?.state === "escalated" &&
        isWrite(effect) &&
        (await found(reservationId, await read(reservationId, effect, bounds)))
      );
    },

    /** What a person is shown, after the Hub settled what is plain. */
    async check(
      reservationId: string,
      bounds: Bounds,
    ): Promise<CheckedWrite | undefined> {
      const before = hub.describedEffect(reservationId);
      if (!before || !isWrite(before)) return undefined;
      const reading =
        before.state === "escalated"
          ? await read(reservationId, before, bounds)
          : undefined;
      await found(reservationId, reading);
      const effect = hub.describedEffect(reservationId);
      return effect && told(reservationId, effect, reading);
    },

    /** Record a person's answer. `may` is asked again right before. */
    async answer(
      {
        reservationId,
        evidence,
        answer,
        operatorId,
      }: {
        readonly reservationId: string;
        readonly evidence: string;
        readonly answer: WriteAnswer;
        readonly operatorId: string;
      },
      may: () => boolean,
      bounds: Bounds,
    ): Promise<{ readonly ok: true } | { ok: false; code: AnswerRefusal }> {
      const refuse = (code: AnswerRefusal) => ({ ok: false, code }) as const;
      const seen = hub.describedEffect(reservationId);
      if (!seen || !isWrite(seen)) return refuse("effect-forbidden");
      if (seen.state !== "escalated") return refuse("stale-revision");
      const reading = await read(reservationId, seen, bounds);
      if (!reading) return refuse("dependency-unavailable");
      const effect = hub.describedEffect(reservationId);
      if (
        effect?.state !== "escalated" ||
        evidenceOf(reservationId, effect, reading) !== evidence
      )
        return refuse("stale-revision");
      if (!answersTo(effect, reading).includes(answer) || !may())
        return refuse("effect-forbidden");
      const decided = {
        reservationId,
        invocationId: effect.invocationId,
        operatorId,
        externalCheckSummary: summaryOf(reading),
      };
      const result = await hub.resolveEffect(
        answer === "arrived" && reading.proof
          ? { ...decided, decision: "applied", proof: reading.proof }
          : {
              ...decided,
              decision: "absent",
              ...absenceOf(effect),
            },
      );
      if (result.ok) return { ok: true };
      return refuse(
        result.code === "reconciliation-proof-invalid"
          ? "stale-revision"
          : "dependency-unavailable",
      );
    },
  };
}

export type UnknownWrites = ReturnType<typeof unknownWrites>;
