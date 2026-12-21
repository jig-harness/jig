import { record } from "./linear-shapes.ts";
import { LinearApiError, type LinearTransport } from "./linear-transport.ts";

export const ISSUE_ID_QUERY = `
query TrackerIssueId($id: String!) { issue(id: $id) { id team { id key } } }`;

export const ARCHIVE_STATUS_QUERY = `query TrackerIssueArchiveStatus($id: String!) {
  issue(id: $id) { archivedAt }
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
