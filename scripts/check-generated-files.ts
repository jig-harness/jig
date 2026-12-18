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
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cli } from "../lib/cli.ts";
import { type Finding, reportFindings } from "../lib/findings.ts";
import { load as loadYaml } from "../lib/vendor/js-yaml.mjs";
import {
  main as runGeneratedChecks,
  parseInventory,
} from "../modules/M2-generated-artifact-freshness/reference/inventory/run-generated-checks.ts";
import { CATALOG } from "./change-areas.ts";
import { ALWAYS_RUN } from "./gates-scope.ts";
import { byCheck, checkInputs, workingTree } from "./scope-inputs.ts";
import {
  auditTraceFile,
  auditWithRetries,
  type TracedCommand,
  tracedCommand,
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

function auditFindings(
  root: string,
  traced: Map<string, TracedCommand>,
  untraceable: Map<string, string>,
): Finding[] {
  const findings: Finding[] = [];
  const remedy = `declare what it reads in the entry's \`source\`, or list the check in ALWAYS_RUN (scripts/gates-scope.ts) with the reason its inputs cannot be bounded`;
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
    const inputs = checkInputs(tree, group);
    const violations = auditWithRetries(
      () => auditTraceFile(run.trace, inputs, tree, root),
      () => {
        Bun.spawnSync(["sh", "-c", run.command], {
          cwd: root,
          stdout: "pipe",
          stderr: "pipe",
        });
      },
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
    findings = auditFindings(root, traced, untraceable);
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
