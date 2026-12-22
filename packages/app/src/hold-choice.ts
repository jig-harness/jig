// Scope: the holds and stops in force on a piece of work, told apart in words,
// and the choice of the one a Release names.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { choice, h } from "./dom.ts";

type Hold = NonNullable<ViewerRowUpdate["holds"]>[number];
export interface NamedHold {
  readonly holdId: string;
  readonly name: string;
}

const placers: Record<Hold["placedBy"], string> = {
  hub: "the Hub’s",
  administrator: "an administrator’s",
  viewer: "a person’s",
};
const time = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

function nameOf({ kind, placedBy, placedAtMs, untilAtMs }: Hold): string {
  const from =
    placedAtMs === undefined ? "" : ` placed ${time.format(placedAtMs)}`;
  const until =
    untilAtMs === undefined ? "" : ` until ${time.format(untilAtMs)}`;
  return `${placers[placedBy]} ${kind}${from}${until}`;
}

/** A name of its own for each, also where two were placed at one time. */
export function namedHolds(holds: readonly Hold[]): readonly NamedHold[] {
  const seen = new Map<string, number>();
  return holds.map((hold) => {
    const name = nameOf(hold);
    const nth = (seen.get(name) ?? 0) + 1;
    seen.set(name, nth);
    return {
      holdId: hold.holdId,
      name: nth === 1 ? name : `${name} (${nth})`,
    };
  });
}

/** The field that names the hold to release. It never picks one by itself, so
 * a hold that ends while the form is open is not replaced by another. */
export class HoldChoice {
  readonly #select = h("select");
  readonly field = h("label", "facet-field", "Hold or stop", this.#select);
  #holds: readonly NamedHold[] | undefined;
  #key = "";

  /** `holds` is undefined where the Hub does not name them. */
  update(release: boolean, holds: ViewerRowUpdate["holds"]): void {
    this.#holds = holds && namedHolds(holds);
    const shown = release && !!holds?.length;
    this.field.hidden = !shown;
    this.#select.required = shown;
    const key = JSON.stringify(this.#holds);
    if (key === this.#key) return;
    this.#key = key;
    const before = this.#select.value;
    const named = this.#holds ?? [];
    this.#select.replaceChildren(
      choice("", "Choose one"),
      ...named.map(({ holdId, name }) => choice(holdId, name)),
    );
    this.#select.value = named.some(({ holdId }) => holdId === before)
      ? before
      : "";
  }

  /** Whether the Hub says that nothing here can be released. */
  get empty(): boolean {
    return this.#holds?.length === 0;
  }

  get chosen(): NamedHold | undefined {
    return this.#holds?.find(({ holdId }) => holdId === this.#select.value);
  }

  /** Whether a Release would name its hold, or this Hub takes none. */
  get settled(): boolean {
    return this.#holds === undefined || this.chosen !== undefined;
  }
}
