#!/usr/bin/env bun
/**
 * Measured CI shards for the `packages` job in `.github/workflows/gates.yml`.
 *
 * Shards are balanced from the three green push runs on `hub-1.0` preceding
 * this split (50733923231, 50731272125, 50730460974) so each PostgreSQL shard
 * runs in about 7.5 minutes instead of 22+ minutes serially:
 * - `boundary`: package boundary checks with Turborepo cache (no PostgreSQL)
 * - `first-run`: `tools/packages/first-run.test.ts` (~450s avg)
 * - `repair-rounds`: `tools/packages/repair-rounds.test.ts` (~447s avg)
 * - `program`: remaining walkthroughs, retry cases and checkpoint tests (~458s avg)
 *
 * Usage:
 *   bun tools/packages/ci-shards.ts --check
 *   bun tools/packages/ci-shards.ts --run <shard>
 */
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { cli } from "../../lib/cli.ts";
import { isRecord } from "../../lib/record.ts";
import { load as loadYaml } from "../../lib/vendor/js-yaml.mjs";
import { parseSync } from "oxc-parser";

export type PhaseKind = "walkthrough" | "retry" | "checkpoint";

export interface ShardPhase {
  readonly kind: PhaseKind;
  readonly files: readonly string[];
  readonly parallel?: number;
  readonly requiredCases?: readonly string[];
}

export interface PackageShard {
  readonly name: string;
  readonly postgres: boolean;
  readonly phases: readonly ShardPhase[];
}

export const PACKAGE_SHARDS: readonly PackageShard[] = [
  {
    name: "boundary",
    postgres: false,
    phases: [],
  },
  {
    name: "first-run",
    postgres: true,
    phases: [
      {
        kind: "walkthrough",
        parallel: 1,
        files: ["tools/packages/first-run.test.ts"],
        requiredCases: [
          "take an issue from dispatch to one draft pull request, and then the next issue",
          "do nothing twice when the Hub, the dispatcher or the harness is killed",
        ],
      },
    ],
  },
  {
    name: "repair-rounds",
    postgres: true,
    phases: [
      {
        kind: "walkthrough",
        parallel: 1,
        files: ["tools/packages/repair-rounds.test.ts"],
        requiredCases: [
          "answer a review and repair the checks, one bounded round after the other",
          "repair a pull request once when the Hub or the dispatcher is killed",
          "resolve a conflict with the base in one merge commit, and never an outdated one",
          "resolve a conflict once when the Hub or the dispatcher is killed",
          "end a round when its pull request is merged, and follow the merge up",
        ],
      },
    ],
  },
  {
    name: "repair-base",
    postgres: true,
    phases: [
      {
        kind: "walkthrough",
        parallel: 1,
        files: ["tools/packages/repair-base.test.ts"],
        requiredCases: [
          "review repair with a recorded base SHA: advance",
          "review repair with a recorded base SHA: rewrite",
          "review repair with a recorded base SHA: retarget",
          "a conflict never launches an agent for a stale offer",
          "a conflict never launches an agent for a base advance during admission",
          "a conflict never launches an agent for a retarget during admission",
          "a round waits when the live policy newly protects its file during the agent run",
          "a round waits when the live policy newly protects its file after push admission",
          "a repair against an advancing base pushes at most once when killed before reservation",
          "a repair against an advancing base pushes at most once when killed before consume",
          "a repair against an advancing base pushes at most once when killed after consume",
          "a repair against an advancing base pushes at most once when killed after handover",
          "a repair against an advancing base pushes at most once when killed after push",
          "a repair against an advancing base pushes at most once when killed before reconciliation",
          "a repair against an advancing base pushes at most once when killed before reporting the result",
        ],
      },
    ],
  },
  {
    name: "program",
    postgres: true,
    phases: [
      {
        kind: "walkthrough",
        parallel: 1,
        files: [
          "tools/packages/hub-program.test.ts",
          "tools/packages/hub-sources-program.test.ts",
          "tools/packages/hub-connector-program.test.ts",
          "tools/packages/hub-dispatch-program.test.ts",
          "tools/packages/hub-restore-bindings.test.ts",
          "tools/packages/after-merge.test.ts",
          "tools/packages/hub-merge-readiness.test.ts",
        ],
        requiredCases: [
          "open Relay, try login and work, stop during a held request and restart",
          "take signed deliveries on the installed Hub, read their items and hold what it cannot read",
          "take an enrolled connector's reports on the installed Hub, and nothing its grant does not cover",
          "read the bound repository's work with the installed client and no host",
          "offer one issue to the enrolled host on the installed Hub, also after a restart",
          "a restore refuses the source that moved since the backup, and stops when a registry gives no answer",
          "settle a merge once and follow it up, also when nobody told the Hub",
          "write nothing twice when the host dies, and nothing after a stop or a revert",
          "leave the issue of a pull request closed without a merge to a person",
          "readiness follows the tip of the base branch",
          "a check that is not required withholds nothing",
          "a head moving between pages retires the earlier readiness",
          "a rerun turning red changes readiness at the same head",
          "a newly unresolved thread blocks readiness",
          "a cut-short check page cannot keep a ready verdict",
          "GitHub returning 403 retires readiness",
          "GitHub returning null retires readiness",
          "a green reviewer check needs a witness for this head",
          "a Hub restart keeps the comparison and original readiness expiry",
        ],
      },
      {
        kind: "retry",
        files: ["tools/packages/hub-retry.test.ts"],
      },
      {
        kind: "checkpoint",
        files: [
          "tools/packages/recovery-log/postgres-checkpoint.test.ts",
          "tools/packages/recovery-log/hub-start.test.ts",
        ],
        requiredCases: [
          "a start reads from its checkpoint, pages a long log by page, and refuses a log that does not reach it",
          "the chain below a checkpoint is refused for any column, payload or link that changed",
          "a chain check that cannot finish refuses the start",
          "a restore records its authority generation, and one that is not higher moves nothing",
          "a start refuses a log that lost or changed anything below its checkpoint",
          "a start that another start overtakes refuses before it serves",
          "every pause logs its code, partition and entry once, and nothing else",
          "a start verifies a log of 400,000 entries over a 10 ms round trip",
          "a hole below the checkpoint stops the start before a restore would need it",
          "a Hub that serves decides nothing more once its newest entry or payload is lost or changed",
        ],
      },
    ],
  },
];

const DIRECT_POSTGRES_IMPORTS = new Set([
  "postgresAddress",
  "provisionAnchor",
  "recoveryDatabase",
]);

/** Fixture-only imports that always require PostgreSQL (excludes optional postgresAddress fallbacks). */
const FIXTURE_POSTGRES_IMPORTS = new Set(["provisionAnchor"]);

const PG_URL_ENV = "JIG_HUB_POSTGRES_TEST_URL";
const RECOVERY_GATE_PREFIX = "tools/packages/hub-recovery-gate/";
const PACKAGES_TOOLS_PREFIX = "tools/packages/";

const isIdent = (node: unknown, name: string): boolean =>
  isRecord(node) && node.type === "Identifier" && node.name === name;

const isEnvRoot = (node: unknown): boolean =>
  isIdent(node, "process") || isIdent(node, "Bun");

/** Whether an AST node reads `process.env.JIG_HUB_POSTGRES_TEST_URL` or `Bun.env.JIG_HUB_POSTGRES_TEST_URL`. */
function isPostgresEnvRead(node: Record<string, unknown>): boolean {
  if (node.type !== "MemberExpression") return false;
  const obj = isRecord(node.object) ? node.object : undefined;
  if (
    obj?.type !== "MemberExpression" ||
    !isEnvRoot(obj.object) ||
    !isIdent(obj.property, "env")
  )
    return false;
  if (node.computed)
    return (
      isRecord(node.property) &&
      node.property.type === "Literal" &&
      node.property.value === PG_URL_ENV
    );
  return isIdent(node.property, PG_URL_ENV);
}

/** Whether `node` imports one of `names` or reads `JIG_HUB_POSTGRES_TEST_URL`. */
function hasPostgresUsage(
  node: unknown,
  imports: ReadonlySet<string>,
): boolean {
  if (Array.isArray(node))
    return node.some((n) => hasPostgresUsage(n, imports));
  if (!isRecord(node)) return false;
  if (node.type === "ImportDeclaration" && Array.isArray(node.specifiers)) {
    const imported = node.specifiers.some(
      (s) =>
        isRecord(s) &&
        s.type === "ImportSpecifier" &&
        isRecord(s.imported) &&
        typeof s.imported.name === "string" &&
        imports.has(s.imported.name),
    );
    if (imported) return true;
  }
  return (
    isPostgresEnvRead(node) ||
    Object.values(node).some((v) => hasPostgresUsage(v, imports))
  );
}

/** Local `.ts` imports under `tools/packages/` resolved relative to `rel`. */
function localPackageImports(
  root: string,
  rel: string,
  program: Record<string, unknown>,
): string[] {
  const body = Array.isArray(program.body) ? program.body : [];
  const base = dirname(rel).replaceAll("\\", "/");
  const out: string[] = [];
  for (const stmt of body) {
    if (!isRecord(stmt) || stmt.type !== "ImportDeclaration") continue;
    const spec =
      isRecord(stmt.source) && typeof stmt.source.value === "string"
        ? stmt.source.value
        : "";
    if (!spec.startsWith(".")) continue;
    const target = posix.normalize(`${base}/${spec}`);
    if (
      target.startsWith(PACKAGES_TOOLS_PREFIX) &&
      !target.endsWith("hub-program-install.ts") &&
      !target.endsWith("postgres-fixture.ts") &&
      existsSync(join(root, target))
    )
      out.push(target);
  }
  return out;
}

/** Whether a test file (or a local fixture it imports) needs the `packages` PostgreSQL server. */
function requiresPostgres(
  root: string,
  rel: string,
  memo: Map<string, boolean>,
  direct = true,
  visiting = new Set<string>(),
): boolean {
  if (!direct && memo.has(rel)) return memo.get(rel) ?? false;
  if (visiting.has(rel)) return false;
  visiting.add(rel);
  const source = readFileSync(join(root, rel), "utf8");
  const program = parseSync(rel, source).program as unknown as Record<
    string,
    unknown
  >;
  const imports = direct ? DIRECT_POSTGRES_IMPORTS : FIXTURE_POSTGRES_IMPORTS;
  const hit =
    hasPostgresUsage(program, imports) ||
    localPackageImports(root, rel, program).some((dep) =>
      requiresPostgres(root, dep, memo, false, visiting),
    );
  if (!direct) memo.set(rel, hit);
  return hit;
}

/** Every `.test.ts` file under `dir`, returned as posix paths relative to `root`. */
function walkTests(root: string, relDir: string): string[] {
  const dir = join(root, relDir);
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walkTests(root, rel));
    else if (entry.name.endsWith(".test.ts")) out.push(rel);
  }
  return out;
}

/**
 * Every test file under `tools/packages/` (outside `hub-recovery-gate/`, which
 * runs in its own `recovery-gate` job) that needs the `packages` job's
 * PostgreSQL pair.
 */
export function discoverPostgresPackageTests(root: string): string[] {
  const memo = new Map<string, boolean>();
  return walkTests(root, "tools/packages")
    .filter((rel) => !rel.startsWith(RECOVERY_GATE_PREFIX))
    .filter((rel) => requiresPostgres(root, rel, memo))
    .sort((a, b) => a.localeCompare(b));
}

/** All test files listed across `shards`, with duplicates preserved. */
export function shardTestFiles(
  shards: readonly PackageShard[] = PACKAGE_SHARDS,
): string[] {
  return shards.flatMap((shard) => shard.phases.flatMap((p) => [...p.files]));
}

function validateOneShard(
  root: string,
  shard: PackageShard,
  discovered: ReadonlySet<string>,
  seen: Map<string, string>,
  problems: string[],
): void {
  const files = shard.phases.flatMap((p) => p.files);
  if (!shard.postgres && files.length > 0)
    problems.push(
      `non-PostgreSQL shard '${shard.name}' lists test files: ${files.join(", ")}`,
    );
  if (shard.postgres && files.length === 0)
    problems.push(`PostgreSQL shard '${shard.name}' lists no test files`);
  for (const file of files) {
    const prior = seen.get(file);
    if (prior !== undefined)
      problems.push(
        `test file '${file}' appears in multiple shards: ${prior}, ${shard.name}`,
      );
    else seen.set(file, shard.name);
    if (!existsSync(join(root, file)))
      problems.push(`shard '${shard.name}' names missing file: ${file}`);
    else if (!discovered.has(file))
      problems.push(
        `shard '${shard.name}' names file that does not require PostgreSQL: ${file}`,
      );
  }
}

/** Validate that `shards` partitions every PostgreSQL test file under `root` exactly once. */
export function validateShardPartition(
  root: string,
  shards: readonly PackageShard[] = PACKAGE_SHARDS,
): string[] {
  const problems: string[] = [];
  const names = new Set<string>();
  const seen = new Map<string, string>();
  const discovered = new Set(discoverPostgresPackageTests(root));

  for (const shard of shards) {
    if (names.has(shard.name)) problems.push(`duplicate shard: ${shard.name}`);
    names.add(shard.name);
    validateOneShard(root, shard, discovered, seen, problems);
  }

  for (const file of discovered) {
    if (!seen.has(file))
      problems.push(
        `PostgreSQL test file is not assigned to any shard: ${file}`,
      );
  }
  return problems;
}

type WorkflowJob = {
  needs?: string | string[];
  strategy?: {
    "fail-fast"?: boolean;
    matrix?: { shard?: unknown };
  };
  "timeout-minutes"?: number;
  steps?: unknown[];
};

const asNeeds = (needs: string | string[] | undefined): string[] =>
  typeof needs === "string" ? [needs] : Array.isArray(needs) ? needs : [];

function validatePackagesStrategy(
  pkg: WorkflowJob,
  expected: readonly string[],
  problems: string[],
): void {
  const matrixShards = pkg.strategy?.matrix?.shard;
  const matches =
    Array.isArray(matrixShards) &&
    matrixShards.length === expected.length &&
    matrixShards.every((s, i) => s === expected[i]);
  if (!matches) {
    problems.push(
      `packages matrix shards ${JSON.stringify(matrixShards)} do not match ${JSON.stringify(expected)}`,
    );
  }
  if (pkg.strategy?.["fail-fast"] !== false)
    problems.push("packages strategy.fail-fast must be false");
  const timeout = pkg["timeout-minutes"];
  if (typeof timeout !== "number" || timeout <= 0 || timeout > 25) {
    problems.push(
      `packages timeout-minutes must be in 1..25 (got ${String(timeout)})`,
    );
  }
}

function validatePackagesSteps(pkg: WorkflowJob, problems: string[]): void {
  const steps = (pkg.steps ?? []).filter(isRecord);
  const pgStep = steps.find((s) => s.id === "hub-postgres");
  if (!pgStep) problems.push("packages job has no 'hub-postgres' step");
  else if (!String(pgStep.if ?? "").includes("matrix.shard != 'boundary'"))
    problems.push(
      "hub-postgres step must run only on PostgreSQL shards (matrix.shard != 'boundary')",
    );

  const runStep = steps.find((s) =>
    String(s.run ?? "").includes("tools/packages/ci-shards.ts --run"),
  );
  if (!runStep)
    problems.push(
      "packages job has no step invoking tools/packages/ci-shards.ts --run",
    );
  else if (String(runStep.run ?? "").includes("$" + "{{"))
    problems.push("packages shard run step must pass expressions via env:");
}

/** Validate `.github/workflows/gates.yml` against `shards` and the `gates` summary job. */
export function validateWorkflowShards(
  root: string,
  shards: readonly PackageShard[] = PACKAGE_SHARDS,
  workflowRel = ".github/workflows/gates.yml",
): string[] {
  const problems = validateShardPartition(root, shards);
  const wf = loadYaml(readFileSync(join(root, workflowRel), "utf8")) as {
    jobs?: Record<string, WorkflowJob>;
  };
  const pkg = wf.jobs?.packages;
  if (!pkg) return [...problems, "workflow defines no 'packages' job"];

  validatePackagesStrategy(
    pkg,
    shards.map((s) => s.name),
    problems,
  );
  validatePackagesSteps(pkg, problems);

  const gates = wf.jobs?.gates;
  if (!gates) problems.push("workflow defines no 'gates' summary job");
  else if (!asNeeds(gates.needs).includes("packages"))
    problems.push("summary job 'gates' must list 'packages' in needs");

  return problems;
}

const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, "g");
const stripAnsi = (text: string): string => text.replace(ANSI_RE, "");
const escapeRegExp = (text: string): string =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Find required walkthrough or checkpoint cases absent from `output`. */
export function missingRequiredCases(
  output: string,
  cases: readonly string[],
  optionalDuration: boolean,
): string[] {
  const clean = stripAnsi(output);
  const suffix = optionalDuration
    ? "(?: \\[[0-9.]+ms\\])?"
    : " \\[[0-9.]+ms\\]";
  return cases.filter((name) => {
    const pattern = new RegExp(
      `^\\(pass\\) ${escapeRegExp(name)}${suffix}\\r?$`,
      "m",
    );
    return !pattern.test(clean);
  });
}

async function captureAndForward(
  stream: ReadableStream<Uint8Array> | null,
  target: NodeJS.WriteStream,
): Promise<string> {
  if (!stream) return "";
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  for await (const chunk of stream) {
    target.write(chunk);
    chunks.push(decoder.decode(chunk, { stream: true }));
  }
  chunks.push(decoder.decode());
  return chunks.join("");
}

async function runPhase(
  root: string,
  phase: ShardPhase,
  env: Record<string, string | undefined>,
): Promise<boolean> {
  const args = [
    process.execPath,
    "run",
    "test",
    ...(phase.parallel ? [`--parallel=${phase.parallel}`] : []),
    ...phase.files.map((file) => `./${file}`),
  ];
  const proc = Bun.spawn(args, {
    cwd: root,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    captureAndForward(proc.stdout, process.stdout),
    captureAndForward(proc.stderr, process.stderr),
    proc.exited,
  ]);
  const combined = `${stdout}\n${stderr}`;
  let ok = exitCode === 0;

  if (phase.kind === "walkthrough" || phase.kind === "checkpoint") {
    const missing = missingRequiredCases(
      combined,
      phase.requiredCases ?? [],
      phase.kind === "checkpoint",
    );
    for (const name of missing) {
      const prefix = env.GITHUB_ACTIONS ? "::error::" : "error: ";
      console.error(
        `${prefix}the PostgreSQL ${phase.kind} case did not run and pass: ${name}`,
      );
      ok = false;
    }
  } else if (phase.kind === "retry") {
    const dir = mkdtempSync(join(tmpdir(), "jig-hub-retry-"));
    try {
      const report = join(dir, "hub-retry.out");
      writeFileSync(report, stripAnsi(combined));
      const check = Bun.spawnSync(
        [
          process.execPath,
          join(root, "tools/packages/hub-retry-cases.ts"),
          report,
        ],
        { cwd: root, env, stdout: "inherit", stderr: "inherit" },
      );
      if (check.exitCode !== 0) ok = false;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return ok;
}

/** Run every phase of a named PostgreSQL shard; returns exit code (0 or 1). */
export async function runShard(
  root: string,
  shardName: string,
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  const shard = PACKAGE_SHARDS.find((s) => s.name === shardName);
  if (!shard) {
    console.error(`unknown package shard: ${shardName}`);
    return 1;
  }
  if (!shard.postgres) {
    console.error(`shard '${shardName}' is not a PostgreSQL test shard`);
    return 1;
  }
  if (!env.JIG_HUB_POSTGRES_TEST_URL) {
    console.error("JIG_HUB_POSTGRES_TEST_URL is empty or unset");
    return 1;
  }
  let allOk = true;
  for (const phase of shard.phases) {
    const passed = await runPhase(root, phase, env);
    if (!passed) allOk = false;
  }
  return allOk ? 0 : 1;
}

async function main(argv: readonly string[]): Promise<number> {
  const root = resolve(import.meta.dir, "../..");
  const [flag, arg] = argv;
  if (flag === "--check") {
    const problems = validateWorkflowShards(root);
    if (problems.length > 0) {
      for (const problem of problems) console.error(`ci-shards: ${problem}`);
      return 1;
    }
    const files = shardTestFiles();
    console.log(
      `ci-shards: OK — ${PACKAGE_SHARDS.length} shards cover all ${files.length} PostgreSQL test files`,
    );
    return 0;
  }
  if (flag === "--run" && arg) return await runShard(root, arg);
  console.error(
    "usage: bun tools/packages/ci-shards.ts (--check | --run <shard>)",
  );
  return 2;
}

if (import.meta.main) cli(() => main(process.argv.slice(2)));
