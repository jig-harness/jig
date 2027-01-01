// Scope: which pull requests the list of Merge shows, and which the tab Merges
// of the Inbox: there only those of the person who looks, and how many others
// Work holds.
import type {
  ViewerInboxItem,
  ViewerRowUpdate,
  WorkListFilter,
} from "@jig/protocol/contract";
import {
  elsewhereCounts,
  type Reader,
  type TheirPulls,
  theirPulls,
} from "./inbox-pulls.ts";
import type { LiveState } from "./live-viewer.ts";
import { mergeStatus, type MergeStatus } from "./merge-evidence.ts";
import { candidate, type Candidate, Suggestions } from "./merge-order.ts";
import type { MergeListState } from "./merge-view.ts";
import { completeFeed } from "./open-view.ts";
import type { ListChoice } from "./repo-picker.ts";
import { sameWorkFilter } from "./work-page-changes.ts";

/** The list is the tab Merges of the Inbox, which counts by the same rows. */
export type InboxMergeList = {
  readonly isSettled: (item: ViewerInboxItem) => boolean;
};

/** What the lines of the tab say beside their rows, to notice when it changes. */
export const drawnFrom = ({ tab }: Pick<MergeListState, "tab">) =>
  tab && [
    tab.elsewhere,
    tab.arrivals.map(({ row }) => row.workId),
    [...tab.waiting].map(([id, item]) => [id, item.category]),
  ];

export type Listed = {
  readonly row: ViewerRowUpdate;
  readonly status: MergeStatus;
};

/** Earlier projections can show checking without carrying its filter field. */
export function appendUnclassified(
  rows: Listed[],
  { view, now }: LiveState,
  choice: ListChoice,
  limit: number,
): void {
  if (!view) return;
  const displayed = new Set(rows.map(({ row }) => row.workId));
  for (const row of view.rows.values()) {
    if (rows.length >= limit) break;
    if (!choice.includes(row.repoId)) continue;
    if (displayed.has(row.workId) || row.mergeReadiness !== undefined) continue;
    if (row.state !== "checking" && row.state !== "ready-to-merge") continue;
    if (mergeStatus(row, now) === "checking")
      rows.push({ row, status: "checking" });
  }
}

type Order = {
  suggested: Candidate[];
  tracking: Candidate[];
  arrivals: Candidate[];
};

/** A fresh page can displace an open row. Keep its place where the feed still
 * has it and its other filter inputs are unchanged. */
function keepDisplaced(
  listed: Map<string, Listed>,
  shown: Order,
  roster: ReadonlyMap<string, ViewerRowUpdate>,
  now: number,
  canKeep: (row: ViewerRowUpdate) => boolean,
  { mergeReadiness, ...rest }: WorkListFilter,
): void {
  for (const { row: before } of [
    ...shown.suggested,
    ...shown.tracking,
    ...shown.arrivals,
  ]) {
    const id = before.workId;
    if (listed.has(id)) continue;
    const row = roster.get(id);
    const status = row && mergeStatus(row, now);
    if (!row || !status || !canKeep(row) || !sameWorkFilter(rest, before, row))
      continue;
    if (
      mergeReadiness &&
      row.mergeReadiness &&
      !mergeReadiness.includes(row.mergeReadiness)
    )
      continue;
    listed.set(id, { row, status });
  }
}

/** The live feed says what waits. Until all of it is here, the page speaks for
 * its own rows, so that none of them is missing from the list. */
function knownTo(state: LiveState, page: readonly Listed[]): Reader {
  if (completeFeed(state)) return state;
  const { view } = state;
  return {
    ...state,
    view: {
      inbox: view?.inbox ?? new Map(),
      rows: new Map([
        ...(view?.rows ?? []),
        ...page.map(({ row }) => [row.workId, row] as const),
      ]),
    },
  };
}

export type MergePageContext = {
  readonly keepOrder: boolean;
  readonly limit: number;
  readonly cursor: string | undefined;
  readonly filter: WorkListFilter | undefined;
  /** Only the default query brings waiting items from the Inbox to page one. */
  readonly index: number | undefined;
};

export class MergeList {
  readonly #suggestions = new Suggestions();
  readonly #inbox: InboxMergeList | undefined;
  #shown: Order | undefined;
  #cursor: string | undefined;
  #shownReady = new Set<string>();
  #reopening = false;
  readonly #broughtForward = new Set<string>();

  constructor(inbox?: InboxMergeList) {
    this.#inbox = inbox;
  }

  /** Another list starts another order. */
  forget(): void {
    this.#suggestions.forget();
    this.#shown = undefined;
    this.#shownReady.clear();
  }

  resetPages(): void {
    this.forget();
    this.#broughtForward.clear();
  }

  reopen(): void {
    // Reopening reranks the rows. The cursor still belongs to the same pages.
    this.forget();
    this.#reopening = true;
  }

  acceptPage(freshQuery: boolean): void {
    if (freshQuery) this.resetPages();
    else if (this.#reopening) this.forget();
    this.#reopening = false;
  }

  /** What an unfiltered list says when it has nothing. */
  emptyText(state: MergeListState, unfiltered: boolean, index: number): string {
    if (!unfiltered || (!state.tab && index > 1))
      return "No pull requests match.";
    if (!state.tab) return "No open pull requests in your repositories.";
    if (state.tab.elsewhere.unknownLogin)
      return "No pull requests are listed here.";
    if (state.paged || state.tab.waiting.size)
      return "No pull requests for you on this page.";
    return "No pull request waits for you.";
  }

  /** A merge pick can lose readiness in place while the Inbox count clears. */
  #keptMergePick({ workId, prNumber, isDraft, closedAtMs }: ViewerRowUpdate) {
    return (
      this.#shownReady.has(workId) &&
      prNumber !== undefined &&
      !isDraft &&
      closedAtMs == null
    );
  }

  #tabRows(
    rows: readonly Listed[],
    state: LiveState,
    pulls: TheirPulls,
    { filter, index, limit, keepOrder }: MergePageContext,
  ): Listed[] {
    const keepReady = keepOrder && pulls.mayMerge;
    const canKeep = (row: ViewerRowUpdate) =>
      pulls.waiting.has(row.workId) || (keepReady && this.#keptMergePick(row));
    const listed = new Map(
      rows
        .filter(({ row }) => canKeep(row))
        .map((entry) => [entry.row.workId, entry]),
    );
    const feed = filter && completeFeed(state);
    if (index === 1 && feed)
      this.#bringForward(listed, feed.rows, pulls, state.now, limit);
    if (keepOrder && this.#shown && feed && filter)
      keepDisplaced(listed, this.#shown, feed.rows, state.now, canKeep, filter);
    if (index !== undefined && index > 1) {
      for (const id of this.#broughtForward) listed.delete(id);
    }
    if (index === 1 && feed) this.#retainBroughtForward(listed);
    return [...listed.values()];
  }

  #retainBroughtForward(listed: ReadonlyMap<string, Listed>): void {
    for (const id of this.#broughtForward)
      if (!listed.has(id)) this.#broughtForward.delete(id);
  }

  #bringForward(
    listed: Map<string, Listed>,
    roster: ReadonlyMap<string, ViewerRowUpdate>,
    pulls: TheirPulls,
    now: number,
    limit: number,
  ): void {
    let places = limit - listed.size;
    for (const id of pulls.waiting.keys()) {
      if (places <= 0) break;
      const row = roster.get(id);
      const status = row && mergeStatus(row, now);
      if (!row || !status || listed.has(id)) continue;
      listed.set(id, { row, status });
      this.#broughtForward.add(id);
      places--;
    }
  }

  #order(suggested: Candidate[], tracking: Candidate[], keep: boolean): Order {
    const prior = this.#shown;
    if (!keep || !prior) {
      const first = { suggested, tracking, arrivals: [] };
      if (keep && (suggested.length || tracking.length)) this.#shown = first;
      return first;
    }
    const available = new Map(
      [...suggested, ...tracking].map((entry) => [entry.row.workId, entry]),
    );
    const kept = (entries: Candidate[]): Candidate[] =>
      entries.flatMap(({ row }) => {
        const entry = available.get(row.workId);
        available.delete(row.workId);
        return entry ? [entry] : [];
      });
    this.#shown = {
      suggested: kept(prior.suggested),
      tracking: kept(prior.tracking),
      arrivals: [...kept(prior.arrivals), ...available.values()],
    };
    return this.#shown;
  }

  /** `ranked` is off where a person chose an order of their own. */
  of(
    rows: readonly Listed[],
    state: LiveState,
    ranked: boolean,
    page: MergePageContext,
  ): Pick<MergeListState, "suggested" | "tracking" | "ranked" | "tab"> {
    if (page.cursor !== this.#cursor) {
      this.forget();
      this.#cursor = page.cursor;
    }
    const roster = state.view?.rows ?? new Map();
    const pulls =
      this.#inbox && theirPulls(knownTo(state, rows), this.#inbox.isSettled);
    const visible = pulls ? this.#tabRows(rows, state, pulls, page) : rows;
    const { suggested, tracking } = this.#suggestions.split(
      visible.map(({ row, status }) => candidate(row, status, roster)),
      ranked,
    );
    if (!pulls) return { suggested, tracking, ranked };
    const { waiting } = pulls;
    const keepOrder = page.keepOrder && !this.#reopening;
    const order = this.#order(
      suggested,
      tracking.filter(({ row }) => waiting.has(row.workId)),
      keepOrder,
    );
    if (keepOrder)
      this.#shownReady = new Set(
        [...order.suggested, ...order.arrivals]
          .filter(
            ({ row, status }) =>
              pulls.mayMerge &&
              (status === "ready" || this.#shownReady.has(row.workId)),
          )
          .map(({ row }) => row.workId),
      );
    return {
      suggested: order.suggested,
      tracking: order.tracking,
      ranked,
      tab: {
        current: state.current,
        waiting,
        arrivals: order.arrivals,
        elsewhere: elsewhereCounts(state, pulls, [
          ...order.suggested,
          ...order.arrivals,
        ]),
      },
    };
  }
}
