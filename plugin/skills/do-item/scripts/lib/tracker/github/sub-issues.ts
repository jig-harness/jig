/** Bounded sub-issue reads for listings and for a complete child census. */
import { swallow } from "../../../../../../shared/errors.ts";
import { isRecord } from "../../../../../../shared/guards.ts";
import type { Client } from "./client.ts";
import { PAGE, record, shapeError, type GhIssue } from "./read.ts";
import type { IssueRef } from "./refs.ts";
import { GitHubApiError, pageAll } from "./transport.ts";

/** Limits pages fetched for dispatch or while reading an issue's details. */
export const MAX_SUB_ISSUE_PAGES = 4;

export const SUB_ISSUE_STATE = "id state";

function connection(fields: string, cursor = ""): string {
  return `subIssues(first: ${PAGE}${cursor}) { pageInfo { hasNextPage endCursor } nodes { ${fields} } }`;
}

export function subIssueSelection(fields: string): string {
  return `subIssuesSummary { total } ${connection(fields)}`;
}

function totalOf(
  raw: Record<string, unknown> | undefined,
  where: string,
): number | undefined {
  const summary = raw?.subIssuesSummary;
  if (summary === undefined) return undefined;
  const total = record(summary, `${where} summary`).total;
  if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0)
    throw shapeError(`${where}: the total is unreadable`);
  return total;
}

/** Use the first page when the issue read already paid for it. */
export async function readSubIssues(
  client: Client,
  ref: IssueRef,
  fields: string,
  options: {
    first?: Record<string, unknown>;
    maxPages?: number;
    signal?: AbortSignal | undefined;
    operation?:
      | "TrackerChildren"
      | "TrackerDispatchChildren"
      | "TrackerSubIssueStates";
  } = {},
): Promise<unknown[]> {
  const { first, maxPages, signal, operation = "TrackerChildren" } = options;
  const where = `sub-issues of #${ref.number}`;
  const total = totalOf(first, where);
  if (total !== undefined && maxPages !== undefined && total > PAGE * maxPages)
    throw shapeError(`${where}: exceeds the ${maxPages}-page read limit`);
  const nodes = await pageAll(
    client.transport,
    `query ${operation}($owner: String!, $name: String!, $number: Int!, $after: String) {
      repository(owner: $owner, name: $name) { issue(number: $number) { ${connection(fields, ", after: $after")} } }
    }`,
    { owner: ref.owner, name: ref.name, number: ref.number },
    (data) =>
      record(
        record(data.repository, "repository").issue,
        `issue #${ref.number}`,
      ).subIssues,
    where,
    signal,
    {
      ...(maxPages === undefined ? {} : { maxPages }),
      ...(first === undefined
        ? {}
        : { first: { connection: first.subIssues } }),
    },
  );
  if (total !== undefined && nodes.length !== total)
    throw shapeError(
      `${where}: expected ${total} sub-issues, read ${nodes.length}`,
    );
  return nodes;
}

function itemFailure(error: unknown): boolean {
  return (
    error instanceof GitHubApiError &&
    ["invalid", "not-found", "too-costly"].includes(error.code)
  );
}

/** Keep the bounded native result so an unchanged queue sends no more pages. */
export async function expandSubIssues(
  client: Client,
  ref: IssueRef,
  raw: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const first = raw.subIssues;
  if (
    !isRecord(first) ||
    !isRecord(first.pageInfo) ||
    first.pageInfo.hasNextPage !== true
  )
    return raw;
  try {
    const nodes = await readSubIssues(client, ref, SUB_ISSUE_STATE, {
      first: raw,
      maxPages: MAX_SUB_ISSUE_PAGES,
      signal,
      operation: "TrackerSubIssueStates",
    });
    return { ...raw, subIssues: { nodes, pageInfo: { hasNextPage: false } } };
  } catch (error) {
    if (!itemFailure(error)) throw error;
    swallow(
      error,
      `issue #${ref.number}: its sub-issues did not read completely, so the issue is reported as incomplete`,
    );
    // Keep evidence that the issue has children, and mark the connection incomplete.
    return { ...raw, subIssues: { nodes: first.nodes, pageInfo: null } };
  }
}

/** Project a bad child connection as an incomplete issue while keeping the listing usable. */
export async function subIssueFlags(
  client: Client,
  issue: GhIssue,
  raw: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{
  hasChildren?: true;
  hasOpenChildren: boolean;
  truncated: string[];
}> {
  try {
    const nodes = await readSubIssues(client, issue.ref, SUB_ISSUE_STATE, {
      first: raw,
      maxPages: MAX_SUB_ISSUE_PAGES,
      signal,
      operation: "TrackerSubIssueStates",
    });
    const states = nodes.map((node) => {
      const { state } = record(node, "sub-issue");
      if (state !== "OPEN" && state !== "CLOSED")
        throw shapeError(`issue ${issue.key}: unreadable sub-issue state`);
      return state;
    });
    return {
      ...(states.length > 0 ? { hasChildren: true as const } : {}),
      hasOpenChildren: states.includes("OPEN"),
      truncated: [],
    };
  } catch (error) {
    if (!itemFailure(error)) throw error;
    swallow(
      error,
      `issue ${issue.key}: its sub-issues did not read completely, so the issue is reported as incomplete`,
    );
    const knownChildren =
      (isRecord(raw.subIssuesSummary) &&
        typeof raw.subIssuesSummary.total === "number" &&
        raw.subIssuesSummary.total > 0) ||
      (isRecord(raw.subIssues) &&
        Array.isArray(raw.subIssues.nodes) &&
        raw.subIssues.nodes.length > 0);
    return {
      ...(knownChildren ? { hasChildren: true as const } : {}),
      hasOpenChildren: false,
      truncated: ["subIssues"],
    };
  }
}
