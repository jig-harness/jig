/** Reads the complete pairs of a sealed study back from the store, as both reports stood when they were settled. */
import { failed, ok, type Outcome } from "../../../plugin/shared/outcome.ts";
import type { Finding } from "../responses.ts";
import type { Facts, StoredFinding } from "../store/facts.ts";
import {
  type AttemptRow,
  deriveAttempts,
  derivePairs,
} from "../store/pairs.ts";
import type { StudyCase, StudyRecord } from "../store/records.ts";
import { assistedReport, type PairReports } from "./packet.ts";
import type { SealedRun } from "./seal.ts";

/** Why a case makes no pair, by `<instance>/<case>`; a case that does has no entry. */
export function incompletePairs(
  facts: Facts,
  study: string,
): Map<string, string[]> {
  const buckets = derivePairs(facts, deriveAttempts(facts));
  return new Map(
    buckets
      .filter((bucket) => bucket.study === study)
      .flatMap(({ instance, incomplete }) =>
        incomplete.map(({ case: name, reasons }) => [
          `${instance}/${name}`,
          reasons,
        ]),
      ),
  );
}

/** The reasons that keep a request from ever being made. For any other one a later run asks again. */
const NEVER_ASKED: ReadonlySet<string> = new Set([
  "too-large",
  "unsafe-evidence",
  "unsafe-output",
]);

/**
 * The cases of a run that a later run would go on with: those without a check,
 * and those whose check reported and whose judge was not asked. `reasons` says
 * what the last run made of them. A case whose evidence is incomplete has
 * nothing to begin.
 */
export function unfinishedCases(
  { cases }: SealedRun,
  attempts: readonly AttemptRow[],
  reasons: readonly { case: string; code: string }[],
): string[] {
  const firstOf = (name: string, arm: AttemptRow["arm"]) =>
    attempts.find(
      (one) => one.case === name && one.arm === arm && one.number === 1,
    );
  const unfinished = (name: string): boolean => {
    const check = firstOf(name, "check");
    if (check === undefined) return true;
    if (check.status !== "complete" || firstOf(name, "judge") !== undefined)
      return false;
    const why = reasons.find((one) => one.case === name)?.code;
    return why === undefined || !NEVER_ASKED.has(why);
  };
  return cases
    .filter((one) => one.incomplete === null && unfinished(one.case))
    .map((one) => one.case);
}

/** The cases of a run that `reasons` alone ends: their check reported, and their judge is never asked. */
export function refusedCases(
  { cases }: SealedRun,
  attempts: readonly AttemptRow[],
  reasons: readonly { case: string; code: string }[],
): string[] {
  const first = (name: string, arm: AttemptRow["arm"]) =>
    attempts.find(
      (one) => one.case === name && one.arm === arm && one.number === 1,
    );
  return cases
    .filter(
      ({ case: name, incomplete }) =>
        incomplete === null &&
        first(name, "check")?.status === "complete" &&
        first(name, "judge") === undefined &&
        reasons.some((one) => one.case === name && NEVER_ASKED.has(one.code)),
    )
    .map((one) => one.case);
}

/** The attempts of one procedure of the study. */
export const attemptsIn = (
  facts: Facts,
  study: string,
  instance: string,
): AttemptRow[] =>
  deriveAttempts(facts).filter(
    (one) => one.study === study && one.instance === instance,
  );

/** What the first attempt of one arm settled. */
export const settledReport = (
  facts: Facts,
  study: string,
  { instance, case: name }: Pick<StudyCase, "instance" | "case">,
  arm: "check" | "judge",
) =>
  facts.settlements.find(
    (one) =>
      one.study === study &&
      one.instance === instance &&
      one.case === name &&
      one.arm === arm &&
      one.number === 1,
  );

/** A stored finding with its words, or `null` when they have expired. */
function wordsOf(
  facts: Facts,
  study: string,
  { claimDigest, recommendationDigest, ...finding }: StoredFinding,
): Finding | null {
  const claim = facts.text(study, claimDigest);
  const recommendation = facts.text(study, recommendationDigest);
  return claim === null || recommendation === null
    ? null
    : { ...finding, claim, recommendation };
}

/** Both reports of one complete pair; `null` when a word of them has expired. */
function reportsOf(
  facts: Facts,
  study: string,
  one: StudyCase,
): PairReports | null {
  const judge = settledReport(facts, study, one, "judge");
  const read = (findings: readonly StoredFinding[] = []) =>
    findings.map((finding) => wordsOf(facts, study, finding));
  const check = read(settledReport(facts, study, one, "check")?.findings);
  const additions = read(judge?.findings);
  if (check.includes(null) || additions.includes(null)) return null;
  const decisions = new Map(
    judge?.dispositions.map(({ id, decision }) => [id, decision]),
  );
  return {
    instance: one.instance,
    case: one.case,
    base: one.base,
    head: one.head,
    scope: one.inputs[0]?.scope ?? "",
    evidence: one.inputs.map(({ id, content }) => ({
      id,
      digest: content,
      text: content === null ? null : facts.text(study, content),
    })),
    check: check as Finding[],
    assisted: assistedReport(
      check as Finding[],
      decisions,
      additions as Finding[],
    ),
  };
}

/** Whether a word of any report of the study has expired. */
export const hasExpiredWords = (facts: Facts, study: string): boolean =>
  facts.settlements.some(
    (one) =>
      one.study === study &&
      one.findings.some((finding) => wordsOf(facts, study, finding) === null),
  );

/** The cases of the study that have both reports. */
export function completeCases(
  facts: Facts,
  study: string,
  { cases }: StudyRecord,
): StudyCase[] {
  const incomplete = incompletePairs(facts, study);
  return cases.filter((one) => !incomplete.has(`${one.instance}/${one.case}`));
}

/** Both reports of every complete pair of the study, whichever cohort it is in. */
export function completePairs(
  facts: Facts,
  study: string,
  record: StudyRecord,
): Outcome<PairReports[], "expired-text"> {
  const pairs = completeCases(facts, study, record).map((one) =>
    reportsOf(facts, study, one),
  );
  const whole = pairs.filter((pair) => pair !== null);
  return whole.length === pairs.length
    ? ok(whole)
    : failed(
        "expired-text",
        "the words of a report have expired, so no packet can be made from the store",
      );
}
