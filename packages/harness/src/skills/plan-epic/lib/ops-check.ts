/**
 * The check that an operator's step after a merge is complete, for a child
 * waiting on one. Jig keeps no ledger of such steps: a repository that has
 * one declares `plan_epic.ops_check_command`, and the planner asks it.
 *
 * The command runs without a shell, gets the child's key as its one
 * argument, runs for a bounded time and prints one JSON line:
 * `{"complete": true|false, "evidence": "<text>"}`. Only `complete: true`
 * with evidence lets the planner propose the child's closure. Any other
 * answer (`false`, an empty or malformed line, a non-zero exit, a timeout, a
 * command that cannot start) keeps the child open and is reported. Without
 * the command, such a child is never closed by the planner.
 */

import { run } from "../../../../../../plugin/shared/proc.ts";
import type {
  RunOptions,
  RunResult,
} from "../../../../../../plugin/shared/proc.ts";
import {
  OPS_CHECK_TIMEOUT_SEC,
  REPO_COMMAND_MAX_OUTPUT_BYTES,
} from "../../../../../../plugin/shared/repo-commands.ts";
import { isRecord, type OpsCheck } from "./model.ts";

export { OPS_CHECK_TIMEOUT_SEC };

export type OpsRunner = (
  argv: string[],
  options: RunOptions,
) => Promise<RunResult>;

const unchecked = (reason: string): OpsCheck => ({
  status: "unchecked",
  reason,
});

const EXCERPT_CHARS = 200;

const ESC = 0x1b;

/** A C0 or C1 control character, or DEL. */
const isControl = (code: number): boolean =>
  code < 0x20 || (code >= 0x7f && code <= 0x9f);

/** The end of a terminal escape starting at `i`: past a CSI's final byte, else past the escape alone. */
function escapeEnd(line: string, i: number): number {
  if (line[i + 1] !== "[") return i + 1;
  let j = i + 2;
  while (j < line.length && !/[@-~]/.test(line[j] as string)) j++;
  return j + 1;
}

/** `line` without terminal escapes (colour codes) and other control characters a check may print. */
function stripControl(line: string): string {
  let out = "";
  let i = 0;
  while (i < line.length) {
    const code = line.charCodeAt(i);
    if (code === ESC) i = escapeEnd(line, i);
    else {
      if (!isControl(code)) out += line[i];
      i++;
    }
  }
  return out;
}

/** The first non-empty line of `text`, at most {@link EXCERPT_CHARS} characters, for a reason a person reads. */
function excerpt(text: string): string {
  const line =
    text
      .split(/\r?\n/)
      .map((l) => stripControl(l).trim())
      .find((l) => l !== "") ?? "";
  return line.length > EXCERPT_CHARS
    ? `${line.slice(0, EXCERPT_CHARS)}…`
    : line;
}

/** ` (<excerpt>)` when there is something to show, else nothing. */
const detail = (text: string): string => {
  const shown = excerpt(text);
  return shown === "" ? "" : ` (${shown})`;
};

/** Why a finished run gave no usable answer; `null` when it ran to a clean exit. */
function runFailure(result: RunResult): string | null {
  if (result.spawnFailed) return "the ops check could not be started";
  if (result.timedOut)
    return `the ops check did not finish within ${OPS_CHECK_TIMEOUT_SEC}s`;
  if (result.bufferExceeded) return "the ops check printed more than 64 KiB";
  if (result.code !== 0)
    return `the ops check exited ${result.code}${detail(result.stderr)}`;
  return null;
}

/** The check's answer from the JSON it printed: `complete` and its evidence. */
function answerFrom(answer: unknown): OpsCheck {
  if (!isRecord(answer) || typeof answer.complete !== "boolean")
    return unchecked(
      'the ops check did not answer {"complete": true|false, "evidence": "..."}',
    );
  const evidence =
    typeof answer.evidence === "string" ? answer.evidence.trim() : "";
  if (/[\r\n]/.test(evidence))
    return unchecked("the ops check's evidence spans more than one line");
  if (!answer.complete)
    return {
      status: "incomplete",
      evidence: evidence === "" ? null : evidence,
    };
  if (evidence === "")
    return unchecked("the ops check said complete without evidence");
  return { status: "complete", evidence };
}

/** The check's answer read from what it printed. */
function answerOf(stdout: string): OpsCheck {
  const lines = stdout.split(/\r?\n/).filter((line) => line.trim() !== "");
  if (lines.length !== 1)
    return unchecked(
      `the ops check did not print exactly one line of JSON${detail(stdout)}`,
    );
  let answer: unknown;
  try {
    answer = JSON.parse(lines[0] as string);
  } catch {
    return unchecked(
      `the ops check's line is not JSON${detail(lines[0] as string)}`,
    );
  }
  return answerFrom(answer);
}

/** The check's answer for one child; never throws. */
export async function runOpsCheck(
  command: readonly string[],
  key: string,
  runner: OpsRunner = run,
): Promise<OpsCheck> {
  if (command.length === 0) return unchecked("the ops check command is empty");
  let result: RunResult;
  try {
    result = await runner([...command, key], {
      timeoutSec: OPS_CHECK_TIMEOUT_SEC,
      maxBufferBytes: REPO_COMMAND_MAX_OUTPUT_BYTES,
    });
  } catch (error) {
    return unchecked(
      `the ops check could not run: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const failed = runFailure(result);
  return failed === null ? answerOf(result.stdout) : unchecked(failed);
}
