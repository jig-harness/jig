import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { button, h, link } from "./dom.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { diagnostic } from "./protocol.ts";
import { lookupFilter, openRows, rowMatches } from "./query.ts";
import { recordId } from "./record-presentation.ts";
import { relayHref } from "./routes.ts";

/** As many results as one search shows. */
const LIMIT = 25;

export class SearchPalette {
  readonly root: HTMLDialogElement;
  readonly #openButton: HTMLButtonElement;
  readonly #viewer: LiveViewer;
  readonly #input = h("input", "palette-input");
  readonly #status = h("p", "muted");
  readonly #results = h("ul", "search-results");
  #prior: HTMLElement | undefined;
  #signal: AbortController | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(viewer: LiveViewer, trigger: HTMLButtonElement) {
    this.#viewer = viewer;
    this.#openButton = trigger;
    this.#input.type = "search";
    this.#input.maxLength = 128;
    this.#input.placeholder = "Title, issue, pull request or epic:ID";
    this.#input.setAttribute("aria-label", "Find work");
    const heading = h("h2", "", "Search work");
    heading.id = "relay-search-title";
    const close = button("Close", "button subtle");
    this.#status.setAttribute("role", "status");
    this.root = h(
      "dialog",
      "palette",
      h("div", "palette-top", heading, close),
      this.#input,
      this.#status,
      this.#results,
    );
    this.root.setAttribute("aria-labelledby", heading.id);
    trigger.addEventListener("click", () => this.open());
    close.addEventListener("click", () => this.root.close());
    this.root.addEventListener("click", (event) => {
      if (event.target === this.root) {
        const bounds = this.root.getBoundingClientRect();
        if (
          event.clientX < bounds.left ||
          event.clientX > bounds.right ||
          event.clientY < bounds.top ||
          event.clientY > bounds.bottom
        )
          this.root.close();
      }
    });
    this.root.addEventListener("close", () => {
      this.#cancel();
      this.#input.value = "";
      this.#results.replaceChildren();
      if (this.#prior)
        (this.#prior.isConnected ? this.#prior : this.#openButton).focus();
      this.#prior = undefined;
    });
    this.root.addEventListener("keydown", (event) => this.#keys(event));
    this.#input.addEventListener("input", () => this.#lookup());
  }

  open(): void {
    if (this.root.open) return;
    const active = document.activeElement;
    this.#prior = active instanceof HTMLElement ? active : this.#openButton;
    this.root.showModal();
    this.#lookup();
    this.#input.focus();
  }

  update(state: LiveState, refresh: boolean): void {
    if (this.root.open && (refresh || state.phase !== "live")) this.#lookup();
  }

  clear(): void {
    this.#cancel();
    this.#input.value = "";
    this.#results.replaceChildren();
    if (this.root.open) this.root.close();
  }

  #lookup(): void {
    this.#cancel();
    this.#results.replaceChildren();
    const text = this.#input.value.trim();
    const live = this.#viewer.state.phase === "live";
    this.#status.textContent = !live
      ? "Search is unavailable until Relay reconnects."
      : text
        ? "Searching…"
        : "Search across your visible work.";
    if (!live || !text) return;
    const filter = lookupFilter(text);
    if (!this.#viewer.filters) {
      const rows = this.#viewer.state.view?.rows.values() ?? [];
      const found = openRows(rows, (row) => rowMatches(row, text));
      this.#show(
        found.slice(0, LIMIT),
        found.length > LIMIT,
        filter.epicIds ?? [],
      );
      return;
    }
    const controller = new AbortController();
    this.#signal = controller;
    this.#timer = setTimeout(() => {
      void this.#viewer
        .list({ filter, limit: LIMIT }, controller.signal)
        .then(({ items, page }) => {
          if (controller.signal.aborted || !this.root.open) return;
          this.#show(items, page.hasMore, filter.epicIds ?? []);
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted || !this.root.open) return;
          if (this.#viewer.filters)
            this.#status.textContent = diagnostic(error, "Search unavailable.");
          else this.#lookup();
        });
    }, 140);
  }

  #show(
    rows: readonly ViewerRowUpdate[],
    more: boolean,
    epicIds: readonly string[],
  ): void {
    const epicMatches = new Set<string>();
    const sought = epicIds.map((id) => id.toLowerCase());
    const results = rows.map((row) => {
      if (row.epicId && sought.includes(row.epicId.toLowerCase()))
        epicMatches.add(row.epicId);
      for (const issue of row.linkedIssues ?? []) {
        if (issue.epicId && sought.includes(issue.epicId.toLowerCase()))
          epicMatches.add(issue.epicId);
      }
      const result = link(
        row.title ?? recordId(row),
        relayHref("work", row.workId),
        "search-result",
      );
      result.append(h("span", "mono", row.repoId, " · ", recordId(row)));
      return h("li", "", result);
    });
    for (const epic of epicMatches) {
      results.unshift(
        h(
          "li",
          "",
          link(
            `Open epic ${epic}`,
            relayHref("epic", undefined, epic),
            "search-result",
          ),
        ),
      );
    }
    for (const item of results)
      item.querySelector("a")?.addEventListener("click", () => {
        this.#prior = undefined;
        this.root.close();
      });
    this.#status.textContent = !results.length
      ? "No matching work."
      : more
        ? "More matches available. Refine your search to narrow the results."
        : "";
    this.#results.replaceChildren(...results);
  }

  #cancel(): void {
    clearTimeout(this.#timer);
    this.#signal?.abort();
    this.#signal = undefined;
  }

  #keys(event: KeyboardEvent): void {
    const links = [...this.#results.querySelectorAll("a")];
    const first = links[0];
    if (!first) return;
    const active = document.activeElement;
    const index =
      active instanceof HTMLAnchorElement ? links.indexOf(active) : -1;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next =
        index < 0 && step < 0
          ? this.#input
          : (links[index + step] ?? this.#input);
      next.focus();
    } else if (event.key === "Enter" && active === this.#input) {
      event.preventDefault();
      first.click();
    }
  }
}
