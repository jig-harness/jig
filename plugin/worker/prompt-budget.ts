import { currentMs } from "../shared/time.ts";
import { buildWorkerPrompt, MAX_PROMPT_BYTES, promptProblem } from "./tools.ts";
import type { WorkerMode } from "./types.ts";

interface PromptBudgetParams {
  briefs: ReadonlyArray<{ path: string; text: string }>;
  profiles: ReadonlyMap<string, string>;
  mode: WorkerMode;
  tools: readonly string[] | null;
  timeoutMs: number;
  context: string | null;
  maxTurns: number | null;
}

function renderedPromptBudgetProblem(prompt: string): string | null {
  const bytes = Buffer.byteLength(prompt);
  return (
    promptProblem(prompt) ??
    (bytes + Math.floor(bytes / 8) * 2 > MAX_PROMPT_BYTES
      ? `the rendered prompt can grow beyond ${MAX_PROMPT_BYTES} bytes after secret redaction`
      : null)
  );
}

function promptForBudget(
  params: PromptBudgetParams,
  briefText: string,
  profile: string | undefined,
  readOnlyShell: boolean,
  startedMs: number,
): string {
  return buildWorkerPrompt({
    mode: params.mode,
    tools: params.tools,
    readOnlyShell,
    timeoutMs: params.timeoutMs,
    startedMs,
    briefText,
    context: params.context,
    maxTurns: params.maxTurns,
    // The longer of the two turn-budget wordings must fit.
    turnCapEnforced: true,
    ...(profile === undefined ? {} : { profile }),
  });
}

/** Return the first prompt that cannot fit in a worker process argument. */
export function promptBudgetProblem(params: PromptBudgetParams): string | null {
  let profile: string | undefined;
  for (const guidance of params.profiles.values())
    if (
      profile === undefined ||
      Buffer.byteLength(guidance) > Buffer.byteLength(profile)
    )
      profile = guidance;
  const startedMs = currentMs();
  for (const brief of params.briefs) {
    for (const readOnlyShell of [false, true]) {
      const problem = renderedPromptBudgetProblem(
        promptForBudget(params, brief.text, profile, readOnlyShell, startedMs),
      );
      if (problem !== null) return `--brief ${brief.path}: ${problem}`;
    }
  }
  return null;
}
