import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { type LiveState, workReadKind } from "./viewer-rules.ts";
import { type CommittedView, rowChangesSince } from "./viewer-state.ts";

import { readPosition, type ReadPosition } from "./view-position.ts";
export type { ReadPosition } from "./view-position.ts";

export function workReadReady(state: LiveState): boolean {
  return (
    state.phase === "live" ||
    (state.phase === "catching-up" &&
      !!state.authority &&
      state.parallelWork === true)
  );
}

/** There can be clock-driven changes at the same storage position. */
export function feedAfter(
  position: ReadPosition | undefined,
  feed: Pick<CommittedView, "readPosition"> | undefined,
): boolean {
  if (!feed) return false;
  if (!position) return true;
  const newer = feed.readPosition;
  return (
    !!newer &&
    (newer.serial > position.serial ||
      (newer.serial === position.serial && newer.atMs > position.atMs))
  );
}

export function completeFeed(state: LiveState): CommittedView | undefined {
  return state.view && !state.kept && !state.progress ? state.view : undefined;
}

/** Missing work outside a compact roster is normal. A reported withdrawal
 * is evidence only when it follows the read that supplied the row. */
export function viewRow(
  answer: ViewerRowUpdate,
  row: ViewerRowUpdate | undefined,
  position: ReadPosition | undefined,
  feed: Pick<CommittedView, "readPosition"> | undefined,
  withdrawn = false,
): ViewerRowUpdate | undefined {
  if (!feedAfter(position, feed)) return answer;
  return withdrawn ? undefined : (row ?? answer);
}

export type Positioned<T> = T & {
  readonly readPosition?: ReadPosition | undefined;
};

export function markWorkConfirmed(
  node: {
    dataset: Record<string, string | undefined>;
    dispatchEvent: (event: Event) => boolean;
  },
  position: ReadPosition | undefined,
  state: LiveState,
): void {
  const at =
    position && workReadReady(state) ? String(position.atMs) : undefined;
  if (node.dataset.workConfirmed === at) return;
  if (at) node.dataset.workConfirmed = at;
  else delete node.dataset.workConfirmed;
  node.dispatchEvent(new Event("jig-work-confirmed", { bubbles: true }));
}

export function workReadOptions(kind: string): {
  position?: ReadPosition | undefined;
  onHeaders?: (headers: Headers) => void;
} {
  if (!workReadKind(kind)) return {};
  const options: ReturnType<typeof workReadOptions> = {
    onHeaders: (headers) => {
      options.position = readPosition(headers);
    },
  };
  return options;
}

/** A page can cross several feed answers. Keep withdrawals that would be lost
 * if we compared only the first and last rosters. Too many means read again. */
export class PendingWorkRead {
  #removed = new Map<string, Pick<CommittedView, "readPosition">>();
  #overflow: Pick<CommittedView, "readPosition"> | undefined;
  /** A heartbeat re-read, which leaves the open list as it is. */
  readonly quiet: boolean;

  constructor(quiet = false) {
    this.quiet = quiet;
  }

  see(before: CommittedView | undefined, after: CommittedView): void {
    if (before?.rows === after.rows) return;
    const change = rowChangesSince(before, after);
    const removed =
      change?.removed ??
      [...(before?.rows.keys() ?? [])].filter((id) => !after.rows.has(id));
    const stamp = { readPosition: after.readPosition };
    for (const id of removed) {
      if (this.#removed.size >= 256) this.#overflow = stamp;
      else this.#removed.set(id, stamp);
    }
    for (const id of this.#removed.keys()) {
      if (after.rows.has(id)) this.#removed.delete(id);
    }
  }

  missed(position: ReadPosition | undefined): boolean {
    return feedAfter(position, this.#overflow);
  }

  withdrew(id: string, position: ReadPosition | undefined): boolean {
    return feedAfter(position, this.#removed.get(id));
  }
}
