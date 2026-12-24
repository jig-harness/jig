/**
 * The release baseline of the hosted hub's workflow parity
 * (design/hub-parity/README.md § The release baseline): the recorded
 * observations of each captured full release, and their comparison with the
 * handwritten workflow inventory. Any installed workflow, entry point,
 * argument or changed observation the inventory does not map blocks parity
 * acceptance.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../../lib/record.ts";
import {
  type InstalledWorkflow,
  type Observation,
  sha256,
  UNKNOWN_ARGUMENT,
} from "./release.ts";

/** One captured release: where its bytes came from and what it installs. */
export interface ReleaseRecord {
  tag: string;
  commit: string;
  source: string;
  digest: string;
  files: number;
  clock: string;
  workflows: InstalledWorkflow[];
}

/** The pinned release and every release captured after it, oldest first. */
export interface ReleaseIndex {
  pinned: string;
  releases: string[];
}

/** A changed observation a parity entry accepts, with both releases, both digests and its reason. */
export interface ObservedChange {
  from: string;
  to: string;
  observation: "result" | "refusal";
  was: string | null;
  now: string | null;
  reason: string;
}

/** The inventory fields the comparison reads. */
export interface MappedWorkflow {
  id: string;
  entryPoint: string;
  arguments?: string[];
  observedChanges?: ObservedChange[];
}

export const INDEX_FILE = "release-baseline.json";
export const RECORDS_DIR = "releases";

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === "string");

function isObservation(value: unknown): value is Observation {
  return (
    isRecord(value) &&
    (value.exit === null || typeof value.exit === "number") &&
    typeof value.output === "string" &&
    typeof value.digest === "string"
  );
}

function isInstalled(value: unknown): value is InstalledWorkflow {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.entry === "string" &&
    isStrings(value.arguments) &&
    isObservation(value.result) &&
    (value.refusal === undefined || isObservation(value.refusal))
  );
}

export function isReleaseRecord(value: unknown): value is ReleaseRecord {
  if (!isRecord(value)) return false;
  const strings = ["tag", "commit", "source", "digest", "clock"];
  return (
    strings.every((key) => typeof value[key] === "string") &&
    typeof value.files === "number" &&
    Array.isArray(value.workflows) &&
    value.workflows.every(isInstalled)
  );
}

export const recordPath = (parityDir: string, tag: string): string =>
  join(parityDir, RECORDS_DIR, `${tag}.json`);

const readJson = (path: string): unknown =>
  existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;

export function isReleaseIndex(value: unknown): value is ReleaseIndex {
  return (
    isRecord(value) &&
    typeof value.pinned === "string" &&
    isStrings(value.releases)
  );
}

/** The release index, or the reason it cannot be read. */
function readIndex(parityDir: string): ReleaseIndex | string {
  const index = readJson(join(parityDir, INDEX_FILE));
  if (index === undefined) return `${INDEX_FILE} is missing`;
  return isReleaseIndex(index)
    ? { pinned: index.pinned, releases: index.releases }
    : `${INDEX_FILE} is not a release index`;
}

/** One captured release's record, or null when it is missing or malformed. */
function readRecord(parityDir: string, tag: string): ReleaseRecord | null {
  const record = readJson(recordPath(parityDir, tag));
  return isReleaseRecord(record) && record.tag === tag ? record : null;
}

/** One captured release's record, or null when it is missing or malformed. */
export function readReleaseRecord(
  parityDir: string,
  tag: string,
): ReleaseRecord | null {
  return readRecord(parityDir, tag);
}

/** The index and its records, with every reason they cannot be read. */
export function loadReleases(parityDir: string): {
  index: ReleaseIndex | null;
  records: ReleaseRecord[];
  problems: string[];
} {
  const index = readIndex(parityDir);
  if (typeof index === "string")
    return { index: null, records: [], problems: [index] };
  const read = index.releases.map((tag) => ({
    tag,
    record: readRecord(parityDir, tag),
  }));
  return {
    index,
    records: read.flatMap(({ record }) => (record ? [record] : [])),
    problems: [
      ...(index.releases[0] === index.pinned
        ? []
        : [`${INDEX_FILE}: the pinned release must be the first captured`]),
      ...read
        .filter(({ record }) => record === null)
        .map(
          ({ tag }) =>
            `${tag}: no release record at ${RECORDS_DIR}/${tag}.json`,
        ),
      ...index.releases
        .filter((tag, at) => index.releases.indexOf(tag) !== at)
        .map((tag) => `${INDEX_FILE}: ${tag} is listed more than once`),
    ],
  };
}

export function isObservedChange(value: unknown): value is ObservedChange {
  return (
    isRecord(value) &&
    typeof value.from === "string" &&
    typeof value.to === "string" &&
    (value.observation === "result" || value.observation === "refusal") &&
    (value.was === null || typeof value.was === "string") &&
    (value.now === null || typeof value.now === "string") &&
    typeof value.reason === "string" &&
    value.reason.trim() !== ""
  );
}

export function isMappedWorkflow(value: unknown): value is MappedWorkflow {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.entryPoint === "string" &&
    (value.arguments === undefined || isStrings(value.arguments)) &&
    (value.observedChanges === undefined ||
      (Array.isArray(value.observedChanges) &&
        value.observedChanges.every(isObservedChange)))
  );
}

/** The inventory entries the comparison reads from a parity folder's workflows.json. */
export function readInventory(parityDir: string): MappedWorkflow[] {
  const record = readJson(join(parityDir, "workflows.json"));
  const listed =
    isRecord(record) && Array.isArray(record.workflows) ? record.workflows : [];
  return listed.filter(isMappedWorkflow);
}

/** Each observation's output still matches the digest archived with it. */
function integrityProblems(record: ReleaseRecord): string[] {
  return record.workflows.flatMap((w) =>
    [w.result, ...(w.refusal ? [w.refusal] : [])]
      .filter((o) => sha256(o.output) !== o.digest)
      .map(
        () =>
          `${record.tag}: ${w.id}'s archived output does not match its digest`,
      ),
  );
}

/** The parser's own refusals of the unknown argument. */
function parseRefusals(): string[] {
  return [
    `Error: Unexpected option or subcommand: \`${UNKNOWN_ARGUMENT}\`.`,
    `Error: Unsupported shell "${UNKNOWN_ARGUMENT}".`,
  ];
}

/** Whether the observation is a parse refusal of the unknown argument, not an unrelated failure. */
function refusesUnknownArgument(refusal: Observation | undefined): boolean {
  return (
    refusal !== undefined &&
    refusal.exit === 2 &&
    parseRefusals().some((line) => refusal.output.includes(line))
  );
}

/** What a command must show: a help that prints and a refusal of an argument it does not take. */
function behaviourProblems(tag: string, w: InstalledWorkflow): string[] {
  if (!w.id.startsWith("cli:")) return [];
  const refused = refusesUnknownArgument(w.refusal);
  return [
    ...(w.result.exit === 0 ? [] : [`${tag}: ${w.id}'s help does not print`]),
    ...(refused ? [] : [`${tag}: ${w.id} does not refuse an unknown argument`]),
  ];
}

/** Whether an entry's prose names the installed entry point at a command boundary. */
function namesEntryPoint(entryPoint: string, entry: string): boolean {
  if (!entryPoint.startsWith(entry)) return false;
  const next = entryPoint.charAt(entry.length);
  return next === "" || /[\s,;:([\]|]/.test(next);
}

function mappingProblems(
  tag: string,
  w: InstalledWorkflow,
  entry: MappedWorkflow | undefined,
): string[] {
  if (entry === undefined)
    return [
      `${tag}: ${w.id} is installed but has no parity entry, which blocks parity acceptance`,
    ];
  const listed = new Set(entry.arguments ?? []);
  return [
    ...(namesEntryPoint(entry.entryPoint, w.entry)
      ? []
      : [
          `${tag}: ${w.id}'s entry point does not name the installed "${w.entry}"`,
        ]),
    ...w.arguments
      .filter((a) => !listed.has(a))
      .map(
        (a) =>
          `${tag}: ${w.id} installs the argument "${a}" its parity entry does not list, which blocks parity acceptance`,
      ),
  ];
}

/** Arguments the inventory lists that no captured release installs. */
function staleArguments(
  workflows: MappedWorkflow[],
  records: ReleaseRecord[],
): string[] {
  const installed = new Map<string, Set<string>>();
  for (const record of records)
    for (const w of record.workflows)
      for (const a of w.arguments)
        installed.set(w.id, (installed.get(w.id) ?? new Set()).add(a));
  return workflows.flatMap((w) =>
    (w.arguments ?? [])
      .filter((a) => !installed.get(w.id)?.has(a))
      .map(
        (a) =>
          `${w.id}: lists the argument "${a}" no captured release installs`,
      ),
  );
}

function changeProblems(
  was: ReleaseRecord,
  now: ReleaseRecord,
  id: string,
  current: InstalledWorkflow | undefined,
  previous: InstalledWorkflow | undefined,
  entry: MappedWorkflow | undefined,
): string[] {
  if (previous === undefined) return [];
  return (["result", "refusal"] as const).flatMap((field) => {
    const wasDigest = previous[field]?.digest ?? null;
    const nowDigest = current?.[field]?.digest ?? null;
    if (wasDigest === nowDigest) return [];
    const admitted = entry?.observedChanges?.some(
      (change) =>
        change.from === was.tag &&
        change.to === now.tag &&
        change.observation === field &&
        change.was === wasDigest &&
        change.now === nowDigest,
    );
    return admitted
      ? []
      : [
          `${now.tag}: ${id}'s ${field} changed from ${was.tag} without an acknowledged change in its parity entry`,
        ];
  });
}

/** Each changed or disappeared result or refusal between consecutive releases needs its entry's acknowledged change. */
function observedChangeProblems(
  records: ReleaseRecord[],
  byId: Map<string, MappedWorkflow>,
): string[] {
  return records.slice(1).flatMap((now, at) => {
    const was = records[at];
    if (was === undefined) return [];
    const before = new Map(was.workflows.map((w) => [w.id, w]));
    const after = new Map(now.workflows.map((w) => [w.id, w]));
    const ids = new Set([...after.keys(), ...before.keys()]);
    return [...ids].flatMap((id) =>
      changeProblems(was, now, id, after.get(id), before.get(id), byId.get(id)),
    );
  });
}

/** Every reason the captured releases and the inventory disagree; empty when they hold. */
export function releaseProblems(
  parityDir: string,
  workflows: MappedWorkflow[],
): string[] {
  const { records, problems } = loadReleases(parityDir);
  const byId = new Map(workflows.map((w) => [w.id, w]));
  return [
    ...problems,
    ...records.flatMap((record) => [
      ...integrityProblems(record),
      ...record.workflows.flatMap((w) => [
        ...behaviourProblems(record.tag, w),
        ...mappingProblems(record.tag, w, byId.get(w.id)),
      ]),
    ]),
    ...observedChangeProblems(records, byId),
    ...staleArguments(workflows, records),
  ];
}

/** Every workflow id any captured release installs. */
export function capturedWorkflows(parityDir: string): Set<string> {
  return new Set(
    loadReleases(parityDir).records.flatMap((r) =>
      r.workflows.map((w) => w.id),
    ),
  );
}
