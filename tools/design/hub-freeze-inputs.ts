/**
 * The contract input set (design/hub-protocol/contract-inputs.json): the
 * versioned list of reconciled inputs the shared contracts are generated
 * from, with the decisions recorded beside them. People maintain the
 * decisions; digests, regressions, the aggregate digest and the version are
 * derived by `bun tools/design/verify-hub-freeze.ts --write`.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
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
  /** Regression case ids the case file must keep; people edit this list. */
  requiredRegressions: string[];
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
  return sha256(
    files(full)
      .map((file) => `${relative(full, file)}\0${fileDigest(file)}\n`)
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

/** What keeps `value` from having the input set's shape; empty when it has it. */
function shapeProblems(value: unknown): string[] {
  if (!isRecord(value)) return ["not an object"];
  const missing = LISTS.filter((key) => !Array.isArray(value[key])).map(
    (key) => `${key} is not a list`,
  );
  if (typeof value.version !== "number")
    missing.push("version is not a number");
  if (typeof value.aggregateDigest !== "string")
    missing.push("aggregateDigest is not a string");
  if (typeof value.pageHandoff !== "string")
    missing.push("pageHandoff is not a string");
  return missing;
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

/** Recompute derived fields; bump the version when the aggregate changes. */
export function refreshed(root: string, set: InputSet): InputSet {
  const next: InputSet = {
    ...set,
    inputs: set.inputs.map((input) => ({
      ...input,
      sha256: inputDigest(root, input.path),
    })),
    regressions: regressionsOf(root),
  };
  const aggregate = aggregateOf(next);
  return aggregate === set.aggregateDigest
    ? next
    : { ...next, version: set.version + 1, aggregateDigest: aggregate };
}

/** Every derived field that no longer matches the files. */
export function staleFields(root: string, set: InputSet): string[] {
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
