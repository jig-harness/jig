// Scope: the line above the list of Work that names the figure of Last 24 hours
// whose items are listed, with its counts once read, and the way back.
import { endedSummary } from "./day-words.ts";
import { button, h } from "./dom.ts";
import { type EndedOn, outcomeOf } from "./ended-filter.ts";

export class EndedChip {
  readonly #text = h("span", "work-ended-text");
  readonly #leave = button("Show all work");
  readonly root = h("div", "work-ended", this.#text, this.#leave);

  constructor(leave: () => void) {
    this.#text.setAttribute("role", "status");
    this.#leave.addEventListener("click", leave);
  }

  update(
    ended: EndedOn | undefined,
    hosts: readonly { hostId: string; displayName: string }[],
    counted: Parameters<typeof endedSummary>[2],
  ): void {
    this.root.hidden = !ended;
    if (!ended) return;
    const machine =
      hosts.find(({ hostId }) => hostId === ended.hostId)?.displayName ??
      "a machine";
    const text = endedSummary(outcomeOf(ended), machine, counted);
    if (this.#text.textContent !== text) this.#text.textContent = text;
  }
}
