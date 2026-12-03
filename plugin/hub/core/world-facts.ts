/** The same fact names and source versions for webhook and authoritative writes. */
import { isRecord } from "../../shared/guards.ts";
import type { JsonValue } from "./operations.ts";
import type { FactWrite, TargetWrite } from "./world-operations.ts";

export const record = (value: unknown): Record<string, unknown> | null =>
  isRecord(value) ? value : null;

export function sourceVersion(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const version = Date.parse(value);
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
    ? { fact: "labels", value: [...new Set(names)].sort(), version }
    : null;
}

function itemKey(value: unknown): string | null {
  return typeof value === "string" && value !== ""
    ? value
    : typeof value === "number" && Number.isSafeInteger(value)
      ? String(value)
      : null;
}

export function checkFact(value: unknown): FactWrite | null {
  const check = record(value);
  const id = itemKey(check?.id);
  const version =
    sourceVersion(check?.completed_at) ??
    sourceVersion(check?.started_at) ??
    sourceVersion(check?.created_at);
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

export function reviewFact(value: unknown): FactWrite | null {
  const review = record(value);
  const id = itemKey(review?.id);
  const version =
    sourceVersion(review?.updated_at) ?? sourceVersion(review?.submitted_at);
  if (
    review === null ||
    id === null ||
    version === null ||
    typeof review.state !== "string"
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
  const version =
    sourceVersion(status?.updated_at) ?? sourceVersion(status?.created_at);
  if (
    typeof status?.context !== "string" ||
    typeof status.state !== "string" ||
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
