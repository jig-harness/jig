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

/** What is wrong with the workers that a worker's own program starts: one level
 * is all that the check reads, so there may be none. */
export function nestedWorkerProblems(file: string, text: string): string[] {
  const { programs, problems } = workerPrograms(file, text);
  return programs.length || problems.length
    ? [
        `${file} starts a worker of its own, which the install test cannot check`,
      ]
    : [];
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

/** Where a file uses the constructor that it imports, or the runtime's own. */
function workerNames(program: AstNode): Set<unknown> {
  const { scopes } = analyze(
    program as unknown as Parameters<typeof analyze>[0],
    {
      ecmaVersion: 2026,
      sourceType: program.sourceType === "module" ? "module" : "script",
    },
  );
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
    .flatMap((variable) => variable.references);
  const runtime = scopes
    .flatMap((scope) => scope.references)
    .filter(
      ({ identifier, resolved }) => !resolved && identifier.name === "Worker",
    );
  return new Set(
    [...imported, ...runtime].map(({ identifier }) => identifier.range?.[0]),
  );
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
