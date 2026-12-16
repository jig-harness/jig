/**
 * Optique CLI parser and entry point for `jig worker run` and `jig worker check`.
 */
import { ExitError } from "../shared/cli.ts";
import { USAGE_EXIT } from "../shared/command-line.ts";
import { runParser } from "../shared/vendor/optique.mjs";
import { type WorkerArguments, workerCommand } from "./command.ts";
import { checkWorkerCommand, runWorkerCommand } from "./runner.ts";
import type { WorkerCheckResult } from "./types.ts";

export { type WorkerArguments, workerCommand };

function printWorkerHelp(): number {
  const shown = runParser(workerCommand, "jig", ["worker", "--help"], {
    help: { option: true, onShow: (code: number) => code },
  });
  return typeof shown === "number" ? shown : 0;
}

function renderCheckText(result: WorkerCheckResult): string {
  if (result.available) {
    const modelPart = result.model === null ? "" : `, model=${result.model}`;
    return `worker role ${result.role}: available (account=${result.account}, provider=${result.provider}, harness=${result.harness}${modelPart}, slots=${result.available_slots})`;
  }
  return `worker role ${result.role}: refused (${result.reason_code ?? "refused"}): ${result.reason ?? "unavailable"}`;
}

async function handleCheckCli(
  args: Extract<WorkerArguments, { subcommand: "check" }>,
): Promise<number> {
  const checked = await checkWorkerCommand({
    role: args.role,
    ...(args.dir === undefined ? {} : { dir: args.dir }),
    json: args.json,
  });
  if (checked.usageError !== undefined)
    throw new ExitError(USAGE_EXIT, `jig worker check: ${checked.usageError}`);
  if (checked.result !== undefined) {
    console.log(
      args.json
        ? JSON.stringify(checked.result, null, 2)
        : renderCheckText(checked.result),
    );
  }
  return checked.exitCode;
}

async function handleRunCli(
  args: Extract<WorkerArguments, { subcommand: "run" }>,
): Promise<number> {
  const ran = await runWorkerCommand({
    role: args.role,
    ...(args.mode === undefined ? {} : { mode: args.mode }),
    ...(args.timeout === undefined ? {} : { timeout: args.timeout }),
    ...(args.maxTurns === undefined ? {} : { maxTurns: args.maxTurns }),
    ...(args.dir === undefined ? {} : { dir: args.dir }),
    ...(args.tools === undefined ? {} : { tools: args.tools }),
    ...(args.contextFile === undefined
      ? {}
      : { contextFile: args.contextFile }),
    ...(args.sessionKey === undefined ? {} : { sessionKey: args.sessionKey }),
    briefs: args.briefs,
    keep: args.keep,
    ...(args.tag === undefined ? {} : { tag: args.tag }),
    ...(args.parentSession === undefined
      ? {}
      : { parentSession: args.parentSession }),
  });
  if (ran.usageError !== undefined)
    throw new ExitError(USAGE_EXIT, `jig worker run: ${ran.usageError}`);
  if (ran.manifest !== undefined) {
    if (ran.manifest.refusal !== null) {
      console.error(
        `jig worker run: ${ran.manifest.refusal.code}: ${ran.manifest.refusal.reason}`,
      );
    }
    const output =
      ran.manifestJson ?? `${JSON.stringify(ran.manifest, null, 2)}\n`;
    process.stdout.write(output);
  }
  return ran.exitCode;
}

export async function workerMain(args: WorkerArguments): Promise<number> {
  if (args.subcommand === "help") return printWorkerHelp();
  return args.subcommand === "check"
    ? handleCheckCli(args)
    : handleRunCli(args);
}
