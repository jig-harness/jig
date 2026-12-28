// Scope: the Inboxes this process has sent, by their stamp, so that a cursor
// can be told only what changed since. They are not stored: a cursor from
// before the process started finds nothing here.
import type { ViewerInboxItem } from "@jig/protocol/contract";
import { inboxItemHash, inboxStampOf } from "./inbox-items.ts";

/** Distinct Inbox states remembered. */
const MAX_SEEN = 256;

export interface InboxDiff {
  readonly stamp: string | undefined;
  readonly updates: readonly ViewerInboxItem[];
  readonly removals: readonly string[];
  /** `updates` is the whole Inbox, in place of the one the client has. */
  readonly replaced?: true;
}

interface Seen {
  readonly items: readonly ViewerInboxItem[];
  readonly hashes: ReadonlyMap<string, string>;
}

export function createSeenInbox() {
  const seen = new Map<string, Seen>();

  function remember(stamp: string, items: readonly ViewerInboxItem[]) {
    const existing = seen.get(stamp);
    if (existing) return existing;
    if (seen.size >= MAX_SEEN) {
      const oldest = seen.keys().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    const current = {
      items,
      hashes: new Map(items.map((item) => [item.inboxId, inboxItemHash(item)])),
    };
    seen.set(stamp, current);
    return current;
  }

  return {
    remember,

    items: (stamp: string) => seen.get(stamp)?.items,

    /** What changed since the Inbox with the stamp `since`. When that one is
     * not known, the whole Inbox for a client that takes it (`replaces`), and
     * undefined for another. */
    diff(
      since: string | undefined,
      items: readonly ViewerInboxItem[],
      replaces: boolean,
    ): InboxDiff | undefined {
      const stamp = inboxStampOf(items);
      if (stamp === since) return { stamp, updates: [], removals: [] };
      const prior = since === undefined ? undefined : seen.get(since)?.hashes;
      if (!prior && !replaces) return undefined;
      const current = remember(stamp, items).hashes;
      if (!prior)
        return { stamp, updates: items, removals: [], replaced: true };
      return {
        stamp,
        updates: items.filter(
          (item) => prior.get(item.inboxId) !== current.get(item.inboxId),
        ),
        removals: [...prior.keys()].filter((id) => !current.has(id)),
      };
    },
  };
}
