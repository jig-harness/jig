/**
 * Design-time verifier for the Stage 2 hosted-hub communication protocol under
 * `design/hub-protocol/`.
 *
 * Checks:
 * 1. Every Draft 2020-12 JSON Schema compiles cleanly under Ajv2020 strict mode,
 *    declares `additionalProperties: false` on every closed object, and uses
 *    strict lowerCamelCase property names.
 * 2. Every accepted and rejected fixture under `design/hub-protocol/fixtures/`
 *    is listed in `manifest.json` and matches its expected verdict; rejected
 *    fixtures must also match their expected failure keyword and instancePath.
 * 3. Every JSON code block in `traces.md` carries a `<!-- schema: ... -->` tag
 *    and validates against its referenced schema definition.
 * 4. Every `OP-*` operation ID in `catalog.md` has a detailed heading in the
 *    catalog sub-chapters and an exact 1-to-1 entry in `verification-matrix.md`.
 * 5. No shorthand decision-scar labels (`D1`–`D7`) remain in protocol docs.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Ajv2020, { type ErrorObject } from "ajv/dist/2020";
import { cli } from "../../lib/cli.ts";
import { isRecord } from "../../lib/record.ts";
import {
  parseCatalogRows,
  verifyProtocolMarkdownAnchors,
} from "./hub-protocol-anchors.ts";
import { verifyOperationRegistry } from "./hub-protocol-registry.ts";
import { checkSharedRuntimeSemantics } from "./hub-protocol-semantics.ts";

export interface VerificationSummary {
  readonly schemaCount: number;
  readonly definitionCount: number;
  readonly registryCount: number;
  readonly acceptedCount: number;
  readonly rejectedCount: number;
  readonly traceBlockCount: number;
  readonly operationCount: number;
  readonly failures: readonly string[];
}

interface FixtureEntry {
  readonly path: string;
  readonly schemaRef: string;
  readonly expect: "accept" | "reject";
  readonly description: string;
  readonly expectedKeywords?: readonly string[];
  readonly expectedInstancePath?: string;
  readonly expectedAdditionalProperty?: string;
  readonly expectedSemanticRule?: string;
}

const LOWER_CAMEL = /^[a-z][A-Za-z0-9]*$/;
const OP_ID_RE = /\bOP-(?:ID|SRC|VIEW|HOST|WORK|EFF|EXT)-\d{2}\b/g;
const DETAIL_HEADING_RE =
  /^### `(OP-(?:ID|SRC|VIEW|HOST|WORK|EFF|EXT)-\d{2})`/gm;
const SCAR_LABEL_RE = /\bD(?:[1-9]|1[0-2])\b/;
export const TRACE_JSON_BLOCK_RE =
  /(?:<!--\s*schema:\s*([^\s]+)\s*-->\r?\n)?```json\r?\n([\s\S]*?)```/g;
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

function isOpenObjectSchema(
  node: Record<string, unknown>,
  props: Record<string, unknown> | undefined,
): boolean {
  return (
    node.type === "object" &&
    props !== undefined &&
    !("propertyNames" in node) &&
    node.additionalProperties !== false
  );
}

function checkSchemaNode(
  node: unknown,
  location: string,
  failures: string[],
): void {
  if (!isRecord(node)) return;
  const props = isRecord(node.properties) ? node.properties : undefined;
  if (isOpenObjectSchema(node, props)) {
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

function parseRejectSpec(
  item: Record<string, unknown>,
  index: number,
  failures: string[],
): { keywords: readonly string[]; instancePath: string } | undefined {
  const { expectedKeywords, expectedInstancePath } = item;
  const validKeywords =
    Array.isArray(expectedKeywords) &&
    expectedKeywords.length > 0 &&
    expectedKeywords.every((k) => typeof k === "string");
  if (!validKeywords) {
    failures.push(
      `fixtures/manifest.json[${index}]: rejected fixture must specify non-empty expectedKeywords or expectedSemanticRule`,
    );
    return undefined;
  }
  if (typeof expectedInstancePath !== "string") {
    failures.push(
      `fixtures/manifest.json[${index}]: rejected fixture must specify string expectedInstancePath`,
    );
    return undefined;
  }
  return { keywords: expectedKeywords, instancePath: expectedInstancePath };
}

function parseAdditionalProperty(
  value: unknown,
  index: number,
  failures: string[],
): { ok: true; value?: string } | { ok: false } {
  if (value === undefined) return { ok: true };
  if (typeof value !== "string" || value.length === 0) {
    failures.push(
      `fixtures/manifest.json[${index}]: expectedAdditionalProperty must be a non-empty string`,
    );
    return { ok: false };
  }
  return { ok: true, value };
}

function parseRejectExpectations(
  item: Record<string, unknown>,
  index: number,
  failures: string[],
):
  | {
      keywords?: readonly string[];
      instancePath?: string;
      additionalProperty?: string;
      semanticRule?: string;
    }
  | undefined {
  const { expectedSemanticRule } = item;
  if (typeof expectedSemanticRule === "string" && expectedSemanticRule !== "")
    return { semanticRule: expectedSemanticRule };
  const spec = parseRejectSpec(item, index, failures);
  if (spec === undefined) return undefined;
  const additional = parseAdditionalProperty(
    item.expectedAdditionalProperty,
    index,
    failures,
  );
  if (!additional.ok) return undefined;
  return {
    ...spec,
    ...(additional.value === undefined
      ? {}
      : { additionalProperty: additional.value }),
  };
}

function parseFixtureBase(
  item: Record<string, unknown>,
  index: number,
  failures: string[],
):
  | Pick<FixtureEntry, "path" | "schemaRef" | "expect" | "description">
  | undefined {
  const { path, schemaRef, expect, description } = item;
  const validExpect = expect === "accept" || expect === "reject";
  if (
    typeof path !== "string" ||
    typeof schemaRef !== "string" ||
    !validExpect ||
    typeof description !== "string"
  ) {
    failures.push(
      `fixtures/manifest.json[${index}] has invalid path/schemaRef/expect/description`,
    );
    return undefined;
  }
  return { path, schemaRef, expect, description };
}

function buildRejectedEntry(
  base: Pick<FixtureEntry, "path" | "schemaRef" | "expect" | "description">,
  rejectSpec: {
    keywords?: readonly string[];
    instancePath?: string;
    additionalProperty?: string;
    semanticRule?: string;
  },
): FixtureEntry {
  return {
    ...base,
    ...(rejectSpec.keywords !== undefined
      ? { expectedKeywords: rejectSpec.keywords }
      : {}),
    ...(rejectSpec.instancePath !== undefined
      ? { expectedInstancePath: rejectSpec.instancePath }
      : {}),
    ...(rejectSpec.additionalProperty !== undefined
      ? { expectedAdditionalProperty: rejectSpec.additionalProperty }
      : {}),
    ...(rejectSpec.semanticRule !== undefined
      ? { expectedSemanticRule: rejectSpec.semanticRule }
      : {}),
  };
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
  const base = parseFixtureBase(item, index, failures);
  if (base === undefined || base.expect === "accept") return base;
  const rejectSpec = parseRejectExpectations(item, index, failures);
  return rejectSpec === undefined
    ? undefined
    : buildRejectedEntry(base, rejectSpec);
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

export function registerSchemas(
  schemasDir: string,
  ajv: Ajv2020,
  failures: string[],
): {
  schemaIdByFile: Map<string, string>;
  schemaDocsByFile: Map<string, Record<string, unknown>>;
  definitionCount: number;
} {
  const schemaIdByFile = new Map<string, string>();
  const schemaDocsByFile = new Map<string, Record<string, unknown>>();
  let definitionCount = 0;
  const schemaFiles = readdirSync(schemasDir)
    .filter((name) => name.endsWith(".schema.json"))
    .sort();
  for (const file of schemaFiles) {
    const parsed = readJson(join(schemasDir, file), failures);
    if (!isRecord(parsed)) continue;
    schemaDocsByFile.set(file, parsed);
    checkSchemaNode(parsed, file, failures);
    if (isRecord(parsed.$defs)) {
      definitionCount += Object.keys(parsed.$defs).length;
    }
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
  return { schemaIdByFile, schemaDocsByFile, definitionCount };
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

function resolveValidator(
  schemaRef: string,
  label: string,
  ajv: Ajv2020,
  schemaIdByFile: ReadonlyMap<string, string>,
  failures: string[],
) {
  const [schemaFile, fragment] = schemaRef.split("#");
  const baseId =
    schemaFile !== undefined ? schemaIdByFile.get(schemaFile) : undefined;
  if (baseId === undefined || fragment === undefined) {
    failures.push(`${label}: unresolved schemaRef "${schemaRef}"`);
    return undefined;
  }
  const ref = `${baseId}#${fragment}`;
  const validate = ajv.getSchema(ref);
  if (validate === undefined) {
    failures.push(`${label}: schema definition not found for "${ref}"`);
  }
  return validate;
}

function checkRejectedErrors(
  entry: FixtureEntry,
  errors: readonly ErrorObject[],
  failures: string[],
): void {
  const actualKeywords = new Set(errors.map((err) => err.keyword));
  const expectedKeywords = entry.expectedKeywords ?? [];
  if (!expectedKeywords.some((kw) => actualKeywords.has(kw))) {
    failures.push(
      `rejected fixture ${entry.path} failed with keywords [${[...actualKeywords].join(", ")}], expected one of [${expectedKeywords.join(", ")}]`,
    );
  }
  const actualPaths = new Set(errors.map((err) => err.instancePath));
  if (
    entry.expectedInstancePath !== undefined &&
    !actualPaths.has(entry.expectedInstancePath)
  ) {
    failures.push(
      `rejected fixture ${entry.path} failed at paths [${[...actualPaths].join(", ")}], expected "${entry.expectedInstancePath}"`,
    );
  }
  if (entry.expectedAdditionalProperty !== undefined) {
    const names = new Set(
      errors
        .filter((err) => err.keyword === "additionalProperties")
        .map((err) =>
          isRecord(err.params) ? String(err.params.additionalProperty) : "",
        ),
    );
    if (!names.has(entry.expectedAdditionalProperty))
      failures.push(
        `rejected fixture ${entry.path} failed additional properties [${[...names].join(", ")}], expected "${entry.expectedAdditionalProperty}"`,
      );
  }
}

function reportSemanticViolations(
  data: unknown,
  label: string,
  failures: string[],
): void {
  for (const violation of checkSharedRuntimeSemantics(data)) {
    failures.push(`${label}: ${violation.message}`);
  }
}

function checkRejectedSemanticFixture(
  entry: FixtureEntry,
  schemaValid: boolean,
  fixtureData: unknown,
  ajv: Ajv2020,
  errors: ErrorObject[] | null | undefined,
  failures: string[],
): void {
  if (!schemaValid) {
    failures.push(
      `semantic rejected fixture ${entry.path} failed schema before runtime check: ${ajv.errorsText(errors)}`,
    );
    return;
  }
  const rules = checkSharedRuntimeSemantics(fixtureData).map((v) => v.rule);
  if (!rules.includes(entry.expectedSemanticRule ?? "")) {
    failures.push(
      `rejected fixture ${entry.path} triggered semantic rules [${rules.join(", ")}], expected "${entry.expectedSemanticRule}"`,
    );
  }
}

function validateFixtureEntry(
  entry: FixtureEntry,
  fixturesDir: string,
  ajv: Ajv2020,
  schemaIdByFile: ReadonlyMap<string, string>,
  registeredRefs: ReadonlySet<string>,
  failures: string[],
): void {
  if (!registeredRefs.has(entry.schemaRef)) {
    failures.push(
      `fixture ${entry.path}: schemaRef "${entry.schemaRef}" is not registered in schemas/registry.json`,
    );
  }
  const validate = resolveValidator(
    entry.schemaRef,
    entry.path,
    ajv,
    schemaIdByFile,
    failures,
  );
  if (validate === undefined) return;
  const fixtureData = readJson(join(fixturesDir, entry.path), failures);
  if (fixtureData === undefined) return;
  const valid = validate(fixtureData);
  if (entry.expect === "accept") {
    if (!valid) {
      failures.push(
        `accepted fixture ${entry.path} failed ${entry.schemaRef}: ${ajv.errorsText(validate.errors)}`,
      );
    } else {
      reportSemanticViolations(fixtureData, entry.path, failures);
    }
    return;
  }
  if (entry.expectedSemanticRule !== undefined) {
    checkRejectedSemanticFixture(
      entry,
      valid,
      fixtureData,
      ajv,
      validate.errors,
      failures,
    );
    return;
  }
  if (valid) {
    failures.push(
      `rejected fixture ${entry.path} unexpectedly PASSED ${entry.schemaRef}`,
    );
    return;
  }
  checkRejectedErrors(entry, validate.errors ?? [], failures);
}

function validateOneTraceBlock(
  schemaRef: string | undefined,
  rawJson: string,
  label: string,
  ajv: Ajv2020,
  schemaIdByFile: ReadonlyMap<string, string>,
  registeredRefs: ReadonlySet<string>,
  failures: string[],
): void {
  if (schemaRef === undefined) {
    failures.push(`${label}: missing preceding <!-- schema: ... --> tag`);
    return;
  }
  if (!registeredRefs.has(schemaRef)) {
    failures.push(
      `${label}: schemaRef "${schemaRef}" is not registered in schemas/registry.json`,
    );
  }
  const validate = resolveValidator(
    schemaRef,
    label,
    ajv,
    schemaIdByFile,
    failures,
  );
  if (validate === undefined) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error: unknown) {
    failures.push(
      `${label}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }
  if (!validate(parsed)) {
    failures.push(
      `${label} failed ${schemaRef}: ${ajv.errorsText(validate.errors)}`,
    );
    return;
  }
  reportSemanticViolations(parsed, label, failures);
}

function validateTraceJsonBlocks(
  protocolDir: string,
  ajv: Ajv2020,
  schemaIdByFile: ReadonlyMap<string, string>,
  registeredRefs: ReadonlySet<string>,
  failures: string[],
): number {
  const text = readFileSync(join(protocolDir, "traces.md"), "utf8");
  let blockCount = 0;
  for (const match of text.matchAll(TRACE_JSON_BLOCK_RE)) {
    blockCount++;
    validateOneTraceBlock(
      match[1],
      match[2] ?? "",
      `traces.md block #${blockCount}`,
      ajv,
      schemaIdByFile,
      registeredRefs,
      failures,
    );
  }
  if (blockCount === 0) {
    failures.push("traces.md contains no JSON message blocks to validate");
  }
  return blockCount;
}

function checkNoDecisionScars(protocolDir: string, failures: string[]): void {
  const docs = readdirSync(protocolDir)
    .filter((name) => name.endsWith(".md"))
    .sort();
  for (const doc of docs) {
    const content = readFileSync(join(protocolDir, doc), "utf8");
    if (SCAR_LABEL_RE.test(content)) {
      failures.push(
        `${doc}: contains shorthand decision-scar label (D1-D7); state protocol rule directly`,
      );
    }
  }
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

function verifyMatrixRows(
  catalog: string,
  matrix: string,
  failures: string[],
): Set<string> {
  const matrixOps = new Set<string>();
  const rows = parseCatalogRows(catalog);
  // Prose references cannot discharge an operation's verification obligation.
  const rowPattern =
    /^\| `(OP-[A-Z]+-\d+)` `([^`\n]+)` \| ([ABCD]) \| .+? \| .+ \|$/gm;
  for (const [, id, kind, risk] of matrix.matchAll(rowPattern)) {
    if (!id) continue;
    if (matrixOps.has(id))
      failures.push(`duplicate verification row for ${id}`);
    matrixOps.add(id);
    const expected = rows.get(id);
    if (expected && expected.kind !== kind)
      failures.push(
        `verification-matrix.md: ${id} expected ${expected.kind}, found ${kind}`,
      );
    if (expected && (risk === "D") !== (expected.scope === "later"))
      failures.push(
        `verification-matrix.md: ${id} risk conflicts with ${expected.scope} scope`,
      );
  }
  return matrixOps;
}

function verifyOperationTraceability(
  protocolDir: string,
  failures: string[],
): number {
  const catalog = readFileSync(join(protocolDir, "catalog.md"), "utf8");
  const catalogOps = new Set(catalog.match(OP_ID_RE) ?? []);
  const detailedOps = new Set<string>();
  for (const sub of SUB_CATALOGS) {
    const text = readFileSync(join(protocolDir, sub), "utf8");
    for (const match of text.matchAll(DETAIL_HEADING_RE)) {
      const id = match[1];
      if (id !== undefined) detailedOps.add(id);
    }
  }
  const matrix = readFileSync(
    join(protocolDir, "verification-matrix.md"),
    "utf8",
  );
  const matrixOps = verifyMatrixRows(catalog, matrix, failures);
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
    new Set([...matrixOps, ...(matrix.match(OP_ID_RE) ?? [])]),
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
  const { schemaIdByFile, schemaDocsByFile, definitionCount } = registerSchemas(
    schemasDir,
    ajv,
    failures,
  );
  const { registryCount, registeredRefs } = verifyOperationRegistry(
    protocolDir,
    ajv,
    schemaIdByFile,
    schemaDocsByFile,
    failures,
  );
  const manifestRaw = readJson(join(fixturesDir, "manifest.json"), failures);
  const entries = parseManifest(manifestRaw, failures);
  checkManifestCoverage(fixturesDir, entries, failures);

  let acceptedCount = 0;
  let rejectedCount = 0;
  for (const entry of entries) {
    if (entry.expect === "accept") acceptedCount++;
    else rejectedCount++;
    validateFixtureEntry(
      entry,
      fixturesDir,
      ajv,
      schemaIdByFile,
      registeredRefs,
      failures,
    );
  }

  const traceBlockCount = validateTraceJsonBlocks(
    protocolDir,
    ajv,
    schemaIdByFile,
    registeredRefs,
    failures,
  );
  const operationCount = verifyOperationTraceability(protocolDir, failures);
  checkNoDecisionScars(protocolDir, failures);
  verifyProtocolMarkdownAnchors(root, protocolDir, failures);
  return {
    schemaCount: schemaIdByFile.size,
    definitionCount,
    registryCount,
    acceptedCount,
    rejectedCount,
    traceBlockCount,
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
    `hub-protocol-design: OK — ${result.schemaCount} schemas (${result.definitionCount} defs), ${result.registryCount} registry ops, ${result.acceptedCount} accepted fixtures, ${result.rejectedCount} rejected fixtures, ${result.traceBlockCount} trace blocks, ${result.operationCount} cataloged operations verified`,
  );
  return 0;
}

if (import.meta.main) cli(main);
