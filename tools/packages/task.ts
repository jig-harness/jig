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
import { isRecord } from "../../lib/record.ts";
import { artifactProblems, installAndRun } from "./artifact-check.ts";
import type { PackageInfo } from "./boundaries.ts";
import { buildPackage } from "./build-package.ts";
import {
  EVIDENCE_DIR,
  type Evidence,
  EvidenceError,
  findRoot,
  inputDigest,
  listPackages,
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
}

function run(
  command: string[],
  cwd: string,
): { status: number; output: string } {
  const result = Bun.spawnSync(command, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    status: result.exitCode ?? 2,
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

function typecheck(root: string, cwd: string): Outcome {
  const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
  const done = run(
    [process.execPath, tsc, "-p", ".", "--noEmit", "--listFiles"],
    cwd,
  );
  const mine = ownFiles(done.output, cwd, process.platform === "win32").length;
  if (done.status !== 0) return { cases: mine, problems: [done.output.trim()] };
  return { cases: mine };
}

async function build(root: string, dir: string): Promise<Outcome> {
  const built = await buildPackage(root, dir);
  return { cases: built.files.length, outputDigest: built.digest };
}

function installTest(root: string, cwd: string): Outcome {
  const dist = join(cwd, "dist");
  const forbidden = [...new Set([root, realpathSync.native(root)])];
  const problems = artifactProblems(dist, { forbiddenPaths: forbidden });
  const installed = installAndRun(dist, root, { forbiddenPaths: forbidden });
  problems.push(...installed.problems);
  try {
    const printed: unknown = JSON.parse(installed.stdout);
    const manifest: unknown = JSON.parse(
      readFileSync(join(dist, "package.json"), "utf8"),
    );
    const said = isRecord(printed) ? printed.package : undefined;
    const named = isRecord(manifest) ? manifest.name : undefined;
    if (said !== named)
      problems.push(
        `the program reports ${String(said)}, the manifest names ${String(named)}`,
      );
  } catch {
    problems.push("the installed program did not print one JSON object");
  }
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
    suites: [...new Set(cases.map((c) => c[1] ?? ""))].sort(),
  };
}

function replay(cwd: string): Outcome {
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
  );
  let counts: ReturnType<typeof junitCounts>;
  try {
    counts = junitCounts(readFileSync(report, "utf8"));
  } catch {
    return {
      cases: 0,
      problems: [`the replay wrote no report: ${done.output.trim()}`],
    };
  }
  const problems =
    done.status === 0 && counts.failed === 0
      ? []
      : [`replay failed: ${done.output.trim()}`];
  return {
    cases: counts.tests - counts.skipped,
    skipped: counts.skipped,
    covered: counts.suites,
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
      return typecheck(root, cwd);
    case "build":
      return build(root, pkg.dir);
    case "install-test":
      return installTest(root, cwd);
    default:
      return replay(cwd);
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
