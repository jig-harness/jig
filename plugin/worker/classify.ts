/**
 * Classify one brief's harness output into its status, error, outbox body and
 * turn-cap evidence, and pick the worker's own answer out of it.
 */
import { claudeCode } from "../shared/agent-harness/claude-code.ts";
import { opencode } from "../shared/agent-harness/opencode.ts";
import type { run } from "../shared/proc.ts";
import {
  claudeFailureDetail,
  type parseClaudeJsonOutput,
} from "./claude-stream.ts";
import { redactWorkerText } from "./env.ts";
import { type OpenCodeParsed, parseBlockedResponse } from "./tools.ts";
import type { WorkerStatus } from "./types.ts";

function extractReadableOutput(
  vendor: string,
  stdout: string,
  claudeParsed: ReturnType<typeof parseClaudeJsonOutput>,
  openCodeParsed: OpenCodeParsed | null,
): string {
  if (vendor === claudeCode.name)
    return claudeParsed !== null ? claudeParsed.result : stdout.trim();
  if (vendor === opencode.name) return openCodeParsed?.text ?? stdout;
  return stdout;
}

/** The worker's own answer, empty where stdout holds only reported errors. */
export function answerText(
  vendor: string,
  stdout: string,
  claudeParsed: ReturnType<typeof parseClaudeJsonOutput>,
  openCodeParsed: OpenCodeParsed | null,
): string {
  if (
    openCodeParsed?.isError === true &&
    openCodeParsed.text === openCodeParsed.errors.join("\n")
  )
    return "";
  return extractReadableOutput(vendor, stdout, claudeParsed, openCodeParsed);
}

interface ClassifiedWorkerOutput {
  status: WorkerStatus;
  error: string | null;
  question: string | null;
  outboxBody: string;
  hitTurnCap: boolean;
}

function classifyTimeoutOutput(
  readable: string,
  stderrTail: string,
  timeoutMs: number,
  aborted: boolean,
  secrets: readonly string[],
  hitTurnCap: boolean,
  maxTurns: number | null,
): ClassifiedWorkerOutput {
  const timeoutSec = Math.max(1, Math.round(timeoutMs / 1000));
  const capped = hitTurnCap;
  const error = aborted
    ? "worker interrupted by parent signal"
    : capped
      ? `worker hit its turn cap${maxTurns === null ? "" : ` (${maxTurns} turns)`}; the harness stopped the session`
      : `no answer within ${timeoutSec}s; worker process group was stopped`;
  const partial = redactWorkerText(readable || stderrTail, secrets).trim();
  const outboxBody =
    partial !== ""
      ? `Worker timed out: ${error}\n\n---\n\n${partial}`
      : `Worker timed out: ${error}`;
  return {
    status: "timeout",
    error,
    question: null,
    outboxBody,
    hitTurnCap: capped,
  };
}

function failureDetailSource(
  ran: Awaited<ReturnType<typeof run>>,
  claudeParsed: ReturnType<typeof parseClaudeJsonOutput>,
  openCodeParsed: OpenCodeParsed | null,
): string {
  const claude = claudeFailureDetail(claudeParsed);
  if (claude !== null) return claude;
  if (claudeParsed?.completed === false && ran.code === 0)
    return "the stream ended without a terminal result";
  if (openCodeParsed?.isError === true)
    return openCodeParsed.errors.join("; ") || ran.stderrTail;
  return ran.stderrTail || ran.stderr.trim().split("\n").slice(-3).join(" ");
}

function classifyFailedOutput(
  vendor: string,
  ran: Awaited<ReturnType<typeof run>>,
  claudeParsed: ReturnType<typeof parseClaudeJsonOutput>,
  openCodeParsed: OpenCodeParsed | null,
  readable: string,
  secrets: readonly string[],
): ClassifiedWorkerOutput {
  const detail = redactWorkerText(
    failureDetailSource(ran, claudeParsed, openCodeParsed),
    secrets,
  ).slice(0, 1500);
  let error: string;
  if (ran.spawnFailed) {
    error = `could not start ${vendor}: ${detail}`;
  } else if (ran.bufferExceeded) {
    error = `${vendor} was killed for exceeding the output buffer limit${detail !== "" ? `: ${detail}` : ""}`;
  } else {
    error = `${vendor} exited ${ran.code}${detail !== "" ? `: ${detail}` : ""}`;
  }
  const partial = redactWorkerText(readable, secrets).trim();
  const outboxBody =
    partial !== "" && !error.includes(partial)
      ? `Worker failed: ${error}\n\n---\n\n${partial}`
      : `Worker failed: ${error}`;
  return {
    status: "failed",
    error,
    question: null,
    outboxBody,
    hitTurnCap: false,
  };
}

export function classifyWorkerOutput(params: {
  vendor: string;
  ran: Awaited<ReturnType<typeof run>>;
  claudeParsed: ReturnType<typeof parseClaudeJsonOutput>;
  openCodeParsed: OpenCodeParsed | null;
  timeoutMs: number;
  abortSignal: AbortSignal;
  secrets: readonly string[];
  maxTurns: number | null;
}): ClassifiedWorkerOutput {
  const {
    vendor,
    ran,
    claudeParsed,
    openCodeParsed,
    timeoutMs,
    abortSignal,
    secrets,
    maxTurns,
  } = params;
  const readable = extractReadableOutput(
    vendor,
    ran.stdout,
    claudeParsed,
    openCodeParsed,
  );
  const hitTurnCap =
    claudeParsed?.subtype === "error_max_turns" ||
    claudeParsed?.terminalReason === "max_turns";
  if (ran.timedOut || abortSignal.aborted || hitTurnCap) {
    return classifyTimeoutOutput(
      readable,
      ran.stderrTail,
      timeoutMs,
      abortSignal.aborted,
      secrets,
      hitTurnCap,
      maxTurns,
    );
  }
  if (
    ran.spawnFailed ||
    ran.bufferExceeded ||
    ran.code !== 0 ||
    claudeParsed?.isError === true ||
    claudeParsed?.completed === false ||
    (vendor === claudeCode.name && ran.stdout.trim() === "") ||
    openCodeParsed?.isError === true
  ) {
    return classifyFailedOutput(
      vendor,
      ran,
      claudeParsed,
      openCodeParsed,
      readable,
      secrets,
    );
  }
  const text = redactWorkerText(readable, secrets);
  const blocked = parseBlockedResponse(text);
  return blocked !== null
    ? {
        status: "blocked",
        error: null,
        question: blocked,
        outboxBody: text,
        hitTurnCap: false,
      }
    : {
        status: "ok",
        error: null,
        question: null,
        outboxBody: text,
        hitTurnCap: false,
      };
}
