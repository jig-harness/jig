// The seeded faults and the proof that each one is caught.
//
// Four faults are seeded in the model (Lean controls), and each must be caught
// two ways: the model's own trace of the control differs from its safe case,
// and the real storage with the matching guard broken differs from the model on
// that safe case. The contract stand-in's two behavioural faults must be caught
// one way, by the contract replay. Two more faults break a restore in the
// storage alone: the model opens a restore without a clock, so it has no
// control for them, and each names the step where it must show. Breaking a storage guard can take two source
// edits where a second check would refuse the step too.
//
// A run catches a fault only when its first difference is at the expected step
// and facet, and the answer there is the outcome the fault produces. Storage
// that breaks in another way differs elsewhere, or answers something else, and
// is not a catch. Neither is a build that throws, fails or times out.

import type { Fault as ContractFault } from "../../design/hub-contract/cases.ts";
import type { HubControl } from "../hub-admission-types.ts";
import { canonicalJson, type ReplayCase, safeCaseFor } from "./cases.ts";
import {
  type DecisionFacet,
  decisionFacet,
  type Difference,
  type Facet,
  modelDisagreement,
} from "./compare.ts";
import { withoutFields } from "./fields.ts";
import { type Replacement, buildMutatedStorage } from "./mutated-storage.ts";
import { storageSubject } from "./storage-subject.ts";
import { replayCase, type ReplaySubject, type SubjectRun } from "./subject.ts";

const STORAGE = "packages/hub/src/storage";

export interface StorageFault {
  replacements: Replacement[];
  note: string;
}

/** The guard broken in the storage for each model fault. */
export const STORAGE_FAULTS: Record<HubControl["fault"], StorageFault> = {
  anyGrant: {
    replacements: [
      {
        file: `${STORAGE}/replay.ts`,
        find: "if (!checkedGenerationAndGrant(db, input)) return grantStale;",
        replace: "if (false) return grantStale;",
      },
    ],
    note: "work admission accepts any enabled grant, not only the revision presented",
  },
  rivalAfterExpiry: {
    replacements: [
      {
        file: `${STORAGE}/work.ts`,
        find: `    body.targets.some(({ kind, id }) =>
      first(
        tx,
        sql\`SELECT 1 FROM exclusive_target WHERE p='work' AND resource_kind=\${kind} AND resource_id=\${id}\`,
      ),
    )
  )
    return refuse("exclusive-target-conflict");`,
        replace: 'false\n  )\n    return refuse("exclusive-target-conflict");',
      },
      {
        file: `${STORAGE}/work.ts`,
        find: "INSERT INTO exclusive_target(p,resource_kind,resource_id,work_id,attempt_no)",
        replace:
          "INSERT OR REPLACE INTO exclusive_target(p,resource_kind,resource_id,work_id,attempt_no)",
      },
    ],
    note: "a claim ignores the target an unresolved effect still holds; the table's primary key also refuses the second row, so the insert is loosened too",
  },
  regrantOnRecover: {
    replacements: [
      {
        file: `${STORAGE}/effects.ts`,
        find: 'if (!issuable.delete(receipt)) return failure("duplicate-operation");',
        replace: "issuable.delete(receipt);",
      },
    ],
    note: "a receipt is signable again after a restart: the single-use guard is gone",
  },
  bareReadSettles: {
    replacements: [
      {
        file: `${STORAGE}/settlement.ts`,
        find: "!overLimit && isLocalBurnAttestation(proof)",
        replace: "!overLimit",
      },
      {
        file: `${STORAGE}/settlement.ts`,
        find: "const verified = verifyLocalBurn(tx, binding, input.proof, input.publicKey);",
        replace: `const verified = { kind: "verified", links: [], tip: { seq: 1, digest: "sha256:" + "0".repeat(64) } } as unknown as ReturnType<typeof verifyLocalBurn> & { kind: "verified" };`,
      },
    ],
    note: "a bare absence read settles an effect: the proof shape check and the burn verification are both skipped, since the verification would refuse it too",
  },
};

/** Where a fault without a control in the model must show. */
export interface FaultSpec {
  case: string;
  step: number;
  facet: Facet;
  /** What the faulty layer answers there. */
  decision: DecisionFacet;
}

const RECOVER = `${STORAGE}/recover.ts`;

/** Guards of a restore broken in the storage. The model has no control for
    them, so each names the step of a case where it must show. */
export const RESTORE_FAULTS: Record<
  "restoreHoldsNothing" | "restoreForgetsReservations",
  StorageFault & FaultSpec
> = {
  restoreHoldsNothing: {
    replacements: [
      {
        file: RECOVER,
        find: 'if (options.reason === "restore" || fresh) {',
        replace: "if (fresh) {",
      },
    ],
    note: "a restore moves the fence and writes no quarantine",
    case: "quarantine",
    step: 2,
    facet: "state",
    decision: { kind: "ack" },
  },
  restoreForgetsReservations: {
    replacements: [
      {
        file: RECOVER,
        find: 'safeInteger(now + 360_000, "minimum quarantine deadline")',
        replace: 'safeInteger(now + 1, "minimum quarantine deadline")',
      },
      {
        file: RECOVER,
        find: `COALESCE((SELECT max(expires_ms) FROM effect WHERE p='work'
            AND status='reserved'),0)`,
        replace: "0",
      },
    ],
    note: "a restore reopens while a reservation can still be consumed: the six minutes and the wait for the last reservation are both gone, since either one would hold it",
    case: "premature_restore_open",
    step: 3,
    facet: "decision",
    decision: { kind: "ack" },
  },
};

/** Where each behavioural fault of the contract stand-in must show. */
export const CONTRACT_FAULTS: Record<"grant" | "refusal", FaultSpec> = {
  grant: {
    case: "widened_grant_live_lease",
    step: 3,
    facet: "decision",
    decision: { kind: "admitted", invocation: 7 },
  },
  refusal: {
    case: "competing_attempts",
    step: 4,
    facet: "decision",
    decision: { kind: "admitted", invocation: 8 },
  },
};

export type FaultLayer = "model" | "contract" | "storage";

/** Where a fault must show, and the answer it must produce there. */
export interface ExpectedCatch {
  step: number;
  facets: Facet[];
  decision: DecisionFacet;
}

export interface FaultResult {
  fault: string;
  layer: FaultLayer;
  case: string;
  expected: ExpectedCatch;
  caught: boolean;
  difference?: Difference;
  /** Why a run was not a catch: a thrown error, a build failure, no difference. */
  reason?: string;
  run?: SubjectRun;
  clean?: SubjectRun;
  mutation?: Replacement[];
}

const at = (step: number) => `step ${step}`;

/** The difference that proves the fault, or why the run does not prove it. */
function judge(
  run: SubjectRun,
  expected: ExpectedCatch,
  gaps: ReplaySubject["fieldGaps"],
): Difference | { reason: string } {
  const first = run.steps.find((s) => s.differences.length > 0);
  if (first === undefined)
    return { reason: "no compared difference on any step" };
  if (first.index !== expected.step)
    return {
      reason: `the first difference is at ${at(first.index)}, not ${at(expected.step)}`,
    };
  const difference = first.differences.find((d) =>
    expected.facets.includes(d.facet),
  );
  if (difference === undefined)
    return {
      reason: `no compared difference on ${expected.facets.join("/")} at ${at(expected.step)}`,
    };
  const produced = canonicalJson(
    withoutFields({ decision: expected.decision }, gaps).decision,
  );
  const answered = canonicalJson(first.observed.decision);
  return answered === produced
    ? difference
    : {
        reason: `the answer at ${at(expected.step)} is ${answered}, not the ${produced} the fault produces`,
      };
}

/** Where the model's control of a fault departs from its safe case. */
function controlCatch(
  control: ReplayCase,
  safe: ReplayCase,
): ExpectedCatch | undefined {
  const found = modelDisagreement(control, safe);
  const decision = control.steps[found?.step ?? -1]?.decision;
  return found && decision
    ? { ...found, decision: decisionFacet(decision) }
    : undefined;
}

const NOWHERE: ExpectedCatch = {
  step: -1,
  facets: [],
  decision: { kind: "none" },
};

export function modelFaults(cases: readonly ReplayCase[]): FaultResult[] {
  return cases
    .filter((c) => c.fault !== "none")
    .map((control) => {
      const safe = safeCaseFor(control, cases);
      const found = controlCatch(control, safe);
      return {
        fault: control.fault,
        layer: "model" as const,
        case: safe.name,
        expected: found ?? NOWHERE,
        caught: found !== undefined,
        ...(found ? {} : { reason: "the control matches its safe case" }),
      };
    });
}

async function guarded(
  fault: string,
  layer: FaultLayer,
  safe: ReplayCase,
  expected: ExpectedCatch,
  gaps: ReplaySubject["fieldGaps"],
  run: () => Promise<{ faulty: SubjectRun; clean: SubjectRun }>,
): Promise<FaultResult> {
  const base = { fault, layer, case: safe.name, expected };
  try {
    const { faulty, clean } = await run();
    const problems = [...clean.problems, ...faulty.problems];
    if (problems.length > 0)
      return {
        ...base,
        caught: false,
        reason: problems.join("; "),
        run: faulty,
        clean,
      };
    if (clean.steps.some((s) => s.differences.length > 0))
      return {
        ...base,
        caught: false,
        reason: "the unbroken layer already differs",
        run: faulty,
        clean,
      };
    const found = judge(faulty, expected, gaps);
    return "reason" in found
      ? { ...base, caught: false, reason: found.reason, run: faulty, clean }
      : { ...base, caught: true, difference: found, run: faulty, clean };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ...base, caught: false, reason: `the run threw: ${message}` };
  }
}

/** A safe case replayed through a storage build with a guard broken, beside
    its replay through the unbroken storage. */
async function throughMutation(
  root: string,
  replacements: readonly Replacement[],
  safe: ReplayCase,
  clean: ReplaySubject,
) {
  const built = await buildMutatedStorage(root, replacements);
  try {
    return {
      faulty: await replayCase(
        storageSubject(built.module, "storage(mutated)"),
        safe,
      ),
      clean: await replayCase(clean, safe),
    };
  } finally {
    built.cleanup();
  }
}

/** Replay each safe case through the storage with its guard broken. */
export async function storageFaults(
  root: string,
  cases: readonly ReplayCase[],
  clean: ReplaySubject,
  faults: Record<string, StorageFault> = STORAGE_FAULTS,
): Promise<FaultResult[]> {
  const work = cases
    .filter((c) => c.fault !== "none")
    .flatMap((control) => {
      const spec = faults[control.fault];
      if (spec === undefined) return [];
      const safe = safeCaseFor(control, cases);
      const expected = controlCatch(control, safe) ?? NOWHERE;
      return [{ control, spec, safe, expected }];
    });
  return await Promise.all(
    work.map(async ({ control, spec, safe, expected }) => {
      const result = await guarded(
        control.fault,
        "storage",
        safe,
        expected,
        clean.fieldGaps,
        () => throughMutation(root, spec.replacements, safe, clean),
      );
      return { ...result, mutation: spec.replacements };
    }),
  );
}

const uncaught = (fault: string, layer: FaultLayer, spec: FaultSpec) => ({
  fault,
  layer,
  case: spec.case,
  expected: expectedFrom(spec),
  caught: false,
  reason: "the case is not in the vectors",
});

const expectedFrom = ({ step, facet, decision }: FaultSpec): ExpectedCatch => ({
  step,
  facets: [facet],
  decision,
});

/** Replay the named case through the storage with a guard of the restore
    broken. */
export async function restoreFaults(
  root: string,
  cases: readonly ReplayCase[],
  clean: ReplaySubject,
  faults: Record<string, StorageFault & FaultSpec> = RESTORE_FAULTS,
): Promise<FaultResult[]> {
  return await Promise.all(
    Object.entries(faults).map(async ([fault, spec]) => {
      const safe = cases.find((c) => c.name === spec.case);
      if (!safe) return uncaught(fault, "storage", spec);
      const result = await guarded(
        fault,
        "storage",
        safe,
        expectedFrom(spec),
        clean.fieldGaps,
        () => throughMutation(root, spec.replacements, safe, clean),
      );
      return { ...result, mutation: spec.replacements };
    }),
  );
}

/** Replay the named case through the contract stand-in with a fault. */
export async function contractFaults(
  cases: readonly ReplayCase[],
  make: (faults: readonly ContractFault[]) => ReplaySubject,
  specs: Record<string, FaultSpec> = CONTRACT_FAULTS,
): Promise<FaultResult[]> {
  const out: FaultResult[] = [];
  for (const [fault, spec] of Object.entries(specs)) {
    const safe = cases.find((c) => c.name === spec.case);
    if (!safe) {
      out.push(uncaught(fault, "contract", spec));
      continue;
    }
    const clean = make([]);
    out.push(
      await guarded(
        fault,
        "contract",
        safe,
        expectedFrom(spec),
        clean.fieldGaps,
        async () => ({
          faulty: await replayCase(make([fault as ContractFault]), safe),
          clean: await replayCase(clean, safe),
        }),
      ),
    );
  }
  return out;
}
