import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Defect } from "../../../plugin/shared/outcome.ts";
import { planIndex } from "./checks.ts";
import { scratchRoot } from "./fixture.test-helper.ts";
import { loadIndex, refreshIndex, writeIndex } from "./index-file.ts";
import type { HubModelIndex } from "./index-types.ts";
import { runModels } from "./run.ts";
import {
  type RuleShardSpec,
  shardSelection,
} from "./run-rules-shards.test-helper.ts";
import { javaMajor } from "./server.ts";

const roots: string[] = [];

/** Remove the scratch roots a test made; register it with `afterEach`. */
export function cleanup(): void {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
}

export function fresh(): string {
  const root = scratchRoot();
  roots.push(root);
  return root;
}

/** Re-record the model digests after a deliberate edit, as a reviewer would. */
export function rerecord(root: string): void {
  const index = loadIndex(root).index;
  if (index === undefined) throw new Defect("index");
  writeIndex(root, refreshIndex(root, index, new Map()).index);
}

export async function run(
  root: string,
  rules: readonly string[],
  customIndex?: HubModelIndex,
) {
  const index = customIndex ?? loadIndex(root).index;
  if (index === undefined) throw new Defect("index");
  return await runModels({
    root,
    index,
    env: process.env,
    outDir: ".context/hub-models",
    rules: new Set(rules),
    jobs: 4,
    selection: { mode: "named", rules: [...rules], reason: "test" },
  });
}

const java = await javaMajor(process.env);

/** Whether this is a CI run. The gate set's test legs run the whole suite on
    CI, so the real model runs would download the evaluator there beside the
    formal proofs job that already does; they stay in that job. */
const ci = process.env.CI === "1" || process.env.CI === "true";

/** Whether the real model runs can happen here. On CI they run only when
    `JIG_REQUIRE_APALACHE=1`, which the formal proofs job sets; locally they
    run wherever Java 21 is installed. A missing Java 21 fails the file when
    `JIG_REQUIRE_APALACHE=1`, and skips it otherwise. */
const required = process.env.JIG_REQUIRE_APALACHE === "1";
export const haveJava = (required || !ci) && (java.major ?? 0) >= 21;
if (!haveJava && required)
  test("Java 21 is available for the model checks", () => {
    throw new Defect(
      `the model checks need Java 21 and found none (${java.problem ?? java.major}); JIG_REQUIRE_APALACHE=1 makes a missing tool fail instead of skipping`,
    );
  });

async function expectShardPass(spec: RuleShardSpec): Promise<void> {
  const root = fresh();
  const index = loadIndex(root).index;
  if (index === undefined) throw new Defect("index");
  const { index: shardIndex, ids } = shardSelection(index, spec);
  const expectedChecks = planIndex(shardIndex, new Set(ids));
  expect(ids.length).toBeGreaterThan(0);
  expect(expectedChecks.length).toBeGreaterThan(0);
  const outcome = await run(root, ids, shardIndex);
  expect(outcome.couldNotRun).toBeUndefined();
  const record = outcome.record;
  expect(
    record?.failed,
    JSON.stringify(record?.checks.filter((c) => c.outcome === "fail")),
  ).toBe(0);
  expect(record?.passed).toBe(expectedChecks.length);
  expect(record?.passed).toBeGreaterThan(ids.length * 3);
  expect(
    record?.models.map((m) => m.rule).sort((a, b) => a.localeCompare(b)),
  ).toEqual([...ids].sort((a, b) => a.localeCompare(b)));
  expect(record?.tools.quint).toBe(index.tools.quint);
  const written = JSON.parse(
    readFileSync(join(root, ".context/hub-models/run-record.json"), "utf8"),
  );
  expect(written.checks.length).toBe(record?.checks.length);
  for (const check of record?.checks ?? [])
    if (check.expect === "violation") {
      expect(check.trace).toBeDefined();
      expect(existsSync(join(root, check.trace ?? ""))).toBe(true);
    }
}

/** The rules at positions `from` up to `to` of the index run for real: each
    gives its expected answer, and the run is recorded. The last slice is
    open-ended (`to` is infinite), so a rule added to the index is run too. */
export async function expectRulesPass(from: number, to: number): Promise<void> {
  await expectShardPass({ file: "", kind: "range", from, to });
}

/** One partition of a large rule (and optionally all rules after it) runs for
    real: every planned check in the partition gives its expected answer and
    the run is recorded. */
export async function expectRulePartPass(
  ruleIndex: number,
  part: number,
  parts: number,
  includeTail = false,
): Promise<void> {
  await expectShardPass({
    file: "",
    kind: "part",
    ruleIndex,
    part,
    parts,
    includeTail,
  });
}
