// Scope: the menu that picks the epic whose progress is shown. A person types
// to find one by name, ID or repository, so it is no select of the browser.
import { h } from "./dom.ts";
import {
  type Epic,
  type EpicMatch,
  epicSteps,
  findEpics,
  issueLabel,
} from "./epic-progress.ts";
import { icon } from "./icons.ts";
import { priorityMark } from "./record-presentation.ts";
import { type RepoIcons, repoIcon, repoName } from "./repo.ts";

/** A small bar of what is done, under way and to do, and how much is done.
 * Work that was cancelled is no part of it. */
function progress(epic: Epic): HTMLElement | undefined {
  const { done, started, todo } = epicSteps(epic);
  const total = done + started + todo;
  if (!total) return undefined;
  const bar = h("span", "epic-bar");
  for (const [kind, count] of [
    ["done", done],
    ["in-progress", started],
    ["open", todo],
  ] as const) {
    if (!count) continue;
    const part = h("i");
    part.dataset.kind = kind;
    part.style.flexGrow = String(count);
    bar.append(part);
  }
  bar.setAttribute("aria-hidden", "true");
  const node = h(
    "span",
    "epic-part",
    bar,
    // Only all of them are the whole of it.
    `${Math.floor((done / total) * 100)}%`,
    h("span", "sr-only", " done"),
  );
  node.title = `${done} done · ${started} in progress · ${todo} to do`;
  return node;
}

export class EpicPicker {
  readonly root: HTMLElement;
  readonly #button = h("button", "epic-open");
  readonly #popup: HTMLElement;
  readonly #input = h("input");
  readonly #list = h("ul", "epic-list");
  readonly #none = h("p", "muted", "No epic matches.");
  readonly #onPick: (id: string) => void;
  #epics: readonly Epic[] = [];
  #chosen: string | undefined;
  #counted = false;
  #letter = false;
  #icons: RepoIcons | undefined;
  #matches: readonly EpicMatch[] = [];
  /** The epic that Enter would pick. */
  #active: string | undefined;

  constructor(onPick: (id: string) => void) {
    this.#onPick = onPick;
    this.#button.type = "button";
    this.#button.setAttribute("aria-haspopup", "listbox");
    this.#list.id = "epic-list";
    this.#list.setAttribute("role", "listbox");
    this.#list.setAttribute("aria-label", "Epics");
    this.#none.setAttribute("role", "status");
    this.#input.type = "text";
    this.#input.autocomplete = "off";
    this.#input.spellcheck = false;
    this.#input.maxLength = 128;
    this.#input.placeholder = "Find an epic or issue ID";
    for (const [name, value] of [
      ["role", "combobox"],
      ["aria-label", "Find an epic"],
      ["aria-autocomplete", "list"],
      ["aria-expanded", "true"],
      ["aria-controls", this.#list.id],
    ] as const)
      this.#input.setAttribute(name, value);
    this.#popup = h(
      "div",
      "epic-menu",
      h("div", "epic-find", icon("search", 16), this.#input),
      this.#list,
      this.#none,
    );
    this.root = h("div", "epic-pick", this.#button, this.#popup);
    this.close();
    this.#button.addEventListener("click", () =>
      this.#popup.hidden ? this.open() : this.close(),
    );
    this.#input.addEventListener("input", () => {
      this.#find();
      this.#active = this.#matches[0]?.epic.id;
      this.#showList();
    });
    // A press beside the field would take the focus from it, which closes the
    // menu before the click arrives.
    this.root.addEventListener("mousedown", (event) => {
      if (!this.#popup.hidden && event.target !== this.#input)
        event.preventDefault();
    });
    this.root.addEventListener("keydown", (event) => this.#press(event));
    this.root.addEventListener("focusout", ({ relatedTarget }) => {
      if (!(relatedTarget instanceof Node && this.root.contains(relatedTarget)))
        this.close();
    });
  }

  /** `counted` tells whether all that closed lately is in, without which a
   * share would be wrong. `letter` tells whether single letters are keys. */
  update(
    epics: readonly Epic[],
    chosen: string,
    counted: boolean,
    letter: boolean,
    icons?: RepoIcons,
  ): void {
    if (
      epics === this.#epics &&
      chosen === this.#chosen &&
      counted === this.#counted &&
      letter === this.#letter &&
      icons === this.#icons
    )
      return;
    this.#epics = epics;
    this.#chosen = chosen;
    this.#counted = counted;
    this.#letter = letter;
    this.#icons = icons;
    this.#showButton();
    if (this.#popup.hidden) return;
    this.#find();
    const retainActive = this.#matches.some(
      ({ epic }) => epic.id === this.#active,
    );
    if (!retainActive) this.#active = this.#matches[0]?.epic.id;
    this.#showList(retainActive);
  }

  open(): void {
    this.#input.value = "";
    this.#find();
    this.#active = this.#chosen;
    this.#popup.hidden = false;
    this.#button.setAttribute("aria-expanded", "true");
    this.#showList();
    this.#input.focus();
  }

  close(): void {
    this.#popup.hidden = true;
    this.#button.setAttribute("aria-expanded", "false");
  }

  #find(): void {
    this.#matches = findEpics(this.#epics, this.#input.value);
  }

  #showButton(): void {
    const epic = this.#epics.find(({ id }) => id === this.#chosen);
    if (!epic) return;
    this.#button.replaceChildren(
      h("span", "sr-only", "Epic: "),
      ...this.#sign(epic),
      h("span", "epic-name", epic.name),
      ...this.#share(epic),
      ...(this.#letter ? [h("kbd", "", "E")] : []),
      icon("down", 16),
    );
    this.#button.querySelector("kbd")?.setAttribute("aria-hidden", "true");
    if (this.#letter) this.#button.setAttribute("aria-keyshortcuts", "E");
    else this.#button.removeAttribute("aria-keyshortcuts");
  }

  #sign({ repoId, own, key }: Epic): (Element | string)[] {
    return [
      repoId && repoIcon(repoId, this.#icons),
      priorityMark(own?.priority, false),
      h("code", "", key),
    ].filter((part) => !!part);
  }

  #share(epic: Epic): HTMLElement[] {
    const part = this.#counted ? progress(epic) : undefined;
    return part ? [part] : [];
  }

  #option({ epic, child }: EpicMatch, index: number): HTMLLIElement {
    const { id, name, key, own, repoId } = epic;
    const option = h(
      "li",
      "",
      h(
        "div",
        "",
        h("strong", "", name),
        h(
          "span",
          "epic-about",
          repoId && repoName(repoId, true, this.#icons),
          h("code", "", key),
          priorityMark(own?.priority),
        ),
        child &&
          h(
            "span",
            "epic-about",
            `Has ${[issueLabel(child.issueKey), child.title].filter(Boolean).join(" ")}`,
          ),
      ),
      ...this.#share(epic),
    );
    option.id = `epic-option-${index}`;
    option.setAttribute("role", "option");
    option.setAttribute("aria-selected", String(id === this.#chosen));
    option.addEventListener("click", () => this.#pick(id));
    return option;
  }

  #showList(keepScroll = false): void {
    // A feed update preserves the scroll position while the active epic remains.
    const top = keepScroll ? this.#list.scrollTop : 0;
    this.#list.replaceChildren(
      ...this.#matches.map((match, index) => this.#option(match, index)),
    );
    this.#list.hidden = !this.#matches.length;
    this.#none.hidden = !!this.#matches.length;
    this.#list.scrollTop = top;
    this.#mark(!keepScroll);
  }

  /** The browser's focus stays in the field, so the list says where it is. */
  #mark(scroll = true): void {
    const at = this.#matches.findIndex(({ epic }) => epic.id === this.#active);
    for (const [index, option] of [...this.#list.children].entries())
      option.classList.toggle("active", index === at);
    const option = this.#list.children[at];
    if (!option) {
      this.#input.removeAttribute("aria-activedescendant");
      return;
    }
    this.#input.setAttribute("aria-activedescendant", option.id);
    if (scroll) option.scrollIntoView({ block: "nearest" });
  }

  #pick(id: string): void {
    this.close();
    this.#button.focus({ preventScroll: true });
    this.#onPick(id);
  }

  #press(event: KeyboardEvent): void {
    if (this.#popup.hidden || event.isComposing) return;
    const ids = this.#matches.map(({ epic }) => epic.id);
    const at = this.#active === undefined ? -1 : ids.indexOf(this.#active);
    if (event.key === "Escape") {
      this.close();
      this.#button.focus({ preventScroll: true });
    } else if (event.target !== this.#input) return;
    else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const step = event.key === "ArrowDown" ? 1 : -1;
      this.#active = ids[Math.min(ids.length - 1, Math.max(0, at + step))];
      this.#mark();
    } else if (event.key === "Enter") {
      if (ids[at] !== undefined) this.#pick(ids[at]);
    } else return;
    event.preventDefault();
    // Escape would also lead back from an item that has a page of its own.
    event.stopPropagation();
  }
}
