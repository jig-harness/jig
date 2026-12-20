// One case replayed on its own, with or without a seeded fault: the command
// each archived trace names.

import * as storageModule from "../../../packages/hub/src/storage/index.ts";
import type { Fault as ContractFault } from "../../design/hub-contract/cases.ts";
import {
  ReplayCaseError,
  loadReplayCases,
  type ReplayCase,
  safeCaseFor,
} from "./cases.ts";
import { expectedOf, modelDisagreement } from "./compare.ts";
import { contractSubject } from "./contract-subject.ts";
import { CONTRACT_FAULTS, RESTORE_FAULTS, STORAGE_FAULTS } from "./faults.ts";
import { buildMutatedStorage } from "./mutated-storage.ts";
import { formatRun } from "./report.ts";
import { storageSubject } from "./storage-subject.ts";
import { replayCase, type SubjectRun } from "./subject.ts";

/** What a reproduction printed, and whether the case differed. */
export interface Reproduction {
  text: string;
  differs: boolean;
}

type Layer = (
  root: string,
  found: ReplayCase,
  fault: string | undefined,
  all: readonly ReplayCase[],
) => Promise<Reproduction>;

/** The decision of each step of a case, as the gate compares it. */
const decisions = (c: ReplayCase) =>
  c.steps.map((step, i) =>
    JSON.stringify(
      expectedOf(step, c.steps[i - 1]?.state ?? c.initial).decision,
    ),
  );

const model: Layer = async (_root, control, fault, all) => {
  if (fault !== undefined || control.fault === "none")
    throw new ReplayCaseError(
      "The model shows a fault as its own case: name a control case, without --fault",
    );
  const safe = safeCaseFor(control, all);
  const at = modelDisagreement(control, safe);
  const where = at
    ? `differs at step ${at.step} (${at.facets.join(", ")})`
    : "no difference";
  const wanted = decisions(safe);
  const seen = decisions(control);
  return {
    differs: at !== undefined,
    text: [
      `${control.name} against ${safe.name}: ${where}`,
      ...control.steps.map(
        (s, i) =>
          `  step ${i} ${s.event.op}: safe ${wanted[i]} control ${seen[i]}`,
      ),
    ].join("\n"),
  };
};

const reproduction = (run: SubjectRun): Reproduction => ({
  text: formatRun(run),
  differs:
    run.problems.length > 0 || run.steps.some((s) => s.differences.length > 0),
});

const isContractFault = (fault: string): fault is ContractFault =>
  Object.hasOwn(CONTRACT_FAULTS, fault);
const BROKEN_STORAGE = { ...STORAGE_FAULTS, ...RESTORE_FAULTS };
const isStorageFault = (fault: string): fault is keyof typeof BROKEN_STORAGE =>
  Object.hasOwn(BROKEN_STORAGE, fault);

const contract: Layer = async (root, found, fault) => {
  if (fault !== undefined && !isContractFault(fault))
    throw new ReplayCaseError(`The contract subject has no fault ${fault}`);
  const subject = contractSubject(root)(fault === undefined ? [] : [fault]);
  return reproduction(await replayCase(subject, found));
};

const storage: Layer = async (root, found, fault) => {
  if (fault === undefined)
    return reproduction(await replayCase(storageSubject(storageModule), found));
  if (!isStorageFault(fault))
    throw new ReplayCaseError(`The storage has no seeded fault ${fault}`);
  const built = await buildMutatedStorage(
    root,
    BROKEN_STORAGE[fault].replacements,
  );
  try {
    const subject = storageSubject(built.module, "storage(mutated)");
    return reproduction(await replayCase(subject, found));
  } finally {
    built.cleanup();
  }
};

const LAYERS: Record<string, Layer> = { model, contract, storage };

/** Replay the named case through one layer. */
export async function reproduce(
  root: string,
  name: string,
  layerName: string,
  fault: string | undefined,
): Promise<Reproduction> {
  const layer = Object.hasOwn(LAYERS, layerName)
    ? LAYERS[layerName]
    : undefined;
  if (layer === undefined)
    throw new ReplayCaseError(`Unknown subject ${layerName}`);
  const all = await loadReplayCases(root);
  const found = all.find((c) => c.name === name);
  if (found === undefined) throw new ReplayCaseError(`No case named ${name}`);
  return layer(root, found, fault, all);
}
