/** Reads the complete pairs of a sealed study back from the store, as both reports stood when they were settled. */
import { failed, ok, type Outcome } from "../../../plugin/shared/outcome.ts";
import type { Finding } from "../responses.ts";
import type { Facts, StoredFinding } from "../store/facts.ts";
import { deriveAttempts, derivePairs } from "../store/pairs.ts";
import type { StudyCase, StudyRecord } from "../store/records.ts";
import { assistedReport, type PairReports } from "./packet.ts";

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

/** Both reports of every complete pair of the study, whichever cohort it is in. */
export function completePairs(
  facts: Facts,
  study: string,
  { cases }: StudyRecord,
): Outcome<PairReports[], "expired-text"> {
  const incomplete = incompletePairs(facts, study);
  const pairs = cases
    .filter((one) => !incomplete.has(`${one.instance}/${one.case}`))
    .map((one) => reportsOf(facts, study, one));
  const whole = pairs.filter((pair) => pair !== null);
  return whole.length === pairs.length
    ? ok(whole)
    : failed(
        "expired-text",
        "the words of a report have expired, so no packet can be made from the store",
      );
}
