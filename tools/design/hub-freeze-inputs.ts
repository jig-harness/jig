/**
 * The contract input set (design/hub-protocol/contract-inputs.json): the
 * versioned list of reconciled inputs the shared contracts are generated
 * from, with the decisions recorded beside them. People maintain the
 * decisions; digests, regressions, the aggregate digest and the version are
 * derived by `bun tools/design/verify-hub-freeze.ts --write`.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { canonical } from "../../design/hub-storage/replay-delivery.ts";
import { isRecord } from "../../lib/record.ts";
import { caseIds, loadPageCases } from "./hub-page-cases.ts";

export const INPUT_SET = "design/hub-protocol/contract-inputs.json";
export const PAGE_CASES = "design/hub-protocol/page-admission-cases.json";

/** The later implementation batches that must replay the page regressions. */
export const REPLAY_BATCHES = [
  "shared reservation and consumption",
  "first end-to-end managed loop",
] as const;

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
  sha256: string;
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

export interface Regression {
  id: string;
  guards: readonly string[];
  replayedBy: readonly string[];
}

/** The operation and safety expectation a mandatory regression pins. */
export interface RequiredRegression {
  id: string;
  guards: readonly string[];
  expect: string | { reserve?: string; consume: string };
}

export interface InputSet {
  $comment?: string;
  version: number;
  aggregateDigest: string;
  inputs: Input[];
  pageHandoff: "enabled" | "deferred";
  requiredWorkflows: string[];
  firstDeploymentFacts: string[];
  deferrals: Deferral[];
  unsupported: Unsupported[];
  conflicts: Conflict[];
  /** Regression case ids the case file must keep, with pinned expectations. */
  requiredRegressions: RequiredRegression[];
  regressions: Regression[];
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

/** A file's digest, or a directory's digest over its files' paths and digests. */
export function inputDigest(root: string, path: string): string {
  const full = join(root, path);
  if (!statSync(full).isDirectory()) return fileDigest(full);
  const entries = files(full)
    .map((file) => ({
      path: relative(full, file).split("\\").join("/"),
      file,
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return sha256(
    entries
      .map(({ path: rel, file }) => `${rel}\0${fileDigest(file)}\n`)
      .join(""),
  );
}

/** Why the page regressions cannot be derived; empty when they can. */
export function caseFileProblems(root: string): string[] {
  const { problem } = loadPageCases(join(root, PAGE_CASES));
  return problem ? [problem] : [];
}

/** The page regressions, derived from the case file. */
export function regressionsOf(root: string): Regression[] {
  return caseIds(loadPageCases(join(root, PAGE_CASES))).map((c) => ({
    ...c,
    replayedBy: REPLAY_BATCHES,
  }));
}

/** The digest over every input digest and every recorded decision. */
export function aggregateOf(set: InputSet): string {
  const { $comment, version, aggregateDigest, ...decided } = set;
  return sha256(canonical(decided));
}

const LISTS = [
  "inputs",
  "requiredWorkflows",
  "firstDeploymentFacts",
  "deferrals",
  "unsupported",
  "conflicts",
  "requiredRegressions",
  "regressions",
] as const;

const nonblank = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
const isDigest = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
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
  if (
    !isRecord(entry) ||
    !nonblank(entry.path) ||
    !nonblank(entry.role) ||
    !isDigest(entry.sha256)
  )
    return { problems: [`${label}: not an input with path, role and sha256`] };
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

function checkRegressionEntry(entry: unknown, label: string): EntryResult {
  if (
    !isRecord(entry) ||
    !nonblank(entry.id) ||
    !Array.isArray(entry.guards) ||
    !entry.guards.every(nonblank) ||
    !Array.isArray(entry.replayedBy) ||
    entry.replayedBy.length === 0 ||
    !entry.replayedBy.every(nonblank)
  )
    return { problems: [`${label}: not a regression with guards and batches`] };
  return { id: entry.id, problems: [] };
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
  regressions: checkRegressionEntry,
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
  if (!Number.isSafeInteger(value.version))
    problems.push("version is not an integer");
  if (!isDigest(value.aggregateDigest))
    problems.push("aggregateDigest is not a sha256 digest");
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
    version: 0,
    aggregateDigest: "",
    inputs: [],
    pageHandoff: "deferred",
    requiredWorkflows: [],
    firstDeploymentFacts: [],
    deferrals: [],
    unsupported: [],
    requiredRegressions: [],
    regressions: [],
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

/** The version and aggregate a trusted base snapshot carries. */
export interface DerivedBase {
  readonly version: number;
  readonly aggregateDigest: string;
}

const runGit = (root: string, args: string[]) =>
  Bun.spawnSync(["git", "-C", root, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });

const gitOut = (root: string, args: string[]): string | undefined => {
  const run = runGit(root, args);
  return run.exitCode === 0 ? run.stdout.toString().trim() : undefined;
};

/** The remote branches that carry a program of work: `hub-` and a version, as in `hub-1.0`. */
const PROGRAM_BRANCH = /^hub-\d+(?:\.\d+)*$/;

/** The commit and its distance from HEAD when `ref` is a base this change can be judged against. */
function candidate(
  root: string,
  ref: string,
): { sha: string; distance: number } | undefined {
  const sha = gitOut(root, ["merge-base", "HEAD", ref]);
  const count =
    sha === undefined
      ? undefined
      : gitOut(root, ["rev-list", "--count", `${sha}..HEAD`]);
  return sha === undefined || count === undefined
    ? undefined
    : { sha, distance: Number(count) };
}

/** The program branches other than the one this checkout is on or is the remote copy of. */
function programRefs(root: string): string[] {
  const own = gitOut(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  return (
    gitOut(root, [
      "for-each-ref",
      "--format=%(refname)",
      "refs/remotes/origin/hub-*",
    ]) ?? ""
  )
    .split("\n")
    .filter((ref) =>
      PROGRAM_BRANCH.test(ref.slice("refs/remotes/origin/".length)),
    )
    .filter((ref) => ref.slice("refs/remotes/origin/".length) !== own);
}

type Environment = Record<string, string | undefined>;
type Snapshot = { sha: string; source: string } | { error: string };

/** A push checkout can already point at the new tip. Only the event records the old one. */
function pushSnapshot(root: string, env: Environment): Snapshot {
  let contents: string;
  try {
    contents = readFileSync(env.GITHUB_EVENT_PATH ?? "", "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const detail = code && /^[A-Z0-9_]{1,32}$/.test(code) ? ` (${code})` : "";
    return { error: `cannot read push event from GITHUB_EVENT_PATH${detail}` };
  }
  let event: unknown;
  try {
    event = JSON.parse(contents);
  } catch {
    return { error: "invalid push event JSON in GITHUB_EVENT_PATH" };
  }
  const before = isRecord(event) ? event.before : undefined;
  const source = `push event before (${JSON.stringify(before)})`;
  if (
    typeof before !== "string" ||
    !/^[0-9a-f]{40}$/.test(before) ||
    gitOut(root, ["cat-file", "-t", before]) !== "commit"
  )
    return {
      error: `cannot establish the trusted base snapshot from ${source}`,
    };
  return { sha: before, source };
}

function requiredGitLookup(
  root: string,
  source: string,
  args: string[],
): Snapshot {
  const run = runGit(root, args);
  if (run.exitCode === 0) return { sha: run.stdout.toString().trim(), source };
  const diagnostic = run.stderr
    .toString()
    .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
    .trim()
    .slice(0, 240);
  return {
    error: `cannot establish the trusted base snapshot for ${source}: git ${args[0]} exited ${run.exitCode}${diagnostic ? `: ${diagnostic}` : ""}`,
  };
}

/** A named target is mandatory. Only local runs without a target infer the
 * nearest program branch, preferring the default branch on a tie. */
function baseSnapshot(root: string, env: Environment): Snapshot {
  if (env.GITHUB_EVENT_NAME === "push") return pushSnapshot(root, env);
  const isPullRequest =
    env.GITHUB_EVENT_NAME === "pull_request" ||
    env.GITHUB_EVENT_NAME === "pull_request_target";
  const target = isPullRequest
    ? env.GITHUB_BASE_REF
    : env.GITHUB_BASE_REF || env.BASE_BRANCH || env.DRIVE_PR_BASE_BRANCH;
  if (target) {
    const source = `refs/remotes/origin/${target}`;
    const tip = requiredGitLookup(root, source, [
      "show-ref",
      "--verify",
      "--hash",
      source,
    ]);
    return "error" in tip
      ? tip
      : requiredGitLookup(root, source, ["merge-base", "HEAD", tip.sha]);
  }
  if (isPullRequest)
    return {
      error:
        "cannot establish the trusted base snapshot without GITHUB_BASE_REF",
    };
  const defaultRef =
    gitOut(root, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]) ??
    "refs/remotes/origin/main";
  let best: { sha: string; distance: number; source: string } | undefined;
  for (const ref of [defaultRef, ...programRefs(root)]) {
    const found = candidate(root, ref);
    if (
      found !== undefined &&
      (best === undefined || found.distance < best.distance)
    )
      best = { ...found, source: ref };
  }
  return (
    best ?? {
      error: `cannot establish the trusted base snapshot for ${defaultRef}`,
    }
  );
}

/** The committed derived snapshot, even when its decisions changed shape. */
export function baseInputSet(
  root: string,
  env: Record<string, string | undefined> = process.env,
): DerivedBase | null | string {
  const base = baseSnapshot(root, env);
  if ("error" in base) return base.error;
  const snapshot = base.sha;
  const entry = Bun.spawnSync(
    ["git", "-C", root, "ls-tree", snapshot, "--", INPUT_SET],
    { stdout: "pipe", stderr: "pipe" },
  );
  const unreadable = `cannot read the contract input set from the trusted base snapshot for ${base.source}`;
  if (entry.exitCode !== 0) return unreadable;
  if (entry.stdout.length === 0) return null;
  const run = Bun.spawnSync(
    ["git", "-C", root, "show", `${snapshot}:${INPUT_SET}`],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (run.exitCode !== 0) return unreadable;
  try {
    const value: unknown = JSON.parse(run.stdout.toString());
    if (
      !isRecord(value) ||
      typeof value.version !== "number" ||
      !Number.isSafeInteger(value.version) ||
      value.version < 1 ||
      !isDigest(value.aggregateDigest)
    )
      return unreadable;
    return { version: value.version, aggregateDigest: value.aggregateDigest };
  } catch {
    return unreadable;
  }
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
  }
  return problems;
}

/** Recompute derived fields; bump the version against the trusted base. */
export function refreshed(
  root: string,
  set: InputSet,
  base: DerivedBase | null = set,
): InputSet {
  const next: InputSet = {
    ...set,
    inputs: set.inputs.map((input) => ({
      ...input,
      sha256: inputDigest(root, input.path),
    })),
    regressions: regressionsOf(root),
  };
  const aggregate = aggregateOf(next);
  const version = versionFor(aggregate, base);
  return aggregate === set.aggregateDigest && version === set.version
    ? next
    : { ...next, version, aggregateDigest: aggregate };
}

/** Every derived field that no longer matches the files. */
export function staleFields(root: string, set: InputSet): string[] {
  const inventory = inventoryProblems(root, set);
  if (inventory.length > 0) return [...inventory, ...caseFileProblems(root)];
  const problems = set.inputs.flatMap((input) => {
    try {
      const actual = inputDigest(root, input.path);
      return actual === input.sha256
        ? []
        : [`input ${input.path}: digest changed; run --write`];
    } catch (error) {
      const code = isRecord(error) ? error.code : undefined;
      return [
        code === "ENOENT"
          ? `input ${input.path}: missing`
          : `input ${input.path}: unreadable (${error instanceof Error ? error.message : String(error)})`,
      ];
    }
  });
  problems.push(...caseFileProblems(root));
  if (canonical(set.regressions) !== canonical(regressionsOf(root)))
    problems.push("regressions differ from the page admission cases");
  if (aggregateOf(set) !== set.aggregateDigest)
    problems.push("aggregate digest differs from the recorded decisions");
  return problems;
}

function versionFor(aggregate: string, base: DerivedBase | null): number {
  if (base === null) return 1;
  return aggregate === base.aggregateDigest ? base.version : base.version + 1;
}

/** The version starts at one, advancing only on change from the base. */
export function versionProblems(
  set: InputSet,
  base: DerivedBase | null | string,
): string[] {
  if (!Number.isSafeInteger(set.version) || set.version < 1)
    return [`version must be a positive integer, not ${set.version}`];
  if (typeof base === "string") return [base];
  const expected = versionFor(aggregateOf(set), base);
  return set.version === expected
    ? []
    : [
        `version must be ${expected} against the trusted base snapshot, not ${set.version}`,
      ];
}
