// Scope: what one attempt used, kept in the file the dispatcher names, from
// the first answer of a model to the attempt's end. The dispatcher reads it
// however the attempt ended, also when this process was killed. A dispatcher
// that names no file gets none. Nothing here can fail an attempt.
import { isAbsolute } from "node:path";
import { writeMachineFile } from "./atomic-machine-file.ts";
import { opencodeProviderOf } from "./opencode.ts";
import type { Order } from "./protocol.ts";
import { errorName } from "./refusal.ts";
import { now } from "./time.ts";
import { type ToolId, TOOLS } from "./tools.ts";
import {
  byModel,
  type Meter,
  meterFor,
  type PassedAnswer,
  type RunCount,
  type Used,
} from "./usage-meters.ts";

/** Where the dispatcher wants the file. No agent is given this variable. */
export const USAGE_FILE = "JIG_ATTEMPT_USAGE";
const USAGE_SCHEMA = "jig-attempt-usage/v1";

/** The most characters the protocol gives a model's name. */
const MODEL_CHARS = 128;

interface Run {
  readonly meter: Meter;
  readonly answers: PassedAnswer[];
  /** Whether the program ended by itself, once it ended. */
  isDone?: boolean;
}

/** One run of the agent's program. */
export interface MeteredRun {
  write(chunk: Buffer): void;
  /** The program ended, by itself or because it was stopped. */
  end(byItself: boolean): void;
}

export interface AttemptUsage {
  start(): MeteredRun;
  /** An answer of the model passed through the harness. */
  passed(answer: PassedAnswer): void;
  /** Text that must not be written, such as a sign-in. */
  hide(secrets: readonly string[]): void;
}

const sum = (values: readonly (number | undefined)[]): number | undefined =>
  values.length === 0 || values.includes(undefined)
    ? undefined
    : values.reduce<number>((all, one) => all + (one ?? 0), 0);

const stated = (parts: Readonly<Record<string, number | undefined>>) =>
  Object.fromEntries(
    Object.entries(parts).filter(([, value]) => value !== undefined),
  );

/** The counts of all runs in the protocol's form. */
function usageOf(
  counts: readonly RunCount[],
  provider: string,
  stage: string,
  startedAtMs: number,
  isNamed: (model: string) => boolean,
) {
  const models = byModel(counts.flatMap((count) => count.models)).map(
    (one): Used => (isNamed(one.model) ? one : { ...one, model: "unknown" }),
  );
  const total = (pick: (one: Used) => number | undefined) =>
    sum(models.map(pick));
  const endedAtMs = Math.max(now(), startedAtMs);
  return {
    inputTokens: total(({ input }) => input) ?? 0,
    outputTokens: total(({ output }) => output) ?? 0,
    ...stated({
      cachedInputTokens: total(({ cacheRead }) => cacheRead),
      longCacheWriteTokens: total(({ longCacheWrite }) => longCacheWrite),
      modelCalls: sum(counts.map(({ calls }) => calls)),
      turns: sum(counts.map(({ turns }) => turns)),
    }),
    tokenBreakdown: models.map((one) => ({
      provider,
      model: one.model,
      stage,
      inputTokens: one.input,
      outputTokens: one.output,
      ...stated({
        cacheReadTokens: one.cacheRead,
        cacheWriteTokens: one.cacheWrite,
        reasoningTokens: one.reasoning,
      }),
      startedAtMs,
      endedAtMs,
    })),
  };
}

export function attemptUsage(
  { kind, payload }: Order,
  tool: ToolId,
  file: string | undefined,
  say: (line: string) => void,
): AttemptUsage {
  const { workId, attempt, execution } = payload;
  const { model } = execution;
  const provider =
    (tool === "opencode" ? opencodeProviderOf(model) : undefined) ??
    TOOLS[tool].provider;
  const startedAtMs = now();
  const runs: Run[] = [];
  let secrets: readonly string[] = [];
  let written = "";
  let hasFailed = false;

  const isNamed = (name: string): boolean =>
    name.length <= MODEL_CHARS &&
    !secrets.some((secret) => name.includes(secret));

  /** Writes what is known, unless it is what was written last. */
  const save = (): void => {
    if (file === undefined || !isAbsolute(file) || hasFailed) return;
    const read = runs.map((run) => ({ run, count: run.meter.read() }));
    const counts = read.flatMap(({ count }) => count ?? []);
    if (counts.length === 0) return;
    const isWhole = read.every(
      ({ run, count }) => run.isDone === true && count?.isWhole === true,
    );
    const misses = sum(counts.map((count) => count.cacheMisses));
    const known = JSON.stringify([
      isWhole,
      misses,
      counts.map(({ models, calls, turns }) => [models, calls, turns]),
    ]);
    if (known === written) return;
    try {
      writeMachineFile(
        file,
        JSON.stringify({
          schema: USAGE_SCHEMA,
          workId,
          attempt,
          stage: kind,
          coverage: isWhole ? "complete" : "partial",
          includesChildren: counts.every((count) => count.includesChildren),
          // Beside the usage: a dispatcher that does not know the count would
          // refuse all of the usage for it.
          ...stated({ cacheMisses: misses }),
          usage: usageOf(counts, provider, kind, startedAtMs, isNamed),
        }),
        0o600,
      );
      written = known;
    } catch (error) {
      hasFailed = true;
      say(`the attempt's usage could not be written (${errorName(error)})`);
    }
  };

  return {
    start() {
      const answers: PassedAnswer[] = [];
      const run: Run = { meter: meterFor(tool, model, answers), answers };
      runs.push(run);
      // What an earlier run left is no longer the whole.
      save();
      return {
        write(chunk) {
          if (run.meter.write(chunk)) save();
        },
        end(byItself) {
          run.isDone = byItself;
          save();
        },
      };
    },
    passed(answer) {
      runs.at(-1)?.answers.push(answer);
      save();
    },
    hide(given) {
      secrets = given;
    },
  };
}
