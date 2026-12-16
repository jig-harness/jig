/** What a configuration reference's table says of one setting, read by rule. */
import { describe, expect, test } from "bun:test";
import { readEntry } from "./settings-entry.ts";

const table = (...rows: string[]): string =>
  ["# Settings", "", "| Setting | Default / meaning |", "|---|---|", ...rows]
    .join("\n")
    .concat("\n\nText after it.\n");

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
    "`90m`; a positive duration. Leaving it out gives `6h`",
    "`30m`; the shortest allowed; `6h` when left out",
    "`true`; turns the review on. Default `false`.",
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
      effect: "not-stated",
      more: false,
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
      effect: "not-stated",
      more: true,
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
    ["Accepted with any value and ignored.", "stated"],
    ["ignored", "stated"],
    ["read as a duration, and ignored", "stated"],
    ["`1h`; the setting is ignored", "stated"],
    ["`1h`; `review.x` is ignored", "stated"],
    ["none; deprecated and ignored", "stated"],
    ["none; deprecated, no longer has any effect", "unclear"],
    ["`1h`; does nothing, kept so old files load", "unclear"],
    ["none; retired, accepted for old files and not read", "unclear"],
    ["`1h`; nothing reads it", "unclear"],
    ["`1h`; it isn't used", "unclear"],
    ["`1h`; does not do anything", "unclear"],
    ["`1h`; kept for compatibility", "unclear"],
    ["`1h`; old files are still accepted", "unclear"],
    ["`1h`; is no longer ignored", "unclear"],
    ["`1h`; values below 1m are accepted, and ignored", "unclear"],
    ["`1h`; any duration is accepted, and ignored", "unclear"],
    ["`1h`; a failed look is logged, and it is ignored", "unclear"],
    ["`1h`; a failed look is logged. It is ignored", "unclear"],
    ["`1h`; the wait between two looks, ignored", "unclear"],
    ["`1h`; still read, a failed look is logged, and ignored", "unclear"],
    ["`1h`; read failures are logged and ignored", "not-stated"],
    ["`1h`; blank lines are ignored", "not-stated"],
    ["`1h`; about four list requests and no children reads", "not-stated"],
    ["`1h`; all durations are ignored", "unclear"],
    ["`1h`; such settings are ignored", "unclear"],
    ["`1h`; overrides are ignored", "unclear"],
    ["`1h`; reserved for future use", "unclear"],
    ["`1h`; not wired up yet", "unclear"],
    ["`1h`; has no impact", "unclear"],
    ["`1h`; has no function", "unclear"],
    ["`1h`; nobody reads it", "unclear"],
    ["`1h`; how often a review looks for work. No code reads it", "unclear"],
    ["`1h`; any cadence set here is ignored", "unclear"],
    ["`6h`; how long a review waits. Unknown units, ignored.", "not-stated"],
    ["`1h`; how often. A failed look is logged, and ignored.", "not-stated"],
    ["`1h`; how often; a failed look is logged, and ignored", "not-stated"],
    ["`1h`; a review that fails is logged, and ignored", "not-stated"],
    ["`1h`; `review.x` is still read, and ignored", "stated"],
    ["`1h`; blank lines count. `review.x` is ignored", "stated"],
    ["none; deprecated. It is ignored", "stated"],
    ["none; retired since 2.0; ignored", "stated"],
    ["`1h`; how often a review looks for work. It is ignored", "unclear"],
    ["`1h`; turns reviews on; this setting is ignored", "unclear"],
    ["`1h`; turns reviews on; `review.x` is ignored", "stated"],
    ["none; accepted and then ignored", "stated"],
    ["`6h`; how long a review holds its lock. It is then ignored", "unclear"],
    ["`6h`; how old a lock must be; it is then ignored", "unclear"],
    ["`6h`; ignored, as long as `review.y` is off", "unclear"],
    ["`6h`; ignored, so long as reviews are off", "unclear"],
    ["`6h`; ignored, provided reviews are off", "unclear"],
    ["`1h`; makes no difference", "unclear"],
    ["`1h`; accepted and dropped", "unclear"],
    ["`1h`; never takes effect", "unclear"],
  ];
  test.each(said)("%p", (cell, expected) => {
    const entry = readEntry(table(`| \`review.x\` | ${cell} |`), "review.x");
    expect(entry.ignored).toBe(expected as never);
  });

  /** Sentences that can give "it" another meaning than the setting. */
  const between = [
    "A repository can carry the same key; it is ignored.",
    "A repository can hold it too; it is ignored.",
    "Older files use `interval`; it is ignored.",
    "The same key in a repository's file is accepted. It is ignored.",
    "An unknown value is logged. It is then ignored.",
    "A draft blocks a review. It is ignored.",
    "`interval` was its old name. It is ignored.",
    "A time zone may follow. It is read and ignored.",
    "A file may also give `interval`, the old name. This is ignored.",
    "Drafts count too. This is ignored, because a draft has no review.",
    "Superseded names are accepted; it is ignored.",
    "Superseded by `interval`; it is ignored.",
    "A repository can carry this setting too. The setting is ignored.",
    "Names the key `interval` too; it is ignored.",
    "Whether a file can carry the same key; it is ignored.",
    "It can stand in a repository's file too, and is ignored.",
    "The value may be a number; the value is ignored.",
    "Seconds are accepted; ignored.",
    "Accepted from a repository's file, and ignored.",
    "See the guide. Ignored.",
    "Accepted for a repository too, and ignored.",
    "`review.x` is read from a repository's file, and ignored.",
    "Whether a repository is read; it is ignored.",
    "How long a value is kept; it is ignored.",
  ];
  test.each(between)("%p after its meaning is unclear", (said) => {
    const cell = `\`6h\`; how long after a review the next is due. ${said}`;
    const entry = readEntry(table(`| \`review.x\` | ${cell} |`), "review.x");
    expect(entry).toMatchObject({ ignored: "unclear", effect: "stated" });
  });
});

describe("whether the text describes an effect", () => {
  const said: [cell: string, expected: string][] = [
    ["none; how often a review looks for work", "stated"],
    ["`false`; turns reviews on", "stated"],
    ["How often a review runs", "stated"],
    ["`4`. The most reviews at once", "stated"],
    ["none", "not-stated"],
    ["none; a positive duration", "not-stated"],
    ["none; values are durations", "not-stated"],
    ["none; how long to wait when no review is due", "stated"],
    ["none; makes no difference", "not-stated"],
    ["none; sets nothing", "not-stated"],
    ["none; it controls nothing at all", "not-stated"],
    ["none; whether it is set changes nothing", "not-stated"],
  ];
  test.each(said)("%p", (cell, expected) => {
    const entry = readEntry(table(`| \`review.x\` | ${cell} |`), "review.x");
    expect(entry.effect).toBe(expected as never);
  });
});

describe("whether the entry says more than the rules read", () => {
  const said: [cell: string, expected: boolean][] = [
    ["none", false],
    ["`1h`; how often a review looks for work", false],
    ["`1h`. How often a review looks for work.", false],
    ["none; falls back to `6h`", true],
    ["unset; a review then runs every 6 hours", true],
    ["`1h`; ignored", false],
    ["none; it has no effect", false],
    ["none; accepted with any value and ignored", false],
    ["`6h`; how long a review waits; `review.x` is ignored", false],
    ["`false`; whether a review runs", false],
    ["`1h`; ignored. This holds only while `review.y` is off", true],
    ["`1h`; ignored. Applies only when `review.y` is true.", true],
    ["`1h`; not used. Turn on `review.y` to use it.", true],
    ["`1h`; ignored, which holds only while `review.y` is off", true],
    ["`1h`; ignored, because nothing reviews while it is off", true],
    ["`1h`; accepted for repositories that are off and ignored", true],
    ["unset; starts a review every six hours", true],
    ["unset; how long a review waits (six hours when left out)", true],
    ["none; how often a review runs, which is every six hours", true],
    ["none; how often a review runs at six hours a time", true],
    ["none; which means six hours", true],
    ["none; keeps the built-in interval", true],
    ["`1h`; how often a review looks for work (no code reads it)", true],
    ["`1h`; how often a review looks for work — no code reads it", true],
    ["`1h`; how often a review looks for work but no code reads it", true],
    ["`1h`; how often a review looks for work (planned)", true],
    ["`1h`; how often a review used to look for work", true],
    ["`1h`; how often a review will look for work", true],
    ["`1h`; lets a file that sets it keep loading", true],
    ["`1h`; how often a review looked for work", true],
    ["`1h`; how often a review is meant to look for work", true],
    ["`1h`; how often a review looks for work in future releases", true],
    ["`1h`; how often the old scheduler looks for work", true],
    ["none; `6h`", true],
    ["`1h`; how often a review looks for work before `2.4`", true],
    ["none; how often a review runs rather than every `6h`", true],
    ["`1h`; how often a review looks for work `(ignored)`", true],
    ["`1h`; how often a review runs under the previous scheduler", true],
    ["none; how often a review runs on top of the regular schedule", true],
    ["none; how long a review waits in place of the usual interval", true],
    ["none; how long a review waits, or 6 hours", true],
    ["none; how long a review waits (`6h` without it)", true],
    ["`1h`; how often a review looks for work. No code reads it", true],
    ["`1h`; how often a review looks for work. Not wired up yet", true],
  ];
  test.each(said)("%p", (cell, expected) => {
    const entry = readEntry(table(`| \`review.x\` | ${cell} |`), "review.x");
    expect(entry.more).toBe(expected);
  });
});

describe("a row with words beside its default and meaning", () => {
  const rowOf = (header: string, row: string) =>
    readEntry(
      `| ${header} |\n|${"---|".repeat(header.split("|").length)}\n| ${row} |\n`,
      "review.x",
    );
  const plain = "`1h`; how often a review looks for work";

  test.each([
    ["Setting | Default / meaning", `\`review.x\` | ${plain}`],
    ["Key | Default and meaning", `\`review.x\` | ${plain}`],
    [
      "Field | Default | Meaning",
      "`review.x` | `1h` | How often a pass starts",
    ],
  ])("%p is read in full for %p", (header, row) => {
    expect(rowOf(header, row)).toMatchObject({
      ignored: "not-stated",
      more: false,
    });
  });

  test.each([
    ["Setting | Default", `\`review.x\` (ignored) | ${plain}`, "unclear"],
    ["Setting | Default", `\`review.x\` *(retired)* | ${plain}`, "unclear"],
    ["Setting | Default", `~~\`review.x\`~~ | ${plain}`, "unclear"],
    ["Setting | Default", `\`review.x\` (host only) | ${plain}`, "not-stated"],
    ["Ignored setting | Default", `\`review.x\` | ${plain}`, "unclear"],
    ["Setting | Default | Fallback", "`review.x` | none | `6h`", "not-stated"],
    [
      "Setting | Default | Removed in",
      "`review.x` | `1h` | `3.0`",
      "not-stated",
    ],
    [
      "Setting | Default with reviews on",
      `\`review.x\` | ${plain}`,
      "not-stated",
    ],
  ])("%p says more for %p", (header, row, ignored) => {
    expect(rowOf(header, row)).toMatchObject({ ignored, more: true });
  });

  test("a second name or word in code beside the name is more", () => {
    const row = `\`review.x\` \`deprecated\` | ${plain}`;
    expect(rowOf("Setting | Default", row).more).toBe(true);
  });

  test.each([
    ["Setting | Default on hub hosts", "`review.x` | `4h`"],
    ["Setting | Default in 3.0", "`review.x` | `4h`"],
    ["Setting | Default", "`review.x` (hub hosts) | `4h`"],
  ])("a default for a case, %p with %p, is ambiguous", (header, row) => {
    expect(rowOf(header, row).default).toMatchObject({ kind: "ambiguous" });
  });

  test.each([
    ["### Retired settings\n\nThey are listed here.\n\n", ""],
    ["### Reviews\n\nA file may hold these.\nThey are ignored.\n\n", ""],
    ["### Reviews\n\n", "\nSince 2.0 `review.x` is read and ignored.\n"],
  ])("words around its table, %p and %p, are more", (before, after) => {
    const rows = `| Setting | Default |\n|---|---|\n| \`review.x\` | ${plain} |\n`;
    expect(readEntry(rows, "review.x").more).toBe(false);
    expect(readEntry(`${before}${rows}${after}`, "review.x")).toMatchObject({
      ignored: "not-stated",
      more: true,
    });
    const apart = `## Retired\n\nOld ones.\n\n## Reviews\n\n${rows}\n## Ignored\n`;
    expect(readEntry(apart, "review.x").more).toBe(false);
  });

  test("a column for a case makes no statement of every case", () => {
    const entry = rowOf(
      "Setting | Default | With reviews off",
      "`review.x` | `6h` | ignored",
    );
    expect(entry.more).toBe(true);
  });
});

test("rows in the form this repository writes them are read", () => {
  const rows = table(
    "| `progress_review.enabled` | `false`; runs the host's progress review on each owned repository. A repository whose epic label does not read leaves that source missing |",
    "| `progress_review.every` | `6h`; how long after the last review the next scheduled one is due: a positive duration such as `90m` or `6h` |",
    "| `steward.enabled` | `false`; enables the host's [steward](skills/steward/README.md). A record a person took is never read |",
    "| `steward.every` | none; still read as a duration, so a file that sets it keeps loading, and ignored. A pass starts when the backlog holds a member no earlier pass saw |",
  );
  const read = (name: string) => {
    const { default: stated, ignored } = readEntry(rows, name);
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
  const retired =
    "| Setting | Default | Meaning |\n|---|---|---|\n| `dispatch.epic_width` | retired | Accepted with any value and ignored. The dispatch receipt points to `dispatch.overlap` |";
  expect(readEntry(retired, "dispatch.epic_width").ignored).toBe("stated");
});
