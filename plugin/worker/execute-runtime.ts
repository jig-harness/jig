import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StageStream } from "../dispatch/lib/stream-redact.ts";
import { claudeCode } from "../shared/agent-harness/claude-code.ts";
import { run } from "../shared/proc.ts";
import { keepClaudeStreamLine } from "./claude-stream.ts";
import { redactWorkerText } from "./env.ts";
import { finishSession, type SessionPlan } from "./session-reuse.ts";
import type { WorkerBriefResult, WorkerStatus } from "./types.ts";
import { deadlinePrefix } from "./tools.ts";

/** Persist a context copy only after its secrets have been discovered. */
export function persistRedactedContext(
  runDir: string,
  context: string | null | undefined,
  secrets: readonly string[],
): void {
  if (context == null) return;
  writeFileSync(
    join(runDir, "inbox", "context.md"),
    `${redactWorkerText(context, secrets)}\n`,
    { mode: 0o600 },
  );
}

/** Return the session result, settling a planned session when there is one. */
export function settledSession(
  plan: SessionPlan | null,
  status: WorkerStatus,
  fallback: WorkerBriefResult["session"],
): WorkerBriefResult["session"] {
  return plan === null ? fallback : finishSession(plan, status);
}

/** Run the harness with its prompt carried by argv or standard input. */
export async function runWorkerProcess(params: {
  argv: string[];
  env: Record<string, string>;
  prompt: string;
  promptToken: string;
  timeoutMs: number;
  cwd: string;
  signal: AbortSignal;
  stderrRedactor: StageStream;
  vendor: string;
}) {
  const promptInArgv = params.argv.includes(params.promptToken);
  const argv = promptInArgv
    ? params.argv.map((arg) =>
        arg === params.promptToken ? params.prompt : arg,
      )
    : params.argv;
  return run([...deadlinePrefix(params.timeoutMs), ...argv], {
    cwd: params.cwd,
    env: params.env,
    ...(promptInArgv ? {} : { stdin: params.prompt }),
    timeoutSec: params.timeoutMs / 1000,
    signal: params.signal,
    reapGroup: true,
    ...(params.vendor === claudeCode.name
      ? { keepStdoutLine: keepClaudeStreamLine }
      : {}),
    redactStderr: (chunk, final) => {
      const took = params.stderrRedactor.take(Buffer.from(chunk)).text;
      return final === true ? took + params.stderrRedactor.finish().text : took;
    },
  });
}
