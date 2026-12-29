import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { closesOutside, focusTarget, h, link, paint, words } from "./dom.ts";
import { icon } from "./icons.ts";
import type { LetterKeys } from "./keyboard.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { diagnostic } from "./protocol.ts";
import { lookupFilter } from "./query.ts";
import { recordId } from "./record-presentation.ts";
import { repoName } from "./repo.ts";
import { hiddenNote, type WorkingSet } from "./repo-picker.ts";
import { relayHref } from "./routes.ts";
import { type Destination, destinations } from "./shortcuts.ts";
import { onDemandReadDue } from "./viewer-rules.ts";

export class SearchPalette {
  readonly root: HTMLDialogElement;
  readonly #openButton: HTMLButtonElement;
  readonly #viewer: LiveViewer;
  readonly #input = h("input", "palette-input");
  readonly #status = h("p", "muted");
  readonly #results = h("ul", "search-results");
  readonly #footer = h("footer", "palette-keys");
  readonly #pages: () => readonly Destination[];
  readonly #letters: LetterKeys;
  readonly #workingSet: WorkingSet;
  readonly #hidden: ReturnType<typeof hiddenNote>;
  #prior: HTMLElement | undefined;
  #signal: AbortController | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #askedAt = 0;

  constructor(
    viewer: LiveViewer,
    trigger: HTMLButtonElement,
    pages: () => readonly Destination[],
    letters: LetterKeys,
    workingSet: WorkingSet,
  ) {
    this.#workingSet = workingSet;
    this.#hidden = hiddenNote(workingSet, this.#input);
    this.#viewer = viewer;
    this.#pages = pages;
    this.#letters = letters;
    this.#openButton = trigger;
    // Escape empties a search field before it closes the window around it.
    this.#input.type = "text";
    this.#input.autocomplete = "off";
    this.#input.enterKeyHint = "go";
    this.#input.maxLength = 128;
    this.#input.placeholder = "Find a page, title, number or epic:ID";
    this.#input.setAttribute("aria-label", "Find pages and work");
    const close = h("button", "app-tool", icon("close", 18));
    close.type = "button";
    close.setAttribute("aria-label", "Close search");
    this.#status.setAttribute("role", "status");
    this.root = h(
      "dialog",
      "palette",
      h("div", "palette-top", icon("search", 20), this.#input, close),
      this.#results,
      this.#status,
      this.#hidden.root,
      this.#footer,
    );
    this.root.setAttribute("aria-label", "Search");
    this.#showKeys();
    trigger.addEventListener("click", () => this.open());
    close.addEventListener("click", () => this.root.close());
    closesOutside(this.root);
    this.root.addEventListener("close", () => {
      this.#cancel();
      this.#input.value = "";
      this.#results.replaceChildren();
      const prior = this.#prior;
      if (prior)
        (prior.isConnected
          ? prior
          : (focusTarget(prior.dataset.focus) ?? this.#openButton)
        ).focus({ preventScroll: true });
      this.#prior = undefined;
    });
    this.root.addEventListener("keydown", (event) => this.#keys(event));
    this.#input.addEventListener("input", () => this.#lookup());
  }

  open(): void {
    if (this.root.open) return;
    const active = document.activeElement;
    this.#prior =
      active instanceof HTMLElement && active !== document.body
        ? active
        : this.#openButton;
    this.root.showModal();
    this.#lookup();
    this.#input.focus();
  }

  update(state: LiveState, refresh: boolean): void {
    if (!this.root.open) return;
    if (refresh || state.phase !== "live") this.#lookup();
    else if (this.#input.value.trim() && onDemandReadDue(state, this.#askedAt))
      this.#lookup(true);
  }

  clear(): void {
    this.#cancel();
    this.#input.value = "";
    this.#results.replaceChildren();
    if (this.root.open) this.root.close();
  }

  #lookup(preserve = false): void {
    this.#cancel();
    const text = this.#input.value.trim();
    const state = this.#viewer.state;
    this.#hidden.update(state);
    const live = state.phase === "live";
    if (!preserve) {
      this.#paint(this.#pageResults(text));
      this.#status.textContent = !live
        ? "Search is unavailable until Jig reconnects."
        : text
          ? "Searching…"
          : "";
    }
    // The choice calls this again once it is read.
    if (!live || !text || !this.#workingSet.isKnown) return;
    this.#askedAt = state.now;
    const filter = this.#workingSet.within(lookupFilter(text));
    if (!filter) {
      this.#show(text, [], false, []);
      return;
    }
    const controller = new AbortController();
    this.#signal = controller;
    this.#timer = setTimeout(() => {
      void this.#viewer
        .list({ filter, limit: 25 }, controller.signal)
        .then(({ items, page }) => {
          if (controller.signal.aborted || !this.root.open) return;
          this.#show(text, items, page.hasMore, filter.epicIds ?? []);
        })
        .catch((error: unknown) => {
          if (!controller.signal.aborted && this.root.open)
            this.#status.textContent = diagnostic(error, "Search unavailable.");
        });
    }, 140);
  }

  /** The keys of this page, and the switch for those that are single letters. */
  #showKeys(): void {
    const letters = h("input");
    letters.type = "checkbox";
    letters.checked = this.#letters.on;
    const more = h(
      "span",
      "",
      "j / k Move through rows · g Go to · / Search · e Choose an epic in Work · ? This window",
    );
    more.hidden = !letters.checked;
    letters.addEventListener("change", () => {
      this.#letters.on = letters.checked;
      more.hidden = !letters.checked;
      this.#lookup();
    });
    this.#footer.replaceChildren(
      h("span", "", "↑ ↓ Move · Enter Open · Esc Close"),
      h("label", "", letters, " Letter shortcuts"),
      more,
    );
  }

  #pageResults(text: string): HTMLLIElement[] {
    const pages = this.#pages();
    return Object.entries(destinations)
      .filter(
        ([, page]) =>
          pages.includes(page) && page.startsWith(text.toLowerCase()),
      )
      .map(([key, page]) => {
        const result = link(words(page), relayHref(page), "search-result page");
        if (this.#letters.on) {
          const hint = h("kbd", "", `g ${key}`);
          hint.setAttribute("aria-hidden", "true");
          result.append(hint);
        }
        return h("li", "", result);
      });
  }

  #paint(results: readonly HTMLLIElement[]): void {
    for (const item of results) {
      const result = item.querySelector("a");
      if (result) result.dataset.focus = result.hash;
      result?.addEventListener("click", () => {
        if (result.hash !== location.hash) this.#prior = undefined;
        this.root.close();
      });
    }
    paint(this.#results, [...results]);
  }

  #show(
    text: string,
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
      result.append(
        h(
          "span",
          "mono",
          repoName(row.repoId, true, this.#viewer.state.view?.repoIcons),
          " · ",
          recordId(row),
        ),
      );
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
    results.unshift(...this.#pageResults(text));
    this.#status.textContent = !results.length
      ? "No matching work."
      : more
        ? "More matches available. Refine your search to narrow the results."
        : "";
    this.#paint(results);
  }

  #cancel(): void {
    clearTimeout(this.#timer);
    this.#signal?.abort();
    this.#signal = undefined;
  }

  #keys(event: KeyboardEvent): void {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229 ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      event.shiftKey
    )
      return;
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
