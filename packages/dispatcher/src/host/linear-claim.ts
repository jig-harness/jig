// Scope: idempotent Linear pickup claim (state move and/or assignee) through
// the host's shared effect ledger, taking a claim back when an attempt ends
// before an agent starts or is refused after it, plus recovery observation
// without a prepared publication record.
import { stripVTControlCharacters } from "node:util";
import type { EffectTry, Step } from "../effects/journal.ts";
import { type EffectLedger, linearRateRefusal } from "../effects/ledger.ts";
import type { AppliedProof, TrackerTarget } from "../publisher/effects.ts";
import {
  type ClaimedFields,
  claimRefusal,
  linearClient,
  linearRoute,
  parseLinearWorkId,
  resolveLinearState,
} from "../publisher/linear.ts";
import { LinearRateLimited, Unanswered } from "../publisher/problem.ts";
import { digestOf } from "../publisher/proposal.ts";
import { type PublisherSettings, tokenUse } from "../publisher/settings.ts";
import type { Grant } from "./hub.ts";
import { IssueIneligible } from "./issue.ts";
import { pause, untilRead } from "./lease.ts";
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
    const outcome = await untilRead(
      () =>
        ledger.perform(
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
              throw new ProgramFailed(
                "Stopped while claiming the Linear issue",
              );
          },
        ),
      signal,
    );
    if (outcome.state === "refused" && linearRateRefusal(outcome.proof))
      throw new LinearRateLimited(retryAfterMs);
    // It has waited for the read already, and does not start to wait anew.
    if (outcome.state === "not-started" && outcome.code === "hub-busy")
      throw new ProgramFailed(
        "The issue changed during the claim, and the Hub could not read it",
      );
    if (isClaimed(outcome, effect.target.action)) return;
    await pause(RETRY_MS, signal);
  }
}

export class LinearClaimDeferred extends ProgramFailed {}

/** How a pickup ends that costs no attempt, because its source kept it from
 * starting an agent. */
export function freeEnd(error: ProgramFailed) {
  if (error instanceof LinearClaimDeferred) return "tracker-rate-limited";
  return error instanceof IssueIneligible ? "source-ineligible" : undefined;
}

/** What a claim changed of its issue, so that it can be taken back. */
export interface ClaimRecord {
  before?: ClaimedFields;
  /** What it writes: only the fields that the settings name. */
  claimed?: Partial<ClaimedFields>;
  /** The state it moved the issue to. */
  state?: string;
  /** The issue's update time after the claim's last write. */
  revision?: number;
}

/** What the claim is known to have written. The journal keeps it too, also of
 * a write whose answer a killed host never saved: recovery observes such a
 * write on Linear and records the issue's update time then, which may be that
 * of a person's change. So a field that no write set is not the claim's. */
export function writtenClaim(
  record: ClaimRecord,
  tries: readonly EffectTry[],
): ClaimRecord {
  const written = tries.flatMap(({ request, proof }) =>
    request.effectKind === "tracker.write" &&
    proof?.kind === "tracker-write-applied"
      ? [{ action: request.target.action, revision: proof.trackerRevision }]
      : [],
  );
  if (written.length === 0) return record;
  const { stateId, assigneeId } = record.claimed ?? {};
  const has = (action: string) =>
    written.some((made) => made.action === action);
  return {
    ...record,
    claimed: {
      ...(stateId && has("state-transition") ? { stateId } : {}),
      ...(assigneeId && has("assign") ? { assigneeId } : {}),
    },
    revision: Math.max(
      record.revision ?? 0,
      ...written.map(({ revision }) => revision),
    ),
  };
}

/** How a launch ends that started no worker. */
const NO_WORKER = new Set<Step>(["refused", "absent", "not-started"]);

/** Whether a worker of the attempt may have started, so that its claim stays:
 * a launch that a killed host left is settled by the ledger's recovery. */
export const workerMayHaveStarted = (tries: readonly EffectTry[]) =>
  tries.some(
    ({ request, step }) =>
      request.effectKind === "launch" && !NO_WORKER.has(step),
  );

/** Claim the issue, or say why no agent may start on it. */
export async function claimLinearIssue(options: ClaimOptions): Promise<void> {
  try {
    await retryLinearClaim(options, () => tryClaim(options));
  } catch (error) {
    if (
      error instanceof LinearClaimDeferred ||
      !(error instanceof ProgramFailed)
    )
      throw error;
    throw new IssueIneligible(error.message);
  }
}

/** Why an attempt ends that keeps its lease until it gives it back. After any
 * other end another attempt may already work on the issue. */
const STILL_HELD = new Set<unknown>(["work-stopped", "host-shutdown"]);

/** A worker's refusal of the work, after which its claim is taken back. */
export interface Refusal {
  /** What the issue is told, if anything. */
  readonly reason?: string;
  /** Whether the attempt still has its lease. Asked right before each write. */
  readonly holds: () => boolean | Promise<boolean>;
}

/** Whether an attempt may still write to its issue. `ended` is read last,
 * because it may come while the lease is asked about. */
const mayWrite =
  (ended: AbortSignal, holds: Refusal["holds"] = () => true) =>
  async () =>
    (await holds()) && (!ended.aborted || STILL_HELD.has(ended.reason));

/** How often a refusal's comment is tried when Linear gives no clear answer. */
const COMMENT_TRIES = 3;

/** Say on the issue why its attempt was refused, once, even when the hidden
 * mark was dropped. A try without a clear answer is made again under the same
 * comment ID. Returns why the issue may lack the comment, and whether another
 * try could still make it. */
export async function commentRefusal(
  settings: PublisherSettings,
  { workId, attempt }: Pick<Grant, "workId" | "attempt">,
  ended: AbortSignal,
  { reason, holds }: Refusal & { readonly reason: string },
): Promise<
  { readonly reason: string; readonly mayRetry: boolean } | undefined
> {
  const work = parseLinearWorkId(workId);
  const org = work && settings.linear?.[work.organizationId];
  if (!work || !org) return undefined;
  const { organizationId, teamId, itemId } = work;
  const mark = `<!-- jig:refused ${digestOf(JSON.stringify(["refused", workId, attempt]))} -->`;
  const text = stripVTControlCharacters(reason)
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 512);
  const body = `${text ? `The attempt was refused: ${text}` : "The attempt was refused."}\n\n${mark}`;
  const client = linearClient(
    organizationId,
    org.endpoint,
    tokenUse.of(org.tokenFile),
  );
  for (let tries = 1; ; tries += 1) {
    try {
      if (await client.commented(teamId, itemId, mark)) return undefined;
      const written = await client.comment(
        teamId,
        itemId,
        body,
        mark,
        mayWrite(ended, holds),
      );
      if ("revision" in written) return undefined;
      return {
        reason: `Linear refused the comment (${written.refused})`,
        mayRetry: false,
      };
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      const mayRetry = error instanceof Unanswered;
      if (!mayRetry || tries >= COMMENT_TRIES || ended.aborted)
        return { reason: why, mayRetry };
      const askedMs =
        error instanceof LinearRateLimited ? (error.retryAfterMs ?? 0) : 0;
      await pause(Math.min(Math.max(RETRY_MS, askedMs), MAX_BACKOFF_MS), ended);
    }
  }
}

/** Take back what a claim wrote, unless somebody has changed the issue since.
 * The attempt still holds the issue, and its ledger admits one write of each
 * kind, so this one asks for no admission. It repeats nothing: whatever stops
 * it leaves the claim's writes, and is told as the state they left. */
export async function undoLinearClaim(
  settings: PublisherSettings,
  { workId }: Pick<Grant, "workId">,
  { before, claimed = {}, state, revision }: ClaimRecord,
  ended: AbortSignal,
  holds?: Refusal["holds"],
): Promise<{ readonly state: string; readonly reason: string } | undefined> {
  const work = parseLinearWorkId(workId);
  const org = work && settings.linear?.[work.organizationId];
  if (!work || !org || !before || revision === undefined) return undefined;
  const left = (reason: string, shown = state) => ({
    state: shown ?? "assigned",
    reason,
  });
  try {
    const client = linearClient(
      work.organizationId,
      org.endpoint,
      tokenUse.of(org.tokenFile),
    );
    const { teamId, itemId } = work;
    const shown = await client.undoClaim(
      teamId,
      itemId,
      before,
      claimed,
      revision,
      mayWrite(ended, holds),
    );
    return shown === "undone"
      ? undefined
      : left("The issue was changed since the claim", shown.stateName);
  } catch (error) {
    return left(error instanceof Error ? error.message : String(error));
  }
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
  /** Filled in as the claim writes. */
  readonly record?: ClaimRecord;
  /** Called after each change to `record`, so that it survives a killed host. */
  readonly save?: () => void;
}

async function tryClaim(options: ClaimOptions): Promise<void> {
  const { settings, offer, grant, ledger, now, signal } = options;
  const { record = {}, save = () => undefined } = options;
  const recorded = async (write: Promise<Written>) => {
    const written = await write;
    if ("revision" in written) record.revision = written.revision;
    save();
    return written;
  };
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
    const refusal = (shown: typeof read, isMoved = false) => {
      const reason = claimRefusal(shown, {
        ...(resolved ? { stateId: resolved.id } : {}),
        ...(assignee ? { assigneeId: assignee.id } : {}),
        isMoved,
      });
      // The last read before the first write shows what there is to give back.
      const { stateId, assigneeId } = shown;
      if (!reason && record.revision === undefined) {
        record.before = { stateId, assigneeId };
        save();
      }
      return reason;
    };
    const reason = refusal(read);
    if (reason) throw new ProgramFailed(reason);
    record.claimed = {
      ...(resolved ? { stateId: resolved.id } : {}),
      ...(assignee ? { assigneeId: assignee.id } : {}),
    };
    save();
    if (resolved) {
      record.state = resolved.name;
      save();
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
          recorded(
            client.applyState(
              work.teamId,
              work.itemId,
              resolved.name,
              refusal,
              signal,
            ),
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
          recorded(
            client.applyAssign(
              work.teamId,
              work.itemId,
              assignee.id,
              (shown) => refusal(shown, true),
              signal,
            ),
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
