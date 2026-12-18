// Scope: reading the nightly run's per-invocation result files written by
// scripts/test.ts (scripts/selection-audit/records.ts reads them too). Kept
// free of the report's GitHub and tracker imports so every test run does not
// load them.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../lib/record.ts";
import { PLATFORMS } from "./baseline.ts";
import type { NightlyResult, StaleEntry } from "./classify.ts";
import type { TestId } from "./baseline.ts";

const isTest = (value: unknown): value is TestId =>
  isRecord(value) &&
  typeof value.file === "string" &&
  typeof value.name === "string";

const isStale = (value: unknown): value is StaleEntry =>
  isTest(value) && typeof (value as Partial<StaleEntry>).issue === "string";

const VERDICTS = ["passed", "known", "new", "unexplained"];

const isTests = (value: unknown, each: (item: unknown) => boolean) =>
  Array.isArray(value) && value.every(each);

/** Whether a result's lists of tests are each well formed. */
const listsTests = (value: Record<string, unknown>) =>
  isTests(value.newFailures, isTest) &&
  isTests(value.knownFailures, isTest) &&
  isTests(value.stale, isStale);

function isResult(value: unknown): value is NightlyResult {
  if (!isRecord(value)) return false;
  const named = typeof value.job === "string";
  const where = (PLATFORMS as readonly string[]).includes(
    String(value.platform),
  );
  const ended =
    Number.isInteger(value.status) && VERDICTS.includes(String(value.verdict));
  const said = value.detail === undefined || typeof value.detail === "string";
  return named && where && ended && said && listsTests(value);
}

/** Every result file in `dir`; one that cannot be read is named in `unreadable`. */
export function readResults(dir: string): {
  results: NightlyResult[];
  unreadable: string[];
} {
  const results: NightlyResult[] = [];
  const unreadable: string[] = [];
  if (!existsSync(dir)) return { results, unreadable };
  for (const name of readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .sort()) {
    try {
      const value: unknown = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (isResult(value)) results.push(value);
      else unreadable.push(name);
    } catch {
      unreadable.push(name);
    }
  }
  return { results, unreadable };
}
