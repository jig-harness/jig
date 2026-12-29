/** Resolving a Jira identity to an account id through `user/search`. */

import { TrackerRequestError } from "../../../../../../../plugin/shared/tracker/port.ts";
import { record, str } from "./read.ts";
import { JiraApiError } from "./error.ts";
import { idKey } from "./pages.ts";

export type Get = (
  path: string,
  query?: Record<string, string | number>,
  signal?: AbortSignal,
) => Promise<unknown>;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The page size of a user search. */
const USERS_PAGE = 50;

/** Jira documents at most this many accounts per user search. */
const USERS_CEILING = 1000;

/** One page of a user search, each user as a record. */
async function readUsersPage(
  get: Get,
  who: string,
  startAt: number,
  maxResults: number,
  signal?: AbortSignal,
): Promise<Record<string, unknown>[]> {
  const page = await get(
    "user/search",
    { query: who, startAt, maxResults },
    signal,
  );
  if (!Array.isArray(page))
    throw new JiraApiError(`user search for '${who}': expected a list`);
  return page.map((u, i) => record(u, `user search for '${who}'[${i}]`));
}

/** An account id, confirmed to name a user. */
export async function confirmAccount(
  get: Get,
  who: string,
  signal?: AbortSignal,
): Promise<string> {
  try {
    const u = record(
      await get("user", { accountId: who }, signal),
      `user ${who}`,
    );
    return str(u.accountId, `user ${who}.accountId`);
  } catch (err) {
    if (err instanceof JiraApiError && err.notFound)
      throw new TrackerRequestError(
        "unresolved",
        `no Jira user has the account id ${who}`,
      );
    throw err;
  }
}

/** A page read for the user search, with the offset its items start at. */
interface UsersPage {
  items: Record<string, unknown>[];
  offset: number;
}

/** The account id of a user, `null` when it has none. */
function userKey(user: Record<string, unknown> | undefined): string | null {
  return user === undefined ? null : idKey(user.accountId);
}

/**
 * One page of a user search. Jira pages by offset without a snapshot, so a
 * user deleted mid-read moves unread users onto the previous offset: the
 * read walks back from `startAt - 1` while it still finds users it has not
 * seen, and reads the page once more from the first offset it has not seen.
 */
async function usersPage(
  get: Get,
  who: string,
  startAt: number,
  previousLast: string | null,
  seen: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<UsersPage> {
  const items = await readUsersPage(get, who, startAt, USERS_PAGE, signal);
  if (startAt === 0 || previousLast === null) return { items, offset: startAt };
  let offset = startAt;
  while (offset > 0) {
    const edge = await readUsersPage(get, who, offset - 1, 1, signal);
    const key = userKey(edge[0]);
    if (key === null || key === previousLast || seen.has(key)) break;
    offset--;
  }
  if (offset === startAt) return { items, offset: startAt };
  return {
    items: await readUsersPage(get, who, offset, USERS_PAGE, signal),
    offset,
  };
}

/** Records a page's users and the account ids the read has seen. */
function addUsers(
  users: Record<string, unknown>[],
  seen: Set<string>,
  items: ReadonlyArray<Record<string, unknown>>,
): void {
  for (const u of items) {
    users.push(u);
    const key = idKey(u.accountId);
    if (key !== null) seen.add(key);
  }
}

/**
 * Every user a user search for `who` finds, page by page. Jira pages by
 * offset without a snapshot; `usersPage` walks back to the first user it has
 * not seen and retries the page once when a deletion moved its edge.
 */
async function searchUsers(
  get: Get,
  who: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>[]> {
  const users: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  let previousLast: string | null = null;
  let startAt = 0;
  for (;;) {
    const { items, offset } = await usersPage(
      get,
      who,
      startAt,
      previousLast,
      seen,
      signal,
    );
    addUsers(users, seen, items);
    if (users.length >= USERS_CEILING)
      throw new TrackerRequestError(
        "unresolved",
        `Jira user search for '${who}' reached its ${USERS_CEILING}-account ceiling, so its matches are not a complete census; name the account by its id`,
      );
    if (items.length < USERS_PAGE) return users;
    previousLast = userKey(items[items.length - 1]);
    startAt = offset + items.length;
  }
}

/** The one account whose email or display name is `who`, ignoring case. */
export async function searchAccount(
  get: Get,
  who: string,
  signal?: AbortSignal,
): Promise<string> {
  const named = (v: unknown) => typeof v === "string" && same(v, who);
  const ids = new Set(
    (await searchUsers(get, who, signal))
      .filter((u) => named(u.emailAddress) || named(u.displayName))
      .map((u) => str(u.accountId, "user.accountId")),
  );
  if (ids.size === 1) return [...ids][0] as string;
  throw new TrackerRequestError(
    "unresolved",
    ids.size === 0
      ? `no Jira user has the email or display name '${who}' (an email is matched only when the account shares it); name the account by its id`
      : `${ids.size} Jira users have the email or display name '${who}'; name the account by its id`,
  );
}
