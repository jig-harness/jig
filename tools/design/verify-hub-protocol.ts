/**
 * Design-time verifier for the Stage 2 hosted-hub communication protocol under
 * `design/hub-protocol/`.
 *
 * Checks:
 * 1. Every Draft 2020-12 JSON Schema compiles cleanly under Ajv2020 strict mode,
 *    declares `additionalProperties: false` on every closed object, and uses
 *    strict lowerCamelCase property names.
 * 2. Every accepted and rejected fixture under `design/hub-protocol/fixtures/`
 *    is listed in `manifest.json` and matches its expected verdict and failure
 *    keywords against its target schema definition.
 * 3. Every `OP-*` operation ID in `catalog.md` has a detailed specification
 *    heading in the catalog sub-chapters and an exact 1-to-1 entry in
 *    `verification-matrix.md`.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Ajv2020 from "ajv/dist/2020";
import { cli } from "../../lib/cli.ts";
import { isRecord } from "../../lib/record.ts";

export interface VerificationSummary {
  readonly schemaCount: number;
  readonly acceptedCount: number;
  readonly rejectedCount: number;
  readonly operationCount: number;
  readonly failures: readonly string[];
}

interface FixtureEntry {
  readonly path: string;
  readonly schemaRef: string;
  readonly expect: "accept" | "reject";
  readonly description: string;
  readonly expectedKeywords?: readonly string[];
}

const LOWER_CAMEL = /^[a-z][A-Za-z0-9]*$/;
const OP_ID_RE = /\bOP-(?:ID|SRC|VIEW|HOST|WORK|EFF|EXT)-\d{2}\b/g;
const DETAIL_HEADING_RE =
  /^### `(OP-(?:ID|SRC|VIEW|HOST|WORK|EFF|EXT)-\d{2})`/gm;
const SUB_CATALOGS = [
  "catalog-identity-and-sources.md",
  "catalog-host-and-worker.md",
  "catalog-effects-and-extensions.md",
] as const;

function readJson(path: string, failures: string[]): unknown {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return parsed;
  } catch (error: unknown) {
    failures.push(
      `failed to parse JSON ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

function checkPropertyMap(
  props: Record<string, unknown>,
  location: string,
  failures: string[],
): void {
  for (const [key, child] of Object.entries(props)) {
    if (!LOWER_CAMEL.test(key)) {
      failures.push(
        `${location}.properties.${key}: field name must be lowerCamelCase`,
      );
    }
    checkSchemaNode(child, `${location}.properties.${key}`, failures);
  }
}

function checkCombinators(
  node: Record<string, unknown>,
  location: string,
  failures: string[],
): void {
  for (const combinator of ["oneOf", "anyOf", "allOf"] as const) {
    const branches = node[combinator];
    if (!Array.isArray(branches)) continue;
    branches.forEach((branch, index) => {
      checkSchemaNode(branch, `${location}.${combinator}[${index}]`, failures);
    });
  }
}

function checkSchemaNode(
  node: unknown,
  location: string,
  failures: string[],
): void {
  if (!isRecord(node)) return;
  const props = isRecord(node.properties) ? node.properties : undefined;
  if (
    node.type === "object" &&
    props !== undefined &&
    !("propertyNames" in node) &&
    node.additionalProperties !== false
  ) {
    failures.push(
      `${location}: closed object schema must set "additionalProperties": false`,
    );
  }
  if (props !== undefined) checkPropertyMap(props, location, failures);
  if (isRecord(node.$defs)) {
    for (const [defName, defNode] of Object.entries(node.$defs)) {
      checkSchemaNode(defNode, `${location}.$defs.${defName}`, failures);
    }
  }
  if ("items" in node)
    checkSchemaNode(node.items, `${location}.items`, failures);
  checkCombinators(node, location, failures);
}

function parseKeywords(
  raw: unknown,
  index: number,
  failures: string[],
): readonly string[] | undefined | null {
  if (raw === undefined) return undefined;
  if (Array.isArray(raw) && raw.every((k) => typeof k === "string")) {
    return raw;
  }
  failures.push(
    `fixtures/manifest.json[${index}].expectedKeywords must be string[]`,
  );
  return null;
}

function parseFixtureEntry(
  item: unknown,
  index: number,
  failures: string[],
): FixtureEntry | undefined {
  if (!isRecord(item)) {
    failures.push(`fixtures/manifest.json[${index}] must be an object`);
    return undefined;
  }
  const { path, schemaRef, expect, description, expectedKeywords } = item;
  if (
    typeof path !== "string" ||
    typeof schemaRef !== "string" ||
    (expect !== "accept" && expect !== "reject") ||
    typeof description !== "string"
  ) {
    failures.push(
      `fixtures/manifest.json[${index}] has invalid path/schemaRef/expect/description`,
    );
    return undefined;
  }
  const keywords = parseKeywords(expectedKeywords, index, failures);
  if (keywords === null) return undefined;
  return {
    path,
    schemaRef,
    expect,
    description,
    ...(keywords !== undefined && keywords.length > 0
      ? { expectedKeywords: keywords }
      : {}),
  };
}

function parseManifest(raw: unknown, failures: string[]): FixtureEntry[] {
  if (!isRecord(raw) || !Array.isArray(raw.fixtures)) {
    failures.push("fixtures/manifest.json must contain a fixtures array");
    return [];
  }
  const entries: FixtureEntry[] = [];
  raw.fixtures.forEach((item, index) => {
    const parsed = parseFixtureEntry(item, index, failures);
    if (parsed !== undefined) entries.push(parsed);
  });
  return entries;
}

function listJsonFiles(dir: string, prefix: string): string[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => `${prefix}/${name}`);
}

function registerSchemas(
  schemasDir: string,
  ajv: Ajv2020,
  failures: string[],
): Map<string, string> {
  const schemaIdByFile = new Map<string, string>();
  const schemaFiles = readdirSync(schemasDir)
    .filter((name) => name.endsWith(".schema.json"))
    .sort();
  for (const file of schemaFiles) {
    const parsed = readJson(join(schemasDir, file), failures);
    if (!isRecord(parsed)) continue;
    checkSchemaNode(parsed, file, failures);
    const id = parsed.$id;
    if (typeof id !== "string" || id.length === 0) {
      failures.push(`${file}: missing string $id`);
      continue;
    }
    schemaIdByFile.set(file, id);
    try {
      ajv.addSchema(parsed, id);
    } catch (error: unknown) {
      failures.push(
        `${file}: schema failed Ajv2020 registration: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return schemaIdByFile;
}

function checkManifestCoverage(
  fixturesDir: string,
  entries: readonly FixtureEntry[],
  failures: string[],
): void {
  const onDisk = new Set([
    ...listJsonFiles(join(fixturesDir, "accepted"), "accepted"),
    ...listJsonFiles(join(fixturesDir, "rejected"), "rejected"),
  ]);
  const listed = new Set(entries.map((entry) => entry.path));
  for (const file of onDisk) {
    if (!listed.has(file)) {
      failures.push(`fixture ${file} is not listed in fixtures/manifest.json`);
    }
  }
  for (const file of listed) {
    if (!onDisk.has(file)) {
      failures.push(`manifest entry ${file} does not exist on disk`);
    }
  }
}

function checkRejectedKeywords(
  entry: FixtureEntry,
  actualKeywords: ReadonlySet<string>,
  failures: string[],
): void {
  if (!entry.expectedKeywords?.length) return;
  const matched = entry.expectedKeywords.some((kw) => actualKeywords.has(kw));
  if (!matched) {
    failures.push(
      `rejected fixture ${entry.path} failed with keywords [${[...actualKeywords].join(", ")}], expected one of [${entry.expectedKeywords.join(", ")}]`,
    );
  }
}

function validateFixtureEntry(
  entry: FixtureEntry,
  fixturesDir: string,
  ajv: Ajv2020,
  schemaIdByFile: ReadonlyMap<string, string>,
  failures: string[],
): void {
  const [schemaFile, fragment] = entry.schemaRef.split("#");
  const baseId =
    schemaFile !== undefined ? schemaIdByFile.get(schemaFile) : undefined;
  if (baseId === undefined || fragment === undefined) {
    failures.push(`${entry.path}: unresolved schemaRef "${entry.schemaRef}"`);
    return;
  }
  const ref = `${baseId}#${fragment}`;
  const validate = ajv.getSchema(ref);
  if (validate === undefined) {
    failures.push(`${entry.path}: schema definition not found for "${ref}"`);
    return;
  }
  const fixtureData = readJson(join(fixturesDir, entry.path), failures);
  if (fixtureData === undefined) return;
  const valid = validate(fixtureData);
  if (entry.expect === "accept") {
    if (!valid) {
      failures.push(
        `accepted fixture ${entry.path} failed ${entry.schemaRef}: ${ajv.errorsText(validate.errors)}`,
      );
    }
    return;
  }
  if (valid) {
    failures.push(
      `rejected fixture ${entry.path} unexpectedly PASSED ${entry.schemaRef}`,
    );
    return;
  }
  checkRejectedKeywords(
    entry,
    new Set((validate.errors ?? []).map((err) => err.keyword)),
    failures,
  );
}

function diffSets(
  source: ReadonlySet<string>,
  target: ReadonlySet<string>,
  message: (id: string) => string,
  failures: string[],
): void {
  for (const id of source) {
    if (!target.has(id)) failures.push(message(id));
  }
}

function verifyOperationTraceability(
  protocolDir: string,
  failures: string[],
): number {
  const catalogOps = new Set(
    readFileSync(join(protocolDir, "catalog.md"), "utf8").match(OP_ID_RE) ?? [],
  );
  const detailedOps = new Set<string>();
  for (const sub of SUB_CATALOGS) {
    const text = readFileSync(join(protocolDir, sub), "utf8");
    for (const match of text.matchAll(DETAIL_HEADING_RE)) {
      const id = match[1];
      if (id !== undefined) detailedOps.add(id);
    }
  }
  const matrixOps = new Set(
    readFileSync(join(protocolDir, "verification-matrix.md"), "utf8").match(
      OP_ID_RE,
    ) ?? [],
  );
  diffSets(
    catalogOps,
    detailedOps,
    (id) =>
      `${id} is listed in catalog.md but missing a detailed ### heading in catalog sub-chapters`,
    failures,
  );
  diffSets(
    catalogOps,
    matrixOps,
    (id) =>
      `${id} is listed in catalog.md but missing from verification-matrix.md`,
    failures,
  );
  diffSets(
    detailedOps,
    catalogOps,
    (id) => `${id} has a detailed heading but is missing from catalog.md`,
    failures,
  );
  diffSets(
    matrixOps,
    catalogOps,
    (id) =>
      `${id} appears in verification-matrix.md but is missing from catalog.md`,
    failures,
  );
  return catalogOps.size;
}

export function verifyHubProtocolDesign(
  root = resolve(import.meta.dir, "..", ".."),
): VerificationSummary {
  const protocolDir = join(root, "design", "hub-protocol");
  const schemasDir = join(protocolDir, "schemas");
  const fixturesDir = join(protocolDir, "fixtures");
  const failures: string[] = [];

  const ajv = new Ajv2020({ strict: true, allErrors: true });
  const schemaIdByFile = registerSchemas(schemasDir, ajv, failures);
  const manifestRaw = readJson(join(fixturesDir, "manifest.json"), failures);
  const entries = parseManifest(manifestRaw, failures);
  checkManifestCoverage(fixturesDir, entries, failures);

  let acceptedCount = 0;
  let rejectedCount = 0;
  for (const entry of entries) {
    if (entry.expect === "accept") acceptedCount++;
    else rejectedCount++;
    validateFixtureEntry(entry, fixturesDir, ajv, schemaIdByFile, failures);
  }

  const operationCount = verifyOperationTraceability(protocolDir, failures);
  return {
    schemaCount: schemaIdByFile.size,
    acceptedCount,
    rejectedCount,
    operationCount,
    failures,
  };
}

function main(): number {
  const result = verifyHubProtocolDesign();
  if (result.failures.length > 0) {
    for (const failure of result.failures) {
      console.error(`FAIL: ${failure}`);
    }
    console.error(
      `hub-protocol-design: FAILED (${result.failures.length} error(s))`,
    );
    return 1;
  }
  console.log(
    `hub-protocol-design: OK — ${result.schemaCount} schemas, ${result.acceptedCount} accepted fixtures, ${result.rejectedCount} rejected fixtures, ${result.operationCount} cataloged operations verified`,
  );
  return 0;
}

if (import.meta.main) cli(main);
