/**
 * Synthetic records for the store's tests: one study with an incident case
 * and a control case, and builders for each record type. Nothing here comes
 * from a real repository.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Defect } from "../../../plugin/shared/outcome.ts";
import { canonicalJson } from "./identity.ts";
import type { RecordResult } from "./ingest.ts";
import { openStore, type Store } from "./store.ts";

export const REPOSITORY = "example/app";

export function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export interface Overrides {
  [key: string]: unknown;
}

function input(id: string, extra: Overrides = {}): Overrides {
  return {
    id,
    reader: id === "P" ? "changed_paths" : `reader-${id}`,
    readerVersion: "1",
    repository: REPOSITORY,
    revision: "d1",
    scope: "progress_review.enabled",
    observedAt: "2026-12-16T00:00:00.000Z",
    content: sha(`input ${id}`),
    required: true,
    coverage: "complete",
    gap: null,
    ...extra,
  };
}

function studyCase(id: string, extra: Overrides = {}): Overrides {
  return {
    instance: "machine-defaults",
    case: id,
    cohort: "ordinary",
    basis: "simulated",
    base: "d0",
    head: "d1",
    headCommitTime: "2026-12-10T00:00:00.000Z",
    snapshot: sha(`snapshot ${id}`),
    inputs: [input("P"), input("R"), input("S")],
    ...extra,
  };
}

export function study(extra: Overrides = {}): Overrides {
  return {
    version: 1,
    type: "study",
    repository: REPOSITORY,
    protocol: { reference: "docs/procedure-pilot.md", digest: sha("protocol") },
    sealedAt: "2026-12-16T00:00:00.000Z",
    sources: [{ name: "jig", revision: "798f8b3f1c66" }],
    instances: [
      {
        instance: "machine-defaults",
        definition: sha("definition"),
        assets: [{ path: "defaults.ts", digest: sha("defaults.ts") }],
        settings: sha("settings"),
        input: sha("input"),
        profile: sha("profile"),
      },
    ],
    cases: [studyCase("D"), studyCase("E", { cohort: "control" })],
    exclusions: [
      { instance: "machine-defaults", case: "X", reason: "no mapped setting" },
    ],
    ...extra,
  };
}

export { studyCase };

export function finding(id: string, extra: Overrides = {}): Overrides {
  return {
    id,
    kind: "default",
    scope: "progress_review.enabled",
    cause: "stale-default",
    evidence: ["R", "S"],
    claim: "The reference says on. Omission disables review.",
    recommendation: "Document the default as off.",
    ...extra,
  };
}

export function checkReport(
  caseId: string,
  findings: Overrides[],
  status = "complete",
): Overrides {
  return { version: 1, case: caseId, status, findings };
}

export function judgeReport(
  caseId: string,
  dispositions: Overrides[],
  additions: Overrides[] = [],
): Overrides {
  return {
    version: 1,
    case: caseId,
    status: "complete",
    dispositions,
    additions,
  };
}

export function disposition(id: string, decision = "confirm"): Overrides {
  return {
    id,
    decision,
    evidence: ["R"],
    reason: `The judge says ${decision} for ${id}.`,
  };
}

export function reservation(
  studyId: string,
  arm: "check" | "judge",
  extra: Overrides = {},
): Overrides {
  return {
    version: 1,
    type: "reservation",
    study: studyId,
    instance: "machine-defaults",
    case: "D",
    arm,
    number: 1,
    startedAt: "2026-12-16T01:00:00.000Z",
    reservedMicroUsd: 500_000,
    ...extra,
  };
}

export function settlement(
  studyId: string,
  arm: "check" | "judge",
  report: Overrides | null,
  extra: Overrides = {},
): Overrides {
  return {
    version: 1,
    type: "settlement",
    study: studyId,
    instance: "machine-defaults",
    case: "D",
    arm,
    number: 1,
    outcome: "complete",
    reason: null,
    finishedAt: "2026-12-16T01:02:00.000Z",
    elapsedMs: 120_000,
    chargeMicroUsd: 120_000,
    report,
    ...(arm === "judge" ? { checkReportDigest: null } : {}),
    ...extra,
  };
}

/** The digest the judge must carry for a check report. */
export function reportDigest(report: Overrides): string {
  return sha(canonicalJson(report));
}

export function judgeSettlement(
  studyId: string,
  check: Overrides,
  report: Overrides,
  extra: Overrides = {},
): Overrides {
  return settlement(studyId, "judge", report, {
    checkReportDigest: reportDigest(check),
    ...extra,
  });
}

export const GOAL = {
  effect: "The documented default matches behaviour",
  scope: "progress_review.enabled",
  baseline: {
    value: 4,
    unit: "stale-settings",
    window: {
      from: "2026-11-01T00:00:00.000Z",
      to: "2026-11-30T00:00:00.000Z",
    },
  },
  direction: "decrease",
  regressionTolerance: 0.1,
  comparisonWindow: {
    from: "2026-12-18T00:00:00.000Z",
    to: "2026-12-24T00:00:00.000Z",
  },
  owner: "example/maintainers",
  dueDate: "2026-12-30T00:00:00.000Z",
  reconsider: ["the reader changes"],
};

export function intervention(
  findingId: string,
  extra: Overrides = {},
): Overrides {
  return {
    version: 1,
    type: "intervention",
    finding: findingId,
    intervention: {
      repository: REPOSITORY,
      change: "pr-12",
      at: "2026-12-17T00:00:00.000Z",
    },
    goal: GOAL,
    correctedRevision: "c1",
    requiredProbes: ["omission", "explicit"],
    reopening: "Reopen when the stale default is seen again.",
    ...extra,
  };
}

export function recheck(interventionKey: string, extra: Overrides = {}) {
  return {
    version: 1,
    type: "recheck",
    intervention: interventionKey,
    at: "2026-12-20T00:00:00.000Z",
    revision: "c1",
    scope: "progress_review.enabled",
    source: "live",
    coverage: "complete",
    gap: null,
    probes: [
      { probe: "omission", result: "pass", evidence: ["R"] },
      { probe: "explicit", result: "pass", evidence: ["S"] },
    ],
    ...extra,
  } satisfies Overrides;
}

export function disp(
  studyId: string,
  findingId: string,
  decision: "accepted" | "rejected" | "deferred",
  extra: Overrides = {},
): Overrides {
  return {
    version: 1,
    type: "disposition",
    finding: findingId,
    observation: {
      study: studyId,
      instance: "machine-defaults",
      case: "D",
      arm: "check",
      number: 1,
      finding: "A",
    },
    decision,
    reason: `Decision ${decision}.`,
    date: "2026-12-17T00:00:00.000Z",
    revisit: "when the reader changes",
    ...extra,
  };
}

export function revisit(findingId: string, extra: Overrides = {}): Overrides {
  return {
    version: 1,
    type: "revisit",
    finding: findingId,
    metAt: "2026-12-19T00:00:00.000Z",
    evidence: ["the reader changed in c9"],
    ...extra,
  };
}

export function bundle(
  studyId: string,
  content: string,
  extra: Overrides = {},
): Overrides {
  return {
    version: 1,
    type: "bundle",
    study: studyId,
    digest: sha(content),
    at: "2026-12-16T00:30:00.000Z",
    content,
    ...extra,
  };
}

/** A fresh scratch directory, resolved through links. */
export function scratch(prefix = "procs-"): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/** The example repository's store in a fresh home, or the given one. */
export function openExample(home: string = scratch()): Store {
  const opened = openStore(REPOSITORY, { JIG_HOME: home });
  if (!opened.ok) throw new Defect(opened.failure.reason);
  return opened.value;
}

/** Record a fact that must be accepted. */
export function put(store: Store, raw: unknown): RecordResult {
  const recorded = store.record(raw);
  if (!recorded.ok)
    throw new Defect(`${recorded.failure.code}: ${recorded.failure.reason}`);
  return recorded.value;
}

/** Reserve the attempt a settlement is for, then settle it. */
export function settle(store: Store, raw: Overrides): RecordResult {
  put(
    store,
    reservation(String(raw.study), raw.arm as "check" | "judge", {
      case: raw.case,
      number: raw.number,
    }),
  );
  return put(store, raw);
}

/** The code a fact is refused with. */
export function refusal(store: Store, raw: unknown): string {
  const recorded = store.record(raw);
  if (recorded.ok) throw new Defect("expected a refusal");
  return recorded.failure.code;
}
