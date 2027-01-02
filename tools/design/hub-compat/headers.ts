// Scope: parses TypeScript ASTs across a checkout or detached worktree to
// collect every `x-jig-*` request header known to that commit — exported
// `*_HEADER` constants and header definitions in `packages/protocol/src/`,
// hub request parsing (`packages/hub/src/server/dispatch.ts`), and every
// supported machine client (`packages/harness/src/hub/`,
// `packages/dispatcher/src/`, `packages/integration/src/`). Comments and
// unrelated string literals are ignored.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSync } from "oxc-parser";
import { isRecord } from "../../../lib/record.ts";
import { HubCompatError } from "./types.ts";

const XJIG_HEADER_RE = /^x-jig-[a-z0-9-]+$/i;
const EXPORTED_HEADER_NAME_RE = /^[A-Z0-9_]+_HEADER$/;
const HEADER_VAR_NAME_RE = /(?:_HEADER|Header)$/;
const HEADER_METHODS = new Set(["get", "has", "set", "append", "delete"]);

const REQUIRED_HEADER_FILES = [
  "packages/hub/src/server/dispatch.ts",
  "packages/harness/src/hub/client.ts",
] as const;

const REQUIRED_CLIENT_DIRS = [
  "packages/harness/src/hub",
  "packages/dispatcher/src",
  "packages/integration/src",
] as const;

function compareUnits(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

function collectSourceFiles(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(full, out);
      continue;
    }
    if (
      entry.isFile() &&
      entry.name.endsWith(".ts") &&
      !entry.name.endsWith(".test.ts")
    ) {
      out.push(full);
    }
  }
}

const WRAPPER_EXPR_TYPES = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
  "ParenthesizedExpression",
]);

function stringLiteralValue(node: unknown): string | undefined {
  if (!isRecord(node)) return undefined;
  if (
    typeof node.type === "string" &&
    WRAPPER_EXPR_TYPES.has(node.type) &&
    node.expression !== undefined
  ) {
    return stringLiteralValue(node.expression);
  }
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  if (
    node.type === "TemplateLiteral" &&
    Array.isArray(node.expressions) &&
    node.expressions.length === 0 &&
    Array.isArray(node.quasis) &&
    node.quasis.length === 1 &&
    isRecord(node.quasis[0]) &&
    isRecord(node.quasis[0].value) &&
    typeof node.quasis[0].value.cooked === "string"
  ) {
    return node.quasis[0].value.cooked;
  }
  return undefined;
}

function addHeaderIfValid(
  raw: string | undefined,
  found: Set<string>,
  requireXJigPrefix: boolean,
): void {
  if (raw === undefined) return;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0) return;
  if (!requireXJigPrefix || XJIG_HEADER_RE.test(trimmed)) {
    found.add(trimmed);
  }
}

function isHeaderCall(callee: unknown): boolean {
  if (!isRecord(callee)) return false;
  if (callee.type === "Identifier" && callee.name === "field") return true;
  if (
    callee.type === "MemberExpression" &&
    callee.computed === false &&
    isRecord(callee.property) &&
    callee.property.type === "Identifier" &&
    typeof callee.property.name === "string"
  ) {
    return HEADER_METHODS.has(callee.property.name);
  }
  return false;
}

function extractFromCall(
  node: Record<string, unknown>,
  found: Set<string>,
): void {
  if (!isHeaderCall(node.callee) || !Array.isArray(node.arguments)) return;
  addHeaderIfValid(stringLiteralValue(node.arguments[0]), found, true);
}

function extractFromDeclarator(
  node: Record<string, unknown>,
  exported: boolean,
  includeExportedConsts: boolean,
  found: Set<string>,
): void {
  if (!isRecord(node.id) || node.id.type !== "Identifier") return;
  const name = typeof node.id.name === "string" ? node.id.name : "";
  if (exported && includeExportedConsts && EXPORTED_HEADER_NAME_RE.test(name)) {
    addHeaderIfValid(stringLiteralValue(node.init), found, false);
    return;
  }
  if (HEADER_VAR_NAME_RE.test(name)) {
    addHeaderIfValid(stringLiteralValue(node.init), found, true);
  }
}

function extractFromExport(
  node: Record<string, unknown>,
  includeExportedConsts: boolean,
  found: Set<string>,
): void {
  const decl = node.declaration;
  if (
    !isRecord(decl) ||
    decl.type !== "VariableDeclaration" ||
    !Array.isArray(decl.declarations)
  ) {
    return;
  }
  for (const item of decl.declarations) {
    if (isRecord(item)) {
      extractFromDeclarator(item, true, includeExportedConsts, found);
    }
  }
}

function extractFromArray(
  node: Record<string, unknown>,
  found: Set<string>,
): void {
  if (!Array.isArray(node.elements)) return;
  for (const el of node.elements) {
    addHeaderIfValid(stringLiteralValue(el), found, true);
  }
}

function inspectNode(
  node: Record<string, unknown>,
  includeExportedConsts: boolean,
  found: Set<string>,
): void {
  const type = node.type;
  if (type === "ExportNamedDeclaration") {
    extractFromExport(node, includeExportedConsts, found);
  } else if (type === "VariableDeclarator") {
    extractFromDeclarator(node, false, includeExportedConsts, found);
  } else if (type === "Property") {
    addHeaderIfValid(stringLiteralValue(node.key), found, true);
  } else if (type === "CallExpression") {
    extractFromCall(node, found);
  } else if (type === "ArrayExpression") {
    extractFromArray(node, found);
  } else if (type === "MemberExpression" && node.computed === true) {
    addHeaderIfValid(stringLiteralValue(node.property), found, true);
  }
}

function walkAst(
  value: unknown,
  includeExportedConsts: boolean,
  found: Set<string>,
): void {
  if (Array.isArray(value)) {
    for (const item of value) walkAst(item, includeExportedConsts, found);
    return;
  }
  if (!isRecord(value)) return;
  if (typeof value.type === "string") {
    inspectNode(value, includeExportedConsts, found);
  }
  for (const [key, child] of Object.entries(value)) {
    if (key === "type" || key === "start" || key === "end") continue;
    walkAst(child, includeExportedConsts, found);
  }
}

function scanFileAst(
  filePath: string,
  includeExportedConsts: boolean,
  found: Set<string>,
): void {
  const source = readFileSync(filePath, "utf8");
  const parsed = parseSync(filePath, source);
  if (parsed.errors.length > 0) {
    throw new HubCompatError(
      `failed to parse header source ${filePath}: ${parsed.errors[0]?.message ?? "syntax error"}`,
    );
  }
  walkAst(parsed.program, includeExportedConsts, found);
}

/**
 * Collect every `x-jig-*` header known to the checkout at `repoRoot`, failing
 * closed if any required protocol, hub, or machine-client source is missing.
 */
export function collectKnownHeadersFromRoot(repoRoot: string): string[] {
  const protocolSrcDir = join(repoRoot, "packages", "protocol", "src");
  if (!existsSync(protocolSrcDir)) {
    throw new HubCompatError(
      `missing required protocol source directory: ${protocolSrcDir}`,
    );
  }
  for (const rel of REQUIRED_HEADER_FILES) {
    if (!existsSync(join(repoRoot, rel))) {
      throw new HubCompatError(`missing required header source file: ${rel}`);
    }
  }
  for (const rel of REQUIRED_CLIENT_DIRS) {
    if (!existsSync(join(repoRoot, rel))) {
      throw new HubCompatError(
        `missing required client source directory: ${rel}`,
      );
    }
  }

  const found = new Set<string>();
  const protocolFiles: string[] = [];
  collectSourceFiles(protocolSrcDir, protocolFiles);
  for (const file of protocolFiles) {
    scanFileAst(file, true, found);
  }

  const scanned = new Set<string>();
  const scanOnce = (file: string) => {
    if (scanned.has(file)) return;
    scanned.add(file);
    scanFileAst(file, false, found);
  };
  for (const rel of REQUIRED_HEADER_FILES) {
    scanOnce(join(repoRoot, rel));
  }
  for (const rel of REQUIRED_CLIENT_DIRS) {
    const clientFiles: string[] = [];
    collectSourceFiles(join(repoRoot, rel), clientFiles);
    for (const file of clientFiles) scanOnce(file);
  }
  return [...found].sort(compareUnits);
}
