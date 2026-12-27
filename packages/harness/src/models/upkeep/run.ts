// Scope: one daily job. Collect publisher evidence, then calculate and keep
// the result. A repeated run reuses the recorded day and emits no new warning.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { withFileLock } from "../../../../../plugin/shared/file-lock.ts";
import {
  holdUnanswered,
  stopHolding,
} from "../../../../../plugin/shared/outbound/hold.ts";
import { withCaller } from "../../../../../plugin/shared/outbound/ledger.ts";
import { currentIso } from "../../../../../plugin/shared/time.ts";
import { errorName, ok, type Outcome, refuse } from "../../refusal.ts";
import { checkModels, modelKey } from "./check.ts";
import { PUBLISHERS, type Publisher } from "./publishers.ts";
import { observePublisher, type PublisherRead } from "./read.ts";
import {
  keptObservations,
  keptResult,
  keepObservations,
  keepResult,
  modelUpkeepDir,
  type ResultRecord,
} from "./records.ts";
import { modelReferences } from "./references.ts";

interface RunOptions {
  readonly home: string;
  readonly day?: string;
  readonly runnersFile?: string | undefined;
  readonly publishers?: readonly Publisher[];
  readonly fetchImpl?: typeof fetch;
}

async function collect(
  dir: string,
  day: string,
  publishers: readonly Publisher[],
  fetchImpl: RunOptions["fetchImpl"],
): Promise<PublisherRead[]> {
  const previous = new Map(
    keptObservations(dir)?.reads.map((read) => [read.observation.source, read]),
  );
  const reads: PublisherRead[] = [];
  holdUnanswered(join(dir, "publisher-holds.json"));
  try {
    for (const publisher of publishers)
      reads.push(
        await observePublisher(
          publisher,
          day,
          previous.get(publisher.source),
          fetchImpl,
        ),
      );
  } finally {
    stopHolding();
  }
  keepObservations(dir, reads);
  return reads;
}

// The inventory digest uses the same code-unit order on every host.
const compareIds = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

function lifecycleMissing(
  publishers: readonly Publisher[],
  referencedSuppliers: readonly string[],
): string[] {
  const maintained = new Set(
    publishers
      .filter(
        ({ coverage, onlyModel, partial }) =>
          coverage === "lifecycle" &&
          onlyModel === undefined &&
          partial !== true,
      )
      .map(({ supplier }) => supplier),
  );
  return [
    ...new Set([
      ...publishers.map(({ supplier }) => supplier),
      ...referencedSuppliers,
    ]),
  ]
    .filter((supplier) => !maintained.has(supplier))
    .sort(compareIds);
}

export interface ModelUpkeepRun {
  readonly reused: boolean;
  readonly result: ResultRecord;
  readonly newWarnings: ResultRecord["warnings"];
}

export async function runModelUpkeep(
  options: RunOptions,
): Promise<Outcome<ModelUpkeepRun>> {
  const { home, runnersFile, publishers = PUBLISHERS, fetchImpl } = options;
  const dir = modelUpkeepDir(home);
  try {
    const locked = await withFileLock(
      dir,
      async (): Promise<Outcome<ModelUpkeepRun>> => {
        const day = options.day ?? currentIso().slice(0, 10);
        const previous = keptResult(dir);
        if (previous !== undefined && day < previous.day)
          return refuse(
            "invalid-request",
            "the UTC day precedes the last recorded model check",
          );
        const references = modelReferences(home, runnersFile);
        if (!references.ok) return references;
        const runnersChecked = runnersFile !== undefined;
        const inventory = createHash("sha256")
          .update(
            JSON.stringify(references.value.map(modelKey).sort(compareIds)),
          )
          .digest("hex");
        const sameDay = previous?.day === day;
        if (
          sameDay &&
          previous.inventory === inventory &&
          previous.runnersChecked === runnersChecked
        )
          return ok({ reused: true, result: previous, newWarnings: [] });
        const reads = await withCaller("model-upkeep", () =>
          collect(dir, day, publishers, fetchImpl),
        );
        const checked = checkModels(
          day,
          references.value,
          reads.map(({ observation }) => observation),
          previous,
        );
        const result: ResultRecord = {
          schema: "jig-model-check-result/v1",
          ...checked,
          inventory,
          runnersChecked,
          changes: sameDay
            ? [...previous.changes, ...checked.changes]
            : checked.changes,
          warnings: sameDay
            ? [...previous.warnings, ...checked.warnings]
            : checked.warnings,
          lifecycleMissing: lifecycleMissing(
            publishers,
            references.value.map(({ supplier }) => supplier),
          ),
        };
        keepResult(dir, result);
        return ok({ reused: false, result, newWarnings: checked.warnings });
      },
      { root: dir, name: "daily-model-check", waitMs: 250 },
    );
    return (
      locked?.value ??
      refuse("dependency-unavailable", "a daily model check is already running")
    );
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      error instanceof Error
        ? error.message
        : `cannot record the daily model check (${errorName(error)})`,
    );
  }
}
