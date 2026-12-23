// Shared fixtures for the cases on Jig's own catalog and files, split over
// several test files so each stays well inside the single-file time cap.
import { posix, resolve } from "node:path";
import { repoFiles } from "../lib/files.ts";
import { fullMatrix } from "./area-validation.ts";
import { planChange, validDocument } from "./change-areas.ts";
import { fileReader, type ReadFile, TEST_FILE } from "./test-reach.ts";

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

/** The paths and names `text` spells, without leading `./`, `../` or `/`. */
const spelledIn = (text: string) =>
  new Set(
    (
      text
        .replace(/\b(?:import|export)\s+type\b[^;"']*["'][^"']*["']/g, "")
        .match(/[\w./-]+/g) ?? []
    ).map((path) => path.replace(/^(?:\.{0,2}\/)+|[./]+$/g, "")),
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
    const loader = ext as Bun.JavaScriptLoader;
    for (const { path } of new Bun.Transpiler({ loader }).scanImports(text)) {
      const imported = posix.join(posix.dirname(file), path);
      if (path.startsWith(".") && known.has(imported)) reached.add(imported);
    }
    if (!TEST_FILE.test(file) && !/\/(?:__tests__|test-helpers)\//.test(file))
      continue;
    const spelled = spelledIn(text);
    for (const path of spelled)
      for (const named of byName.get(posix.basename(path)) ?? [])
        if (!TEST_FILE.test(named) && names(file, spelled, named))
          reached.add(named);
  }
  return false;
}
