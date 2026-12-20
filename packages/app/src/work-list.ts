import type {
  ViewerRowUpdate,
  WorkListFilter,
  WorkListReply,
} from "@jig/protocol/contract";
import {
  button,
  h,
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
import {
  displayHost,
  KeysetPages,
  visibleHosts,
  visibleRepositories,
} from "./query.ts";
import {
  approvalSummary,
  progress,
  pullFacts,
  reasonText,
  recordId,
  recordTitle,
  statusBadges,
} from "./record-presentation.ts";
import { icon } from "./icons.ts";
import { age } from "./health-model.ts";
import { relayHref } from "./routes.ts";
import { tableHead, tableRow } from "./work-table.ts";

type ListPage = WorkListReply["payload"];
const queueReadiness = ["ready", "checking", "blocked"] as const;
type Roster = ReadonlyMap<string, ViewerRowUpdate>;
type ListedRow = {
  row: ViewerRowUpdate;
  committed: boolean;
  status: MergeStatus;
};

/** A pull request in the Merge queue. */
function rowCard(
  row: ViewerRowUpdate,
  state: LiveState,
  hosts: ReadonlyMap<string, string>,
  selected: string | undefined,
  committed: boolean,
): HTMLLIElement {
  const title = recordTitle(row, relayHref("merge", row.workId));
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
    displayHost(row, hosts),
    h("div", "muted", timestamp(row.updatedAtMs)),
  );
  const facts = h(
    "div",
    "row-facts",
    statusBadges(row, state.now),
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
  return h(
    "li",
    `work-row merge-row${row.workId === selected ? " selected" : ""}`,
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
  #default: string | undefined;
  /** The page shows the first item's details until a person picks another. */
  #opensFirst = false;
  #renderKey = "";
  #needsRefresh = true;
  /** The page answers an earlier question. It stays until the next answer, so
   * the list does not jump while a person types. */
  #outdated = false;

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
        this.#outdated = true;
        this.#needsRefresh = true;
        this.#pages.reset();
        this.#request(true);
      },
      section === "merge" ? queueReadiness : undefined,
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
        this.#signal = undefined;
        // The rows of a later page may be gone by now.
        if (!page.items.length && this.#pages.index > 1) {
          this.#pages.back();
          this.#request(preserve);
          return;
        }
        this.#page = page;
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
    if (this.#section === "merge" && status === undefined) {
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
      return this.#section === "merge"
        ? "No pull requests match."
        : "No matching work.";
    }
    return this.#state.view
      ? "Work results unavailable."
      : "Waiting for the Hub feed.";
  }

  #renderRows(rows: ListedRow[], hosts: ReadonlyMap<string, string>): void {
    this.#list.setAttribute("aria-busy", String(!!this.#signal));
    if (rows.length === 0) {
      const empty = notice(this.#emptyMessage());
      if (this.#page && this.#query !== initialQuery) {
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
      };
      const table = h(
        "ul",
        "work-rows work-table",
        ...rows.map(({ row }) => tableRow(row, context)),
      );
      table.setAttribute("aria-label", "Work");
      replaceWithFocus(this.#list, ...groups, tableHead(), table);
      return;
    }
    const items = (group: ListedRow[]) =>
      h(
        "ul",
        "work-rows",
        ...group.map(({ row, committed }) =>
          rowCard(row, this.#state, hosts, this.#selected, committed),
        ),
      );
    for (const [status, title] of [
      ["ready", "Ready to merge"],
      ["checking", "Checking"],
      ["blocked", "Waiting"],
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
    this.#facets.form.hidden = this.#listed;
    this.#navigation.hidden = this.#listed;
    this.#facets.update(availableHosts, visibleRepositories(state), live);
    const rows = this.#listedRows();
    const first =
      this.#section === "merge"
        ? (rows.find(({ status }) => status === "ready") ?? rows[0])
        : rows[0];
    this.#default = first?.row.workId;
    this.#onDefault(this.#default);
    this.#renderPager(live, rows.length);
    const key = JSON.stringify([
      state.phase,
      state.dataVersion,
      this.#selected,
      this.#pages.index,
      this.#page?.page,
      this.#message,
      !!this.#signal,
      rows.map(({ row, status }) => [
        row.workId,
        row.evidenceRevision,
        status,
        (currentApproval(row)?.expiresAtMs ?? 0) > state.now,
        // An open page must not go on saying that this was a minute ago.
        this.#section === "work" && age(row.updatedAtMs, state.now),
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
