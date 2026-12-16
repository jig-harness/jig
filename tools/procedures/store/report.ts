/**
 * The report model: one read transaction builds one model, `report.json`
 * is that model and `report.md` is a pure function of it (`markdown.ts`).
 * Both carry the store revision, a counter every changing transaction
 * increments, and the as-of instant, so a reader knows exactly which
 * committed state and moment they describe.
 *
 * The model leads with new or changed findings, then outstanding decisions,
 * interventions awaiting measurement (overdue first), reopened, rejected,
 * resolved, every finding, pairs, incomplete attempts, costs and missing evidence.
 */
import { isoFromMs } from "../../../plugin/shared/time.ts";
import type { Facts } from "./facts.ts";
import {
  type FindingRow,
  deriveFindings,
  findingScopes,
  observationsOf,
} from "./findings.ts";
import { type OutcomeRow, deriveOutcomes } from "./outcomes.ts";
import {
  type AttemptRow,
  type PairBucket,
  type Retry,
  deriveAttempts,
  derivePairs,
  deriveRetries,
} from "./pairs.ts";

export interface MissingBundle {
  study: string;
  digest: string;
  state: "missing" | "expired" | "damaged";
  neededBy: string[];
  /** The `instance/case` comparisons that cannot be reproduced without it. */
  irreproducible: string[];
}

export interface Costs {
  chargedMicroUsd: number;
  retryMicroUsd: number;
  heldMicroUsd: number;
  unresolvedAttempts: number;
  /** Per study and procedure instance, never pooled across studies. */
  byInstance: {
    study: string;
    instance: string;
    chargedMicroUsd: number;
    unresolvedAttempts: number;
  }[];
}

export interface ReportModel {
  version: 1;
  repository: string;
  asOf: string;
  storeRevision: number;
  studies: {
    id: string;
    sealedAt: string;
    protocol: string;
    cases: number;
    exclusions: { instance: string; case: string; reason: string }[];
  }[];
  findings: FindingRow[];
  sections: {
    newOrChanged: string[];
    outstandingDecisions: string[];
    awaitingMeasurement: string[];
    reopened: string[];
    rejected: string[];
    resolved: string[];
  };
  interventions: OutcomeRow[];
  pairs: PairBucket[];
  retries: Retry[];
  attempts: AttemptRow[];
  costs: Costs;
  missingEvidence: MissingBundle[];
}

function costsOf(attempts: readonly AttemptRow[]): Costs {
  const byInstance = new Map<string, Costs["byInstance"][number]>();
  const costs: Costs = {
    chargedMicroUsd: 0,
    retryMicroUsd: 0,
    heldMicroUsd: 0,
    unresolvedAttempts: 0,
    byInstance: [],
  };
  for (const item of attempts) {
    const key = `${item.study}|${item.instance}`;
    const row = byInstance.get(key) ?? {
      study: item.study,
      instance: item.instance,
      chargedMicroUsd: 0,
      unresolvedAttempts: 0,
    };
    byInstance.set(key, row);
    if (item.chargeState === "unresolved") {
      costs.unresolvedAttempts += 1;
      row.unresolvedAttempts += 1;
      costs.heldMicroUsd += item.reservedMicroUsd ?? 0;
      continue;
    }
    const charge = item.chargeMicroUsd ?? 0;
    costs.chargedMicroUsd += charge;
    row.chargedMicroUsd += charge;
    if (item.number > 1) costs.retryMicroUsd += charge;
  }
  costs.byInstance = [...byInstance.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, row]) => row);
  return costs;
}

function missingOf(facts: Facts): MissingBundle[] {
  const present = new Map(
    facts.bundles.map((item) => [`${item.study}|${item.digest}`, item.state]),
  );
  const wanted = new Map<
    string,
    { study: string; digest: string; by: Set<string>; cases: Set<string> }
  >();
  const want = (study: string, digest: string, by: string, caseKey: string) => {
    const key = `${study}|${digest}`;
    const entry = wanted.get(key) ?? {
      study,
      digest,
      by: new Set(),
      cases: new Set(),
    };
    entry.by.add(by);
    entry.cases.add(caseKey);
    wanted.set(key, entry);
  };
  for (const study of facts.studies)
    for (const item of study.record.cases) {
      const caseKey = `${item.instance}/${item.case}`;
      want(study.id, item.snapshot, `snapshot of ${caseKey}`, caseKey);
      for (const input of item.inputs)
        want(
          study.id,
          input.content,
          `input ${input.id} of ${caseKey}`,
          caseKey,
        );
    }
  for (const item of facts.settlements) {
    const caseKey = `${item.instance}/${item.case}`;
    const where = `${item.arm} attempt ${item.number} of ${caseKey}`;
    for (const finding of item.findings) {
      want(
        item.study,
        finding.claimDigest,
        `claim ${finding.id} in ${where}`,
        caseKey,
      );
      want(
        item.study,
        finding.recommendationDigest,
        `recommendation ${finding.id} in ${where}`,
        caseKey,
      );
    }
    for (const disposition of item.dispositions)
      want(
        item.study,
        disposition.reasonDigest,
        `reason ${disposition.id} in ${where}`,
        caseKey,
      );
  }
  return [...wanted.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .flatMap(([key, entry]) => {
      const state = present.get(key);
      if (state === "present") return [];
      return [
        {
          study: entry.study,
          digest: entry.digest,
          state: state ?? ("missing" as const),
          neededBy: [...entry.by].sort(),
          irreproducible: [...entry.cases].sort(),
        },
      ];
    });
}

function sectionsOf(
  findings: FindingRow[],
  interventions: OutcomeRow[],
): ReportModel["sections"] {
  const ids = (keep: (row: FindingRow) => boolean) =>
    findings.filter(keep).map((row) => row.id);
  const waiting = interventions
    .filter((row) => row.verdict === "pending" || row.verdict === "overdue")
    .sort((a, b) =>
      a.verdict === b.verdict
        ? a.key < b.key
          ? -1
          : 1
        : a.verdict === "overdue"
          ? -1
          : 1,
    )
    .map((row) => row.key);
  return {
    newOrChanged: ids(
      (row) =>
        (row.novelty === "new" || row.novelty === "changed") &&
        row.status !== "rejected" &&
        row.status !== "resolved",
    ),
    outstandingDecisions: ids(
      (row) =>
        row.status === "outstanding" &&
        (row.decision === null || row.decision.decision === "deferred"),
    ),
    awaitingMeasurement: waiting,
    reopened: ids((row) => row.status === "reopened"),
    rejected: ids((row) => row.status === "rejected"),
    resolved: ids((row) => row.status === "resolved"),
  };
}

/** Build the whole model from facts read in one transaction. */
export function buildModel(facts: Facts): ReportModel {
  const observations = observationsOf(facts);
  const findings = deriveFindings(facts, observations);
  const scopes = findingScopes(observations);
  const interventions = deriveOutcomes(facts, (id) => scopes.get(id) ?? null);
  const attempts = deriveAttempts(facts);
  return {
    version: 1,
    repository: facts.repository,
    asOf: isoFromMs(facts.asOfMs),
    storeRevision: facts.revision,
    studies: facts.studies
      .map((study) => ({
        id: study.id,
        sealedAt: study.record.sealedAt,
        protocol: study.record.protocol.reference,
        cases: study.record.cases.length,
        exclusions: study.record.exclusions,
      }))
      .sort((a, b) =>
        a.sealedAt === b.sealedAt
          ? a.id < b.id
            ? -1
            : 1
          : a.sealedAt < b.sealedAt
            ? -1
            : 1,
      ),
    findings,
    sections: sectionsOf(findings, interventions),
    interventions,
    pairs: derivePairs(facts, attempts),
    retries: deriveRetries(attempts),
    attempts,
    costs: costsOf(attempts),
    missingEvidence: missingOf(facts),
  };
}
