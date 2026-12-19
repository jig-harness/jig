/**
 * The skeleton, its fixtures and the stand-in are test-only: nothing under
 * `packages/` or `plugin/` may import them, directly or through any resolved
 * dependency, so a fixture handler can never become part of a program that
 * ships.
 */
import { existsSync } from "node:fs";
import { join, posix } from "node:path";
import { readRegularFile, repoFiles } from "../../../lib/files.ts";
import { resolveImport } from "../../../scripts/check-retiring-boundary.ts";
import { scanSpecifiers } from "../../../scripts/test-reach.ts";

const SCANNED = ["packages", "plugin"];
const SKIPPED = new Set(["node_modules", ".git", "generated", "dist"]);
const CODE = /\.(?:[cm]?[jt]sx?)$/u;
/** The test-only modules and the import forms that name them. */
const TEST_ONLY =
  /^tools\/design\/(?:hub-controllers\/|hub-contract\/|verify-hub-controllers|verify-hub-contract-cases)/u;
const EXTENSIONS = [
  "",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
];

/** The test-only path a relative specifier names, when it names one. */
function testOnlyTarget(path: string): string | undefined {
  const candidates = [
    path,
    ...EXTENSIONS.map((extension) => `${path}${extension}`),
    ...EXTENSIONS.slice(1).map((extension) => `${path}/index${extension}`),
  ];
  return candidates.find((candidate) => TEST_ONLY.test(candidate));
}

const isRelative = (specifier: string): boolean =>
  /^\.{1,2}\//u.test(specifier);

/** Whether a path is a source file under one of the scanned directories. */
const isScanned = (path: string): boolean =>
  CODE.test(path) &&
  !path.split("/").some((part) => SKIPPED.has(part)) &&
  SCANNED.some((top) => path.startsWith(`${top}/`));

interface Edge {
  readonly to: string;
  readonly target?: string;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One relative import resolved within the tree, or to a test-only path it names. */
function edgeFor(
  from: string,
  specifier: string,
  known: ReadonlySet<string>,
): Edge | undefined {
  const actual = resolveImport(from, specifier, known);
  if (actual !== null) return { to: actual };
  const clean = specifier.split(/[?#]/u)[0] ?? specifier;
  const lexical = posix.normalize(posix.join(posix.dirname(from), clean));
  const hit = testOnlyTarget(lexical);
  return hit === undefined ? undefined : { to: hit, target: hit };
}

/** The relative imports of one source file, or undefined when it cannot be read or parsed. */
function fileEdges(
  root: string,
  from: string,
  known: ReadonlySet<string>,
  issues: string[],
): Edge[] | undefined {
  let specifiers: string[];
  try {
    specifiers = scanSpecifiers(from, readRegularFile(join(root, from))).filter(
      isRelative,
    );
  } catch (error) {
    if (isScanned(from))
      issues.push(`${from}: could not be read or parsed: ${messageOf(error)}`);
    return undefined;
  }
  const edges: Edge[] = [];
  for (const specifier of specifiers) {
    const edge = edgeFor(from, specifier, known);
    if (edge !== undefined) edges.push(edge);
  }
  return edges;
}

function buildEdges(
  root: string,
  sources: readonly string[],
  known: ReadonlySet<string>,
  issues: string[],
): Map<string, Edge[]> {
  const outgoing = new Map<string, Edge[]>();
  for (const from of sources) {
    const edges = fileEdges(root, from, known, issues);
    if (edges !== undefined) outgoing.set(from, edges);
  }
  return outgoing;
}

/** Whether a chain of imports from `start` reaches a test-only path, and the path. */
function testOnlyReach(
  start: string,
  outgoing: ReadonlyMap<string, readonly Edge[]>,
): string | undefined {
  const pending = [start];
  const seen = new Set<string>([start]);
  while (pending.length > 0) {
    const file = pending.shift() as string;
    if (TEST_ONLY.test(file)) return file;
    for (const edge of outgoing.get(file) ?? []) {
      if (edge.target !== undefined) return edge.target;
      if (seen.has(edge.to)) continue;
      seen.add(edge.to);
      pending.push(edge.to);
    }
  }
  return undefined;
}

/**
 * Each file under `packages/` or `plugin/` whose resolved imports reach a
 * test-only module directly or through a dependency chain. A file that cannot
 * be read or parsed is an issue: its imports were not checked. A directory
 * that is not there is an issue too.
 */
export function isolationIssues(root: string): {
  files: number;
  issues: string[];
} {
  const issues: string[] = [];
  for (const top of SCANNED)
    if (!existsSync(join(root, top)))
      issues.push(`${top}/: not found, so its imports were not checked`);
  const sources = repoFiles(root)
    .map((file) => file.replaceAll("\\", "/"))
    .filter(
      (path) =>
        CODE.test(path) && !path.split("/").some((part) => SKIPPED.has(part)),
    );
  const known = new Set(sources);
  const shipped = sources.filter(isScanned);
  const outgoing = buildEdges(root, sources, known, issues);
  for (const start of shipped)
    if (testOnlyReach(start, outgoing) !== undefined)
      issues.push(`${start}: imports a test-only Hub controller module`);
  return { files: shipped.length, issues };
}
