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
    if (seen.has(stamp)) return;
    if (seen.size >= MAX_SEEN) {
      const oldest = seen.keys().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    seen.set(stamp, {
      items,
      hashes: new Map(items.map((item) => [item.inboxId, inboxItemHash(item)])),
    });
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
      remember(stamp, items);
      if (!prior)
        return { stamp, updates: items, removals: [], replaced: true };
      const current = new Set(items.map(({ inboxId }) => inboxId));
      return {
        stamp,
        updates: items.filter(
          (item) => prior.get(item.inboxId) !== inboxItemHash(item),
        ),
        removals: [...prior.keys()].filter((id) => !current.has(id)),
      };
    },
  };
}
