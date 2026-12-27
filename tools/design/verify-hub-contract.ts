#!/usr/bin/env bun
/**
 * Scope: the portable contract check (`bun tools/design/verify-hub-contract.ts`).
 * It proves the TypeBox declarations in `packages/protocol/src/contract/`
 * reproduce the frozen contract and that the validators generated from them
 * judge values as the reviewed schemas do:
 *
 * 1. Regeneration: the package's generate step runs, changes no tracked file,
 *    leaves exactly the files it declares, all ignored, and each matches a
 *    second, in-process run byte for byte.
 * 2. Unchanged output: each generated schema equals the frozen one under
 *    `design/hub-protocol/schemas/` (a `const` fixes its own type), and the
 *    two sets of files agree.
 * 3. Old and new validators: Ajv over the frozen schemas (old) and the
 *    generated modules (new) must agree on every fixture in
 *    `design/hub-protocol/fixtures/manifest.json` (a rejected one must fail
 *    for its recorded keyword and path) and in `traces.md`, on valid samples
 *    harvested from the accepted ones, on hostile mutations of them,
 *    which both must refuse, and on opaque map keys, which both must accept
 *    without changing the value. Every generated validator gets at least one
 *    valid and one invalid sample.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import Ajv2020 from "ajv/dist/2020";
import { isRecord } from "../../lib/record.ts";
import {
  type ContractDocument,
  DOCUMENTS,
  type Registry,
  registry,
} from "../../packages/protocol/src/contract/index.ts";
import { formatted } from "../../packages/protocol/scripts/contract/format.ts";
import { messagesOutput } from "../../packages/protocol/scripts/messages-output.ts";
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
/** Deadlines, so a stuck generator or git helper fails the gate instead of hanging it. */
const GIT_TIMEOUT_MS = 60_000;
const GENERATE_TIMEOUT_MS = 180_000;
/** Git from the system directories, not whatever the search path names first. */
const GIT = Bun.which("git", { PATH: "/usr/bin:/bin" }) ?? "git";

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

export interface TimedReport {
  failures: readonly string[];
  timings: Readonly<Record<string, number>>;
}

export function reportResult(
  name: string,
  report: TimedReport,
  start: number,
  summary: (phases: string, total: number) => string,
): number {
  const total = Math.round(performance.now() - start);
  const phases = Object.entries(report.timings)
    .map(([phase, ms]) => `${phase} ${ms} ms`)
    .join(", ");
  if (report.failures.length > 0) {
    console.error(`${name}: ${report.failures.length} failure(s)`);
    for (const failure of report.failures) console.error(`  - ${failure}`);
    console.error(`(${phases}; total ${total} ms)`);
    return 1;
  }
  console.log(summary(phases, total));
  return 0;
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

/** Keywords whose value is instance data, compared as written. */
const LITERAL_KEYWORDS = new Set(["const", "enum", "default", "examples"]);
/** Keywords whose value maps names to schemas; the names are not keywords. */
const NAMED_SCHEMAS = new Set([
  "properties",
  "$defs",
  "patternProperties",
  "dependentSchemas",
]);

type Position = "schema" | "names" | "literal";

function childPosition(position: Position, key: string): Position {
  if (position === "literal") return "literal";
  if (position === "names") return "schema";
  if (LITERAL_KEYWORDS.has(key)) return "literal";
  return NAMED_SCHEMAS.has(key) ? "names" : "schema";
}

/** Orders keys by UTF-16 code unit, the same in every locale. */
function compareCodeUnits(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Sorted keys. At a schema node a `const` fixes its own type, so a `type`
 * beside it that says the same is dropped; any other `type` stays, and the
 * comparison sees it. Instance data under `const`, `enum`, `default` and
 * `examples` and the names in a map of schemas are never read as schemas.
 */
export function canonical(
  value: unknown,
  position: Position = "schema",
): unknown {
  if (Array.isArray(value)) return value.map((v) => canonical(v, position));
  if (!isRecord(value)) return value;
  const copy: Json = { ...value };
  if (
    position === "schema" &&
    "const" in copy &&
    impliedType(copy.type, copy.const)
  )
    delete copy.type;
  return Object.fromEntries(
    Object.keys(copy)
      .sort(compareCodeUnits)
      .map((key) => [key, canonical(copy[key], childPosition(position, key))]),
  );
}

/** A git command's output, or a failure naming why git could not answer. */
function git(root: string, args: string[], failures: string[]): string {
  const run = spawnSync(GIT, ["-C", root, ...args], {
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
  });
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
  const run = spawnSync(GIT, ["-C", root, "check-ignore", "-q", path], {
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
  });
  if (run.error === undefined && (run.status === 0 || run.status === 1))
    return run.status === 0;
  failures.push(
    `git check-ignore failed: ${run.error?.message ?? (run.stderr || `exit ${run.status}`).trim()}`,
  );
  return true;
}

/** Every file the generator leaves is an expected output, ignored by git and byte for byte what a second run makes. */
async function outputInventory(
  root: string,
  outputs: ReadonlyMap<string, string>,
  failures: string[],
): Promise<void> {
  const packageRoot = join(root, PACKAGE);
  const expected = new Map(outputs);
  expected.set("messages.ts", messagesOutput(packageRoot));
  expected.set(
    "outputs.json",
    `${JSON.stringify(["messages.ts", ...outputs.keys()])}\n`,
  );
  // The generator writes each file through the formatter, so a second run is the formatted text.
  for (const [name, text] of await formatted(packageRoot, expected))
    expected.set(name, text);
  const dir = join(packageRoot, "generated");
  const present = generatedFiles(dir);
  for (const path of new Set([...present, "messages.ts", ...expected.keys()])) {
    if (!ignored(root, `${PACKAGE}/generated/${path}`, failures))
      failures.push(
        `generated/${path} is not ignored, so it would become a tracked input`,
      );
    const problem = outputProblem(dir, path, expected.get(path), present);
    if (problem !== undefined) failures.push(`generated/${path} ${problem}`);
  }
}

/** The files under `dir`, as paths relative to it; a half-written temporary file is another run's. */
function generatedFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((name) => name.replaceAll("\\", "/"))
    .filter(
      (name) => !name.endsWith(".tmp") && statSync(join(dir, name)).isFile(),
    );
}

/** What is wrong with one generated file, if anything; `text` is its expected content when known. */
function outputProblem(
  dir: string,
  path: string,
  text: string | undefined,
  present: readonly string[],
): string | undefined {
  if (!present.includes(path)) return "was not written by the generator";
  if (text === undefined) return "is not an output of the generator";
  return readFileSync(join(dir, path), "utf8") === text
    ? undefined
    : "differs from a second run of the generator";
}

/** Phase 1: run the generator and hold its outputs to the tree and to a second run. */
async function regenerate(
  root: string,
  outputs: ReadonlyMap<string, string>,
  failures: string[],
): Promise<void> {
  const before = treeState(root, failures);
  const run = spawnSync(process.execPath, ["scripts/generate.ts"], {
    cwd: join(root, PACKAGE),
    encoding: "utf8",
    timeout: GENERATE_TIMEOUT_MS,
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
  await outputInventory(root, outputs, failures);
}

/** A JSON document that must be an object. */
function parseObject(text: string): Json {
  const value: unknown = JSON.parse(text);
  if (!isRecord(value)) throw new ContractError("expected a JSON object");
  return value;
}

/** The names under `$defs` that differ between the two sides, and whether the rest of the document does. */
function documentProblems(file: string, frozen: Json, fresh: Json): string[] {
  const problems: string[] = [];
  const frozenDefs = (frozen.$defs ?? {}) as Json;
  const freshDefs = (fresh.$defs ?? {}) as Json;
  for (const name of new Set([
    ...Object.keys(frozenDefs),
    ...Object.keys(freshDefs),
  ]))
    if (JSON.stringify(frozenDefs[name]) !== JSON.stringify(freshDefs[name]))
      problems.push(
        `${file}#/$defs/${name}: the declaration does not reproduce the frozen schema`,
      );
  const { $defs: _a, ...frozenRest } = frozen;
  const { $defs: _b, ...freshRest } = fresh;
  if (JSON.stringify(frozenRest) !== JSON.stringify(freshRest))
    problems.push(
      `${file}: the document fields ($id, title, registry entries) differ from the frozen file`,
    );
  return problems;
}

/** Phase 2: each generated schema document equals the frozen one, and no frozen file is left undeclared. */
function unchangedOutput(
  root: string,
  outputs: ReadonlyMap<string, string>,
  documents: readonly ContractDocument[],
  failures: string[],
): void {
  const declared = [...documents.map((d) => d.file), "registry.json"];
  for (const file of readdirSync(join(root, FROZEN)))
    if (file.endsWith(".json") && !declared.includes(file))
      failures.push(`${file}: a frozen file with no declaration`);
  for (const file of declared) {
    const frozenPath = join(root, FROZEN, file);
    const generated = outputs.get(`contract/schemas/${file}`);
    if (!existsSync(frozenPath) || generated === undefined) {
      failures.push(
        `${file}: missing on one side (frozen ${existsSync(frozenPath)}, generated ${generated !== undefined})`,
      );
      continue;
    }
    failures.push(
      ...documentProblems(
        file,
        canonical(parseObject(readFileSync(frozenPath, "utf8"))) as Json,
        canonical(parseObject(generated)) as Json,
      ),
    );
  }
}

/** The old and new validators by definition name, and the frozen definitions. */
export interface Judges {
  old: Map<string, Check>;
  /** The error keywords the old validator reports for a value it refuses. */
  why: Map<string, (value: unknown) => ReadonlySet<string>>;
  /** The instance paths of those errors. */
  where: Map<string, (value: unknown) => ReadonlySet<string>>;
  /** The definition names each frozen schema file holds. */
  files: Map<string, ReadonlySet<string>>;
  fresh: Map<string, Check>;
  defs: Definitions & Map<string, Json>;
}

/** The frozen definitions by name, and Ajv's check of each (the old validators). */
function oldValidators(
  root: string,
  failures: string[],
): Pick<Judges, "old" | "why" | "where" | "files" | "defs"> {
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  const { schemaIdByFile, schemaDocsByFile } = registerSchemas(
    join(root, FROZEN),
    ajv,
    failures,
  );
  const old = new Map<string, Check>();
  const why = new Map<string, (value: unknown) => ReadonlySet<string>>();
  const where = new Map<string, (value: unknown) => ReadonlySet<string>>();
  const files = new Map<string, ReadonlySet<string>>();
  const defs = new Map<string, Json>();
  for (const [file, doc] of schemaDocsByFile) {
    files.set(file, new Set(Object.keys((doc.$defs ?? {}) as Json)));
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
      where.set(name, (value) => {
        validate(value);
        return new Set((validate.errors ?? []).map((e) => e.instancePath));
      });
    }
  }
  return { old, why, where, files, defs };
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
  for (const name of [...j.fresh.keys(), ...j.old.keys()])
    if (!documents.some((d) => Object.hasOwn(d.definitions, name)))
      problems.push(`validator ${name} has no declaration`);
  return problems;
}

export async function judges(
  root: string,
  documents: readonly ContractDocument[],
  failures: string[],
): Promise<Judges> {
  const { old, why, where, files, defs } = oldValidators(root, failures);
  // Loaded at run time: the generated modules exist only after phase 1. The
  // generator always writes the real declarations to disk, so the modules a
  // process loads cannot go stale between calls; a command run is one process.
  const index = join(root, PACKAGE, "generated/contract/validators.ts");
  const module = (await import(index)) as { validators: Record<string, Check> };
  const j = {
    old,
    why,
    where,
    files,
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
  expectedInstancePath?: string;
}

const nameOf = (schemaRef: string): string =>
  /#\/\$defs\/([A-Za-z0-9]+)$/.exec(schemaRef)?.[1] ?? "";

/**
 * The definition a `file#/$defs/name` reference names, or why it names none:
 * the frozen file must exist and hold that definition.
 */
function resolveRef(
  j: Judges,
  schemaRef: string,
): { name: string } | { problem: string } {
  const file = schemaRef.split("#")[0] ?? "";
  const name = nameOf(schemaRef);
  const names = j.files.get(file);
  if (names === undefined)
    return { problem: `${schemaRef}: no frozen schema file ${file}` };
  if (!names.has(name))
    return { problem: `${schemaRef}: ${file} holds no definition ${name}` };
  return { name };
}

/** A check's verdict on its own copy of `value`, and whether it altered that copy. */
function run(
  check: Check,
  value: unknown,
): { accepts: boolean; changed: boolean } {
  const copy = structuredClone(value);
  const before = JSON.stringify(copy);
  const accepts = check(copy);
  return { accepts, changed: JSON.stringify(copy) !== before };
}

const verdict = (accepts: boolean): string => (accepts ? "accepts" : "refuses");

/** What is wrong with the two verdicts on one fixture. */
function fixtureProblems(
  entry: FixtureEntry,
  o: boolean,
  n: boolean,
  refusal: { keywords: ReadonlySet<string>; paths: ReadonlySet<string> },
): string[] {
  const problems: string[] = [];
  if (o !== n) problems.push(`old ${verdict(o)}, new ${verdict(n)}`);
  if (!o && entry.expectedKeywords !== undefined) {
    if (!entry.expectedKeywords.some((k) => refusal.keywords.has(k)))
      problems.push(
        `refused for ${[...refusal.keywords].join(", ")}, expected one of ${entry.expectedKeywords.join(", ")}`,
      );
    const at = entry.expectedInstancePath;
    if (at !== undefined && !refusal.paths.has(at))
      problems.push(
        `refused at ${[...refusal.paths].join(", ")}, expected ${at}`,
      );
  }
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
  const manifest = parseObject(
    readFileSync(join(root, FIXTURES, "manifest.json"), "utf8"),
  );
  const entries = (manifest.fixtures ?? []) as FixtureEntry[];
  for (const entry of entries) {
    const resolved = resolveRef(j, entry.schemaRef);
    if ("problem" in resolved) {
      failures.push(`fixture ${entry.path}: ${resolved.problem}`);
      continue;
    }
    const { name } = resolved;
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
    const [o, n] = [run(old, value), run(fresh, value)];
    if (o.changed || n.changed)
      failures.push(`fixture ${entry.path}: validation changed the value`);
    const refusal = {
      keywords: j.why.get(name)?.(value) ?? new Set<string>(),
      paths: j.where.get(name)?.(value) ?? new Set<string>(),
    };
    failures.push(...fixtureProblems(entry, o.accepts, n.accepts, refusal));
    if (entry.expect === "accept")
      harvest(value, { $ref: entry.schemaRef }, j.defs, harvested);
  }
  return entries.length;
}

/** One trace block's JSON, or why it is not JSON. */
function traceValue(raw: string): { value: unknown } | { problem: string } {
  try {
    return { value: JSON.parse(raw) };
  } catch (error: unknown) {
    return {
      problem: `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** The problem with one trace block, or undefined once both validators accepted it and its values were harvested. */
function traceProblem(
  schemaRef: string | undefined,
  raw: string,
  j: Judges,
  harvested: Map<string, unknown[]>,
): string | undefined {
  if (schemaRef === undefined) return "missing preceding schema tag";
  const resolved = resolveRef(j, schemaRef);
  if ("problem" in resolved) return resolved.problem;
  const parsed = traceValue(raw);
  if ("problem" in parsed) return parsed.problem;
  const { name } = resolved;
  const [old, fresh] = [j.old.get(name), j.fresh.get(name)];
  if (old === undefined || fresh === undefined)
    return `no validator for ${schemaRef}`;
  const [o, n] = [run(old, parsed.value), run(fresh, parsed.value)];
  if (o.changed || n.changed) return "validation changed the value";
  if (!(o.accepts && n.accepts))
    return `${schemaRef}: old ${verdict(o.accepts)}, new ${verdict(n.accepts)}; both must accept`;
  harvest(parsed.value, { $ref: schemaRef }, j.defs, harvested);
  return undefined;
}

/** Phase 3b: the trace blocks are reconciled examples too; both validators must accept each, and its values seed samples. */
export function traces(
  root: string,
  j: Judges,
  harvested: Map<string, unknown[]>,
  failures: string[],
): void {
  const text = readFileSync(
    join(root, "design/hub-protocol/traces.md"),
    "utf8",
  );
  let index = 0;
  for (const match of text.matchAll(TRACE_JSON_BLOCK_RE)) {
    const problem = traceProblem(match[1], match[2] ?? "", j, harvested);
    index++;
    if (problem !== undefined)
      failures.push(`traces.md block #${index}: ${problem}`);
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

/** Why a hostile sample fails, if it does: accepted, altered, or refused for another reason. */
function hostileProblem(pair: Pair, h: Hostile): string | undefined {
  const [o, n] = [run(pair.old, h.value), run(pair.fresh, h.value)];
  if (o.changed || n.changed)
    return `${pair.name} ${h.label}: validation changed the value`;
  if (o.accepts || n.accepts)
    return `${pair.name} ${h.label}: old ${verdict(o.accepts)}, new ${verdict(n.accepts)}; both must refuse`;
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
  const checked = run(fresh, sample);
  if (!checked.accepts)
    failures.push(
      `${name}: the generated validator refuses a sample the frozen schema accepts: ${JSON.stringify(sample).slice(0, 200)}`,
    );
  if (checked.changed || run(old, sample).changed)
    failures.push(`${name}: validation changed a valid sample`);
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
    const [o, n] = [run(old, p.value), run(fresh, p.value)];
    if (!(o.accepts && n.accepts))
      failures.push(
        `${name} ${p.label}: old ${verdict(o.accepts)}, new ${verdict(n.accepts)}; both must accept`,
      );
    if (o.changed || n.changed)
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

/** Runs one phase and records its milliseconds under `phase`. */
export const timed = async <T>(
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
  await timed(timings, "traces", () => traces(root, j, harvested, failures));
  await timed(timings, "samples", () => samples(j, harvested, report));
  return report;
}

/**
 * Valid samples for each named definition, from the fixtures and traces or
 * built from its schema: what another check sends through the generated
 * bindings. Expects the generated validators to be in place.
 */
export async function definitionSamples(
  root: string,
  names: readonly string[],
  failures: string[],
): Promise<Map<string, unknown[]>> {
  const j = await judges(root, DOCUMENTS, failures);
  const harvested = new Map<string, unknown[]>();
  fixtures(root, j, harvested, failures);
  traces(root, j, harvested, failures);
  const report: ContractReport = {
    failures,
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
  return new Map(
    names.map((name) => {
      const schema = j.defs.get(name);
      return [
        name,
        schema === undefined
          ? []
          : samplesFor(name, schema, j, harvested, report),
      ];
    }),
  );
}

/** Runs the check and prints its report; the exit code, which is 1 on any failure. */
async function main(): Promise<number> {
  const root = resolve(import.meta.dir, "..", "..");
  const start = performance.now();
  const report = await verifyHubContract(root);
  return reportResult("hub contract", report, start, (phases, total) => {
    const c = report.counts;
    return `hub contract: OK — ${c.definitions} definitions, ${c.fixtures} fixtures, ${c.valid} valid, ${c.hostile} hostile and ${c.opaque} opaque samples agree; ${c.synthesized} definitions sampled from their schema (${phases}; total ${total} ms)`;
  });
}

if (import.meta.main) process.exitCode = await main();
