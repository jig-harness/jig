import { describe, expect, test } from "bun:test";
import { parseStrictYaml } from "./yaml.ts";

describe("parseStrictYaml", () => {
  test("parses valid plain YAML mappings and lists", () => {
    const result = parseStrictYaml(
      "version: 1\nname: ci/efficiency\n",
      "procedure.yaml",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toEqual({ version: 1, name: "ci/efficiency" });
  });

  test("rejects duplicate keys in YAML mappings", () => {
    const result = parseStrictYaml(
      "version: 1\nname: ci/efficiency\nname: other/check\n",
      "procedure.yaml",
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("duplicate-key");
    expect(result.failure.location).toBe("procedure.yaml");
  });

  test("rejects nested duplicate keys", () => {
    const result = parseStrictYaml(
      "budget:\n  timeout: 5m\n  timeout: 10m\n",
      "procedure.yaml",
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("duplicate-key");
  });

  test("rejects oversized YAML documents", () => {
    const huge = `summary: "${"a".repeat(300_000)}"\n`;
    const result = parseStrictYaml(huge, "huge.yaml");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("invalid-yaml");
  });

  test("rejects deeply nested YAML documents", () => {
    const depth = 40;
    const nested = `${"[".repeat(depth)}1${"]".repeat(depth)}\n`;
    const result = parseStrictYaml(nested, "deep.yaml");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("invalid-yaml");
  });

  test("rejects YAML alias expansion bombs", () => {
    const bomb = [
      "a: &a [x, x, x, x, x, x, x, x, x, x]",
      "b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]",
      "c: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b, *b]",
      "d: &d [*c, *c, *c, *c, *c, *c, *c, *c, *c, *c]",
      "e: [*d, *d, *d, *d, *d, *d, *d, *d, *d, *d]",
    ].join("\n");
    const result = parseStrictYaml(bomb, "bomb.yaml");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("invalid-yaml");
  });

  test("rejects non-JSON scalar types such as Infinity, NaN and unquoted dates", () => {
    const inf = parseStrictYaml("limit: .inf\n", "a.yaml");
    expect(inf.ok).toBe(false);
    const nan = parseStrictYaml("limit: .nan\n", "b.yaml");
    expect(nan.ok).toBe(false);
    const date = parseStrictYaml("at: 2026-12-16\n", "c.yaml");
    expect(date.ok).toBe(false);
  });
});
