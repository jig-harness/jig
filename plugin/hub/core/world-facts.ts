/** The same fact names and source versions for webhook and authoritative writes. */
import { isRecord } from "../../shared/guards.ts";
import { parseMs } from "../../shared/time.ts";
import type { JsonValue } from "./operations.ts";
import type { FactWrite, TargetWrite } from "./world-operations.ts";

export const record = (value: unknown): Record<string, unknown> | null =>
  isRecord(value) ? value : null;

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

export function pullWrite(target: string, value: unknown): TargetWrite | null {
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
  // A null mergeability means that GitHub has not calculated it.
  if (typeof pull.mergeable === "boolean") put("mergeable", pull.mergeable);
  put("merged", pull.merged);
  const labels = labelFact(pull.labels, version);
  if (labels !== null) facts.push(labels);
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
  return {
    fact: `check:${id}`,
    value: {
      name: typeof check.name === "string" ? check.name : null,
      status: typeof check.status === "string" ? check.status : null,
      conclusion:
        typeof check.conclusion === "string" ? check.conclusion : null,
      head: typeof check.head_sha === "string" ? check.head_sha : null,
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
  const login = record(review.user)?.login;
  return {
    fact: `review:${id}`,
    value: {
      state: review.state.toLowerCase(),
      author: typeof login === "string" ? login : null,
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
      head: head ?? (typeof status.sha === "string" ? status.sha : null),
    },
    version,
  };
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
  for (const field of ["state", "assignee"]) {
    const nested = issue[field];
    const id = record(nested)?.id;
    if (typeof id === "string" || nested === null)
      details[`${field}Id`] = typeof id === "string" ? id : null;
  }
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
