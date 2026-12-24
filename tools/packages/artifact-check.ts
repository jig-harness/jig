// Scope: the checks on a built artifact and the install test. The static
// check holds the artifact's files to an explicit list and rejects a
// manifest with scripts or dependencies, build or proof tools, a
// `node_modules` directory, run-time imports other than built-ins and the
// checkout's own paths in the bytes. The install test copies the artifact
// into a fresh directory outside the checkout, runs it with an allow-listed
// environment (temporary home and XDG directories, no inherited variable),
// with network access, name lookups, shells, workers and child processes
// denied (a check on our own artifacts, not a sandbox), and checks that it left
// its files as they were.
import { createHash } from "node:crypto";
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  existsSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { isBuiltin } from "node:module";
import { analyze } from "eslint-scope";
import { parseSync } from "oxc-parser";
import { isRecord } from "../../lib/record.ts";
import { exitProblem } from "./exit-status.ts";

/** What an artifact holds: the program and its manifest. */
export const EXPECTED_FILES = ["main.js", "package.json"];

/** Manifest fields that make an install run or fetch something. */
const FORBIDDEN_FIELDS = [
  "scripts",
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
  "bundledDependencies",
  "bundleDependencies",
  "workspaces",
  "trustedDependencies",
  "overrides",
];

/** Build and proof tools no installed artifact may name. */
export const BUILD_TOOLS =
  /(^|[^\w-])(turbo|typescript|tsc|biome|fallow|esbuild|lefthook|playwright-core|drizzle-kit|lean|lake|tlc|apalache)($|[^\w-])/;

const DENY_PRELOAD = join(import.meta.dir, "deny-network.ts");

export interface ArtifactOptions {
  /** The files the artifact must hold, exactly. */
  expected?: string[];
  /** Paths that must not appear in any file's bytes (the checkout, the build directory). */
  forbiddenPaths?: string[];
  /** Workspace package that produced the artifact. */
  expectedPackage?: string;
}

/**
 * The modules an installed artifact may import: built-ins that neither reach
 * the network nor start a process or a worker nor load another module by a
 * computed name. A list of what is allowed, so a module nobody thought of
 * (`bun`, `undici`, `ws`, `node:dgram`) is refused. `process` is absent: it
 * loads modules, so code reads it only as the global, where its name is seen.
 */
export const ALLOWED_MODULES = new Set([
  "assert",
  "assert/strict",
  "buffer",
  "crypto",
  "events",
  "fs",
  "fs/promises",
  "os",
  "path",
  "path/posix",
  "path/win32",
  "perf_hooks",
  "querystring",
  "stream",
  "stream/promises",
  "string_decoder",
  "timers",
  "timers/promises",
  "url",
  "util",
  "util/types",
  "zlib",
]);

/** What one package may import besides the modules allowed to every one, and why. */
interface ExtraModules {
  readonly modules: readonly string[];
  readonly reason: string;
}

/** The packages that may import more, by the name in their artifact's manifest. */
export const EXTRA_MODULES: ReadonlyMap<string, ExtraModules> = new Map([
  [
    "@jig/hub",
    {
      modules: ["net", "async_hooks"],
      reason:
        "the installed Hub holds its listening sockets from before the recovery fence moves until its servers take them over (net) and keeps a fixed operation name across awaited work for stall attribution (async_hooks)",
    },
  ],
  [
    "@jig/dispatcher",
    {
      modules: ["child_process", "bun:sqlite", "net"],
      reason:
        "the dispatcher starts the installed harness, the git and gh that its configuration names by absolute path, and the isolation (bubblewrap) in which the repository's setup commands prepare an attempt's worktree; a locked database file (bun:sqlite) keeps a second one out; that isolation has no network, so the dispatcher passes its connections to the allowed registries on, over a socket file only its user can open (net)",
    },
  ],
  [
    "@jig/front",
    {
      modules: ["http", "https"],
      reason:
        "the trusted front listens on a private Unix socket, or serves a name of the owner's over HTTPS on the machine's private-network address, and passes each request on to the Hub's loopback listener",
    },
  ],
  [
    "@jig/harness",
    {
      modules: [
        ...["child_process", "async_hooks", "bun:sqlite", "net"],
        ...["http", "https", "http2"],
      ],
      reason:
        "the local harness starts the agent tools, git and gh that its installation record names by absolute path; its governed GitHub transport and its host-local commands keep a caller's name across awaited work (async_hooks) and read the cost ledger and the machine's state databases (bun:sqlite); an isolated agent has no network, so the harness passes its connections to the model's one address on, over a socket file only its user can open (net); for Codex it passes one kind of request on and adds the sign-in that the agent must not see (http, https); for the other tools it answers each allowed host itself over HTTP/1.1 or HTTP/2 and passes on only the requests addressed to that host (http2)",
    },
  ],
]);

/** The module without a `node:` prefix. */
const moduleName = (specifier: string): string =>
  specifier.startsWith("node:") ? specifier.slice(5) : specifier;

/** The modules the package of this name may import. */
const modulesFor = (name: string | undefined): ReadonlySet<string> =>
  new Set([
    ...ALLOWED_MODULES,
    ...((name === undefined ? undefined : EXTRA_MODULES.get(name))?.modules ??
      []),
  ]);

type AstNode = { type: string; [key: string]: unknown };

function isNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AstNode).type === "string"
  );
}

function childNodes(node: AstNode): AstNode[] {
  const out: AstNode[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === "type" || key === "start" || key === "end") continue;
    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) out.push(item);
    } else if (isNode(value)) out.push(value);
  }
  return out;
}

function walkAst(
  node: AstNode,
  visit: (node: AstNode, parent: AstNode | undefined) => void,
  parent?: AstNode,
): void {
  visit(node, parent);
  for (const child of childNodes(node)) walkAst(child, visit, node);
}

/** The name a member expression reads: `x.name` or `x["name"]`. */
function propertyName(member: AstNode): string | undefined {
  if (member.type !== "MemberExpression") return undefined;
  const property = member.property;
  if (!isNode(property)) return undefined;
  if (property.type === "Identifier" && typeof property.name === "string")
    return property.name;
  if (property.type === "Literal" && typeof property.value === "string")
    return property.value;
  return undefined;
}

/** The names the global object answers to. */
const GLOBAL_NAMES = new Set(["globalThis", "self", "global"]);

/** Whether `node` reads `name`: the bare identifier or a member of the global object. */
function readsGlobal(node: AstNode, names: Set<string>): boolean {
  if (node.type === "Identifier" && typeof node.name === "string")
    return names.has(node.name);
  const object = node.object;
  const name = propertyName(node);
  return (
    name !== undefined &&
    names.has(name) &&
    isNode(object) &&
    readsGlobal(object, GLOBAL_NAMES)
  );
}

const isBun = (node: AstNode): boolean => readsGlobal(node, new Set(["Bun"]));

/** The objects whose members reach the network, a process or a module. */
const ROOT_NAMES = new Set([...GLOBAL_NAMES, "Bun", "process"]);
const isRoot = (node: AstNode): boolean => readsGlobal(node, ROOT_NAMES);

function isBunFetch(node: AstNode): boolean {
  return (
    node.type === "MemberExpression" &&
    isNode(node.object) &&
    isBun(node.object) &&
    propertyName(node) === "fetch"
  );
}

function isImportMeta(node: AstNode): boolean {
  return (
    node.type === "MetaProperty" &&
    isNode(node.meta) &&
    node.meta.type === "Identifier" &&
    node.meta.name === "import"
  );
}

function isMetaRequire(node: AstNode): boolean {
  return (
    node.type === "MemberExpression" &&
    propertyName(node) === "require" &&
    isNode(node.object) &&
    isImportMeta(node.object)
  );
}

function isLoader(node: AstNode): boolean {
  return (
    (node.type === "Identifier" &&
      (node.name === "require" || node.name === "__require")) ||
    isMetaRequire(node)
  );
}

/**
 * What `node` holds of the runtime's module objects: `module`, a module
 * object or collection, or one of their elements; used as a value it reaches
 * an exempt `module` parameter.
 */
function moduleValue(node: AstNode): "module" | "collection" | undefined {
  if (node.type === "Identifier")
    return node.name === "module" ? "module" : undefined;
  const { object } = node;
  if (!isNode(object)) return undefined;
  const name = propertyName(node);
  if (name === "main") return isLoader(object) ? "module" : undefined;
  if (name === "mainModule")
    return readsGlobal(object, new Set(["process"])) ? "module" : undefined;
  return memberModuleValue(name, object, moduleValue(object));
}

function memberModuleValue(
  name: string | undefined,
  object: AstNode,
  inner: "module" | "collection" | undefined,
): "module" | "collection" | undefined {
  if (name === "parent" || name === "constructor")
    return inner === "module" ? "module" : undefined;
  if (name === "children") return inner === "module" ? "collection" : undefined;
  if (name === "cache" || name === "_cache")
    return isLoader(object) || inner === "module" ? "collection" : undefined;
  return name !== "length" && inner === "collection" ? "module" : undefined;
}

const isModuleObject = (node: AstNode): boolean =>
  moduleValue(node) !== undefined;

/** The values whose `require`, `createRequire` or `getBuiltinModule` loads a module. */
function carriesLoader(node: AstNode): boolean {
  return (
    isRoot(node) || isImportMeta(node) || isLoader(node) || isModuleObject(node)
  );
}

/** A member read of a root, `import.meta` or a module object under a name only run time knows. */
function isComputedReach(node: AstNode): boolean {
  const { object, property, computed } = node;
  return (
    node.type === "MemberExpression" &&
    computed === true &&
    literalValue(property) === undefined &&
    isNode(object) &&
    carriesLoader(object)
  );
}

/** Whether `node` names a property, key or declared variable there, rather than reading a value. */
function isName(node: AstNode, parent: AstNode): boolean {
  if (parent.type === "VariableDeclarator" && parent.id === node) return true;
  if (parent.computed === true || parent.shorthand === true) return false;
  return parent.type === "MemberExpression"
    ? parent.property === node
    : parent.key === node;
}

/** The positions the check can read: a member of the value, `typeof` or `!` of it, or a name. */
function isReadShape(node: AstNode, parent: AstNode): boolean {
  if (parent.type === "MemberExpression" && parent.object === node) return true;
  if (
    parent.type === "UnaryExpression" &&
    (parent.operator === "typeof" || parent.operator === "!")
  )
    return true;
  return isName(node, parent);
}

/** Whether `node` is compared there, as in `require.main === module`. */
function isCompared(parent: AstNode): boolean {
  return (
    parent.type === "BinaryExpression" &&
    (parent.operator === "===" || parent.operator === "!==")
  );
}

/** A loader is also read where it is called, or bound to the bundler's own `__require`. */
function isLoaderShape(node: AstNode, parent: AstNode): boolean {
  if (parent.type === "CallExpression" && parent.callee === node) return true;
  if (parent.type === "VariableDeclarator" && parent.init === node)
    return isNode(parent.id) && parent.id.name === "__require";
  return isReadShape(node, parent);
}

/**
 * The runtime's names that code also gives its own variables. A loader is not
 * one: the bundler declares `__require` for the runtime's.
 */
const SHADOWABLE = new Set([...ROOT_NAMES, "module"]);

type Variable = ReturnType<
  typeof analyze
>["scopes"][number]["variables"][number];

/** A script's top-level `var`: CommonJS keeps the runtime's value under it. */
const isRuntimeVar = (variable: Variable): boolean =>
  variable.scope.block.type === "Program" &&
  variable.defs.every(
    (def) => def.type === "Variable" && def.parent?.kind === "var",
  );

/** Where each of the code's own variables is declared and read. */
function ownNameStarts(program: AstNode, isModule: boolean): Set<unknown> {
  // CommonJS runs a script inside a function, so it gets that scope here too.
  const { scopes } = analyze(
    program as unknown as Parameters<typeof analyze>[0],
    {
      ecmaVersion: 2026,
      sourceType: isModule ? "module" : "script",
      nodejsScope: !isModule,
    },
  );
  const own = scopes
    .flatMap((scope) => scope.variables)
    .filter(
      (variable) =>
        SHADOWABLE.has(variable.name) &&
        variable.defs.length > 0 &&
        (isModule || !isRuntimeVar(variable)),
    );
  return new Set(
    own
      .flatMap((variable) => [
        ...variable.identifiers,
        ...variable.references.map((reference) => reference.identifier),
      ])
      .map((identifier) => identifier.range?.[0]),
  );
}

/**
 * Renames each of the runtime's names where the code declares its own, so that
 * no check below takes the variable for the runtime's object. What the runtime
 * hands such a variable is refused where it is handed over. An identifier is
 * matched by its position, which a shorthand property's key shares.
 */
function renameDeclaredNames(program: AstNode, isModule: boolean): void {
  const own = ownNameStarts(program, isModule);
  walkAst(program, (node) => {
    if (
      node.type === "Identifier" &&
      typeof node.name === "string" &&
      SHADOWABLE.has(node.name) &&
      own.has(node.start)
    )
      node.name = `${node.name} (declared)`;
  });
}

/**
 * A root, `import.meta`, a module object or a loader used as a value (bound,
 * passed, returned, spread, stored): what is then reached through it cannot be
 * told from the syntax.
 */
function isUnreadableValue(
  node: AstNode,
  parent: AstNode | undefined,
): boolean {
  if (!parent) return false;
  if (isLoader(node)) return !isLoaderShape(node, parent);
  if (isModuleObject(node) && isCompared(parent)) return false;
  return (
    (isRoot(node) || isImportMeta(node) || isModuleObject(node)) &&
    !isReadShape(node, parent)
  );
}

const reachMessage = (file: string): string =>
  `${file} reads Bun by a computed name or uses it as a value (likewise the global object, process, import.meta and require), which the install test cannot check; read a member by its literal name`;
const computedMessage = (file: string): string =>
  `${file} loads a module by a computed name or reaches a built-in without an import (import(), require(), createRequire or getBuiltinModule with a non-literal)`;
const fetchMessage = (file: string): string =>
  `${file} uses Bun.fetch, which the install test cannot deny`;
const destructureMessage = (file: string): string =>
  `${file} takes names out of Bun by destructuring; use them as Bun.<name> so the install test can deny them`;

function literalValue(node: unknown): string | undefined {
  return isNode(node) &&
    node.type === "Literal" &&
    typeof node.value === "string"
    ? node.value
    : undefined;
}

const LOADER_MEMBERS = new Set([
  "require",
  "createRequire",
  "getBuiltinModule",
  "_load",
]);

/**
 * A member that loads a module without an import, called or not. It is judged
 * by what it is read from: the same name on any other object is an ordinary
 * property.
 */
function isLoaderMember(node: AstNode): boolean {
  const { object } = node;
  const name = propertyName(node);
  if (name === undefined || !isNode(object)) return false;
  if (name === "binding") return readsGlobal(object, new Set(["process"]));
  return (
    LOADER_MEMBERS.has(name) && !isMetaRequire(node) && carriesLoader(object)
  );
}

function builtinCall(callee: AstNode): boolean {
  return (
    callee.type === "Identifier" &&
    (callee.name === "createRequire" || callee.name === "getBuiltinModule")
  );
}

function callProblem(
  file: string,
  node: AstNode,
  allowed: ReadonlySet<string>,
): string | undefined {
  if (node.type !== "CallExpression" || !isNode(node.callee)) return undefined;
  const args = Array.isArray(node.arguments) ? node.arguments : [];
  if (isLoader(node.callee)) {
    const spec = literalValue(args[0]);
    if (spec === undefined) return computedMessage(file);
    return allowed.has(moduleName(spec))
      ? undefined
      : `${file} requires ${spec}; only these built-in modules may be loaded: ${[...allowed].join(", ")}`;
  }
  return builtinCall(node.callee) ? computedMessage(file) : undefined;
}

function memberProblem(file: string, node: AstNode): string | undefined {
  if (isBunFetch(node)) return fetchMessage(file);
  return isLoaderMember(node) ? computedMessage(file) : undefined;
}

function hubImports(specifier: string): string[] | undefined {
  const name = moduleName(specifier);
  if (name === "http") return ["createServer"];
  if (name === "dns/promises") return ["lookup"];
  if (name === "https") return ["request"];
  if (name === "tls") return ["connect"];
  if (specifier === "bun:sqlite") return ["Database", "SQLiteError"];
  return undefined;
}

function namedImportsOnly(node: AstNode, names: string[]): boolean {
  return (
    node.type === "ImportDeclaration" &&
    Array.isArray(node.specifiers) &&
    node.specifiers.length > 0 &&
    node.specifiers.every(
      (specifier) =>
        isNode(specifier) &&
        specifier.type === "ImportSpecifier" &&
        isNode(specifier.imported) &&
        typeof specifier.imported.name === "string" &&
        names.includes(specifier.imported.name),
    )
  );
}

function problemAt(
  file: string,
  node: AstNode,
  allowed: ReadonlySet<string>,
  allowHubServer: boolean,
): string | undefined {
  const specifier = literalValue(node.source);
  const names =
    allowHubServer && specifier !== undefined && hubImports(specifier);
  if (names) {
    return namedImportsOnly(node, names)
      ? undefined
      : `${file} may only import the named ${names.join(", ")} from ${specifier}`;
  }
  if (node.type === "VariableDeclarator") {
    const { id, init } = node;
    return isNode(id) &&
      id.type === "ObjectPattern" &&
      isNode(init) &&
      isBun(init)
      ? destructureMessage(file)
      : undefined;
  }
  if (node.type === "MemberExpression") return memberProblem(file, node);
  if (node.type === "ImportExpression")
    return literalValue(node.source) === undefined
      ? computedMessage(file)
      : undefined;
  return callProblem(file, node, allowed);
}

/**
 * What the artifact's code loads or reaches, read from its syntax tree rather
 * than its bytes, so a comment or a string holding a require-like example is
 * never mistaken for a load.
 */
function staticProblems(
  file: string,
  text: string,
  sourceType: "module" | "commonjs" | undefined,
  allowed: ReadonlySet<string>,
  allowHubServer: boolean,
): string[] {
  const parsed = parseSync(file, text, { range: true, sourceType });
  if (parsed.errors.length > 0 || !isNode(parsed.program))
    return [
      `${file} cannot be parsed: ${parsed.errors.map((e) => e.message).join("; ")}`,
    ];
  const problems = new Set<string>();
  renameDeclaredNames(parsed.program, parsed.program.sourceType === "module");
  walkAst(parsed.program, (node, parent) => {
    const problem = problemAt(file, node, allowed, allowHubServer);
    if (problem !== undefined) problems.add(problem);
    if (isComputedReach(node) || isUnreadableValue(node, parent))
      problems.add(reachMessage(file));
  });
  return [...problems];
}

/** The artifact's entries: regular files, directories, and every other kind (a link, a FIFO, a device). */
export function artifactEntries(dir: string): {
  files: string[];
  dirs: string[];
  other: string[];
} {
  const files: string[] = [];
  const dirs: string[] = [];
  const other: string[] = [];
  const visit = (relative: string): void => {
    for (const entry of readdirSync(join(dir, relative), {
      withFileTypes: true,
    })) {
      const name = join(relative, entry.name).replaceAll("\\", "/");
      const stat = lstatSync(join(dir, name));
      if (stat.isDirectory()) {
        dirs.push(name);
        visit(name);
      } else if (stat.isFile()) files.push(name);
      else other.push(name);
    }
  };
  visit("");
  return { files: files.sort(), dirs: dirs.sort(), other: other.sort() };
}

/** The directory a relative path sits in, and every directory above it. */
function parentDirs(path: string): string[] {
  const parts = path.split("/");
  const out: string[] = [];
  for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join("/"));
  return out;
}

/** Whether the plugin can load the specifier from its own installed files. */
function pluginImportAllowed(
  dir: string,
  files: ReadonlySet<string>,
  importer: string,
  specifier: string,
): boolean {
  if (isBuiltin(specifier)) return moduleName(specifier) !== "module";
  if (specifier === "bun:sqlite") return true;
  if (!/^\.{1,2}\//.test(specifier)) return false;
  try {
    const target = realpathSync(Bun.resolveSync(specifier, dirname(importer)));
    return files.has(relative(dir, target).split(sep).join("/"));
  } catch {
    return false;
  }
}

/** Runtime load expressions whose paths Bun's import scan cannot settle. */
function computedPluginLoads(file: string, text: string): string[] | null {
  const parsed = parseSync(file, text, { lang: "js", range: true });
  if (parsed.errors.length || !isNode(parsed.program)) return null;
  const problems = new Set<string>();
  renameDeclaredNames(parsed.program, parsed.program.sourceType === "module");
  walkAst(parsed.program, (node, parent) => {
    if (
      isUnreadableValue(node, parent) ||
      isComputedReach(node) ||
      isLoaderMember(node) ||
      (node.type === "VariableDeclarator" &&
        isNode(node.id) &&
        node.id.type === "ObjectPattern" &&
        isNode(node.init) &&
        isBun(node.init))
    )
      problems.add("it uses a runtime module loader outside the import scan");
    if (
      node.type === "ImportExpression" &&
      literalValue(node.source) === undefined
    )
      problems.add("it loads a module by a computed path");
    if (node.type !== "CallExpression" || !isNode(node.callee)) return;
    if (
      isLoader(node.callee) &&
      literalValue((node.arguments as unknown[])[0]) === undefined
    )
      problems.add("it loads a module by a computed path");
    if (builtinCall(node.callee) || isMetaRequire(node.callee))
      problems.add("it uses a runtime module loader outside the import scan");
  });
  return [...problems];
}

function pluginModuleProblems(
  dir: string,
  files: ReadonlySet<string>,
  importer: string,
  file: string,
): string[] {
  const text = readFileSync(importer, "utf8").replace(/^#!.*/, "");
  const scanner = new Bun.Transpiler({
    loader: file.endsWith("x") ? "tsx" : "ts",
  });
  try {
    const problems = computedPluginLoads(file, scanner.transformSync(text));
    if (problems === null) return ["its runtime imports could not be parsed"];
    for (const { path } of scanner.scanImports(text)) {
      if (!pluginImportAllowed(dir, files, importer, path))
        problems.push(
          `its runtime import ${path} is outside the plugin artifact`,
        );
    }
    return problems;
  } catch (error) {
    return [
      `its runtime imports could not be scanned: ${error instanceof Error ? error.message : String(error)}`,
    ];
  }
}

/**
 * The plugin's half of the installed boundary. Its relative imports must
 * resolve inside the built artifact and all other imports must be built-ins.
 * The bundled harness's half is enforced by `artifactProblems`.
 */
export function pluginArtifactImportProblems(
  artifact: string,
  written: readonly string[],
): { file: string; problem: string }[] {
  const dir = realpathSync(artifact);
  const files = new Set(written.filter((path) => path.startsWith("plugin/")));
  const problems = [];
  for (const file of files) {
    if (!/\.(?:[cm]?[jt]sx?)$/.test(file) || /\.d\.[cm]?ts$/.test(file))
      continue;
    const importer = join(dir, file);
    if (!lstatSync(importer).isFile()) {
      problems.push({
        file,
        problem: "the plugin module is not a regular file",
      });
      continue;
    }
    for (const problem of pluginModuleProblems(dir, files, importer, file))
      problems.push({ file, problem });
  }
  return problems;
}

/** What is wrong with the artifact in `dir`; empty when it is as it should be. */
export function artifactProblems(
  dir: string,
  options: ArtifactOptions = {},
): string[] {
  const expected = [...(options.expected ?? EXPECTED_FILES)].sort();
  const problems: string[] = [];
  const { files, dirs, other } = artifactEntries(dir);
  const namedDirs = new Set(expected.flatMap(parentDirs));
  const modules =
    files.some((f) => f.split("/").includes("node_modules")) ||
    dirs.some((f) => f.split("/").includes("node_modules")) ||
    other.some((f) => f.split("/").includes("node_modules"));
  if (modules) problems.push("the artifact holds a node_modules directory");
  if (other.length)
    problems.push(`entries that are not regular files: ${other.join(", ")}`);
  const unexpectedDirs = dirs.filter((d) => !namedDirs.has(d));
  if (unexpectedDirs.length)
    problems.push(`unexpected directories: ${unexpectedDirs.join(", ")}`);
  const extra = files.filter((f) => !expected.includes(f));
  const missing = expected.filter((f) => !files.includes(f));
  if (extra.length) problems.push(`unexpected files: ${extra.join(", ")}`);
  if (missing.length) problems.push(`missing files: ${missing.join(", ")}`);
  if (other.length === 0) {
    const listed = files.filter((file) => expected.includes(file));
    const manifestText = listed.includes("package.json")
      ? readFileSync(join(dir, "package.json"), "utf8")
      : "";
    const manifest = checkManifest(manifestText);
    for (const file of listed) {
      const text =
        file === "package.json"
          ? manifestText
          : readFileSync(join(dir, file), "utf8");
      problems.push(...fileProblems(file, text, options, manifest));
    }
  }
  return problems;
}

function fileProblems(
  file: string,
  text: string,
  options: ArtifactOptions,
  manifest: ReturnType<typeof checkManifest>,
): string[] {
  const problems = (options.forbiddenPaths ?? [])
    .filter((path) => path !== "" && text.includes(path))
    .map((path) => `${file} holds the checkout path ${path}`);
  if (file === "package.json") return [...problems, ...manifest.problems];
  if (!/\.(c|m)?js$/.test(file)) return problems;
  const sourceType = file.endsWith(".js") ? manifest.sourceType : undefined;
  const allowed = modulesFor(manifest.name);
  const allowHubServer =
    options.expectedPackage === "@jig/hub" && manifest.name === "@jig/hub";
  problems.push(...importProblems(file, text, allowed, allowHubServer));
  problems.push(
    ...staticProblems(file, text, sourceType, allowed, allowHubServer),
  );
  return problems;
}

function checkManifest(text: string): {
  problems: string[];
  name?: string | undefined;
  sourceType?: "module" | "commonjs" | undefined;
} {
  let manifest: unknown;
  try {
    manifest = JSON.parse(text);
  } catch {
    return { problems: ["package.json is not JSON"] };
  }
  if (!isRecord(manifest))
    return { problems: ["package.json is not an object"] };
  const problems = FORBIDDEN_FIELDS.filter((f) => f in manifest).map(
    (f) =>
      `the manifest has \`${f}\`; an installed artifact has no scripts and no dependencies`,
  );
  if (BUILD_TOOLS.test(JSON.stringify(manifest)))
    problems.push("the manifest names a build or proof tool");
  const sourceType =
    manifest.type === "module" || manifest.type === "commonjs"
      ? manifest.type
      : undefined;
  const name = typeof manifest.name === "string" ? manifest.name : undefined;
  return { problems, sourceType, name };
}

function importProblems(
  file: string,
  text: string,
  allowed: ReadonlySet<string>,
  allowHubServer: boolean,
): string[] {
  const problems: string[] = [];
  for (const entry of new Bun.Transpiler({ loader: "js" }).scanImports(
    text.replace(/^#!.*/, ""),
  )) {
    if (
      !allowed.has(moduleName(entry.path)) &&
      !(allowHubServer && hubImports(entry.path))
    )
      problems.push(
        `${file} imports ${entry.path}; only these built-in modules may be imported: ${[...allowed].join(", ")}`,
      );
    if (BUILD_TOOLS.test(entry.path))
      problems.push(`${file} imports the build or proof tool ${entry.path}`);
  }
  return problems;
}

/** What the install test learned. */
export interface InstallResult {
  problems: string[];
  /** What the program printed. */
  stdout: string;
  /** How many installed files the run compared with the list. */
  checked: number;
}

/** The environment an installed program is given: nothing inherited. */
export function installEnv(base: string, log: string): Record<string, string> {
  const dirs = {
    HOME: join(base, "home"),
    XDG_CONFIG_HOME: join(base, "home", ".config"),
    XDG_DATA_HOME: join(base, "home", ".local", "share"),
    XDG_CACHE_HOME: join(base, "home", ".cache"),
    XDG_STATE_HOME: join(base, "home", ".local", "state"),
    TMPDIR: join(base, "tmp"),
    TEMP: join(base, "tmp"),
    TMP: join(base, "tmp"),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  const system = process.env.SystemRoot;
  return {
    ...dirs,
    PATH: join(base, "empty-bin"),
    NO_COLOR: "1",
    JIG_NETWORK_DENIED_LOG: log,
    ...(system === undefined ? {} : { SystemRoot: system }),
  };
}

function entryProblems(
  entries: { other: string[]; dirs: string[] },
  namedDirs: Set<string>,
): string[] {
  const unexpected = entries.dirs.filter((d) => !namedDirs.has(d));
  return [
    ...(entries.other.length
      ? [`entries that are not regular files: ${entries.other.join(", ")}`]
      : []),
    ...(unexpected.length
      ? [`unexpected directories: ${unexpected.join(", ")}`]
      : []),
  ];
}

function networkLogProblem(log: string): string | undefined {
  return existsSync(log)
    ? `the installed program tried to reach the network or start a process: ${readFileSync(log, "utf8").trim().split("\n").join(", ")}`
    : undefined;
}

function changedFilesProblem(
  prefix: string,
  before: Record<string, string>,
): { checked: number; problem?: string } {
  const installed = artifactEntries(prefix);
  const after = snapshot(prefix, installed.files);
  const parts = [
    ...Object.keys(before)
      .filter((f) => before[f] !== after[f])
      .map((f) => `${f} was rewritten`),
    ...Object.keys(before)
      .filter((f) => !(f in after))
      .map((f) => `${f} was removed`),
    ...Object.keys(after)
      .filter((f) => !(f in before))
      .map((f) => `${f} was added`),
    ...installed.other.map((f) => `${f} is not a regular file`),
    ...installed.dirs.map((f) => `${f} is a directory`),
  ];
  const checked = installed.files.length;
  return parts.length
    ? {
        checked,
        problem: `the run changed the installed files: ${parts.join(", ")}`,
      }
    : { checked };
}

/** The installed files' digests, by relative path, to compare after the run. */
function snapshot(dir: string, files: string[]): Record<string, string> {
  return Object.fromEntries(
    files.map((file) => [
      file,
      createHash("sha256")
        .update(readFileSync(join(dir, file)))
        .digest("hex"),
    ]),
  );
}

/**
 * Install the artifact in `dir` into a fresh directory outside `checkout`
 * and run it. The run is bounded by `timeoutMs`.
 */
export function installAndRun(
  dir: string,
  checkout: string,
  options: ArtifactOptions & {
    timeoutMs?: number;
    file?: string;
    /** Arguments the program gets before the input's path. */
    args?: readonly string[];
    /** Text written beside the install, outside it, whose path is the program's last argument. */
    input?: string;
  } = {},
): InstallResult {
  const expected = [...(options.expected ?? EXPECTED_FILES)].sort();
  const namedDirs = new Set(expected.flatMap(parentDirs));
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-install-")));
  const real = realpathSync.native(checkout);
  const problems: string[] = [];
  try {
    if (base === real || base.startsWith(real + sep))
      return {
        problems: ["the install directory is inside the checkout"],
        stdout: "",
        checked: 0,
      };
    const entries = artifactEntries(dir);
    const blocked = entryProblems(entries, namedDirs);
    if (blocked.length) return { problems: blocked, stdout: "", checked: 0 };
    const prefix = join(base, "prefix");
    cpSync(dir, prefix, { recursive: true });
    const before = snapshot(prefix, entries.files);
    const log = join(base, "network-denied.log");
    const env = installEnv(base, log);
    mkdirSync(env.PATH as string, { recursive: true });
    const input = join(base, "input.json");
    if (options.input !== undefined) writeFileSync(input, options.input);
    const run = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        // A missing module is an error, never a download.
        "--no-install",
        "--preload",
        DENY_PRELOAD,
        join(prefix, options.file ?? "main.js"),
        ...(options.args ?? []),
        ...(options.input === undefined ? [] : [input]),
      ],
      {
        cwd: prefix,
        env,
        stdout: "pipe",
        stderr: "pipe",
        timeout: options.timeoutMs ?? 30_000,
        killSignal: "SIGKILL",
      },
    );
    const stdout = run.stdout.toString();
    const ended = exitProblem(
      "the installed program",
      run,
      options.timeoutMs ?? 30_000,
    );
    if (ended) problems.push(`${ended}: ${run.stderr.toString().trim()}`);
    const logged = networkLogProblem(log);
    if (logged !== undefined) problems.push(logged);
    const changed = changedFilesProblem(prefix, before);
    if (changed.problem !== undefined) problems.push(changed.problem);
    return { problems, stdout, checked: changed.checked };
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}
