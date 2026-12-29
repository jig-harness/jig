// Scope: the Queue page: what waits to be picked up, and a local preview of
// another order. The preview is this browser's alone and changes no pickup.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import {
  button,
  choice,
  h,
  link,
  nameMenu,
  replaceWithFocus,
  setChoices,
} from "./dom.ts";
import { age } from "./health-model.ts";
import { icon } from "./icons.ts";
import type { LiveState } from "./live-viewer.ts";
import {
  inFacet,
  labelUnknown,
  moved,
  previewed,
  type QueueFacet,
  queueFacets,
  type QueueItem,
  queueItems,
  queueList,
  type QueueOrder,
  queueOrders,
} from "./queue.ts";
import { hasFleetAccess, visibleHosts } from "./query.ts";
import { lanePaused } from "./priority-words.ts";
import { priorityName, recordId } from "./record-presentation.ts";
import { repoName } from "./repo.ts";
import { EVERYTHING, type ListChoice } from "./repo-picker.ts";
import { relayHref } from "./routes.ts";

/** A longer list is cut, and says so: the page has a search to find the rest. */
const SHOWN_MAX = 200;

function priorityTag({ priority }: ViewerRowUpdate): HTMLElement | undefined {
  const [, label] = priorityName(priority) ?? [];
  return label
    ? h(
        "span",
        `rq-priority record-priority ${label.toLowerCase()}`,
        label,
        h("span", "sr-only", " priority"),
      )
    : undefined;
}

function dependency({ row, needs }: QueueItem): HTMLElement {
  if (needs?.length) {
    const [first = "", ...others] = needs;
    const more = others.length ? ` +${others.length}` : "";
    return h(
      "span",
      "rq-dep checking-text",
      icon("branch", 14),
      `Needs ${first.replace(/^(?=\d+$)/, "#")}${more}`,
    );
  }
  return h(
    "span",
    "rq-dep",
    needs === undefined
      ? "Deps unknown"
      : row.blockedBy?.length
        ? "Dependencies closed"
        : "No dependencies",
  );
}

/** Where a queued issue stands without naming a machine. */
function queueStanding({
  state,
  blockerKinds,
  pausedLane,
}: ViewerRowUpdate): string {
  if (state === "running") return "Running";
  if (state === "queued") return "Offered";
  if (pausedLane && state !== "stopped" && !blockerKinds?.includes("stopped"))
    return "Held";
  return "Waiting";
}

/** What else the Hub says of its pickup. */
function standing({ state, blockerKinds, pausedLane }: ViewerRowUpdate) {
  if (state === "stopped" || blockerKinds?.includes("stopped"))
    return "Stopped";
  if (blockerKinds?.includes("hold")) return "On hold";
  if (pausedLane) return lanePaused(pausedLane);
  return state === "blocked" ? "Blocked" : undefined;
}

function dispatch(
  row: ViewerRowUpdate,
  hosts: ReadonlyMap<string, string>,
  showHost: boolean,
): HTMLElement {
  const host = showHost && row.hostId ? hosts.get(row.hostId) : undefined;
  const said = standing(row);
  const status = queueStanding(row);
  // Beside a host's name the word that it is offered again has its own line.
  const offered = host !== undefined && row.state === "queued";
  return h(
    "span",
    "rq-host",
    status === "Held" ? status : (host ?? status),
    said !== undefined
      ? h("small", "checking-text", said)
      : offered && h("small", "", "Offered"),
    status === "Held" && host !== undefined && h("small", "", host),
  );
}

/** By issue, since the feed may move the lines while one is held. */
interface Drag {
  readonly id: string;
  over: number;
}

export class QueueView {
  readonly root: HTMLElement;
  /** Stands beside the page's title. */
  readonly action = button("", "button");
  readonly #tools: HTMLElement;
  readonly #note: HTMLElement;
  readonly #facets = h("div", "rq-facets");
  readonly #find = h("input");
  readonly #repo = h("select");
  readonly #order = h("select");
  readonly #said = h("p", "sr-only");
  readonly #gap = h("p", "checking-text rq-gap");
  readonly #list = h("div", "rq-grid");
  readonly #workingSet: ListChoice;
  #state: LiveState;
  #facet: QueueFacet = "All";
  /** The work IDs in the order a person tries out. */
  #preview: readonly string[] | undefined;
  #drag: Drag | undefined;
  #key = "";

  constructor(state: LiveState, workingSet = EVERYTHING) {
    this.#workingSet = workingSet;
    this.#state = state;
    this.#find.type = "search";
    this.#find.maxLength = 128;
    this.#find.placeholder = "Title or issue number";
    this.#find.setAttribute("aria-label", "Search queue");
    nameMenu(this.#repo, "Repository");
    nameMenu(this.#order, "Sort queue by");
    this.#order.append(...queueOrders.map((order) => choice(order)));
    this.#facets.setAttribute("role", "group");
    this.#facets.setAttribute("aria-label", "Show");
    this.#list.tabIndex = -1;
    this.#said.setAttribute("role", "status");
    this.#tools = h(
      "div",
      "rq-tools",
      this.#facets,
      h("label", "query-find", icon("search", 16), this.#find),
      this.#repo,
      this.#order,
    );
    const reset = button("");
    reset.append(icon("reset", 15), "Reset");
    reset.addEventListener("click", () => {
      this.#start();
      this.#say("Preview reset");
    });
    this.#note = h(
      "div",
      "rq-notice",
      h(
        "div",
        "",
        h("strong", "", "Local preview"),
        h(
          "p",
          "",
          "Drag a handle or use the arrows. Pickup order stays unchanged. Exiting discards your changes.",
        ),
      ),
      reset,
    );
    this.root = h(
      "section",
      "rq",
      this.#tools,
      this.#note,
      this.#said,
      this.#gap,
      this.#list,
    );
    this.action.addEventListener("click", () => {
      if (this.#preview) this.#preview = undefined;
      else this.#start();
      this.#say("");
    });
    this.#find.addEventListener("input", () => this.#render());
    for (const menu of [this.#repo, this.#order])
      menu.addEventListener("change", () => this.#render());
    this.#list.addEventListener("dragstart", (event) => this.#lift(event));
    this.#list.addEventListener("dragover", (event) => this.#hover(event));
    this.#list.addEventListener("drop", (event) => this.#drop(event));
    this.#list.addEventListener("dragend", () => this.#release());
    this.#render();
  }

  update(state: LiveState): void {
    this.#state = state;
    this.#render();
  }

  #say(text: string): void {
    this.#said.textContent = text;
    this.#render();
  }

  #query() {
    return {
      text: this.#find.value,
      repo: this.#repo.value,
      order: this.#order.value as QueueOrder,
    };
  }

  #items(): QueueItem[] {
    const ws = this.#workingSet;
    if (!ws.isKnown) return [];
    return queueItems(this.#state).filter(({ row }) => ws.includes(row.repoId));
  }

  /** The list a person sees before a preview, which the preview starts from. */
  #chosen(items = queueList(this.#items(), this.#query())) {
    return items.filter(inFacet[this.#facet]);
  }

  #start(): void {
    this.#preview = this.#chosen().map(({ row }) => row.workId);
  }

  #shown(): QueueItem[] {
    if (!this.#preview) return this.#chosen();
    const kept = previewed(this.#chosen(), this.#preview);
    this.#preview = kept.map(({ row }) => row.workId);
    return kept;
  }

  #move(from: number, to: number): void {
    const order = this.#preview;
    const id = order?.[from];
    if (!order || !id || to < 0 || to >= order.length || from === to) return;
    this.#preview = moved(order, from, to);
    const row = this.#state.view?.rows.get(id);
    this.#say(
      `${row ? recordId(row) : "The issue"} moved to position ${to + 1} of ${order.length}`,
    );
  }

  #lines(): HTMLElement[] {
    return [...this.#list.querySelectorAll<HTMLElement>(".work-row")];
  }

  #indexAt(event: Event): number {
    return this.#lines().findIndex((line) =>
      line.contains(event.target as Node | null),
    );
  }

  #lift(event: DragEvent): void {
    const from = this.#indexAt(event);
    const id = this.#preview?.[from];
    if (!id) return;
    this.#drag = { id, over: from };
    event.dataTransfer?.setData("text/plain", id);
    if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
  }

  #hover(event: DragEvent): void {
    if (!this.#drag) return;
    event.preventDefault();
    const over = this.#indexAt(event);
    if (over === this.#drag.over) return;
    this.#drag.over = over;
    for (const [index, line] of this.#lines().entries())
      line.classList.toggle("over", index === over);
  }

  #drop(event: DragEvent): void {
    if (!this.#drag) return;
    event.preventDefault();
    const { id } = this.#drag;
    const target = this.#preview?.[this.#indexAt(event)];
    this.#release();
    const order = this.#preview ?? [];
    if (target) this.#move(order.indexOf(id), order.indexOf(target));
  }

  #release(): void {
    this.#drag = undefined;
    this.#key = "";
    this.#render();
  }

  #render(): void {
    // A list painted again would end the drag.
    if (this.#drag) return;
    const all = this.#items();
    this.#renderMenus(all);
    const found = queueList(all, this.#query());
    this.#renderFacets(found);
    const shown = this.#shown();
    this.#renderFrame(shown.length, all.length);
    const { now, dataVersion, phase } = this.#state;
    const key = JSON.stringify([
      dataVersion,
      phase,
      this.#workingSet.version,
      this.#workingSet.isKnown,
      this.#preview,
      shown.map(({ row, needs }) => [
        row.workId,
        row.evidenceRevision,
        needs,
        age(row.updatedAtMs, now),
      ]),
      all.length,
    ]);
    if (key === this.#key) return;
    this.#key = key;
    this.#renderList(shown, all.length);
  }

  #renderMenus(all: readonly QueueItem[]): void {
    const repos = [...new Set(all.map(({ row }) => row.repoId))].sort((a, b) =>
      a.localeCompare(b),
    );
    const key = repos.join(" ");
    if (this.#repo.dataset.key !== key) {
      const { value } = this.#repo;
      this.#repo.dataset.key = key;
      setChoices(this.#repo, [
        choice("", "All repos"),
        ...repos.map((repo) => choice(repo)),
      ]);
      this.#repo.value = repos.includes(value) ? value : "";
    }
    this.#repo.hidden = this.#workingSet.isServed || repos.length < 2;
    // Nobody can read an order by a rank that nothing has.
    const ranked = all.some(({ row }) => priorityName(row.priority));
    const [first] = this.#order.options;
    const name = ranked ? queueOrders[0] : "Default order";
    if (first && first.textContent !== name) first.textContent = name;
  }

  #renderFacets(found: readonly QueueItem[]): void {
    const buttons = queueFacets.map((name) => {
      const node = button("", "");
      node.append(`${name} `, h("b", "", found.filter(inFacet[name]).length));
      node.dataset.focus = `facet-${name}`;
      node.setAttribute("aria-pressed", String(name === this.#facet));
      node.addEventListener("click", () => {
        this.#facet = name;
        this.#render();
      });
      return node;
    });
    if (
      this.#facets.innerHTML !== buttons.map((node) => node.outerHTML).join("")
    )
      replaceWithFocus(this.#facets, ...buttons);
  }

  #renderFrame(count: number, total: number): void {
    const preview = this.#preview !== undefined;
    this.#tools.hidden = preview || !total;
    this.#note.hidden = !preview;
    this.action.disabled = count < 2 && !preview;
    const text = preview ? "Exit preview" : "Preview order";
    if (this.action.textContent !== text)
      this.action.replaceChildren(icon("sort", 16), text);
    const gap = labelUnknown(this.#state)
      ? "GitHub issues are left out. Jig does not tell you which label queues them."
      : "";
    this.#gap.hidden = !gap;
    if (this.#gap.textContent !== gap) this.#gap.textContent = gap;
  }

  #renderList(shown: readonly QueueItem[], total: number): void {
    this.#list.classList.toggle("preview", this.#preview !== undefined);
    if (!shown.length) {
      replaceWithFocus(this.#list, this.#empty(total));
      return;
    }
    const hosts = new Map(
      visibleHosts(this.#state).map((host) => [host.hostId, host.displayName]),
    );
    const preview = this.#preview !== undefined;
    const head = h(
      "div",
      "rq-line rq-head eyebrow",
      ...[
        ...(preview ? ["Pos."] : []),
        "Issue",
        "Dependencies",
        "Dispatch",
        "Last update",
        ...(preview ? ["Move"] : []),
      ].map((name) => h("span", "", name)),
    );
    head.setAttribute("aria-hidden", "true");
    // A preview orders all of them, so it shows all of them.
    const cut = preview ? shown.length : SHOWN_MAX;
    const lines = h(
      "ol",
      "",
      ...shown
        .slice(0, cut)
        .map((item, index) => this.#line(item, index, shown.length, hosts)),
    );
    lines.setAttribute("aria-label", "Queued issues");
    replaceWithFocus(
      this.#list,
      head,
      lines,
      ...(shown.length > cut
        ? [
            h(
              "p",
              "rq-more muted",
              `The first ${SHOWN_MAX} of ${shown.length} are shown. Search for the others.`,
            ),
          ]
        : []),
    );
  }

  #line(
    item: QueueItem,
    index: number,
    count: number,
    hosts: ReadonlyMap<string, string>,
  ): HTMLLIElement {
    const { row } = item;
    const title = link(
      row.title ?? recordId(row),
      relayHref("work", row.workId),
      "record-title",
    );
    title.dataset.focus = row.workId;
    const line = h(
      "li",
      "rq-line work-row",
      h(
        "div",
        "rq-issue",
        repoName(row.repoId, true, this.#state.view?.repoIcons),
        " ",
        h("code", "", recordId(row)),
        priorityTag(row),
        h("h3", "", title),
      ),
      dependency(item),
      dispatch(row, hosts, hasFleetAccess(this.#state)),
      h(
        "span",
        "rq-age",
        h("span", "column-word", "Last update "),
        age(row.updatedAtMs, this.#state.now),
      ),
    );
    if (this.#preview) {
      const grip = h("span", "rq-grip", icon("grip", 18), String(index + 1));
      grip.draggable = true;
      line.prepend(grip);
      line.append(this.#moves(row, index, count));
    }
    return line;
  }

  #moves(row: ViewerRowUpdate, index: number, count: number): HTMLElement {
    return h(
      "div",
      "rq-actions",
      ...([-1, 1] as const).map((step) => {
        const node = button("", "");
        node.append(icon(step < 0 ? "up" : "below", 17));
        node.dataset.focus = `${step < 0 ? "up" : "down"} ${row.workId}`;
        node.setAttribute(
          "aria-label",
          `Move ${recordId(row)} ${step < 0 ? "up" : "down"}`,
        );
        // It keeps the focus at either end, so it stays a button to press.
        node.setAttribute(
          "aria-disabled",
          String(index + step < 0 || index + step >= count),
        );
        node.addEventListener("click", () => this.#move(index, index + step));
        return node;
      }),
    );
  }

  #empty(total: number): HTMLElement {
    const { view } = this.#state;
    if (total) {
      const clear = button("Clear filters");
      clear.dataset.focus = "clear";
      clear.addEventListener("click", () => {
        this.#find.value = "";
        this.#repo.value = "";
        this.#facet = "All";
        this.#render();
      });
      return h("div", "rq-empty", h("h3", "", "No matching issues"), clear);
    }
    const text =
      !view || !this.#workingSet.isKnown
        ? "Waiting for Jig."
        : labelUnknown(this.#state)
          ? "Unknown"
          : (this.#workingSet.emptyText ?? "Nothing is queued");
    return h("div", "rq-empty", h("h3", "", text));
  }
}
