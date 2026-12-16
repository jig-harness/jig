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

  test("rejects YAML merge keys, scalar aliases and explicit tags while allowing stars in quotes and comments", () => {
    const merge = parseStrictYaml(
      "budget:\n  <<: { timeout: 10m }\n  timeout: 5m\n",
      "merge.yaml",
    );
    expect(merge.ok).toBe(false);
    if (!merge.ok) expect(merge.failure.code).toBe("duplicate-key");

    const scalarAlias = parseStrictYaml("a: &x 5m\nb: *x\n", "alias.yaml");
    expect(scalarAlias.ok).toBe(false);
    if (!scalarAlias.ok) expect(scalarAlias.failure.code).toBe("invalid-yaml");

    const tagged = parseStrictYaml("val: !!str hello\n", "tag.yaml");
    expect(tagged.ok).toBe(false);
    if (!tagged.ok) expect(tagged.failure.code).toBe("invalid-yaml");

    const safeProse = parseStrictYaml(
      '# *comment *stars *many *words\nsummary: "Glob patterns like *foo and *bar are fine"\ncreated: "2026-12-16"\ntaggedText: "!!int 123"\n',
      "prose.yaml",
    );
    expect(safeProse.ok).toBe(true);
  });

  test("rejects parser-level merge keys, non-alphanumeric anchors, verbatim/non-specific/typed tags even after apostrophes", () => {
    const apostropheMerge = parseStrictYaml(
      "discovery: {title: It's, version: 1, <<: {title: Fake}}\n",
      "merge-apos.yaml",
    );
    expect(apostropheMerge.ok).toBe(false);
    if (!apostropheMerge.ok) {
      expect(apostropheMerge.failure.code).toBe("duplicate-key");
    }

    const apostropheAnchor = parseStrictYaml(
      "a: {n: It's, x: &x {timeout: 10m}}\nbudget: {n: It's, <<: *x, timeout: 5m}\n",
      "anchor-apos.yaml",
    );
    expect(apostropheAnchor.ok).toBe(false);

    for (const hostile of [
      "a: &. 5m\nb: *.\n",
      "val: !<tag:yaml.org,2002:str> hello\n",
      "val: ! 123\n",
      "val: !!int 123\n",
      "val: !!bool true\n",
      "%TAG !e! tag:yaml.org,2002:\n---\nval: 1\n",
      "a: # c\r  !!int |-\n    123\n",
      "a:\n  # c\r  !!int |-\n    123\n",
      "a: # c\r  !!bool |-\r    true\r",
      "a: # c\r  !!float |-\r    1.5\r",
      "a: # c\r  !!null |-\r    null\r",
    ]) {
      const parsed = parseStrictYaml(hostile, "hostile.yaml");
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.failure.code).toBe("invalid-yaml");
    }
  });
});
