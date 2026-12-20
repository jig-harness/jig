/** The reviewed inventory and decisions, with one recorded digest per input. */
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { canonical } from "../../design/hub-storage/replay-delivery.ts";
import { isRecord } from "../../lib/record.ts";
import { loadPageCases } from "./hub-page-cases.ts";

export const INPUT_SET = "design/hub-protocol/contract-inputs.json";
export const DIGEST_DIR = "design/hub-contract-digests";
export const REGENERATE = "bun tools/design/verify-hub-freeze.ts --write";
export const PAGE_CASES = "design/hub-protocol/page-admission-cases.json";

/**
 * The independently reviewed mandatory inventory. Deleting an entry from the
 * editable set cannot remove it from the freeze, and an empty inventory can
 * never pass.
 */
export const MANDATORY_INPUTS = [
  "design/hub-protocol/README.md",
  "design/hub-protocol/catalog.md",
  "design/hub-protocol/catalog-identity-and-sources.md",
  "design/hub-protocol/catalog-host-and-worker.md",
  "design/hub-protocol/catalog-effects-and-extensions.md",
  "design/hub-protocol/ordering-and-recovery.md",
  "design/hub-protocol/traces.md",
  "design/hub-protocol/verification-matrix.md",
  "design/hub-protocol/dashboard-ux-inputs.md",
  "design/hub-protocol/typebox-blueprint.md",
  "design/hub-protocol/schemas",
  "design/hub-protocol/fixtures",
  "design/hub-protocol/page-admission-cases.json",
  "tools/design/hub-page-admission.ts",
  "design/hub-storage/authority.sql",
  "design/hub-storage/inventory.sql",
  "design/hub-storage/anchor.sql",
  "design/hub-storage/operations.md",
  "design/hub-storage/README.md",
  "design/hub-storage/fact-matrix.md",
  "design/hub-parity/workflows.json",
  "design/hub-parity/cases",
  "design/hub-parity/review-cases",
] as const;

export interface Input {
  path: string;
  role: string;
}

export interface Deferral {
  fact: string;
  withheld: string;
  recoverableFrom: string;
  settledBy: string;
}

export interface Unsupported {
  fact: string;
  withheld: string;
}

export interface Conflict {
  id: string;
  status: "open" | "resolved";
  subject: string;
  resolution: string;
}

/** The operation and safety expectation a mandatory regression pins. */
export interface RequiredRegression {
  id: string;
  guards: readonly string[];
  expect: string | { reserve?: string; consume: string };
}

export interface InputSet {
  $comment?: string;
  inputs: Input[];
  pageHandoff: "enabled" | "deferred";
  requiredWorkflows: string[];
  firstDeploymentFacts: string[];
  deferrals: Deferral[];
  unsupported: Unsupported[];
  conflicts: Conflict[];
  /** Regression case ids the case file must keep, with pinned expectations. */
  requiredRegressions: RequiredRegression[];
}

const sha256 = (text: string | Buffer): string =>
  createHash("sha256").update(text).digest("hex");

function fileDigest(path: string): string {
  const bytes = readFileSync(path);
  return path.endsWith(".json")
    ? sha256(canonical(JSON.parse(bytes.toString("utf8"))))
    : sha256(bytes);
}

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const path = join(dir, entry.name);
      return entry.isDirectory() ? files(path) : [path];
    })
    .sort();
}

/** Why the page regressions cannot be derived; empty when they can. */
export function caseFileProblems(root: string): string[] {
  const { problem } = loadPageCases(join(root, PAGE_CASES));
  return problem ? [problem] : [];
}

const LISTS = [
  "inputs",
  "requiredWorkflows",
  "firstDeploymentFacts",
  "deferrals",
  "unsupported",
  "conflicts",
  "requiredRegressions",
] as const;

const nonblank = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
const uniqueProblems = (values: readonly string[], label: string): string[] => {
  const seen = new Set<string>();
  return values.flatMap((value) => {
    const repeated = seen.has(value);
    seen.add(value);
    return repeated ? [`${label} ${value} is duplicated`] : [];
  });
};

interface EntryResult {
  id?: string;
  problems: string[];
}

function checkInputEntry(entry: unknown, label: string): EntryResult {
  if (!isRecord(entry) || !nonblank(entry.path) || !nonblank(entry.role))
    return { problems: [`${label}: not an input with path and role`] };
  return { id: entry.path, problems: [] };
}

function checkTextEntry(entry: unknown, label: string): EntryResult {
  return nonblank(entry)
    ? { id: entry, problems: [] }
    : { problems: [`${label}: not nonblank text`] };
}

function checkDeferralEntry(entry: unknown, label: string): EntryResult {
  if (
    !isRecord(entry) ||
    !nonblank(entry.fact) ||
    !nonblank(entry.withheld) ||
    !nonblank(entry.recoverableFrom) ||
    !nonblank(entry.settledBy)
  )
    return { problems: [`${label}: not a complete deferral`] };
  return { id: entry.fact, problems: [] };
}

function checkUnsupportedEntry(entry: unknown, label: string): EntryResult {
  if (!isRecord(entry) || !nonblank(entry.fact) || !nonblank(entry.withheld))
    return { problems: [`${label}: not a complete unsupported measure`] };
  return { id: entry.fact, problems: [] };
}

function checkConflictEntry(entry: unknown, label: string): EntryResult {
  if (
    !isRecord(entry) ||
    !nonblank(entry.id) ||
    (entry.status !== "open" && entry.status !== "resolved") ||
    !nonblank(entry.subject) ||
    typeof entry.resolution !== "string" ||
    (entry.status === "resolved" && !nonblank(entry.resolution))
  )
    return { problems: [`${label}: not a conflict with a closed status`] };
  return { id: entry.id, problems: [] };
}

function expectationProblems(id: string, expect: unknown): string[] {
  if (isRecord(expect)) {
    const problems = nonblank(expect.consume)
      ? []
      : [`${id}: consume expectation is blank`];
    if (expect.reserve !== undefined && !nonblank(expect.reserve))
      problems.push(`${id}: reserve expectation is blank`);
    return problems;
  }
  return nonblank(expect) ? [] : [`${id}: missing expectation`];
}

function checkRequiredRegressionEntry(
  entry: unknown,
  label: string,
): EntryResult {
  if (!isRecord(entry) || !nonblank(entry.id))
    return { problems: [`${label}: missing regression id`] };
  const problems: string[] = [];
  if (
    !Array.isArray(entry.guards) ||
    entry.guards.length === 0 ||
    !entry.guards.every(nonblank)
  )
    problems.push(`${entry.id}: guards are not nonblank terms`);
  problems.push(...expectationProblems(entry.id, entry.expect));
  return { id: entry.id, problems };
}

const ENTRY_CHECKS: Record<
  (typeof LISTS)[number],
  (entry: unknown, label: string) => EntryResult
> = {
  inputs: checkInputEntry,
  requiredWorkflows: checkTextEntry,
  firstDeploymentFacts: checkTextEntry,
  deferrals: checkDeferralEntry,
  unsupported: checkUnsupportedEntry,
  conflicts: checkConflictEntry,
  requiredRegressions: checkRequiredRegressionEntry,
};

function entryProblems(
  key: (typeof LISTS)[number],
  value: readonly unknown[],
): string[] {
  const problems: string[] = [];
  const ids: string[] = [];
  value.forEach((entry, index) => {
    const result = ENTRY_CHECKS[key](entry, `${key}[${index}]`);
    problems.push(...result.problems);
    if (result.id !== undefined) ids.push(result.id);
  });
  problems.push(...uniqueProblems(ids, key));
  return problems;
}

/** What keeps `value` from having the input set's shape; empty when it has it. */
function shapeProblems(value: unknown): string[] {
  if (!isRecord(value)) return ["not an object"];
  const problems: string[] = [];
  for (const key of LISTS) {
    if (!Array.isArray(value[key])) {
      problems.push(`${key} is not a list`);
      continue;
    }
    problems.push(...entryProblems(key, value[key]));
  }
  if (value.pageHandoff !== "enabled" && value.pageHandoff !== "deferred")
    problems.push("pageHandoff is not enabled or deferred");
  return problems;
}

const isInputSet = (value: unknown): value is InputSet =>
  shapeProblems(value).length === 0;

/** The input set, or the reason it cannot be read, with its cause. */
export function parseInputSet(
  root: string,
): { set: InputSet; error?: undefined } | { error: string } {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(join(root, INPUT_SET), "utf8"));
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  if (isInputSet(value)) return { set: value };
  return {
    error: `not the input set shape: ${shapeProblems(value).join("; ")}`,
  };
}

/** The input set, or one that fails closed through an open conflict. */
export function readInputSet(root: string): InputSet {
  const parsed = parseInputSet(root);
  if (parsed.error === undefined) return parsed.set;
  return {
    inputs: [],
    pageHandoff: "deferred",
    requiredWorkflows: [],
    firstDeploymentFacts: [],
    deferrals: [],
    unsupported: [],
    requiredRegressions: [],
    conflicts: [
      {
        id: "input-set-unreadable",
        status: "open",
        subject: `${INPUT_SET} is unreadable: ${parsed.error}`,
        resolution: "",
      },
    ],
  };
}

/** Missing, duplicate or out-of-root inputs, before any hashing. */
export function inventoryProblems(root: string, set: InputSet): string[] {
  const paths = set.inputs.map((input) => input.path);
  const problems = uniqueProblems(paths, "input");
  const present = new Set(paths);
  for (const path of MANDATORY_INPUTS)
    if (!present.has(path))
      problems.push(`mandatory input ${path} is missing from the input set`);
  const base = resolve(root);
  const digestDir = resolve(base, DIGEST_DIR);
  for (const path of paths) {
    const full = resolve(base, path);
    const rel = relative(base, full);
    if (
      isAbsolute(path) ||
      rel.length === 0 ||
      rel.startsWith("..") ||
      isAbsolute(rel)
    )
      problems.push(`input ${path} is outside the root`);
    else if (rel.split(sep).join("/") !== path || path === INPUT_SET)
      problems.push(`input ${path} is not a distinct repository path`);
    else if (
      full === digestDir ||
      full.startsWith(digestDir + sep) ||
      digestDir.startsWith(full + sep)
    )
      problems.push(`input ${path} overlaps the digest directory`);
  }
  return problems;
}

interface Snapshot {
  digests: Map<string, string>;
  problems: string[];
}

function snapshot(root: string, set: InputSet): Snapshot {
  const digests = new Map<string, string>();
  const problems = inventoryProblems(root, set);
  if (problems.length > 0) return { digests, problems };
  for (const path of [INPUT_SET, ...set.inputs.map((input) => input.path)]) {
    const full = join(root, path);
    let sources: string[];
    try {
      sources = statSync(full).isDirectory() ? files(full) : [full];
    } catch (error) {
      problems.push(inputReadProblem(path, error));
      continue;
    }
    for (const file of sources) {
      const input = relative(root, file).split(sep).join("/");
      try {
        digests.set(input, fileDigest(file));
      } catch (error) {
        problems.push(inputReadProblem(input, error));
      }
    }
  }
  return { digests, problems };
}

function inputReadProblem(path: string, error: unknown): string {
  return isRecord(error) && error.code === "ENOENT"
    ? `input ${path}: missing`
    : `input ${path}: unreadable (${error instanceof Error ? error.message : String(error)})`;
}

function digestFiles(root: string): string[] {
  const dir = join(root, DIGEST_DIR);
  return existsSync(dir)
    ? files(dir).filter((file) => file.endsWith(".sha256"))
    : [];
}

/** The identity of the full snapshot, derived from the recorded digests. */
export function snapshotId(root: string): string {
  const dir = join(root, DIGEST_DIR);
  const recorded = digestFiles(root).map((file) => [
    relative(dir, file).split(sep).join("/"),
    readFileSync(file, "utf8").trim(),
  ]);
  return sha256(canonical(Object.fromEntries(recorded)));
}

const digestPath = (root: string, path: string): string =>
  join(root, DIGEST_DIR, `${path}.sha256`);

function obsoleteDigests(root: string, digests: Map<string, string>): string[] {
  const expected = new Set(
    [...digests.keys()].map((path) => digestPath(root, path)),
  );
  return digestFiles(root).filter((file) => !expected.has(file));
}

function recordedDigest(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
}

/** Every recorded digest that no longer matches an input or the decisions. */
export function staleFields(root: string, set: InputSet): string[] {
  const { digests, problems } = snapshot(root, set);
  if (problems.length === 0) {
    for (const [path, digest] of digests) {
      try {
        const recorded = recordedDigest(digestPath(root, path));
        if (recorded === undefined)
          problems.push(`input ${path}: digest missing`);
        else if (recorded !== `${digest}\n`)
          problems.push(`input ${path}: digest changed`);
      } catch {
        problems.push(`input ${path}: digest unreadable`);
      }
    }
    for (const file of obsoleteDigests(root, digests))
      problems.push(`obsolete digest ${relative(root, file)}`);
  }
  return [...problems, ...caseFileProblems(root)];
}

function writeDigest(file: string, text: string): void {
  if (recordedDigest(file) === text) return;
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.tmp-${randomUUID()}`;
  try {
    writeFileSync(temp, text);
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

/** Hash all inputs before replacing stale digest files. */
export function writeDigests(root: string, set: InputSet): string[] {
  const { digests, problems } = snapshot(root, set);
  if (problems.length > 0) return problems;
  for (const [path, digest] of digests)
    writeDigest(digestPath(root, path), `${digest}\n`);
  for (const file of obsoleteDigests(root, digests))
    rmSync(file, { force: true });
  return [];
}
