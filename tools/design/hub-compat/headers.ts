// Scope: parses TypeScript ASTs across a checkout or detached worktree to
// collect every static `x-jig-*` header literal or expressionless template
// literal across protocol definitions (`packages/protocol/src/`), hub request
// parsing (`packages/hub/src/server/dispatch.ts`), and every supported machine
// client (`packages/harness/src/hub/`, `packages/dispatcher/src/`,
// `packages/integration/src/`). Comments are ignored by the AST; dynamic
// `x-jig-*` headers built from parts are refused with their source location.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSync } from "oxc-parser";
import { isRecord } from "../../../lib/record.ts";
import { HubCompatError } from "./types.ts";

const XJIG_HEADER_RE = /^x-jig-[a-z0-9]+(?:-[a-z0-9]+)*$/i;
const XJIG_PREFIX_RE = /x-jig-/i;

const REQUIRED_HEADER_FILES = [
  "packages/hub/src/server/dispatch.ts",
  "packages/harness/src/hub/client.ts",
] as const;

const REQUIRED_CLIENT_DIRS = [
  "packages/harness/src/hub",
  "packages/dispatcher/src",
  "packages/integration/src",
] as const;

const WRAPPER_EXPR_TYPES = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
  "ParenthesizedExpression",
]);

interface ScanContext {
  readonly filePath: string;
  readonly source: string;
  readonly found: Set<string>;
}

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

function formatLocation(ctx: ScanContext, start: unknown): string {
  const offset = typeof start === "number" && start >= 0 ? start : 0;
  const prefix = ctx.source.slice(0, offset);
  const lines = prefix.split("\n");
  const line = lines.length;
  const col = (lines.at(-1)?.length ?? 0) + 1;
  return `${ctx.filePath}:${line}:${col}`;
}

function unwrapExpr(node: unknown): Record<string, unknown> | undefined {
  if (!isRecord(node)) return undefined;
  if (
    typeof node.type === "string" &&
    WRAPPER_EXPR_TYPES.has(node.type) &&
    node.expression !== undefined
  ) {
    return unwrapExpr(node.expression);
  }
  return node;
}

function staticTemplateValue(
  node: Record<string, unknown>,
): string | undefined {
  if (
    node.type !== "TemplateLiteral" ||
    !Array.isArray(node.expressions) ||
    node.expressions.length !== 0 ||
    !Array.isArray(node.quasis) ||
    node.quasis.length !== 1
  ) {
    return undefined;
  }
  const first = node.quasis[0];
  if (!isRecord(first) || !isRecord(first.value)) return undefined;
  return typeof first.value.cooked === "string"
    ? first.value.cooked
    : undefined;
}

function staticStringValue(node: unknown): string | undefined {
  const unwrapped = unwrapExpr(node);
  if (unwrapped === undefined) return undefined;
  if (unwrapped.type === "Literal" && typeof unwrapped.value === "string") {
    return unwrapped.value;
  }
  return staticTemplateValue(unwrapped);
}

function recordStaticString(
  raw: string,
  start: unknown,
  ctx: ScanContext,
): void {
  const trimmed = raw.trim();
  if (XJIG_HEADER_RE.test(trimmed)) {
    ctx.found.add(trimmed.toLowerCase());
    return;
  }
  if (/^x-jig-/i.test(trimmed) && trimmed.endsWith("-")) {
    throw new HubCompatError(
      `${formatLocation(ctx, start)}: partial x-jig-* header prefix "${trimmed}" is not allowed; write the full header literal`,
    );
  }
}

function inspectTemplateLiteral(
  node: Record<string, unknown>,
  ctx: ScanContext,
): void {
  const staticVal = staticTemplateValue(node);
  if (staticVal !== undefined) {
    recordStaticString(staticVal, node.start, ctx);
    return;
  }
  if (!Array.isArray(node.quasis)) return;
  for (const quasi of node.quasis) {
    if (!isRecord(quasi) || !isRecord(quasi.value)) continue;
    const cooked = quasi.value.cooked;
    if (typeof cooked === "string" && XJIG_PREFIX_RE.test(cooked)) {
      throw new HubCompatError(
        `${formatLocation(ctx, node.start)}: dynamic x-jig-* header template literal is not allowed; write the full header literal`,
      );
    }
  }
}

function inspectBinaryPlus(
  node: Record<string, unknown>,
  ctx: ScanContext,
): void {
  const left = staticStringValue(node.left);
  const right = staticStringValue(node.right);
  const combined =
    left !== undefined && right !== undefined ? left + right : undefined;
  if (
    (left !== undefined && XJIG_PREFIX_RE.test(left)) ||
    (right !== undefined && XJIG_PREFIX_RE.test(right)) ||
    (combined !== undefined && XJIG_PREFIX_RE.test(combined))
  ) {
    throw new HubCompatError(
      `${formatLocation(ctx, node.start)}: dynamic x-jig-* header built from parts is not allowed; write the full header literal`,
    );
  }
}

function inspectNode(node: Record<string, unknown>, ctx: ScanContext): void {
  if (node.type === "Literal" && typeof node.value === "string") {
    recordStaticString(node.value, node.start, ctx);
  } else if (node.type === "TemplateLiteral") {
    inspectTemplateLiteral(node, ctx);
  } else if (node.type === "BinaryExpression" && node.operator === "+") {
    inspectBinaryPlus(node, ctx);
  }
}

function walkAst(value: unknown, ctx: ScanContext): void {
  if (Array.isArray(value)) {
    for (const item of value) walkAst(item, ctx);
    return;
  }
  if (!isRecord(value)) return;
  if (typeof value.type === "string") {
    inspectNode(value, ctx);
  }
  for (const [key, child] of Object.entries(value)) {
    if (key === "type" || key === "start" || key === "end") continue;
    walkAst(child, ctx);
  }
}

function scanFileAst(filePath: string, found: Set<string>): void {
  const source = readFileSync(filePath, "utf8");
  const parsed = parseSync(filePath, source);
  if (parsed.errors.length > 0) {
    throw new HubCompatError(
      `failed to parse header source ${filePath}: ${parsed.errors[0]?.message ?? "syntax error"}`,
    );
  }
  walkAst(parsed.program, { filePath, source, found });
}

/**
 * Collect every static `x-jig-*` header literal known to the checkout at
 * `repoRoot`, failing closed if any required source is missing or if a header
 * is assembled dynamically from parts.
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
  const scanned = new Set<string>();
  const scanOnce = (file: string) => {
    if (scanned.has(file)) return;
    scanned.add(file);
    scanFileAst(file, found);
  };
  const scanDir = (dir: string) => {
    const files: string[] = [];
    collectSourceFiles(dir, files);
    for (const file of files) scanOnce(file);
  };

  scanDir(protocolSrcDir);
  for (const rel of REQUIRED_HEADER_FILES) {
    scanOnce(join(repoRoot, rel));
  }
  for (const rel of REQUIRED_CLIENT_DIRS) {
    scanDir(join(repoRoot, rel));
  }
  return [...found].sort(compareUnits);
}
