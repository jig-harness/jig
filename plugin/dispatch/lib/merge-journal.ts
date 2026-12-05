/** Durable merge intents and audit work. A lost answer never authorizes another mutation. */
import { isRecord } from "../../shared/guards.ts";
import { Defect } from "../../shared/outcome.ts";
import { currentIso } from "../../shared/time.ts";
import {
  commentOnPull,
  createLabel,
  editLabels,
  ghJson,
  pullRequestLabels,
} from "./forge.ts";
import { type EventRow, insertRow } from "./log.ts";
import type { MergeAdmission } from "./merge-policy.ts";
import { pickupReads } from "./pickup-reads.ts";
import { ended, secondsLeft, type TickBound } from "./sources/bounded.ts";
import { stateDb } from "./state.ts";
import type { TickComments } from "./tick-comments.ts";

interface Attempt {
  pr: number;
  head: string;
  app: string;
  audit: string;
  label: string | null;
}

function prefix(slug: string): string {
  return `delegated-merge:${slug.toLowerCase()}:`;
}

const keyOf = (slug: string, attempt: Pick<Attempt, "pr" | "head">) =>
  `${prefix(slug)}${attempt.pr}:${attempt.head}`;

function event(
  slug: string,
  attempt: Attempt,
  state: "intent" | "merged" | "closed" | "audited" | "refused",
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

export function previouslyAttempted(
  slug: string,
  pr: number,
  head: string,
): boolean {
  return (
    stateDb()
      .query("SELECT 1 FROM log WHERE key = ?")
      .get(`${keyOf(slug, { pr, head })}:intent`) !== null
  );
}

export function recordMergeIntent(
  slug: string,
  pr: number,
  app: string,
  admitted: MergeAdmission,
  label: string | null,
): Attempt | null {
  const { head, className, checks, certificate } = admitted;
  const audit = `Delegated merge under class \`${className}\` at commit \`${head}\`. Checks passed: ${checks.map((check) => JSON.stringify(check)).join(", ")}. The drive certified that head at ${certificate.at}.`;
  const attempt = { pr, head, app, audit, label };
  return save(slug, attempt, "intent") ? attempt : null;
}

/** Whether the journal proves, or still owes a determination of, a delegated merge. */
export function hasMergeEvidence(slug: string, pr: number): boolean {
  const start = `${prefix(slug)}${pr}:`;
  const end = `${start.slice(0, -1)};`;
  return (
    stateDb()
      .query(`
    SELECT 1 FROM log intent
    WHERE intent.key >= ? AND intent.key < ? AND intent.key LIKE '%:intent'
      AND NOT EXISTS (
        SELECT 1 FROM log refused WHERE refused.key IN (
          substr(intent.key, 1, length(intent.key)-6) || 'closed',
          substr(intent.key, 1, length(intent.key)-6) || 'refused'
        )
      )
    LIMIT 1`)
      .get(start, end) !== null
  );
}

function decodeAttempt(row: string): Attempt {
  const value: unknown = JSON.parse(row);
  const a = isRecord(value) ? value.mergeAttempt : undefined;
  if (
    !isRecord(a) ||
    typeof a.pr !== "number" ||
    typeof a.head !== "string" ||
    typeof a.app !== "string" ||
    typeof a.audit !== "string" ||
    (a.label !== null && typeof a.label !== "string")
  )
    throw new Defect("the delegated merge journal has an unreadable intent");
  return { pr: a.pr, head: a.head, app: a.app, audit: a.audit, label: a.label };
}

interface PendingIntent {
  key: string;
  attempt: Attempt;
}

function pending(
  slug: string,
  merged: boolean,
  after: string,
): PendingIntent[] {
  const start = prefix(slug);
  const end = `${start.slice(0, -1)};`;
  return stateDb()
    .query<{ key: string; row: string }, [string, string, number, string]>(`
    SELECT intent.key, intent.row
    FROM log intent
    LEFT JOIN log merged ON merged.key = substr(intent.key, 1, length(intent.key)-6) || 'merged'
    WHERE intent.key >= ? AND intent.key < ? AND intent.key LIKE '%:intent'
      AND (merged.key IS NOT NULL) = ?
      AND NOT EXISTS (
        SELECT 1 FROM log done WHERE done.key IN (
          substr(intent.key, 1, length(intent.key)-6) || 'closed',
          substr(intent.key, 1, length(intent.key)-6) || 'refused',
          substr(intent.key, 1, length(intent.key)-6) || 'audited'
        )
      )
    ORDER BY intent.key <= ?, intent.key LIMIT 5`)
    .all(start, end, Number(merged), after)
    .map(({ key, row }) => ({ key, attempt: decodeAttempt(row) }));
}

/** Record a definite refusal while retaining the attempted-head fence. */
export function recordMergeRefusal(
  slug: string,
  attempt: Attempt,
  reason: string,
): void {
  save(slug, attempt, "refused", reason);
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
    typeof value.head.sha !== "string"
  )
    return "pending";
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

/** Attribute an uncertain outcome to the App only when GitHub says it merged that head. */
async function reconcile(
  slug: string,
  attempt: Attempt,
  io: AuditIo,
): Promise<boolean> {
  const read = await ghJson(
    ["api", `repos/${slug}/pulls/${attempt.pr}`],
    "the delegated merge outcome",
    undefined,
    secondsLeft(io.bound),
    slug,
  );
  if (!read.ok) {
    io.unread(attempt.pr, read.failure.reason);
    return false;
  }
  const state = readOutcome(read.value, attempt);
  if (state !== "pending") save(slug, attempt, state);
  return state === "merged";
}

async function auditComment(
  slug: string,
  attempt: Attempt,
  io: AuditIo,
): Promise<boolean> {
  const { pr, head } = attempt;
  const marker = `<!-- jig-delegated-merge:${head} -->`;
  const listed = await io.comments.read(slug, pr);
  if (!listed.ok) {
    io.unread(pr, listed.failure.reason);
    return false;
  }
  if (ended(io.bound)) return false;
  const exists = listed.value.some(
    (entry) =>
      isRecord(entry) &&
      isRecord(entry.user) &&
      entry.user.login === io.login &&
      typeof entry.body === "string" &&
      entry.body.startsWith(marker),
  );
  if (exists) return true;
  const written = await commentOnPull(
    slug,
    pr,
    `${marker}\n${attempt.audit}`,
    secondsLeft(io.bound),
  );
  io.comments.forget(slug, pr);
  if (!written.ok) io.unread(pr, written.failure.reason);
  return written.ok;
}

async function auditLabel(
  slug: string,
  pr: number,
  label: string,
  io: AuditIo,
): Promise<boolean> {
  const labels = await pullRequestLabels(slug, pr, secondsLeft(io.bound));
  if (!labels.ok) {
    io.unread(pr, labels.failure.reason);
    return false;
  }
  if (ended(io.bound)) return false;
  if (labels.value.includes(label)) return true;
  const edited = await editLabels(slug, pr, [label], [], secondsLeft(io.bound));
  if (edited.ok) return true;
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
    if (created.ok || created.failure.code === "exists") return false;
    io.unread(pr, created.failure.reason);
  } else io.unread(pr, edited.failure.reason);
  return false;
}

async function auditMerge(
  slug: string,
  attempt: Attempt,
  io: AuditIo,
): Promise<void> {
  if (ended(io.bound) || io.login === null) return;
  if (!(await auditComment(slug, attempt, io)) || ended(io.bound)) return;
  if (
    attempt.label !== null &&
    !(await auditLabel(slug, attempt.pr, attempt.label, io))
  )
    return;
  save(slug, attempt, "audited");
}

export async function recordMergeSuccess(
  slug: string,
  attempt: Attempt,
  io: AuditIo,
): Promise<void> {
  save(slug, attempt, "merged");
  await auditMerge(slug, attempt, io);
}

export async function settleMergeJournal(
  slug: string,
  io: AuditIo,
  tick = 0,
): Promise<void> {
  // Outstanding audits and uncertain writes each get part of the read budget.
  // Advance before the remote read so an unreadable oldest row cannot block later rows.
  for (const merged of [tick % 2 === 0, tick % 2 !== 0]) {
    const cursor = `delegated-merge-cursor:${slug}:${merged ? "audit" : "reconcile"}`;
    const after = pickupReads.get<string>(cursor) ?? "";
    for (const { key, attempt } of pending(slug, merged, after)) {
      if (ended(io.bound)) return;
      pickupReads.set(cursor, key);
      if (merged || (await reconcile(slug, attempt, io)))
        await auditMerge(slug, attempt, io);
    }
  }
}
