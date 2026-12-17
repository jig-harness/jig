/**
 * What a study recommends for one procedure, from its ordinary pairs alone
 * ([pilot protocol](../../../docs/procedure-pilot.md) § Grade once, then
 * compare). The three rules apply in order and the first that holds decides.
 * No verdict authorizes anything to run on its own.
 */
import type { Effects } from "./score.ts";
import type { Criteria } from "./study-file.ts";

export type StudyVerdict =
  | "collect-evidence"
  | "checks-alone"
  | "evaluate-judge-further";

/** What is known of a procedure's ordinary pairs under one basis. */
export interface Measured {
  /** Why its run ended before every case was done; `null` when it did not. */
  stopped: string | null;
  /** Complete pairs. */
  complete: number;
  /** Those of them that are in no packet a grader was given. */
  unpacked: number;
  /** Items of those pairs without a grade. */
  ungraded: number;
  effects: Effects;
}

export interface Decision {
  verdict: StudyVerdict;
  /** The rule that gave it. */
  rule: 1 | 2 | 3;
  reasons: string[];
}

/** `count` of a thing, in words. */
const some = (count: number, one: string, more = `${one}s`): string =>
  `${count} ${count === 1 ? one : more}`;

/** What is lacking before the judge can be measured at all. */
function lacking(
  { stopped, complete, unpacked, ungraded, effects }: Measured,
  { minimum_pairs: minimum }: Criteria,
): string[] {
  const unknown = effects.unknownDifferences;
  return [
    ...(stopped === null
      ? []
      : [`the run ended before every case was done: ${stopped}`]),
    ...(complete < minimum
      ? [`${some(complete, "complete pair")} of the ${minimum} it takes`]
      : []),
    ...(unpacked > 0
      ? [`${some(unpacked, "complete pair")} that no grader was given`]
      : []),
    ...(ungraded > 0
      ? [`${some(ungraded, "item")} without a grade`]
      : unknown > 0
        ? [
            `${some(unknown, "difference")} between the reports that the grader could not settle`,
          ]
        : []),
  ];
}

/** What the judge did that checks alone would not have. */
function harm(
  { effects: { losses, introduced } }: Measured,
  { most_introduced_alarms: most }: Criteria,
): string[] {
  return [
    ...(losses > 0 ? [`${some(losses, "valid finding")} lost`] : []),
    ...(introduced > most
      ? [
          `${some(introduced, "false alarm")} introduced, over the ${most} tolerated`,
        ]
      : []),
  ];
}

/** Apply the rules in order. */
export function decide(given: Measured, criteria: Criteria): Decision {
  const missing = lacking(given, criteria);
  if (missing.length > 0)
    return { verdict: "collect-evidence", rule: 1, reasons: missing };
  const harmful = harm(given, criteria);
  if (harmful.length > 0)
    return { verdict: "checks-alone", rule: 2, reasons: harmful };
  const { gains, avoided, introduced } = given.effects;
  const enough = gains >= criteria.least_additions && avoided >= introduced;
  return {
    verdict: enough ? "evaluate-judge-further" : "checks-alone",
    rule: 3,
    reasons: [
      `${some(gains, "confirmed addition")} of the ${criteria.least_additions} it takes`,
      `${some(avoided, "false alarm")} avoided beside ${introduced} introduced`,
    ],
  };
}

/**
 * What a procedure's ordinary pairs say together. One basis has to carry the
 * number of pairs and what the judge is credited with, since pairs of two
 * kinds are not added up. What speaks against a verdict counts wherever it was
 * seen: a lost finding is lost in a small group too.
 */
export function decideOver<T extends Measured & { basis: string }>(
  bases: readonly T[],
  criteria: Criteria,
): (Decision & { basis: T["basis"] }) | null {
  const deciding = decidingBasis(bases);
  if (deciding === undefined) return null;
  const all = (count: (one: T) => number): number =>
    bases.reduce((total, one) => total + count(one), 0);
  const given: Measured = {
    stopped: deciding.stopped,
    complete: deciding.complete,
    unpacked: all((one) => one.unpacked),
    ungraded: all((one) => one.ungraded),
    effects: {
      ...deciding.effects,
      losses: all(({ effects }) => effects.losses),
      introduced: all(({ effects }) => effects.introduced),
      unknownDifferences: all(({ effects }) => effects.unknownDifferences),
    },
  };
  return { ...decide(given, criteria), basis: deciding.basis };
}

/** Of a procedure's ordinary pairs under each basis, those that decide: the ones with more complete pairs, and of two with as many the verified ones. */
export function decidingBasis<T extends { basis: string; complete: number }>(
  bases: readonly T[],
): T | undefined {
  const verified = (one: T) => (one.basis === "event-verified" ? 1 : 0);
  return bases.toSorted(
    (a, b) => b.complete - a.complete || verified(b) - verified(a),
  )[0];
}
