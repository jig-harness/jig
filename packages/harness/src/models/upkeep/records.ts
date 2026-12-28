// Scope: the model job's own local evidence and result records. All writers
// take the job lock. Replace complete records so a stopped run can be retried.
import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { errnoCode } from "../../../../../plugin/shared/errors.ts";
import {
  decodeJson,
  isRecord,
  isStringArray,
} from "../../../../../plugin/shared/guards.ts";
import { JigError } from "../../../../../plugin/shared/outcome.ts";
import { harnessDir } from "../../record.ts";
import { readBoundedText } from "../../shared/driver-report.ts";
import type { CheckResult, ModelEvidence, ModelReference } from "./check.ts";
import { calendarDate, MODEL_ID } from "./publishers.ts";
import type { PublisherRead } from "./read.ts";

const RECORD_LIMIT = 4 * 1024 * 1024;

export const modelUpkeepDir = (home: string): string =>
  join(harnessDir(home), "model-upkeep");

export interface ObservationRecord {
  readonly schema: "jig-model-observations/v1";
  readonly reads: readonly PublisherRead[];
}

export interface ResultRecord extends CheckResult {
  readonly schema: "jig-model-check-result/v1";
  readonly inventory: string;
  readonly runnersChecked: boolean;
  readonly lifecycleMissing: readonly string[];
}

function day(value: unknown): value is string {
  return typeof value === "string" && calendarDate(value) === value;
}

function model(value: unknown): value is ModelEvidence {
  return (
    isRecord(value) &&
    typeof value.model === "string" &&
    MODEL_ID.test(value.model) &&
    (value.maker === undefined || typeof value.maker === "string") &&
    (value.retiresOn === undefined || day(value.retiresOn)) &&
    (value.retirementScope === undefined ||
      typeof value.retirementScope === "string")
  );
}

function reference(value: unknown): value is ModelReference {
  return (
    isRecord(value) &&
    typeof value.maker === "string" &&
    typeof value.supplier === "string" &&
    model(value)
  );
}

const coverageKinds = new Set<unknown>(["model-list", "lifecycle"]);
const statuses = new Set<unknown>(["fresh", "stale", "unavailable"]);

function listOf(value: unknown, accept: (item: unknown) => boolean): boolean {
  return Array.isArray(value) && value.every(accept);
}

function coverage(value: unknown): boolean {
  if (
    !isRecord(value) ||
    !isStringArray([value.source, value.maker, value.supplier])
  )
    return false;
  return (
    coverageKinds.has(value.coverage) &&
    statuses.has(value.status) &&
    (value.observedOn === null
      ? value.status === "unavailable"
      : day(value.observedOn)) &&
    (value.failure === undefined || typeof value.failure === "string") &&
    (value.onlyModel === undefined || typeof value.onlyModel === "string") &&
    (value.partial === undefined || value.partial === true)
  );
}

function validator(value: unknown): value is string {
  return (
    typeof value === "string" && value.length <= 512 && !/[\r\n]/.test(value)
  );
}

function entry(value: unknown): boolean {
  if (
    !isRecord(value) ||
    !day(value.attemptedOn) ||
    !isRecord(value.observation)
  )
    return false;
  const { observation, attemptedOn, etag } = value;
  return (
    coverage(observation) &&
    listOf(observation.models, model) &&
    (observation.status !== "fresh" ||
      observation.observedOn === attemptedOn) &&
    (etag === null || (validator(etag) && day(observation.observedOn)))
  );
}

function isObservations(value: unknown): value is ObservationRecord {
  return (
    isRecord(value) &&
    value.schema === "jig-model-observations/v1" &&
    listOf(value.reads, entry)
  );
}

function citation(value: unknown): boolean {
  return (
    isRecord(value) &&
    reference(value) &&
    typeof value.source === "string" &&
    day(value.observedOn)
  );
}

function retirement(value: unknown): boolean {
  return isRecord(value) && citation(value) && day(value.retiresOn);
}

function isResult(value: unknown): value is ResultRecord {
  if (
    !isRecord(value) ||
    value.schema !== "jig-model-check-result/v1" ||
    !day(value.day)
  )
    return false;
  return (
    typeof value.inventory === "string" &&
    /^[a-f0-9]{64}$/.test(value.inventory) &&
    typeof value.runnersChecked === "boolean" &&
    isStringArray(value.lifecycleMissing) &&
    listOf(value.coverage, coverage) &&
    listOf(value.missing, reference) &&
    listOf(value.changes, citation) &&
    [
      value.retirements,
      value.conflictingNotices,
      value.warned,
      value.warnings,
    ].every((part) => listOf(part, retirement)) &&
    isRecord(value.lists) &&
    Object.values(value.lists).every((list) => listOf(list, model))
  );
}

function readRecord<T>(
  path: string,
  guard: (value: unknown) => value is T,
): T | undefined {
  let text: string | null;
  try {
    text = readBoundedText(path, RECORD_LIMIT);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return undefined;
    throw error;
  }
  if (text === null)
    throw new JigError(
      "dependency-unavailable",
      `model upkeep record exceeds 4 MiB at ${path}`,
    );
  return decodeJson(text, guard, path);
}

export function keptObservations(dir: string): ObservationRecord | undefined {
  return readRecord(join(dir, "observations.json"), isObservations);
}

export function keptResult(dir: string): ResultRecord | undefined {
  return readRecord(join(dir, "result.json"), isResult);
}

function writeRecord(
  path: string,
  value: ObservationRecord | ResultRecord,
): void {
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (Buffer.byteLength(text) > RECORD_LIMIT)
    throw new JigError(
      "dependency-unavailable",
      `model upkeep record is larger than 4 MiB at ${path}`,
    );
  try {
    writeFileSync(temp, text, { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function keepObservations(
  dir: string,
  reads: readonly PublisherRead[],
): void {
  writeRecord(join(dir, "observations.json"), {
    schema: "jig-model-observations/v1",
    reads,
  });
}

export function keepResult(dir: string, result: ResultRecord): void {
  writeRecord(join(dir, "result.json"), result);
}
