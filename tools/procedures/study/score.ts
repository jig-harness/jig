/**
 * What the grades say of the two reports, once each item is tied to its
 * reports again ([pilot protocol](../../../docs/procedure-pilot.md) § Grade
 * once, then compare).
 *
 * Advice is compared piece by piece within one group: one case, scope and
 * cause. Advice in both reports is retained whatever its grade. Advice in one
 * of them is a gain, a loss, an alarm introduced or avoided, or, when nobody
 * can tell, an unknown difference. A group counts each of these once. What was
 * observed is tallied apart and earns nothing.
 */
import type { ItemGrade, Verdict } from "./grades.ts";
import type { KeyItem } from "./packet.ts";

/** How many items were graded each way. */
export type Tally = Record<Verdict, number>;

/** The paired effects of the judge over some groups of advice. */
export interface Effects {
  /** Confirmed advice only the assisted report has. */
  gains: number;
  /** Confirmed advice only the check's report has. */
  losses: number;
  /** Refuted advice only the assisted report has. */
  introduced: number;
  /** Refuted advice only the check's report has. */
  avoided: number;
  /** Advice both have, by its grade. */
  retained: Tally;
  /** Advice one of them has and nobody could settle. */
  unknownDifferences: number;
}

export const NO_EFFECTS: Effects = {
  gains: 0,
  losses: 0,
  introduced: 0,
  avoided: 0,
  retained: { confirmed: 0, refuted: 0, unknown: 0 },
  unknownDifferences: 0,
};

/** The effect of advice that only one report has. */
const ONE_SIDED = {
  assisted: {
    confirmed: "gains",
    refuted: "introduced",
    unknown: "unknownDifferences",
  },
  check: {
    confirmed: "losses",
    refuted: "avoided",
    unknown: "unknownDifferences",
  },
} as const;

type Graded = Pick<ItemGrade, "item" | "verdict" | "same_as">;

/** The distinct pieces of advice of one group: those the grader found to be the same are one, in every report either is in. */
function distinct(
  items: readonly KeyItem[],
  grades: ReadonlyMap<string, Graded>,
): { arms: KeyItem["arms"]; verdict: Verdict }[] {
  const merged = Map.groupBy(
    items,
    ({ item }) => grades.get(item)?.same_as ?? item,
  );
  return [...merged].map(([item, same]) => ({
    arms: {
      check: same.some(({ arms }) => arms.check),
      assisted: same.some(({ arms }) => arms.assisted),
    },
    verdict: grades.get(item)?.verdict ?? "unknown",
  }));
}

/** The effects of one group, each counted once. */
function groupEffects(
  advice: ReturnType<typeof distinct>,
  effects: Effects,
): void {
  const both = advice.filter(({ arms }) => arms.check && arms.assisted);
  for (const verdict of new Set(both.map((one) => one.verdict)))
    effects.retained[verdict] += 1;
  const differences = advice
    .filter(({ arms }) => arms.check !== arms.assisted)
    .map(
      ({ arms, verdict }) =>
        ONE_SIDED[arms.check ? "check" : "assisted"][verdict],
    );
  for (const effect of new Set(differences)) effects[effect] += 1;
}

/** The paired effects of `items`, pieces of advice under their grades. One without a grade counts as unknown. */
export function scoreItems(
  items: readonly KeyItem[],
  grades: readonly Graded[],
): Effects {
  const byItem = new Map(grades.map((grade) => [grade.item, grade]));
  const effects = structuredClone(NO_EFFECTS);
  for (const group of Map.groupBy(items, ({ group: name }) => name).values())
    groupEffects(distinct(group, byItem), effects);
  return effects;
}

/** Where an observation was made. */
export type Place = "both" | "check" | "assisted";

/** How the observations of `items` were graded, by the reports they are in. */
export function tallyObservations(
  items: readonly KeyItem[],
  grades: readonly Graded[],
): Record<Place, Tally> {
  const verdicts = new Map(grades.map(({ item, verdict }) => [item, verdict]));
  const none = (): Tally => ({ confirmed: 0, refuted: 0, unknown: 0 });
  const tally = { both: none(), check: none(), assisted: none() };
  for (const { item, arms } of items) {
    const one = arms.check ? "check" : "assisted";
    const place = arms.check && arms.assisted ? "both" : one;
    tally[place][verdicts.get(item) ?? "unknown"] += 1;
  }
  return tally;
}
