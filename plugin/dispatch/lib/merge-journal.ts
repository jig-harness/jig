/** Durable merge intents and audit work. A lost answer never authorizes another mutation. */
import { isRecord } from "../../shared/guards.ts";
import { Defect } from "../../shared/outcome.ts";
import { currentIso, currentMs } from "../../shared/time.ts";
import {
  commentOnPull,
  createLabel,
  editLabels,
  pullRequestLabels,
} from "./forge.ts";
import { ghJson } from "../../skills/drive-pr/scripts/lib/default-branch.ts";
import { type EventRow, insertRow } from "./log.ts";
import type { MergeAdmission } from "./merge-policy.ts";
import { MERGE_JOURNAL_KEY_PREFIX, pickupReads } from "./pickup-reads.ts";
import { ended, secondsLeft, type TickBound } from "./sources/bounded.ts";
import { stateDb } from "./state.ts";
import type { TickComments } from "./tick-comments.ts";

const MERGE_ATTEMPT_LIMIT = 3;
const SETTLE_ATTEMPT_LIMIT = 5;
const SETTLE_BACKOFF_MS = [60_000, 300_000, 900_000, 3_600_000] as const;

interface Destination {
  name: string;
  head: string;
}

interface Attempt {
  pr: number;
  head: string;
  base: Destination | null;
  app: string;
  audit: string;
  label: string | null;
  retry: number;
}

function prefix(slug: string): string {
  return `${MERGE_JOURNAL_KEY_PREFIX}:${slug.toLowerCase()}:`;
}

function attemptPrefix(
  slug: string,
  attempt: Pick<Attempt, "pr" | "head">,
): string {
  return `${prefix(slug)}${attempt.pr}:${attempt.head}`;
}

const keyOf = (slug: string, attempt: Attempt) =>
  `${attemptPrefix(slug, attempt)}${attempt.retry === 0 ? "" : `:retry-${attempt.retry}`}`;

function stateKey(intentKey: string, state: string): string {
  return `${intentKey.slice(0, -6)}${state}`;
}

function event(
  slug: string,
  attempt: Attempt,
  state:
    | "intent"
    | "merged"
    | "closed"
    | "audited"
    | "refused"
    | "exhausted"
    | "mismatch",
  reason: string = attempt.audit,
): EventRow {
  return {
    kind: "event",
    key: `${keyOf(slug, attempt)}:${state}`,
    at: currentIso(),
    repo: slug,
    stage: "merge",
    target: `PR #${attempt.pr}`,
    event: `delegated merge ${state}`,
    account: attempt.app,
    class:
      state === "merged" ? "merged" : state === "refused" ? "refused" : null,
    reason,
    mergeAttempt: attempt,
  };
}

function save(
  slug: string,
  attempt: Attempt,
  state: Parameters<typeof event>[2],
  reason?: string,
): boolean {
  return insertRow(stateDb(), event(slug, attempt, state, reason));
}

function intentKeys(slug: string, pr: number, head: string): string[] {
  const start = attemptPrefix(slug, { pr, head });
  return stateDb()
    .query<{ key: string }, [string, string]>(
      `SELECT key FROM log WHERE key >= ? AND key < ? AND key LIKE '%:intent' ORDER BY key`,
    )
    .all(start, `${start};`)
    .map((row) => row.key);
}

function hasState(intentKey: string, state: string): boolean {
  return (
    stateDb()
      .query("SELECT 1 FROM log WHERE key = ?")
      .get(stateKey(intentKey, state)) !== null
  );
}

/** Whether this attempt already recorded `state`, found by its own key. */
function attemptHasState(
  slug: string,
  attempt: Attempt,
  state: string,
): boolean {
  return hasState(`${keyOf(slug, attempt)}:intent`, state);
}

/**
 * Sent and uncertain attempts stay fenced forever. Only a history made
 * entirely of definite unsent refusals earns one of the bounded retries.
 */
export function previouslyAttempted(
  slug: string,
  pr: number,
  head: string,
): boolean {
  const keys = intentKeys(slug, pr, head);
  if (keys.length === 0) return false;
  const unsentOnly = keys.every(
    (key) =>
      hasState(key, "refused") &&
      !["closed", "merged", "audited", "exhausted", "mismatch"].some((state) =>
        hasState(key, state),
      ),
  );
  return !unsentOnly || keys.length >= MERGE_ATTEMPT_LIMIT;
}

function recordMergeIntent(
  slug: string,
  pr: number,
  app: string,
  admitted: MergeAdmission,
  base: Destination,
  label: string | null,
): Attempt | null {
  const previous = intentKeys(slug, pr, admitted.head);
  if (
    previous.length >= MERGE_ATTEMPT_LIMIT ||
    previouslyAttempted(slug, pr, admitted.head)
  )
    return null;
  const { head, className, checks, certificate } = admitted;
  const audit = `Delegated merge under class \`${className}\` at commit \`${head}\` into \`${base.name}\` (then at \`${base.head}\`). Checks passed: ${checks.map((check) => JSON.stringify(check)).join(", ")}. The drive certified that head at ${certificate.at}.`;
  const attempt = {
    pr,
    head,
    base: { name: base.name, head: base.head },
    app,
    audit,
    label,
    retry: previous.length,
  };
  return save(slug, attempt, "intent") ? attempt : null;
}

const VERIFICATION_KEY = `${MERGE_JOURNAL_KEY_PREFIX}-verification`;

interface PendingVerification {
  slug: string;
  attempt: Attempt;
  reason: string | null;
  stopped: boolean;
}

/** One host-wide unfinished write. A damaged record refuses all merges. */
export function pendingMergeVerification(): PendingVerification | null {
  const row = stateDb()
    .query<{ value: string }, [string]>(
      "SELECT value FROM pickup_reads WHERE key = ?",
    )
    .get(VERIFICATION_KEY);
  if (row === null) return null;
  const value: unknown = JSON.parse(row.value);
  if (
    !isRecord(value) ||
    typeof value.slug !== "string" ||
    !/^[a-z0-9][a-z0-9-]*\/[a-z0-9._-]+$/i.test(value.slug) ||
    (value.reason !== null && typeof value.reason !== "string")
  )
    throw new Defect("the host's pending merge verification does not read");
  return {
    slug: value.slug,
    attempt: decodeAttempt(row.value),
    reason: value.reason,
    stopped: value.stopped === true,
  };
}

/** Commit the audit intent and the host interlock together before sending the mutation. */
export function armMergeVerification(
  slug: string,
  pr: number,
  app: string,
  admitted: MergeAdmission,
  base: Destination,
  label: string | null,
): Attempt | null {
  const db = stateDb();
  return db
    .transaction(() => {
      if (pendingMergeVerification() !== null) return null;
      const attempt = recordMergeIntent(slug, pr, app, admitted, base, label);
      if (attempt === null) return null;
      db.query("INSERT INTO pickup_reads (key, value) VALUES (?, ?)").run(
        VERIFICATION_KEY,
        JSON.stringify({
          slug,
          key: keyOf(slug, attempt),
          mergeAttempt: attempt,
          reason: null,
        }),
      );
      return attempt;
    })
    .immediate();
}

function clearVerification(slug: string, attempt: Attempt): void {
  stateDb()
    .query(
      "DELETE FROM pickup_reads WHERE key = ? AND json_extract(value, '$.key') = ?",
    )
    .run(VERIFICATION_KEY, keyOf(slug, attempt));
}

/** Removing the host stop acknowledges its recorded mismatch. */
export function releaseMergeVerification(pending: PendingVerification): void {
  if (pending.stopped) clearVerification(pending.slug, pending.attempt);
}

function decodeAttempt(row: string): Attempt {
  const value: unknown = JSON.parse(row);
  const a = isRecord(value) ? value.mergeAttempt : undefined;
  if (!isRecord(a))
    throw new Defect("the delegated merge journal has an unreadable intent");
  const base = a.base === undefined ? null : a.base;
  const retry = a.retry === undefined ? 0 : a.retry;
  if (
    typeof a.pr !== "number" ||
    typeof a.head !== "string" ||
    typeof a.app !== "string" ||
    typeof a.audit !== "string" ||
    (a.label !== null && typeof a.label !== "string") ||
    !Number.isSafeInteger(retry) ||
    (retry as number) < 0 ||
    (base !== null &&
      (!isRecord(base) ||
        typeof base.name !== "string" ||
        typeof base.head !== "string" ||
        !/^[0-9a-f]{40}$/.test(base.head)))
  )
    throw new Defect("the delegated merge journal has an unreadable intent");
  return {
    pr: a.pr,
    head: a.head,
    base:
      base === null
        ? null
        : { name: base.name as string, head: base.head as string },
    app: a.app,
    audit: a.audit,
    label: a.label,
    retry: retry as number,
  };
}

interface PendingIntent {
  key: string;
  attempt: Attempt;
}

type SettlementKind = "reconcile" | "audit";

function cadencePrefix(kind: SettlementKind): string {
  return `${MERGE_JOURNAL_KEY_PREFIX}-cadence:${kind}:`;
}

function cadenceKey(
  slug: string,
  attempt: Attempt,
  kind: SettlementKind,
): string {
  return `${cadencePrefix(kind)}${keyOf(slug, attempt)}:`;
}

function pending(
  slug: string,
  merged: boolean,
  after: string,
  nowMs: number,
): PendingIntent[] {
  const start = prefix(slug);
  const end = `${start.slice(0, -1)};`;
  const kind: SettlementKind = merged ? "audit" : "reconcile";
  return stateDb()
    .query<
      { key: string; row: string },
      [string, string, string, number, number, string]
    >(`
    SELECT intent.key, intent.row
    FROM log intent
    LEFT JOIN log merged ON merged.key = substr(intent.key, 1, length(intent.key)-6) || 'merged'
    LEFT JOIN pickup_reads pace ON pace.key = ? || substr(intent.key, 1, length(intent.key)-6)
    WHERE intent.key >= ? AND intent.key < ? AND intent.key LIKE '%:intent'
      AND (merged.key IS NOT NULL) = ?
      AND NOT EXISTS (
        SELECT 1 FROM log done WHERE done.key IN (
          substr(intent.key, 1, length(intent.key)-6) || 'closed',
          substr(intent.key, 1, length(intent.key)-6) || 'refused',
          substr(intent.key, 1, length(intent.key)-6) || 'audited',
          substr(intent.key, 1, length(intent.key)-6) || 'exhausted',
          substr(intent.key, 1, length(intent.key)-6) || 'mismatch'
        )
      )
      AND (
        pace.value IS NULL OR
        CAST(json_extract(pace.value, '$.nextAtMs') AS INTEGER) <= ?
      )
    ORDER BY intent.key <= ?, intent.key LIMIT 5`)
    .all(cadencePrefix(kind), start, end, Number(merged), nowMs, after)
    .map(({ key, row }) => ({ key, attempt: decodeAttempt(row) }));
}

/** Record a definite unsent refusal while retaining its per-attempt history. */
export function recordMergeRefusal(
  slug: string,
  attempt: Attempt,
  reason: string,
): void {
  stateDb().transaction(() => {
    save(slug, attempt, "refused", reason);
    // A refusal is the definite unsent outcome, so it releases the host's own
    // interlock. An attempt a mismatch already fenced was sent, though, and its
    // pending record is the only host-wide stop the later tick can replay when
    // the pause write failed: keep it, or another target could arm in between.
    if (!attemptHasState(slug, attempt, "mismatch"))
      clearVerification(slug, attempt);
  })();
}

/** A person-readable line about the failure a wrapper reason discarded: its class and a bounded reason, never a raw dump. */
function underlyingFailure(cause: unknown): string {
  if (!isRecord(cause) || typeof cause.code !== "string") return "";
  const reason =
    typeof cause.reason === "string"
      ? `: ${cause.reason.slice(0, 255).replace(/\.$/, "")}`
      : "";
  return ` Underlying failure (${cause.code})${reason}.`;
}

/** Preserve the observed mismatch and keep it out of ordinary success reconciliation. The journal's event carries a bounded line about `cause`, the failure the wrapper reason hid; the pending record keeps the concise reason a replay re-raises. */
export function recordMergeMismatch(
  slug: string,
  attempt: Attempt,
  reason: string,
  stopped: boolean,
  cause?: unknown,
): void {
  stateDb().transaction(() => {
    save(slug, attempt, "mismatch", `${reason}${underlyingFailure(cause)}`);
    stateDb()
      .query(
        "UPDATE pickup_reads SET value = json_set(value, '$.reason', ?, '$.stopped', json(?)) WHERE key = ? AND json_extract(value, '$.key') = ?",
      )
      .run(
        reason,
        JSON.stringify(stopped),
        VERIFICATION_KEY,
        keyOf(slug, attempt),
      );
  })();
}

interface AuditIo {
  comments: TickComments;
  login: string | null;
  bound: TickBound;
  unread: (pr: number, reason: string) => void;
}

function readOutcome(
  value: unknown,
  attempt: Attempt,
): "merged" | "closed" | "pending" {
  if (
    !isRecord(value) ||
    !isRecord(value.head) ||
    typeof value.head.sha !== "string" ||
    !isRecord(value.base) ||
    typeof value.base.ref !== "string" ||
    attempt.base === null
  )
    return "pending";
  if (value.base.ref !== attempt.base.name) return "closed";
  const { state, merged, merged_by, head } = value;
  if (state === "open") return head.sha === attempt.head ? "pending" : "closed";
  if (state !== "closed") return "pending";
  if (merged === false) return "closed";
  if (
    merged !== true ||
    !isRecord(merged_by) ||
    typeof merged_by.login !== "string"
  )
    return "pending";
  return merged_by.login.toLowerCase() === attempt.app &&
    head.sha === attempt.head
    ? "merged"
    : "closed";
}

type Reconciliation =
  | { state: "merged" | "closed" }
  | { state: "pending"; reason: string };

/** Attribute an uncertain outcome to the App only at the admitted head and base. */
async function reconcile(
  slug: string,
  attempt: Attempt,
  io: AuditIo,
): Promise<Reconciliation> {
  const read = await ghJson(
    ["api", `repos/${slug}/pulls/${attempt.pr}`],
    "the delegated merge outcome",
    undefined,
    secondsLeft(io.bound),
    slug,
  );
  if (!read.ok) return { state: "pending", reason: read.failure.reason };
  const state = readOutcome(read.value, attempt);
  return state === "pending"
    ? {
        state,
        reason:
          "the pull request remains open or its outcome is not completely readable at the attempted head and base",
      }
    : { state };
}

interface Pace {
  count: number;
  nextAtMs: number | null;
  reason: string;
  exhausted?: true;
}

function defer(
  slug: string,
  attempt: Attempt,
  kind: SettlementKind,
  reason: string,
  nowMs: number,
  io: AuditIo,
): void {
  const key = cadenceKey(slug, attempt, kind);
  const previous = pickupReads.get<Pace>(key);
  const count =
    previous !== null &&
    Number.isSafeInteger(previous.count) &&
    previous.count > 0
      ? previous.count + 1
      : 1;
  if (count >= SETTLE_ATTEMPT_LIMIT) {
    const why = `delegated merge ${kind} exhausted after ${count} attempts; a person must settle it: ${reason}`;
    save(slug, attempt, "exhausted", why);
    pickupReads.set(key, { count, nextAtMs: null, reason, exhausted: true });
    io.unread(attempt.pr, why);
    return;
  }
  const delay = SETTLE_BACKOFF_MS[count - 1] ?? 3_600_000;
  pickupReads.set(key, { count, nextAtMs: nowMs + delay, reason });
}

async function auditComment(
  slug: string,
  attempt: Attempt,
  io: AuditIo,
): Promise<string | null> {
  const { pr, head } = attempt;
  const marker = `<!-- jig-delegated-merge:${head} -->`;
  const listed = await io.comments.read(slug, pr);
  if (!listed.ok) return listed.failure.reason;
  if (ended(io.bound))
    return "the audit deadline passed before its comment read";
  const exists = listed.value.some(
    (entry) =>
      isRecord(entry) &&
      isRecord(entry.user) &&
      entry.user.login === io.login &&
      typeof entry.body === "string" &&
      entry.body.startsWith(marker),
  );
  if (exists) return null;
  const written = await commentOnPull(
    slug,
    pr,
    `${marker}\n${attempt.audit}`,
    secondsLeft(io.bound),
  );
  io.comments.forget(slug, pr);
  return written.ok ? null : written.failure.reason;
}

async function auditLabel(
  slug: string,
  pr: number,
  label: string,
  io: AuditIo,
): Promise<string | null> {
  const labels = await pullRequestLabels(slug, pr, secondsLeft(io.bound));
  if (!labels.ok) return labels.failure.reason;
  if (ended(io.bound)) return "the audit deadline passed before its label read";
  if (labels.value.includes(label)) return null;
  const edited = await editLabels(slug, pr, [label], [], secondsLeft(io.bound));
  if (edited.ok) return null;
  if (edited.failure.code === "missing-label" && !ended(io.bound)) {
    const created = await createLabel(
      slug,
      {
        name: label,
        color: "c5def5",
        description:
          "The dispatcher merged this pull request at its certified head",
      },
      secondsLeft(io.bound),
    );
    if (created.ok || created.failure.code === "exists")
      return "the outcome label was created; applying it needs a fresh audit";
    return created.failure.reason;
  }
  return edited.failure.reason;
}

type AuditResult = { ok: true } | { ok: false; reason: string };

async function auditMerge(
  slug: string,
  attempt: Attempt,
  io: AuditIo,
): Promise<AuditResult> {
  if (ended(io.bound))
    return { ok: false, reason: "the audit deadline passed" };
  if (io.login === null)
    return {
      ok: false,
      reason: "the dispatcher identity could not be verified",
    };
  const comment = await auditComment(slug, attempt, io);
  if (comment !== null) return { ok: false, reason: comment };
  if (ended(io.bound))
    return { ok: false, reason: "the audit deadline passed" };
  if (attempt.label !== null) {
    const label = await auditLabel(slug, attempt.pr, attempt.label, io);
    if (label !== null) return { ok: false, reason: label };
  }
  save(slug, attempt, "audited");
  return { ok: true };
}

async function runAudit(
  slug: string,
  attempt: Attempt,
  io: AuditIo,
  nowMs: number,
): Promise<void> {
  const audited = await auditMerge(slug, attempt, io);
  if (audited.ok) {
    pickupReads.set(cadenceKey(slug, attempt, "audit"), null);
    return;
  }
  io.unread(attempt.pr, audited.reason);
  defer(slug, attempt, "audit", audited.reason, nowMs, io);
}

export async function recordMergeSuccess(
  slug: string,
  attempt: Attempt,
  io: AuditIo,
  nowMs = currentMs(),
): Promise<void> {
  stateDb().transaction(() => {
    save(slug, attempt, "merged");
    clearVerification(slug, attempt);
  })();
  await runAudit(slug, attempt, io, nowMs);
}

/** One pending intent: finish its audit, or learn its outcome first. */
async function settleIntent(
  slug: string,
  attempt: Attempt,
  merged: boolean,
  io: AuditIo,
  nowMs: number,
): Promise<void> {
  if (merged) return runAudit(slug, attempt, io, nowMs);
  const outcome = await reconcile(slug, attempt, io);
  if (outcome.state === "pending") {
    io.unread(attempt.pr, outcome.reason);
    defer(slug, attempt, "reconcile", outcome.reason, nowMs, io);
    return;
  }
  save(slug, attempt, outcome.state);
  pickupReads.set(cadenceKey(slug, attempt, "reconcile"), null);
  if (outcome.state === "merged") await runAudit(slug, attempt, io, nowMs);
}

export async function settleMergeJournal(
  slug: string,
  io: AuditIo,
  tick = 0,
  nowMs = currentMs(),
): Promise<void> {
  if (pendingMergeVerification()?.slug.toLowerCase() === slug.toLowerCase())
    return;
  // Outstanding audits and uncertain writes each get part of the read budget.
  // Advance before the remote read so an unreadable oldest row cannot block later rows.
  for (const merged of [tick % 2 === 0, tick % 2 !== 0]) {
    const kind: SettlementKind = merged ? "audit" : "reconcile";
    const cursor = `${MERGE_JOURNAL_KEY_PREFIX}-cursor:${slug}:${kind}`;
    const after = pickupReads.get<string>(cursor) ?? "";
    for (const { key, attempt } of pending(slug, merged, after, nowMs)) {
      if (ended(io.bound)) return;
      pickupReads.set(cursor, key);
      await settleIntent(slug, attempt, merged, io, nowMs);
    }
  }
}
