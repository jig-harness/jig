/** Which text a Claude stream yields as the answer, and when it completed. */
import { describe, expect, test } from "bun:test";
import {
  claudeFailureDetail,
  keepClaudeStreamLine,
  parseClaudeJsonOutput,
} from "../claude-stream.ts";

const line = (value: unknown): string => JSON.stringify(value);
const init = line({ type: "system", subtype: "init" });
const said = (text: string, id = "m1", extra: object = {}): string =>
  line({
    type: "assistant",
    message: { id, content: [{ type: "text", text }] },
    ...extra,
  });
const result = (extra: object = {}): string =>
  line({ type: "result", subtype: "success", is_error: false, ...extra });
const parse = (...lines: string[]) => parseClaudeJsonOutput(lines.join("\n"));

describe("Claude stream answers", () => {
  test("a recognized stream with no answer is empty, not the transcript", () => {
    const toolOnly = parse(
      init,
      line({ type: "user", message: { content: "file contents" } }),
    );
    expect(toolOnly?.result).toBe("");
    expect(toolOnly?.completed).toBe(false);
    expect(parse(init)?.completed).toBe(false);
  });

  test("a truncated result line leaves the run incomplete", () => {
    const parsed = parse(init, said("narration"), '{"type":"result","resu');
    expect(parsed?.completed).toBe(false);
    expect(parsed?.result).toBe("narration");
    expect(parse('{"type":"result","resu')?.completed).toBe(false);
  });

  test("joins the blocks of one reply and skips subagent text", () => {
    const parsed = parse(
      said("first a.ts:1"),
      said("second"),
      said("subagent", "s1", { parent_tool_use_id: "toolu_1" }),
    );
    expect(parsed?.result).toBe("first a.ts:1\n\nsecond");
  });

  test("an interrupted later turn wins over the earlier result", () => {
    const parsed = parse(
      said("one"),
      result({ result: "one", num_turns: 2 }),
      said("two", "m2"),
    );
    expect(parsed?.result).toBe("two");
    expect(parsed?.completed).toBe(false);
  });

  test("an untyped object in a stream does not replace the result", () => {
    const parsed = parse(
      result({ subtype: "error_max_turns", is_error: true }),
      "{}",
    );
    expect(parsed?.subtype).toBe("error_max_turns");
    expect(parsed?.isError).toBe(true);
  });

  test("narration is not reported as the failure detail", () => {
    const parsed = parse(
      said("working on it"),
      result({ subtype: "error_during_execution", is_error: true }),
    );
    expect(parsed?.result).toBe("working on it");
    expect(claudeFailureDetail(parsed)).toBe("error_during_execution");
  });

  test("an object line cut short is never read as a plain answer", () => {
    for (const stdout of [
      '{"message":{"content":"sensitive source',
      '{"ty',
      '{\n  "message": "sensitive source',
      'Warning: slow start\n{"message":{"content":"sensitive source',
    ]) {
      const parsed = parse(stdout);
      expect(parsed?.result).toBe("");
      expect(parsed?.completed).toBe(false);
    }
    expect(parse(init, said("kept a.ts:1"), '{"mess')?.result).toBe(
      "kept a.ts:1",
    );
    expect(parse("plain text")).toBeNull();
  });

  test("drops tool results and deltas as they arrive", () => {
    expect(keepClaudeStreamLine('{"type":"user","message":{}}')).toBe(false);
    expect(keepClaudeStreamLine('{"type":"stream_event"}')).toBe(false);
    expect(keepClaudeStreamLine(said("kept"))).toBe(true);
    expect(keepClaudeStreamLine("plain text")).toBe(true);
  });
});
