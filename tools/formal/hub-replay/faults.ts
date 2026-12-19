// The seeded faults and the proof that each one is caught.
//
// Four faults are seeded in the model (Lean controls). Each must be caught
// three ways: the model's own trace of the control differs from its safe case;
// the real storage with one guard broken differs from the model on that safe
// case; and, for the contract stand-in, its two behavioural faults differ from
// the model. A fault is caught only by a compared difference on the expected
// case, step and facet. A build that throws, fails to build or times out is
// reported as not caught.

import type { Fault as ContractFault } from "../../design/hub-contract/cases.ts";
import type { HubControl } from "../hub-admission-types.ts";
import { type ReplayCase, safeCaseFor } from "./cases.ts";
import { type Difference, type Facet, modelDisagreement } from "./compare.ts";
import { type Replacement, buildMutatedStorage } from "./mutated-storage.ts";
import { storageSubject } from "./storage-subject.ts";
import { replayCase, type ReplaySubject, type SubjectRun } from "./subject.ts";

const STORAGE = "packages/hub/src/storage";

export interface StorageFault {
  replacements: Replacement[];
  note: string;
}

/** The one guard broken in the storage for each model fault. */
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

export interface ContractFaultSpec {
  case: string;
  step: number;
  facet: Facet;
}

/** Where each behavioural fault of the contract stand-in must show. */
export const CONTRACT_FAULTS: Record<"grant" | "refusal", ContractFaultSpec> = {
  grant: { case: "widened_grant_live_lease", step: 3, facet: "decision" },
  refusal: { case: "competing_attempts", step: 4, facet: "decision" },
};

export type FaultLayer = "model" | "contract" | "storage";

export interface FaultResult {
  fault: string;
  layer: FaultLayer;
  case: string;
  expected: { step: number; facets: Facet[] };
  caught: boolean;
  difference?: Difference;
  /** Why a run was not a catch: a thrown error, a build failure, no difference. */
  reason?: string;
  run?: SubjectRun;
  clean?: SubjectRun;
  mutation?: Replacement[];
}

function matching(
  run: SubjectRun,
  expected: { step: number; facets: Facet[] },
): Difference | undefined {
  return run.steps
    .flatMap((s) => s.differences)
    .find((d) => d.step === expected.step && expected.facets.includes(d.facet));
}

export function modelFaults(cases: readonly ReplayCase[]): FaultResult[] {
  return cases
    .filter((c) => c.fault !== "none")
    .map((control) => {
      const safe = safeCaseFor(control, cases);
      const found = modelDisagreement(control, safe);
      return {
        fault: control.fault,
        layer: "model" as const,
        case: safe.name,
        expected: found ?? { step: -1, facets: [] },
        caught: found !== undefined,
        ...(found ? {} : { reason: "the control matches its safe case" }),
      };
    });
}

async function guarded(
  fault: string,
  layer: FaultLayer,
  safe: ReplayCase,
  expected: { step: number; facets: Facet[] },
  run: () => Promise<{ faulty: SubjectRun; clean: SubjectRun }>,
): Promise<FaultResult> {
  const base = { fault, layer, case: safe.name, expected };
  try {
    const { faulty, clean } = await run();
    const difference = matching(faulty, expected);
    if (clean.steps.some((s) => s.differences.length > 0))
      return {
        ...base,
        caught: false,
        reason: "the unbroken layer already differs",
        run: faulty,
        clean,
      };
    return difference
      ? { ...base, caught: true, difference, run: faulty, clean }
      : {
          ...base,
          caught: false,
          reason: "no compared difference on the expected case, step and facet",
          run: faulty,
          clean,
        };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ...base, caught: false, reason: `the run threw: ${message}` };
  }
}

/** Replay each safe case through the storage with its guard broken. */
export async function storageFaults(
  root: string,
  cases: readonly ReplayCase[],
  clean: ReplaySubject,
  faults: Record<string, StorageFault> = STORAGE_FAULTS,
): Promise<FaultResult[]> {
  const out: FaultResult[] = [];
  for (const control of cases.filter((c) => c.fault !== "none")) {
    const spec = faults[control.fault];
    const safe = safeCaseFor(control, cases);
    const expected = modelDisagreement(control, safe) ?? {
      step: -1,
      facets: [],
    };
    if (spec === undefined) continue;
    const result = await guarded(
      control.fault,
      "storage",
      safe,
      expected,
      async () => {
        const built = await buildMutatedStorage(root, spec.replacements);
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
      },
    );
    out.push({ ...result, mutation: spec.replacements });
  }
  return out;
}

/** Replay the named case through the contract stand-in with a fault. */
export async function contractFaults(
  cases: readonly ReplayCase[],
  make: (faults: readonly ContractFault[]) => ReplaySubject,
  specs: Record<string, ContractFaultSpec> = CONTRACT_FAULTS,
): Promise<FaultResult[]> {
  const out: FaultResult[] = [];
  for (const [fault, spec] of Object.entries(specs)) {
    const safe = cases.find((c) => c.name === spec.case);
    if (!safe) {
      out.push({
        fault,
        layer: "contract",
        case: spec.case,
        expected: { step: spec.step, facets: [spec.facet] },
        caught: false,
        reason: "the case is not in the vectors",
      });
      continue;
    }
    out.push(
      await guarded(
        fault,
        "contract",
        safe,
        { step: spec.step, facets: [spec.facet] },
        async () => ({
          faulty: await replayCase(make([fault as ContractFault]), safe),
          clean: await replayCase(make([]), safe),
        }),
      ),
    );
  }
  return out;
}
