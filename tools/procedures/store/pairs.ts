/**
 * Attempts and pairs, derived from facts. A pair is one case's first check
 * attempt with its first judge attempt; it is complete only when both
 * completed on the same complete required inputs, the judge was given the
 * check report that was settled, and the judge answered every baseline
 * finding exactly once. Pairs are counted per study, instance, cohort and
 * basis and never pooled. Retries and incomplete pairs are listed apart, and
 * nothing here grades a finding: that is a later, blinded step.
 */
import type { Facts, StoredFinding, StoredSettlement } from "./facts.ts";
import { normalizeCause, normalizeScope } from "./identity.ts";
import type { StudyCase } from "./records.ts";

export interface AttemptRow {
  study: string;
  instance: string;
  case: string;
  arm: "check" | "judge";
  number: number;
  status: "complete" | "incomplete" | "unsettled";
  reason: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  elapsedMs: number | null;
  reservedMicroUsd: number | null;
  chargeMicroUsd: number | null;
  chargeState: "settled" | "reconciled" | "unresolved";
  /** Local ids of the findings the attempt reported (a check's findings, a judge's additions). */
  findings: string[];
}

export interface Counts {
  retained: number;
  uncertain: number;
  dismissed: number;
  added: number;
}

export interface PairBucket {
  study: string;
  instance: string;
  cohort: string;
  basis: string;
  cases: number;
  complete: number;
  counts: Counts;
  incomplete: { case: string; reasons: string[] }[];
}

export interface Retry {
  study: string;
  instance: string;
  case: string;
  arm: "check" | "judge";
  number: number;
  status: AttemptRow["status"];
  chargeMicroUsd: number | null;
}

type Key = Pick<AttemptRow, "study" | "instance" | "case" | "arm" | "number">;

const keyOf = (item: Key) =>
  [item.study, item.instance, item.case, item.arm, item.number].join("|");

/** Every attempt that was reserved, settled or reconciled, in key order. */
export function deriveAttempts(facts: Facts): AttemptRow[] {
  const rows = new Map<string, AttemptRow>();
  const row = (item: Key): AttemptRow => {
    const key = keyOf(item);
    let found = rows.get(key);
    if (found === undefined) {
      found = {
        study: item.study,
        instance: item.instance,
        case: item.case,
        arm: item.arm,
        number: item.number,
        status: "unsettled",
        reason: null,
        startedAt: null,
        finishedAt: null,
        elapsedMs: null,
        reservedMicroUsd: null,
        chargeMicroUsd: null,
        chargeState: "unresolved",
        findings: [],
      };
      rows.set(key, found);
    }
    return found;
  };
  for (const item of facts.reservations) {
    const target = row(item);
    target.startedAt = item.startedAt;
    target.reservedMicroUsd = item.reservedMicroUsd;
  }
  for (const item of facts.settlements) {
    const target = row(item);
    target.status = item.outcome;
    target.reason = item.reason;
    target.finishedAt = item.finishedAt;
    target.elapsedMs = item.elapsedMs;
    target.findings = item.findings.map((finding) => finding.id);
    if (item.chargeMicroUsd !== null) {
      target.chargeMicroUsd = item.chargeMicroUsd;
      target.chargeState = "settled";
    }
  }
  for (const item of facts.reconciliations) {
    // The provider's reconciled usage stands over the settlement's own
    // figure, whichever arrived first.
    const target = row(item);
    target.chargeMicroUsd = item.chargeMicroUsd;
    target.chargeState = "reconciled";
  }
  return [...rows.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, value]) => value);
}

export function deriveRetries(attempts: readonly AttemptRow[]): Retry[] {
  return attempts
    .filter((item) => item.number > 1)
    .map((item) => ({
      study: item.study,
      instance: item.instance,
      case: item.case,
      arm: item.arm,
      number: item.number,
      status: item.status,
      chargeMicroUsd: item.chargeMicroUsd,
    }));
}

function armProblem(
  arm: string,
  attempt: AttemptRow | undefined,
): string | null {
  if (attempt === undefined) return `${arm} attempt 1 was never started`;
  if (attempt.status === "unsettled") return `${arm} attempt 1 is not settled`;
  if (attempt.status === "incomplete")
    return `${arm} attempt 1 is incomplete: ${attempt.reason ?? "no reason recorded"}`;
  return null;
}

function inputProblems(item: StudyCase): string[] {
  return item.inputs
    .filter((input) => input.required && input.coverage !== "complete")
    .map((input) => `required input ${input.id} coverage is ${input.coverage}`);
}

/** Why the two first attempts' results do not make a pair, or null. */
function coverageProblem(
  check: StoredSettlement,
  judge: StoredSettlement,
): string | null {
  if (judge.checkReportDigest !== check.reportDigest)
    return "the judge was given a different check report than the one settled";
  const baseline = check.findings.map((finding) => finding.id).sort();
  if (judge.findings.some((finding) => baseline.includes(finding.id)))
    return "a judge's addition repeats a baseline finding's id";
  const answered = judge.dispositions.map((item) => item.id).sort();
  return JSON.stringify(baseline) === JSON.stringify(answered)
    ? null
    : "the judge's dispositions do not cover each baseline finding exactly once";
}

function settlementOf(
  facts: Facts,
  item: StudyCase,
  study: string,
  arm: "check" | "judge",
) {
  return facts.settlements.find(
    (found) =>
      found.study === study &&
      found.instance === item.instance &&
      found.case === item.case &&
      found.arm === arm &&
      found.number === 1,
  );
}

/** The distinct-cause key: scope, cause and recommendation. */
function groupKey(finding: StoredFinding): string {
  return JSON.stringify([
    normalizeScope(finding.scope),
    normalizeCause(finding.cause),
    finding.recommendationDigest,
  ]);
}

const PRECEDENCE = ["dismissed", "uncertain", "retained"] as const;

/**
 * Count one pair's baseline advice by what the judge left of it, and the
 * advice only the judge gave. Advice the judge dismissed and then gave itself
 * is in both reports, so it is retained: neither a dismissal nor an addition.
 */
function countPair(
  check: StoredSettlement,
  judge: StoredSettlement,
  counts: Counts,
): void {
  const decisions = new Map(
    judge.dispositions.map((item) => [item.id, item.decision]),
  );
  const groups = new Map<string, (typeof PRECEDENCE)[number]>();
  for (const finding of check.findings) {
    const decision = decisions.get(finding.id);
    const bucket =
      decision === "confirm"
        ? "retained"
        : decision === "uncertain"
          ? "uncertain"
          : "dismissed";
    const key = groupKey(finding);
    const held = groups.get(key);
    if (
      held === undefined ||
      PRECEDENCE.indexOf(bucket) > PRECEDENCE.indexOf(held)
    )
      groups.set(key, bucket);
  }
  for (const key of new Set(judge.findings.map(groupKey))) {
    const held = groups.get(key);
    if (held === undefined) counts.added += 1;
    else if (held === "dismissed") groups.set(key, "retained");
  }
  for (const bucket of groups.values()) counts[bucket] += 1;
}

function pairReasons(
  facts: Facts,
  item: StudyCase,
  study: string,
  attempts: Map<string, AttemptRow>,
): {
  reasons: string[];
  check: StoredSettlement | undefined;
  judge: StoredSettlement | undefined;
} {
  const first = (arm: "check" | "judge") =>
    attempts.get(
      keyOf({
        study,
        instance: item.instance,
        case: item.case,
        arm,
        number: 1,
      }),
    );
  const reasons = [
    armProblem("check", first("check")),
    armProblem("judge", first("judge")),
    ...inputProblems(item),
  ].filter((reason): reason is string => reason !== null);
  const began = first("judge")?.startedAt;
  const ended = first("check")?.finishedAt;
  if (began != null && ended != null && began < ended)
    reasons.push("the judge started before the check ended");
  const check = settlementOf(facts, item, study, "check");
  const judge = settlementOf(facts, item, study, "judge");
  if (reasons.length === 0 && check !== undefined && judge !== undefined) {
    const problem = coverageProblem(check, judge);
    if (problem !== null) reasons.push(problem);
  }
  return { reasons, check, judge };
}

/** Pairs per study, instance, cohort and basis. */
export function derivePairs(
  facts: Facts,
  attempts: readonly AttemptRow[],
): PairBucket[] {
  const byKey = new Map(attempts.map((item) => [keyOf(item), item]));
  const buckets = new Map<string, PairBucket>();
  for (const study of facts.studies)
    for (const item of study.record.cases) {
      const key = [study.id, item.instance, item.cohort, item.basis].join("|");
      let bucket = buckets.get(key);
      if (bucket === undefined) {
        bucket = {
          study: study.id,
          instance: item.instance,
          cohort: item.cohort,
          basis: item.basis,
          cases: 0,
          complete: 0,
          counts: { retained: 0, uncertain: 0, dismissed: 0, added: 0 },
          incomplete: [],
        };
        buckets.set(key, bucket);
      }
      bucket.cases += 1;
      const { reasons, check, judge } = pairReasons(
        facts,
        item,
        study.id,
        byKey,
      );
      if (reasons.length > 0)
        bucket.incomplete.push({ case: item.case, reasons });
      else if (check !== undefined && judge !== undefined) {
        bucket.complete += 1;
        countPair(check, judge, bucket.counts);
      }
    }
  return [...buckets.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, value]) => value);
}
