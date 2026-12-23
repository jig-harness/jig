import type {
  PageInfo,
  ViewerRowUpdate,
  WorkListFilter,
} from "@jig/protocol/contract";
import {
  button,
  choice,
  h,
  link,
  notice,
  replaceWithFocus,
  svg,
  timestamp,
  words,
} from "./dom.ts";
import {
  epicGraph,
  type EpicDependency,
  type EpicIssue,
  issueIdentity,
} from "./epic-graph.ts";
import { initialQuery, type ListQuery, makeFacets } from "./facets.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import {
  completeFeed,
  feedAfter,
  markWorkConfirmed,
  PendingWorkRead,
  type Positioned,
  type ReadPosition,
  viewRow,
  workReadReady,
} from "./open-view.ts";
import { onDemandReadDue } from "./viewer-rules.ts";
import { type CommittedView, rowChangesSince } from "./viewer-state.ts";
import { mergeStatus } from "./merge-evidence.ts";
import { diagnostic, ViewerError } from "./protocol.ts";
import {
  recentDays,
  visibleHosts,
  visibleRepositories,
  workflowStates,
} from "./query.ts";
import {
  pullFacts,
  recordId,
  recordTitle,
  statusBadges,
} from "./record-presentation.ts";
import { repoName } from "./repo.ts";
import { relayHref } from "./routes.ts";
import { stable } from "./stable.ts";
import { sameWorkFilter } from "./work-page-changes.ts";

function diagram(
  layers: readonly EpicIssue[][],
  edges: readonly EpicDependency[],
): HTMLElement {
  const row = 56;
  const column = 188;
  const width = Math.max(1, layers.length) * column;
  const height = Math.max(1, ...layers.map((layer) => layer.length)) * row;
  const canvas = svg("svg", {
    width,
    height,
    viewBox: `0 0 ${width} ${height}`,
    "aria-hidden": "true",
  });
  const coordinates = new Map<
    string,
    { x: number; y: number; issue: EpicIssue }
  >();
  layers.forEach((layer, x) => {
    layer.forEach((issue, y) => {
      coordinates.set(issue.id, {
        x: x * column + 12,
        y: y * row + 9,
        issue,
      });
    });
  });
  for (const { from, to } of edges) {
    const start = coordinates.get(from.id);
    const end = coordinates.get(to.id);
    if (!start || !end) continue;
    const x = start.x + 146;
    const y = start.y + 19;
    const mid = (x + end.x) / 2;
    const ty = end.y + 19;
    canvas.append(
      svg("path", {
        d: `M${x} ${y} C${mid} ${y} ${mid} ${ty} ${end.x - 3} ${ty} m-6 -4 l6 4 -6 4`,
        class: "graph-edge",
      }),
    );
  }
  for (const { x, y, issue } of coordinates.values()) {
    const label = svg("text", { x: x + 12, y: y + 24 });
    label.textContent =
      issue.issueKey.length > 19
        ? `${issue.issueKey.slice(0, 18)}…`
        : issue.issueKey;
    const title = svg("title", {});
    title.textContent = issue.title ?? issue.issueKey;
    const node = svg("g", { class: `graph-node ${issue.workflowState ?? ""}` });
    node.append(
      title,
      svg("rect", { x, y, width: 146, height: 38, rx: 7 }),
      label,
    );
    canvas.append(node);
  }
  return h("div", "graph-viewport", canvas);
}

function issueLink(issue: EpicIssue, epicId: string): HTMLAnchorElement {
  const anchor = link(
    issue.issueKey,
    relayHref("epic", issue.workId, epicId),
    "source-link",
  );
  anchor.dataset.focus = issue.id;
  return anchor;
}

function progressCounts(issues: readonly EpicIssue[]): HTMLElement {
  const counts = h("dl", "epic-counts");
  for (const state of [...workflowStates, "unknown"] as const) {
    const count = issues.filter(
      (issue) => (issue.workflowState ?? "unknown") === state,
    ).length;
    counts.append(h("div", "", h("dt", "", words(state)), h("dd", "", count)));
  }
  return counts;
}

function issueDependencies(
  issue: EpicIssue,
  epicId: string,
  graph: ReturnType<typeof epicGraph>,
  dependencies: readonly EpicIssue[],
): HTMLLIElement {
  const item = h(
    "li",
    "",
    issueLink(issue, epicId),
    issue.title && h("span", "", issue.title),
    h("span", "tag", words(issue.workflowState ?? "unknown")),
    issue.closedAtMs != null &&
      h("span", "muted", "Closed ", timestamp(issue.closedAtMs)),
  );
  if (issue.parentIssueId != null) {
    const parent = graph.issues.get(
      issueIdentity({ ...issue.ref, issueId: issue.parentIssueId }),
    );
    if (parent)
      item.append(h("p", "muted", "Child of ", issueLink(parent, epicId)));
  }
  if (dependencies.length) {
    const required = h("p", "dependency-links", "Requires ");
    dependencies.forEach((prerequisite, index) => {
      if (index) required.append(", ");
      required.append(issueLink(prerequisite, epicId));
    });
    item.append(required);
  }
  if (graph.unresolved.has(issue.id))
    item.append(h("p", "checking-text", "Dependency unresolved"));
  return item;
}

function progress(
  rows: readonly ViewerRowUpdate[],
  epicId: string,
): HTMLElement {
  const graph = epicGraph(rows, epicId);
  const issues = [...graph.issues.values()];
  const byChild = new Map<string, EpicIssue[]>();
  for (const { from, to } of graph.edges) {
    const required = byChild.get(to.id) ?? [];
    required.push(from);
    byChild.set(to.id, required);
  }
  return h(
    "section",
    "epic-graph",
    h("h2", "", "Issue progress"),
    progressCounts(issues),
    h("h2", "", "Dependencies"),
    graph.cyclic &&
      notice("A dependency cycle or a chain relying on it is unresolved."),
    graph.unknown > 0 && notice("Some issue references are unavailable."),
    graph.layers.length > 0 && diagram(graph.layers, graph.edges),
    issues.length
      ? h(
          "ul",
          "dependency-list",
          ...issues.map((issue) =>
            issueDependencies(
              issue,
              epicId,
              graph,
              byChild.get(issue.id) ?? [],
            ),
          ),
        )
      : notice("No matching issues with dependency data."),
  );
}

function epicIds(state: LiveState): string[] {
  const ids = new Set<string>();
  for (const row of state.view?.rows.values() ?? []) {
    if (row.epicId) ids.add(row.epicId);
    for (const issue of row.linkedIssues ?? [])
      if (issue.epicId) ids.add(issue.epicId);
  }
  return [...ids].sort((a, b) => a.localeCompare(b));
}

type EpicEntries = Map<string, Positioned<{ row: ViewerRowUpdate }>>;

export class EpicView {
  readonly root: HTMLElement;
  readonly #viewer: LiveViewer;
  readonly #id: string | undefined;
  readonly #data = h("div", "epic-results");
  readonly #load = button("Load more");
  readonly #epics = h("datalist");
  readonly #status = h("p", "list-summary");
  readonly #facets: ReturnType<typeof makeFacets>;
  #query: ListQuery = initialQuery;
  #state: LiveState;
  #signal: AbortController | undefined;
  #entries: EpicEntries = new Map();
  #confirmed: ReadPosition | undefined;
  #pendingRead: PendingWorkRead | undefined;
  #cursors = new Set<string>();
  #page: PageInfo | undefined;
  #message: string | undefined;
  #key = "";
  #idsKey = "";
  #needsRefresh = true;
  #requestedPages = 1;
  #askedAt = 0;

  constructor(viewer: LiveViewer, id?: string) {
    this.#viewer = viewer;
    this.#state = viewer.state;
    this.#id = id;
    this.#epics.id = "relay-epics";
    const field = h("input");
    field.name = "epicId";
    field.required = true;
    field.pattern = "[A-Za-z0-9._:\\/\\-]{1,128}";
    field.maxLength = 128;
    field.value = id ?? "";
    field.setAttribute("list", this.#epics.id);
    const open = button("Open epic", "button primary");
    open.type = "submit";
    const form = h(
      "form",
      "query-bar",
      h("label", "facet-field", "Epic ID", field),
      this.#epics,
      open,
    );
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const value = field.value.trim();
      if (value) location.hash = relayHref("epic", undefined, value);
    });
    this.#facets = makeFacets((query) => {
      this.#query = query;
      this.#reset();
      this.#request();
    });
    this.#status.setAttribute("role", "status");
    this.#data.tabIndex = -1;
    this.root = h(
      "section",
      "epic-column",
      form,
      id ? this.#facets.form : undefined,
      this.#data,
      h("div", "pagination", this.#status, this.#load),
    );
    this.#load.addEventListener("click", () =>
      this.#request(this.#page?.nextCursor ?? undefined),
    );
    if (workReadReady(this.#state)) this.#request();
    this.#render();
  }

  readonly updateEpic = (state: LiveState): void => {
    const before = completeFeed(this.#state);
    const after = completeFeed(state);
    if (state.scopeEpoch !== this.#state.scopeEpoch) this.#reset();
    if (after && after.rows !== before?.rows) {
      this.#pendingRead?.see(before, after);
      if (this.#page)
        this.#reconcile(this.#entries, this.#confirmed, before, after);
      if (!state.parallelWork) {
        this.#needsRefresh = true;
        this.dispose();
      }
    }
    this.#state = state;
    if (!workReadReady(state)) {
      this.#needsRefresh = true;
      this.#confirmed = undefined;
      this.dispose();
    } else if (
      !this.#signal &&
      (this.#needsRefresh || onDemandReadDue(state, this.#askedAt))
    ) {
      this.#request(undefined, this.#requestedPages);
    }
    this.#render();
  };

  #filter(): WorkListFilter {
    return {
      ...this.#query.filter,
      epicIds: this.#id ? [this.#id] : [],
      includeRecentlyDone: true,
    };
  }

  #reconcile(
    entries: EpicEntries,
    position: ReadPosition | undefined,
    before: CommittedView | undefined,
    after: CommittedView,
  ): void {
    const change = rowChangesSince(before, after);
    // A changed row can be patched for display while the hub confirms the
    // recently-done window, which also depends on storage facts.
    const { includeRecentlyDone: _recentlyDone, ...filter } = this.#filter();
    for (const [id, entry] of entries) {
      const row = after.rows.get(id);
      const withdrawn =
        change?.removed.has(id) || (!!before?.rows.has(id) && !row);
      const current = viewRow(
        entry.row,
        row,
        entry.readPosition,
        after,
        withdrawn,
      );
      if (current === entry.row) {
        // A replacement snapshot cannot say why it leaves a row out.
        this.#needsRefresh ||=
          !change && !row && this.#positionPassed(entry.readPosition, after);
        continue;
      }
      if (!current || !sameWorkFilter(filter, entry.row, current)) {
        entries.delete(id);
        this.#needsRefresh = true;
      } else {
        this.#needsRefresh ||= this.#changedAfterRead(entry, current, after);
        entries.set(id, { ...entry, row: current });
      }
    }
    const ids = change?.updated ?? after.rows.keys();
    this.#needsRefresh ||= this.#newChild(entries, ids, position, after);
  }

  #changedAfterRead(
    entry: Positioned<{ row: ViewerRowUpdate }>,
    row: ViewerRowUpdate,
    after: CommittedView,
  ): boolean {
    return (
      entry.readPosition?.serial !== after.readPosition?.serial &&
      stable(entry.row) !== stable(row)
    );
  }

  #positionPassed(
    position: ReadPosition | undefined,
    after: CommittedView,
  ): boolean {
    return (
      feedAfter(position, after) &&
      position?.serial !== after.readPosition?.serial
    );
  }

  #newChild(
    entries: EpicEntries,
    ids: Iterable<string>,
    position: ReadPosition | undefined,
    after: CommittedView,
  ): boolean {
    if (!this.#positionPassed(position, after)) return false;
    return Array.from(ids).some((id) => {
      if (entries.has(id)) return false;
      const row = after.rows.get(id);
      return (
        row &&
        (row.epicId === this.#id ||
          row.linkedIssues?.some(({ epicId }) => epicId === this.#id))
      );
    });
  }

  dispose(): void {
    this.#signal?.abort();
    this.#signal = undefined;
    this.#pendingRead = undefined;
  }

  #reset(): void {
    this.dispose();
    this.#entries.clear();
    this.#confirmed = undefined;
    this.#cursors.clear();
    this.#page = undefined;
    this.#message = undefined;
    this.#needsRefresh = true;
    this.#requestedPages = 1;
  }

  async #readPages(
    start: string | undefined,
    count: number,
    signal: AbortSignal,
  ) {
    const entries = new Map(start ? this.#entries : []);
    const starts = new Set(start ? this.#cursors : []);
    let cursor = start;
    let page: PageInfo | undefined;
    let position: ReadPosition | undefined;
    for (let index = 0; index < count; index += 1) {
      const response = await this.#viewer.list(
        {
          filter: this.#filter(),
          sort: this.#query.sort,
          limit: this.#query.limit,
          ...(cursor === undefined ? {} : { pageCursor: cursor }),
        },
        signal,
      );
      signal.throwIfAborted();
      if (cursor) starts.add(cursor);
      const next = response.page.nextCursor;
      if (next && starts.has(next)) throw new ViewerError("cursor-invalid");
      for (const row of response.items)
        entries.set(row.workId, { row, readPosition: response.readPosition });
      position ??= response.readPosition;
      page = response.page;
      if (next === null) break;
      cursor = next;
    }
    return { entries, starts, page, position };
  }

  #request(cursor?: string, count = 1): void {
    if (!this.#id || !workReadReady(this.#state)) return;
    this.#askedAt = this.#state.now;
    this.dispose();
    this.#needsRefresh = false;
    this.#requestedPages = cursor ? this.#cursors.size + 2 : count;
    const controller = new AbortController();
    this.#signal = controller;
    this.#message = undefined;
    this.#render();
    const before = completeFeed(this.#state);
    const pending = new PendingWorkRead();
    this.#pendingRead = pending;
    void this.#readPages(cursor, count, controller.signal)
      .then(({ entries, starts, page, position }) => {
        if (controller.signal.aborted) return;
        if (position && pending.missed(position)) {
          this.#request(undefined, count);
          return;
        }
        for (const [id, entry] of entries)
          if (entry.readPosition && pending.withdrew(id, entry.readPosition))
            entries.delete(id);
        const after = completeFeed(this.#state);
        this.#needsRefresh = false;
        this.#confirmed = cursor ? (this.#confirmed ?? position) : position;
        if (after) this.#reconcile(entries, this.#confirmed, before, after);
        this.#entries = entries;
        this.#cursors = starts;
        this.#page = page;
        this.#requestedPages = starts.size + 1;
        this.#signal = undefined;
        this.#pendingRead = undefined;
        this.#render();
        if (this.#needsRefresh) this.#request(undefined, this.#requestedPages);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        this.#signal = undefined;
        this.#pendingRead = undefined;
        if (
          (cursor || count > 1) &&
          error instanceof ViewerError &&
          error.code === "cursor-invalid"
        ) {
          this.#reset();
          this.#request();
          return;
        }
        this.#message = diagnostic(error, "Epic progress unavailable.");
        this.#render();
      });
  }

  #updateEpicOptions(): void {
    const ids = epicIds(this.#state);
    const key = JSON.stringify(ids);
    if (key === this.#idsKey) return;
    this.#idsKey = key;
    this.#epics.replaceChildren(...ids.map((id) => choice(id)));
  }

  #listingStatus(): string {
    if (this.#signal) return "Loading epic progress…";
    if (this.#page?.hasMore) return "Partial progress · More pages available";
    if (!this.#page) return "";
    return Object.keys(this.#query.filter).length > 0
      ? "Matching work only"
      : "All matching pages loaded";
  }

  #render(): void {
    const state = this.#state;
    const live = workReadReady(state);
    markWorkConfirmed(this.root, this.#confirmed, state);
    this.#facets.update(visibleHosts(state), visibleRepositories(state), live);
    this.#updateEpicOptions();
    this.#load.hidden = !this.#page?.hasMore;
    this.#load.disabled = !live || !!this.#signal;
    const id = this.#id;
    if (!id) {
      replaceWithFocus(
        this.#data,
        notice("Choose a visible epic or enter its ID."),
      );
      return;
    }
    this.#status.textContent = this.#listingStatus();
    const rows = [...this.#entries.values()].map(({ row }) => row);
    const key = JSON.stringify([
      rows.map((entry) => [
        entry.workId,
        entry.evidenceRevision,
        mergeStatus(entry, state.now),
      ]),
      this.#message,
      this.#signal !== undefined,
      !!this.#page,
      state.scopeEpoch,
      state.dataVersion,
    ]);
    if (key === this.#key) return;
    this.#key = key;
    this.#data.setAttribute("aria-busy", String(!!this.#signal));
    if (!rows.length) {
      replaceWithFocus(
        this.#data,
        notice(
          this.#message ??
            (this.#page ? "No matching epic work." : "Waiting for epic work."),
        ),
      );
      return;
    }
    const work = h(
      "ul",
      "epic-work",
      ...rows.map((row) =>
        h(
          "li",
          "",
          h(
            "p",
            "mono",
            repoName(row.repoId, true, state.view?.repoIcons),
            " · ",
            recordId(row),
          ),
          recordTitle(row, relayHref("epic", row.workId, id)),
          statusBadges(row, state.now),
          pullFacts(row),
        ),
      ),
    );
    replaceWithFocus(
      this.#data,
      h(
        "p",
        "notice",
        `Recently completed work is included for Jig’s retention window (default ${recentDays} days).`,
      ),
      progress(rows, id),
      h("h2", "", "Work in this epic"),
      work,
      ...(this.#message ? [notice(this.#message)] : []),
    );
  }
}
