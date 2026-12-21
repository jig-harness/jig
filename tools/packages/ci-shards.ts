#!/usr/bin/env bun
/**
 * Measured CI shards for the `packages` job in `.github/workflows/gates.yml`.
 *
 * Shards are balanced from the three green push runs on `hub-1.0` preceding
 * this split (50733923231, 50731272125, 50730460974) plus #4163's repair
 * base-advance run (50735158245), keeping every PostgreSQL shard around 6-8
 * minutes instead of 22-30 minutes serially:
 * - `boundary`: package boundary checks with Turborepo cache (no PostgreSQL)
 * - `first-run`: `tools/packages/first-run.test.ts` (~450s avg)
 * - `repair-rounds`: `tools/packages/repair-rounds.test.ts` (~447s avg)
 * - `repair-base`: `tools/packages/repair-base.test.ts` (~356s)
 * - `program`: remaining walkthroughs, retry cases and checkpoint tests (~458s avg)
 *
 * Usage:
 *   bun tools/packages/ci-shards.ts --check
 *   bun tools/packages/ci-shards.ts --run <shard> [--phase <walkthrough|retry|checkpoint>]
 */
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { parseSync } from "oxc-parser";
import { cli } from "../../lib/cli.ts";
import { isRecord } from "../../lib/record.ts";
import { load as loadYaml } from "../../lib/vendor/js-yaml.mjs";
import {
  caseResult,
  JunitReportError,
  parseJunitReport,
} from "../../plugin/shared/junit-report.ts";
import { Defect } from "../../plugin/shared/outcome.ts";
import { JUNIT_COPY_ENV } from "../../scripts/test.ts";
import { TEST_FILE } from "../../scripts/test-reach.ts";
import { requiredRetryCases } from "./hub-retry-cases.ts";
import { prepareProtocol } from "./hub-server-install.ts";
import {
  MAX_SHARD_TIMEOUT_MINUTES,
  PACKAGE_SHARDS,
  type PackageShard,
  type PhaseKind,
  type ShardPhase,
} from "./ci-shards-manifest.ts";

export {
  MAX_SHARD_TIMEOUT_MINUTES,
  PACKAGE_SHARDS,
  type PackageShard,
  type PhaseKind,
  type ShardPhase,
};

const POSTGRES_FIXTURE_SOURCES: Readonly<Record<string, ReadonlySet<string>>> =
  {
    "tools/packages/hub-program-install.ts": new Set(["provisionAnchor"]),
    "tools/packages/recovery-log/postgres-fixture.ts": new Set([
      "postgresAddress",
      "recoveryDatabase",
    ]),
  };

/** Dual-backend helpers that fall back to SQLite when JIG_HUB_POSTGRES_TEST_URL is unset. */
const DUAL_BACKEND_FIXTURES = new Set(["tools/packages/hub-offers-fixture.ts"]);

const IMPLIED_EXTENSIONS = [
  "",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  "/index.ts",
  "/index.tsx",
  "/index.mts",
  "/index.js",
  "/index.jsx",
  "/index.mjs",
];

const PG_URL_ENV = "JIG_HUB_POSTGRES_TEST_URL";
const RECOVERY_GATE_PREFIX = "tools/packages/hub-recovery-gate/";

const isIdent = (node: unknown, name: string): boolean =>
  isRecord(node) && node.type === "Identifier" && node.name === name;

const propKeyName = (node: unknown, computed: boolean): string | undefined => {
  if (!isRecord(node)) return undefined;
  if (computed) return node.type === "Literal" ? String(node.value) : undefined;
  if (node.type === "Identifier" && typeof node.name === "string")
    return node.name;
  if (node.type === "Literal") return String(node.value);
  return undefined;
};

const isEnvObject = (
  node: unknown,
  envAliases: ReadonlySet<string>,
): boolean => {
  if (
    isRecord(node) &&
    node.type === "Identifier" &&
    typeof node.name === "string" &&
    envAliases.has(node.name)
  )
    return true;
  if (!isRecord(node) || node.type !== "MemberExpression") return false;
  const root = isIdent(node.object, "process") || isIdent(node.object, "Bun");
  return root && propKeyName(node.property, Boolean(node.computed)) === "env";
};

const hasPatternKey = (
  pattern: Record<string, unknown>,
  wanted: ReadonlySet<string>,
): boolean =>
  pattern.type === "ObjectPattern" &&
  Array.isArray(pattern.properties) &&
  pattern.properties.some(
    (p) =>
      isRecord(p) &&
      p.type === "Property" &&
      wanted.has(propKeyName(p.key, Boolean(p.computed)) ?? ""),
  );

const PG_URL_KEYS = new Set([PG_URL_ENV]);

/** Collect top-level / local aliases bound directly to `process.env` or `Bun.env`. */
function collectEnvAliases(node: unknown, aliases: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) collectEnvAliases(item, aliases);
    return;
  }
  if (!isRecord(node)) return;
  if (
    node.type === "VariableDeclarator" &&
    isRecord(node.id) &&
    node.id.type === "Identifier" &&
    typeof node.id.name === "string" &&
    isEnvObject(node.init, aliases)
  ) {
    aliases.add(node.id.name);
  }
  for (const val of Object.values(node)) collectEnvAliases(val, aliases);
}

/** Whether `node` reads `JIG_HUB_POSTGRES_TEST_URL` via member access or destructuring of `process.env` / `Bun.env` (or an alias). */
function isPostgresEnvRead(
  node: Record<string, unknown>,
  envAliases: ReadonlySet<string>,
): boolean {
  if (node.type === "MemberExpression" && isEnvObject(node.object, envAliases))
    return propKeyName(node.property, Boolean(node.computed)) === PG_URL_ENV;
  return (
    node.type === "VariableDeclarator" &&
    isEnvObject(node.init, envAliases) &&
    isRecord(node.id) &&
    hasPatternKey(node.id, PG_URL_KEYS)
  );
}

const JS_TS_MODULE = /\.(?:[cm]?[jt]s|[jt]sx)$/i;

const isRegularFile = (path: string): boolean =>
  statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;

/** Resolve a relative JS/TS specifier (including extensionless & directory index imports) to a repo-relative posix file path. */
function resolveRelative(
  root: string,
  rel: string,
  spec: string,
): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  const base = dirname(rel).replaceAll("\\", "/");
  const joined = posix.normalize(`${base}/${spec}`);
  if (joined.startsWith("..")) return undefined;
  for (const ext of IMPLIED_EXTENSIONS) {
    const candidate = `${joined}${ext}`;
    if (isRegularFile(join(root, candidate)))
      return JS_TS_MODULE.test(candidate) ? candidate : undefined;
  }
  return undefined;
}

const isModuleLink = (stmt: Record<string, unknown>): boolean =>
  (stmt.type === "ImportDeclaration" && stmt.importKind !== "type") ||
  (stmt.type === "ExportNamedDeclaration" && stmt.exportKind !== "type") ||
  (stmt.type === "ExportAllDeclaration" && stmt.exportKind !== "type");

function specifierSourceName(s: Record<string, unknown>): string | undefined {
  const ref =
    s.type === "ImportSpecifier"
      ? s.imported
      : s.type === "ExportSpecifier"
        ? s.local
        : undefined;
  return isRecord(ref) && typeof ref.name === "string" ? ref.name : undefined;
}

function inspectSpecifiers(
  specifiers: readonly unknown[],
  wanted: ReadonlySet<string>,
  namespaces: Map<string, ReadonlySet<string>>,
): boolean {
  let hit = false;
  for (const s of specifiers) {
    if (!isRecord(s) || s.importKind === "type" || s.exportKind === "type")
      continue;
    const sourceName = specifierSourceName(s);
    if (sourceName && wanted.has(sourceName)) hit = true;
    if (
      s.type === "ImportNamespaceSpecifier" &&
      isRecord(s.local) &&
      typeof s.local.name === "string"
    )
      namespaces.set(s.local.name, wanted);
  }
  return hit;
}

/** Every non-type relative import/re-export statement in `program` paired with its resolved repo path. */
function moduleLinks(
  root: string,
  rel: string,
  program: Record<string, unknown>,
): Array<{ stmt: Record<string, unknown>; target: string }> {
  const body = Array.isArray(program.body) ? program.body : [];
  const out: Array<{ stmt: Record<string, unknown>; target: string }> = [];
  for (const stmt of body) {
    if (!isRecord(stmt) || !isModuleLink(stmt)) continue;
    const spec =
      isRecord(stmt.source) && typeof stmt.source.value === "string"
        ? stmt.source.value
        : "";
    const target = resolveRelative(root, rel, spec);
    if (target) out.push({ stmt, target });
  }
  return out;
}

/** Collect namespace-import aliases (`import * as ns from "<fixture>"`) and detect direct named imports. */
function inspectImports(
  links: ReadonlyArray<{ stmt: Record<string, unknown>; target: string }>,
  sources: Readonly<Record<string, ReadonlySet<string>>>,
): { directHit: boolean; namespaces: Map<string, ReadonlySet<string>> } {
  const namespaces = new Map<string, ReadonlySet<string>>();
  let directHit = false;
  for (const { stmt, target } of links) {
    const wanted = sources[target];
    if (!wanted) continue;
    if (
      stmt.type === "ExportAllDeclaration" ||
      (Array.isArray(stmt.specifiers) &&
        inspectSpecifiers(stmt.specifiers, wanted, namespaces))
    )
      directHit = true;
  }
  return { directHit, namespaces };
}

/** Collect dynamic `import("./...")` literal specifiers anywhere in `node`. */
function collectDynamicImports(
  root: string,
  rel: string,
  node: unknown,
  out: string[],
): void {
  if (Array.isArray(node)) {
    for (const item of node) collectDynamicImports(root, rel, item, out);
    return;
  }
  if (!isRecord(node)) return;
  if (
    node.type === "ImportExpression" &&
    isRecord(node.source) &&
    node.source.type === "Literal" &&
    typeof node.source.value === "string"
  ) {
    const target = resolveRelative(root, rel, node.source.value);
    if (target) out.push(target);
  }
  for (const val of Object.values(node))
    collectDynamicImports(root, rel, val, out);
}

/** Whether `node` accesses `ns.<wanted>` or destructures `{ <wanted> } = ns` for a tracked namespace alias. */
function isNamespaceAccess(
  node: Record<string, unknown>,
  namespaces: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  if (
    node.type === "MemberExpression" &&
    isRecord(node.object) &&
    node.object.type === "Identifier" &&
    typeof node.object.name === "string"
  ) {
    const wanted = namespaces.get(node.object.name);
    const key = propKeyName(node.property, Boolean(node.computed));
    return Boolean(wanted && key && wanted.has(key));
  }
  if (
    node.type === "VariableDeclarator" &&
    isRecord(node.init) &&
    node.init.type === "Identifier" &&
    typeof node.init.name === "string" &&
    isRecord(node.id)
  ) {
    const wanted = namespaces.get(node.init.name);
    return Boolean(wanted && hasPatternKey(node.id, wanted));
  }
  return false;
}

/** Whether `node` reads `JIG_HUB_POSTGRES_TEST_URL` or accesses a tracked namespace fixture. */
function hasEnvOrNamespaceUsage(
  node: unknown,
  namespaces: ReadonlyMap<string, ReadonlySet<string>>,
  envAliases: ReadonlySet<string>,
): boolean {
  if (Array.isArray(node))
    return node.some((n) => hasEnvOrNamespaceUsage(n, namespaces, envAliases));
  if (!isRecord(node)) return false;
  return (
    isPostgresEnvRead(node, envAliases) ||
    isNamespaceAccess(node, namespaces) ||
    Object.values(node).some((v) =>
      hasEnvOrNamespaceUsage(v, namespaces, envAliases),
    )
  );
}

/** Non-type local relative imports/re-exports/dynamic imports excluding root/dual-backend fixtures. */
function localPackageImports(
  root: string,
  rel: string,
  program: Record<string, unknown>,
  links: ReadonlyArray<{ stmt: Record<string, unknown>; target: string }>,
): string[] {
  const targets = links.map(({ target }) => target);
  collectDynamicImports(root, rel, program, targets);
  return targets.filter(
    (target) =>
      !(target in POSTGRES_FIXTURE_SOURCES) &&
      !DUAL_BACKEND_FIXTURES.has(target) &&
      isRegularFile(join(root, target)),
  );
}

/** Parse a TypeScript/JavaScript source file, recording syntax errors into `parseErrors`. */
function parseFile(
  root: string,
  rel: string,
  parseErrors: string[],
): Record<string, unknown> | undefined {
  const source = readFileSync(join(root, rel), "utf8");
  const parsed = parseSync(rel, source);
  if (parsed.errors.length > 0) {
    const first = parsed.errors[0]?.message ?? "syntax error";
    parseErrors.push(`cannot parse ${rel}: ${first}`);
    return undefined;
  }
  return parsed.program as unknown as Record<string, unknown>;
}

/** Whether a test file (or a local fixture it imports) needs the `packages` PostgreSQL server. */
function requiresPostgres(
  root: string,
  rel: string,
  memo: Map<string, boolean>,
  parseErrors: string[],
  direct = true,
  visiting = new Set<string>(),
): boolean {
  if (!direct && memo.has(rel)) return memo.get(rel) ?? false;
  if (visiting.has(rel)) return false;
  visiting.add(rel);
  const program = parseFile(root, rel, parseErrors);
  if (!program) return false;
  const links = moduleLinks(root, rel, program);
  const { directHit, namespaces } = inspectImports(
    links,
    POSTGRES_FIXTURE_SOURCES,
  );
  const envAliases = new Set<string>();
  collectEnvAliases(program, envAliases);
  const hit =
    directHit ||
    hasEnvOrNamespaceUsage(program, namespaces, envAliases) ||
    localPackageImports(root, rel, program, links).some((dep) =>
      requiresPostgres(root, dep, memo, parseErrors, false, visiting),
    );
  if (!direct) memo.set(rel, hit);
  return hit;
}

/** Every test file under `dir` matching Bun's canonical `TEST_FILE` pattern. */
function walkTests(root: string, relDir: string): string[] {
  const dir = join(root, relDir);
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walkTests(root, rel));
    else if (TEST_FILE.test(entry.name)) out.push(rel);
  }
  return out;
}

/**
 * Every test file under `tools/packages/` (outside `hub-recovery-gate/`, which
 * runs in its own `recovery-gate` job) that needs the `packages` job's
 * PostgreSQL pair, plus any parse errors encountered while scanning.
 */
export function scanPostgresPackageTests(root: string): {
  files: string[];
  parseErrors: string[];
} {
  const memo = new Map<string, boolean>();
  const parseErrors: string[] = [];
  const files = walkTests(root, "tools/packages")
    .filter((rel) => !rel.startsWith(RECOVERY_GATE_PREFIX))
    .filter((rel) => requiresPostgres(root, rel, memo, parseErrors))
    .sort((a, b) => a.localeCompare(b));
  return { files, parseErrors };
}

/** Discover PostgreSQL test files under `tools/packages/`; throws on syntax errors. */
export function discoverPostgresPackageTests(root: string): string[] {
  const { files, parseErrors } = scanPostgresPackageTests(root);
  if (parseErrors.length > 0) throw new Defect(parseErrors.join("; "));
  return files;
}

/** All test files listed across `shards`, with duplicates preserved. */
export function shardTestFiles(
  shards: readonly PackageShard[] = PACKAGE_SHARDS,
): string[] {
  return shards.flatMap((shard) => shard.phases.flatMap((p) => [...p.files]));
}

function validatePhaseCases(
  shardName: string,
  phase: ShardPhase,
  problems: string[],
): void {
  if (phase.kind !== "walkthrough" && phase.kind !== "checkpoint") return;
  const map = phase.requiredCases;
  if (!map || Object.keys(map).length === 0) {
    problems.push(
      `shard '${shardName}' ${phase.kind} phase must declare non-empty requiredCases`,
    );
    return;
  }
  for (const file of phase.files) {
    const cases = map[file];
    if (!cases || cases.length === 0)
      problems.push(
        `shard '${shardName}' ${phase.kind} phase declares no requiredCases for ${file}`,
      );
  }
  for (const file of Object.keys(map)) {
    if (!phase.files.includes(file))
      problems.push(
        `shard '${shardName}' ${phase.kind} requiredCases names unlisted file: ${file}`,
      );
  }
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
  for (const phase of shard.phases)
    validatePhaseCases(shard.name, phase, problems);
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
  const { files: found, parseErrors } = scanPostgresPackageTests(root);
  const problems = [...parseErrors];
  const names = new Set<string>();
  const seen = new Map<string, string>();
  const discovered = new Set(found);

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

type WorkflowStep = Record<string, unknown>;
type WorkflowJob = {
  if?: string;
  needs?: string | string[];
  strategy?: {
    "fail-fast"?: boolean;
    matrix?: Record<string, unknown>;
  };
  "timeout-minutes"?: number;
  steps?: unknown[];
};

const EXPR_OPEN = "$" + "{{";
const asNeeds = (needs: string | string[] | undefined): string[] =>
  typeof needs === "string" ? [needs] : Array.isArray(needs) ? needs : [];

/** Executable (non-comment, non-blank) lines of a shell step script. */
function shellLines(script: unknown): string[] {
  if (typeof script !== "string") return [];
  return script
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

function validatePackagesStrategy(
  pkg: WorkflowJob,
  expected: readonly string[],
  problems: string[],
): void {
  const matrix = pkg.strategy?.matrix;
  const keys = isRecord(matrix) ? Object.keys(matrix) : [];
  const shards = isRecord(matrix) ? matrix.shard : undefined;
  const exactShape =
    keys.length === 1 &&
    keys[0] === "shard" &&
    Array.isArray(shards) &&
    shards.length === expected.length &&
    shards.every((s, i) => s === expected[i]);
  if (!exactShape)
    problems.push(
      `packages matrix must have only axis 'shard' matching ${JSON.stringify(expected)} (got keys=${JSON.stringify(keys)}, shard=${JSON.stringify(shards)})`,
    );
  if (pkg.strategy?.["fail-fast"] !== false)
    problems.push("packages strategy.fail-fast must be false");
  const timeout = pkg["timeout-minutes"];
  if (
    typeof timeout !== "number" ||
    !Number.isInteger(timeout) ||
    timeout <= 0 ||
    timeout > MAX_SHARD_TIMEOUT_MINUTES
  )
    problems.push(
      `packages timeout-minutes must be an integer in 1..${MAX_SHARD_TIMEOUT_MINUTES} (got ${String(timeout)})`,
    );
}

function validateInstallStep(
  steps: readonly WorkflowStep[],
  problems: string[],
): number {
  const installIdx = steps.findIndex((s) => s.id === "install");
  if (installIdx < 0) {
    problems.push("packages job has no 'install' step");
    return -1;
  }
  const install = steps[installIdx];
  if (install?.if !== undefined)
    problems.push(
      "packages install step must run unconditionally on all shards",
    );
  if (install?.["continue-on-error"] !== undefined)
    problems.push("packages install step must not set continue-on-error");
  return installIdx;
}

function validatePostgresSetupStep(
  steps: readonly WorkflowStep[],
  problems: string[],
): number {
  const installIdx = validateInstallStep(steps, problems);
  const pgIdx = steps.findIndex((s) => s.id === "hub-postgres");
  if (pgIdx < 0) {
    problems.push("packages job has no 'hub-postgres' step");
    return -1;
  }
  const pg = steps[pgIdx];
  if (installIdx >= 0 && pgIdx <= installIdx)
    problems.push("hub-postgres step must run after install");
  if (pg?.["continue-on-error"] !== undefined)
    problems.push("hub-postgres step must not set continue-on-error");
  const expectedIf = `${EXPR_OPEN} !cancelled() && matrix.shard != 'boundary' && steps.install.outcome == 'success' }}`;
  if (pg?.if !== expectedIf)
    problems.push(`hub-postgres if must be ${expectedIf}`);
  const lines = shellLines(pg?.run);
  if (
    lines.length !== 2 ||
    lines[0] !== "url=$(tools/packages/start-hub-postgres.sh)" ||
    lines[1] !== 'echo "url=$url" >> "$GITHUB_OUTPUT"'
  )
    problems.push(
      "hub-postgres step must run start-hub-postgres.sh and write url to GITHUB_OUTPUT",
    );
  const env = isRecord(pg?.env) ? pg.env : {};
  if (
    !/^[0-9][0-9.]*-alpine@sha256:[0-9a-f]{64}$/.test(
      String(env.HUB_POSTGRES_VERSION ?? ""),
    )
  )
    problems.push("hub-postgres HUB_POSTGRES_VERSION must be digest-pinned");
  return pgIdx;
}

const PG_URL_GUARD_LINE = /^:\s*"\$\{JIG_HUB_POSTGRES_TEST_URL:\?[^}]+\}"$/;

function validatePhaseStep(
  steps: readonly WorkflowStep[],
  pgIdx: number,
  kind: PhaseKind,
  expectedIf: string,
  problems: string[],
): void {
  const expectedCmd = `bun tools/packages/ci-shards.ts --run "$PACKAGE_SHARD" --phase ${kind}`;
  const matches = steps
    .map((step, idx) => ({ step, idx, lines: shellLines(step.run) }))
    .filter(({ lines }) => lines.includes(expectedCmd));
  if (matches.length !== 1) {
    problems.push(
      `packages job must have exactly one step executing '${expectedCmd}' (found ${matches.length})`,
    );
    return;
  }
  const found = matches[0];
  if (!found) return;
  const { step, idx, lines } = found;
  if (pgIdx >= 0 && idx <= pgIdx)
    problems.push(`packages ${kind} step must run after hub-postgres`);
  if (step["continue-on-error"] !== undefined)
    problems.push(`packages ${kind} step must not set continue-on-error`);
  if (step.if !== expectedIf)
    problems.push(`packages ${kind} step if must be ${expectedIf}`);
  if (String(step.run ?? "").includes(EXPR_OPEN))
    problems.push(`packages ${kind} step must pass expressions via env:`);
  if (
    lines.length !== 2 ||
    !PG_URL_GUARD_LINE.test(lines[0] ?? "") ||
    lines[1] !== expectedCmd
  )
    problems.push(
      `packages ${kind} step must guard JIG_HUB_POSTGRES_TEST_URL and run only '${expectedCmd}'`,
    );
  const env = isRecord(step.env) ? step.env : {};
  if (env.PACKAGE_SHARD !== `${EXPR_OPEN} matrix.shard }}`)
    problems.push(
      `packages ${kind} step must set PACKAGE_SHARD from matrix.shard`,
    );
  if (
    env.JIG_HUB_POSTGRES_TEST_URL !==
    `${EXPR_OPEN} steps.hub-postgres.outputs.url }}`
  )
    problems.push(
      `packages ${kind} step must set JIG_HUB_POSTGRES_TEST_URL from hub-postgres`,
    );
}

function validateSummaryGatesJob(
  gates: WorkflowJob | undefined,
  problems: string[],
): void {
  if (!gates) {
    problems.push("workflow defines no 'gates' summary job");
    return;
  }
  if (!asNeeds(gates.needs).includes("packages"))
    problems.push("summary job 'gates' must list 'packages' in needs");
  if (gates.if !== `${EXPR_OPEN} !cancelled() }}`)
    problems.push("summary job 'gates' if must be !cancelled()");
  const steps = (gates.steps ?? []).filter(isRecord);
  const req = steps.find((s) => s.name === "Require every selected job");
  if (!req) {
    problems.push(
      "summary job 'gates' has no 'Require every selected job' step",
    );
    return;
  }
  if (req["continue-on-error"] !== undefined)
    problems.push(
      "'Require every selected job' must not set continue-on-error",
    );
  const expectedIf = `${EXPR_OPEN} !(github.event.label.name && github.event.label.name != 'ci:hold') }}`;
  if (req.if !== expectedIf)
    problems.push(`'Require every selected job' if must be ${expectedIf}`);
  const env = isRecord(req.env) ? req.env : {};
  if (env.PACKAGES !== `${EXPR_OPEN} needs.packages.result }}`)
    problems.push(
      "'Require every selected job' must bind PACKAGES to needs.packages.result",
    );
  if (
    env.PACKAGES_SELECTED !==
    `${EXPR_OPEN} contains(needs.areas.outputs.areas, '"packages"') }}`
  )
    problems.push(
      "'Require every selected job' must bind PACKAGES_SELECTED to areas",
    );
  const run = String(req.run ?? "");
  if (
    !run.includes('[ "$PACKAGES" = success ]') ||
    !run.includes('[ "$PACKAGES" = skipped ]')
  )
    problems.push(
      "'Require every selected job' must verify PACKAGES is success when selected and skipped otherwise",
    );
}

function expectedPhaseIf(
  shards: readonly PackageShard[],
  kind: PhaseKind,
  problems: string[],
): string | undefined {
  const pgShards = shards.filter((s) => s.postgres);
  const owners = pgShards
    .filter((s) => s.phases.some((p) => p.kind === kind))
    .map((s) => s.name);
  if (owners.length === 0) return undefined;
  if (owners.length === pgShards.length)
    return `${EXPR_OPEN} !cancelled() && steps.hub-postgres.outcome == 'success' }}`;
  if (owners.length === 1)
    return `${EXPR_OPEN} !cancelled() && matrix.shard == '${owners[0]}' && steps.hub-postgres.outcome == 'success' }}`;
  problems.push(
    `phase '${kind}' is owned by subset ${JSON.stringify(owners)}; expected all PostgreSQL shards or one shard`,
  );
  return undefined;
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
  const steps = (pkg.steps ?? []).filter(isRecord);
  const pgIdx = validatePostgresSetupStep(steps, problems);
  for (const kind of ["walkthrough", "retry", "checkpoint"] as const) {
    const cond = expectedPhaseIf(shards, kind, problems);
    if (cond) validatePhaseStep(steps, pgIdx, kind, cond, problems);
  }

  validateSummaryGatesJob(wf.jobs?.gates, problems);
  return problems;
}

/** Normalize a JUnit suite `file` attribute to a repo-relative posix path. */
function normalizeReportFile(file: string, root: string): string {
  const posixFile = file.replaceAll("\\", "/").replace(/^\.\//, "");
  const posixRoot = `${root.replaceAll("\\", "/").replace(/\/$/, "")}/`;
  return posixFile.startsWith(posixRoot)
    ? posixFile.slice(posixRoot.length)
    : posixFile;
}

/** Resolve a case's unique normalized file across its suite ancestry, rejecting missing or conflicting files. */
function resolveCaseFile(
  c: ReturnType<typeof parseJunitReport>["cases"][number],
  suites: ReturnType<typeof parseJunitReport>["suites"],
  root: string,
  problems: string[],
): string | undefined {
  const files = new Set<string>();
  for (const idx of c.suites) {
    const file = suites[idx]?.file;
    if (file !== undefined && file !== "")
      files.add(normalizeReportFile(file, root));
  }
  if (files.size === 0) {
    problems.push(
      `case '${c.name}' has no suite file attribute in JUnit report`,
    );
    return undefined;
  }
  if (files.size > 1) {
    problems.push(
      `case '${c.name}' has conflicting suite files: ${[...files].join(", ")}`,
    );
    return undefined;
  }
  return [...files][0];
}

function collectPassedByFile(
  report: ReturnType<typeof parseJunitReport>,
  root: string,
  problems: string[],
): Map<string, Set<string>> {
  const passedByFile = new Map<string, Set<string>>();
  for (const c of report.cases) {
    const file = resolveCaseFile(c, report.suites, root, problems);
    if (!file) continue;
    const verdict = caseResult(c);
    if (verdict !== "passed") {
      problems.push(`${file}: case '${c.name}' ${verdict} (expected passed)`);
      continue;
    }
    const set = passedByFile.get(file) ?? new Set<string>();
    set.add(c.name);
    passedByFile.set(file, set);
  }
  return passedByFile;
}

function checkRequiredCases(
  phase: ShardPhase,
  passedByFile: ReadonlyMap<string, ReadonlySet<string>>,
  problems: string[],
): void {
  const required: Readonly<Record<string, readonly string[]>> =
    phase.kind === "retry"
      ? { "tools/packages/hub-retry.test.ts": requiredRetryCases }
      : (phase.requiredCases ?? {});

  for (const [file, cases] of Object.entries(required)) {
    const passed = passedByFile.get(file);
    for (const name of cases) {
      if (!passed?.has(name))
        problems.push(
          `${file}: required ${phase.kind} case did not pass: ${name}`,
        );
    }
  }
}

/**
 * Verify a phase's JUnit XML report:
 * - well-formed JUnit XML;
 * - zero skipped or failed test cases anywhere in the phase;
 * - every file in `phase.files` executed at least one passing case;
 * - every required `(file, name)` pair passed inside that exact file.
 */
export function verifyPhaseJunit(
  phase: ShardPhase,
  junitXml: string,
  root: string,
): string[] {
  let report: ReturnType<typeof parseJunitReport>;
  try {
    report = parseJunitReport(junitXml);
  } catch (error) {
    const why =
      error instanceof JunitReportError || error instanceof Error
        ? error.message
        : String(error);
    return [`unreadable JUnit report: ${why}`];
  }
  const problems: string[] = [];
  const passedByFile = collectPassedByFile(report, root, problems);

  for (const file of phase.files) {
    if ((passedByFile.get(file)?.size ?? 0) === 0)
      problems.push(`${file}: executed no passing test cases`);
  }

  checkRequiredCases(phase, passedByFile, problems);
  return problems;
}

async function runPhase(
  root: string,
  phase: ShardPhase,
  env: Record<string, string | undefined>,
): Promise<boolean> {
  const dir = mkdtempSync(join(tmpdir(), "jig-shard-junit-"));
  try {
    const junitPath = join(dir, "junit.xml");
    const args = [
      process.execPath,
      "run",
      "test",
      ...(phase.parallel ? [`--parallel=${phase.parallel}`] : []),
      ...phase.files.map((file) => `./${file}`),
    ];
    const proc = Bun.spawn(args, {
      cwd: root,
      env: { ...env, [JUNIT_COPY_ENV]: junitPath },
      stdout: "inherit",
      stderr: "inherit",
    });
    const exitCode = await proc.exited;
    let ok = exitCode === 0;
    const prefix = env.GITHUB_ACTIONS ? "::error::" : "error: ";
    if (!existsSync(junitPath)) {
      console.error(`${prefix}phase ${phase.kind} produced no JUnit report`);
      return false;
    }
    const problems = verifyPhaseJunit(
      phase,
      readFileSync(junitPath, "utf8"),
      root,
    );
    for (const problem of problems) {
      console.error(`${prefix}${problem}`);
      ok = false;
    }
    return ok;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Run the requested phase(s) of a named PostgreSQL shard; returns exit code (0 or 1). */
export async function runShard(
  root: string,
  shardName: string,
  env: Record<string, string | undefined> = process.env,
  phaseFilter?: PhaseKind,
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
  const phases = phaseFilter
    ? shard.phases.filter((p) => p.kind === phaseFilter)
    : shard.phases;
  if (phases.length === 0) {
    console.error(`shard '${shardName}' has no '${phaseFilter}' phase`);
    return 1;
  }
  await prepareProtocol();
  let allOk = true;
  for (const phase of phases) {
    if (!(await runPhase(root, phase, env))) allOk = false;
  }
  return allOk ? 0 : 1;
}

/** Validate the workflow shard contract and print a one-line status summary. */
export function checkPackageShards(root = ".", label = "ci-shards"): number {
  const problems = validateWorkflowShards(root);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`${label}: ${problem}`);
    return 1;
  }
  console.log(
    `${label}: OK — ${PACKAGE_SHARDS.length} shards cover all ${shardTestFiles().length} PostgreSQL test files`,
  );
  return 0;
}

const VALID_PHASES = new Set<string>(["walkthrough", "retry", "checkpoint"]);

async function runCli(
  root: string,
  shard: string,
  opt?: string,
  optVal?: string,
): Promise<number> {
  if (opt === undefined) return await runShard(root, shard);
  if (opt === "--phase" && optVal && VALID_PHASES.has(optVal))
    return await runShard(root, shard, process.env, optVal as PhaseKind);
  console.error(`unknown --phase option: ${String(opt)} ${String(optVal)}`);
  return 2;
}

async function main(argv: readonly string[]): Promise<number> {
  const root = resolve(import.meta.dir, "../..");
  const [flag, arg, opt, optVal] = argv;
  if (flag === "--check") return checkPackageShards(root, "ci-shards");
  if (flag === "--run" && arg) return await runCli(root, arg, opt, optVal);
  console.error(
    "usage: bun tools/packages/ci-shards.ts (--check | --run <shard> [--phase <walkthrough|retry|checkpoint>])",
  );
  return 2;
}

if (import.meta.main) cli(() => main(process.argv.slice(2)));
