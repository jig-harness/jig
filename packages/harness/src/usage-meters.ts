// Scope: what one run of an agent program used, read while it runs, so that a
// run which is stopped still says what it had used until then. Counts are the
// program's own, or those of the model's answers where the harness passes them
// on. A count nobody stated stays absent. No text of a prompt or an answer is
// kept.
import { StringDecoder } from "node:string_decoder";
import { type Fields, fields, parseJson, whole } from "./shape.ts";
import type { ToolId } from "./tools.ts";

/** What one model used. `input` holds no cached token, and `output` holds the reasoning. */
export interface Used {
  readonly model: string;
  readonly input: number;
  readonly output: number;
  readonly cacheRead?: number | undefined;
  readonly cacheWrite?: number | undefined;
  /** The part of `cacheWrite` that is kept for an hour, which costs more. */
  readonly longCacheWrite?: number | undefined;
  readonly reasoning?: number | undefined;
}

/** What a run used so far. */
export interface RunCount {
  readonly models: readonly Used[];
  /** Answers of a model, those of sub-agents included where the program shows them. */
  readonly calls?: number | undefined;
  /** Turns, as the program counts them. */
  readonly turns?: number | undefined;
  /** Whether nothing the run used can be missing, once it ended by itself. */
  readonly isWhole: boolean;
}

/** One answer of a model that passed through the harness; without `used` when it named no usage. */
export interface PassedAnswer {
  readonly used?: Used | undefined;
}

export interface Meter {
  /** Whether `chunk` changed the count. */
  write(chunk: Buffer): boolean;
  /** Undefined while nothing was stated. */
  read(): RunCount | undefined;
}

const COUNT = whole(0);

const objectOf = (value: unknown): Fields | undefined => {
  const read = fields(value, "object");
  return read.ok ? read.value : undefined;
};
const countOf = (value: unknown): number | undefined => {
  const read = COUNT(value, "count");
  return read.ok ? read.value : undefined;
};
const wordOf = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const plus = (a: number | undefined, b: number | undefined) =>
  a === undefined ? b : b === undefined ? a : a + b;

/** The counts of `all`, one entry for each model. */
export function byModel(all: Iterable<Used>): readonly Used[] {
  const models = new Map<string, Used>();
  for (const one of all) {
    const sum = models.get(one.model);
    models.set(
      one.model,
      sum === undefined
        ? one
        : {
            model: one.model,
            input: sum.input + one.input,
            output: sum.output + one.output,
            cacheRead: plus(sum.cacheRead, one.cacheRead),
            cacheWrite: plus(sum.cacheWrite, one.cacheWrite),
            longCacheWrite: plus(sum.longCacheWrite, one.longCacheWrite),
            reasoning: plus(sum.reasoning, one.reasoning),
          },
    );
  }
  return [...models.values()];
}

/** The longest line that is read. A tool's result can be longer, and says nothing of usage. */
const LINE_CHARS = 4 << 20;

/** Gives each whole line of a stream to `take`, and says when one was too long
 * to read. The reader says whether `take` made use of a line. */
export function lineReader(
  take: (line: string) => boolean,
  tooLong: (start: string) => void,
): (chunk: Buffer) => boolean {
  const decoder = new StringDecoder("utf8");
  let parts: string[] = [];
  let size = 0;
  const keep = (text: string): void => {
    if (size <= LINE_CHARS) parts.push(text);
    size += text.length;
  };
  const finish = (): boolean => {
    const line = parts.join("");
    const isShort = size <= LINE_CHARS;
    parts = [];
    size = 0;
    if (!isShort) tooLong(line.slice(0, 200));
    return isShort && line !== "" && take(line);
  };
  return (chunk) => {
    const lines = decoder.write(chunk).split("\n");
    let isUsed = false;
    for (const [index, text] of lines.entries()) {
      if (index > 0 && finish()) isUsed = true;
      keep(text);
    }
    return isUsed;
  };
}

const eventOf = (line: string): Fields | undefined => {
  const read = parseJson(line, fields, "line");
  return read.ok ? read.value : undefined;
};

/** Claude Code's counts of one answer, over what an earlier event said of it. */
function claudeAnswer(
  usage: Fields,
  model: string,
  earlier?: Used,
): Used | undefined {
  const input = countOf(usage.input_tokens) ?? earlier?.input;
  const output = countOf(usage.output_tokens) ?? earlier?.output;
  if (input === undefined || output === undefined) return undefined;
  const thinking = objectOf(usage.output_tokens_details)?.thinking_tokens;
  const kept = objectOf(usage.cache_creation)?.ephemeral_1h_input_tokens;
  return {
    model,
    input,
    output,
    cacheRead: countOf(usage.cache_read_input_tokens) ?? earlier?.cacheRead,
    cacheWrite:
      countOf(usage.cache_creation_input_tokens) ?? earlier?.cacheWrite,
    longCacheWrite: countOf(kept) ?? earlier?.longCacheWrite,
    reasoning: countOf(thinking) ?? earlier?.reasoning,
  };
}

/** The running total of Claude Code's session by model, sub-agents and its own small requests included. */
function claudeTotals(table: unknown): readonly Used[] | undefined {
  const entries = Object.entries(objectOf(table) ?? {});
  const read = entries.flatMap(([model, stated]) => {
    const usage = objectOf(stated);
    const input = countOf(usage?.inputTokens);
    const output = countOf(usage?.outputTokens);
    if (input === undefined || output === undefined) return [];
    return [
      {
        model,
        input,
        output,
        cacheRead: countOf(usage?.cacheReadInputTokens),
        cacheWrite: countOf(usage?.cacheCreationInputTokens),
        longCacheWrite: countOf(usage?.cacheCreationEphemeral1hInputTokens),
        reasoning: countOf(usage?.thinkingTokens),
      },
    ];
  });
  return read.length > 0 && read.length === entries.length ? read : undefined;
}

/** The model of a message Claude Code wrote itself, such as one on a failed request. */
const NO_MODEL = "<synthetic>";

/**
 * Claude Code's `stream-json`. A `result` states the whole session so far. A
 * session can print several, and each replaces the one before. Until the first
 * one, and after the last, the answers are summed: an answer is repeated on
 * several lines, and only its `message_delta` names all of its output.
 */
function claudeMeter(): Meter {
  let totals: readonly Used[] | undefined;
  let turns: number | undefined;
  let hasGap = false;
  const seen = new Set<string>();
  const since = new Map<string, Used>();
  const current = new Map<unknown, string>();

  const answered = (id: string, model: string, usage: Fields): void => {
    // A result already counted an answer that is repeated after it.
    if (model === NO_MODEL || (seen.has(id) && !since.has(id))) return;
    seen.add(id);
    const used = claudeAnswer(usage, model, since.get(id));
    if (used === undefined) hasGap = true;
    else since.set(id, used);
  };
  const streamed = (event: Fields, thread: unknown): void => {
    const usage = objectOf(event.usage);
    const message = objectOf(event.message);
    const started = wordOf(message?.id);
    if (event.type === "message_start" && started !== undefined) {
      current.set(thread, started);
      answered(
        started,
        wordOf(message?.model) ?? "unknown",
        objectOf(message?.usage) ?? {},
      );
    } else if (event.type === "message_delta" && usage !== undefined) {
      const id = current.get(thread) ?? "";
      const model = since.get(id)?.model;
      if (model !== undefined) answered(id, model, usage);
    }
  };
  const ended = (line: Fields): void => {
    turns = plus(turns, countOf(line.num_turns));
    const stated = claudeTotals(line.modelUsage);
    if (stated === undefined) return;
    totals = stated;
    since.clear();
  };
  const take = (text: string): boolean => {
    // Most lines are pieces of text or a tool's result.
    if (!/"(?:message_start|message_delta|assistant|result)"/.test(text))
      return false;
    const line = eventOf(text);
    if (line === undefined) return false;
    const thread = line.parent_tool_use_id;
    if (line.type === "stream_event")
      streamed(objectOf(line.event) ?? {}, thread);
    else if (line.type === "result") ended(line);
    else if (line.type === "assistant") {
      const message = objectOf(line.message);
      const id = wordOf(message?.id);
      if (id !== undefined && !seen.has(id))
        answered(
          id,
          wordOf(message?.model) ?? "unknown",
          objectOf(message?.usage) ?? {},
        );
    }
    return true;
  };
  return {
    write: lineReader(take, (start) => {
      hasGap ||= !start.includes('"type":"user"');
    }),
    read: () =>
      totals === undefined && since.size === 0
        ? undefined
        : {
            models: byModel([...(totals ?? []), ...since.values()]),
            calls: seen.size,
            turns,
            isWhole: totals !== undefined && since.size === 0 && !hasGap,
          },
  };
}

/** The counts OpenAI's interface and Codex give under the same names: the input holds what was cached. */
export function openAiUsed(
  usage: Fields | undefined,
  model: string,
): Used | undefined {
  const whole = countOf(usage?.input_tokens);
  const output = countOf(usage?.output_tokens);
  if (whole === undefined || output === undefined) return undefined;
  const read = objectOf(usage?.input_tokens_details);
  const wrote = objectOf(usage?.output_tokens_details);
  const cacheRead = countOf(usage?.cached_input_tokens ?? read?.cached_tokens);
  const cacheWrite = countOf(
    usage?.cache_write_input_tokens ?? read?.cache_write_tokens,
  );
  return {
    model,
    input: Math.max(0, whole - (cacheRead ?? 0) - (cacheWrite ?? 0)),
    output,
    cacheRead,
    cacheWrite,
    reasoning: countOf(
      usage?.reasoning_output_tokens ?? wrote?.reasoning_tokens,
    ),
  };
}

/**
 * Codex prints its usage once, at the end of a turn, and for its main thread
 * alone. Every request of it passes through the harness, which so counts each
 * answer as it ends, with the model that gave it.
 */
function codexMeter(model: string, answers: readonly PassedAnswer[]): Meter {
  let turns: number | undefined;
  let last: Used | undefined;
  const take = (text: string): boolean => {
    if (!text.includes('"turn.completed"')) return false;
    const line = eventOf(text);
    if (line?.type !== "turn.completed") return false;
    turns = plus(turns, 1);
    last = openAiUsed(objectOf(line.usage), model) ?? last;
    return true;
  };
  return {
    write: lineReader(take, () => undefined),
    read() {
      const used = answers.flatMap(({ used: one }) => one ?? []);
      if (used.length === 0)
        return last && { models: [last], turns, isWhole: turns === 1 };
      return {
        models: byModel(used),
        calls: answers.length,
        turns,
        isWhole: turns !== undefined && used.length === answers.length,
      };
    },
  };
}

/** The tool by which OpenCode starts a sub-agent, whose usage it does not print. */
const SUB_AGENT = /^(?:subagent|task)$/;

/** The tokens of one `step_finish`. OpenCode states the reasoning beside the output. */
function opencodeStep(tokens: unknown, model: string): Used | undefined {
  const stated = objectOf(tokens);
  const input = countOf(stated?.input);
  const output = countOf(stated?.output);
  if (input === undefined || output === undefined) return undefined;
  const cache = objectOf(stated?.cache);
  const reasoning = countOf(stated?.reasoning);
  return {
    model,
    input,
    output: output + (reasoning ?? 0),
    cacheRead: countOf(cache?.read),
    cacheWrite: countOf(cache?.write),
    reasoning,
  };
}

/** OpenCode's `step_finish` events: one for each answer of its main session. */
function opencodeMeter(model: string): Meter {
  const steps: Used[] = [];
  let hasGap = false;
  let isOver = false;
  const take = (text: string): boolean => {
    if (!/"(?:step_finish|step_start|tool_use)"/.test(text)) return false;
    const line = eventOf(text);
    const part = objectOf(line?.part);
    if (line?.type === "step_start") isOver = false;
    if (line?.type === "tool_use")
      hasGap ||= SUB_AGENT.test(wordOf(part?.tool) ?? "");
    if (line?.type !== "step_finish") return false;
    isOver = true;
    const step = opencodeStep(part?.tokens, model);
    if (step === undefined) hasGap = true;
    else steps.push(step);
    return step !== undefined;
  };
  return {
    write: lineReader(take, (start) => {
      hasGap ||= !start.includes('"tool_use"');
    }),
    read: () =>
      steps.length === 0
        ? undefined
        : {
            models: byModel(steps),
            calls: steps.length,
            isWhole: isOver && !hasGap,
          },
  };
}

/** Antigravity's one JSON document, which it also prints when it is interrupted. */
function antigravityMeter(model: string): Meter {
  const decoder = new StringDecoder("utf8");
  let text = "";
  return {
    write(chunk) {
      if (text.length <= LINE_CHARS) text += decoder.write(chunk);
      return false;
    },
    read() {
      const envelope = eventOf(text.trim());
      const usage = objectOf(envelope?.usage);
      const input = countOf(usage?.input_tokens);
      const output = countOf(usage?.output_tokens);
      if (input === undefined || output === undefined) return undefined;
      return {
        models: [
          {
            model,
            input,
            output,
            cacheRead: countOf(usage?.cache_read_tokens),
            reasoning: countOf(usage?.thinking_tokens),
          },
        ],
        turns: countOf(envelope?.num_turns),
        isWhole: envelope?.status === "SUCCESS",
      };
    },
  };
}

/** A meter for one run of `tool`. `answers` grows with what passes through the harness. */
export function meterFor(
  tool: ToolId,
  model: string,
  answers: readonly PassedAnswer[],
): Meter {
  switch (tool) {
    case "claude-code":
      return claudeMeter();
    case "codex":
      return codexMeter(model, answers);
    case "opencode":
      return opencodeMeter(model);
    case "antigravity":
      return antigravityMeter(model);
  }
}
