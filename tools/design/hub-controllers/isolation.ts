/**
 * The skeleton, its fixtures and the stand-in are test-only: nothing under
 * `packages/` or `plugin/` may import them, so a fixture handler can never
 * become part of a program that ships.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SCANNED = ["packages", "plugin"];
const SKIPPED = new Set(["node_modules", ".git", "generated", "dist"]);
const CODE = /\.(?:[cm]?[jt]sx?)$/u;
/** An import, re-export, dynamic import or require of one of the test-only modules. */
const TEST_ONLY =
  /(?:from|import|require)\s*\(?\s*["'][^"']*tools\/design\/(?:hub-controllers|hub-contract|verify-hub-controllers|verify-hub-contract-cases)[^"']*["']/u;

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIPPED.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (CODE.test(entry.name)) yield path;
  }
}

/** Each file under `packages/` or `plugin/` that imports a test-only module. */
export function isolationIssues(root: string): {
  files: number;
  issues: string[];
} {
  let files = 0;
  const issues: string[] = [];
  for (const top of SCANNED) {
    try {
      for (const path of walk(join(root, top))) {
        files += 1;
        if (TEST_ONLY.test(readFileSync(path, "utf8")))
          issues.push(
            `${path.slice(root.length + 1)}: imports a test-only Hub controller module`,
          );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return { files, issues };
}
