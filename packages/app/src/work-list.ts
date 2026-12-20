import type {
  ViewerRowUpdate,
  WorkListFilter,
  WorkListReply,
} from "@jig/protocol/contract";
import {
  button,
  h,
  link,
  notice,
  replaceWithFocus,
  sourceLink,
  timestamp,
} from "./dom.ts";
import { initialQuery, type ListQuery, makeFacets } from "./facets.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import {
  currentApproval,
  type MergeStatus,
  mergeStatus,
} from "./merge-evidence.ts";
import { diagnostic, ViewerError } from "./protocol.ts";
import { displayHost, KeysetPages, openRows, visibleHosts } from "./query.ts";
import {
  approvalSummary,
  progress,
  pullFacts,
  reasonText,
  recordId,
  recordTitle,
  statusBadges,
} from "./record-presentation.ts";
import { dispatchFault } from "./personal-write.ts";
import { relayHref } from "./routes.ts";
import { isDispatchable } from "./work-actions.ts";

type ListPage = Pick<WorkListReply["payload"], "items" | "page">;
const queueReadiness = ["ready", "checking"] as const;
type Roster = ReadonlyMap<string, ViewerRowUpdate>;
type ListedRow = {
  row: ViewerRowUpdate;
  committed: boolean;
  status: MergeStatus;
};

/** Opens the confirmation beside the record, or says why dispatch is off. */
function dispatchControl(row: ViewerRowUpdate, state: LiveState): HTMLElement {
  const fault =
    state.phase === "live"
      ? dispatchFault(row, state)
      : "Wait for a live connection to the Hub.";
  if (fault) {
    const off = button("Dispatch", "button subtle");
    off.disabled = true;
    return h("div", "row-action", off, h("span", "muted", fault));
  }
  const open = link("Dispatch", relayHref("work", row.workId), "button");
  open.dataset.focus = `dispatch-${row.workId}`;
  return h("div", "row-action", open);
}

function rowCard(
  row: ViewerRowUpdate,
  state: LiveState,
  hosts: ReadonlyMap<string, string>,
  section: "work" | "merge",
  selected: string | undefined,
  committed: boolean,
): HTMLLIElement {
  const listed = state.view?.listed !== undefined;
  const title = recordTitle(row, relayHref(section, row.workId));
  if (selected === row.workId) title.setAttribute("aria-current", "true");
  const identity = h(
    "div",
    "record-identity",
    h("span", "mono", row.repoId),
    h("span", "mono", sourceLink(recordId(row), row.url)),
  );
  const host = h(
    "div",
    "row-host",
    // Most listed work has no host yet, which is nothing to point out.
    listed && row.hostId == null ? undefined : displayHost(row, hosts),
    h("div", "muted", timestamp(row.updatedAtMs)),
  );
  const facts = h(
    "div",
    "row-facts",
    statusBadges(row, state.now, listed),
    approvalSummary(row, state, committed),
    pullFacts(row),
  );
  const main = h(
    "div",
    "row-main",
    identity,
    title,
    progress(row),
    row.reason && reasonText(row.reason),
  );
  if (row.epicId) {
    const epic = h("a", "epic-link", "Epic progress");
    epic.href = relayHref("epic", undefined, row.epicId);
    epic.dataset.focus = `epic-${row.workId}`;
    main.append(epic);
  }
  // The plain list does not say what a dispatch must check first.
  if (section === "work" && committed && !listed && isDispatchable(row))
    main.append(dispatchControl(row, state));
  return h(
    "li",
    `work-row${row.workId === selected ? " selected" : ""}`,
    main,
    facts,
    host,
  );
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
  readonly #onDefault: (id: string | undefined) => void;
  #query: ListQuery = initialQuery;
  #page: ListPage | undefined;
  #state: LiveState;
  #signal: AbortController | undefined;
  #message: string | undefined;
  #selection: string | undefined;
  #renderKey = "";
  #needsRefresh = true;

  constructor(
    viewer: LiveViewer,
    section: "work" | "merge",
    onDefault: (id: string | undefined) => void,
  ) {
    this.#viewer = viewer;
    this.#section = section;
    this.#state = viewer.state;
    this.#onDefault = onDefault;
    this.#facets = makeFacets(
      (query) => {
        this.#query = query;
        this.#page = undefined;
        this.#pages.reset();
        this.#request();
      },
      section === "merge" ? queueReadiness : undefined,
    );
    this.#list = h("div", "results-panel");
    this.#list.tabIndex = -1;
    this.#summary.setAttribute("role", "status");
    this.#navigation = h(
      "nav",
      "pagination",
      this.#back,
      this.#summary,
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
      this.#pages.back();
      this.#request();
    });
    this.#next.addEventListener("click", () => {
      const cursor = this.#page?.page.nextCursor;
      if (!cursor) return;
      if (!this.#pages.next(cursor)) this.#pages.reset();
      this.#request();
    });
    if (this.#state.phase === "live") this.#request();
    else this.#render();
  }

  readonly update = (state: LiveState, selection: string | undefined): void => {
    const rowsChanged = state.view?.rows !== this.#state.view?.rows;
    if (state.scopeEpoch !== this.#state.scopeEpoch) {
      this.#page = undefined;
      this.#pages.reset();
      this.#message = undefined;
      this.#needsRefresh = true;
    }
    this.#needsRefresh ||= rowsChanged;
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

  dispose(): void {
    this.#signal?.abort();
    this.#signal = undefined;
  }

  /** A Hub without feeds has one page and no filters: the rows already here. */
  get #listed(): boolean {
    return this.#state.view?.listed !== undefined;
  }

  /** One page of the feed's rows, where the Hub gives no filtered list. */
  #ownPage(): ListPage {
    const { rows, streamSeq = 0 } = this.#state.view ?? {};
    const found = openRows(rows?.values() ?? [], (row) => {
      if (this.#section === "work") return true;
      const status = mergeStatus(row, this.#state.now);
      return status === "ready" || status === "checking";
    });
    const { limit } = this.#query;
    const start = Number(this.#pages.cursor ?? 0);
    const end = start + limit;
    const hasMore = found.length > end;
    return {
      items: found.slice(start, end),
      page: {
        limit,
        hasMore,
        nextCursor: hasMore ? String(end) : null,
        watermarkRevision: streamSeq,
        totalEstimate: found.length,
      },
    };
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
    this.#message = undefined;
    if (!this.#viewer.filters) {
      this.#page = this.#ownPage();
      while (!this.#page.items.length && this.#pages.index > 1) {
        this.#pages.back();
        this.#page = this.#ownPage();
      }
      this.#render();
      return;
    }
    const controller = new AbortController();
    this.#signal = controller;
    const filter: WorkListFilter =
      this.#section === "merge" && !this.#query.filter.mergeReadiness
        ? {
            ...this.#query.filter,
            mergeReadiness: [...queueReadiness],
          }
        : this.#query.filter;
    const cursor = this.#pages.cursor;
    if (!preserve) this.#page = undefined;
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
        this.#page = page;
        this.#signal = undefined;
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
        if (!this.#viewer.filters) {
          this.#pages.reset();
          this.#request();
          return;
        }
        this.#message = diagnostic(error, "Work results unavailable.");
        this.#render();
      });
  }

  #defaultPage(): boolean {
    return this.#query === initialQuery && this.#pages.index === 1;
  }

  #listedRow(result: ViewerRowUpdate, roster: Roster): ListedRow | undefined {
    const current = roster.get(result.workId);
    const recentlyClosed =
      result.closedAtMs != null ||
      result.state === "closed" ||
      result.state === "merged" ||
      result.workflowState === "done" ||
      result.workflowState === "cancelled";
    // The scoped list decides membership; the committed roster only supplies
    // the row whose evidence an action can use. A closed result outside the
    // roster stays hidden until the query asks for recently done work.
    if (!current && recentlyClosed && !this.#query.filter.includeRecentlyDone)
      return undefined;
    const row = current ?? result;
    const status = mergeStatus(row, this.#state.now);
    if (
      this.#section === "merge" &&
      status !== "ready" &&
      status !== "checking"
    ) {
      return undefined;
    }
    return { row, committed: current !== undefined, status };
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
        rows.push({ row, committed: true, status: "checking" });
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

  #renderPager(live: boolean): void {
    const index = this.#pages.index;
    const estimating = !!this.#signal;
    this.#back.disabled = !live || index <= 1 || estimating;
    this.#next.disabled = !live || !this.#page?.page.hasMore || estimating;
    const estimate = this.#page?.page.totalEstimate;
    let summary = `Page ${index}`;
    if (estimating) summary += " · Updating";
    else if (estimate != null) summary += ` · About ${estimate} matches`;
    if (this.#summary.textContent !== summary)
      this.#summary.textContent = summary;
  }

  #emptyMessage(): string {
    if (this.#message) return this.#message;
    if (this.#signal) return "Loading work…";
    if (this.#listed || (!this.#viewer.filters && this.#section === "work"))
      return "No open work in your repositories.";
    if (this.#page) {
      return this.#section === "merge"
        ? "No ready or checking pull requests match."
        : "No matching work.";
    }
    return this.#state.view
      ? "Work results unavailable."
      : "Waiting for the Hub feed.";
  }

  #renderRows(rows: ListedRow[], hosts: ReadonlyMap<string, string>): void {
    this.#list.setAttribute("aria-busy", String(!!this.#signal));
    if (rows.length === 0) {
      replaceWithFocus(this.#list, notice(this.#emptyMessage()));
      return;
    }
    const groups = this.#message ? [notice(this.#message)] : [];
    const items = (group: ListedRow[]) =>
      h(
        "ul",
        "work-rows",
        ...group.map(({ row, committed }) =>
          rowCard(
            row,
            this.#state,
            hosts,
            this.#section,
            this.#selection,
            committed,
          ),
        ),
      );
    if (this.#section === "work") {
      replaceWithFocus(this.#list, ...groups, items(rows));
      return;
    }
    for (const [status, title] of [
      ["ready", "Ready to merge"],
      ["checking", "Checking"],
    ] as const) {
      const matching = rows.filter((entry) => entry.status === status);
      if (matching.length) {
        groups.push(
          h("section", "merge-group", h("h2", "", title), items(matching)),
        );
      }
    }
    replaceWithFocus(this.#list, ...groups);
  }

  #render(): void {
    const state = this.#state;
    const live = state.phase === "live";
    const availableHosts = visibleHosts(state);
    const own = !this.#viewer.filters;
    this.#facets.form.hidden = this.#listed || own;
    this.#navigation.hidden =
      this.#listed ||
      (own && this.#pages.index === 1 && !this.#page?.page.hasMore);
    this.#facets.update(availableHosts, live);
    const rows = this.#listedRows();
    if (this.#section === "merge") {
      this.#onDefault(
        rows.find(({ status }) => status === "ready")?.row.workId ??
          rows[0]?.row.workId,
      );
    }
    this.#renderPager(live);
    const key = JSON.stringify([
      state.phase,
      state.dataVersion,
      this.#selection,
      this.#pages.index,
      this.#page?.page,
      this.#message,
      !!this.#signal,
      rows.map(({ row, status }) => [
        row.workId,
        row.evidenceRevision,
        status,
        (currentApproval(row)?.expiresAtMs ?? 0) > state.now,
      ]),
    ]);
    if (key === this.#renderKey) return;
    this.#renderKey = key;
    const hosts = new Map(
      availableHosts.map((host) => [host.hostId, host.displayName]),
    );
    this.#renderRows(rows, hosts);
  }
}
