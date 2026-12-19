// Shared fixtures for the cases on Jig's own catalog and files, split over
// several test files so each stays well inside the single-file time cap.
import { resolve } from "node:path";
import { repoFiles } from "../lib/files.ts";
import { fullMatrix } from "./area-validation.ts";
import { planChange, validDocument } from "./change-areas.ts";
import { fileReader } from "./test-reach.ts";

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
