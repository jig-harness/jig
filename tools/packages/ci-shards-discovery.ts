/**
 * AST-based discovery of PostgreSQL test files under `tools/packages/`.
 *
 * Detects direct `JIG_HUB_POSTGRES_TEST_URL` reads (including scoped env aliases),
 * fixture imports (`provisionAnchor`, `postgresAddress`, `recoveryDatabase`),
 * dynamic imports / `require()`, and transitive local helpers while excluding
 * type-only imports and dual-backend SQLite-fallback fixtures.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { type ParseResult, parseSync } from "oxc-parser";
import { isRecord } from "../../lib/record.ts";
import { Defect } from "../../plugin/shared/outcome.ts";
import { literalText } from "../../scripts/import-graph.ts";
import { TEST_FILE } from "../../scripts/test-reach.ts";

const POSTGRES_FIXTURE_SOURCES: Readonly<Record<string, ReadonlySet<string>>> =
  {
    "tools/packages/hub-program-install.ts": new Set(["provisionAnchor"]),
    "tools/packages/recovery-log/postgres-fixture.ts": new Set([
      "postgresAddress",
      "recoveryDatabase",
    ]),
  };

/** Dual-backend helpers that fall back to SQLite when JIG_HUB_POSTGRES_TEST_URL is unset. */
const DUAL_BACKEND_FIXTURES = new Set([
  "tools/packages/hub-offers-fixture.ts",
  // Loaded only when hub-postgres-storage-parts.ts asks for this engine.
  "tools/packages/hub-postgres-engine.ts",
]);

// Bun's local ESM resolution order (matching scripts/import-graph.ts).
const MODULE_EXTENSIONS = [
  ".tsx",
  ".jsx",
  ".mts",
  ".ts",
  ".mjs",
  ".js",
  ".cts",
  ".cjs",
];

const REMAPPED_EXTENSIONS: ReadonlyArray<readonly [string, readonly string[]]> =
  [
    [".js", [".ts", ".tsx"]],
    [".jsx", [".ts", ".tsx"]],
    [".mjs", [".mts"]],
    [".cjs", [".cts"]],
  ];

const PG_URL_ENV = "JIG_HUB_POSTGRES_TEST_URL";
const RECOVERY_GATE_PREFIX = "tools/packages/hub-recovery-gate/";

type EnvCell = { isEnv: boolean; fnDepth: number };
type EnvScope = Map<string, EnvCell>;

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

const isEnvObject = (node: unknown, scope: EnvScope): boolean => {
  if (
    isRecord(node) &&
    node.type === "Identifier" &&
    typeof node.name === "string"
  )
    return scope.get(node.name)?.isEnv === true;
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

function patternChildren(pattern: Record<string, unknown>): unknown[] {
  if (pattern.type === "RestElement") return [pattern.argument];
  if (pattern.type === "AssignmentPattern") return [pattern.left];
  if (pattern.type === "ObjectPattern" && Array.isArray(pattern.properties))
    return pattern.properties
      .filter(isRecord)
      .map((p) => p.value ?? p.argument);
  if (pattern.type === "ArrayPattern" && Array.isArray(pattern.elements))
    return pattern.elements;
  return [];
}

/** Mark every identifier bound by a destructuring or identifier pattern in `scope`. */
function bindPattern(
  pattern: unknown,
  scope: EnvScope,
  value: boolean,
  fnDepth: number,
): void {
  if (!isRecord(pattern)) return;
  if (pattern.type === "Identifier" && typeof pattern.name === "string") {
    scope.set(pattern.name, { isEnv: value, fnDepth });
    return;
  }
  for (const child of patternChildren(pattern))
    bindPattern(child, scope, value, fnDepth);
}

/** Whether `node` reads `JIG_HUB_POSTGRES_TEST_URL` via member access or destructuring of `process.env` / `Bun.env` (or a live alias). */
function isPostgresEnvRead(
  node: Record<string, unknown>,
  scope: EnvScope,
): boolean {
  if (node.type === "MemberExpression" && isEnvObject(node.object, scope))
    return propKeyName(node.property, Boolean(node.computed)) === PG_URL_ENV;
  return (
    node.type === "VariableDeclarator" &&
    isEnvObject(node.init, scope) &&
    isRecord(node.id) &&
    hasPatternKey(node.id, PG_URL_KEYS)
  );
}

const JS_TS_MODULE = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const MAY_HAVE_REQUIRE = /\brequire\b|\\u/;
const MAY_HAVE_ESCAPED_ENV = /\\(?:u|x|[0-7]|\r?\n)/;
const MAY_HAVE_ENV_ROOT = /(?:process|Bun|\\u)/;
const IDENT_CHAR = /[A-Za-z0-9_$]/;

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && IDENT_CHAR.test(ch);
}

function commentEnd(source: string, i: number): number | undefined {
  if (source[i] !== "/") return undefined;
  if (source[i + 1] === "/") {
    const end = source.indexOf("\n", i + 2);
    return end === -1 ? source.length : end + 1;
  }
  if (source[i + 1] === "*") {
    const end = source.indexOf("*/", i + 2);
    return end === -1 ? source.length : end + 2;
  }
  return undefined;
}

function skipIgnorable(source: string, start: number): number {
  let i = start;
  while (i < source.length) {
    const afterComment = commentEnd(source, i);
    if (afterComment !== undefined) {
      i = afterComment;
      continue;
    }
    if (/\s/.test(source[i] ?? "")) i++;
    else break;
  }
  return i;
}

function isKeywordAt(source: string, pos: number, word: string): boolean {
  return (
    source.startsWith(word, pos) &&
    !isIdentChar(source[pos - 1]) &&
    !isIdentChar(source[pos + word.length])
  );
}

function isEmptyReexportAt(source: string, pos: number): boolean {
  if (!isKeywordAt(source, pos, "export")) return false;
  let cursor = skipIgnorable(source, pos + 6);
  if (isKeywordAt(source, cursor, "type"))
    cursor = skipIgnorable(source, cursor + 4);
  if (source[cursor] !== "{") return false;
  cursor = skipIgnorable(source, cursor + 1);
  if (source[cursor] !== "}") return false;
  cursor = skipIgnorable(source, cursor + 1);
  return isKeywordAt(source, cursor, "from");
}

/** Whether `source` contains an empty re-export (`export {} from`, comments allowed) that oxc's module summary omits. */
function hasEmptyReexport(source: string): boolean {
  if (!source.includes("export") || !source.includes("from")) return false;
  let pos = source.indexOf("export");
  while (pos !== -1) {
    if (isEmptyReexportAt(source, pos)) return true;
    pos = source.indexOf("export", pos + 6);
  }
  return false;
}

export interface DiscoveryStats {
  parsedFiles: number;
  astWalks: number;
  graphVisits: number;
}

type ScanContext = {
  root: string;
  cache: Map<string, ModuleInfo>;
  fileCache: Map<string, boolean>;
  resolveCache: Map<string, string | undefined>;
  noPgReachable: Set<string>;
  parseErrors: string[];
  stats: DiscoveryStats;
};

function isRegularFile(path: string, fileCache: Map<string, boolean>): boolean {
  const cached = fileCache.get(path);
  if (cached !== undefined) return cached;
  const hit = statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
  fileCache.set(path, hit);
  return hit;
}

function tryRemappedSource(
  ctx: ScanContext,
  joined: string,
): string | undefined {
  for (const [fromExt, siblings] of REMAPPED_EXTENSIONS) {
    if (!joined.endsWith(fromExt)) continue;
    const stem = joined.slice(0, -fromExt.length);
    for (const ext of siblings) {
      const candidate = `${stem}${ext}`;
      if (isRegularFile(join(ctx.root, candidate), ctx.fileCache))
        return candidate;
    }
  }
  return undefined;
}

function resolveJoined(ctx: ScanContext, joined: string): string | undefined {
  if (joined.startsWith("..")) return undefined;
  if (isRegularFile(join(ctx.root, joined), ctx.fileCache))
    return JS_TS_MODULE.test(joined) ? joined : undefined;
  for (const ext of MODULE_EXTENSIONS) {
    const candidate = `${joined}${ext}`;
    if (isRegularFile(join(ctx.root, candidate), ctx.fileCache))
      return candidate;
  }
  const remapped = tryRemappedSource(ctx, joined);
  if (remapped) return remapped;
  for (const ext of MODULE_EXTENSIONS) {
    const candidate = `${joined}/index${ext}`;
    if (isRegularFile(join(ctx.root, candidate), ctx.fileCache))
      return candidate;
  }
  return undefined;
}

/** Resolve a relative JS/TS specifier (stripping queries/fragments, remapping JS->TS, and resolving directory indexes). */
function resolveRelative(
  ctx: ScanContext,
  rel: string,
  spec: string,
): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  const base = dirname(rel).replaceAll("\\", "/");
  const key = `${base}\0${spec}`;
  if (ctx.resolveCache.has(key)) return ctx.resolveCache.get(key);
  const clean = spec.split(/[?#]/, 1)[0] ?? "";
  const resolved = resolveJoined(ctx, posix.normalize(`${base}/${clean}`));
  ctx.resolveCache.set(key, resolved);
  return resolved;
}

function hasRuntimeSpecifier(
  specifiers: unknown,
  kindField: "importKind" | "exportKind",
): boolean {
  if (!Array.isArray(specifiers) || specifiers.length === 0) return true;
  return specifiers.some((s) => isRecord(s) && s[kindField] !== "type");
}

const isModuleLink = (stmt: Record<string, unknown>): boolean =>
  (stmt.type === "ImportDeclaration" &&
    stmt.importKind !== "type" &&
    hasRuntimeSpecifier(stmt.specifiers, "importKind")) ||
  (stmt.type === "ExportNamedDeclaration" &&
    stmt.exportKind !== "type" &&
    isRecord(stmt.source) &&
    hasRuntimeSpecifier(stmt.specifiers, "exportKind")) ||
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
  ctx: ScanContext,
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
    const target = resolveRelative(ctx, rel, spec);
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

/** Literal specifier from a dynamic `import(...)` or `require(...)` call, else `null`. */
function runtimeLoadSpecifier(node: Record<string, unknown>): string | null {
  if (node.type === "ImportExpression") return literalText(node.source);
  if (
    node.type === "CallExpression" &&
    isIdent(node.callee, "require") &&
    Array.isArray(node.arguments)
  )
    return literalText(node.arguments[0]);
  return null;
}

/** Collect dynamic `import(...)` and `require(...)` literal specifiers anywhere in `node`. */
function collectRuntimeLoads(
  ctx: ScanContext,
  rel: string,
  node: unknown,
  out: string[],
): void {
  if (Array.isArray(node)) {
    for (const item of node) collectRuntimeLoads(ctx, rel, item, out);
    return;
  }
  if (!isRecord(node)) return;
  const spec = runtimeLoadSpecifier(node);
  if (spec !== null) {
    const target = resolveRelative(ctx, rel, spec);
    if (target) out.push(target);
  }
  for (const val of Object.values(node))
    collectRuntimeLoads(ctx, rel, val, out);
}

/** Whether `node` accesses `ns.<wanted>` or destructures `{ <wanted> } = ns` for an unshadowed namespace alias. */
function isNamespaceAccess(
  node: Record<string, unknown>,
  namespaces: ReadonlyMap<string, ReadonlySet<string>>,
  scope: EnvScope,
): boolean {
  if (
    node.type === "MemberExpression" &&
    isRecord(node.object) &&
    node.object.type === "Identifier" &&
    typeof node.object.name === "string" &&
    !scope.has(node.object.name)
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
    !scope.has(node.init.name) &&
    isRecord(node.id)
  ) {
    const wanted = namespaces.get(node.init.name);
    return Boolean(wanted && hasPatternKey(node.id, wanted));
  }
  return false;
}

const FUNCTION_NODES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

const SCOPE_NODES = new Set([
  "BlockStatement",
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "CatchClause",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
]);

function enterScope(
  node: Record<string, unknown>,
  parent: EnvScope,
  fnDepth: number,
): EnvScope {
  const child = new Map(parent);
  if (Array.isArray(node.params))
    for (const p of node.params) bindPattern(p, child, false, fnDepth);
  if (isRecord(node.param)) bindPattern(node.param, child, false, fnDepth);
  return child;
}

const BRANCH_NODES = new Set([
  "IfStatement",
  "ConditionalExpression",
  "SwitchStatement",
  "TryStatement",
  "LogicalExpression",
  "WhileStatement",
  "DoWhileStatement",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
]);

/** Child properties of branch/loop nodes that execute unconditionally in the enclosing flow. */
const UNCONDITIONAL_CHILD_KEYS: Readonly<Record<string, ReadonlySet<string>>> =
  {
    IfStatement: new Set(["test"]),
    ConditionalExpression: new Set(["test"]),
    SwitchStatement: new Set(["discriminant"]),
    LogicalExpression: new Set(["left"]),
    WhileStatement: new Set(["test"]),
    ForStatement: new Set(["init", "test"]),
    ForInStatement: new Set(["right"]),
    ForOfStatement: new Set(["right"]),
    TryStatement: new Set(["finalizer"]),
  };

function updateDeclaratorScope(
  node: Record<string, unknown>,
  scope: EnvScope,
  fnDepth: number,
): void {
  if (
    isRecord(node.id) &&
    node.id.type === "Identifier" &&
    typeof node.id.name === "string"
  ) {
    scope.set(node.id.name, { isEnv: isEnvObject(node.init, scope), fnDepth });
    return;
  }
  bindPattern(node.id, scope, false, fnDepth);
}

function updateAssignmentScope(
  name: string,
  isEnv: boolean,
  scope: EnvScope,
  inBranch: boolean,
  fnDepth: number,
): void {
  const cell = scope.get(name);
  if (!cell) {
    scope.set(name, { isEnv, fnDepth });
    return;
  }
  const conditional = inBranch || cell.fnDepth < fnDepth;
  if (!conditional) cell.isEnv = isEnv;
  else if (isEnv) cell.isEnv = true;
}

function walkChildren(
  node: Record<string, unknown>,
  namespaces: ReadonlyMap<string, ReadonlySet<string>>,
  scope: EnvScope,
  inBranch: boolean,
  fnDepth: number,
  type: string,
): boolean {
  const isBranch = BRANCH_NODES.has(type);
  const uncond = UNCONDITIONAL_CHILD_KEYS[type];
  const entries = Object.entries(node);
  if (type === "ForInStatement" || type === "ForOfStatement")
    entries.sort(([a], [b]) => (a === "right" ? -1 : b === "right" ? 1 : 0));
  return entries.some(([key, val]) => {
    const childBranch = isBranch && !uncond?.has(key) ? true : inBranch;
    return hasEnvOrNamespaceUsage(val, namespaces, scope, childBranch, fnDepth);
  });
}

/** Whether `node` reads `JIG_HUB_POSTGRES_TEST_URL` or accesses a tracked namespace fixture in lexical scope. */
function hasEnvOrNamespaceUsage(
  node: unknown,
  namespaces: ReadonlyMap<string, ReadonlySet<string>>,
  scope: EnvScope,
  inBranch = false,
  fnDepth = 0,
): boolean {
  if (Array.isArray(node))
    return node.some((n) =>
      hasEnvOrNamespaceUsage(n, namespaces, scope, inBranch, fnDepth),
    );
  if (!isRecord(node)) return false;
  const type = String(node.type);
  const entersFn = FUNCTION_NODES.has(type);
  const nextFnDepth = entersFn ? fnDepth + 1 : fnDepth;
  const baseBranch = entersFn ? false : inBranch;
  if (SCOPE_NODES.has(type)) {
    const child = enterScope(node, scope, nextFnDepth);
    return walkChildren(node, namespaces, child, baseBranch, nextFnDepth, type);
  }
  if (node.type === "VariableDeclarator") {
    const hit =
      isPostgresEnvRead(node, scope) ||
      isNamespaceAccess(node, namespaces, scope) ||
      hasEnvOrNamespaceUsage(
        node.init,
        namespaces,
        scope,
        baseBranch,
        nextFnDepth,
      );
    updateDeclaratorScope(node, scope, nextFnDepth);
    return hit;
  }
  if (node.type === "AssignmentExpression") {
    const hit = hasEnvOrNamespaceUsage(
      node.right,
      namespaces,
      scope,
      baseBranch,
      nextFnDepth,
    );
    if (
      isRecord(node.left) &&
      node.left.type === "Identifier" &&
      typeof node.left.name === "string"
    )
      updateAssignmentScope(
        node.left.name,
        node.operator === "=" && isEnvObject(node.right, scope),
        scope,
        baseBranch,
        nextFnDepth,
      );
    else if (
      hasEnvOrNamespaceUsage(
        node.left,
        namespaces,
        scope,
        baseBranch,
        nextFnDepth,
      )
    )
      return true;
    return hit;
  }
  return (
    isPostgresEnvRead(node, scope) ||
    isNamespaceAccess(node, namespaces, scope) ||
    walkChildren(node, namespaces, scope, baseBranch, nextFnDepth, type)
  );
}

type ModuleInfo = { usesPg: boolean; imports: string[] };

/** Parse a TypeScript/JavaScript source file, recording syntax errors into `ctx.parseErrors`. */
function parseFile(
  ctx: ScanContext,
  rel: string,
): { source: string; parsed: ParseResult } | undefined {
  ctx.stats.parsedFiles++;
  const source = readFileSync(join(ctx.root, rel), "utf8");
  const parsed = parseSync(rel, source);
  if (parsed.errors.length > 0) {
    const first = parsed.errors[0]?.message ?? "syntax error";
    ctx.parseErrors.push(`cannot parse ${rel}: ${first}`);
    return undefined;
  }
  return { source, parsed };
}

type StaticLinkSummary = {
  targets: string[];
  directHit: boolean;
  namespaces: Map<string, ReadonlySet<string>>;
};

function needsAstForStaticLinks(source: string, parsed: ParseResult): boolean {
  if (hasEmptyReexport(source)) return true;
  return parsed.module.staticImports.some(
    (imp) =>
      imp.entries.length === 0 &&
      source.slice(imp.start, imp.end).includes("type"),
  );
}

function inspectStaticImportEntries(
  entries: ParseResult["module"]["staticImports"][number]["entries"],
  wanted: ReadonlySet<string>,
  namespaces: Map<string, ReadonlySet<string>>,
): boolean {
  let hit = false;
  for (const entry of entries) {
    if (entry.isType) continue;
    if (
      entry.importName.kind === "Name" &&
      entry.importName.name &&
      wanted.has(entry.importName.name)
    )
      hit = true;
    else if (entry.importName.kind === "NamespaceObject")
      namespaces.set(entry.localName.value, wanted);
  }
  return hit;
}

function inspectStaticImportsFromModule(
  ctx: ScanContext,
  rel: string,
  parsed: ParseResult,
  targets: string[],
  namespaces: Map<string, ReadonlySet<string>>,
): boolean {
  let directHit = false;
  for (const imp of parsed.module.staticImports) {
    if (imp.entries.length > 0 && imp.entries.every((entry) => entry.isType))
      continue;
    const target = resolveRelative(ctx, rel, imp.moduleRequest.value);
    if (!target) continue;
    targets.push(target);
    const wanted = POSTGRES_FIXTURE_SOURCES[target];
    if (wanted && inspectStaticImportEntries(imp.entries, wanted, namespaces))
      directHit = true;
  }
  return directHit;
}

function exportEntryMatchesWanted(
  entry: ParseResult["module"]["staticExports"][number]["entries"][number],
  wanted: ReadonlySet<string>,
): boolean {
  if (
    entry.importName.kind === "AllButDefault" ||
    entry.importName.kind === "All"
  )
    return true;
  return (
    entry.importName.kind === "Name" &&
    entry.importName.name !== null &&
    wanted.has(entry.importName.name)
  );
}

function inspectStaticExportsFromModule(
  ctx: ScanContext,
  rel: string,
  parsed: ParseResult,
  targets: string[],
): boolean {
  let directHit = false;
  for (const exp of parsed.module.staticExports) {
    for (const entry of exp.entries) {
      if (entry.isType || !entry.moduleRequest) continue;
      const target = resolveRelative(ctx, rel, entry.moduleRequest.value);
      if (!target) continue;
      targets.push(target);
      const wanted = POSTGRES_FIXTURE_SOURCES[target];
      if (wanted && exportEntryMatchesWanted(entry, wanted)) directHit = true;
    }
  }
  return directHit;
}

function extractStaticLinks(
  ctx: ScanContext,
  rel: string,
  source: string,
  parsed: ParseResult,
  getProgram: () => Record<string, unknown>,
): StaticLinkSummary {
  if (needsAstForStaticLinks(source, parsed)) {
    const links = moduleLinks(ctx, rel, getProgram());
    const { directHit, namespaces } = inspectImports(
      links,
      POSTGRES_FIXTURE_SOURCES,
    );
    return {
      targets: links.map(({ target }) => target),
      directHit,
      namespaces,
    };
  }
  const targets: string[] = [];
  const namespaces = new Map<string, ReadonlySet<string>>();
  const importHit = inspectStaticImportsFromModule(
    ctx,
    rel,
    parsed,
    targets,
    namespaces,
  );
  const exportHit = inspectStaticExportsFromModule(ctx, rel, parsed, targets);
  return { targets, directHit: importHit || exportHit, namespaces };
}

function mayContainEnvUsage(
  source: string,
  namespaces: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  if (namespaces.size > 0 || source.includes(PG_URL_ENV)) return true;
  return MAY_HAVE_ESCAPED_ENV.test(source) && MAY_HAVE_ENV_ROOT.test(source);
}

/** Pure per-file analysis cached without cycle dependence: direct PG usage and transitive helper edges. */
function analyzeModule(ctx: ScanContext, rel: string): ModuleInfo {
  const existing = ctx.cache.get(rel);
  if (existing) return existing;
  const file = parseFile(ctx, rel);
  if (!file) {
    const empty: ModuleInfo = { usesPg: false, imports: [] };
    ctx.cache.set(rel, empty);
    return empty;
  }
  const { source, parsed } = file;
  let program: Record<string, unknown> | undefined;
  const getProgram = (): Record<string, unknown> => {
    if (!program) {
      ctx.stats.astWalks++;
      program = parsed.program as unknown as Record<string, unknown>;
    }
    return program;
  };
  const { targets, directHit, namespaces } = extractStaticLinks(
    ctx,
    rel,
    source,
    parsed,
    getProgram,
  );
  const runtimeLoads: string[] = [];
  if (parsed.module.dynamicImports.length > 0 || MAY_HAVE_REQUIRE.test(source))
    collectRuntimeLoads(ctx, rel, getProgram(), runtimeLoads);
  const dynamicPgHit = runtimeLoads.some((t) => t in POSTGRES_FIXTURE_SOURCES);
  const usesPg =
    directHit ||
    dynamicPgHit ||
    (mayContainEnvUsage(source, namespaces) &&
      hasEnvOrNamespaceUsage(getProgram(), namespaces, new Map()));
  const imports = [...targets, ...runtimeLoads].filter(
    (target) =>
      !(target in POSTGRES_FIXTURE_SOURCES) &&
      !DUAL_BACKEND_FIXTURES.has(target),
  );
  const info: ModuleInfo = { usesPg, imports };
  ctx.cache.set(rel, info);
  return info;
}

/** Cycle-safe reachability: whether `start` or any transitive helper it loads needs PostgreSQL. */
function requiresPostgres(ctx: ScanContext, start: string): boolean {
  if (ctx.noPgReachable.has(start)) return false;
  const seen = new Set<string>([start]);
  const queue = [start];
  for (let head = 0; head < queue.length; head++) {
    const cur = queue[head];
    if (!cur) continue;
    ctx.stats.graphVisits++;
    const info = analyzeModule(ctx, cur);
    if (info.usesPg) return true;
    for (const dep of info.imports) {
      if (seen.has(dep) || ctx.noPgReachable.has(dep)) continue;
      seen.add(dep);
      queue.push(dep);
    }
  }
  for (const rel of seen) ctx.noPgReachable.add(rel);
  return false;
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
export function scanPostgresPackageTests(
  root: string,
  wanted: (file: string) => boolean = () => true,
): {
  files: string[];
  parseErrors: string[];
  stats: DiscoveryStats;
} {
  const ctx: ScanContext = {
    root,
    cache: new Map(),
    fileCache: new Map(),
    resolveCache: new Map(),
    noPgReachable: new Set(),
    parseErrors: [],
    stats: { parsedFiles: 0, astWalks: 0, graphVisits: 0 },
  };
  const files = walkTests(root, "tools/packages")
    .filter((rel) => !rel.startsWith(RECOVERY_GATE_PREFIX) && wanted(rel))
    .filter((rel) => requiresPostgres(ctx, rel))
    .sort((a, b) => a.localeCompare(b));
  return { files, parseErrors: ctx.parseErrors, stats: ctx.stats };
}

/**
 * Discover the wanted PostgreSQL test files under `tools/packages/`; throws on a
 * syntax error in one of them or in what it imports, never for another file.
 */
export function discoverPostgresPackageTests(
  root: string,
  wanted?: (file: string) => boolean,
): string[] {
  const { files, parseErrors } = scanPostgresPackageTests(root, wanted);
  if (parseErrors.length > 0) throw new Defect(parseErrors.join("; "));
  return files;
}
