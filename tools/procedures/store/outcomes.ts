/**
 * What a recheck means for its intervention and its finding, and each
 * intervention's verdict. Only a live, complete, same-scope recheck at the
 * corrected revision with every required probe passing resolves a finding;
 * a historical replay never does. A live recheck that finds the cause is
 * presence, which beats absence at equal times. The verdict shares the
 * outcome check's comparison rule (`compareOutcome`).
 */
import { Defect } from "../../../plugin/shared/outcome.ts";
import { isoFromMs, parseMs } from "../../../plugin/shared/time.ts";
import { compareOutcome } from "../../outcome-check/verdict.ts";
import type { Facts, InterventionFact } from "./facts.ts";
import { normalizeScope } from "./identity.ts";
import type { RecheckRecord } from "./records.ts";

export type Verdict =
  | "pending"
  | "overdue"
  | "improved"
  | "regressed"
  | "inconclusive";

export type RecheckEffect = "resolves" | "finds-cause" | "none";

export interface OutcomeRow {
  key: string;
  finding: string;
  change: string;
  at: string;
  /** What the goal measured before the change, and over which time. */
  baseline: { value: number; unit: string; from: string; to: string };
  dueDate: string;
  owner: string;
  scope: string;
  correctedRevision: string;
  requiredProbes: string[];
  reopening: string;
  verdict: Verdict;
  reason: string;
  measured: { value: number; unit: string } | null;
  rechecks: number;
}

function sameScope(
  fact: InterventionFact,
  recheck: RecheckRecord,
  findingScope: string | null,
): boolean {
  const scope = normalizeScope(recheck.scope);
  return (
    scope === normalizeScope(fact.goal.scope) &&
    (findingScope === null || scope === findingScope)
  );
}

/** Whether the recheck is about this intervention's finding as it is now. */
function applies(
  fact: InterventionFact,
  recheck: RecheckRecord,
  findingScope: string | null,
): boolean {
  return (
    recheck.source === "live" &&
    parseMs(recheck.at) >= fact.intervention.atMs &&
    sameScope(fact, recheck, findingScope)
  );
}

/** Whether the recheck ran every required probe on all its evidence at the corrected revision. */
function complete(fact: InterventionFact, recheck: RecheckRecord): boolean {
  const ran = new Set(recheck.probes.map((probe) => probe.probe));
  return (
    recheck.coverage === "complete" &&
    recheck.revision === fact.record.correctedRevision &&
    fact.record.requiredProbes.every((probe) => ran.has(probe))
  );
}

/** What the recheck does to the finding it follows up. */
export function recheckEffect(
  fact: InterventionFact,
  recheck: RecheckRecord,
  findingScope: string | null,
): RecheckEffect {
  if (!applies(fact, recheck, findingScope)) return "none";
  if (recheck.probes.some((probe) => probe.result === "cause-found"))
    return "finds-cause";
  return complete(fact, recheck) &&
    recheck.probes.every((probe) => probe.result === "pass")
    ? "resolves"
    : "none";
}

/** Whether the measurement covers the goal's comparison window, no more and no less. */
function coversWindow(
  measured: { from: string; to: string },
  fact: InterventionFact,
): boolean {
  const window = fact.goal.comparisonWindow;
  return (
    parseMs(measured.from) === window.fromMs &&
    parseMs(measured.to) === window.toMs
  );
}

function judged(
  fact: InterventionFact,
  recheck: RecheckRecord,
): { verdict: Verdict; reason: string; measured: OutcomeRow["measured"] } {
  const measurement = recheck.measurement;
  if (measurement === undefined)
    throw new Defect("a qualifying recheck carries a measurement");
  const measured = { value: measurement.value, unit: measurement.unit };
  const inconclusive = (reason: string) => ({
    verdict: "inconclusive" as const,
    reason,
    measured,
  });
  if (!measurement.comparable)
    return inconclusive(
      `not comparable: ${measurement.reason ?? "no reason given"}`,
    );
  if (measurement.unit !== fact.goal.baseline.unit)
    return inconclusive(
      `unit ${measurement.unit} differs from the baseline's ${fact.goal.baseline.unit}`,
    );
  if (!coversWindow(measurement.window, fact))
    return inconclusive(
      "the measurement does not cover the goal's comparison window",
    );
  const compared = compareOutcome(fact.goal, measurement.value);
  return { verdict: compared.status, reason: compared.reason, measured };
}

/** One row per intervention: its verdict at the as-of instant. */
export function deriveOutcomes(
  facts: Facts,
  findingScope: (finding: string) => string | null,
): OutcomeRow[] {
  return facts.interventions
    .map((fact) => {
      const mine = facts.rechecks.filter(
        (item) => item.intervention === fact.key,
      );
      const scope = findingScope(fact.record.finding);
      const qualifying = mine
        .filter(
          (item) =>
            item.measurement !== undefined &&
            applies(fact, item, scope) &&
            complete(fact, item),
        )
        .sort((a, b) =>
          a.at === b.at ? (a.id < b.id ? -1 : 1) : a.at < b.at ? -1 : 1,
        )
        .at(-1);
      const overdue = facts.asOfMs >= fact.goal.dueDateMs;
      const result =
        qualifying !== undefined
          ? judged(fact, qualifying)
          : {
              verdict: (overdue ? "overdue" : "pending") as Verdict,
              reason: overdue
                ? "the due date passed without a complete live same-scope recheck carrying a measurement"
                : "no complete live same-scope recheck carries a measurement yet",
              measured: null,
            };
      return {
        key: fact.key,
        finding: fact.record.finding,
        change: fact.intervention.change,
        at: isoFromMs(fact.intervention.atMs),
        baseline: {
          value: fact.goal.baseline.value,
          unit: fact.goal.baseline.unit,
          from: isoFromMs(fact.goal.baseline.window.fromMs),
          to: isoFromMs(fact.goal.baseline.window.toMs),
        },
        dueDate: isoFromMs(fact.goal.dueDateMs),
        owner: fact.goal.owner,
        scope: normalizeScope(fact.goal.scope),
        correctedRevision: fact.record.correctedRevision,
        requiredProbes: [...fact.record.requiredProbes],
        reopening: fact.record.reopening,
        ...result,
        rechecks: mine.length,
      };
    })
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}
