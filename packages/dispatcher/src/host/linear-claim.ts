// Scope: idempotent Linear pickup claim (state move and/or assignee) through
// the host's shared effect ledger, plus recovery observation without a prepared
// publication record.
import { type EffectLedger, linearRateRefusal } from "../effects/ledger.ts";
import type { AppliedProof, TrackerTarget } from "../publisher/effects.ts";
import {
  claimRefusal,
  linearClient,
  linearRoute,
  parseLinearWorkId,
  resolveLinearState,
} from "../publisher/linear.ts";
import { LinearRateLimited } from "../publisher/problem.ts";
import { digestOf } from "../publisher/proposal.ts";
import { type PublisherSettings, tokenUse } from "../publisher/settings.ts";
import type { Grant } from "./hub.ts";
import { pause } from "./lease.ts";
import type { Written } from "../publisher/tracker.ts";
import { isPausedBy } from "./pause.ts";
import { ProgramFailed } from "./process.ts";
import type { Offer } from "./slot.ts";

const RETRY_MS = 2_000;
const FIRST_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;
/** How soon a waiting pickup notices that the host was paused. */
const PAUSE_CHECK_MS = 1_000;
const PASSING = new Set([
  "hub-unreachable",
  "unverified-reply",
  "hub-busy",
  "rate-limited",
  "recovery-paused",
  "quarantine-active",
  "deadline-passed",
  "never-reserved",
  "never-consumed",
  "never-handed-over",
]);

type ClaimEffect = {
  readonly effectKind: "tracker.write";
  readonly target: Extract<
    TrackerTarget,
    { action: "state-transition" | "assign" }
  >;
};

/** Observe a pickup claim `tracker.write` directly on Linear (before any
 * publication exists on disk), so a crash right after the write settles cleanly. */
export async function observeLinearClaim(
  settings: PublisherSettings,
  request: {
    readonly workId: string;
    readonly effectKind: "tracker.write";
    readonly target: TrackerTarget;
  },
  now: () => number,
): Promise<{ readonly applied: AppliedProof } | undefined> {
  const work = parseLinearWorkId(request.workId);
  if (!work) return undefined;
  const org = settings.linear?.[work.organizationId];
  const team = org?.teams[work.teamId];
  if (!org || !team) return undefined;
  const { target } = request;
  if (
    target.sourceInstanceId !== work.organizationId ||
    target.itemId !== work.itemId
  )
    return undefined;
  const client = linearClient(
    work.organizationId,
    org.endpoint,
    tokenUse.of(org.tokenFile),
  );
  if (target.action === "state-transition") {
    const at = await client.observeState(
      work.teamId,
      work.itemId,
      target.targetState,
    );
    return at === undefined
      ? undefined
      : {
          applied: {
            kind: "tracker-write-applied",
            trackerRevision: at,
            observedAtMs: now(),
          },
        };
  }
  if (target.action === "assign" && target.assignee) {
    const at = await client.observeAssign(
      work.teamId,
      work.itemId,
      target.assignee,
    );
    return at === undefined
      ? undefined
      : {
          applied: {
            kind: "tracker-write-applied",
            trackerRevision: at,
            observedAtMs: now(),
          },
        };
  }
  return undefined;
}

/** Make a claim write and say how it ended. */
async function handedOver(write: () => Promise<Written>, now: () => number) {
  // Thrown only before the write is sent: the issue may not be claimed.
  const result = await write().catch((error: unknown) => {
    if (!(error instanceof ProgramFailed)) throw error;
    return { refused: 409, reason: error.message };
  });
  if ("revision" in result)
    return {
      applied: {
        kind: "tracker-write-applied" as const,
        trackerRevision: result.revision,
        observedAtMs: now(),
      },
    };
  const { refused } = result;
  return {
    refused: {
      kind: "tracker-http-rejected" as const,
      httpStatus: refused,
      refusedAtMs: now(),
      reason: "reason" in result ? result.reason : `Linear answered ${refused}`,
    },
  };
}

/** Whether a claim write is done, or else may be asked for again. Throws when
 * the issue may not be claimed. */
function isClaimed(
  outcome: Awaited<ReturnType<EffectLedger["perform"]>>,
  action: string,
): boolean {
  if (outcome.state === "applied") return outcome.reported;
  if (outcome.state === "not-started" && PASSING.has(outcome.code))
    return false;
  if (outcome.state === "refused" && "reason" in outcome.proof)
    throw new ProgramFailed(String(outcome.proof.reason));
  const code = "code" in outcome ? `: ${outcome.code}` : "";
  throw new ProgramFailed(
    `Linear claim ${action} did not succeed (${outcome.state}${code})`,
  );
}

async function performClaimWrite(
  ledger: Pick<EffectLedger, "perform">,
  grant: Grant,
  effect: ClaimEffect,
  token: ReturnType<typeof tokenUse.of>,
  handOver: () => Promise<Written>,
  now: () => number,
  signal: AbortSignal,
): Promise<void> {
  const lease = {
    workId: grant.workId,
    attempt: grant.attempt,
    leaseId: grant.leaseId,
    grantRevision: grant.grantRevision,
    evidenceRevision: grant.evidenceRevision,
  };
  for (;;) {
    if (signal.aborted)
      throw new ProgramFailed("Stopped while claiming the Linear issue");
    token.lasts();
    let retryAfterMs: number | undefined;
    const outcome = await ledger.perform(
      lease,
      effect,
      () =>
        handedOver(async () => {
          try {
            return await handOver();
          } catch (error) {
            if (error instanceof LinearRateLimited)
              retryAfterMs = error.retryAfterMs;
            throw error;
          }
        }, now),
      async () => {
        token.lasts();
        if (signal.aborted)
          throw new ProgramFailed("Stopped while claiming the Linear issue");
      },
    );
    if (outcome.state === "refused" && linearRateRefusal(outcome.proof))
      throw new LinearRateLimited(retryAfterMs);
    if (isClaimed(outcome, effect.target.action)) return;
    await pause(RETRY_MS, signal);
  }
}

export class LinearClaimDeferred extends ProgramFailed {}

export async function claimLinearIssue(options: ClaimOptions): Promise<void> {
  return await retryLinearClaim(options, () => tryClaim(options));
}

/** Wait, and say whether the work may go on after it: not once `signal` ends or
 * the host is paused. */
async function waited(ms: number, signal: AbortSignal, pauseFile?: string) {
  const mayGoOn = () =>
    !signal.aborted && !(pauseFile && isPausedBy(pauseFile));
  const until = performance.now() + ms;
  for (let left = ms; left > 0 && mayGoOn(); left = until - performance.now())
    await pause(Math.min(left, PAUSE_CHECK_MS), signal);
  return mayGoOn();
}

/** A throttled pickup spends at most its original lease window waiting. Each
 * try reads the issue again before it writes, so it needs several requests, and
 * Linear may name the wait for one. The pauses grow until enough are free. */
export async function retryLinearClaim<T>(
  options: Pick<ClaimOptions, "grant" | "now" | "signal" | "pauseFile">,
  ask: (retried: boolean) => Promise<T>,
): Promise<T> {
  const { grant, now, signal, pauseFile } = options;
  for (let backoff = 0; ; backoff = Math.min(backoff * 2, MAX_BACKOFF_MS)) {
    try {
      return await ask(backoff > 0);
    } catch (error) {
      if (!(error instanceof LinearRateLimited)) throw error;
      backoff ||= FIRST_BACKOFF_MS;
      const left = Math.max(0, grant.endsAtMs - now());
      const wait = Math.max(backoff, error.retryAfterMs ?? 0);
      const mayGoOn = await waited(Math.min(wait, left), signal, pauseFile);
      if (!mayGoOn || wait >= left || now() >= grant.endsAtMs)
        throw new LinearClaimDeferred(error.message);
    }
  }
}

interface ClaimOptions {
  readonly settings: PublisherSettings;
  readonly offer: Offer;
  readonly grant: Grant;
  readonly ledger: Pick<EffectLedger, "perform">;
  readonly now: () => number;
  readonly signal: AbortSignal;
  readonly pauseFile?: string;
}

async function tryClaim(options: ClaimOptions): Promise<void> {
  const { settings, offer, grant, ledger, now, signal } = options;
  if (signal.aborted)
    throw new ProgramFailed("Stopped while claiming the Linear issue");
  const checked = linearRoute(settings.linear, grant.workId, offer.repo);
  if ("refusal" in checked) throw new ProgramFailed(checked.refusal);
  const { work, org, team } = checked.route;
  const { claim } = team;
  try {
    const token = tokenUse.of(org.tokenFile);
    token.lasts();
    const client = linearClient(work.organizationId, org.endpoint, token);
    const read = await client.readIssue(work.teamId, work.itemId, {
      openOnly: true,
      signal,
    });
    const resolved =
      claim?.state && resolveLinearState(read.teamStates, claim.state);
    const assignee =
      claim?.assignee &&
      (await client.resolveAssignee(
        work.teamId,
        work.itemId,
        claim.assignee,
        signal,
      ));
    const refusal = (shown: typeof read) =>
      claimRefusal(shown, {
        ...(resolved ? { stateId: resolved.id } : {}),
        ...(assignee ? { assigneeId: assignee.id } : {}),
      });
    const reason = refusal(read);
    if (reason) throw new ProgramFailed(reason);
    if (resolved) {
      await performClaimWrite(
        ledger,
        grant,
        {
          effectKind: "tracker.write",
          target: {
            sourceInstanceId: work.organizationId,
            itemId: work.itemId,
            action: "state-transition",
            targetState: resolved.name,
            bodyDigest: digestOf(resolved.name),
            bindingAuthorityGeneration: grant.authorityGeneration,
          },
        },
        token,
        () =>
          client.applyState(
            work.teamId,
            work.itemId,
            resolved.name,
            refusal,
            signal,
          ),
        now,
        signal,
      );
    }
    if (assignee) {
      await performClaimWrite(
        ledger,
        grant,
        {
          effectKind: "tracker.write",
          target: {
            sourceInstanceId: work.organizationId,
            itemId: work.itemId,
            action: "assign",
            assignee: assignee.id,
            bodyDigest: digestOf(assignee.id),
            bindingAuthorityGeneration: grant.authorityGeneration,
          },
        },
        token,
        () =>
          client.applyAssign(
            work.teamId,
            work.itemId,
            assignee.id,
            refusal,
            signal,
          ),
        now,
        signal,
      );
    }
  } catch (error) {
    if (error instanceof ProgramFailed || error instanceof LinearRateLimited)
      throw error;
    throw new ProgramFailed(
      error instanceof Error ? error.message : String(error),
    );
  }
}
