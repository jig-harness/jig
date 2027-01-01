// Scope: waiting on the Hub and handing the publisher's effects to the ledger.
import { HubRefusal } from "@jig/protocol/enrollment-failure";
import type {
  AppliedProof,
  EffectOutcome,
  PublishEffect,
  PublisherEffects,
} from "./effects.ts";
import { withRepairs } from "./copy.ts";
import type { gitRepository } from "./git.ts";
import { comparisonMoved } from "./prepare-round.ts";
import { rateRefusal } from "../effects/rate-refusal.ts";
import { signatureRetries } from "../host/hub.ts";
import {
  GitHubRateLimited,
  person,
  PublicationProblem,
  RateLimited,
  Unanswered,
} from "./problem.ts";
import type { PublicationClaim } from "./proposal.ts";
import type { Ended, Publication, Waiting } from "./publications.ts";
import type { ResumeRequest } from "./publish.ts";
import { SettingsProblem, tokenUse } from "./settings.ts";

const RETRY_MS = 5_000;
/** How often to look for an effect whose answer was lost. */
const LOOKS = 5;
/** The longest pause between two tries of something that does not answer. */
const LONGEST_MS = 300_000;
/** The longest wait a request limit may ask of a publication. */
const LONGEST_LIMIT_MS = 3_600_000;
/** The least wait after a GitHub limit that names none, as GitHub asks. */
const UNNAMED_LIMIT_MS = 60_000;

/** A new delivery about the issue is read within seconds. Longer than this,
 * its facts have changed, and a person decides. */
const STALE_TRIES = 24;
/** The hub's answers that say only: not now. */
const PASSING = new Set([
  "hub-unreachable",
  "unverified-reply",
  "hub-busy",
  "rate-limited",
  "recovery-paused",
  "quarantine-active",
  "deadline-passed",
  // The host renews the lease of a proposal after any outage, or stops it.
  "lease-expired",
]);
/** What a request that changed nothing also waits out. */
const UNDECIDED = new Set([
  ...PASSING,
  "internal-defect",
  "stale-recovery-epoch",
]);
/** The ledger's own words for a try that the hub never admitted. */
const UNHEARD = new Set([
  "never-reserved",
  "never-consumed",
  "never-handed-over",
]);
/** The evidence or the grant moved. It may settle as it was. */
const MOVED = new Set(["stale-revision", "stale-generation", "grant-stale"]);
/** The attempt is no longer this host's to publish. */
export const OVER = new Set([
  "lease-lost",
  "attempt-closed",
  "incarnation-fenced",
  "work-stopped",
]);

class Obstructed extends Error {}

export class Interrupted extends Error {
  override name = "Interrupted";
}

class Stopped extends Error {
  override name = "Stopped";
}

export class ApprovalEnded extends Error {
  override name = "ApprovalEnded";
}

export const codeOf = (error: unknown) =>
  error instanceof Error && "code" in error ? String(error.code) : "";

export type Cause = Omit<Waiting, "sinceMs">;

/** What a call that failed without changing anything waits for. */
function causeOf(error: unknown): Cause | undefined {
  if (error instanceof Unanswered || error instanceof SettingsProblem)
    return { for: "forge", reason: error.message };
  const code = codeOf(error);
  return UNDECIDED.has(code) ? { for: "hub", reason: code } : undefined;
}

const HELD: Record<"hold" | "hub", Cause> = {
  hold: { for: "release", reason: "The work is held" },
  hub: { for: "hub", reason: "The hub has not renewed the lease" },
};

export { person };

/** What an effect waits for that the hub did not admit. */
function waitsToStart(
  effect: PublishEffect,
  { code, reported }: { readonly code: string; readonly reported: boolean },
  what: string,
): Cause {
  if (
    code === "proposal-mismatch" &&
    reported &&
    "publicationDecisionId" in effect.target &&
    effect.target.publicationDecisionId
  )
    throw new ApprovalEnded();
  if (OVER.has(code)) throw new Stopped(code);
  if (MOVED.has(code)) return { for: "evidence", reason: code };
  if (PASSING.has(code)) return { for: "hub", reason: code };
  // The hub refused nothing. The ledger allows a new try once it has heard of
  // this one, and counts those that cost one.
  if (!reported || UNHEARD.has(code))
    return { for: "hub", reason: `${what}: the hub has not answered` };
  throw person(
    "hub-unadmitted",
    `The hub does not admit it: ${what} (${code})`,
  );
}

/** The wait a refusal for a request limit asked for. GitHub wants a minute
 * where its answer names none. */
function limitWait(error: unknown): number | undefined {
  if (error instanceof GitHubRateLimited)
    return error.retryAfterMs ?? UNNAMED_LIMIT_MS;
  return error instanceof RateLimited ? error.retryAfterMs : undefined;
}

/** What an effect that is not done waits for before it is asked for again.
 * Throws when it has ended and did not happen. */
function waitsOn(
  effect: PublishEffect,
  outcome: EffectOutcome,
  what: string,
): Cause {
  switch (outcome.state) {
    case "applied":
    case "running":
      return { for: "hub", reason: `${what}: the hub has yet to record it` };
    case "refused": {
      const { reason } = outcome.proof as { reason?: string };
      if (rateRefusal(outcome.proof))
        return { for: "forge", reason: String(reason) };
      if (reason && comparisonMoved(reason))
        throw new PublicationProblem("failed", reason);
      throw person(
        "write-refused",
        `${what} was refused: ${reason ?? "no reason given"}`,
      );
    }
    case "uncertain":
      // Only the destination or the owner can say. After "not applied" the
      // ledger hands the same effect over once more.
      return {
        for: "decision",
        reason: `${what} may have happened, and nothing shows that it did`,
      };
    case "absent":
    case "waiting-for-person":
      throw person("write-failed", `${what} did not succeed`);
    case "not-started":
      return waitsToStart(effect, outcome, what);
  }
}

/** One publication on its way. */
export interface Work {
  readonly request: ResumeRequest;
  readonly effects: PublisherEffects;
  readonly publication: Publication;
  /** Throws while the token would end before a write begins. */
  readonly token: { readonly lasts: () => void };
  readonly pause: {
    readonly wait: (
      cause: Cause,
      pace: "steady" | "growing",
      wake?: AbortSignal,
      atLeastMs?: number,
    ) => Promise<void>;
    readonly goOn: () => void;
    readonly answered: <T>(ask: () => Promise<T>) => Promise<T>;
  };
}

export interface PauseOptions {
  readonly now: () => number;
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<unknown>;
  readonly waits?: (
    attempt: Pick<PublicationClaim, "workId" | "attempt">,
    waiting: Cause,
  ) => void;
}

/** The pauses of one publication: longer each time while the same thing is
 * missing, and written down for its owner. */
export function createPauses(
  { claim, signal, noted }: Pick<ResumeRequest, "claim" | "signal" | "noted">,
  publication: Publication,
  options: PauseOptions,
): Work["pause"] {
  let current: Cause | undefined;
  let nextMs = RETRY_MS;
  function goOn() {
    if (current) publication.goOn();
    current = undefined;
  }
  /** `steady` is for what costs nothing to look at again. `atLeastMs` is the
   * wait a request limit asked for, at most an hour. */
  async function wait(
    cause: Cause,
    pace: "steady" | "growing",
    wake?: AbortSignal,
    atLeastMs = 0,
  ) {
    if (signal.aborted) throw new Interrupted();
    if (current?.for !== cause.for || current.reason !== cause.reason) {
      publication.wait({ ...cause, sinceMs: options.now() });
      options.waits?.(claim, cause);
      noted?.();
      current = cause;
      nextMs = RETRY_MS;
    }
    await options.sleep(
      Math.max(nextMs, Math.min(atLeastMs, LONGEST_LIMIT_MS)),
      wake ? AbortSignal.any([signal, wake]) : signal,
    );
    if (signal.aborted) throw new Interrupted();
    if (pace === "growing") nextMs = Math.min(nextMs * 2, LONGEST_MS);
  }
  return {
    wait,
    goOn,
    /** Repeat what changes nothing until it is answered. */
    async answered<T>(ask: () => Promise<T>): Promise<T> {
      const signatures = signatureRetries();
      for (let hasWaited = false; ; hasWaited = true) {
        if (signal.aborted) throw new Interrupted();
        try {
          const answer = await ask();
          if (hasWaited) goOn();
          return answer;
        } catch (error) {
          const cause: Cause | undefined = signatures.allows(error)
            ? { for: "hub", reason: codeOf(error) }
            : causeOf(error);
          if (!cause) throw error;
          await wait(cause, tokenUse.pace(error), undefined, limitWait(error));
        }
      }
    },
  };
}

/** Runs what works on this host's copy of a repository, which is repaired and
 * used again a few times when git cannot work on it. `alone` lends the copy
 * while no other attempt fetches into it. */
export const copyRepairs =
  (
    options: Pick<PauseOptions, "sleep"> & {
      readonly repairs?: (claim: PublicationClaim, reason: string) => void;
    },
    alone: (
      repo: string,
      repair: (
        git: Pick<ReturnType<typeof gitRepository>, "repair">,
      ) => Promise<boolean>,
    ) => Promise<boolean>,
  ) =>
  <T>(
    { claim, signal }: Pick<ResumeRequest, "claim" | "signal">,
    run: () => Promise<T>,
    pausesMs?: readonly number[],
  ): Promise<T> =>
    withRepairs(
      run,
      (failed, thorough) =>
        alone(claim.repo, (git) => git.repair(failed, thorough)),
      async ({ message }, ms) => {
        options.repairs?.(claim, message);
        await options.sleep(ms, signal);
        if (signal.aborted) throw new Interrupted();
      },
      pausesMs,
    );

/** Wait until no hold and no unrenewed lease is in the way. Says whether one
 * was. */
export async function unobstructed({
  request,
  pause,
}: Pick<Work, "request" | "pause">): Promise<boolean> {
  let waited = false;
  for (
    let obstacle = request.obstacle();
    obstacle;
    obstacle = request.obstacle()
  ) {
    waited = true;
    await pause.wait(HELD[obstacle], "steady", request.leaseWake?.());
  }
  if (waited) pause.goOn();
  return waited;
}

async function handOff(
  { request, pause, effects, token }: Work,
  effect: PublishEffect,
  write: Parameters<PublisherEffects["perform"]>[2],
  check?: () => Promise<void>,
  beforeReserve?: () => Promise<void>,
) {
  const { signal } = request;
  const before = async () => {
    if (check) await check();
    // Admission can take a while. A token too short now is waited for in
    // `carryOut`, which then looks at the destination again.
    try {
      token.lasts();
    } catch {
      throw new Obstructed();
    }
    if (signal.aborted) throw new Interrupted();
    if (request.obstacle()) throw new Obstructed();
  };
  return await pause
    .answered(() =>
      effects.perform(request.lease(), effect, write, before, beforeReserve),
    )
    .catch((error: unknown) => {
      if (error instanceof Obstructed) return undefined;
      throw error;
    });
}

/** Do one effect to its recorded end, or say why it cannot be done. `look`
 * reads the destination first: a hand-over that only fails to reach it, or
 * whose token ends on the way, would leave an outcome that nobody knows. A
 * token too short to start a write is waited for, and then `look` reads again,
 * so that no admission is asked for in vain. */
export async function carryOut(
  work: Work,
  effect: PublishEffect,
  what: string,
  look: () => Promise<unknown>,
  handOver: Parameters<PublisherEffects["perform"]>[2],
  check?: () => Promise<void>,
  beforeReserve?: () => Promise<void>,
): Promise<object> {
  const { request, pause } = work;
  const { signal } = request;
  /** What the last refusal for a request limit asked to wait. */
  let limitMs: number | undefined;
  const watched: typeof handOver = async (...asked) => {
    try {
      return await handOver(...asked);
    } catch (error) {
      limitMs = limitWait(error);
      throw error;
    }
  };
  for (let moved = 0; moved < STALE_TRIES; ) {
    limitMs = undefined;
    if (await unobstructed(work)) moved = 0;
    await pause.answered(async () => {
      await look();
      work.token.lasts();
    });
    const outcome = await handOff(work, effect, watched, check, beforeReserve);
    if (!outcome) continue;
    if (signal.aborted) throw new Interrupted();
    if (outcome.state === "applied" && outcome.reported) {
      pause.goOn();
      return outcome.proof;
    }
    const cause = waitsOn(effect, outcome, what);
    const isMoved = cause.for === "evidence";
    if (isMoved) {
      moved += 1;
      request.recheck();
    }
    await pause.wait(cause, isMoved ? "steady" : "growing", undefined, limitMs);
  }
  if (request.claim.round)
    throw new PublicationProblem("failed", "The pull request keeps changing");
  throw person("issue-changed");
}

/** Look for an effect whose answer was lost. It may still be on its way, so
 * finding nothing proves nothing. */
export async function look(
  sleep: (ms: number) => Promise<unknown>,
  seen: () => Promise<AppliedProof | undefined>,
): Promise<AppliedProof | undefined> {
  for (let looks = 1; ; looks += 1) {
    try {
      const proof = await seen();
      if (proof) return proof;
    } catch (error) {
      if (!causeOf(error)) throw error;
    }
    if (looks === LOOKS) return undefined;
    await sleep(RETRY_MS);
  }
}

/** How a publication ends that a problem or the Hub ended. */
export async function outcome(run: () => Promise<Ended>): Promise<Ended> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof PublicationProblem)
      return { state: error.ends, reason: error.message };
    if (error instanceof Stopped || OVER.has(codeOf(error)))
      return {
        state: "stopped",
        reason: error instanceof HubRefusal ? error.code : String(error),
      };
    throw error;
  }
}
