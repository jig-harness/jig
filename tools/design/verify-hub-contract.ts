#!/usr/bin/env bun
/**
 * Scope: the portable contract check (`bun tools/design/verify-hub-contract.ts`).
 * It proves the TypeBox declarations in `packages/protocol/src/contract/`
 * reproduce the frozen contract and that the validators generated from them
 * judge values as the reviewed schemas do:
 *
 * 1. Regeneration: the package's generate step runs, changes no tracked file,
 *    writes only ignored outputs, and matches a second, in-process run byte
 *    for byte.
 * 2. Unchanged output: each generated schema equals the frozen one under
 *    `design/hub-protocol/schemas/` (a `const` fixes its own type).
 * 3. Old and new validators: Ajv over the frozen schemas (old) and the
 *    generated modules (new) must agree on every fixture in
 *    `design/hub-protocol/fixtures/manifest.json`, on valid samples
 *    harvested from the accepted fixtures, on hostile mutations of them,
 *    which both must refuse, and on opaque map keys, which both must accept
 *    without changing the value. Every generated validator gets at least one
 *    valid and one invalid sample.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Ajv2020 from "ajv/dist/2020";
import { isRecord } from "../../lib/record.ts";
import {
  type ContractDocument,
  DOCUMENTS,
  type Registry,
  registry,
} from "../../packages/protocol/src/contract/index.ts";
import {
  ContractError,
  contractOutputs,
} from "../../packages/protocol/scripts/contract/outputs.ts";
import {
  type Definitions,
  derived,
  harvest,
  type Hostile,
  type Json,
  synthesize,
} from "./hub-contract-samples.ts";
import { registerSchemas, TRACE_JSON_BLOCK_RE } from "./verify-hub-protocol.ts";

const PACKAGE = "packages/protocol";
const FROZEN = "design/hub-protocol/schemas";
const FIXTURES = "design/hub-protocol/fixtures";
/** Valid samples kept per definition: enough variety, bounded time. */
const SAMPLES_PER_DEFINITION = 3;

type Check = (value: unknown) => boolean;

export interface ContractReport {
  failures: string[];
  counts: {
    definitions: number;
    fixtures: number;
    valid: number;
    hostile: number;
    opaque: number;
    /** Definitions whose valid samples were built from their schema, not found in the inventory. */
    synthesized: number;
  };
  /** Milliseconds per phase, in the order they ran. */
  timings: Record<string, number>;
}

/** The JSON Schema type a `const` value has. */
function constType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number")
    return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

/** Whether `type` says no more than `constant` already does. */
const impliedType = (type: unknown, constant: unknown): boolean =>
  type === constType(constant) ||
  (type === "number" && constType(constant) === "integer");

/**
 * Sorted keys. A `const` fixes its own type, so a `type` beside it that says
 * the same is dropped; any other `type` stays, and the comparison sees it.
 */
export function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isRecord(value)) return value;
  const copy: Json = { ...value };
  if ("const" in copy && impliedType(copy.type, copy.const)) delete copy.type;
  return Object.fromEntries(
    Object.keys(copy)
      .sort()
      .map((key) => [key, canonical(copy[key])]),
  );
}

/** A git command's output, or a failure naming why git could not answer. */
function git(root: string, args: string[], failures: string[]): string {
  const run = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  if (run.error === undefined && run.status === 0) return run.stdout;
  failures.push(
    `git ${args[0]} failed: ${run.error?.message ?? (run.stderr || `exit ${run.status}`).trim()}`,
  );
  return "";
}

/**
 * The tree's state: every tracked file's content anywhere, and the untracked
 * files where generation could write. Other untracked files are left out, so
 * a concurrent run elsewhere in the tree cannot change the answer.
 */
function treeState(root: string, failures: string[]): string {
  const tracked = git(root, ["diff", "HEAD", "--binary"], failures);
  const untracked = git(
    root,
    [
      "ls-files",
      "--others",
      "--exclude-standard",
      "--",
      PACKAGE,
      "design/hub-protocol",
    ],
    failures,
  );
  const digest = new Bun.CryptoHasher("sha256").update(tracked).digest("hex");
  return `${digest}\n${untracked}`;
}

/** Whether git ignores `path`; a git failure is reported, not read as "no". */
function ignored(root: string, path: string, failures: string[]): boolean {
  const run = spawnSync("git", ["-C", root, "check-ignore", "-q", path], {
    encoding: "utf8",
  });
  if (run.error === undefined && (run.status === 0 || run.status === 1))
    return run.status === 0;
  failures.push(
    `git check-ignore failed: ${run.error?.message ?? (run.stderr || `exit ${run.status}`).trim()}`,
  );
  return true;
}

/** Phase 1: run the generator and hold its outputs to the tree and to a second run. */
function regenerate(
  root: string,
  outputs: ReadonlyMap<string, string>,
  failures: string[],
): void {
  const before = treeState(root, failures);
  const run = spawnSync(process.execPath, ["scripts/generate.ts"], {
    cwd: join(root, PACKAGE),
    encoding: "utf8",
  });
  if (run.error !== undefined || run.status !== 0) {
    const why =
      run.error?.message ??
      (run.signal ? `signal ${run.signal}` : `exit ${run.status}`);
    failures.push(
      `generate failed (${why}): ${(run.stderr ?? run.stdout ?? "").trim()}`,
    );
    return;
  }
  if (treeState(root, failures) !== before)
    failures.push(
      "regeneration changed a tracked file or left an untracked one",
    );
  if (!ignored(root, `${PACKAGE}/generated/contract/index.ts`, failures))
    failures.push(
      `${PACKAGE}/generated/ is not ignored, so its outputs would become tracked inputs`,
    );
  for (const [path, text] of outputs) {
    const file = join(root, PACKAGE, "generated", path);
    if (!existsSync(file) || readFileSync(file, "utf8") !== text)
      failures.push(
        `generated/${path} differs from a second run of the generator`,
      );
  }
}

/** Phase 2: each generated schema document equals the frozen one. */
function unchangedOutput(
  root: string,
  outputs: ReadonlyMap<string, string>,
  documents: readonly ContractDocument[],
  failures: string[],
): void {
  for (const file of [...documents.map((d) => d.file), "registry.json"]) {
    const frozenPath = join(root, FROZEN, file);
    const generated = outputs.get(`contract/schemas/${file}`);
    if (!existsSync(frozenPath) || generated === undefined) {
      failures.push(
        `${file}: missing on one side (frozen ${existsSync(frozenPath)}, generated ${generated !== undefined})`,
      );
      continue;
    }
    const frozen = canonical(
      JSON.parse(readFileSync(frozenPath, "utf8")),
    ) as Json;
    const fresh = canonical(JSON.parse(generated)) as Json;
    const frozenDefs = (frozen.$defs ?? {}) as Json;
    const freshDefs = (fresh.$defs ?? {}) as Json;
    for (const name of new Set([
      ...Object.keys(frozenDefs),
      ...Object.keys(freshDefs),
    ]))
      if (JSON.stringify(frozenDefs[name]) !== JSON.stringify(freshDefs[name]))
        failures.push(
          `${file}#/$defs/${name}: the declaration does not reproduce the frozen schema`,
        );
    const { $defs: _a, ...frozenRest } = frozen;
    const { $defs: _b, ...freshRest } = fresh;
    if (JSON.stringify(frozenRest) !== JSON.stringify(freshRest))
      failures.push(
        `${file}: the document fields ($id, title, registry entries) differ from the frozen file`,
      );
  }
}

/** The old and new validators by definition name, and the frozen definitions. */
export interface Judges {
  old: Map<string, Check>;
  /** The error keywords the old validator reports for a value it refuses. */
  why: Map<string, (value: unknown) => ReadonlySet<string>>;
  fresh: Map<string, Check>;
  defs: Definitions & Map<string, Json>;
}

/** The frozen definitions by name, and Ajv's check of each (the old validators). */
function oldValidators(
  root: string,
  failures: string[],
): Pick<Judges, "old" | "why" | "defs"> {
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  const { schemaIdByFile, schemaDocsByFile } = registerSchemas(
    join(root, FROZEN),
    ajv,
    failures,
  );
  const old = new Map<string, Check>();
  const why = new Map<string, (value: unknown) => ReadonlySet<string>>();
  const defs = new Map<string, Json>();
  for (const [file, doc] of schemaDocsByFile)
    for (const [name, schema] of Object.entries((doc.$defs ?? {}) as Json)) {
      defs.set(name, schema as Json);
      const validate = ajv.getSchema(
        `${schemaIdByFile.get(file)}#/$defs/${name}`,
      );
      if (validate === undefined) continue;
      old.set(name, (value) => validate(value) === true);
      why.set(name, (value) => {
        validate(value);
        return new Set((validate.errors ?? []).map((e) => e.keyword));
      });
    }
  return { old, why, defs };
}

/** Every declared name needs both validators, and every generated one a declaration. */
function coverageProblems(
  documents: readonly ContractDocument[],
  j: Judges,
): string[] {
  const problems: string[] = [];
  for (const doc of documents)
    for (const name of Object.keys(doc.definitions)) {
      const at = `${doc.file}#/$defs/${name}`;
      if (!j.fresh.has(name)) problems.push(`${at}: no generated validator`);
      if (!j.old.has(name))
        problems.push(`${at}: no frozen schema to compare with`);
    }
  for (const name of j.fresh.keys())
    if (!documents.some((d) => Object.hasOwn(d.definitions, name)))
      problems.push(`generated validator ${name} has no declaration`);
  return problems;
}

export async function judges(
  root: string,
  documents: readonly ContractDocument[],
  failures: string[],
): Promise<Judges> {
  const { old, why, defs } = oldValidators(root, failures);
  // Loaded at run time: the generated modules exist only after phase 1.
  const index = join(root, PACKAGE, "generated/contract/validators.ts");
  const module = (await import(index)) as { validators: Record<string, Check> };
  const j = {
    old,
    why,
    defs,
    fresh: new Map(Object.entries(module.validators)),
  };
  failures.push(...coverageProblems(documents, j));
  return j;
}

interface FixtureEntry {
  path: string;
  schemaRef: string;
  expect: "accept" | "reject";
  expectedKeywords?: string[];
}

const nameOf = (schemaRef: string): string =>
  /#\/\$defs\/([A-Za-z0-9]+)$/.exec(schemaRef)?.[1] ?? "";

const verdict = (accepts: boolean): string => (accepts ? "accepts" : "refuses");

/** What is wrong with the two verdicts on one fixture. */
function fixtureProblems(
  entry: FixtureEntry,
  o: boolean,
  n: boolean,
): string[] {
  const problems: string[] = [];
  if (o !== n) problems.push(`old ${verdict(o)}, new ${verdict(n)}`);
  if (entry.expect === "accept" && !n)
    problems.push("expected acceptance, the generated validator refuses");
  if (entry.expectedKeywords !== undefined && n)
    problems.push("expected a schema refusal, the generated validator accepts");
  return problems.map((problem) => `fixture ${entry.path}: ${problem}`);
}

/** Phase 3: every fixture, judged by both; the accepted ones also seed samples. */
export function fixtures(
  root: string,
  j: Judges,
  harvested: Map<string, unknown[]>,
  failures: string[],
): number {
  const manifest = JSON.parse(
    readFileSync(join(root, FIXTURES, "manifest.json"), "utf8"),
  ) as { fixtures: FixtureEntry[] };
  for (const entry of manifest.fixtures) {
    const name = nameOf(entry.schemaRef);
    const [old, fresh] = [j.old.get(name), j.fresh.get(name)];
    if (old === undefined || fresh === undefined) {
      failures.push(
        `fixture ${entry.path}: no validator for ${entry.schemaRef}`,
      );
      continue;
    }
    const value: unknown = JSON.parse(
      readFileSync(join(root, FIXTURES, entry.path), "utf8"),
    );
    failures.push(...fixtureProblems(entry, old(value), fresh(value)));
    if (entry.expect === "accept")
      harvest(value, { $ref: entry.schemaRef }, j.defs, harvested);
  }
  return manifest.fixtures.length;
}

/** Phase 3b: the trace blocks are reconciled examples too; harvest those the old validator accepts. */
export function traces(
  root: string,
  j: Judges,
  harvested: Map<string, unknown[]>,
): void {
  const text = readFileSync(
    join(root, "design/hub-protocol/traces.md"),
    "utf8",
  );
  for (const match of text.matchAll(TRACE_JSON_BLOCK_RE)) {
    const schemaRef = match[1];
    if (schemaRef === undefined) continue;
    const value: unknown = JSON.parse(match[2] ?? "null");
    if (j.old.get(nameOf(schemaRef))?.(value) === true)
      harvest(value, { $ref: schemaRef }, j.defs, harvested);
  }
}

/** The first distinct candidates the old validator accepts. */
function validSamples(
  name: string,
  candidates: unknown[],
  j: Judges,
): unknown[] {
  const old = j.old.get(name);
  if (old === undefined) return [];
  const seen = new Set<string>();
  const out: unknown[] = [];
  for (const candidate of candidates) {
    const key = JSON.stringify(candidate);
    if (seen.has(key) || !old(candidate)) continue;
    seen.add(key);
    out.push(candidate);
    if (out.length === SAMPLES_PER_DEFINITION) break;
  }
  return out;
}

/** Valid samples for `name`: from the inventory, else built from its schema. */
function samplesFor(
  name: string,
  schema: Json,
  j: Judges,
  harvested: Map<string, unknown[]>,
  report: ContractReport,
): unknown[] {
  const found = validSamples(name, harvested.get(name) ?? [], j);
  if (found.length > 0) return found;
  const sources = {
    defs: j.defs,
    known: (ref: string) => validSamples(ref, harvested.get(ref) ?? [], j)[0],
  };
  const built = validSamples(name, synthesize(schema, sources), j);
  if (built.length > 0) report.counts.synthesized++;
  return built;
}

interface Pair {
  name: string;
  old: Check;
  fresh: Check;
  why: (value: unknown) => ReadonlySet<string>;
}

/** Why a hostile sample fails, if it does: accepted, or refused for another reason. */
function hostileProblem(pair: Pair, h: Hostile): string | undefined {
  const [o, n] = [pair.old(h.value), pair.fresh(h.value)];
  if (o || n)
    return `${pair.name} ${h.label}: old ${verdict(o)}, new ${verdict(n)}; both must refuse`;
  const keywords = pair.why(h.value);
  if (h.reasons.some((reason) => keywords.has(reason))) return undefined;
  return `${pair.name} ${h.label}: refused for ${[...keywords].join(", ")}, not for ${h.reasons.join(" or ")}`;
}

/** Judges one valid sample and what derives from it; returns the hostile ones both refused. */
function judgeSample(
  pair: Pair,
  schema: Json,
  sample: unknown,
  defs: Definitions,
  report: ContractReport,
): number {
  const { failures, counts } = report;
  const { name, old, fresh } = pair;
  counts.valid++;
  if (!fresh(sample))
    failures.push(
      `${name}: the generated validator refuses a sample the frozen schema accepts: ${JSON.stringify(sample).slice(0, 200)}`,
    );
  const { hostile, opaque } = derived(schema, sample, defs);
  let refused = 0;
  for (const h of hostile) {
    counts.hostile++;
    const problem = hostileProblem(pair, h);
    if (problem === undefined) refused++;
    else failures.push(problem);
  }
  for (const p of opaque) {
    counts.opaque++;
    const before = JSON.stringify(p.value);
    const [o, n] = [old(p.value), fresh(p.value)];
    if (!(o && n))
      failures.push(
        `${name} ${p.label}: old ${verdict(o)}, new ${verdict(n)}; both must accept`,
      );
    if (JSON.stringify(p.value) !== before)
      failures.push(`${name} ${p.label}: validation changed the value`);
  }
  return refused;
}

/** Phase 4: valid, hostile and opaque samples for every definition. */
export function samples(
  j: Judges,
  harvested: Map<string, unknown[]>,
  report: ContractReport,
): void {
  for (const [name, fresh] of j.fresh) {
    const old = j.old.get(name);
    const schema = j.defs.get(name);
    if (old === undefined || schema === undefined) continue;
    const valid = samplesFor(name, schema, j, harvested, report);
    if (valid.length === 0) {
      report.failures.push(
        `${name}: neither the inventory nor its schema gives a valid sample for its validator; add a fixture`,
      );
      continue;
    }
    const why = j.why.get(name);
    if (why === undefined) continue;
    const pair = { name, old, fresh, why };
    const refused = valid.reduce<number>(
      (n, sample) => n + judgeSample(pair, schema, sample, j.defs, report),
      0,
    );
    if (refused === 0)
      report.failures.push(
        `${name}: no invalid sample could be derived for its validator`,
      );
  }
}

const timed = async <T>(
  timings: Record<string, number>,
  phase: string,
  run: () => T | Promise<T>,
): Promise<T> => {
  const start = performance.now();
  try {
    return await run();
  } finally {
    timings[phase] = Math.round(performance.now() - start);
  }
};

/** Runs every phase against the tree at `root`. */
export async function verifyHubContract(
  root: string,
  documents: readonly ContractDocument[] = DOCUMENTS,
  contractRegistry: Registry = registry,
): Promise<ContractReport> {
  const report: ContractReport = {
    failures: [],
    counts: {
      definitions: 0,
      fixtures: 0,
      valid: 0,
      hostile: 0,
      opaque: 0,
      synthesized: 0,
    },
    timings: {},
  };
  const { failures, timings } = report;
  let outputs: Map<string, string>;
  try {
    outputs = await timed(timings, "declarations", () =>
      contractOutputs(documents, contractRegistry),
    );
  } catch (error) {
    // The generator's refusal lists every problem; anything else is a bug and keeps its stack.
    if (!(error instanceof ContractError)) throw error;
    failures.push(error.message);
    return report;
  }
  report.counts.definitions = documents.reduce(
    (n, d) => n + Object.keys(d.definitions).length,
    0,
  );
  await timed(timings, "regenerate", () => regenerate(root, outputs, failures));
  await timed(timings, "unchanged output", () =>
    unchangedOutput(root, outputs, documents, failures),
  );
  if (failures.length > 0) return report;
  const j = await timed(timings, "load validators", () =>
    judges(root, documents, failures),
  );
  const harvested = new Map<string, unknown[]>();
  report.counts.fixtures = await timed(timings, "fixtures", () =>
    fixtures(root, j, harvested, failures),
  );
  await timed(timings, "traces", () => traces(root, j, harvested));
  await timed(timings, "samples", () => samples(j, harvested, report));
  return report;
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..", "..");
  const start = performance.now();
  const report = await verifyHubContract(root);
  const total = Math.round(performance.now() - start);
  const phases = Object.entries(report.timings)
    .map(([p, ms]) => `${p} ${ms} ms`)
    .join(", ");
  if (report.failures.length > 0) {
    console.error(`hub contract: ${report.failures.length} failure(s)`);
    for (const failure of report.failures) console.error(`  - ${failure}`);
    console.error(`(${phases}; total ${total} ms)`);
    process.exit(1);
  }
  const c = report.counts;
  console.log(
    `hub contract: OK — ${c.definitions} definitions, ${c.fixtures} fixtures, ${c.valid} valid, ${c.hostile} hostile and ${c.opaque} opaque samples agree; ${c.synthesized} definitions sampled from their schema (${phases}; total ${total} ms)`,
  );
}
