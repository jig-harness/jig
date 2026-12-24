// Scope: Jig's own derived files, each declared once as a `generated:` entry
// of the area that owns it in the change-area catalog
// (.config/change-areas.yaml, module M3), run through M2's generic runner
// from the repository root: every declared check runs whatever the earlier
// ones did, and a stale output names its regenerate command. The runner
// also checks the declarations (each output a file declared once and
// matched by its area's paths, each source glob matching a repository
// file). Exit 1 when a check finds a stale output or a declaration does not
// hold, 2 when the catalog cannot be read, declares no generated file, or a
// check cannot start or decide.
//
// The gate runner may leave out the checks the base's scope planner found
// unaffected (scripts/gates-scope.ts), and in CI runs every other check
// under the read audit (scripts/trace-reads.ts): a check that reads a file
// outside its input model is a finding, so the model the planner skips by
// stays true. Run alone, this script runs every check and audits none.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { runShell } from "../lib/bounded-shell.ts";
import { cli } from "../lib/cli.ts";
import { type Finding, reportFindings } from "../lib/findings.ts";
import { load as loadYaml } from "../lib/vendor/js-yaml.mjs";
import {
  main as runGeneratedChecks,
  parseInventory,
} from "../modules/M2-generated-artifact-freshness/reference/inventory/run-generated-checks.ts";
import { CATALOG } from "./change-areas.ts";
import { ALWAYS_RUN, GIT_READ_MODELS } from "./gates-scope.ts";
import { byCheck, checkInputs, workingTree } from "./scope-inputs.ts";
import {
  auditTraceFile,
  auditWithRetries,
  MAX_TRACE_BYTES,
  rootExit,
  type TracedCommand,
  tracedCommand,
  type Violation,
} from "./trace-reads.ts";

export interface GeneratedCheckOptions {
  /** Shared concurrency slot limiter (e.g. from scripts/gates-runner.ts). */
  withSlot?: (<T>(fn: () => Promise<T>) => Promise<T>) | undefined;
  maxConcurrency?: number | undefined;
  /** Checks to leave out, by command: their inputs did not change. */
  skip?: ReadonlySet<string> | undefined;
  /** Run every check outside `ALWAYS_RUN` under the read audit. */
  trace?: boolean | undefined;
}

const RULE = "generated-inputs";
/** At most this many paths per check are listed; the count names the rest. */
const SHOWN = 20;

/**
 * Runs `run` again under the bounded runner the original used (its deadline,
 * its process-tree cleanup) and says why the repeat cannot stand in for the
 * first run, if it cannot: it timed out, was killed or left processes
 * running, was cut off or could not start, left a trace over the `maxBytes`
 * the audit reads (not read for its end), or ended with a different exit
 * than the first run's trace shows. `env` is the environment the first run
 * had, when it was not the inherited one.
 */
export async function repeatTraced(
  run: TracedCommand<string | string[]>,
  root: string,
  before: number | undefined,
  exitNow: () => number | undefined,
  maxBytes = MAX_TRACE_BYTES,
  env?: Record<string, string | undefined>,
): Promise<string | undefined> {
  if (before === undefined) return "has no first run whose end the trace shows";
  let result: Awaited<ReturnType<typeof runShell>>;
  try {
    result = await runShell(run.command, { cwd: root, env });
  } catch (error) {
    return `could not start (${error instanceof Error ? error.message : String(error)})`;
  }
  if (result.timedOut) return "timed out";
  if (result.cannotParse) return "could not be parsed by the shell";
  if (result.incomplete) return "had its output cut off before it ended";
  // The runner reports -1 for a command it killed or whose process tree it
  // could not clean up, even when the first process ended with its own code.
  if (result.exitCode === -1) return "was killed or left processes running";
  const size = statSync(run.trace).size;
  if (size > maxBytes)
    return `left a trace of ${size} bytes, over the ${maxBytes} the audit reads`;
  const after = exitNow();
  if (after === undefined) return "left a trace that does not show it ending";
  if (after !== before) return `exited ${after}, not the first run's ${before}`;
  return undefined;
}

/**
 * `audit()`'s violations for the traced run `run`, which is repeated while a
 * lost call is all that is wrong (`auditWithRetries`). A repeat stands in for
 * the first run only when it ends as the first run's trace shows it ending
 * (`repeatTraced`), in `env` when the first run had its own; that exit is
 * read before a repeat overwrites the trace.
 */
export function auditTracedRun(
  run: TracedCommand<string | string[]>,
  root: string,
  audit: () => Violation[],
  maxBytes = MAX_TRACE_BYTES,
  env?: Record<string, string | undefined>,
): Promise<Violation[]> {
  const exitNow = () => rootExit(readFileSync(run.trace, "utf8"));
  let first: { exit: number | undefined } | undefined;
  return auditWithRetries(audit, () => {
    first ??= { exit: exitNow() };
    return repeatTraced(run, root, first.exit, exitNow, maxBytes, env);
  });
}

async function auditFindings(
  root: string,
  traced: Map<string, TracedCommand>,
  untraceable: Map<string, string>,
): Promise<Finding[]> {
  const findings: Finding[] = [];
  const remedy = `declare what it reads in the entry's \`source\`; for files read at one pinned commit, declare the full commit id and paths in GIT_READ_MODELS (scripts/gates-scope.ts) and read each with \`git --no-replace-objects show <commit>:<path> --\`; otherwise list the check in ALWAYS_RUN (scripts/gates-scope.ts) with the reason its inputs cannot be bounded`;
  for (const [check, reason] of untraceable)
    findings.push({
      rule: RULE,
      file: CATALOG,
      problem: `\`${check}\` could not be audited: ${reason}`,
      remedy,
    });
  if (!traced.size) return findings;
  const tree = workingTree(root);
  const groups = byCheck(
    parseInventory(loadYaml(readFileSync(join(root, CATALOG), "utf8"))),
  );
  for (const [check, run] of traced) {
    const group = groups.get(check);
    if (group === undefined) continue;
    const inputs = checkInputs(tree, group, GIT_READ_MODELS[check]);
    const violations = await auditTracedRun(run, root, () =>
      auditTraceFile(run.trace, inputs, tree, root),
    );
    run.cleanup();
    for (const violation of violations.slice(0, SHOWN))
      findings.push({
        rule: RULE,
        file: CATALOG,
        problem: `\`${check}\` ${violation.problem}${violation.path ? `: ${violation.path}` : ""}`,
        remedy,
      });
    if (violations.length > SHOWN)
      findings.push({
        rule: RULE,
        file: CATALOG,
        problem: `\`${check}\`: ${violations.length - SHOWN} more paths outside its inputs`,
        remedy,
      });
  }
  return findings;
}

export async function checkGeneratedFiles(
  root = ".",
  options: GeneratedCheckOptions = {},
): Promise<number> {
  const traced = new Map<string, TracedCommand>();
  const untraceable = new Map<string, string>();
  const spawnCommand = options.trace
    ? (check: string) => {
        if (check in ALWAYS_RUN) return check;
        try {
          const run = tracedCommand(check);
          traced.set(check, run);
          return run.command;
        } catch (error) {
          untraceable.set(
            check,
            error instanceof Error ? error.message : String(error),
          );
          return check;
        }
      }
    : undefined;
  const skip = options.skip;
  const status = await runGeneratedChecks([CATALOG], {
    cwd: root,
    withSlot: options.withSlot,
    maxConcurrency: options.maxConcurrency,
    filter: skip?.size ? (entry) => !skip.has(entry.check) : undefined,
    spawnCommand,
  });
  if (!options.trace) return status;
  let findings: Finding[];
  try {
    findings = await auditFindings(root, traced, untraceable);
  } catch (error) {
    console.error(
      `${RULE}: could not audit the reads: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 2;
  } finally {
    for (const run of traced.values()) run.cleanup();
  }
  if (!findings.length) {
    console.log(`${RULE}: OK — ${traced.size} check(s) read only their inputs`);
    return status;
  }
  reportFindings(findings);
  return 1;
}

if (import.meta.main) cli(() => checkGeneratedFiles());
