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
  hub: "Jig’s",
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

/** Why nothing here can be released on an older Hub, which names no holds: a
 * Release that names none could lift another person's. */
export const UNNAMED_HOLDS =
  "Jig does not say which holds or stops are in force, so none can be released from here. Ask whoever runs the hub to update it first.";

/** The field that names the hold to release. It never picks one by itself, so
 * a hold that ends while the form is open is not replaced by another. */
export class HoldChoice {
  readonly #select = h("select");
  readonly field = h("label", "facet-field", "Hold or stop", this.#select);
  #holds: readonly NamedHold[] | undefined;
  #key = "";
  #held = false;

  /** `holds` is undefined where nothing holds the work, and where `held` work
   * is shown by a Hub that does not name what holds it. */
  update(
    release: boolean,
    holds: ViewerRowUpdate["holds"],
    held: boolean,
  ): void {
    this.#held = held;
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

  /** Why no Release can name a hold here. */
  get none(): string | undefined {
    if (this.#holds?.length) return undefined;
    if (!this.#held) return "No hold or stop is in force on this work.";
    return this.#holds
      ? "No hold or stop here can be released from the dashboard."
      : UNNAMED_HOLDS;
  }

  get chosen(): NamedHold | undefined {
    return this.#holds?.find(({ holdId }) => holdId === this.#select.value);
  }
}
