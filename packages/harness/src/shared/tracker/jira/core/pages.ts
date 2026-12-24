/** Jira's token-paged listings and its bounded issue estimate. Pure. */

import { isRecord } from "../../../../../../../plugin/shared/guards.ts";
import { type JiraTransport, JiraApiError, PAGE } from "./error.ts";

export function shape(where: string, what: string): JiraApiError {
  return new JiraApiError(`${where}: ${what}`);
}

/** An item's id as a key, `null` for an id that tells nothing apart. */
export function idKey(id: unknown): string | null {
  const key = typeof id === "number" ? String(id) : id;
  return typeof key === "string" ? key : null;
}

/** Remembers the ids a read has seen, refusing one seen before. */
export function idGuard(where: string): (id: unknown) => void {
  const seen = new Set<string>();
  return (id) => {
    const key = idKey(id);
    if (key === null) return;
    if (seen.has(key)) throw shape(where, `${key} repeated across pages`);
    seen.add(key);
  };
}

/** The issues of one search page, each with a key. */
function searchIssues(page: unknown, where: string): Record<string, unknown>[] {
  if (!isRecord(page) || !Array.isArray(page.issues))
    throw shape(where, "a search page has no issues list");
  return page.issues.map((issue) => {
    if (!isRecord(issue) || typeof issue.key !== "string")
      throw shape(where, "a search result has no key");
    return issue;
  });
}

/** The token of the page after `page`, `null` at the end. */
function nextToken(
  page: Record<string, unknown>,
  seen: Set<string>,
  where: string,
): string | null {
  if (typeof page.isLast !== "boolean")
    throw shape(where, "a search page does not say whether it is the last");
  if (page.isLast) return null;
  const token = page.nextPageToken;
  if (typeof token !== "string" || seen.has(token))
    throw shape(where, "the next page token is missing or repeated");
  seen.add(token);
  return token;
}

/**
 * Jira's estimate of how many issues a JQL query selects, through
 * `POST search/approximate-count`: one request, whatever the population, and
 * no issue read. An answer without a non-negative safe integer `count` fails the read.
 * The request is idempotent, so a transient failure is resent by the governed
 * transport (and once more after a credential renewal): one request is the
 * normal case, not the ceiling.
 */
export async function approximateCount(
  transport: JiraTransport,
  jql: string,
  where: string,
  signal?: AbortSignal,
): Promise<number> {
  const answer = await transport(
    {
      method: "POST",
      path: "search/approximate-count",
      body: { jql },
      idempotent: true,
    },
    signal,
  );
  const count = (answer as Record<string, unknown> | null)?.count;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)
    throw shape(
      where,
      "the approximate count is missing, or not a non-negative whole number within the safe integer range",
    );
  return count;
}

/**
 * Every issue a JQL query selects, through `POST search/jql`. Pages follow
 * `nextPageToken` until `isLast`; a page without `isLast`, a token seen
 * twice, or a key repeated across pages fails the read.
 */
export async function searchPages(
  transport: JiraTransport,
  jql: string,
  fields: ReadonlyArray<string>,
  where: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  const guard = idGuard(where);
  const tokens = new Set<string>();
  let token: string | null = null;
  do {
    const body = {
      jql,
      fields,
      maxResults: PAGE,
      ...(token === null ? {} : { nextPageToken: token }),
    };
    const page = await transport(
      { method: "POST", path: "search/jql", body, idempotent: true },
      signal,
    );
    for (const issue of searchIssues(page, where)) {
      guard(issue.key);
      out.push(issue);
    }
    token = nextToken(page as Record<string, unknown>, tokens, where);
  } while (token !== null);
  return out;
}
