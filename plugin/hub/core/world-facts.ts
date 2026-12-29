/** The same fact names and source versions for webhook and authoritative writes. */
import { isRecord } from "../../shared/guards.ts";
import { checkRunSummaryOf } from "../../shared/reviewer-profiles.ts";
import { parseMs } from "../../shared/time.ts";
import type { JsonValue } from "./operations.ts";
import type { FactWrite, TargetWrite } from "./world-operations.ts";

export const record = (value: unknown): Record<string, unknown> | null =>
  isRecord(value) ? value : null;

/** `value` when it is a string; null otherwise, as a fact holds a field the source left out. */
const text = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

/** Linear's issue UUID is stable across team moves and identifier changes. */
export function linearIssueId(value: unknown): string | null {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value,
    )
    ? value.toLowerCase()
    : null;
}

export function sourceVersion(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const version = parseMs(value);
  return Number.isSafeInteger(version) && version >= 0 ? version : null;
}

/**
 * A pull request's answer without what its base and head embed of their
 * repositories beyond who they are: the rest (`pushed_at`,
 * `open_issues_count`, `size`) moves with any push or issue anywhere in the
 * repository, which changes nothing of the pull request's own.
 */
export function pullOwnFields(body: unknown): unknown {
  const pull = record(body);
  if (pull === null) return body;
  const side = (value: unknown) => {
    const end = record(value);
    if (end === null || !("repo" in end)) return value;
    const repo = record(end.repo);
    return {
      ...end,
      repo: repo && { id: repo.id ?? null, full_name: repo.full_name ?? null },
    };
  };
  return { ...pull, base: side(pull.base), head: side(pull.head) };
}

/**
 * A pull request's own facts at its `updated_at`. Its mergeability is kept
 * as GitHub computed it, with its merge state (`mergeStateStatus`, null
 * when the document names none) and the head and base commit it was
 * computed for (`mergeableHead`, `mergeableBase`), all from one document;
 * `authoritative`, a read of the pull request itself, also keeps a null
 * one, which says GitHub is computing it, where a delivery's null says
 * only that its payload did not carry it.
 */
export function pullWrite(
  target: string,
  value: unknown,
  authoritative = false,
): TargetWrite | null {
  const pull = record(value);
  const version = sourceVersion(pull?.updated_at);
  if (pull === null || version === null) return null;
  const facts: FactWrite[] = [];
  const put = (fact: string, value: unknown) => {
    if (
      typeof value === "string" ||
      typeof value === "boolean" ||
      value === null
    )
      facts.push({ fact, value, version });
  };
  put("title", pull.title);
  put("state", pull.state);
  put("head", record(pull.head)?.sha);
  put("draft", pull.draft);
  mergeability(pull, put, authoritative);
  put("merged", pull.merged);
  put("url", pull.html_url);
  put("updatedAt", pull.updated_at);
  // What the dispatcher's pickup arms, adoption, work links and follow-ups
  // read of a pull request beside its state.
  put("created", pull.created_at);
  put("mergedAt", pull.merged_at);
  if (typeof pull.merged_at === "string")
    put("mergeCommit", pull.merge_commit_sha);
  put("body", pull.body);
  put("author", record(pull.user)?.login);
  const base = record(pull.base);
  put("baseRef", base?.ref);
  put("baseHead", base?.sha);
  putHead(pull.head, put);
  const labels = labelFact(pull.labels, version);
  if (labels !== null) facts.push(labels);
  const assignees = assigneeFact(pull.assignees, version);
  if (assignees !== null) facts.push(assignees);
  return {
    target,
    kind: "pull",
    facts,
    ...(typeof pull.state === "string"
      ? { open: { value: pull.state === "open", version } }
      : {}),
    ...(labels === null
      ? {}
      : { driveLabel: { value: labels.value.includes("drive"), version } }),
  };
}

/**
 * A pull request's mergeability, as `pullWrite` keeps it: GitHub's value,
 * its merge state and the head and base commit it was computed for, all
 * from the one document, which a push or a base the copy takes later
 * leaves behind; nothing when the document carries no mergeability.
 */
function mergeability(
  pull: Record<string, unknown>,
  put: (fact: string, value: unknown) => void,
  authoritative: boolean,
): void {
  const computing = authoritative && pull.mergeable === null;
  if (typeof pull.mergeable !== "boolean" && !computing) return;
  put("mergeable", pull.mergeable);
  put("mergeStateStatus", text(pull.mergeable_state));
  put("mergeableHead", record(pull.head)?.sha);
  put("mergeableBase", text(record(pull.base)?.sha));
}

export function labelFact(
  labels: unknown,
  version: number,
): (FactWrite & { value: string[] }) | null {
  if (!Array.isArray(labels)) return null;
  const names = labels.map((label: unknown) => record(label)?.name);
  return names.every((name) => typeof name === "string")
    ? {
        fact: "labels",
        value: [...new Set(names)].sort((left, right) =>
          left.localeCompare(right),
        ),
        version,
      }
    : null;
}

function putHead(
  value: unknown,
  put: (fact: string, field: unknown) => void,
): void {
  const head = record(value);
  put("headRef", head?.ref);
  if (head === null || !("repo" in head)) return;
  const repo = record(head.repo);
  put("headRepo", repo === null ? null : repo.full_name);
}

function assigneeFact(
  assignees: unknown,
  version: number,
): (FactWrite & { value: string[] }) | null {
  if (!Array.isArray(assignees)) return null;
  const logins = assignees.map((assignee: unknown) => record(assignee)?.login);
  return logins.every((login) => typeof login === "string")
    ? {
        fact: "assignees",
        value: [...new Set(logins)].sort((left, right) =>
          left.localeCompare(right),
        ),
        version,
      }
    : null;
}

function itemKey(value: unknown): string | null {
  return typeof value === "string" && value !== ""
    ? value
    : typeof value === "number" && Number.isSafeInteger(value)
      ? String(value)
      : null;
}

function observedVersion(
  fields: readonly unknown[],
  fallback: number | null = null,
): number | null {
  for (const field of fields)
    if (field !== undefined && field !== null) return sourceVersion(field);
  return fallback;
}

const VERSIONLESS_CHECK_STATES = new Set([
  "queued",
  "requested",
  "waiting",
  "pending",
]);

export function checkFact(
  value: unknown,
  observedAt?: number,
): FactWrite | null {
  const check = record(value);
  const id = itemKey(check?.id);
  const fallback =
    typeof check?.status === "string" &&
    VERSIONLESS_CHECK_STATES.has(check.status)
      ? (observedAt ?? null)
      : null;
  const version = observedVersion(
    [check?.completed_at, check?.started_at, check?.created_at],
    fallback,
  );
  if (check === null || id === null || version === null) return null;
  const suite = record(check.check_suite)?.id;
  const summary = checkRunSummaryOf(check.output);
  return {
    fact: `check:${id}`,
    value: {
      name: text(check.name),
      status: text(check.status),
      conclusion: text(check.conclusion),
      head: text(check.head_sha),
      // The run's link and its suite: which run of a name is the latest, and
      // the link a reader tells one run from another by.
      url: text(check.details_url),
      suite: itemKey(suite),
      // What a drive pass judges its reviewer by: the app that published the
      // run, its title, its summary and whether the summary says it gave up,
      // and when it started and ended.
      app: text(record(check.app)?.slug),
      title: text(record(check.output)?.title),
      summary: summary.summary ?? null,
      summaryGaveUp: summary.summaryGaveUp === true,
      startedAt: text(check.started_at),
      completedAt: text(check.completed_at),
    },
    version,
  };
}

/** Pending reviews have no submitted verdict and may have no source version. */
export function pendingReview(value: unknown): boolean {
  const review = record(value);
  return (
    itemKey(review?.id) !== null &&
    typeof review?.state === "string" &&
    review.state.toLowerCase() === "pending" &&
    (review.submitted_at === undefined || review.submitted_at === null)
  );
}

/**
 * A review's state, author, the commit it was left on (`null` when the
 * forge names none), when it was submitted and its text: a reader counts
 * the distinct commits reviewed by them, and a drive pass judges its
 * reviewer's review by them.
 */
export function reviewFact(value: unknown): FactWrite | null {
  const review = record(value);
  const id = itemKey(review?.id);
  const version = observedVersion([review?.updated_at, review?.submitted_at]);
  if (
    review === null ||
    id === null ||
    version === null ||
    typeof review.state !== "string" ||
    review.state === ""
  )
    return null;
  return {
    fact: `review:${id}`,
    value: {
      state: review.state.toLowerCase(),
      author: text(record(review.user)?.login),
      commit: text(review.commit_id),
      submittedAt: text(review.submitted_at),
      body: text(review.body),
    },
    version,
  };
}

export function statusFact(value: unknown, head?: string): FactWrite | null {
  const status = record(value);
  const version = observedVersion([status?.updated_at, status?.created_at]);
  if (
    typeof status?.context !== "string" ||
    status.context === "" ||
    typeof status.state !== "string" ||
    status.state === "" ||
    version === null
  )
    return null;
  return {
    fact: `status:${status.context}`,
    value: {
      state: status.state,
      head: head ?? text(status.sha),
      url: text(status.target_url),
      // An aborted build says so only here (`isAbortedStatus`).
      description: text(status.description),
    },
    version,
  };
}

function linearAssigneeName(obj: Record<string, unknown>): string | null {
  if (typeof obj.displayName === "string" && obj.displayName !== "")
    return obj.displayName;
  if (typeof obj.name === "string" && obj.name !== "") return obj.name;
  return null;
}

function applyLinearRelation(
  details: Record<string, JsonValue>,
  issue: Record<string, unknown>,
  field: "state" | "assignee",
): void {
  const nested = issue[field];
  const obj = record(nested);
  const id = obj?.id;
  if (typeof id === "string" || nested === null)
    details[`${field}Id`] = typeof id === "string" ? id : null;
  if (field === "state" && obj !== null) {
    if (typeof obj.name === "string") details.stateName = obj.name;
    if (typeof obj.type === "string") details.stateType = obj.type;
    return;
  }
  if (field !== "assignee") return;
  if (nested === null) {
    details.assigneeName = null;
    return;
  }
  const name = obj === null ? null : linearAssigneeName(obj);
  if (name !== null) details.assigneeName = name;
}

function linearDetails(
  issue: Record<string, unknown>,
  scope: string,
): Record<string, JsonValue> {
  const details: Record<string, JsonValue> = { team: scope };
  for (const key of [
    "id",
    "identifier",
    "title",
    "stateId",
    "assigneeId",
    "priority",
    "archivedAt",
  ]) {
    const field = issue[key];
    if (
      typeof field === "string" ||
      typeof field === "number" ||
      field === null
    )
      details[key] = field;
  }
  const canonicalId = linearIssueId(issue.id);
  if (canonicalId !== null) details.id = canonicalId;
  applyLinearRelation(details, issue, "state");
  applyLinearRelation(details, issue, "assignee");
  return details;
}

export function linearWrite(
  target: string,
  value: unknown,
  queues: readonly string[],
): TargetWrite | null {
  const issue = record(value);
  const version =
    sourceVersion(issue?.updatedAt) ?? sourceVersion(issue?.createdAt);
  const teamKey = record(issue?.team)?.key;
  if (issue === null || version === null || typeof teamKey !== "string")
    return null;
  const scope = teamKey.toUpperCase();
  const served = queues.includes(scope);
  return {
    target,
    kind: "linear",
    placement: { scope: served ? scope : null, departed: !served, version },
    facts: served
      ? [{ fact: "issue", value: linearDetails(issue, scope), version }]
      : [],
  };
}

/**
 * A GitHub issue (not a pull request) as a queue item: its title, state,
 * labels, assignees, body and creation time, at its `updated_at`.
 */
export function githubIssueWrite(
  target: string,
  value: unknown,
): TargetWrite | null {
  const issue = record(value);
  const version = sourceVersion(issue?.updated_at);
  if (
    issue === null ||
    version === null ||
    record(issue.pull_request) !== null ||
    typeof issue.state !== "string"
  )
    return null;
  const facts: FactWrite[] = [];
  const put = (fact: string, field: unknown) => {
    if (
      typeof field === "string" ||
      typeof field === "number" ||
      field === null
    )
      facts.push({ fact, value: field, version });
  };
  put("number", issue.number);
  put("title", issue.title);
  put("state", issue.state);
  put("body", issue.body === "" ? null : issue.body);
  put("created", issue.created_at);
  const labels = labelFact(issue.labels, version);
  if (labels !== null) facts.push(labels);
  const assignees = assigneeFact(issue.assignees, version);
  if (assignees !== null) facts.push(assignees);
  return {
    target,
    kind: "issue",
    facts,
    open: { value: issue.state === "open", version },
  };
}

function commentFields(
  comment: Record<string, unknown>,
  body: string,
): Record<string, JsonValue> {
  const login = record(comment.user)?.login;
  return {
    author: typeof login === "string" ? login : null,
    association: text(comment.author_association),
    body,
    createdAt: text(comment.created_at),
    updatedAt: text(comment.updated_at),
    url: text(comment.html_url),
  };
}

function commentBase(
  prefix: "comment" | "reviewComment",
  value: unknown,
  deletedAt?: number,
):
  | {
      fact: string;
      comment: Record<string, unknown>;
      body: string;
      version: number;
    }
  | FactWrite
  | null {
  const comment = record(value);
  const id = itemKey(comment?.id);
  if (comment === null || id === null) return null;
  const fact = `${prefix}:${id}`;
  if (deletedAt !== undefined) return { fact, value: null, version: deletedAt };
  const version = observedVersion([comment.updated_at, comment.created_at]);
  if (version === null || typeof comment.body !== "string") return null;
  return { fact, comment, body: comment.body, version };
}

/**
 * One comment on a pull request or an issue, which carries the drive
 * ledgers and the follow-up markers: its author and the author's
 * association with the repository, its body and times, at its
 * `updated_at`. A deleted comment clears its fact at `deletedAt`, the time
 * the deletion was received, which follows every edit.
 */
export function commentFact(
  value: unknown,
  deletedAt?: number,
): FactWrite | null {
  const base = commentBase("comment", value, deletedAt);
  if (base === null || "value" in base) return base;
  return {
    fact: base.fact,
    value: commentFields(base.comment, base.body),
    version: base.version,
  };
}

/**
 * One review comment on a pull request's diff thread, which carries replies to
 * parked review threads: its author and the author's association with the
 * repository, its body, times, link, and the comment it replies to (`null` for
 * a thread's root comment), at its `updated_at`. A deleted review comment
 * clears its fact at `deletedAt`, the time the deletion was received.
 */
export function reviewCommentFact(
  value: unknown,
  deletedAt?: number,
): FactWrite | null {
  const base = commentBase("reviewComment", value, deletedAt);
  if (base === null || "value" in base) return base;
  const reply = base.comment.in_reply_to_id;
  if (
    reply !== undefined &&
    reply !== null &&
    (typeof reply !== "number" || !Number.isSafeInteger(reply) || reply <= 0)
  )
    return null;
  return {
    fact: base.fact,
    value: {
      ...commentFields(base.comment, base.body),
      inReplyToId: typeof reply === "number" ? reply : null,
    },
    version: base.version,
  };
}
