// Scope: the keys that work on the whole page: going to a page, finding, and
// moving through the rows of a list. Moving never confirms or sends anything.
import { focusTarget, h, words } from "./dom.ts";
import { relayHref } from "./routes.ts";
import {
  type Destination,
  destinations,
  type Shortcut,
  shortcut,
} from "./shortcuts.ts";

const GOING_MS = 2000;
const LETTERS = "jig-letter-keys";

/** Whether single letters act as commands. People who speak to their computer,
 * or whose hands touch keys by accident, can switch them off. */
export class LetterKeys {
  readonly #storage: Pick<Storage, "getItem" | "setItem">;
  #on: boolean;

  constructor(storage: Pick<Storage, "getItem" | "setItem">) {
    this.#storage = storage;
    this.#on = true;
    try {
      this.#on = storage.getItem(LETTERS) !== "off";
    } catch {
      // A browser that blocks its storage has kept no choice.
    }
  }

  get on(): boolean {
    return this.#on;
  }

  set on(on: boolean) {
    this.#on = on;
    try {
      this.#storage.setItem(LETTERS, on ? "on" : "off");
    } catch {
      // It holds for this visit where the browser keeps nothing.
    }
  }
}

/** The row to go to. Beside its details a list starts from the open row. */
export function nextRow(
  step: 1 | -1,
  count: number,
  focused: number,
  opened: number,
  split: boolean,
): number {
  const from = focused < 0 && split ? opened : focused;
  if (from < 0) return step > 0 ? 0 : count - 1;
  return Math.min(count - 1, Math.max(0, from + step));
}

export interface KeyboardPage {
  /** Where the lists are. */
  readonly grid: HTMLElement;
  /** Whether the Hub serves more than the one list. */
  readonly pages: () => readonly Destination[];
  /** Whether the details stand beside the list, or on a page of their own. */
  readonly layout: () => "split" | "list" | "detail";
  /** Shows a row's details and leaves the history and the focus alone. */
  readonly preview: (href: string) => void;
  readonly open: (href: string) => void;
  readonly find: () => void;
  /** Opens the menu of epics, if there is one here. */
  readonly pickEpic: () => boolean;
}

const rowOf = (node: Element) => node.closest<HTMLElement>(".work-row");

export class Keyboard {
  /** Which letters lead where, while "g" waits for one. */
  readonly root = h("div", "go-to");
  readonly #page: KeyboardPage;
  readonly #letters: LetterKeys;
  #beforeSearch: HTMLElement | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(page: KeyboardPage, letters: LetterKeys, signal: AbortSignal) {
    this.#page = page;
    this.#letters = letters;
    this.root.setAttribute("role", "status");
    this.root.hidden = true;
    const stop = () => this.#stopGoing();
    window.addEventListener("keydown", (event) => this.#press(event), {
      signal,
    });
    window.addEventListener("blur", stop, { signal });
    window.addEventListener("pointerdown", stop, { signal });
    signal.addEventListener("abort", stop);
  }

  #press(event: KeyboardEvent): void {
    if (document.querySelector("dialog[open]")) return;
    const going = !this.root.hidden;
    const action = shortcut(event, going);
    // A modifier on its own, as for "?", does not end the wait.
    if (event.key !== "Shift") this.#stopGoing();
    if (!action) return;
    if (action === "escape") {
      if (!going) this.#escape(event);
      return;
    }
    if (action !== "palette" && !this.#letters.on) return;
    if (this.#act(action)) event.preventDefault();
  }

  #act(action: Exclude<Shortcut, "escape">): boolean {
    const pages = this.#page.pages();
    if (typeof action === "object") {
      if (!pages.includes(action.page)) return false;
      this.#page.open(relayHref(action.page));
    } else if (action === "next" || action === "previous")
      return this.#move(action === "next" ? 1 : -1);
    else if (action === "epic")
      return this.#page.layout() !== "detail" && this.#page.pickEpic();
    else if (action === "goto") this.#startGoing(pages);
    else if (action === "search") this.#search();
    else this.#page.find();
    return true;
  }

  #startGoing(pages: readonly Destination[]): void {
    this.root.replaceChildren(
      "Go to",
      ...Object.entries(destinations)
        .filter(([, page]) => pages.includes(page))
        .map(([key, page]) => h("span", "", h("kbd", "", key), words(page))),
    );
    this.root.hidden = false;
    this.#timer = setTimeout(() => this.#stopGoing(), GOING_MS);
  }

  #stopGoing(): void {
    clearTimeout(this.#timer);
    this.root.hidden = true;
  }

  #search(): void {
    const field =
      this.#page.layout() === "detail"
        ? null
        : this.#page.grid.querySelector<HTMLInputElement>(".query-find input");
    if (!field || field.closest("[hidden]")) {
      this.#page.find();
      return;
    }
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== field)
      this.#beforeSearch = active;
    field.focus();
    field.select();
  }

  #escape(event: KeyboardEvent): void {
    if (event.target instanceof HTMLElement && event.target.matches("input")) {
      const prior = this.#beforeSearch;
      this.#beforeSearch = undefined;
      const back =
        (prior?.isConnected && prior !== document.body ? prior : undefined) ??
        focusTarget(prior?.dataset.focus, this.#page.grid) ??
        this.#page.grid.querySelector<HTMLElement>(
          ".record-title[aria-current]",
        ) ??
        this.#page.grid.querySelector<HTMLElement>(".results-panel");
      event.target.blur();
      back?.focus({ preventScroll: true });
    } else if (this.#page.layout() === "detail")
      this.#page.grid.querySelector<HTMLElement>(".detail-back")?.click();
    else return;
    event.preventDefault();
  }

  #rows(): HTMLAnchorElement[] {
    return [
      ...this.#page.grid.querySelectorAll<HTMLAnchorElement>(
        ".work-row .record-title",
      ),
    ];
  }

  #move(step: 1 | -1): boolean {
    const layout = this.#page.layout();
    const rows = layout === "detail" ? [] : this.#rows();
    const opened = rows.findIndex((row) => row.matches("[aria-current]"));
    const index = nextRow(
      step,
      rows.length,
      rows.findIndex((row) => rowOf(row)?.contains(document.activeElement)),
      opened,
      layout === "split",
    );
    const row = rows[index];
    if (!row) return false;
    if (layout === "split" && index !== opened) this.#page.preview(row.hash);
    // Showing its details paints the list again.
    const target =
      this.#rows().find(({ dataset }) => dataset.focus === row.dataset.focus) ??
      row;
    target.focus({ preventScroll: true });
    rowOf(target)?.scrollIntoView({ block: "nearest" });
    return true;
  }
}
