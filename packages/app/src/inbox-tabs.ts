// Scope: the tabs above the Inbox: links that keep their place, each with the
// count of what waits under it.
import { h, link } from "./dom.ts";
import { INBOX_COUNT_SCOPE, showCount } from "./frame.ts";
import type { TabCounts } from "./inbox-kinds.ts";
import { inboxHref, type InboxTab } from "./routes.ts";

const TABS = [
  ["all", "All", "item"],
  ["decisions", "Decisions", "decision"],
  ["tasks", "Tasks", "task"],
  ["merges", "Merges", "pull request"],
] as const satisfies readonly (readonly [InboxTab, string, string])[];

export class InboxTabs {
  readonly #nav = h("nav", "inbox-tabs");
  readonly root = h(
    "div",
    "inbox-tab-bar",
    this.#nav,
    h("p", "muted inbox-count-scope", INBOX_COUNT_SCOPE),
  );
  readonly #tabs = TABS.map(([tab, label, noun]) => {
    const node = link("", inboxHref(tab));
    const count = h("b", "count inbox");
    node.append(
      h("span", "tab-label", label),
      " ",
      h("span", "inbox-tab-count", count),
    );
    node.dataset.focus = `tab ${tab}`;
    return { tab, noun, node, count };
  });

  constructor() {
    this.#nav.setAttribute("aria-label", "Kinds of items");
    this.#nav.append(...this.#tabs.map(({ node }) => node));
  }

  /** `openUnder` is the item in the address, where the tab holds it too: it
   * then stays open. */
  update(
    current: InboxTab,
    counts: TabCounts,
    partial: (tab: InboxTab) => boolean,
    openUnder: (tab: InboxTab) => string | undefined,
  ): void {
    for (const { tab, noun, node, count } of this.#tabs) {
      const number = counts[tab];
      const isPartial = partial(tab);
      showCount(
        count,
        number,
        ` ${noun}${number === 1 ? "" : "s"} waiting`,
        isPartial,
        // Beside others that came, none here may be only what was cut off.
        isPartial && counts.all > 0,
      );
      node.href = inboxHref(tab, openUnder(tab));
      if (tab === current) node.setAttribute("aria-current", "page");
      else node.removeAttribute("aria-current");
    }
  }

  focus(): void {
    this.#tabs
      .find(({ node }) => node.hasAttribute("aria-current"))
      ?.node.focus({ preventScroll: true });
  }
}
