/**
 * Replays before a deletion (design/hub-parity/README.md § Replays before a
 * deletion): an area deletion on the program branch removes checks with the
 * code they cover, so each workflow it takes checks from keeps its proof only
 * as a passing replay of those checks against the captured frozen release, or
 * as an explicit retirement. This module reads the deletion list and the
 * archived replay record and reports every workflow left without either.
 * tools/design/replay-hub-release.ts runs the replay and writes the record.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../../lib/record.ts";
import { capturedWorkflows, loadReleases } from "./baseline.ts";

export const DELETIONS_FILE = "deletions.json";
export const REPLAYS_DIR = "replays";

/** One area deletion: the workflows it takes checks from and the release areas whose checks it removes. */
export interface Deletion {
  issue: string;
  workflows: string[];
  areas: string[];
}

/** The counts, exit status and failing tests of one run. */
export interface RunCounts {
  testFiles: number;
  tests: number;
  failed: number;
  skipped: number;
  exit: number;
  failures: string[];
}

/** One timed run of an area's checks. */
export interface RunTiming {
  /** Wall time from the moment the run held the host's test lock to its exit. */
  wallMs: number;
  /** Time to the first failing test, or null when none failed. */
  firstFailureMs: number | null;
  /** Time spent waiting for the host's test lock before the run started. */
  lockWaitMs: number;
}

/** The release's own checks of one area, run against its installed tree. */
export interface AreaRun extends RunCounts {
  area: string;
  /** The Bun version of a run kept from an earlier record. The record's own
   * version covers the others. */
  bun?: string;
  cold: RunTiming;
  warm: (RunTiming & RunCounts) | null;
}

/** How a workflow on the deletion list keeps its proof. */
export interface ReplayRow {
  id: string;
  deletion: string;
  disposition: "replayed" | "retired";
  areas?: string[];
  retirement?: string;
}

/** The archived replay of one captured release. */
export interface ReplayRecord {
  tag: string;
  commit: string;
  digest: string;
  files: number;
  runner: string;
  bun: string;
  installMs: number;
  runs: AreaRun[];
  workflows: ReplayRow[];
}

/** The inventory fields the replay reads. */
export interface ListedWorkflow {
  id: string;
  retirement?: string;
}

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === "string");

function isDeletion(value: unknown): value is Deletion {
  return (
    isRecord(value) &&
    typeof value.issue === "string" &&
    isStrings(value.workflows) &&
    value.workflows.length > 0 &&
    isStrings(value.areas) &&
    value.areas.length > 0
  );
}

/** Whether a value is a non-negative whole number: a count or a millisecond time. */
const isNatural = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

/** Whether a value is a whole number: an exit status, -1 when the run failed. */
const isWhole = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value);

function isTiming(value: unknown): value is RunTiming {
  return (
    isRecord(value) &&
    isNatural(value.wallMs) &&
    isNatural(value.lockWaitMs) &&
    (value.firstFailureMs === null || isNatural(value.firstFailureMs))
  );
}

function isCounts(value: Record<string, unknown>): boolean {
  return (
    ["testFiles", "tests", "failed", "skipped"].every((key) =>
      isNatural(value[key]),
    ) &&
    isWhole(value.exit) &&
    isStrings(value.failures)
  );
}

function isRun(value: unknown): value is AreaRun {
  return (
    isRecord(value) &&
    typeof value.area === "string" &&
    (value.bun === undefined || typeof value.bun === "string") &&
    isCounts(value) &&
    isTiming(value.cold) &&
    (value.warm === null ||
      (isRecord(value.warm) && isCounts(value.warm) && isTiming(value.warm)))
  );
}

function isRow(value: unknown): value is ReplayRow {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.deletion === "string" &&
    (value.disposition === "replayed"
      ? isStrings(value.areas)
      : value.disposition === "retired" && typeof value.retirement === "string")
  );
}

export function isReplayRecord(value: unknown): value is ReplayRecord {
  return (
    isRecord(value) &&
    ["tag", "commit", "digest", "runner", "bun"].every(
      (key) => typeof value[key] === "string",
    ) &&
    isNatural(value.files) &&
    isNatural(value.installMs) &&
    Array.isArray(value.runs) &&
    value.runs.every(isRun) &&
    Array.isArray(value.workflows) &&
    value.workflows.every(isRow)
  );
}

const readJson = (path: string): unknown =>
  existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;

/** The deletion list, or the reason it cannot be read; the list is required. */
export function readDeletions(parityDir: string): Deletion[] | string {
  const record = readJson(join(parityDir, DELETIONS_FILE));
  if (record === undefined) return `${DELETIONS_FILE} is missing`;
  return isRecord(record) &&
    Array.isArray(record.deletions) &&
    record.deletions.every(isDeletion)
    ? record.deletions
    : `${DELETIONS_FILE} is not a deletion list`;
}

export const replayPath = (parityDir: string, tag: string): string =>
  join(parityDir, REPLAYS_DIR, `${tag}.json`);

/** Whether a workflow id falls under a listed id or prefix. */
export function matches(prefix: string, id: string): boolean {
  if (prefix.endsWith(":")) return id.startsWith(prefix);
  return id === prefix || id.startsWith(`${prefix} `);
}

/** The deletion whose most specific listed prefix covers the workflow, if any. */
function owner(
  deletions: Deletion[],
  id: string,
): { deletion: Deletion; prefix: string } | null {
  let best: { deletion: Deletion; prefix: string } | null = null;
  for (const deletion of deletions)
    for (const prefix of deletion.workflows)
      if (
        matches(prefix, id) &&
        (best === null || prefix.length > best.prefix.length)
      )
        best = { deletion, prefix };
  return best;
}

/** Every inventory workflow a deletion takes checks from, with how it keeps its proof. */
export function deletionRows(
  deletions: Deletion[],
  workflows: ListedWorkflow[],
): ReplayRow[] {
  return workflows.flatMap((w): ReplayRow[] => {
    const found = owner(deletions, w.id);
    if (found === null) return [];
    const { issue, areas } = found.deletion;
    return [
      w.retirement === undefined
        ? { id: w.id, deletion: issue, disposition: "replayed", areas }
        : {
            id: w.id,
            deletion: issue,
            disposition: "retired",
            retirement: w.retirement,
          },
    ];
  });
}

/** The areas to run: each listed area once, leaving out one inside another listed area. */
export function runAreas(deletions: Deletion[]): string[] {
  const all = [...new Set(deletions.flatMap((d) => d.areas))].sort((a, b) =>
    a.localeCompare(b),
  );
  return all.filter(
    (area) => !all.some((other) => other !== area && inside(area, other)),
  );
}

const inside = (area: string, parent: string): boolean =>
  area === parent || area.startsWith(`${parent}/`);

const passed = (run: RunCounts): boolean =>
  run.exit === 0 && run.failed === 0 && run.tests > run.skipped;

/** Whether the cold run and, when recorded, the warm run each pass. */
const passes = (run: AreaRun): boolean =>
  passed(run) && (run.warm === null || passed(run.warm));

/** The archived runs that still prove an area: passing ones, warm too when the
 * replay asks for that, of the captured release's own bytes. */
export function provenRuns(
  parityDir: string,
  captured: { tag: string; commit: string; digest: string },
  areas: readonly string[],
  warm: boolean,
): AreaRun[] {
  const record = readJson(replayPath(parityDir, captured.tag));
  if (
    !isReplayRecord(record) ||
    record.commit !== captured.commit ||
    record.digest !== captured.digest
  )
    return [];
  return record.runs
    .filter(
      (run) =>
        areas.includes(run.area) && passes(run) && (run.warm !== null || !warm),
    )
    .map((run) => ({ ...run, bun: run.bun ?? record.bun }));
}

/** Whether a passing run covers the area: a run of the area itself or of one containing it. */
function covered(runs: AreaRun[], area: string): boolean {
  return runs.some((run) => inside(area, run.area) && passes(run));
}

function listProblems(
  deletions: Deletion[],
  workflows: ListedWorkflow[],
): string[] {
  return deletions.flatMap((d) =>
    d.workflows
      .filter((prefix) => !workflows.some((w) => matches(prefix, w.id)))
      .map(
        (prefix) =>
          `${DELETIONS_FILE}: ${d.issue} lists ${prefix}, which names no workflow of the inventory`,
      ),
  );
}

/**
 * Every workflow a captured release installs that the tree no longer does and
 * that is on no deletion list: its checks left with its code, and nothing asks
 * for their replay.
 */
export function unlistedDeletions(
  parityDir: string,
  workflows: ListedWorkflow[],
  tree: readonly string[],
): string[] {
  const deletions = readDeletions(parityDir);
  if (typeof deletions === "string") return [];
  const installed = capturedWorkflows(parityDir);
  return workflows
    .filter(
      ({ id, retirement }) =>
        retirement === undefined &&
        installed.has(id) &&
        !tree.includes(id) &&
        owner(deletions, id) === null,
    )
    .map(
      ({ id }) =>
        `${id}: a captured release installs it and this tree does not, but ${DELETIONS_FILE} lists no deletion of it`,
    );
}

/** The last captured release's replay record, or the reason it cannot be used. */
function lastReplay(
  parityDir: string,
): { record: ReplayRecord; tag: string } | string {
  const { index, records } = loadReleases(parityDir);
  const tag = index?.releases.at(-1);
  const captured = records.find((r) => r.tag === tag);
  if (tag === undefined || captured === undefined)
    return `${DELETIONS_FILE}: no captured release to replay against`;
  const record = readJson(replayPath(parityDir, tag));
  if (record === undefined)
    return `${tag}: no replay record at ${REPLAYS_DIR}/${tag}.json; run tools/design/replay-hub-release.ts --run`;
  if (!isReplayRecord(record) || record.tag !== tag)
    return `${REPLAYS_DIR}/${tag}.json is not a replay record of ${tag}`;
  if (record.commit !== captured.commit || record.digest !== captured.digest)
    return `${tag}: the replayed tree is not the captured release's bytes (commit or digest differs)`;
  return { record, tag };
}

const sameStrings = (
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean =>
  a === b ||
  (a !== undefined &&
    b !== undefined &&
    a.length === b.length &&
    a.every((value, index) => value === b[index]));

/** Whether an archived row is the complete row the deletion list derives. */
const sameRow = (a: ReplayRow, b: ReplayRow): boolean =>
  a.id === b.id &&
  a.deletion === b.deletion &&
  a.disposition === b.disposition &&
  sameStrings(a.areas, b.areas) &&
  a.retirement === b.retirement;

/** A derived row the record does not archive, or a kept one no passing run covers. */
function rowProblems(record: ReplayRecord, row: ReplayRow): string[] {
  const archived = record.workflows.some((r) => sameRow(r, row));
  const uncovered =
    row.disposition === "replayed"
      ? (row.areas ?? []).filter((area) => !covered(record.runs, area))
      : [];
  return [
    ...(archived
      ? []
      : [
          `${record.tag}: the replay record does not list ${row.id} as ${row.disposition} for ${row.deletion}; run the replay again`,
        ]),
    ...uncovered.map(
      (area) =>
        `${row.id}: ${row.deletion} removes the checks of ${area}, and no passing replay against ${record.tag} covers it`,
    ),
  ];
}

function recordProblems(
  parityDir: string,
  rows: ReplayRow[],
  deletions: Deletion[],
): string[] {
  const last = lastReplay(parityDir);
  if (typeof last === "string") return [last];
  const { record, tag } = last;
  const ran = new Set(record.runs.map((r) => r.area));
  return [
    ...runAreas(deletions)
      .filter((area) => !ran.has(area))
      .map((area) => `${tag}: the replay record has no run of ${area}`),
    ...rows.flatMap((row) => rowProblems(record, row)),
  ];
}

/**
 * Every workflow on the deletion list left without a passing replay against
 * the last captured release or an explicit retirement; empty when each keeps
 * its proof.
 */
export function replayProblems(
  parityDir: string,
  workflows: ListedWorkflow[],
): string[] {
  const deletions = readDeletions(parityDir);
  if (typeof deletions === "string") return [deletions];
  if (deletions.length === 0) return [];
  const rows = deletionRows(deletions, workflows);
  const installed = capturedWorkflows(parityDir);
  return [
    ...listProblems(deletions, workflows),
    ...rows
      .filter((r) => !r.id.startsWith("dispatcher:") && !installed.has(r.id))
      .map(
        (r) =>
          `${r.id}: is on the deletion list but no captured release installs it`,
      ),
    ...recordProblems(parityDir, rows, deletions),
  ];
}
