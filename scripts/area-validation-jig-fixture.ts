// Shared fixtures for the cases on Jig's own catalog and files, split over
// several test files so each stays well inside the single-file time cap.
import { posix, resolve } from "node:path";
import { parseSync, type Statement } from "oxc-parser";
import { repoFiles } from "../lib/files.ts";
import { fullMatrix, TEST_PATH } from "./area-validation.ts";
import { planChange, validDocument } from "./change-areas.ts";
import {
  fileReader,
  type ReadFile,
  runnableTests,
  TEST_FILE,
  testConfig,
} from "./test-reach.ts";

export const root = resolve(import.meta.dir, "..");
export const testsOf = (matrix: ReturnType<typeof fullMatrix>) =>
  matrix.include.filter((leg) => leg.part === "tests");

export const jig = validDocument(root);
export const tracked = repoFiles(root);
const rawReader = fileReader(root);
const textCache = new Map<string, string>();
export const cachedReader = (file: string): string => {
  const hit = textCache.get(file);
  if (hit !== undefined) return hit;
  const text = rawReader(file);
  textCache.set(file, text);
  return text;
};
export const planOf = (...files: string[]) =>
  planChange(files, jig, tracked, cachedReader);
export const testLegs = (...files: string[]) =>
  testsOf(planOf(...files).matrix);
export const wholeSuite = testsOf(fullMatrix());

// Built in parts so no test file names these paths and adds itself to their reach.
export const pkgFile = (name: string, rel: string) =>
  `${"packages"}/${name}/${rel}`;

const inPackages = (file: string) => file.startsWith("packages/");

/** Whether every one of a declaration's specifiers, at least one, is a type. */
const allTypes = (kinds: (string | null | undefined)[]) =>
  kinds.length > 0 && kinds.every((kind) => kind === "type");

/** Whether `statement` imports or re-exports types alone, so it loads nothing. */
function isTypeOnly(statement: Statement): boolean {
  switch (statement.type) {
    case "ImportDeclaration":
      return (
        statement.importKind === "type" ||
        allTypes(
          statement.specifiers.map((named) =>
            named.type === "ImportSpecifier" ? named.importKind : "value",
          ),
        )
      );
    case "TSImportEqualsDeclaration":
      return statement.importKind === "type";
    case "ExportAllDeclaration":
      return statement.exportKind === "type";
    case "ExportNamedDeclaration": {
      const { declaration, source, specifiers } = statement;
      if (declaration?.type === "TSTypeAliasDeclaration")
        return declaration.typeAnnotation.type === "TSImportType";
      if (declaration?.type === "TSImportEqualsDeclaration")
        return declaration.importKind === "type";
      return (
        source !== null &&
        (statement.exportKind === "type" ||
          allTypes(specifiers.map((named) => named.exportKind)))
      );
    }
    default:
      return false;
  }
}

/**
 * `text` without its type-only declarations. It asks a parser other than the
 * one the production walk asks, so a mistake there does not repeat here. Code
 * inside a string is not parsed, so the paths it spells all count.
 */
function withoutTypes(file: string, text: string): string {
  const { program } = parseSync(file, text);
  return program.body
    .filter(isTypeOnly)
    .reduceRight(
      (kept, { start, end }) => kept.slice(0, start) + kept.slice(end),
      text,
    );
}

/** The paths and names `text` spells, without leading `./`, `../` or `/`. */
const spelledIn = (text: string) =>
  new Set(
    (text.match(/[\w./-]+/g) ?? []).map((path) =>
      path.replace(/^(?:\.{0,2}\/)+|[./]+$/g, ""),
    ),
  );

/**
 * Whether the paths `by` spells name `file`: its bare name or a path ending
 * in it on one side of the `packages/` boundary, and across the boundary its
 * whole path or that path split into a directory and the rest.
 */
function names(by: string, spelled: Set<string>, file: string): boolean {
  if (spelled.has(file)) return true;
  const crosses = inPackages(by) !== inPackages(file);
  const steps = file.split("/");
  return steps.slice(1).some((_, i) => {
    const dir = steps.slice(0, i + 1).join("/");
    const rest = steps.slice(i + 1).join("/");
    return (
      spelled.has(rest) && (!crosses || (dir.includes("/") && spelled.has(dir)))
    );
  });
}

/**
 * Whether `test` leads to `target` through what it imports and, from test code,
 * the code files it names. It walks forward from the test and shares only the
 * test-file name pattern with the walk in test-reach.ts, so it can check what
 * that walk selects.
 * An import it cannot resolve gives no edge.
 */
export function leadsTo(
  test: string,
  target: string,
  files: string[],
  read: ReadFile,
): boolean {
  const byName = Map.groupBy(files, (file) => posix.basename(file));
  const known = new Set(files);
  const reached = new Set([test]);
  for (const file of reached) {
    if (file === target) return true;
    const ext = /(?<!\.d)\.[cm]?([jt]sx?)$/.exec(file)?.[1];
    if (ext === undefined) continue;
    const text = read(file).replace(/^#!/, "//");
    for (const imported of importedFiles(file, text, ext, known))
      reached.add(imported);
    for (const named of namedFiles(file, text, byName)) reached.add(named);
  }
  return false;
}

/** What a relative specifier may leave out, in the order resolution tries them. */
const IMPLIED = [
  ".ts",
  ".tsx",
  ".mts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  "/index.ts",
  "/index.tsx",
  "/index.js",
];

/**
 * The known file a relative `specifier` in `from` resolves to. It ignores a
 * query or fragment suffix and accepts the forms the production walk supports:
 * an extensionless path, a directory index, and a `.js` name for a TypeScript
 * source. This resolver lives here so the verifier checks the walk instead of
 * sharing its resolver.
 */
function resolveImported(
  from: string,
  specifier: string,
  known: ReadonlySet<string>,
): string | undefined {
  const target = posix.normalize(
    posix.join(posix.dirname(from), specifier.replace(/[?#].*$/s, "")),
  );
  const candidates = [target, ...IMPLIED.map((suffix) => `${target}${suffix}`)];
  const compiled = target.replace(/\.[cm]?jsx?$/, "");
  if (compiled !== target) candidates.push(`${compiled}.ts`, `${compiled}.tsx`);
  return candidates.find((candidate) => known.has(candidate));
}

/** The known files `file` imports by a relative specifier. */
function importedFiles(
  file: string,
  text: string,
  ext: string,
  known: ReadonlySet<string>,
): string[] {
  const loader = ext as Bun.JavaScriptLoader;
  return new Bun.Transpiler({ loader })
    .scanImports(text)
    .filter(({ path }) => path.startsWith("."))
    .flatMap(({ path }) => resolveImported(file, path, known) ?? []);
}

/** The code files test code in `file` names; none for other code. */
function namedFiles(
  file: string,
  text: string,
  byName: Map<string, string[]>,
): string[] {
  if (!TEST_FILE.test(file) && !/\/(?:__tests__|test-helpers)\//.test(file))
    return [];
  const spelled = spelledIn(withoutTypes(file, text));
  return [...spelled].flatMap((path) =>
    (byName.get(posix.basename(path)) ?? []).filter(
      (named) => !TEST_FILE.test(named) && names(file, spelled, named),
    ),
  );
}

/**
 * What is wrong with the paths on a leg for a change to `file`: the gate
 * runner must accept each as written, and each test file among them must be run
 * by the root suite and must lead to `file`. A path the root suite ignores
 * (such as a package replay) is wrong even when it imports the change. When the
 * run configuration cannot be read, what the suite runs is unknown, which is
 * itself a problem.
 */
export function legPathProblems(
  file: string,
  paths: string[],
  files: string[] = tracked,
  read: ReadFile = cachedReader,
): string[] {
  if (testConfig(new Set(files), read) === undefined)
    return ["what the root suite runs is unknown: bunfig.toml is unreadable"];
  const runnable = new Set(runnableTests(files, read));
  return paths
    .filter((token) => !token.endsWith("/") || !TEST_PATH.test(token))
    .flatMap((token) => {
      if (!TEST_PATH.test(token))
        return [`${token} is not a path the gate runner accepts`];
      const path = token.slice("./".length);
      if (!runnable.has(path)) return [`${path} is not run by the root suite`];
      if (!leadsTo(path, file, files, read))
        return [`${path} does not lead to ${file}`];
      return [];
    });
}
