// Scope: the gate stages a docs-only change may leave out (`STAGE_MODELS` in
// scripts/gates-scope.ts). The base's planner decides which of them the
// change touches no input of; the gate runner leaves those out and runs the
// rest as before. Under the read audit (`JIG_GATES_TRACE_INPUTS`, set in
// CI's checks leg) a modelled stage that runs is traced, and a read outside
// its model is a finding, so the model the planner skips by is never
// narrower than what the stage reads.
import { readFileSync } from "node:fs";
import { runShell, type ShellResult } from "../lib/bounded-shell.ts";
import {
  couldNotCheck,
  type Finding,
  reportFindings,
} from "../lib/findings.ts";
import { repeatTraced } from "./check-generated-files.ts";
import { type Plan, STAGE_MODELS } from "./gates-scope.ts";
import { stageScope } from "./gates-scope-base.ts";
import type { RunnableStage } from "./gates-runner.ts";
import { checkInputs, type ModelEntry, workingTree } from "./scope-inputs.ts";
import {
  auditTraceFile,
  auditWithRetries,
  rootExit,
  tracedCommand,
} from "./trace-reads.ts";

const RULE = "stage-inputs";
const MODELS = "scripts/gates-scope.ts";
/** At most this many paths per stage are listed; the count names the rest. */
const SHOWN = 20;

/**
 * Replaces each modelled stage of `stages` with one that asks `plan` whether
 * the change owes it: a stage the plan leaves out reports its skip and
 * passes, any other runs, under the read audit when `trace` is set, with
 * the environment the runner gives its commands.
 */
export function scopeStages(
  stages: RunnableStage[],
  plan: (root: string) => Promise<Plan>,
  trace: boolean,
): void {
  for (const model of STAGE_MODELS) {
    const at = stages.findIndex((stage) => stage.name === model.check);
    const stage = stages[at];
    if (!stage || !("command" in stage)) continue;
    stages[at] = {
      name: model.check,
      asyncHeavy: true,
      check: async (root, ctx) => {
        const { skip, note } = stageScope(await plan(root), model.check);
        if (note) console.log(note);
        if (skip) return 0;
        const run = () =>
          trace
            ? runAudited(root, model, stage.command, ctx?.env)
            : runPlain(root, stage, ctx?.env);
        return ctx ? await ctx.withSlot(run) : await run();
      },
    };
  }
}

/** Print the stage output and fail closed if the run could not complete. */
function statusOf(name: string, result: ShellResult): number {
  if (result.stdoutTruncated)
    console.log(`${name}: showing the retained tail of stdout`);
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderrTruncated)
    console.error(`${name}: showing the retained tail of stderr`);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.timedOut) return couldNotCheck(name, "timed out");
  if (result.cannotParse)
    return couldNotCheck(name, "could not be parsed by the shell");
  if (result.exitCode === -1)
    return couldNotCheck(name, "was killed or left processes running");
  if (result.incomplete)
    return couldNotCheck(name, "ended before its output was read");
  return result.exitCode;
}

async function runPlain(
  root: string,
  stage: Extract<RunnableStage, { command: string[] }>,
  env?: Record<string, string | undefined>,
): Promise<number> {
  const result = await runShell([process.execPath, ...stage.command], {
    cwd: root,
    env,
  });
  return statusOf(stage.name, result);
}

/** Runs the stage under strace and reports every read outside its model. */
async function runAudited(
  root: string,
  model: ModelEntry,
  args: string[],
  env?: Record<string, string | undefined>,
): Promise<number> {
  const run = tracedCommand(model.check, process.execPath, args);
  try {
    const status = statusOf(
      model.check,
      await runShell(run.command, { cwd: root, env }),
    );
    const tree = workingTree(root);
    const inputs = checkInputs(tree, [model]);
    const exitNow = () => rootExit(readFileSync(run.trace, "utf8"));
    let first: { exit: number | undefined } | undefined;
    const violations = await auditWithRetries(
      () => auditTraceFile(run.trace, inputs, tree, root),
      () => {
        first ??= { exit: exitNow() };
        return repeatTraced(run, root, first.exit, exitNow, env);
      },
    );
    if (!violations.length) {
      console.log(`${RULE}: OK — ${model.check} read only its inputs`);
      return status;
    }
    const remedy = `declare what it reads in the stage's \`source\` in STAGE_MODELS (${MODELS}), or take the stage out of STAGE_MODELS so every change runs it`;
    const findings: Finding[] = violations.slice(0, SHOWN).map((v) => ({
      rule: RULE,
      file: MODELS,
      problem: `\`${model.check}\` ${v.problem}${v.path ? `: ${v.path}` : ""}`,
      remedy,
    }));
    if (violations.length > SHOWN)
      findings.push({
        rule: RULE,
        file: MODELS,
        problem: `\`${model.check}\`: ${violations.length - SHOWN} more paths outside its inputs`,
        remedy,
      });
    reportFindings(findings);
    return 1;
  } finally {
    run.cleanup();
  }
}
