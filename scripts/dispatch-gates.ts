import { existsSync } from "node:fs";
import { join, posix } from "node:path";
import { resolveBaseRef } from "../lib/base-ref.ts";
import { withoutPassEnv } from "../lib/test-env.ts";
import { loadLayeredConfig, valueAt } from "../plugin/shared/config-layers.ts";
import { withoutLeakyGitEnv } from "../plugin/shared/guarded-git-spawn.ts";
import {
  dispatchedFrom,
  targetedChecksOptedIn,
} from "../plugin/shared/launched-session.ts";
import { CATALOG_PATH } from "../tools/packages/boundaries.ts";
import { ROOT_TOOLCHAIN, TOOL_DIR } from "../tools/packages/select.ts";
import {
  fileReader,
  runnableTests,
  TEST_FILE,
  testReach,
} from "./test-reach.ts";

const { basename, dirname, extname } = posix;
const PACKAGE_TOOLCHAIN = new Set([CATALOG_PATH, ...ROOT_TOOLCHAIN]);

/**
 * How many test files a targeted run takes. Capping the selection keeps local
 * verification bounded when a change reaches a widely used module, leaving the
 * rest to CI.
 */
export const DISPATCH_TEST_LIMIT = 40;

/** Upper bound on parallel test workers in a dispatched targeted run. */
export const DISPATCH_MAX_WORKERS = 4;

/** The tests a targeted run takes, and how many it leaves to CI. */
export interface DispatchTests {
  tests: string[];
  leftToCi: number;
}

/** Everything a dispatched run selects from the working tree's changes. */
export interface DispatchSelection extends DispatchTests {
  changed: string[];
  packages: boolean;
}

/**
 * Whether the environment marks a CI run for manual selection (`isManual` in
 * `gates.ts` and `gates-lint.ts`), including under GitHub Actions.
 */
export function ciRun(env: Record<string, string | undefined>): boolean {
  return env.CI === "true" || env.CI === "1" || Boolean(env.GITHUB_ACTIONS);
}

/** Whether `CI` marks a CI run for the targeted form; GitHub Actions alone does not. */
function ciSignal(env: Record<string, string | undefined>): boolean {
  return env.CI === "true" || env.CI === "1";
}

/**
 * Whether a session takes the targeted run: `gates.dispatch_fast` is true,
 * `CI` is not set, and the session is the dispatcher's (a launch record id)
 * or a drive that opted in to the targeted checks.
 */
export function dispatchFastEnabled(
  setting: unknown,
  env: Record<string, string | undefined>,
): boolean {
  return (
    setting === true &&
    !ciSignal(env) &&
    (dispatchedFrom(env) !== null || targetedChecksOptedIn(env))
  );
}

/**
 * Why a session runs the targeted form: the dispatcher's launch record takes
 * precedence over a drive's own opt-in.
 */
export function targetedReason(
  env: Record<string, string | undefined>,
): "dispatched" | "opted-in" {
  return dispatchedFrom(env) === null ? "opted-in" : "dispatched";
}

export function useDispatchFastGates(
  root: string,
  env: Record<string, string | undefined>,
): boolean {
  if (!dispatchFastEnabled(true, env)) return false;
  const { values } = loadLayeredConfig(root, env);
  return dispatchFastEnabled(valueAt(values, "gates.dispatch_fast"), env);
}

/** Whether any changed path touches workspace packages or the package toolchain. */
export function affectsPackages(changed: readonly string[]): boolean {
  return changed.some(
    (path) =>
      path.startsWith("packages/") ||
      path.startsWith(TOOL_DIR) ||
      PACKAGE_TOOLCHAIN.has(path),
  );
}

/** Bounded worker count for targeted tests: at most 4 (1 on Windows), never more than the files. */
export function dispatchWorkers(
  testCount: number,
  platform: NodeJS.Platform = process.platform,
): number {
  const cap = platform === "win32" ? 1 : DISPATCH_MAX_WORKERS;
  return Math.max(1, Math.min(cap, testCount));
}

/**
 * The targeted tests' environment: as nobody's session, taking a share of the
 * host's test lock sized to the run's workers.
 */
export function dispatchTestEnv(
  env: Record<string, string | undefined>,
  workers = 1,
): Record<string, string | undefined> {
  return {
    ...withoutPassEnv(env),
    LOCK_RUN_COST: String(workers),
  };
}

class DispatchTestPathsError extends Error {}

function gitPaths(root: string, args: string[]): string[] {
  const child = Bun.spawnSync(["git", ...args], {
    cwd: root,
    stderr: "pipe",
    env: withoutLeakyGitEnv(),
  });
  if (child.exitCode !== 0)
    throw new DispatchTestPathsError(
      `git ${args.join(" ")}: ${child.stderr.toString().trim()}`,
    );
  return child.stdout.toString().split("\0").filter(Boolean);
}

function isRelatedTest(test: string, source: string): boolean {
  const testDir = dirname(test);
  const sourceDir = dirname(source);
  const scope = basename(testDir) === "__tests__" ? dirname(testDir) : testDir;
  if (scope !== sourceDir && !sourceDir.startsWith(`${scope}/`)) return false;
  const stem = basename(source, extname(source));
  const testStem = basename(test).replace(TEST_FILE, "");
  return testStem === stem || testStem.startsWith(`${stem}-`);
}

export function selectDispatchTests(
  changed: readonly string[],
  files: readonly string[],
  reached: readonly string[],
  limit = DISPATCH_TEST_LIMIT,
  everyRun = false,
): DispatchTests {
  const touched = new Set(changed);
  const sources = changed.filter((path) => !TEST_FILE.test(path));
  const candidates = [...new Set(files)]
    .filter(
      (path) =>
        TEST_FILE.test(path) &&
        !/(^|\/)(fixtures?|\.context|dist|seeds)\//.test(path),
    )
    .sort(byPath);
  const candidateSet = new Set(candidates);
  const changedTests = candidates.filter((path) => touched.has(path));
  const nearby = candidates.filter(
    (path) =>
      !touched.has(path) &&
      sources.some((source) => isRelatedTest(path, source)),
  );
  const named = new Set([...changedTests, ...nearby]);
  const transitive = [...new Set(reached)]
    .filter((path) => candidateSet.has(path) && !named.has(path))
    .sort(byPath);
  const selectedSet = new Set([...named, ...transitive]);
  const rest = everyRun
    ? candidates.filter((path) => !selectedSet.has(path))
    : [];
  const ordered = [...changedTests, ...nearby, ...transitive, ...rest];
  return {
    tests: ordered.slice(0, limit).sort(byPath),
    leftToCi: Math.max(0, ordered.length - limit),
  };
}

/** Code-point order, so a selection never depends on the host's locale. */
function byPath(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

export function dispatchSelection(
  root: string,
  env: Record<string, string | undefined> = process.env,
): DispatchSelection {
  const base = resolveBaseRef(root, env);
  const untracked = gitPaths(root, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
  ]);
  const changed = [
    ...new Set([
      ...gitPaths(root, [
        "diff",
        "--name-only",
        "--no-renames",
        "-z",
        `${base}...HEAD`,
        "--",
      ]),
      ...gitPaths(root, [
        "diff",
        "--name-only",
        "--no-renames",
        "-z",
        "HEAD",
        "--",
      ]),
      ...untracked,
    ]),
  ];
  const files = [
    ...new Set([...gitPaths(root, ["ls-files", "-z"]), ...untracked]),
  ];
  const present = files.filter((path) => existsSync(join(root, path)));
  const read = fileReader(root);
  const reach = testReach(changed, present, read);
  const eligible = runnableTests(present, read);
  // The website's tests need its own dependencies, which CI's website job
  // installs and a dispatched worktree usually lacks.
  const websiteInstalled = existsSync(join(root, "website/node_modules"));
  const localEligible = websiteInstalled
    ? eligible
    : eligible.filter((path) => !path.startsWith("website/"));
  const everyRun = reach.everyRun.length > 0;
  const selection = selectDispatchTests(
    changed,
    localEligible,
    reach.tests,
    DISPATCH_TEST_LIMIT,
    everyRun,
  );
  const packages = affectsPackages(changed);
  if (websiteInstalled) return { ...selection, changed, packages };
  // The tests left out for want of dependencies are CI's, and counted so.
  const excluded = selectDispatchTests(
    changed,
    eligible.filter((path) => path.startsWith("website/")),
    reach.tests,
    Number.POSITIVE_INFINITY,
    everyRun,
  );
  return {
    tests: selection.tests,
    leftToCi: selection.leftToCi + excluded.tests.length,
    changed,
    packages,
  };
}

export function dispatchTestPaths(root: string): DispatchTests {
  const { tests, leftToCi } = dispatchSelection(root);
  return { tests, leftToCi };
}
