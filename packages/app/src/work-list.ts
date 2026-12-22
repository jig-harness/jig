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
import { paintWorkTable, tableHead, tableRow } from "./work-table.ts";
import { tick } from "./work-time.ts";

type ListPage = WorkListReply["payload"];
const queueReadiness = ["ready", "checking", "blocked"] as const;
type Roster = ReadonlyMap<string, ViewerRowUpdate>;
type ListedRow = { row: ViewerRowUpdate; status: MergeStatus };
/** The item that opens on its own, and what Merge calls the one that is open. */
type OnPick = (first: string | undefined, label: string | undefined) => void;

/** Something open over or beside the list that a re-sort would move under. */
const OPEN_LAYER =
  'dialog[open], .filter-toggle[aria-expanded="true"], [role="combobox"][aria-expanded="true"]';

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
  #page: ListPage | undefined;
  #pageQuery: ListQuery | undefined;
  #boundary: ViewerRowUpdate | undefined;
  #workOrder: string[] = [];
  #restoreWhenSettled = false;
  #state: LiveState;
  #signal: AbortController | undefined;
  #message: string | undefined;
  #selection: string | undefined;
  #default: string | undefined;
  /** The page shows the first item's details until a person picks another. */
  #opensFirst = false;
  #renderKey = "";
  #needsRefresh = true;
  /** The page answers an earlier question. It stays until the next answer, so
   * the list does not jump while a person types. */
  #outdated = false;

  constructor(viewer: LiveViewer, section: "work" | "merge", onPick: OnPick) {
    this.#viewer = viewer;
    this.#section = section;
    this.#start = section === "merge" ? mergeQuery : initialQuery;
    this.#query = this.#start;
    this.#state = viewer.state;
    this.#onPick = onPick;
    this.#facets = makeFacets((query) => {
      this.keepCurrentOrder();
      this.#query = query;
      this.#outdated = true;
      this.#needsRefresh = true;
      this.#pages.reset();
      this.#request(true);
    }, section);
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
      this.#list,
      this.#navigation,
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
    if (this.#state.phase === "live") this.#request();
    else this.#render();
  }

  readonly update = (
    state: LiveState,
    selection: string | undefined,
    opensFirst = false,
  ): void => {
    this.#opensFirst = opensFirst;
    const rowsChanged = state.view?.rows !== this.#state.view?.rows;
    if (state.scopeEpoch !== this.#state.scopeEpoch) {
      this.#page = undefined;
      this.#pages.reset();
      this.#message = undefined;
      this.#needsRefresh = true;
      this.#workOrder = [];
      this.keepCurrentOrder();
    }
    if (rowsChanged) this.#rowsChanged(state);
    this.#state = state;
    this.#selection = selection;
    if (state.phase !== "live") {
      this.#needsRefresh ||= !!this.#signal;
      this.dispose();
    } else if (this.#needsRefresh) {
      this.#request(true);
    }
    this.#render();
  };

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
    if (this.#section !== "work" || !this.#page || !this.#pageQuery) {
      this.#needsRefresh = true;
      return;
    }
    const patched = applyWorkPageChanges(
      this.#page,
      this.#pageQuery,
      this.#state.view,
      state.view,
      this.#pages.index === 1,
      this.#boundary,
    );
    this.#page = patched.page;
    this.#needsRefresh ||= patched.refresh || !!this.#signal;
  }

  dispose(): void {
    this.#signal?.abort();
    this.#signal = undefined;
  }

  /** A Hub without feeds has one page and no filters: the rows already here. */
  get #listed(): boolean {
    return this.#state.view?.listed !== undefined;
  }

  #request(preserve = false): void {
    this.dispose();
    if (this.#state.phase !== "live") return;
    this.#needsRefresh = false;
    if (this.#listed) {
      this.#page = undefined;
      this.#render();
      return;
    }
    const controller = new AbortController();
    this.#signal = controller;
    this.#message = undefined;
    const baseFilter: WorkListFilter = hasFleetAccess(this.#state)
      ? this.#query.filter
      : (({ hostIds: _hostIds, ...rest }) => rest)(this.#query.filter);
    const filter: WorkListFilter =
      this.#section === "merge" && !baseFilter.mergeReadiness
        ? {
            ...baseFilter,
            mergeReadiness: [...queueReadiness],
          }
        : baseFilter;
    const cursor = this.#pages.cursor;
    if (!preserve) {
      this.#page = undefined;
      this.#workOrder = [];
    }
    const query = { ...this.#query, filter };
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
        // The rows of a later page may be gone by now.
        if (!page.items.length && this.#pages.index > 1) {
          this.#pages.back();
          this.#request(preserve);
          return;
        }
        // An answer to another question starts another order.
        if (this.#outdated) {
          this.#suggestions.forget();
          this.#workOrder = [];
        }
        this.#pageQuery = query;
        this.#boundary = page.page.hasMore ? page.items.at(-1) : undefined;
        this.#page =
          this.#section === "work"
            ? keepWorkOrder(page, this.#workOrder)
            : page;
        this.#workOrder =
          this.#section === "work"
            ? this.#page.items.map(({ workId }) => workId)
            : [];
        this.#outdated = false;
        this.#render();
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        this.#signal = undefined;
        if (
          this.#pages.index > 1 &&
          error instanceof ViewerError &&
          error.code === "cursor-invalid"
        ) {
          this.#pages.reset();
          this.#request();
          return;
        }
        if (error instanceof ViewerError && error.code === "superseded") return;
        if (this.#outdated) this.#page = undefined;
        this.#message = diagnostic(error, "Work results unavailable.");
        this.#render();
      });
  }

  #defaultPage(): boolean {
    return this.#query === this.#start && this.#pages.index === 1;
  }

  #listedRow(result: ViewerRowUpdate, roster: Roster): ListedRow | undefined {
    const current = roster.get(result.workId);
    const recentlyClosed =
      result.closedAtMs != null ||
      ["closed", "merged"].includes(result.state) ||
      ["done", "cancelled"].includes(result.workflowState ?? "");
    // The scoped list decides membership; the committed roster only supplies
    // the row whose evidence an action can use. A closed result outside the
    // roster stays hidden until the query asks for recently done work.
    if (!current && recentlyClosed && !this.#query.filter.includeRecentlyDone)
      return undefined;
    const row = this.#section === "work" ? result : (current ?? result);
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

  #listedRows(): ListedRow[] {
    const roster = this.#state.view?.rows;
    if (!roster) return [];
    const fallback = !this.#page && this.#defaultPage();
    const results = this.#page?.items ?? (fallback ? roster.values() : []);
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
    const estimating = !!this.#signal;
    this.#back.disabled = !live || index <= 1 || estimating;
    this.#next.disabled = !live || !this.#page?.page.hasMore || estimating;
    const single = index === 1 && !this.#page?.page.hasMore;
    this.#back.hidden = single;
    this.#next.hidden = single;
    const estimate = this.#page?.page.totalEstimate;
    let summary = single
      ? `${count} ${count === 1 ? "item" : "items"}`
      : `Page ${index}`;
    if (estimating) summary += " · Updating";
    else if (!single && estimate != null)
      summary += ` · About ${estimate} matches`;
    if (this.#section === "work")
      summary += " · Sorting does not affect scheduling.";
    if (this.#summary.textContent !== summary)
      this.#summary.textContent = summary;
  }

  get #selected(): string | undefined {
    return this.#selection ?? (this.#opensFirst ? this.#default : undefined);
  }

  #emptyMessage(): string {
    if (this.#message) return this.#message;
    if (this.#signal) return "Loading work…";
    const plain = this.#section === "work" && this.#page && this.#defaultPage();
    if (this.#listed || plain) return "No open work in your repositories.";
    if (this.#page) {
      if (this.#section === "work") return "No matching work.";
      return this.#defaultPage()
        ? "No open pull requests in your repositories."
        : "No pull requests match.";
    }
    return this.#state.view
      ? "Work results unavailable."
      : "Waiting for the Hub feed.";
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
      const empty = notice(this.#emptyMessage());
      if (this.#page && this.#query !== this.#start) {
        const reset = button("Reset filters");
        reset.dataset.focus = "reset-filters";
        reset.addEventListener("click", this.#facets.clear);
        empty.append(" ", reset);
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

  #render(): void {
    this.#restoreOnReturn();
    const state = this.#state;
    const live = state.phase === "live";
    const availableHosts = visibleHosts(state);
    this.#facets.form.hidden = this.#listed;
    this.#navigation.hidden = this.#listed;
    this.#facets.update(availableHosts, visibleRepositories(state), live);
    const rows = this.#listedRows();
    this.#default = rows[0]?.row.workId;
    const merging = this.#section === "merge" ? this.#merging(rows) : undefined;
    this.#onPick(this.#default, merging && pickLabel(merging));
    this.#renderPager(live, rows.length);
    const orderDiffers = this.#orderDiffers();
    const key = JSON.stringify([
      state.phase,
      state.dataVersion,
      this.#selected,
      this.#pages.index,
      this.#page?.page,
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
