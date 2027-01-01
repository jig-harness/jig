// Scope: what each program's own output says it used, from recorded runs that
// were cut to their counts: finished, stopped and with sub-agents.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolId } from "../../../packages/harness/src/tools.ts";
import {
  meterFor,
  openAiUsed,
  type PassedAnswer,
} from "../../../packages/harness/src/usage-meters.ts";

const recorded = (name: string): string =>
  readFileSync(join(import.meta.dir, "fixtures", "usage", name), "utf8");

const linesOf = (text: string): string[] => text.split("\n").filter(Boolean);

type Json = Record<string, unknown>;
const jsonOf = (line: string): Json => JSON.parse(line) as Json;

const MODEL = "ordered-model";

/** Reads `text` in pieces that end anywhere, also inside a line. */
function meter(
  tool: ToolId,
  text: string,
  answers: readonly PassedAnswer[] = [],
) {
  const read = meterFor(tool, MODEL, answers);
  const bytes = Buffer.from(text);
  for (let at = 0; at < bytes.length; at += 777)
    read.write(bytes.subarray(at, at + 777));
  return read.read();
}

describe("Claude Code", () => {
  const whole = recorded("claude-code.jsonl");
  const HAIKU = "claude-haiku-5-5";

  test("a finished run is what its last result says, sub-agents included", () => {
    expect(meter("claude-code", whole)).toEqual({
      models: [
        {
          model: HAIKU,
          input: 1_269,
          output: 753,
          cacheRead: 81_073,
          cacheWrite: 6_567,
          longCacheWrite: 1_566,
          reasoning: 323,
        },
      ],
      // Claude Code's own small request is in the total and in no answer.
      calls: undefined,
      cacheMisses: undefined,
      includesChildren: true,
      turns: 4,
      isWhole: true,
    });
  });

  test("calls are stated only when the answers printed are all of the total", () => {
    const usage = (input_tokens: number, cache_read_input_tokens: number) => ({
      input_tokens,
      cache_read_input_tokens,
      cache_creation_input_tokens: 0,
      output_tokens: 1,
    });
    const answer = (id: string, read: number) =>
      JSON.stringify({
        type: "assistant",
        message: { id, model: HAIKU, usage: usage(2, read) },
      });
    const result = (inputTokens: number, cacheReadInputTokens: number) =>
      JSON.stringify({
        type: "result",
        num_turns: 1,
        modelUsage: {
          [HAIKU]: {
            inputTokens,
            outputTokens: 9,
            cacheReadInputTokens,
            cacheCreationInputTokens: 0,
          },
        },
      });
    const read = (...lines: string[]) =>
      meter("claude-code", `${lines.join("\n")}\n`);
    const answers = [answer("a", 10), answer("b", 20)];
    expect(read(...answers, result(4, 30))).toMatchObject({
      calls: 2,
      isWhole: true,
    });
    // A sub-agent's last answer is in the total, and is not printed.
    const hidden = read(...answers, result(6, 60));
    expect(hidden).toMatchObject({ models: [{ input: 6 }], isWhole: true });
    expect(hidden?.calls).toBeUndefined();
  });

  test("a stopped run is the sum of its answers, each counted once", () => {
    expect(meter("claude-code", recorded("claude-code-stopped.jsonl"))).toEqual(
      {
        models: [
          {
            model: HAIKU,
            input: 12,
            output: 681,
            cacheRead: 111_612,
            cacheWrite: 4_790,
            longCacheWrite: 4_790,
          },
        ],
        calls: 6,
        cacheMisses: 0,
        includesChildren: true,
        isWhole: false,
      },
    );
  });

  test("lines that are printed again change nothing", () => {
    const lines = linesOf(whole);
    const answers = lines.filter((line) => jsonOf(line).type === "assistant");
    expect(meter("claude-code", [...lines, ...answers, ""].join("\n"))).toEqual(
      meter("claude-code", whole),
    );
  });

  test("an answer after the last result is added to it", () => {
    const later = JSON.stringify({
      type: "assistant",
      message: {
        id: "later",
        model: HAIKU,
        usage: { input_tokens: 5, output_tokens: 1 },
      },
    });
    const [before, after] = [whole, `${whole}${later}\n`].map((text) =>
      meter("claude-code", text),
    );
    expect(after?.models[0]?.input).toBe((before?.models[0]?.input ?? 0) + 5);
    expect(after?.calls).toBeUndefined();
    expect(after?.isWhole).toBe(false);
  });

  test("an answer whose start named no usage is counted from its later events", () => {
    const event = (body: object) =>
      `${JSON.stringify({ type: "stream_event", event: body })}\n`;
    const start = event({
      type: "message_start",
      message: { id: "late", model: HAIKU },
    });
    expect(meter("claude-code", start)).toBeUndefined();
    const usage = { input_tokens: 3, output_tokens: 8 };
    const end = event({ type: "message_delta", usage });
    expect(meter("claude-code", start + end)).toMatchObject({
      models: [{ model: HAIKU, input: 3, output: 8 }],
      calls: 1,
    });
  });

  test("a count that one answer leaves out is unknown for all of them", () => {
    const line = (id: string, usage: object) =>
      `${JSON.stringify({ type: "assistant", message: { id, model: HAIKU, usage } })}\n`;
    const one = { input_tokens: 1, output_tokens: 1 };
    const [sum] =
      meter(
        "claude-code",
        line("a", { ...one, cache_read_input_tokens: 100 }) + line("b", one),
      )?.models ?? [];
    expect(sum).toMatchObject({ input: 2, output: 2 });
    expect(sum?.cacheRead).toBeUndefined();
  });

  test("a message the program wrote itself is no answer of a model", () => {
    const own = JSON.stringify({
      type: "assistant",
      message: {
        id: "own",
        model: "<synthetic>",
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
    expect(meter("claude-code", `${own}\n`)).toBeUndefined();
  });
});

describe("Codex", () => {
  const answers = linesOf(recorded("codex-answers.jsonl")).map((line) => {
    const { response } = jsonOf(line) as { response: Json };
    return {
      used: openAiUsed(response.usage as Json, String(response.model)),
    };
  });
  const printed = recorded("codex-sub-agent.jsonl");

  test("the answers that passed count the sub-agent, which Codex leaves out", () => {
    expect(meter("codex", printed, answers)).toEqual({
      models: [
        {
          model: "gpt-6-luna",
          input: 9_262,
          output: 121,
          cacheRead: 31_825,
          cacheWrite: 0,
          reasoning: 0,
        },
      ],
      calls: 5,
      cacheMisses: 0,
      includesChildren: true,
      turns: 1,
      isWhole: true,
    });
    // What Codex printed is its main thread alone, so it is never the whole.
    expect(meter("codex", printed)).toMatchObject({
      models: [{ input: 24_954 - 23_848, cacheRead: 23_848, output: 76 }],
      includesChildren: false,
      isWhole: false,
    });
  });

  test("a stopped run is what had passed until then", () => {
    const { turns, ...count } =
      meter("codex", '{"type":"turn.started"}\n', answers.slice(0, 2)) ?? {};
    expect(turns).toBeUndefined();
    expect(count).toMatchObject({ calls: 2, isWhole: false });
  });

  test("an answer that named no usage is a call, and the count is not whole", () => {
    expect(meter("codex", printed, [...answers, {}])).toMatchObject({
      calls: 6,
      isWhole: false,
    });
  });
});

describe("OpenCode", () => {
  test("a run is the sum of its steps, with the reasoning in the output", () => {
    expect(meter("opencode", recorded("opencode.jsonl"))).toEqual({
      models: [
        {
          model: MODEL,
          input: 15_658,
          output: 516 + 339,
          cacheRead: 161_024,
          cacheWrite: 0,
          reasoning: 339,
        },
      ],
      calls: 13,
      cacheMisses: 0,
      includesChildren: false,
      isWhole: true,
    });
  });

  test("a sub-agent makes the count a part, for its usage is not printed", () => {
    expect(
      meter("opencode", recorded("opencode-sub-agent.jsonl")),
    ).toMatchObject({ isWhole: false });
  });
});

describe("Antigravity", () => {
  test("an interrupted run says what it had used, and no number of calls", () => {
    expect(meter("antigravity", recorded("antigravity-stopped.json"))).toEqual({
      models: [
        {
          model: MODEL,
          input: 16_725,
          output: 161,
          cacheRead: 12_157,
          reasoning: 87,
        },
      ],
      includesChildren: false,
      turns: 1,
      isWhole: false,
    });
  });
});

test("a program that printed nothing leaves its usage unknown, not zero", () => {
  for (const tool of [
    "claude-code",
    "codex",
    "opencode",
    "antigravity",
  ] as const)
    expect(meter(tool, "\n")).toBeUndefined();
});

test("a count that is not stated stays absent", () => {
  const line =
    '{"type":"turn.completed","usage":{"input_tokens":9,"output_tokens":2}}\n';
  const used = meter("codex", line)?.models[0];
  expect(used).toEqual({ model: MODEL, input: 9, output: 2 });
  expect(used?.cacheRead).toBeUndefined();
});
