/**
 * The release baseline of the hosted hub's workflow parity
 * (design/hub-parity/README.md § The release baseline): the recorded
 * observations of each captured full release, and their comparison with the
 * handwritten workflow inventory. Any installed workflow or argument the
 * inventory does not map blocks parity acceptance.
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

/** The inventory fields the comparison reads. */
export interface MappedWorkflow {
  id: string;
  entryPoint: string;
  arguments?: string[];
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
    ],
  };
}

export function isMappedWorkflow(value: unknown): value is MappedWorkflow {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.entryPoint === "string" &&
    (value.arguments === undefined || isStrings(value.arguments))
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

/** What a command must show: a help that prints and a refusal of an argument it does not take. */
function behaviourProblems(tag: string, w: InstalledWorkflow): string[] {
  if (!w.id.startsWith("cli:")) return [];
  const refused =
    w.refusal !== undefined &&
    w.refusal.exit !== 0 &&
    w.refusal.output.includes(UNKNOWN_ARGUMENT);
  return [
    ...(w.result.exit === 0 ? [] : [`${tag}: ${w.id}'s help does not print`]),
    ...(refused ? [] : [`${tag}: ${w.id} does not refuse an unknown argument`]),
  ];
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
    ...(entry.entryPoint.includes(w.entry)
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
