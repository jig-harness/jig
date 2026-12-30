// Scope: idempotent Linear pickup claim (state move and/or assignee) through
// the host's shared effect ledger, taking a claim back when an attempt ends
// before an agent starts or is refused after it, plus recovery observation
// without a prepared publication record.
import { issueSourceKind } from "@jig/protocol/source-kind";
import type { EffectTry, Step } from "../effects/journal.ts";
import {
  type EffectLedger,
  type HandedOver,
  TRACKER_WRITE_RECEIPT,
} from "../effects/ledger.ts";
import { rateRefusal } from "../effects/rate-refusal.ts";
import type { AppliedProof, TrackerTarget } from "../publisher/effects.ts";
import {
  type ClaimIntent,
  claimVerdict,
} from "../publisher/linear-claim-history.ts";
import {
  type ClaimedFields,
  claimRefusal,
  type LinearClaimWrite,
  linearClient,
  linearRoute,
  parseLinearWorkId,
  resolveLinearState,
} from "../publisher/linear.ts";
import { JiraRateLimited, LinearRateLimited } from "../publisher/problem.ts";
import { digestOf } from "../publisher/proposal.ts";
import { type PublisherSettings, tokenUse } from "../publisher/settings.ts";
import type { Grant } from "./hub.ts";
import { IssueIneligible } from "./issue.ts";
import { pause, untilRead } from "./lease.ts";
import { isPausedBy } from "./pause.ts";
import { ProgramFailed } from "./process.ts";
import {
  GitHubLimited,
  GitHubUnanswered,
  RequestLimited,
  SpendCapped,
} from "./request-limit.ts";
import type { Offer, Refused } from "./slot.ts";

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

/** The trackers whose issues this build can work on. */
const SUPPORTED: ReadonlySet<string> = new Set(["github", "linear", "jira"]);
type TrackerKind = "github" | "linear" | "jira";

/** Why this build can't work on an issue of this source. */
export function unsupportedSource(workId: string): string | undefined {
  const kind = issueSourceKind(workId);
  return kind === undefined || SUPPORTED.has(kind)
    ? undefined
    : `Unsupported source: this host has no tracker of kind ${kind}`;
}

/** The kind of the issue's tracker. An issue of a source this build has no
 * tracker for never reaches another tracker's path. */
export function trackerKind(workId: string): TrackerKind | undefined {
  const unsupported = unsupportedSource(workId);
  if (unsupported) throw new ProgramFailed(unsupported);
  return issueSourceKind(workId) as TrackerKind | undefined;
}

/** The Linear issue that this work is, unless it is GitHub's. */
export function linearWorkOf(workId: string | undefined) {
  const kind = workId === undefined ? undefined : trackerKind(workId);
  if (kind === "jira") throw new ProgramFailed(NO_JIRA_FOLLOWUP);
  return kind === "linear" ? parseLinearWorkId(workId ?? "") : undefined;
}

/** Such a merge must not read as one that settles a GitHub issue. */
export const NO_JIRA_FOLLOWUP =
  "This host cannot settle a Jira issue after its merge";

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
async function handedOver(
  write: () => Promise<LinearClaimWrite>,
  now: () => number,
): Promise<HandedOver> {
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
      ...(!result.alreadySet && { code: TRACKER_WRITE_RECEIPT }),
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
  handOver: () => Promise<LinearClaimWrite>,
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
    if (outcome.state === "refused" && rateRefusal(outcome.proof))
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

/** How an attempt ends that costs no attempt, because its source kept it from
 * starting an agent. */
export function freeEnd(error: ProgramFailed) {
  if (error instanceof LinearClaimDeferred || error instanceof RequestLimited)
    return "tracker-rate-limited";
  if (error instanceof SpendCapped) return "runner-budget-exhausted";
  return error instanceof IssueIneligible ? "source-ineligible" : undefined;
}

/** What a claim changed of its issue, so that it can be taken back. */
export interface ClaimRecord {
  before?: ClaimedFields;
  /** What it writes: only the fields that the settings name. */
  claimed?: Partial<ClaimedFields>;
  /** The state it moved the issue to. */
  state?: string;
  /** Revisions from mutation responses, saved before the ledger reports them. */
  receipts?: Partial<Record<keyof ClaimedFields, number>>;
  /** The issue changed after the state write, before the assignment. */
  stateChangedSinceReceipt?: true;
  /** What each write asked for, saved before it was sent. */
  intents?: Partial<Record<keyof ClaimedFields, ClaimIntent>>;
  /** The last revision in older slots, which did not distinguish reads. */
  revision?: number;
}

/** Read the claim's field and revision from each applied tracker effect. */
function* claimRevisions(tries: readonly EffectTry[]) {
  for (const { request, proof, code } of tries) {
    if (
      request.effectKind !== "tracker.write" ||
      proof?.kind !== "tracker-write-applied"
    )
      continue;
    const revision = proof.trackerRevision;
    const receipt = code === TRACKER_WRITE_RECEIPT;
    if (request.target.action === "state-transition")
      yield { field: "stateId" as const, revision, receipt };
    if (request.target.action === "assign")
      yield { field: "assigneeId" as const, revision, receipt };
  }
}

/** Use mutation receipts to decide which fields the claim may take back.
 * A matching read is enough to settle the effect ledger. */
export function writtenClaim(
  record: ClaimRecord,
  tries: readonly EffectTry[],
  historyDecides = false,
): (ClaimRecord & { revision: number }) | "unconfirmed" | undefined {
  const receipts = { ...record.receipts };
  let observed = record.revision !== undefined;
  for (const { field, revision, receipt } of claimRevisions(tries)) {
    observed ||= record.claimed?.[field] !== record.before?.[field];
    if (receipt) receipts[field] = Math.max(receipts[field] ?? 0, revision);
  }
  // Without the issue's history, any change between the writes may have been a
  // person's to the state; with it, the history says whose it was.
  if (record.stateChangedSinceReceipt && !historyDecides)
    delete receipts.stateId;
  const { stateId: stateRevision, assigneeId: assigneeRevision } = receipts;
  if (stateRevision === undefined && assigneeRevision === undefined)
    return observed ? "unconfirmed" : undefined;
  const { stateId, assigneeId } = record.claimed ?? {};
  return {
    ...record,
    claimed: {
      ...(stateRevision !== undefined && stateId !== undefined && { stateId }),
      ...(assigneeRevision !== undefined &&
        assigneeId !== undefined && { assigneeId }),
    },
    revision: Math.max(stateRevision ?? 0, assigneeRevision ?? 0),
  };
}

/** The fields that the journal shows written with no mutation answer to prove
 * that the claim wrote them. */
function unansweredFields(
  record: ClaimRecord,
  tries: readonly EffectTry[],
): (keyof ClaimedFields)[] {
  const answered = new Set(Object.keys(record.receipts ?? {}));
  const open = new Set<keyof ClaimedFields>();
  for (const { field, receipt } of claimRevisions(tries)) {
    if (receipt) answered.add(field);
    else if (record.claimed?.[field] !== record.before?.[field])
      open.add(field);
  }
  return [...open].filter((field) => !answered.has(field));
}

const NO_RECEIPT = "The Linear claim has no mutation receipt";

/** Read the issue's history for the claim's verdicts. */
async function claimHistory(settings: PublisherSettings, workId: string) {
  const work = parseLinearWorkId(workId);
  const org = work && settings.linear?.[work.organizationId];
  if (!work || !org)
    throw new ProgramFailed("The Linear organization is not configured");
  const client = linearClient(
    work.organizationId,
    org.endpoint,
    tokenUse.of(org.tokenFile),
  );
  return await client.claimHistory(work.teamId, work.itemId);
}

/** The fields a claim wrote, and those that mutation answers settle alone. */
function writtenFields(record: ClaimRecord, tries: readonly EffectTry[]) {
  const unanswered = unansweredFields(record, tries);
  const answered = (historyDecides: boolean) => {
    const written = writtenClaim(record, tries, historyDecides);
    return typeof written === "object" ? written : undefined;
  };
  // The history decides only for writes that acted as one Linear user.
  const users = new Set(
    Object.values(record.intents ?? {}).map((intent) => intent?.viewerId),
  );
  const oneUser = users.size === 1;
  const confirmed = answered(oneUser);
  const fields = [
    ...new Set([
      ...(Object.keys(confirmed?.claimed ?? {}) as (keyof ClaimedFields)[]),
      ...unanswered,
    ]),
  ];
  const open = unanswered.length > 0;
  return {
    fields,
    unanswered,
    oneUser,
    settled: open ? undefined : answered(false),
    traced: open ? undefined : confirmed,
  };
}

/** The claim narrowed to `mine`, at `revision`. */
function narrowed(
  record: ClaimRecord,
  mine: readonly (keyof ClaimedFields)[],
  revision: number,
) {
  const { stateId, assigneeId } = record.claimed ?? {};
  return {
    ...record,
    claimed: {
      ...(mine.includes("stateId") && stateId !== undefined && { stateId }),
      ...(mine.includes("assigneeId") &&
        assigneeId !== undefined && { assigneeId }),
    },
    revision,
  };
}

/** What recovery may take back of a claim that wrote something, or why it
 * stays. Mutation answers prove a field written; the issue's history proves one
 * without an answer, and keeps any field that somebody else changed since. */
export async function claimToUndo(
  settings: PublisherSettings,
  { workId }: Pick<Grant, "workId">,
  record: ClaimRecord,
  tries: readonly EffectTry[],
  afterShutdown = false,
): Promise<(ClaimRecord & { revision: number }) | { readonly reason: string }> {
  const { fields, unanswered, oneUser, settled, traced } = writtenFields(
    record,
    tries,
  );
  if (!record.intents || fields.length === 0)
    return settled ?? { reason: NO_RECEIPT };
  const history = await claimHistory(settings, workId).catch(
    (error: unknown) => ({
      reason: error instanceof Error ? error.message : String(error),
    }),
  );
  if ("reason" in history) return settled ?? history;
  const verdicts = claimVerdict(history, record.intents, fields, unanswered);
  if (fields.some((field) => verdicts[field] === "unknown"))
    return { reason: "The issue's history does not show who made the change" };
  const mine = fields.filter((field) => verdicts[field] === "mine");
  if (mine.length === 0)
    return { reason: "Somebody else changed the issue since the claim" };
  // Past a launch, other fields may have changed since the claim. Use that
  // revision only when the history covers it and one identity wrote the claim.
  const coversLatest =
    afterShutdown &&
    oneUser &&
    history.entries.some(
      ({ createdAtMs }) => createdAtMs === history.updatedAtMs,
    );
  const whole = traced && mine.length === fields.length && !coversLatest;
  return narrowed(record, mine, whole ? traced.revision : history.updatedAtMs);
}

/** Journal steps that prove a launch has handed over no live worker. */
const NO_WORKER = new Set<Step>([
  "reserving",
  "reserved",
  "refused",
  "absent",
  "not-started",
]);

/** A refusal gives back its own claim. A shutdown can give back the claim
 * after launch only when the ledger proves the worker exited. */
export const launchBlocksClaimUndo = (
  tries: readonly EffectTry[],
  afterLaunch: ClaimUndoLease["afterLaunch"],
) =>
  afterLaunch !== "refusal" &&
  tries.some(
    ({ request, step, proof }) =>
      request.effectKind === "launch" &&
      !NO_WORKER.has(step) &&
      !(afterLaunch === "shutdown" && proof?.kind === "launch-exited"),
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

/** Whether an attempt still has its lease. Asked right before a write. */
export type Holds = () => boolean | Promise<boolean>;

/** Lease checks before rollback. After the last issue read, only a local
 * check can guard the write without leaving another wait for a human edit. */
export interface ClaimUndoLease {
  readonly holds?: Holds;
  /** Also for `needsMs` more, where a write needs that long. */
  readonly live: (needsMs?: number) => boolean;
  /** Whether no renewal can come any more. Without it, whether it is not live. */
  readonly isOver?: () => boolean;
  readonly afterLaunch?: "refusal" | "shutdown" | undefined;
  /** What the agent said when it refused. */
  readonly refused?: Pick<Refused, "reason"> | undefined;
}

/** Whether an attempt may still write to its issue after `ended`, and not
 * wait for an answer. */
const mayWriteNow = (ended: AbortSignal) =>
  !ended.aborted || STILL_HELD.has(ended.reason);

/** Whether an attempt may still write to its issue after its last read of the
 * issue. `live` answers from the last lease check and the clock, without
 * waiting, so the check does not open a window for a person's change. */
const mayStillWrite = (ended: AbortSignal, live: () => boolean = () => true) =>
  mayWriteNow(ended) && live();

/** Whether an attempt may still write to its issue. `holds` can wait, and
 * `ended` is read after it, because it may come while the lease is asked
 * about. */
const mayWrite =
  (ended: AbortSignal, holds: Holds = () => true) =>
  async () =>
    (await holds()) && mayWriteNow(ended);

/** Take back what a claim wrote, unless somebody has changed the issue since.
 * The attempt still holds the issue, and its ledger admits one write of each
 * kind, so this one asks for no admission. It repeats nothing: whatever stops
 * it leaves the claim's writes, and is told as the state they left. */
export async function undoLinearClaim(
  settings: PublisherSettings,
  { workId }: Pick<Grant, "workId">,
  { before, claimed = {}, state, revision }: ClaimRecord,
  ended: AbortSignal,
  holds?: Holds,
  live?: () => boolean,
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
      () => mayStillWrite(ended, live),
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

/** How long a refusal that passes by itself asks to wait, or undefined for
 * one that does not pass: Linear's or GitHub's request limit, and a GitHub read
 * that got no answer or a fault of GitHub's own. */
function passingWait(error: unknown): { readonly waitMs: number } | undefined {
  if (error instanceof LinearRateLimited || error instanceof JiraRateLimited)
    return { waitMs: error.retryAfterMs ?? 0 };
  if (error instanceof GitHubLimited) return { waitMs: error.waitMs ?? 0 };
  return error instanceof GitHubUnanswered ? { waitMs: 0 } : undefined;
}

/** A throttled pickup spends at most its original lease window waiting. Each
 * try reads the issue again before it writes, so it needs several requests, and
 * the source may name the wait for one. The pauses grow until enough are free. */
export async function retryLinearClaim<T>(
  options: Pick<ClaimOptions, "grant" | "now" | "signal" | "pauseFile">,
  ask: (retried: boolean) => Promise<T>,
): Promise<T> {
  const { grant, now, signal, pauseFile } = options;
  for (let backoff = 0; ; backoff = Math.min(backoff * 2, MAX_BACKOFF_MS)) {
    try {
      return await ask(backoff > 0);
    } catch (error) {
      const passing = passingWait(error);
      if (!passing) throw error;
      backoff ||= FIRST_BACKOFF_MS;
      const left = Math.max(0, grant.endsAtMs - now());
      const wait = Math.max(backoff, passing.waitMs);
      const mayGoOn = await waited(Math.min(wait, left), signal, pauseFile);
      if (!mayGoOn || wait >= left || now() >= grant.endsAtMs)
        throw new LinearClaimDeferred((error as Error).message);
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

/** Save what a write asks for before it is sent, unless the issue `shown`
 * right before it has the value already. */
const intend =
  (
    record: ClaimRecord,
    save: () => void,
    field: keyof ClaimedFields,
    toId: string,
  ) =>
  (shown: ClaimedFields & { viewerId: string | null; updatedAtMs: number }) => {
    if (shown[field] === toId || !shown.viewerId) return;
    const { viewerId, updatedAtMs: sinceMs, stateId, assigneeId } = shown;
    const seen = { stateId, assigneeId };
    record.intents = {
      ...record.intents,
      [field]: { toId, viewerId, sinceMs, seen },
    };
    save();
  };

async function tryClaim(options: ClaimOptions): Promise<void> {
  const { settings, offer, grant, ledger, now, signal } = options;
  const { record = {}, save = () => undefined } = options;
  const recorded = async (
    field: keyof ClaimedFields,
    write: Promise<LinearClaimWrite>,
  ) => {
    const written = await write;
    if ("revision" in written && !written.alreadySet) {
      record.receipts = { ...record.receipts, [field]: written.revision };
      save();
    }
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
      // A write is handed over once its intent is saved.
      const { stateId, assigneeId } = shown;
      if (!reason && !record.receipts && !record.intents) {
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
            "stateId",
            client.applyState(
              work.teamId,
              work.itemId,
              resolved.name,
              (shown) => {
                const refused = refusal(shown);
                if (!refused)
                  intend(record, save, "stateId", resolved.id)(shown);
                return refused;
              },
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
            "assigneeId",
            client.applyAssign(
              work.teamId,
              work.itemId,
              assignee,
              (shown) => {
                const stateRevision = record.receipts?.stateId;
                if (
                  stateRevision !== undefined &&
                  shown.updatedAtMs !== stateRevision
                ) {
                  record.stateChangedSinceReceipt = true;
                  save();
                }
                const refused = refusal(shown, true);
                if (!refused)
                  intend(record, save, "assigneeId", assignee.id)(shown);
                return refused;
              },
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
