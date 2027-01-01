// Scope: the Inbox's notices in a fixed space, so their text can change
// without shifting any control or row.
import { h } from "./dom.ts";

export class InboxCoverage {
  readonly root = h("div", "inbox-coverage");
  #shown = "";
  #warnings: readonly string[] = [];
  #computerQuestions = 0;
  #offer: Node | undefined;

  constructor() {
    this.root.setAttribute("role", "status");
  }

  update(truncated: boolean, sources: readonly string[]): void {
    this.#warnings = [
      ...(truncated
        ? [
            "Showing the first 200 waiting items by priority. Additional lower-priority items are not shown here.",
          ]
        : []),
      ...(sources.length
        ? [
            `Source coverage is partial (${sources.join(", ")}). Items waiting there may be missing.`,
          ]
        : []),
    ];
    this.#render();
  }

  computerQuestions(count: number): void {
    if (count === this.#computerQuestions) return;
    this.#computerQuestions = count;
    this.#render();
  }

  /** A line that is no warning, and so stands below them. */
  offer(line: Node | undefined): void {
    if (line === this.#offer) return;
    this.#offer = line;
    this.#render(true);
  }

  #render(isNewOffer = false): void {
    const count = this.#computerQuestions;
    const cue =
      count === 1
        ? "A posted question is under Needs a computer."
        : `${count} posted questions are under Needs a computer.`;
    const lines = count ? [cue, ...this.#warnings] : this.#warnings;
    const shown = lines.join("\n");
    if (shown === this.#shown && !isNewOffer) return;
    this.#shown = shown;
    this.root.replaceChildren(
      ...lines.map((text) => h("p", "", text)),
      ...(this.#offer ? [this.#offer] : []),
    );
    if (shown || this.#offer) this.root.tabIndex = 0;
    else this.root.removeAttribute("tabindex");
  }
}
