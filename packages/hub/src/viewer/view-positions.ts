// Scope: how far each viewer's own view of Work has moved. The count belongs to
// one viewer under one grant and goes up with each change that the grant
// admits. Every read of Work asks here, so their answers can be put in order.
import {
  type BoundRepository,
  workRows,
} from "../adapters/viewer/work-rows.ts";
import type { ViewerAccess } from "../core/viewer/ports.ts";
import { FEED_DECISIONS } from "../storage/feed-changes.ts";
import type { FeedPosition, RecoveredHubStorage } from "../storage/index.ts";

/** A viewer who has not read for this long starts a later count. */
export const VIEW_IDLE_MS = 3_600_000;
/** Each view looks at the decisions about this often, also while its viewer
 * does not read, so it never falls behind what the feed keeps. */
const FOLLOW_DECISIONS = 1_000;
/** A count starts at the time in these parts of a millisecond. No Hub decides
 * so fast that a count passes the time, and with it a later start. */
const PARTS_PER_MS = 1_000;

interface View {
  readonly repositories: ReturnType<ReturnType<typeof workRows>["scope"]>;
  /** The count at `from`. It starts at the time of the first read, so a count
   * that starts again is always after the one before. */
  base: number;
  from: number;
  /** The last decision that was looked at. */
  serial: number;
  /** How many decisions this process had made when the view last looked. */
  lookedAt: number;
  /** The decisions after `from` that this viewer's grant admits, as far back
   * as the feed goes: it answers no read from before that. */
  admitted: number[];
  usedAtMs: number;
}

export interface ViewPositions {
  /** The count at a position of the feed. */
  of(access: ViewerAccess, position: FeedPosition): number;
}

export function viewPositions({
  hub,
  repositories,
  now,
}: {
  readonly hub: Pick<
    RecoveredHubStorage,
    "feedAdmittedSince" | "feedPosition" | "onDecision"
  > &
    Parameters<typeof workRows>[0]["storage"];
  readonly repositories: readonly BoundRepository[];
  readonly now: () => number;
}): ViewPositions {
  const { scope } = workRows({ storage: hub, repositories });
  /** By viewer and grant, the one that read longest ago first. */
  const views = new Map<string, View>();
  /** The same views, the one that looked at the decisions longest ago first. */
  const looks = new Set<View>();

  let decisions = 0;

  function start(
    repositories: View["repositories"],
    serial: number,
    nowMs: number,
    after = 0,
  ): View {
    return {
      repositories,
      base: Math.max(nowMs * PARTS_PER_MS, after),
      from: serial,
      serial,
      lookedAt: decisions,
      admitted: [],
      usedAtMs: nowMs,
    };
  }

  function looked(view: View) {
    view.lookedAt = decisions;
    looks.delete(view);
    looks.add(view);
  }

  function follow(view: View): boolean {
    const found = hub.feedAdmittedSince(view.serial, view.repositories);
    if (!found) return false;
    view.serial = found.serial;
    looked(view);
    for (const serial of found.admitted) view.admitted.push(serial);
    const oldest = view.serial - FEED_DECISIONS;
    if ((view.admitted[0] ?? oldest) < oldest) {
      const kept = view.admitted.findIndex((serial) => serial >= oldest);
      const dropped = view.admitted.splice(
        0,
        kept < 0 ? view.admitted.length : kept,
      );
      view.from = dropped.at(-1) ?? view.from;
      view.base += dropped.length;
    }
    return true;
  }

  function dropIdle(nowMs: number) {
    for (const [key, view] of views) {
      if (nowMs - view.usedAtMs <= VIEW_IDLE_MS) break;
      views.delete(key);
      looks.delete(view);
    }
  }

  // It lives as long as the Hub's storage does. A decision brings an even
  // share of the views up to date, which is one unless there are very many.
  hub.onDecision(() => {
    decisions += 1;
    dropIdle(now());
    let share = Math.ceil(looks.size / FOLLOW_DECISIONS);
    for (const view of looks) {
      if (share === 0 || decisions - view.lookedAt < FOLLOW_DECISIONS) return;
      share -= 1;
      looked(view);
      try {
        follow(view);
      } catch {
        // The decision stands. The next read of a view that stayed behind looks
        // again, and answers with the storage's failure.
      }
    }
  });

  function viewOf(access: ViewerAccess, position: FeedPosition): View {
    const nowMs = now();
    dropIdle(nowMs);
    const { principalId, audience, grantRevision, scopeDigest } = access;
    const key = JSON.stringify([
      principalId,
      audience,
      grantRevision,
      scopeDigest,
    ]);
    const known = views.get(key);
    let view = known ?? start(scope(access), position.serial, nowMs);
    if (!follow(view)) {
      const after = known ? known.base + known.admitted.length + 1 : 0;
      const { serial } = hub.feedPosition(nowMs);
      looks.delete(view);
      view = start(view.repositories, serial, nowMs, after);
      looked(view);
    }
    view.usedAtMs = nowMs;
    views.delete(key);
    views.set(key, view);
    return view;
  }

  return {
    of(access, position) {
      const { base, from, admitted } = viewOf(access, position);
      if (position.serial < from) return base - 1;
      return (
        base + admitted.findLastIndex((serial) => serial <= position.serial) + 1
      );
    },
  };
}
