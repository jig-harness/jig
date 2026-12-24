import type {
  ViewerRowUpdate,
  WorkListFilter,
  WorkListReply,
} from "@jig/protocol/contract";
import { button, h, notice, replaceWithFocus } from "./dom.ts";
import {
  initialQuery,
  type ListQuery,
  makeFacets,
  mergeQuery,
} from "./facets.ts";
import { eligibleWorkPage } from "./kept-work.ts";
import { deviceNow } from "./wall-time.ts";
import { endedSummary } from "./day-words.ts";
import {
  type EndedOn,
  endedAtAddress,
  endedEmpty,
  leaveEndedAddress,
  outcomeOf,
  sameEnded,
  slideAgain,
} from "./ended-filter.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { type MergeStatus, mergeStatus } from "./merge-evidence.ts";
import { candidate, Suggestions } from "./merge-order.ts";
import { mergeList, type MergeListState, pickLabel } from "./merge-view.ts";
import { diagnostic, ViewerError } from "./protocol.ts";
import {
  hasFleetAccess,
  KeysetPages,
  visibleHosts,
  visibleRepositories,
} from "./query.ts";
import { icon } from "./icons.ts";
import { age } from "./health-model.ts";
import { priorityName } from "./record-presentation.ts";
import { hasRoundFacts } from "./round-spark.ts";
import {
  applyWorkPageChanges,
  keepWorkOrder,
  sortWorkPage,
  workOrderDiffers,
} from "./work-page-changes.ts";
import {
  type WorkGroup,
  hasWorkSearch,
  makeWorkGroups,
  rememberWorkGroup,
  rememberWorkScope,
  savedWorkScope,
  type WorkScope,
  workGroupAtAddress,
  workGroups,
} from "./work-groups.ts";
import { paintWorkTable, tableHead, tableRow } from "./work-table.ts";
import { tick } from "./work-time.ts";
import { onDemandReadDue } from "./viewer-rules.ts";

import {
  completeFeed,
  feedAfter,
  markWorkConfirmed,
  PendingWorkRead,
  type Positioned,
  workReadReady,
} from "./open-view.ts";

type ListPage = Positioned<WorkListReply["payload"]>;
const queueReadiness = ["ready", "checking", "blocked"] as const;
type Roster = ReadonlyMap<string, ViewerRowUpdate>;
type ListedRow = { row: ViewerRowUpdate; status: MergeStatus };
/** The item that opens on its own, and what Merge calls the one that is open. */
type OnPick = (first: string | undefined, label: string | undefined) => void;

/** Something open over or beside the list that a re-sort would move under. */
const OPEN_LAYER =
  'dialog[open], .filter-toggle[aria-expanded="true"], [role="combobox"][aria-expanded="true"]';

const emptyGroup: Record<WorkGroup, string> = {
  active: "No work in progress.",
  pulls: "No open pull requests.",
  queue: "Nothing in the queue.",
  outside: "No work in progress outside Jig.",
};

function pageSummary(
  section: "work" | "merge",
  page: number,
  single: boolean,
  updating: boolean,
  estimate: number | null | undefined,
  count: number,
): string {
  if (section === "merge" && !single) {
    const suffix = updating
      ? " · Updating"
      : estimate == null
        ? ""
        : ` · About ${estimate} matches`;
    return `Page ${page}${suffix}`;
  }
  if (updating) return "Updating…";
  const total = estimate ?? count;
  const items = `${total.toLocaleString()} ${total === 1 ? "item" : "items"}`;
  return single ? items : `${items} · Page ${page}`;
}

export class WorkList {
  readonly root: HTMLElement;
  readonly #list: HTMLElement;
  readonly #summary = h("p", "list-summary");
  readonly #back = button("Previous");
  readonly #next = button("Next");
  readonly #pages = new KeysetPages();
  readonly #facets: ReturnType<typeof makeFacets>;
  readonly #navigation: HTMLElement;
  readonly #viewer: LiveViewer;
  readonly #section: "work" | "merge";
  readonly #onPick: OnPick;
  readonly #suggestions = new Suggestions();
  readonly #start: ListQuery;
  #query: ListQuery;
  readonly #groups: ReturnType<typeof makeWorkGroups> | undefined;
  readonly #onGroup: (() => void) | undefined;
  #group: WorkGroup = "active";
  #scope: WorkScope = savedWorkScope();
  readonly #outside = button("In progress outside Jig");
  readonly #outsideBack = button("Back to Queue");
  #groupSupported: boolean | undefined;
  /** The items of a figure of Last 24 hours, named by the address. */
  #ended: EndedOn | undefined;
  readonly #endedText = h("span", "work-ended-text");
  readonly #endedChip = h(
    "div",
    "work-ended",
    this.#endedText,
    button("Show all work"),
  );
  #groupCounts: ListPage["groupCounts"];
  #page: ListPage | undefined;
  #pageQuery: ListQuery | undefined;
  #boundary: ViewerRowUpdate | undefined;
  #workOrder: string[] = [];
  #restoreWhenSettled = false;
  #state: LiveState;
  #askedAt = 0;
  #signal: AbortController | undefined;
  readonly #slide = slideAgain(() => {
    if (!this.#ended) return;
    // A read in flight, or one that fails, leaves the next slide armed.
    this.#slide(true);
    if (!this.#signal) this.#request(true);
  });
  #message: string | undefined;
  #selection: string | undefined;
  #default: string | undefined;
  /** The page shows the first item's details until a person picks another. */
  #opensFirst = false;
  #renderKey = "";
  #needsRefresh = true;
  #confirmed = false;
  #pendingRead: PendingWorkRead | undefined;
  #visible = true;
  /** The page answers an earlier question. It stays until the next answer, so
   * the list does not jump while a person types. */
  #outdated = false;

  constructor(
    viewer: LiveViewer,
    section: "work" | "merge",
    onPick: OnPick,
    onGroup?: () => void,
    visible = true,
  ) {
    this.#visible = visible;
    this.#viewer = viewer;
    this.#section = section;
    this.#start = section === "merge" ? mergeQuery : initialQuery;
    this.#query = this.#start;
    this.#state = viewer.state;
    this.#onPick = onPick;
    this.#onGroup = onGroup;
    if (section === "work") {
      this.#ended = endedAtAddress();
      this.#endedText.setAttribute("role", "status");
      this.#endedChip
        .querySelector("button")
        ?.addEventListener("click", () => this.#leaveEnded());
      this.#group = workGroupAtAddress();
      rememberWorkGroup(this.#group, false);
      this.#groups = makeWorkGroups(
        (group) => this.#pickGroup(group),
        (scope) => {
          this.#scope = scope;
          rememberWorkScope(scope);
          this.#groupCounts = undefined;
          this.#resetGroup(workGroupAtAddress());
          this.#request();
        },
      );
      this.#outside.addEventListener("click", () => this.#pickGroup("outside"));
      this.#outsideBack.addEventListener("click", () =>
        this.#pickGroup("queue"),
      );
    }
    this.#facets = makeFacets(
      (query) => {
        this.keepCurrentOrder();
        this.#query = query;
        this.#outdated = true;
        this.#needsRefresh = true;
        this.#confirmed = false;
        this.#pages.reset();
        this.#request(true);
      },
      section,
      this.#groups?.scope,
    );
    this.#list = h("div", "results-panel");
    this.#list.tabIndex = -1;
    this.#summary.setAttribute("role", "status");
    this.#navigation = h(
      "nav",
      "pagination",
      section === "work" && icon("clock", 14),
      this.#summary,
      this.#back,
      this.#next,
    );
    this.#navigation.setAttribute("aria-label", "Work pages");
    this.root = h(
      "section",
      "list-column",
      this.#facets.form,
      this.#groups?.root,
      section === "work" && this.#endedChip,
      section === "work" && h("div", "work-outside", this.#outsideBack),
      this.#list,
      this.#navigation,
      section === "work" && h("div", "work-outside", this.#outside),
    );
    this.#back.addEventListener("click", () => {
      this.keepCurrentOrder();
      this.#pages.back();
      this.#request();
    });
    this.#next.addEventListener("click", () => {
      this.keepCurrentOrder();
      const cursor = this.#page?.page.nextCursor;
      if (!cursor) return;
      if (!this.#pages.next(cursor)) this.#pages.reset();
      this.#request();
    });
    if (visible && workReadReady(this.#state)) this.#request();
    else this.#render();
  }

  readonly update = (
    state: LiveState,
    selection: string | undefined,
    opensFirst = false,
    visible = true,
  ): void => {
    const resumed = visible && !this.#visible;
    const caughtUp = state.current && !this.#state.current;
    this.#visible = visible;
    this.#opensFirst = opensFirst;
    const rowsChanged = state.view?.rows !== this.#state.view?.rows;
    if (state.scopeEpoch !== this.#state.scopeEpoch) {
      this.#page = undefined;
      this.#confirmed = false;
      this.#cancelRead();
      this.#pages.reset();
      this.#message = undefined;
      this.#groupCounts = undefined;
      this.#groupSupported = undefined;
      this.#needsRefresh = true;
      this.#workOrder = [];
      this.keepCurrentOrder();
    }
    if (rowsChanged) this.#rowsChanged(state);
    this.#state = state;
    this.#selection = selection;
    if (!workReadReady(state) || !visible) {
      this.#needsRefresh ||=
        !!this.#signal || state.parallelWork === true || !visible;
      this.#confirmed = false;
      this.#cancelRead();
    } else if (
      !this.#signal &&
      (resumed || this.#needsRefresh || this.#outsideReadDue(state))
    ) {
      this.#request(true);
    }
    if (caughtUp && visible) this.#keepDefaultPage();
    this.#render();
  };

  #outsideReadDue(state: LiveState): boolean {
    const filter = this.#query.filter;
    return (
      this.#section === "work" &&
      !this.#signal &&
      onDemandReadDue(state, this.#askedAt) &&
      (this.#scope === "everyone" ||
        this.#ended !== undefined ||
        this.#group === "outside" ||
        // An older hub gives Queue no outside-progress count to refresh.
        (this.#group === "queue" &&
          this.#groupCounts?.outsideProgress !== undefined) ||
        hasWorkSearch(filter) ||
        filter.includeRecentlyDone === true)
    );
  }

  restoreGroupFromAddress(): void {
    if (!this.#groups) return;
    const group = workGroupAtAddress();
    const ended = endedAtAddress();
    rememberWorkGroup(group, false);
    if (group === this.#group && sameEnded(ended, this.#ended)) return;
    this.#ended = ended;
    this.#resetGroup(group);
    // A read still in flight answers for the address before.
    if (this.#signal) this.#request();
  }

  #leaveEnded(): void {
    leaveEndedAddress();
    this.#ended = undefined;
    this.#selection = undefined;
    this.#resetGroup(this.#group);
    this.#request();
    this.#onGroup?.();
    this.#groups?.focus(this.#group);
  }

  #pickGroup(group: WorkGroup): void {
    if (group === this.#group) return;
    rememberWorkGroup(group, true);
    this.#selection = undefined;
    this.#resetGroup(group);
    this.#request();
    this.#onGroup?.();
    if (group === "outside") this.#list.focus();
    else this.#groups?.focus(group);
  }

  #resetGroup(group: WorkGroup): void {
    this.#group = group;
    this.#page = undefined;
    this.#pages.reset();
    this.#workOrder = [];
    this.#outdated = true;
    this.#needsRefresh = true;
    this.keepCurrentOrder();
  }

  /** A return gives the page one chance to take the chosen order. */
  restoreOnReturn(): void {
    this.#restoreWhenSettled = true;
    this.#render();
  }

  keepCurrentOrder(): void {
    this.#restoreWhenSettled = false;
  }

  #orderDiffers(): boolean {
    return (
      this.#section === "work" &&
      this.#group !== "queue" &&
      !this.#outdated &&
      !!this.#page &&
      !!this.#pageQuery &&
      workOrderDiffers(this.#page.items, this.#pageQuery.sort)
    );
  }

  #canSort(): boolean {
    return (
      this.#state.phase === "live" &&
      this.#state.current &&
      !this.#signal &&
      !this.#needsRefresh &&
      !this.#message
    );
  }

  #sortPage(): void {
    if (!this.#page || !this.#pageQuery) return;
    this.#page = sortWorkPage(this.#page, this.#pageQuery.sort);
    this.#workOrder = this.#page.items.map(({ workId }) => workId);
  }

  #restoreOnReturn(): void {
    if (!this.#restoreWhenSettled || !this.#canSort()) return;
    this.keepCurrentOrder();
    if (
      this.#orderDiffers() &&
      this.#selection === undefined &&
      !document.querySelector(OPEN_LAYER) &&
      document.visibilityState === "visible" &&
      this.#list.getBoundingClientRect().top >= 0 &&
      !this.#list.contains(document.activeElement)
    )
      this.#sortPage();
  }

  #rowsChanged(state: LiveState): void {
    const after = completeFeed(state);
    const before = completeFeed(this.#state);
    if (!after || after === before) return;
    this.#pendingRead?.see(before, after);
    if (this.#page?.readPosition && !feedAfter(this.#page.readPosition, after))
      return;
    if (!this.#page || !this.#pageQuery) {
      this.#needsRefresh ||= !this.#signal;
      return;
    }
    const patched = applyWorkPageChanges(
      this.#page,
      this.#pageQuery,
      before,
      after,
      this.#pages.index === 1,
      this.#boundary,
    );
    this.#page = patched.page;
    this.#needsRefresh ||= patched.refresh;
  }

  dispose(): void {
    this.#facets.dispose();
    this.#cancelRead();
    this.#slide(false);
  }

  /** Stop the read while the browser keeps this list and its filters. */
  suspend(): void {
    this.#needsRefresh ||= this.#signal !== undefined;
    this.#cancelRead();
  }

  #cancelRead(): void {
    this.#signal?.abort();
    this.#signal = undefined;
    this.#pendingRead = undefined;
  }

  /** A Hub without feeds has one page and no filters: the rows already here. */
  get #listed(): boolean {
    return this.#state.view?.listed !== undefined;
  }

  #request(preserve = false): void {
    this.#cancelRead();
    if (!workReadReady(this.#state) || !this.#visible) {
      this.#render();
      return;
    }
    this.#needsRefresh = false;
    if (this.#listed) {
      this.#page = undefined;
      this.#render();
      return;
    }
    this.#askedAt = this.#state.now;
    const controller = new AbortController();
    this.#signal = controller;
    this.#message = undefined;
    const baseFilter: WorkListFilter = hasFleetAccess(this.#state)
      ? this.#query.filter
      : (({ hostIds: _hostIds, ...rest }) => rest)(this.#query.filter);
    const group =
      this.#groups && this.#groupSupported !== false && !this.#ended
        ? this.#group
        : undefined;
    const filter: WorkListFilter = this.#ended
      ? { endedOn: this.#ended }
      : this.#section === "merge" && !baseFilter.mergeReadiness
        ? {
            ...baseFilter,
            mergeReadiness: [...queueReadiness],
          }
        : group === undefined
          ? baseFilter
          : { ...baseFilter, group, workScope: this.#scope };
    const cursor = this.#pages.cursor;
    if (!preserve) {
      this.#page = undefined;
      this.#workOrder = [];
    }
    const query = { ...this.#query, filter };
    const askedAgainst = completeFeed(this.#state);
    const pending = new PendingWorkRead();
    this.#pendingRead = pending;
    this.#render();
    void this.#viewer
      .list(
        {
          filter,
          sort: this.#query.sort,
          limit: this.#query.limit,
          ...(cursor === undefined ? {} : { pageCursor: cursor }),
        },
        controller.signal,
      )
      .then((page) => {
        if (controller.signal.aborted) return;
        this.#signal = undefined;
        this.#pendingRead = undefined;
        const current = this.#reconcileAnswer(
          page,
          query,
          askedAgainst,
          pending,
        );
        if (!current) {
          this.#request(false);
          return;
        }
        page = current;
        if (group !== undefined) {
          this.#groupSupported = page.groupCounts !== undefined;
          this.#groupCounts = page.groupCounts;
          if (
            group === "outside" &&
            page.groupCounts?.outsideProgress === undefined
          ) {
            rememberWorkGroup("queue", false);
            this.#resetGroup("queue");
            this.#request();
            return;
          }
        }
        // The rows of a later page may be gone by now.
        if (!page.items.length && this.#pages.index > 1) {
          this.#pages.back();
          this.#request(preserve);
          return;
        }
        this.#acceptPage(page, query, baseFilter);
        if (this.#needsRefresh) this.#request(true);
        else {
          this.#keepDefaultPage();
          this.#render();
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        this.#signal = undefined;
        this.#pendingRead = undefined;
        if (
          group !== undefined &&
          this.#groupSupported === undefined &&
          error instanceof ViewerError &&
          error.code === "invalid-request"
        ) {
          this.#groupSupported = false;
          if (group === "outside") {
            rememberWorkGroup("queue", false);
            this.#resetGroup("queue");
          }
          this.#pages.reset();
          this.#request(preserve);
          return;
        }
        if (
          this.#pages.index > 1 &&
          error instanceof ViewerError &&
          error.code === "cursor-invalid"
        ) {
          this.#pages.reset();
          this.#request();
          return;
        }
        if (error instanceof ViewerError && error.code === "superseded") {
          this.#needsRefresh = true;
          return;
        }
        if (this.#outdated) this.#page = undefined;
        this.#message = diagnostic(error, "Work results unavailable.");
        this.#render();
      });
  }

  #acceptPage(
    page: ListPage,
    query: ListQuery,
    baseFilter: WorkListFilter,
  ): void {
    this.#slide(!!this.#ended);
    // An answer to another question starts another order.
    if (this.#outdated) {
      this.#suggestions.forget();
      this.#workOrder = [];
    }
    this.#pageQuery =
      this.#groupSupported === false ? { ...query, filter: baseFilter } : query;
    this.#boundary = page.page.hasMore ? page.items.at(-1) : undefined;
    this.#page =
      this.#section === "work" && query.filter.group !== "queue"
        ? keepWorkOrder(page, this.#workOrder)
        : page;
    this.#workOrder =
      this.#section === "work"
        ? this.#page.items.map(({ workId }) => workId)
        : [];
    this.#outdated = false;
  }

  #reconcileAnswer(
    page: ListPage,
    query: ListQuery,
    askedAgainst: ReturnType<typeof completeFeed>,
    pending: PendingWorkRead,
  ): ListPage | undefined {
    const { readPosition } = page;
    if (readPosition && pending.missed(readPosition)) return undefined;
    this.#needsRefresh = false;
    this.#confirmed = true;
    const feed = completeFeed(this.#state);
    if (!readPosition || !feedAfter(readPosition, feed)) return page;
    const items = page.items.filter(
      ({ workId }) => !pending.withdrew(workId, readPosition),
    );
    const reconciled = applyWorkPageChanges(
      { ...page, items },
      query,
      askedAgainst,
      feed,
      this.#pages.index === 1,
      page.items.at(-1),
    );
    this.#needsRefresh = reconciled.refresh;
    return reconciled.page;
  }

  #keepDefaultPage(): void {
    const group = this.#pageQuery?.filter.group;
    const page = this.#page;
    if (
      !this.#state.current ||
      this.#outdated ||
      this.#signal ||
      !this.#defaultPage()
    )
      return;
    if (!group || group === "outside") return;
    if (page?.groupCounts?.outsideProgress === undefined) return;
    // The device validates the saved page against the existing reply contract.
    const { readPosition: _position, ...saved } = page;
    this.#viewer.keepWork({ group, scope: this.#scope, page: saved });
  }

  #defaultPage(): boolean {
    return (
      !this.#ended && this.#query === this.#start && this.#pages.index === 1
    );
  }

  get #keepsClosed(): boolean {
    return !!this.#ended || this.#query.filter.includeRecentlyDone === true;
  }

  #listedRow(result: ViewerRowUpdate, roster: Roster): ListedRow | undefined {
    const current = roster.get(result.workId);
    const recentlyClosed =
      result.closedAtMs != null ||
      ["closed", "merged"].includes(result.state) ||
      ["done", "cancelled"].includes(result.workflowState ?? "");
    // The scoped list decides membership; the committed roster only supplies
    // the row whose evidence an action can use. A closed result outside the
    // roster stays hidden until the query asks for recently done work; a
    // figure's items are those that ended, so it keeps them.
    if (!current && recentlyClosed && !this.#keepsClosed) return undefined;
    const row =
      this.#section === "work" || this.#page?.readPosition
        ? result
        : (current ?? result);
    const status = mergeStatus(row, this.#state.now);
    if (this.#section === "merge" && status === undefined) {
      return undefined;
    }
    return { row, status };
  }

  #appendUnclassified(rows: ListedRow[], roster: Roster): void {
    // Earlier projections can carry the checking state without its filter
    // field. Keep that feed evidence visible while the Hub rechecks it.
    const displayed = new Set(rows.map(({ row }) => row.workId));
    for (const row of roster.values()) {
      if (rows.length >= this.#query.limit) break;
      if (displayed.has(row.workId) || row.mergeReadiness !== undefined)
        continue;
      if (row.state !== "checking" && row.state !== "ready-to-merge") continue;
      if (mergeStatus(row, this.#state.now) === "checking") {
        rows.push({ row, status: "checking" });
      }
    }
  }

  get #offlineWork(): boolean {
    return (
      !!this.#groups && (!!this.#state.kept || this.#state.phase === "offline")
    );
  }

  get #identified(): boolean {
    const { authority, keptWork } = this.#state;
    return authority
      ? !!authority.workIdentities?.length
      : !!keptWork?.identified;
  }

  get #savedPage() {
    if (!this.#offlineWork || !this.#defaultPage()) return undefined;
    const scope = this.#identified ? this.#scope : "everyone";
    const now = deviceNow();
    return this.#state.keptWork?.pages.find(
      (entry) =>
        entry.scope === scope &&
        entry.group === this.#group &&
        eligibleWorkPage(entry, now),
    );
  }

  get #shownPage() {
    if (!this.#offlineWork || this.#confirmed) return this.#page;
    return (this.#outdated ? undefined : this.#page) ?? this.#savedPage?.page;
  }

  #listedRows(): ListedRow[] {
    const roster = this.#state.view?.rows ?? new Map();
    const fallback =
      !this.#offlineWork &&
      !this.#page &&
      this.#defaultPage() &&
      (!this.#groups || this.#listed || this.#groupSupported === false);
    const results = this.#shownPage?.items ?? (fallback ? roster.values() : []);
    const rows: ListedRow[] = [];
    for (const result of results) {
      const listed = this.#listedRow(result, roster);
      if (listed) rows.push(listed);
      if (fallback && rows.length >= this.#query.limit) break;
    }
    if (this.#section === "merge" && this.#page && this.#defaultPage()) {
      this.#appendUnclassified(rows, roster);
    }
    return rows;
  }

  #renderPager(live: boolean, count: number): void {
    const index = this.#pages.index;
    const page = this.#shownPage;
    const estimating = !!this.#signal;
    this.#back.disabled = !live || index <= 1 || estimating;
    this.#next.disabled = !live || !page?.page.hasMore || estimating;
    const single = index === 1 && !page?.page.hasMore;
    this.#back.hidden = single;
    this.#next.hidden = single;
    const saved = this.#savedPage;
    const summary = saved
      ? `Work saved ${age(saved.readAtMs, deviceNow())} ago`
      : pageSummary(
          this.#section,
          index,
          single,
          estimating,
          page?.page.totalEstimate,
          count,
        );
    if (this.#summary.textContent !== summary)
      this.#summary.textContent = summary;
  }

  get #selected(): string | undefined {
    return this.#selection ?? (this.#opensFirst ? this.#default : undefined);
  }

  #offlineMessage(): string | undefined {
    if (!this.#offlineWork || !this.#state.view) return undefined;
    return this.#shownPage
      ? emptyGroup[this.#group]
      : "This Work choice can’t be shown offline.";
  }

  #emptyMessage(): string {
    if (this.#message) return this.#message;
    if (this.#signal) return "Loading work…";
    const ended = this.#ended && endedEmpty(this.#page);
    if (ended) return ended;
    const plain = this.#section === "work" && this.#page && this.#defaultPage();
    if (this.#groupSupported && plain) return emptyGroup[this.#group];
    if (this.#listed || plain) return "No open work in your repositories.";
    if (this.#page) {
      if (this.#section === "work") return "No matching work.";
      return this.#defaultPage()
        ? "No open pull requests in your repositories."
        : "No pull requests match.";
    }
    return this.#state.view ? "Work results unavailable." : "Waiting for Jig.";
  }

  /** Merge's two lists. The order holds while its page does. */
  #merging(rows: ListedRow[]): MergeListState {
    if (!this.#page) this.#suggestions.forget();
    const roster = this.#state.view?.rows ?? new Map();
    const ranked =
      JSON.stringify(this.#query.sort) === JSON.stringify(this.#start.sort);
    const { suggested, tracking } = this.#suggestions.split(
      rows.map(({ row, status }) => candidate(row, status, roster)),
      ranked,
    );
    this.#default = (suggested[0] ?? tracking[0])?.row.workId;
    return {
      suggested,
      tracking,
      ranked,
      selected: this.#selected,
      paged: this.#pages.index > 1 || !!this.#page?.page.hasMore,
      repoIcons: this.#state.view?.repoIcons,
    };
  }

  #orderNotice(): HTMLElement {
    const sort = button("Sort rows");
    sort.dataset.focus = "restore-work-order";
    sort.disabled = !this.#canSort();
    sort.addEventListener("click", () => {
      if (!this.#canSort()) return;
      this.keepCurrentOrder();
      this.#sortPage();
      this.#render();
    });
    return h("p", "work-order-note", "Rows are out of the chosen order.", sort);
  }

  #renderRows(
    rows: ListedRow[],
    hosts: ReadonlyMap<string, string>,
    merging: MergeListState | undefined,
    orderDiffers: boolean,
  ): void {
    this.#list.setAttribute("aria-busy", String(!!this.#signal));
    if (rows.length === 0) {
      const empty = notice(this.#offlineMessage() ?? this.#emptyMessage());
      if (this.#page && this.#query !== this.#start) {
        const reset = button("Reset filters");
        reset.dataset.focus = "reset-filters";
        reset.addEventListener("click", this.#facets.clear);
        empty.append(" ", reset);
      }
      const counts = this.#page?.groupCounts;
      if (counts && this.#pageQuery && hasWorkSearch(this.#pageQuery.filter)) {
        const links = workGroups
          .filter(([group]) => group !== this.#group)
          .map(([group, label]) => {
            const go = button(`${label} (${counts[group].toLocaleString()})`);
            go.disabled = counts[group] === 0;
            go.addEventListener("click", () => this.#pickGroup(group));
            return go;
          });
        empty.append(h("span", "work-group-matches", ...links));
      }
      replaceWithFocus(this.#list, empty);
      return;
    }
    const groups = this.#message ? [notice(this.#message)] : [];
    if (this.#section === "work") {
      const context = {
        now: this.#state.now,
        listed: this.#listed,
        hosts,
        selected: this.#selected,
        repoIcons: this.#state.view?.repoIcons,
        outside: !this.#ended && this.#group === "outside",
        ended: this.#ended,
      };
      const table = h(
        "ul",
        "work-rows work-table",
        ...rows.map(({ row }) => {
          const line = tableRow(row, context);
          line.dataset.workId = row.workId;
          return line;
        }),
      );
      table.setAttribute("aria-label", "Work");
      // A column that no line has something for is left out.
      const ranked = rows.some(({ row }) => priorityName(row.priority));
      if (orderDiffers) groups.push(this.#orderNotice());
      this.#list.classList.toggle("unranked", !ranked);
      this.#facets.nameOrder(ranked);
      const hasRounds = rows.some(({ row }) => hasRoundFacts(row.reviewRounds));
      // The line arriving must not push the rows under a finger.
      const arriving =
        orderDiffers && !this.#list.querySelector(".work-order-note");
      paintWorkTable(
        this.#list,
        table,
        [...groups, tableHead(hasRounds)],
        arriving,
      );
      return;
    }
    if (merging) groups.push(...mergeList(merging, this.#state.now));
    replaceWithFocus(this.#list, ...groups);
  }

  #renderOutside(): void {
    const counts = this.#shownPage?.groupCounts;
    const searching = this.#pageQuery && hasWorkSearch(this.#pageQuery.filter);
    const outside = counts?.outsideProgress;
    const showOutside =
      outside !== undefined &&
      (this.#group === "queue" || (!!searching && this.#group !== "outside"));
    this.#outside.hidden = !showOutside || !!this.#signal;
    const outsideText = `In progress outside Jig (${outside?.toLocaleString() ?? "0"})`;
    if (this.#outside.textContent !== outsideText)
      this.#outside.textContent = outsideText;
    this.#outsideBack.hidden = !!this.#ended || this.#group !== "outside";
  }

  /** Which figure the list shows, its counts once read, and the way back. */
  #renderEnded(hosts: readonly { hostId: string; displayName: string }[]) {
    const ended = this.#ended;
    this.#endedChip.hidden = !ended;
    if (!ended) return;
    const machine =
      hosts.find(({ hostId }) => hostId === ended.hostId)?.displayName ??
      "a machine";
    const counted = this.#signal ? undefined : this.#page?.endedAttempts;
    const text = endedSummary(outcomeOf(ended), machine, counted);
    if (this.#endedText.textContent !== text)
      this.#endedText.textContent = text;
  }

  #render(): void {
    this.#restoreOnReturn();
    const state = this.#state;
    const live = workReadReady(state);
    markWorkConfirmed(
      this.root,
      this.#confirmed && this.#visible ? this.#page?.readPosition : undefined,
      state,
    );
    const availableHosts = visibleHosts(state);
    this.#facets.form.hidden = this.#listed || !!this.#ended;
    this.#renderEnded(availableHosts);
    this.#groups?.update(
      this.#group,
      this.#offlineWork ? this.#savedPage?.page.groupCounts : this.#groupCounts,
      this.#listed || this.#groupSupported === false || !!this.#ended,
      this.#scope,
      this.#identified,
      (live && this.#groupSupported === true) || !!state.keptWork,
    );
    this.#navigation.hidden = this.#listed;
    this.#facets.update(availableHosts, visibleRepositories(state), live);
    const rows = this.#listedRows();
    this.#default = rows[0]?.row.workId;
    const merging = this.#section === "merge" ? this.#merging(rows) : undefined;
    this.#onPick(this.#default, merging && pickLabel(merging));
    this.#renderOutside();
    this.#renderPager(live, rows.length);
    const orderDiffers = this.#orderDiffers();
    const key = JSON.stringify([
      state.phase,
      state.dataVersion,
      this.#selected,
      this.#pages.index,
      this.#shownPage?.page,
      this.#shownPage?.groupCounts,
      this.#savedPage?.readAtMs,
      this.#message,
      orderDiffers,
      this.#canSort(),
      !!this.#signal,
      rows.map(({ row, status }) => [
        row.workId,
        row.evidenceRevision,
        (row.autoMergeUntilMs ?? 0) > state.now,
        status,
        // An open page must not go on saying that this was a minute ago.
        this.#section === "work" && age(row.updatedAtMs, state.now),
      ]),
    ]);
    if (key === this.#renderKey) {
      tick(this.#list, state.now);
      return;
    }
    this.#renderKey = key;
    const hosts = new Map(
      availableHosts.map((host) => [host.hostId, host.displayName]),
    );
    this.#renderRows(rows, hosts, merging, orderDiffers);
  }
}
