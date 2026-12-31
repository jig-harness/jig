// Scope: the bar at the top of every page: the tabs with what waits behind
// them, the connection, and the controls that are not a page of work.
import type { Said } from "./connection-word.ts";
import { choice, h, link, nameMenu } from "./dom.ts";
import { icon, type IconName, logo } from "./icons.ts";
import { relayHref, type Section } from "./routes.ts";

const tabs = [
  ["work", "Work"],
  ["merge", "Merge"],
  ["inbox", "Inbox"],
  ["topics", "Topics"],
  ["queue", "Queue"],
  ["health", "Health"],
] as const satisfies readonly (readonly [Section & IconName, string])[];
type Tab = (typeof tabs)[number][0];

export interface FrameState {
  readonly section: Section;
  /** The record that Work and Merge both open. */
  readonly workId: string | undefined;
  readonly connection: Said;
  /** A Hub without feeds serves Work alone. */
  readonly listed: boolean;
  readonly ready: number;
  readonly decisions: number;
  readonly decisionsPartial?: boolean;
  readonly capacityWaiting?: boolean;
  /** A host the viewer may see stopped calling the Hub. */
  readonly hostSilent?: boolean;
}

function setCurrent(node: HTMLAnchorElement, current: boolean): void {
  if (current) node.setAttribute("aria-current", "page");
  else node.removeAttribute("aria-current");
}

/** Why Health carries its sign. */
const healthSays = ({ hostSilent, capacityWaiting }: FrameState) => [
  ...(hostSilent ? ["A machine is silent"] : []),
  ...(capacityWaiting ? ["Work waits for account capacity"] : []),
];

/** The sign on Health, and what it says to a screen reader. */
function showHealthSign(count: HTMLElement, says: readonly string[]): void {
  const text = says.join(". ");
  if (count.dataset.says === text) return;
  count.dataset.says = text;
  count.hidden = !text;
  count.replaceChildren(
    ...(text ? ["!", h("span", "sr-only", ` ${text}`)] : []),
  );
}

export const INBOX_COUNT_SCOPE =
  "Tab and menu counts leave out posted questions and messages.";

/** A number that may not be the whole one says so. */
export const countText = (number: number, partial?: boolean): string =>
  partial ? `${number}+` : String(number);

/** `sayNone` shows 0+ where other tabs have items, even if this one has none. */
export function showCount(
  count: HTMLElement,
  number: number,
  words: string,
  partial?: boolean,
  sayNone = false,
): void {
  count.hidden = number === 0 && !partial && !sayNone;
  if (count.hidden) {
    if (count.hasChildNodes()) count.replaceChildren();
    return;
  }
  const unknown = number === 0 && partial && !sayNone;
  const label = unknown ? "?" : countText(number, partial);
  const description = unknown
    ? " Waiting item count unknown."
    : partial
      ? " items shown. Some waiting items may be missing."
      : words;
  if (count.textContent === label + description) return;
  const mark = unknown ? h("span", "", label) : label;
  if (typeof mark !== "string") mark.setAttribute("aria-hidden", "true");
  count.replaceChildren(mark, h("span", "sr-only", description));
}

/** Reveal the newly selected tab without scrolling the page or moving focus. */
function revealTab(tab: HTMLAnchorElement): void {
  const nav = tab.parentElement;
  if (!nav || nav.scrollWidth <= nav.clientWidth) return;
  const link = tab.getBoundingClientRect();
  const bar = nav.getBoundingClientRect();
  nav.scrollBy(
    Math.min(0, link.left - bar.left) || Math.max(0, link.right - bar.right),
    0,
  );
}

export class Frame {
  readonly root: HTMLElement;
  readonly find = h("button", "app-tool search-button", icon("search", 19));
  readonly #tabs = new Map<
    Tab,
    { node: HTMLAnchorElement; count: HTMLElement }
  >();
  readonly #phase = h("span", "connection");
  /** A wait was read out, so its end is too. */
  #waited = false;

  constructor(profile: HTMLElement, shortcut: string, picker?: HTMLElement) {
    const brand = h("a", "brand", logo());
    brand.href = "#work";
    brand.setAttribute("aria-label", "Jig home");
    const nav = h("nav", "relay-nav");
    nav.setAttribute("aria-label", "Jig");
    for (const [section, label] of tabs) {
      const count = h("b", `count ${section}`);
      if (section === "health") count.hidden = true;
      const node = link("", relayHref(section));
      if (section === "inbox") {
        node.title = INBOX_COUNT_SCOPE;
        node.setAttribute("aria-description", INBOX_COUNT_SCOPE);
      }
      node.append(icon(section, 19), h("span", "tab-label", label), count);
      nav.append(node);
      this.#tabs.set(section, { node, count });
    }
    this.#phase.setAttribute("role", "status");
    const keys = h("kbd", "", shortcut);
    keys.setAttribute("aria-hidden", "true");
    this.find.type = "button";
    this.find.title = "Search";
    this.find.setAttribute("aria-label", "Search");
    this.find.setAttribute("aria-keyshortcuts", "Control+k Meta+k");
    this.find.append(keys);
    this.root = h(
      "header",
      "app-bar",
      h(
        "div",
        "app-strip",
        brand,
        nav,
        h("div", "app-controls", picker, this.#phase, this.find, profile),
      ),
    );
  }

  update(state: FrameState): void {
    const { section, workId, connection, listed } = state;
    const shown = section === "epic" ? "work" : section;
    const waiting: Partial<Record<Tab, readonly [number, string]>> = {
      merge: [state.ready, " ready to merge"],
      inbox: [
        state.decisions,
        state.decisions === 1 ? " item waiting" : " items waiting",
      ],
    };
    let reveal: HTMLAnchorElement | undefined;
    for (const [name, { node, count }] of this.#tabs) {
      const hidden = listed && name !== "work";
      if (
        name === shown &&
        !hidden &&
        (node.hidden || !node.hasAttribute("aria-current"))
      )
        reveal = node;
      node.hidden = hidden;
      setCurrent(node, name === shown);
      if (name === "health") {
        showHealthSign(count, healthSays(state));
        continue;
      }
      const [number, words] = waiting[name] ?? [0, ""];
      showCount(
        count,
        number,
        words,
        name === "inbox" && state.decisionsPartial,
      );
    }
    if (reveal) revealTab(reveal);
    this.#linkLists(shown, workId);
    this.find.hidden = listed;
    this.#say(connection);
  }

  #say({ text, mark }: Said): void {
    this.#phase.dataset.phase = mark;
    if (this.#phase.textContent === text) return;
    // A short wait and its end can be read, and are not read out each time.
    const waits = mark !== "live" && mark !== "quiet";
    const loud = waits || (mark === "live" && this.#waited);
    this.#phase.setAttribute("aria-live", loud ? "polite" : "off");
    if (loud) this.#waited = waits;
    this.#phase.textContent = text;
  }

  /** Each list opens the item that stands open in the other one. The tab of the
   * list itself leads back to it. */
  #linkLists(shown: string, workId: string | undefined): void {
    for (const [name, other] of [
      ["work", "merge"],
      ["merge", "work"],
    ] as const) {
      const tab = this.#tabs.get(name);
      if (tab)
        tab.node.href = relayHref(name, shown === other ? workId : undefined);
    }
  }
}

/** Beside the title of Work: what waits for a person, and where to go for it. */
export class QuickLinks {
  readonly root = h("div", "quick-links");
  readonly #ready = h("b", "");
  readonly #decisions = h("b", "");
  readonly #decide = h(
    "a",
    "quick-link decide",
    icon("inbox", 18),
    this.#decisions,
    h("span", "", "Open decisions"),
    icon("arrow", 15),
  );

  constructor() {
    const merge = h(
      "a",
      "quick-link",
      icon("merge", 18),
      this.#ready,
      h("span", "", "Ready to merge"),
      icon("arrow", 15),
    );
    merge.href = relayHref("merge");
    this.root.append(merge, this.#decide);
  }

  update(
    ready: number,
    decisions: number,
    decideAt: string,
    partial = false,
  ): void {
    this.#ready.textContent = String(ready);
    this.#decisions.textContent = countText(decisions, partial);
    this.#decide.href = decideAt;
  }
}

const themes = { system: "System", light: "Light", dark: "Dark" } as const;
type Theme = keyof typeof themes;

export function themeControl(signal: AbortSignal): HTMLElement {
  const control = h(
    "select",
    "",
    ...Object.entries(themes).map(([value, label]) => choice(value, label)),
  );
  nameMenu(control, "Theme");
  const sign = h("span", "");
  const root = h("label", "theme-control", sign, control);
  const scheme = matchMedia("(prefers-color-scheme: dark)");
  const url = new URL(location.href);
  let saved: string | null = null;
  let note = "";
  try {
    saved = localStorage.getItem("jig-theme");
  } catch {
    note = ". Theme storage unavailable. Changes apply to this visit.";
  }
  const value = url.searchParams.get("theme") ?? saved;
  control.value = value === "dark" || value === "light" ? value : "system";
  const apply = () => {
    const chosen = control.value as Theme;
    document.documentElement.dataset.theme =
      chosen === "system" ? (scheme.matches ? "dark" : "light") : chosen;
    root.title = `Theme · ${themes[chosen]}${note}`;
    sign.replaceChildren(icon(chosen, 16));
  };
  control.addEventListener(
    "change",
    () => {
      const current = new URL(location.href);
      current.searchParams.delete("theme");
      history.replaceState(history.state, "", current);
      try {
        localStorage.setItem("jig-theme", control.value);
        note = "";
      } catch {
        note = ". Theme could only be saved for this visit.";
      }
      apply();
    },
    { signal },
  );
  scheme.addEventListener("change", apply, { signal });
  apply();
  return root;
}
