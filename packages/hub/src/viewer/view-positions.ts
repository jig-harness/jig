// Scope: how far each viewer's own view of Work has moved. The count belongs to
// one viewer under one grant and goes up with each change that the grant
// admits. Every read of Work asks here, so their answers can be put in order.
import {
  type BoundRepository,
  workRows,
} from "../adapters/viewer/work-rows.ts";
import type { ViewerAccess } from "../core/viewer/ports.ts";
import type { FeedPosition, RecoveredHubStorage } from "../storage/index.ts";

/** A viewer who has not read for this long starts a later count. */
export const VIEW_IDLE_MS = 3_600_000;
/** Changes kept to place an answer that was read before the newest ones. */
const KEPT_CHANGES = 1_024;

interface View {
  /** The count at `from`. It starts at the time of the first read, so a count
   * that starts again is always after the one before. */
  base: number;
  from: number;
  /** The last decision that was looked at. */
  serial: number;
  /** The decisions after `from` that this viewer's grant admits. */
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
    "feedAdmittedSince" | "feedPosition"
  > &
    Parameters<typeof workRows>[0]["storage"];
  readonly repositories: readonly BoundRepository[];
  readonly now: () => number;
}): ViewPositions {
  const { scope } = workRows({ storage: hub, repositories });
  /** By viewer and grant, the one that read longest ago first. */
  const views = new Map<string, View>();

  function start(serial: number, nowMs: number, after = 0): View {
    return {
      base: Math.max(nowMs, after),
      from: serial,
      serial,
      admitted: [],
      usedAtMs: nowMs,
    };
  }

  function follow(view: View, access: ViewerAccess): boolean {
    const found = hub.feedAdmittedSince(view.serial, scope(access));
    if (!found) return false;
    view.serial = found.serial;
    view.admitted = [...view.admitted, ...found.admitted];
    const dropped = view.admitted.splice(
      0,
      Math.max(0, view.admitted.length - KEPT_CHANGES),
    );
    view.from = dropped.at(-1) ?? view.from;
    view.base += dropped.length;
    return true;
  }

  function viewOf(access: ViewerAccess, position: FeedPosition): View {
    const nowMs = now();
    for (const [key, { usedAtMs }] of views) {
      if (nowMs - usedAtMs <= VIEW_IDLE_MS) break;
      views.delete(key);
    }
    const { principalId, audience, grantRevision, scopeDigest } = access;
    const key = JSON.stringify([
      principalId,
      audience,
      grantRevision,
      scopeDigest,
    ]);
    const known = views.get(key);
    let view = known ?? start(position.serial, nowMs);
    if (!follow(view, access)) {
      const after = known ? known.base + known.admitted.length + 1 : 0;
      view = start(hub.feedPosition(nowMs).serial, nowMs, after);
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
      const later = admitted.findIndex((serial) => serial > position.serial);
      return base + (later < 0 ? admitted.length : later);
    },
  };
}
