// Scope: carrying a recorded grant to every partition it reaches, then
// confirming it. A revocation may be reported only after this succeeds.
import {
  type Decision,
  orderedPartitions,
  refuse,
  unchanged,
} from "./connection.ts";
import type { directoryOperations } from "./directory.ts";

type GrantStore = Pick<
  ReturnType<typeof directoryOperations<Promise<Decision>>>,
  | "unconfirmedDirectoryGrants"
  | "outstandingDirectoryGrants"
  | "applyDirectoryGrant"
  | "confirmDirectoryChange"
>;

// A newer revision can overtake the one being carried. It covers every
// partition of its predecessor, so carrying it instead completes both.
const MAX_OVERTAKEN = 8;

/** Apply and confirm the current grant of one subject. */
export async function propagateGrant(
  store: GrantStore,
  subject: string,
  now: () => number,
): Promise<Decision> {
  let last: Decision = unchanged;
  for (let round = 0; round < MAX_OVERTAKEN; round += 1) {
    const pending = store
      .unconfirmedDirectoryGrants()
      .find((grant) => grant.subject === subject);
    if (!pending) return last.ok ? last : unchanged;
    last = await carry(store, pending, now);
    if (!last.ok && last.code !== "grant-unavailable") return last;
  }
  return last.ok ? refuse("grant-unavailable") : last;
}

async function carry(
  store: GrantStore,
  grant: { readonly subject: string; readonly revision: number },
  now: () => number,
): Promise<Decision> {
  const { subject, revision } = grant;
  for (const destination of orderedPartitions(
    store.outstandingDirectoryGrants(subject, revision),
  )) {
    const applied = await store.applyDirectoryGrant({ ...grant, destination });
    if (!applied.ok) return applied;
  }
  return await store.confirmDirectoryChange(subject, revision, now());
}

/** Finish what a stopped Hub left unconfirmed, before its listeners open. */
export async function resumeGrants(
  store: GrantStore,
  now: () => number,
): Promise<Decision> {
  for (const { subject } of store.unconfirmedDirectoryGrants()) {
    const carried = await propagateGrant(store, subject, now);
    if (!carried.ok) return carried;
  }
  return unchanged;
}
