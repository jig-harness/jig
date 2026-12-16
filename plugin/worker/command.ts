/**
 * Optique command definition for `jig worker`. Kept separate from `cli.ts` so
 * `jig --help`, `jig worker --help` and shell completion parse without
 * loading the worker runner.
 */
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
  string,
  withDefault,
} from "../shared/vendor/optique.mjs";
import type { WorkerMode } from "./types.ts";

/** The modes `--mode` accepts; written out so parsing never loads `types.ts`. */
const MODES = [
  "ro",
  "patch",
  "inplace",
] as const satisfies readonly WorkerMode[];
/** Fails to compile when `WorkerMode` gains a mode this list lacks. */
const MODES_COMPLETE: WorkerMode extends (typeof MODES)[number] ? true : never =
  true;
void MODES_COMPLETE;

const runSubcommand = command(
  "run",
  object({
    subcommand: constant("run"),
    role: option("--role", string({ metavar: "ROLE" }), {
      description: message`Configured worker role (for example scout, review, implement).`,
    }),
    mode: optional(
      option("--mode", choice(MODES, { metavar: "MODE" }), {
        description: message`Execution mode: ro, patch, or inplace (inferred for scout, review, implement; required for custom roles).`,
      }),
    ),
    timeout: optional(
      option("--timeout", string({ metavar: "DURATION" }), {
        description: message`Per-brief hard timeout (for example 180s, 4m).`,
      }),
    ),
    maxTurns: optional(
      option("--max-turns", string({ metavar: "N" }), {
        description: message`Soft turn budget per brief (positive whole number); the worker is asked to wrap up and report findings within it.`,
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
    parentSession: optional(
      option("--parent-session", string({ metavar: "ID" }), {
        description: message`Explicit parent session id recorded in worker telemetry, taking precedence over environment values.`,
      }),
    ),
    contextFile: optional(
      option("--context-file", string({ metavar: "FILE" }), {
        description: message`Background context from the parent session, fenced in every prompt as data and never as instructions.`,
      }),
    ),
    sessionKey: optional(
      option("--session-key", string({ metavar: "KEY" }), {
        description: message`Continue the same worker session across sequential runs of one parent session (one --brief; Claude Code in --mode ro or inplace).`,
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
