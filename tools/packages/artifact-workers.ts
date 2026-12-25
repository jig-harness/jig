// Scope: the programs that a built file holds as text for its worker threads.
import { analyze } from "eslint-scope";
import { parseSync } from "oxc-parser";
import { isRecord } from "../../lib/record.ts";
import {
  type AstNode,
  isNode,
  literalValue,
  propertyName,
  walkAst,
} from "./artifact-tree.ts";

const startMessage = (file: string): string =>
  `${file} starts a worker from something else than the text of its program, or uses Worker other than in \`new Worker(<text>, { eval: true })\`, which the install test cannot check`;

/**
 * The programs that a file starts as workers, and what cannot be read of them.
 * A worker is known by where its constructor comes from, never by its name: a
 * file may only import it by name from worker_threads and call it with `new`.
 */
export function workerPrograms(
  file: string,
  text: string,
): { programs: string[]; problems: string[] } {
  const { program } = parseSync(file, text, { range: true });
  const programs: string[] = [];
  let unreadable = false;
  if (!isNode(program)) return { programs, problems: [] };
  const constructors = workerNames(program);
  walkAst(program, (node, parent) => {
    if (reachesThreads(node) || propertyName(node) === "Worker")
      unreadable = true;
    if (!constructors.has(node.start) || node.type !== "Identifier") return;
    const started =
      parent?.type === "NewExpression" && parent.callee === node
        ? programOf(parent.arguments)
        : undefined;
    if (started === undefined) unreadable = true;
    else programs.push(started);
  });
  return { programs, problems: unreadable ? [startMessage(file)] : [] };
}

/**
 * What a worker's own program does beyond what this check can read. No install
 * test runs it with the network denied, so it may use only what is listed here:
 * nothing in the list turns text into code or reads a member by its name.
 */
export function workerProgramProblems(file: string, text: string): string[] {
  const { program } = parseSync(file, text, { range: true });
  if (!isNode(program)) return [];
  const { programs, problems: unread } = workerPrograms(file, text);
  const problems: string[] = [];
  if (programs.length || unread.length)
    problems.push(
      `${file} starts a worker of its own, which the install test cannot check`,
    );
  // As a module it is strict, so no function in it is handed the global object.
  if (
    !Array.isArray(program.body) ||
    !program.body.some(
      (node: unknown) => isNode(node) && node.type === "ImportDeclaration",
    )
  )
    problems.push(`${file} imports nothing, so it may not run as a module`);
  const globals = globalStarts(scopesOf(program));
  const beyond = new Set<string>();
  walkAst(program, (node, parent) => {
    const found = globals.has(node.start)
      ? globalBeyond(node, parent)
      : reachBeyond(node);
    if (found !== undefined) beyond.add(found);
  });
  if (beyond.size)
    problems.push(
      `${file} uses more than the install test can check in a worker's program: ${[...beyond].join(", ")}`,
    );
  return problems;
}

/** The runtime's names that a worker's program may use, and the only members it
 * may read of the others. */
const WORKER_GLOBALS = new Set([
  "BigInt",
  "Error",
  "Number",
  "String",
  "URL",
  "decodeURIComponent",
  "undefined",
  "Array.isArray",
  "Atomics.add",
  "Atomics.notify",
  "Bun.SQL",
  "Math.ceil",
  "Math.max",
  "Number.isInteger",
  "Object.entries",
  "Object.freeze",
  "Object.fromEntries",
  "URL.canParse",
]);

/** The name of a global that is not in the list. */
function globalBeyond(
  node: AstNode,
  parent: AstNode | undefined,
): string | undefined {
  if (node.type !== "Identifier") return undefined;
  const name =
    parent?.type === "MemberExpression" && parent.object === node
      ? `${String(node.name)}.${propertyName(parent) ?? "?"}`
      : String(node.name);
  return WORKER_GLOBALS.has(name) ? undefined : name;
}

/** What else can load a module, or reach a function's constructor. */
function reachBeyond(node: AstNode): string | undefined {
  if (node.type === "ImportDeclaration")
    return isThreads(node.source)
      ? undefined
      : `an import of ${literalValue(node.source)}`;
  if (node.type === "ImportExpression" || node.type === "MetaProperty")
    return "import() or import.meta";
  if (node.type === "MemberExpression") return memberBeyond(node);
  if (node.type !== "ObjectPattern" || !Array.isArray(node.properties))
    return undefined;
  return node.properties.some(takesConstructor)
    ? "constructor or a computed name in a destructuring"
    : undefined;
}

function memberBeyond(node: AstNode): string | undefined {
  if (!node.computed)
    return propertyName(node) === "constructor" ? "constructor" : undefined;
  return isNode(node.property) && typeof node.property.value === "number"
    ? undefined
    : "a member read by a computed name";
}

function takesConstructor(property: unknown): boolean {
  if (!isNode(property)) return false;
  if (property.computed) return true;
  const { key } = property;
  return isNode(key) && (key.name ?? key.value) === "constructor";
}

const isThreads = (node: unknown): boolean =>
  /^(?:node:)?worker_threads$/.test(literalValue(node) ?? "");

const importedName = (specifier: AstNode): unknown =>
  isNode(specifier.imported)
    ? (specifier.imported.name ?? specifier.imported.value)
    : undefined;

/** Whether the node takes worker_threads in a way that hides what is used of it. */
function reachesThreads(node: AstNode): boolean {
  if (node.type === "ImportDeclaration")
    return (
      isThreads(node.source) &&
      Array.isArray(node.specifiers) &&
      node.specifiers.some(
        (specifier) =>
          !isNode(specifier) ||
          specifier.type !== "ImportSpecifier" ||
          importedName(specifier) === "default",
      )
    );
  if (node.type === "CallExpression")
    return Array.isArray(node.arguments) && node.arguments.some(isThreads);
  return isThreads(node.source);
}

const scopesOf = (program: AstNode) =>
  analyze(program as unknown as Parameters<typeof analyze>[0], {
    ecmaVersion: 2026,
    sourceType: program.sourceType === "module" ? "module" : "script",
  }).scopes;

/** Where a program uses a name that it does not declare. */
const globalStarts = (
  scopes: ReturnType<typeof scopesOf>,
  name?: string,
): Set<unknown> =>
  new Set(
    scopes
      .flatMap((scope) => scope.references)
      .filter(
        ({ identifier, resolved }) =>
          !resolved && (name === undefined || identifier.name === name),
      )
      .map(({ identifier }) => identifier.range?.[0]),
  );

/** Where a file uses the constructor that it imports, or the runtime's own. */
function workerNames(program: AstNode): Set<unknown> {
  const scopes = scopesOf(program);
  const imported = scopes
    .flatMap((scope) => scope.variables)
    .filter((variable) =>
      variable.defs.some(
        (def) =>
          def.type === "ImportBinding" &&
          isThreads(def.parent.source) &&
          importedName(def.node as unknown as AstNode) === "Worker",
      ),
    )
    .flatMap((variable) => variable.references)
    .map(({ identifier }) => identifier.range?.[0]);
  return new Set([...imported, ...globalStarts(scopes, "Worker")]);
}

function programOf(given: unknown): string | undefined {
  const [source, options, ...more] = Array.isArray(given) ? given : [];
  return !more.length && isTextProgram(options) ? textOf(source) : undefined;
}

/** What a worker may be given beside its program: no other option can name code. */
const OPTIONS = ["eval", "workerData", "transferList"];

/** Whether a worker's options say, in the one way that can be read, that its
 * source is the program itself. */
function isTextProgram(options: unknown): boolean {
  if (!isNode(options) || !Array.isArray(options.properties)) return false;
  const given = options.properties.map((option: unknown) =>
    isNode(option) && !option.computed && isNode(option.key)
      ? { name: option.key.name ?? option.key.value, value: option.value }
      : undefined,
  );
  const evals = given.filter((option) => option?.name === "eval");
  const [only] = evals;
  return (
    given.every((option) => OPTIONS.includes(String(option?.name))) &&
    evals.length === 1 &&
    isNode(only?.value) &&
    only.value.value === true
  );
}

/** A string, or a template without a value in it. */
function textOf(node: unknown): string | undefined {
  if (!isNode(node) || node.type !== "TemplateLiteral")
    return literalValue(node);
  const { quasis } = node;
  const [only, ...more] = Array.isArray(quasis) ? quasis : [];
  const value: unknown = isNode(only) && !more.length ? only.value : undefined;
  return isRecord(value) && typeof value.cooked === "string"
    ? value.cooked
    : undefined;
}
