/** What a configuration reference's table says of one setting, read by rule. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readEntry } from "./settings-entry.ts";

const table = (...rows: string[]): string =>
  ["# Settings", "", "| Setting | Default / meaning |", "|---|---|", ...rows]
    .join("\n")
    .concat("\n\nText after it.\n");

const REFERENCE = readFileSync(
  join(import.meta.dir, "../../../plugin/CONFIGURATION.md"),
  "utf8",
);

describe("the default an entry states", () => {
  const defaults: [cell: string, expected: unknown][] = [
    ["`false`; turns reviews on", { kind: "literal", value: false }],
    ["`6h`; how often", { kind: "literal", value: "6h" }],
    ["`6h`. How often", { kind: "literal", value: "6h" }],
    ["Defaults to `true`. Turns it on", { kind: "literal", value: true }],
    ["2; how many", { kind: "literal", value: 2 }],
    ["`[]`; the kinds", { kind: "literal", value: [] }],
    ["`a;b`; two letters", { kind: "literal", value: "a;b" }],
    ["none; still read", { kind: "none" }],
    ["Unset by default. A proof", { kind: "none" }],
  ];
  test.each(defaults)("%p", (cell, expected) => {
    const entry = readEntry(table(`| \`review.x\` | ${cell} |`), "review.x");
    expect(entry.default).toEqual(expected as never);
  });

  const unsettled: string[] = [
    "`false` on one kind of account, `true` on another; whether",
    "on; turns reviews on",
    "`6h` (was `4h`); how often",
    "Required; the path",
    "How often a review runs",
    "",
  ];
  test.each(unsettled)("%p is ambiguous", (cell) => {
    const entry = readEntry(table(`| \`review.x\` | ${cell} |`), "review.x");
    expect(entry.default).toMatchObject({ kind: "ambiguous" });
  });

  test("a setting no row names is missing, with no text", () => {
    const reference = table("| `review.every` | `6h`; not `review.x` |");
    expect(readEntry(reference, "review.x")).toEqual({
      text: null,
      default: { kind: "missing" },
      ignored: "not-stated",
    });
  });

  test("two rows that name it are ambiguous, and both are quoted", () => {
    const rows = ["| `review.x` | `1`; once |", "| `review.x` | `2`; again |"];
    const entry = readEntry(table(...rows), "review.x");
    expect(entry.default).toMatchObject({ kind: "ambiguous" });
    expect(entry.text).toBe(rows.join("\n"));
  });
});

describe("a row that names several settings", () => {
  const row = (cell: string) => table(`| \`a.one\`, \`a.two\` | ${cell} |`);

  test("gives each its own value when there are as many", () => {
    const reference = row("`2` and `3`; the factor and the floor");
    expect(readEntry(reference, "a.one").default).toEqual({
      kind: "literal",
      value: 2,
    });
    expect(readEntry(reference, "a.two").default).toEqual({
      kind: "literal",
      value: 3,
    });
  });

  test.each(["`2`; for both", "`1`, `2` and `3`; more"])(
    "%p settles neither",
    (cell) => {
      expect(readEntry(row(cell), "a.two").default).toMatchObject({
        kind: "ambiguous",
      });
    },
  );
});

describe("the table", () => {
  test("an escaped pipe stays in its cell, and the text stays as written", () => {
    const written = "| `mode` | `a\\|b`; one of them |";
    expect(readEntry(table(written), "mode")).toEqual({
      text: written,
      default: { kind: "literal", value: "a|b" },
      ignored: "not-stated",
    });
  });

  test("the default is read from the column that has it", () => {
    const reference = [
      "| Field | Type | Default | Meaning |",
      "|:--|:-:|--:|---|",
      "| `level` | `text` | `info` | How much is written |",
    ].join("\n");
    expect(readEntry(reference, "level").default).toEqual({
      kind: "literal",
      value: "info",
    });
  });

  test("a table without such a column settles nothing", () => {
    const reference = "| Field | Values |\n|---|---|\n| `level` | `info` |\n";
    expect(readEntry(reference, "level").default).toMatchObject({
      kind: "ambiguous",
    });
  });

  test("a table inside a code block is no table", () => {
    const fenced = `\`\`\`md\n${table("| `level` | `info`; x |")}\`\`\`\n`;
    expect(readEntry(fenced, "level").default).toEqual({ kind: "missing" });
  });
});

describe("whether the text says the setting is ignored", () => {
  const said: [cell: string, expected: string][] = [
    ["none; still read, so a file keeps loading, and ignored. More", "stated"],
    ["none; it has no effect", "stated"],
    ["none; accepted with any value and ignored. More", "stated"],
    ["`1h`; how often a pass starts", "not-stated"],
    ["none; a mapping from a name to a path, case ignored", "unclear"],
    ["`1h`; with a hub, it is ignored", "unclear"],
    ["`1h`; blank lines are ignored", "unclear"],
  ];
  test.each(said)("%p", (cell, expected) => {
    const entry = readEntry(table(`| \`review.x\` | ${cell} |`), "review.x");
    expect(entry.ignored).toBe(expected as never);
  });
});

test("this repository's own rows are read", () => {
  const read = (name: string) => {
    const { default: stated, ignored } = readEntry(REFERENCE, name);
    return { stated, ignored };
  };
  expect(read("progress_review.enabled")).toEqual({
    stated: { kind: "literal", value: false },
    ignored: "not-stated",
  });
  expect(read("progress_review.every")).toEqual({
    stated: { kind: "literal", value: "6h" },
    ignored: "not-stated",
  });
  expect(read("steward.enabled")).toEqual({
    stated: { kind: "literal", value: false },
    ignored: "not-stated",
  });
  expect(read("steward.every")).toEqual({
    stated: { kind: "none" },
    ignored: "stated",
  });
});
