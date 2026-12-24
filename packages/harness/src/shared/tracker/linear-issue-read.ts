import type { Issue } from "../../../../../plugin/shared/tracker/port.ts";
import { optStr, optTimestamp, record } from "./linear-shapes.ts";
import { LinearApiError, type LinearTransport } from "./linear-transport.ts";

export const ISSUE_ID_QUERY = `
query TrackerIssueId($id: String!) { issue(id: $id) { id team { id key } } }`;

const ARCHIVE_STATUS_QUERY = `query TrackerIssueArchiveStatus($id: String!) {
  issue(id: $id) { archivedAt completedAt }
}`;

/** Read one issue, treating Linear's absent-node response as no issue. */
export async function issueOrNull(
  transport: LinearTransport,
  query: string,
  key: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
  let data: unknown;
  try {
    data = await transport(query, { id: key }, signal);
  } catch (err) {
    if (err instanceof LinearApiError && err.notFound) return null;
    throw err;
  }
  const raw = record(data, "data").issue;
  return raw === null ? null : record(raw, `issue ${key}`);
}

/** Keep an omitted field distinct from a description explicitly set to null. */
export function issueDescription(
  value: unknown,
  where: string,
): Pick<Issue, "description" | "descriptionIncomplete"> {
  return {
    description: optStr(value, where) ?? "",
    ...(value === undefined ? { descriptionIncomplete: true } : {}),
  };
}

/** When an issue was archived and last completed; `null` when there is no such issue. */
export async function archiveStatus(
  transport: LinearTransport,
  key: string,
  signal?: AbortSignal,
): Promise<{ archivedAt: string | null; completedAt: string | null } | null> {
  const issue = await issueOrNull(transport, ARCHIVE_STATUS_QUERY, key, signal);
  if (issue === null) return null;
  return {
    archivedAt: optTimestamp(issue.archivedAt, `issue ${key}.archivedAt`),
    completedAt: optTimestamp(issue.completedAt, `issue ${key}.completedAt`),
  };
}
