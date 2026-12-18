// Checks the hosted Hub's bounded protocol models.
//
//   bun tools/formal/check-hub-models.ts            index checks, then every model
//   bun tools/formal/check-hub-models.ts --index    index checks only (no Java)
//   bun tools/formal/check-hub-models.ts --rule access --rule decisions
//   bun tools/formal/check-hub-models.ts --base origin/hub-1.0   only affected rules
//   bun tools/formal/check-hub-models.ts --write [--unchanged OP-ID-04="why"]
//
// Exit 0: the index is complete and every check gave its expected answer.
// Exit 1: a missing mapping, a stale reference, a moved or removed model or
// operation, a timeout, an inconclusive run, a missed seeded fault.
// Exit 2: the checker could not run (no Java 21, no Quint or Apalache).
import { join, resolve } from "node:path";
import { cli, strictOptions } from "../../lib/cli.ts";
import { couldNotCheck, reportFindings } from "../../lib/findings.ts";
import {
  loadIndex,
  refreshIndex,
  writeIndex,
} from "./hub-models/index-file.ts";
import type { CheckResult } from "./hub-models/checks.ts";
import { DEFAULT_OUT, runModels } from "./hub-models/run.ts";
import { affectedRules, type Selection } from "./hub-models/selection.ts";
import { staticFindings } from "./hub-models/static-check.ts";

const RULE = "hub-models";

/** An option the caller got wrong: reported with the usage line, exit 2. */
class UsageError extends Error {}

const USAGE =
  "usage: check-hub-models.ts [--index] [--write] [--unchanged ID=reason]... [--rule ID]... [--base REF] [--out DIR] [--jobs N] [root]";

function parseOptions(argv: string[]) {
  const { values, positionals } = strictOptions(
    {
      args: argv,
      allowPositionals: true,
      options: {
        index: { type: "boolean" },
        write: { type: "boolean" },
        unchanged: { type: "string", multiple: true },
        rule: { type: "string", multiple: true },
        base: { type: "string" },
        out: { type: "string" },
        jobs: { type: "string" },
      },
    },
    USAGE,
  );
  const unchanged = new Map<string, string>();
  for (const pair of values.unchanged ?? []) {
    const at = pair.indexOf("=");
    if (at < 1 || at === pair.length - 1)
      throw new UsageError(`--unchanged needs ID=reason\n${USAGE}`);
    unchanged.set(pair.slice(0, at), pair.slice(at + 1));
  }
  const jobs = Number(values.jobs ?? "4");
  if (!Number.isInteger(jobs) || jobs < 1)
    throw new UsageError(`--jobs needs a positive integer\n${USAGE}`);
  return { values, root: resolve(positionals[0] ?? "."), unchanged, jobs };
}

function printResult(result: CheckResult): void {
  const mark = result.outcome === "pass" ? "ok  " : "FAIL";
  console.log(
    `${mark} ${result.rule}/${result.id} (${result.ms} ms): ${result.reason}`,
  );
  if (result.outcome === "fail") {
    console.log(`     reproduce: ${result.reproduce}`);
    if (result.trace !== undefined) console.log(`     trace: ${result.trace}`);
  }
}

function writeMode(
  root: string,
  unchanged: ReadonlyMap<string, string>,
): number {
  const loaded = loadIndex(root);
  if (loaded.index === undefined)
    return couldNotCheck(RULE, loaded.problems.join("; "));
  const refreshed = refreshIndex(root, loaded.index, unchanged);
  if (refreshed.refusals.length > 0) {
    for (const refusal of refreshed.refusals)
      console.error(`${RULE}: ${refusal}`);
    return 1;
  }
  writeIndex(root, refreshed.index);
  console.log(`${RULE}: refreshed digests in formal/hub/index.json`);
  return 0;
}

function selectionFor(
  root: string,
  index: NonNullable<ReturnType<typeof loadIndex>["index"]>,
  options: ReturnType<typeof parseOptions>,
): Selection | string {
  const named = options.values.rule ?? [];
  if (named.length > 0) {
    const known = new Set(index.rules.map((r) => r.id));
    const unknown = named.filter((id) => !known.has(id));
    if (unknown.length > 0) return `unknown rule: ${unknown.join(", ")}`;
    return {
      mode: "named",
      rules: new Set(named),
      reason: "rules named on the command line",
    };
  }
  if (options.values.base !== undefined)
    return affectedRules(root, index, options.values.base);
  return { mode: "all", rules: undefined, reason: "every rule" };
}

async function checkModels(
  options: ReturnType<typeof parseOptions>,
): Promise<number> {
  const { root } = options;
  const loaded = loadIndex(root);
  if (loaded.index === undefined) {
    for (const problem of loaded.problems) console.error(`${RULE}: ${problem}`);
    return 1;
  }
  const findings = staticFindings(root, loaded.index);
  reportFindings(findings);
  if (findings.length > 0) return 1;
  console.log(
    `${RULE}: index complete (${loaded.index.rules.length} rules, ${loaded.index.operations.length} operations)`,
  );
  if (options.values.index === true) return 0;
  const selection = selectionFor(root, loaded.index, options);
  if (typeof selection === "string") return couldNotCheck(RULE, selection);
  const outcome = await runModels({
    root,
    index: loaded.index,
    env: process.env,
    outDir: options.values.out ?? DEFAULT_OUT,
    jobs: options.jobs,
    ...(selection.rules === undefined ? {} : { rules: selection.rules }),
    selection: {
      mode: selection.mode,
      rules:
        selection.rules === undefined
          ? loaded.index.rules.map((r) => r.id)
          : [...selection.rules],
      reason: selection.reason,
    },
  });
  if (outcome.record === undefined)
    return couldNotCheck(
      RULE,
      outcome.couldNotRun ?? "the checker could not run",
    );
  for (const result of outcome.record.checks) printResult(result);
  const { record } = outcome;
  console.log(
    `${RULE}: ${record.passed} passed, ${record.failed} failed in ${record.wallMs} ms (${record.selection.mode}: ${record.selection.reason}); ` +
      `first failure ${record.firstFailureMs ?? "none"} ms; slowest ${record.slowest?.check ?? "none"} ${record.slowest?.ms ?? 0} ms; record ${join(options.values.out ?? DEFAULT_OUT, "run-record.json")}`,
  );
  return record.failed === 0 ? 0 : 1;
}

export async function main(argv: string[]): Promise<number> {
  const options = parseOptions(argv);
  if (options.values.write === true)
    return writeMode(options.root, options.unchanged);
  return await checkModels(options);
}

if (import.meta.main) cli(() => main(process.argv.slice(2)));
