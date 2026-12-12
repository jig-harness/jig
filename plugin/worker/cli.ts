/**
 * Optique CLI parser and entry point for `jig worker run` and `jig worker check`.
 */
import { ExitError } from "../shared/cli.ts";
import { USAGE_EXIT } from "../shared/command-line.ts";
import {
  choice,
  command,
  constant,
  flag,
  type InferValue,
  message,
  multiple,
  object,
  option,
  optional,
  or,
  runParser,
  string,
  withDefault,
} from "../shared/vendor/optique.mjs";
import { checkWorkerCommand, runWorkerCommand } from "./runner.ts";
import { WORKER_MODES, type WorkerCheckResult } from "./types.ts";

const runSubcommand = command(
  "run",
  object({
    subcommand: constant("run"),
    role: option("--role", string({ metavar: "ROLE" }), {
      description: message`Configured worker role (for example scout, review, implement).`,
    }),
    mode: optional(
      option("--mode", choice(WORKER_MODES, { metavar: "MODE" }), {
        description: message`Execution mode: ro, patch, or inplace (inferred for scout, review, implement; required for custom roles).`,
      }),
    ),
    timeout: optional(
      option("--timeout", string({ metavar: "DURATION" }), {
        description: message`Per-brief hard timeout (for example 180s, 4m).`,
      }),
    ),
    dir: optional(
      option("--dir", string({ metavar: "PATH" }), {
        description: message`Target repository directory (defaults to current working directory).`,
      }),
    ),
    tools: optional(
      option("--tools", string({ metavar: "LIST" }), {
        description: message`Comma-separated tool allowlist (in --mode ro may only narrow Read,Grep,Glob).`,
      }),
    ),
    keep: withDefault(
      flag("--keep", {
        description: message`Preserve this run's transient inbox/outbox directory from TTL auto-reaping.`,
      }),
      false,
    ),
    tag: optional(
      option("--tag", string({ metavar: "LABEL" }), {
        description: message`Optional telemetry tag recorded as rework_tag.`,
      }),
    ),
    briefs: multiple(
      option("--brief", string({ metavar: "FILE" }), {
        description: message`Path to a Markdown brief file (repeatable for parallel fan-out).`,
      }),
    ),
  }),
  {
    brief: message`Run one or more isolated, one-shot worker briefs for a configured role.`,
  },
);

const checkSubcommand = command(
  "check",
  object({
    subcommand: constant("check"),
    role: option("--role", string({ metavar: "ROLE" }), {
      description: message`Configured worker role to probe.`,
    }),
    dir: optional(
      option("--dir", string({ metavar: "PATH" }), {
        description: message`Target repository directory (defaults to current working directory).`,
      }),
    ),
    json: withDefault(
      flag("--json", {
        description: message`Emit machine-readable JSON output.`,
      }),
      false,
    ),
  }),
  {
    brief: message`Check role availability and repository admission without resolving credentials or spawning a worker.`,
  },
);

export const workerCommand = command(
  "worker",
  withDefault(or(runSubcommand, checkSubcommand), {
    subcommand: "help" as const,
  }),
  {
    brief: message`Run isolated one-shot subagent briefs on configured host worker accounts.`,
  },
);

export type WorkerArguments = InferValue<typeof workerCommand>;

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
    ...(args.dir === undefined ? {} : { dir: args.dir }),
    ...(args.tools === undefined ? {} : { tools: args.tools }),
    briefs: args.briefs,
    keep: args.keep,
    ...(args.tag === undefined ? {} : { tag: args.tag }),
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
