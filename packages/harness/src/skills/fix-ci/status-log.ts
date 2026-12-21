/**
 * The failed log of a commit status, through the repository's
 * `ci.log_command`: a CI service that reports as a commit status (Jenkins
 * through its GitHub Branch Source plugin, for one) keeps its logs on its own
 * server, which only the repository knows how to reach.
 *
 * It is a repository's command (`shared/repo-command.ts`): its text is read
 * from `.config/jig.yaml` as the branch the work merges into holds it (the
 * default branch when no base is known), and it runs in a temporary copy of
 * that branch's files at that same commit, never in
 * the working tree of the pull request being repaired, with a scrubbed
 * environment, a deadline and at most 64 KiB of output. It reads one JSON object, `{"context": …, "target_url": …}`, on
 * standard input and answers by its exit code:
 *
 * - 0: its standard output is the failed log;
 * - 3: the log is gone (the build was deleted or its log rotated away), and
 *   the first line of its standard output is the reason;
 * - any other exit, a command that cannot start, one still running past the
 *   deadline, or one writing too much output is a failure to read.
 */

import type { FailingStatus } from "../../shared/ci-status.ts";
import {
  failed,
  type Outcome,
  ok,
} from "../../../../../plugin/shared/outcome.ts";
import { readTimeoutEnv } from "../../../../../plugin/shared/proc.ts";
import {
  type MergeTarget,
  oneLine,
  policyFields,
  policySnapshot,
  runRepoCommand,
  withPolicyTree,
} from "../../../../../plugin/shared/repo-command.ts";
// The command's deadline and its log-gone exit live in the table of repository commands.
import {
  DEFAULT_LOG_COMMAND_SECONDS,
  LOG_COMMAND_TIMEOUT_ENV,
  LOG_GONE_EXIT,
} from "../../../../../plugin/shared/repo-commands.ts";

const FIELD = "ci.log_command";

/** What the command answered for one status: its log, or why it has none. */
export type StatusLog =
  | { kind: "log"; text: string }
  | { kind: "gone"; reason: string };

/** The deadline of one run, or a failure naming the variable that is unusable. */
export function logCommandSeconds(): Outcome<number, "invalid-config"> {
  const read = readTimeoutEnv(
    LOG_COMMAND_TIMEOUT_ENV,
    DEFAULT_LOG_COMMAND_SECONDS,
  );
  return read.ok
    ? ok(read.seconds)
    : failed(
        "invalid-config",
        `${LOG_COMMAND_TIMEOUT_ENV} must be a whole number of seconds from 1 to 2147483, not ${JSON.stringify(read.raw)}, so ${FIELD} was not run`,
      );
}

/** The command the branch the work merges into sets, and the commit it was read from. */
export interface LogCommandSetting {
  command: string;
  commit: string;
}

/**
 * The command to run: the setting of the branch the work merges into and the
 * commit it was read from, `null` when it sets none. A known base that
 * cannot be read fails the read. When only the default branch was asked
 * and cannot be read, a working tree that sets the command fails the read
 * (the command it names is not the reviewed one); one that sets none runs
 * no command.
 */
export async function logCommandOf(
  root: string,
  workingTree: string | undefined,
  target: MergeTarget = {},
): Promise<Outcome<LogCommandSetting | null, "invalid-config" | "unreadable">> {
  const policy = await policySnapshot(root, target);
  const read = policyFields(policy, "ci", ["log_command"]);
  if (!read.ok)
    return workingTree === undefined && read.failure.code === "unreadable"
      ? ok(null)
      : failed(
          "unreadable",
          `${FIELD} is read from the branch the work merges into, which could not be read: ${read.failure.reason}`,
        );
  const { values, commit, ref } = read.value;
  const value = values.log_command;
  if (value === null || value === undefined) return ok(null);
  if (typeof value !== "string" || value.trim() === "")
    return failed(
      "invalid-config",
      `${FIELD} must be a shell command (nonempty text), as ${ref} sets it`,
    );
  return ok({ command: value, commit });
}

/** Run `command` for `status` within `seconds`, in the directory `cwd`. */
export async function readStatusLog(
  command: string,
  status: FailingStatus,
  seconds: number,
  cwd: string,
): Promise<Outcome<StatusLog, "log-command-failed">> {
  const name = `${FIELD} \`${command}\` for status '${status.context}'`;
  const result = await runRepoCommand({
    command,
    cwd,
    stdin: JSON.stringify(status),
    timeoutSec: seconds,
    name,
  });
  if (result.kind === "failed")
    return failed(
      "log-command-failed",
      /still running/.test(result.reason)
        ? `${result.reason}; ${LOG_COMMAND_TIMEOUT_ENV} sets the bound`
        : result.reason,
    );
  if (result.code === LOG_GONE_EXIT) {
    const first = oneLine(result.stdout.split("\n")[0] ?? "");
    return ok({
      kind: "gone",
      reason: first === "" ? `${name} said the log is gone` : first,
    });
  }
  if (result.code !== 0)
    return failed(
      "log-command-failed",
      `${name} failed (exit ${result.code}${result.stderrTail === "" ? "" : `: ${result.stderrTail}`})`,
    );
  return ok({ kind: "log", text: result.stdout });
}

/**
 * Each of `statuses`' logs, in order, through `command` run in one copy of the
 * base branch's files at `commit`, taken from the repository at `root`;
 * the first status that cannot be read stops the reading. A copy that cannot
 * be made fails the read before the command runs: it never falls back to the
 * working tree.
 */
export async function readStatusLogs(
  command: string,
  commit: string,
  statuses: readonly FailingStatus[],
  seconds: number,
  root: string,
): Promise<Outcome<StatusLog[], "log-command-failed" | "unreadable">> {
  if (statuses.length === 0) return ok([]);
  const copied = await withPolicyTree(root, commit, async (tree) => {
    const logs: StatusLog[] = [];
    for (const status of statuses) {
      const log = await readStatusLog(command, status, seconds, tree);
      if (!log.ok) return log;
      logs.push(log.value);
    }
    return ok(logs);
  });
  return copied.ok ? copied.value : copied;
}
