/**
 * The skeleton, its fixtures and the stand-in are test-only: nothing under
 * `packages/` or `plugin/` may import them, so a fixture handler can never
 * become part of a program that ships.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SCANNED = ["packages", "plugin"];
const SKIPPED = new Set(["node_modules", ".git", "generated", "dist"]);
const CODE = /\.(?:[cm]?[jt]sx?)$/u;
/** An import, re-export, dynamic import or require of one of the test-only modules; a backtick counts only inside a call, since comments quote paths with it. */
const TEST_ONLY =
  /(?:(?:from|import|require)\s*\(?\s*["']|(?:import|require)\s*\(\s*`)[^"'`]*tools\/design\/(?:hub-controllers|hub-contract|verify-hub-controllers|verify-hub-contract-cases)[^"'`]*["'`]/u;

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIPPED.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (CODE.test(entry.name)) yield path;
  }
}

/**
 * Each file under `packages/` or `plugin/` that imports a test-only module.
 * A directory that is not there is an issue: nothing under it was checked.
 */
export function isolationIssues(root: string): {
  files: number;
  issues: string[];
} {
  let files = 0;
  const issues: string[] = [];
  for (const top of SCANNED) {
    if (!existsSync(join(root, top))) {
      issues.push(`${top}/: not found, so its imports were not checked`);
      continue;
    }
    for (const path of walk(join(root, top))) {
      files += 1;
      if (TEST_ONLY.test(readFileSync(path, "utf8")))
        issues.push(
          `${path.slice(root.length + 1)}: imports a test-only Hub controller module`,
        );
    }
  }
  return { files, issues };
}
