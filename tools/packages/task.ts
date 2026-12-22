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
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import { cli } from "../../lib/cli.ts";
import { walk } from "../../lib/files.ts";
import { isRecord } from "../../lib/record.ts";
import { runRooted } from "./child.ts";
import { artifactProblems, installAndRun } from "./artifact-check.ts";
import type { PackageInfo } from "./boundaries.ts";
import { exitProblem } from "./exit-status.ts";
import {
  allowedDirs,
  lockClosure,
  EVIDENCE_DIR,
  observedInput,
  OUTPUTS_MANIFEST,
  outsideInputs,
  outsideProblem,
  rootRelative,
} from "./inputs.ts";
import { artifactFiles, buildPackage } from "./build-package.ts";
import {
  type Evidence,
  EvidenceError,
  findRoot,
  inputDigest,
  listPackages,
  npmAllowed,
  readEvidence,
  writeEvidence,
} from "./evidence.ts";

const TASKS = ["generate", "typecheck", "build", "install-test", "replay"];
const NEEDS_GENERATED = new Set(["typecheck", "build", "replay"]);

/** Workspace packages in `name`'s dependency closure that define `generate`, dependencies first. */
export function generatorPackages(
  packages: PackageInfo[],
  name: string,
): PackageInfo[] {
  const byName = new Map(packages.map((p) => [p.name, p]));
  const seen = new Set<string>();
  const ordered: PackageInfo[] = [];
  const visit = (pkgName: string): void => {
    if (seen.has(pkgName)) return;
    seen.add(pkgName);
    const pkg = byName.get(pkgName);
    if (!pkg) return;
    for (const dep of pkg.deps) visit(dep);
    if (pkg.tasks.includes("generate")) ordered.push(pkg);
  };
  visit(name);
  return ordered;
}

/**
 * Why a generator's evidence does not show it ran on the package's current
 * inputs, or undefined. Under Turborepo `TURBO_HASH` is set by the task runner;
 * missing or stale evidence means the generation was skipped.
 */
export function generationProblem(
  evidence: Evidence[],
  name: string,
  digest: string,
): string | undefined {
  const record = evidence.find(
    (e) => e.package === name && e.task === "generate",
  );
  if (!record)
    return `${name}#generate left no evidence record while TURBO_HASH is set; unset TURBO_HASH and rerun`;
  if (record.status !== "passed")
    return `${name}#generate failed while TURBO_HASH is set; unset TURBO_HASH and rerun`;
  if (record.inputDigest !== digest)
    return `${name}#generate ran on other inputs than the current ones while TURBO_HASH is set; unset TURBO_HASH and rerun`;
  return undefined;
}

/**
 * Ensure generated files exist when a package script runs on its own outside
 * Turborepo. Under Turborepo (`TURBO_HASH` set), `dependsOn: ["generate", "^generate"]`
 * has already run each generator once; its evidence must show it ran on the
 * current inputs.
 */
async function ensureGenerated(
  root: string,
  pkg: PackageInfo,
  packages: PackageInfo[],
  env: Record<string, string | undefined> = process.env,
): Promise<string | undefined> {
  for (const gen of generatorPackages(packages, pkg.name)) {
    if (env.TURBO_HASH) {
      if (!existsSync(join(root, gen.dir, "generated", OUTPUTS_MANIFEST)))
        return `${gen.name}#generate left no generated/${OUTPUTS_MANIFEST} while TURBO_HASH is set; unset TURBO_HASH and rerun`;
      const why = generationProblem(
        readEvidence(root).evidence,
        gen.name,
        inputDigest(root, gen.name, packages),
      );
      if (why) return why;
      continue;
    }
    const done = await run(
      [process.execPath, "run", "generate"],
      join(root, gen.dir),
      `${gen.name}#generate`,
    );
    if (done.problem) return `${done.problem}: ${done.output.trim()}`.trim();
  }
  return undefined;
}

/** The `bun test` invocation for package replays: parallel, process-sharing, and free of root preloads. */
export function replayCommand(
  root: string,
  tests: string[],
  report: string,
  platform = process.platform,
  cpus = availableParallelism(),
): string[] {
  const workers =
    platform === "win32" ? 1 : Math.max(1, Math.min(4, tests.length, cpus));
  return [
    process.execPath,
    "--no-env-file",
    `--config=${join(root, "packages", "bunfig.toml")}`,
    "test",
    `--parallel=${workers}`,
    "--no-isolate",
    ...tests.map((f) => join("replay", f)),
    "--reporter=junit",
    `--reporter-outfile=${report}`,
  ];
}

/** What a task counted, and what it left out or covered. */
interface Outcome {
  cases: number;
  skipped?: number;
  problems?: string[];
  outputDigest?: string;
  covered?: string[];
  reached?: Record<string, string[]>;
}

/** A child's output, and what is wrong with how it ended (a timeout or signal included). */
async function run(
  command: string[],
  cwd: string,
  what: string,
): Promise<{ problem: string | undefined; output: string }> {
  const done = await runRooted(command, { cwd });
  if (done.timedOut)
    return {
      problem: exitProblem(
        what,
        { exitCode: null, exitedDueToTimeout: true },
        done.timeoutMs,
      ),
      output: done.output,
    };
  if (!done.reported)
    return {
      problem: `${what} ended without a status, or its output was not read to its end`,
      output: done.output,
    };
  return {
    problem: exitProblem(what, { exitCode: done.code }),
    output: done.output,
  };
}

/** The generate script has run (`bun scripts/generate.ts`); count what it left. */
function generate(cwd: string): Outcome {
  const dir = join(cwd, "generated");
  if (!existsSync(join(dir, OUTPUTS_MANIFEST)))
    return {
      cases: 0,
      problems: [
        `the generate script left no generated/${OUTPUTS_MANIFEST} listing its outputs`,
      ],
    };
  return {
    cases: readdirSync(dir).filter((f) => f !== OUTPUTS_MANIFEST).length,
  };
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
const tscPaths = (listing: string): string[] =>
  listing
    .split(/\r?\n/)
    .map((l) => posixPath(l.trim()))
    .filter((l) => /^(\/|[A-Za-z]:\/)/.test(l));

const relativeTo = (
  path: string,
  root: string,
  windows: boolean,
): string | undefined => {
  const prefix = `${posixPath(root).replace(/\/$/, "")}/`;
  const [a, b] = [path, prefix].map((p) => (windows ? p.toLowerCase() : p));
  return b !== undefined && a?.startsWith(b)
    ? path.slice(prefix.length)
    : undefined;
};

export function ownFiles(
  listing: string,
  cwd: string,
  windows = false,
): string[] {
  return tscPaths(listing).filter(
    (l) =>
      !l.includes("/node_modules/") &&
      relativeTo(l, cwd, windows) !== undefined,
  );
}

/**
 * tsc names a dependency by its real path. When that is where one of the
 * checkout's own `node_modules` entries links to, the path under
 * `node_modules`; any other directory of that name stays outside.
 */
function linkedDependency(
  path: string,
  root: string,
  windows: boolean,
): string | undefined {
  const name = /\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(path)?.[1];
  if (name === undefined) return undefined;
  const entry = join(root, "node_modules", name);
  if (!existsSync(entry)) return undefined;
  const rest = relativeTo(path, realpathSync(entry), windows);
  return rest === undefined ? undefined : `node_modules/${name}/${rest}`;
}

/**
 * The files tsc listed, relative to `root` (a file outside it keeps its
 * full path).
 */
export function listedInputs(
  listing: string,
  root: string,
  windows = false,
): string[] {
  return tscPaths(listing).map(
    (l) =>
      relativeTo(l, root, windows) ?? linkedDependency(l, root, windows) ?? l,
  );
}

/** The compiler's own standard libraries, which every typecheck reads. */
const COMPILER_LIB =
  /^(?:.*\/)?node_modules\/(?:typescript|@typescript\/typescript-[^/]+)\/lib\/lib\..*\.d\.ts$/;

/** The ambient type packages the shared tsconfig supports, and what they need. */
function ambientTypes(root: string): Set<string> {
  let types: string[] = [];
  try {
    const doc = Bun.JSONC.parse(
      readFileSync(join(root, "packages", "tsconfig.base.json"), "utf8"),
    ) as unknown;
    const options =
      isRecord(doc) && isRecord(doc.compilerOptions)
        ? doc.compilerOptions
        : undefined;
    if (Array.isArray(options?.types))
      types = options.types.filter((t): t is string => typeof t === "string");
  } catch {
    types = [];
  }
  const lock = join(root, "bun.lock");
  return lockClosure(
    existsSync(lock) ? readFileSync(lock, "utf8") : "",
    types.map((t) => `@types/${t}`),
  );
}

async function typecheck(
  root: string,
  cwd: string,
  pkg: PackageInfo,
): Promise<Outcome> {
  const done = await run(
    [
      process.execPath,
      "check",
      "-p",
      ".",
      "--noEmit",
      "--listFiles",
      "--no-pretty",
    ],
    cwd,
    "bun check",
  );
  const windows = process.platform === "win32";
  const mine = ownFiles(done.output, cwd, windows).length;
  const packages = listPackages(root);
  const allowed = allowedDirs(packages, pkg.name) ?? [pkg.dir];
  const npm = npmAllowed(root, packages, pkg.name);
  for (const key of ambientTypes(root)) npm.add(key);
  const listed = listedInputs(done.output, root, windows).filter(
    (file) => !COMPILER_LIB.test(file),
  );
  const problems = [
    ...(done.problem ? [`${done.problem}: ${done.output.trim()}`] : []),
    ...outsideProblem(
      "the typecheck",
      outsideInputs(
        listed,
        allowed,
        npm,
        observedInput(root, packages, allowed),
      ),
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

function installTest(
  root: string,
  cwd: string,
  dir: string,
  expectedPackage: string,
): Outcome {
  const dist = join(cwd, "dist");
  const forbidden = [...new Set([root, realpathSync.native(root)])];
  const options = {
    forbiddenPaths: forbidden,
    expected: artifactFiles(dir),
    expectedPackage,
  };
  const problems = artifactProblems(dist, options);
  if (problems.length) return { cases: 0, problems };
  const installed = installAndRun(dist, root, options);
  problems.push(...installed.problems);
  problems.push(...reportProblems(installed.stdout, dist));
  return { cases: installed.checked + 1, problems };
}

/** One XML attribute's decoded value from a tag. */
function xmlAttribute(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(tag);
  if (!m) return undefined;
  return (m[1] ?? "")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

/** The counts of a Bun junit report, and the test file each suite came from. */
export function junitReport(xml: string): {
  tests: number;
  skipped: number;
  failed: number;
  suites: string[];
  suiteFiles: Record<string, string>;
} {
  const suiteFiles: Record<string, string> = {};
  for (const m of xml.matchAll(/<testsuite\b[^>]*>/g)) {
    const name = xmlAttribute(m[0], "name");
    const file = xmlAttribute(m[0], "file");
    if (
      name !== undefined &&
      file !== undefined &&
      suiteFiles[name] === undefined
    )
      suiteFiles[name] = file;
  }
  return { ...junitCounts(xml), suiteFiles };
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

/** The replay's test files, discovered once for both `bun test` and the bundler. */
function replayTests(cwd: string): string[] {
  return walk(join(cwd, "replay"), []).sort();
}

/** The replay's test entry points, as `bun test` runs them. */
const REPLAY_TEST = /(?:^|\/)[^/]+[._](?:test|spec)\.[cm]?[jt]sx?$/;

/** The repository files the replay's tests import, by bundling them (nothing is written). */
async function replayImports(
  root: string,
  cwd: string,
  tests: string[],
): Promise<{
  files: string[];
  reachedByTest: Record<string, string[]>;
  problems: string[];
}> {
  if (!tests.length) return { files: [], reachedByTest: {}, problems: [] };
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
      reachedByTest: {},
      problems: [
        `the replay's imports cannot be listed: ${built.logs.map(String).join("; ")}`,
      ],
    };
  const meta = built.metafile as unknown as {
    inputs: Record<
      string,
      { imports?: { path?: string; external?: boolean }[] } | undefined
    >;
  };
  const reach = (entry: string): string[] => {
    const seen = new Set<string>();
    const visit = (file: string): void => {
      if (seen.has(file)) return;
      const info = meta.inputs[file];
      if (info === undefined) return;
      seen.add(file);
      for (const imp of info.imports ?? [])
        if (imp.path !== undefined && imp.external !== true) visit(imp.path);
    };
    visit(entry);
    return rootRelative(root, [...seen], cwd).sort();
  };
  const reachedByTest: Record<string, string[]> = {};
  for (const test of tests)
    reachedByTest[posixPath(join("replay", test))] = reach(
      posixPath(join("replay", test)),
    );
  return {
    files: [...new Set(Object.values(reachedByTest).flat())].sort(),
    reachedByTest,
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
  const tests = replayTests(cwd).filter((f) => REPLAY_TEST.test(f));
  const done = tests.length
    ? await run(replayCommand(root, tests, report), cwd, "the replay")
    : { problem: undefined, output: "" };
  let details: ReturnType<typeof junitReport>;
  try {
    details =
      tests.length > 0
        ? junitReport(readFileSync(report, "utf8"))
        : { tests: 0, skipped: 0, failed: 0, suites: [], suiteFiles: {} };
  } catch (error) {
    return {
      cases: 0,
      problems: [
        `the replay wrote no report (${error instanceof Error ? error.message : String(error)}): ${done.output.trim()}`,
      ],
    };
  }
  const imports = await replayImports(root, cwd, tests);
  const allowed = allowedDirs(listPackages(root), pkg.name) ?? [pkg.dir];
  const packages = listPackages(root);
  const reached: Record<string, string[]> = {};
  for (const suite of details.suites) {
    const file = details.suiteFiles[suite];
    if (file !== undefined)
      reached[suite] = imports.reachedByTest[posixPath(file)] ?? [];
  }
  const problems = [
    ...(done.problem || details.failed > 0
      ? [`replay failed: ${done.problem ?? ""} ${done.output.trim()}`.trim()]
      : []),
    ...imports.problems,
    ...outsideProblem(
      "the replay",
      outsideInputs(
        imports.files,
        allowed,
        npmAllowed(root, packages, pkg.name),
        observedInput(root, packages, allowed),
      ),
      allowed,
    ),
  ];
  return {
    cases: details.tests - details.skipped,
    skipped: details.skipped,
    covered: details.suites,
    reached,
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
      return installTest(root, cwd, pkg.dir, pkg.name);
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
  const generatedProblem = NEEDS_GENERATED.has(task)
    ? await ensureGenerated(root, pkg, packages)
    : undefined;
  const outcome: Outcome = generatedProblem
    ? { cases: 0, problems: [generatedProblem] }
    : await runTask(task, root, cwd, pkg);
  writeEvidence(root, pkg.dir, toEvidence(task, pkg, digest, outcome));
  for (const line of outcome.problems ?? [])
    console.error(`${pkg.name}#${task}: ${line}`);
  if (!outcome.problems?.length)
    console.log(`${pkg.name}#${task}: ${outcome.cases} case(s)`);
  return outcome.problems?.length ? 1 : 0;
}

if (import.meta.main) cli(() => main(process.argv[2] ?? ""));
