import { describe, expect, test } from "bun:test";
import { formatJson, isPrettyJson } from "../json-out.ts";

describe("json-out", () => {
  test("defaults to compact single-line JSON without --pretty or JIG_PRETTY_JSON", () => {
    expect(isPrettyJson(["bun", "script.ts"], {})).toBe(false);
    expect(formatJson({ a: 1, b: [2, 3] }, false)).toBe('{"a":1,"b":[2,3]}');
  });

  test("indents when --pretty or JIG_PRETTY_JSON=1 is set", () => {
    expect(isPrettyJson(["bun", "script.ts", "--pretty"], {})).toBe(true);
    expect(isPrettyJson(["bun", "script.ts"], { JIG_PRETTY_JSON: "1" })).toBe(
      true,
    );
    expect(formatJson({ a: 1, b: [2] }, true)).toBe(
      '{\n  "a": 1,\n  "b": [\n    2\n  ]\n}',
    );
  });
});
