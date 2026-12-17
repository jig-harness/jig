// Scope: what each package task runs and the evidence it leaves. The package
// scripts call this file directly under Bun, so every task runs without
// Turborepo: `bun tools/packages/task.ts <task>` from a package directory.
// Each task writes `.evidence/<task>.record` (status, cases, skipped, the
// digest of its inputs) and exits 1 when it failed, 2 when it could not run.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { cli } from "../../lib/cli.ts";
import { walk } from "../../lib/files.ts";
import { isRecord } from "../../lib/record.ts";
import { artifactProblems, installAndRun } from "./artifact-check.ts";
import type { PackageInfo } from "./boundaries.ts";
import { exitProblem } from "./exit-status.ts";
import {
  allowedDirs,
  outsideInputs,
  outsideProblem,
  rootRelative,
} from "./inputs.ts";
import { buildPackage } from "./build-package.ts";
import {
  EVIDENCE_DIR,
  type Evidence,
  EvidenceError,
  findRoot,
  inputDigest,
  listPackages,
  npmAllowed,
  writeEvidence,
} from "./evidence.ts";

const TASKS = ["generate", "typecheck", "build", "install-test", "replay"];

/** What a task counted, and what it left out or covered. */
interface Outcome {
  cases: number;
  skipped?: number;
  problems?: string[];
  outputDigest?: string;
  covered?: string[];
  reached?: string[];
}

/** A child's output, and what is wrong with how it ended (a timeout or signal included). */
function run(
  command: string[],
  cwd: string,
  what: string,
): { problem: string | undefined; output: string } {
  const result = Bun.spawnSync(command, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    problem: exitProblem(what, result),
    output: `${result.stdout.toString()}${result.stderr.toString()}`,
  };
}

/** The generate script has run (`bun scripts/generate.ts`); count what it left. */
function generate(cwd: string): Outcome {
  const dir = join(cwd, "generated");
  if (!existsSync(dir))
    return { cases: 0, problems: ["the generate script left no generated/"] };
  return { cases: readdirSync(dir).length };
}

/** A path with forward slashes, as tsc prints it on every platform. */
export const posixPath = (path: string): string => path.replaceAll("\\", "/");

/** Whether two paths name the same place; Windows paths ignore case. */
export function samePath(a: string, b: string, windows = false): boolean {
  const [x, y] = [posixPath(a), posixPath(b)];
  return windows ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/**
 * The files of the package at `cwd` in tsc's `--listFiles` output: those
 * under the directory, less dependencies. Paths are compared in forward-slash
 * form, because the directory has backslashes on Windows.
 */
export function ownFiles(
  listing: string,
  cwd: string,
  windows = false,
): string[] {
  const prefix = `${posixPath(cwd).replace(/\/$/, "")}/`;
  const fold = (path: string) => (windows ? path.toLowerCase() : path);
  return listing
    .split(/\r?\n/)
    .map((l) => posixPath(l.trim()))
    .filter(
      (l) => fold(l).startsWith(fold(prefix)) && !l.includes("/node_modules/"),
    );
}

/**
 * The repository files tsc listed: those not under a `node_modules`
 * directory, relative to `root` (a file outside it keeps its full path).
 */
export function listedInputs(
  listing: string,
  root: string,
  windows = false,
): string[] {
  const prefix = `${posixPath(root).replace(/\/$/, "")}/`;
  const fold = (path: string) => (windows ? path.toLowerCase() : path);
  return listing
    .split(/\r?\n/)
    .map((l) => posixPath(l.trim()))
    .filter((l) => /^(\/|[A-Za-z]:\/)/.test(l) && !l.includes("/node_modules/"))
    .map((l) =>
      fold(l).startsWith(fold(prefix)) ? l.slice(prefix.length) : l,
    );
}

function typecheck(root: string, cwd: string, pkg: PackageInfo): Outcome {
  const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
  const done = run(
    [process.execPath, tsc, "-p", ".", "--noEmit", "--listFiles"],
    cwd,
    "tsc",
  );
  const windows = process.platform === "win32";
  const mine = ownFiles(done.output, cwd, windows).length;
  const allowed = allowedDirs(listPackages(root), pkg.name) ?? [pkg.dir];
  const problems = [
    ...(done.problem ? [`${done.problem}: ${done.output.trim()}`] : []),
    ...outsideProblem(
      "the typecheck",
      outsideInputs(listedInputs(done.output, root, windows), allowed),
      allowed,
    ),
  ];
  return { cases: mine, ...(problems.length ? { problems } : {}) };
}

async function build(root: string, dir: string): Promise<Outcome> {
  const built = await buildPackage(root, dir);
  return { cases: built.files.length, outputDigest: built.digest };
}

/** What the program printed against what its manifest names; a bad manifest and bad output are told apart. */
function reportProblems(stdout: string, dist: string): string[] {
  let named: unknown;
  try {
    const manifest: unknown = JSON.parse(
      readFileSync(join(dist, "package.json"), "utf8"),
    );
    named = isRecord(manifest) ? manifest.name : undefined;
  } catch (error) {
    return [
      `the artifact's manifest cannot be read: ${error instanceof Error ? error.message : String(error)}`,
    ];
  }
  let printed: unknown;
  try {
    printed = JSON.parse(stdout);
  } catch (error) {
    return [
      `the installed program did not print one JSON object: ${error instanceof Error ? error.message : String(error)}`,
    ];
  }
  const said = isRecord(printed) ? printed.package : undefined;
  return said === named
    ? []
    : [
        `the program reports ${String(said)}, the manifest names ${String(named)}`,
      ];
}

function installTest(root: string, cwd: string): Outcome {
  const dist = join(cwd, "dist");
  const forbidden = [...new Set([root, realpathSync.native(root)])];
  const problems = artifactProblems(dist, { forbiddenPaths: forbidden });
  const installed = installAndRun(dist, root, { forbiddenPaths: forbidden });
  problems.push(...installed.problems);
  problems.push(...reportProblems(installed.stdout, dist));
  return { cases: installed.checked + 1, problems };
}

/** The counts of a Bun junit report: tests run, skipped, failed, and the suites. */
export function junitCounts(xml: string): {
  tests: number;
  skipped: number;
  failed: number;
  suites: string[];
} {
  const cases = [
    ...xml.matchAll(
      /<testcase\b[^>]*\bclassname="([^"]*)"[^>]*?(\/>|>[\s\S]*?<\/testcase>)/g,
    ),
  ];
  return {
    tests: cases.length,
    skipped: cases.filter((c) => /<skipped\b/.test(c[0])).length,
    failed: cases.filter((c) => /<(failure|error)\b/.test(c[0])).length,
    // A nested `describe` reports `inner > outer`: the outermost suite counts.
    suites: [
      ...new Set(cases.map((c) => (c[1] ?? "").split(" &gt; ").pop() ?? "")),
    ].sort(),
  };
}

/** The repository files the replay's tests import, by bundling them (nothing is written). */
async function replayImports(
  root: string,
  cwd: string,
): Promise<{ files: string[]; problems: string[] }> {
  const tests = walk(join(cwd, "replay"), []).filter((f) =>
    /\.test\.[cm]?[jt]s$/.test(f),
  );
  const built = await Bun.build({
    entrypoints: tests.map((f) => join(cwd, "replay", f)),
    root,
    target: "bun",
    external: ["bun:test"],
    env: "disable",
    metafile: true,
    throw: false,
  });
  if (!built.success || !built.metafile)
    return {
      files: [],
      problems: [
        `the replay's imports cannot be listed: ${built.logs.map(String).join("; ")}`,
      ],
    };
  return {
    files: rootRelative(root, Object.keys(built.metafile.inputs)).sort(),
    problems: [],
  };
}

async function replay(
  root: string,
  cwd: string,
  pkg: PackageInfo,
): Promise<Outcome> {
  mkdirSync(join(cwd, EVIDENCE_DIR), { recursive: true });
  const report = join(cwd, EVIDENCE_DIR, "replay.junit.xml");
  const done = run(
    [
      process.execPath,
      "test",
      "replay/",
      "--reporter=junit",
      `--reporter-outfile=${report}`,
    ],
    cwd,
    "the replay",
  );
  let counts: ReturnType<typeof junitCounts>;
  try {
    counts = junitCounts(readFileSync(report, "utf8"));
  } catch (error) {
    return {
      cases: 0,
      problems: [
        `the replay wrote no report (${error instanceof Error ? error.message : String(error)}): ${done.output.trim()}`,
      ],
    };
  }
  const imports = await replayImports(root, cwd);
  const allowed = allowedDirs(listPackages(root), pkg.name) ?? [pkg.dir];
  const problems = [
    ...(done.problem || counts.failed > 0
      ? [`replay failed: ${done.problem ?? ""} ${done.output.trim()}`.trim()]
      : []),
    ...imports.problems,
    ...outsideProblem(
      "the replay",
      outsideInputs(
        imports.files,
        allowed,
        npmAllowed(root, listPackages(root), pkg.name),
      ),
      allowed,
    ),
  ];
  return {
    cases: counts.tests - counts.skipped,
    skipped: counts.skipped,
    covered: counts.suites,
    reached: imports.files,
    problems,
  };
}

/** Run one task in package `pkg`; what it counted. */
async function runTask(
  task: string,
  root: string,
  cwd: string,
  pkg: PackageInfo,
): Promise<Outcome> {
  switch (task) {
    case "generate":
      return generate(cwd);
    case "typecheck":
      return typecheck(root, cwd, pkg);
    case "build":
      return build(root, pkg.dir);
    case "install-test":
      return installTest(root, cwd);
    default:
      return replay(root, cwd, pkg);
  }
}

function toEvidence(
  task: string,
  pkg: PackageInfo,
  digest: string,
  outcome: Outcome,
): Evidence {
  return {
    package: pkg.name,
    task,
    inputDigest: digest,
    status: (outcome.problems?.length ?? 0) > 0 ? "failed" : "passed",
    cases: outcome.cases,
    skipped: outcome.skipped ?? 0,
    ...(outcome.outputDigest ? { outputDigest: outcome.outputDigest } : {}),
    ...(outcome.covered ? { covered: outcome.covered } : {}),
    ...(outcome.reached ? { reached: outcome.reached } : {}),
  };
}

async function main(task: string): Promise<number> {
  if (!TASKS.includes(task))
    throw new EvidenceError(`usage: task.ts <${TASKS.join("|")}>`);
  const cwd = realpathSync.native(process.cwd());
  const root = realpathSync.native(findRoot(cwd));
  const packages = listPackages(root);
  const pkg = packages.find((p) =>
    samePath(resolve(root, p.dir), cwd, process.platform === "win32"),
  );
  if (!pkg)
    throw new EvidenceError(`${cwd} is not a workspace package of ${root}`);
  // The digest is taken before the task runs, from the inputs it reads.
  const digest = inputDigest(root, pkg.name, packages);
  const outcome = await runTask(task, root, cwd, pkg);
  writeEvidence(root, pkg.dir, toEvidence(task, pkg, digest, outcome));
  for (const line of outcome.problems ?? [])
    console.error(`${pkg.name}#${task}: ${line}`);
  if (!outcome.problems?.length)
    console.log(`${pkg.name}#${task}: ${outcome.cases} case(s)`);
  return outcome.problems?.length ? 1 : 0;
}

if (import.meta.main) cli(() => main(process.argv[2] ?? ""));
