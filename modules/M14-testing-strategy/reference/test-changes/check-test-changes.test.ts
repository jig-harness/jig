import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";

const gate = join(import.meta.dir, "check-test-changes.ts");
const file = (path: string, ...cases: string[]) =>
  `<testsuite name="${path}" file="${path}">${cases.join("")}</testsuite>`;
const junit = (...suites: string[]) =>
  `<testsuites>${suites.join("")}</testsuites>`;
const ran = (name: string, attributes = "") =>
  `<testcase name="${name}" ${attributes}/>`;
const skipped = (name: string) =>
  `<testcase name="${name}"><skipped/></testcase>`;

function compare(
  base: string | Uint8Array,
  head: string | Uint8Array | null,
  ...args: string[]
) {
  const dir = mkdtempSync(join(tmpdir(), "jig-test-changes-"));
  try {
    const basePath = join(dir, "base.xml");
    const headPath = join(dir, "head.xml");
    writeFileSync(basePath, base);
    if (head !== null) writeFileSync(headPath, head);
    const child = Bun.spawnSync(
      [process.execPath, gate, "--base", basePath, "--head", headPath, ...args],
      {
        cwd: dir,
        env: { ...process.env, GITHUB_ACTIONS: "false" },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 3_000,
      },
    );
    return {
      exitCode: child.exitCode,
      stdout: child.stdout.toString(),
      stderr: child.stderr.toString(),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("names removals, new names, skips and assertion reductions without failing the run", () => {
  const base = junit(
    file(
      "order.test.ts",
      ran("removed"),
      ran("old title"),
      ran("now skipped"),
      ran("weaker", 'assertions="3"'),
      ran("unknown", 'assertions="9"'),
      skipped("always skipped"),
    ),
  );
  const head = junit(
    file(
      "order.test.ts",
      ran("new title"),
      skipped("now skipped"),
      ran("weaker", 'assertions="1"'),
      ran("unknown"),
    ),
  );
  const result = compare(base, head);
  expectSpawnExit(result, 0);
  expect(result.stdout).toContain("| Gone · old title | New · new title |");
  expect(result.stdout).toContain("Gone · removed");
  expect(result.stdout).toContain("Skipped · now skipped");
  expect(result.stdout).toContain("weaker (3 → 1)");
  expect(result.stdout).not.toContain("unknown");
  expect(result.stdout).not.toContain("always skipped");
});

test("observed moves account for same names even into a newly reported file", () => {
  const base = junit(
    file(
      "shared.test.ts",
      ran("file move"),
      ran("suite move", 'classname="old"'),
    ),
  );
  const head = junit(
    file("destination.test.ts", ran("file move"), ran("head only")),
    file("shared.test.ts", ran("suite move", 'classname="new"')),
  );
  const result = compare(base, head);
  expectSpawnExit(result, 0);
  expect(result.stdout).not.toContain("file move");
  expect(result.stdout).not.toContain("suite move");
  expect(result.stdout).not.toContain("head only");
  expect(result.stdout).toContain("1 common file");
});

test("partial runs report changes only inside the common file coverage", () => {
  const base = junit(
    file("shared.test.ts", ran("stays"), ran("gone here")),
    file("base-only.test.ts", ran("base only")),
  );
  const head = junit(
    file("shared.test.ts", ran("stays")),
    file("head-only.test.ts", ran("head only")),
  );
  const result = compare(base, head);
  expectSpawnExit(result, 0);
  expect(result.stdout).toContain("Gone · gone here");
  expect(result.stdout).not.toContain("base only");
  expect(result.stdout).not.toContain("head only");

  const full = compare(base, head, "--full");
  expectSpawnExit(full, 0);
  expect(full.stdout).toContain("Gone · base only");
  expect(full.stdout).toContain("New · head only");
});

test("one head case accounts for at most one base case with the same name", () => {
  const base = junit(file("same.test.ts", ran("example"), ran("example")));
  const head = junit(file("same.test.ts", ran("example")));
  const result = compare(base, head);
  expectSpawnExit(result, 0);
  expect(result.stdout.match(/Gone · example/g)).toEqual(["Gone · example"]);
  expect(result.stdout).not.toContain("New · example");
});

test("case-level file paths and explicit root prefixes describe the same file", () => {
  const base =
    '<testsuite><testcase name="old" file="/before/a.test.ts"/></testsuite>';
  const head =
    '<testsuite><testcase name="new" file="/after/a.test.ts"/></testsuite>';
  const result = compare(
    base,
    head,
    "--base-root",
    "/before",
    "--head-root",
    "/after",
  );
  expectSpawnExit(result, 0);
  expect(result.stdout).toContain("| Gone · old | New · new |");
});

test.each([
  [
    "incomplete inventory",
    '<testsuite file="a.test.ts" tests="2"><testcase name="x"/></testsuite>',
    "declares 2 tests but lists 1",
  ],
  [
    "invalid assertion count",
    '<testsuite file="a.test.ts"><testcase name="x" assertions="-1"/></testsuite>',
    "invalid assertions count",
  ],
  ["missing", null, "did not write it"],
  ["empty", " \n ", "report is empty"],
  ["testless", junit(file("orders.test.ts")), "lists no test case"],
  ["cut off", '<testsuite><testcase name="unfinished">', "never closed"],
  [
    "malformed",
    '<testsuite><testcase name="x" name="y"/></testsuite>',
    "attribute name is repeated",
  ],
  ["not JUnit", "<report/>", "root element is <report>"],
  [
    "no file identity",
    '<testsuite><testcase name="x"/></testsuite>',
    "file attribute",
  ],
] as const)(
  "%s report names the reason and fails the comparison",
  (_label, head, reason) => {
    const result = compare(
      junit(file("orders.test.ts", ran("reads orders"))),
      head,
    );
    expectSpawnExit(result, 2);
    expect(result.stderr).toContain("head report");
    expect(result.stderr).toContain(reason);
    expect(result.stdout).toBe("");
  },
);

test("reordering repeated names does not create an assertion drop", () => {
  const one = ran("example", 'assertions="1"');
  const two = ran("example", 'assertions="2"');
  const result = compare(
    junit(file("same.test.ts", one, two)),
    junit(file("same.test.ts", two, one)),
  );
  expectSpawnExit(result, 0);
  expect(result.stdout).not.toContain("example");
});

test("a failed case ran and zero is a reported assertion count", () => {
  const base = junit(
    file(
      "same.test.ts",
      '<testcase name="example" assertions="2"><failure/></testcase>',
    ),
  );
  const head = junit(file("same.test.ts", ran("example", 'assertions="0"')));
  const result = compare(base, head);
  expectSpawnExit(result, 0);
  expect(result.stdout).toContain("example (2 → 0)");
});

test("matches moves across files from different reports of the same run", () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-test-change-shards-"));
  try {
    const baseShard = join(dir, "base-next.xml");
    const headShard = join(dir, "head-next.xml");
    writeFileSync(baseShard, junit(file("b.test.ts", ran("there"))));
    writeFileSync(
      headShard,
      junit(file("b.test.ts", ran("there"), ran("moves"))),
    );
    const result = compare(
      junit(file("a.test.ts", ran("stays"), ran("moves"))),
      junit(file("a.test.ts", ran("stays"))),
      "--base",
      baseShard,
      "--head",
      headShard,
    );
    expectSpawnExit(result, 0);
    expect(result.stdout).toContain("2 common file");
    expect(result.stdout).toContain("No test changes in scope");
    expect(result.stdout).not.toContain("moves");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shows the suite when a name is used in two groups in one file", () => {
  const earlier =
    '<testsuite name="first group"><testcase name="repeated"/></testsuite>';
  const later =
    '<testsuite name="second group"><testcase name="repeated"/></testsuite>';
  const result = compare(
    junit(file("a.test.ts", earlier, later)),
    junit(file("a.test.ts", later)),
  );
  expectSpawnExit(result, 0);
  expect(result.stdout).toContain("Gone · repeated \\[first group\\]");
  expect(result.stdout).not.toContain("second group");
});

const group = (name: string, body: string, path = "a.test.ts") =>
  `<testsuite name="${name}" file="${path}">${body}</testsuite>`;

function expectRefused(result: ReturnType<typeof compare>, reason: string) {
  expectSpawnExit(result, 2);
  expect(result.stderr).toContain(reason);
  expect(result.stdout).toBe("");
}

test("names the newly skipped case when same-title cases swap outcomes between outer suites", () => {
  const result = compare(
    junit(group("A", ran("same")), group("B", skipped("same"))),
    junit(group("B", ran("same")), group("A", skipped("same"))),
  );
  expectSpawnExit(result, 0);
  expect(result.stdout).toContain("Skipped · same \\[A\\]");
  expect(result.stdout).not.toContain("same \\[B\\]");
});

test("names undecided duplicate assertion changes in either report order", () => {
  const report = (counts: number[]) =>
    junit(
      file(
        "a.test.ts",
        ...counts.map((count) => ran("row", `assertions="${count}"`)),
      ),
    );
  const first = compare(report([1, 2, 4]), report([1, 3, 5]));
  const reversed = compare(report([4, 2, 1]), report([5, 3, 1]));
  expectSpawnExit(first, 0);
  expectSpawnExit(reversed, 0);
  expect(first.stdout).toBe(reversed.stdout);
  expect(first.stdout).toContain("Undecided · row");
  expect(first.stdout).toContain("2 assertions");
  expect(first.stdout).toContain("3 assertions");
  expect(first.stdout).toContain("4 assertions");
  expect(first.stdout).toContain("5 assertions");
  expect(first.stdout).not.toContain("Fewer assertions ·");
});

test("names all contenders when both renamed suites could own the same test title", () => {
  const nested = (left: string, right: string) =>
    junit(
      file(
        "a.test.ts",
        group(left, ran("same")),
        group(right, skipped("same")),
      ),
    );
  const result = compare(nested("A", "B"), nested("new B", "new A"));
  expectSpawnExit(result, 0);
  expect(result.stdout).toContain("Undecided ·");
  for (const name of ["A", "B", "new A", "new B"])
    expect(result.stdout).toContain(`same \\[${name}\\]`);
  expect(result.stdout).not.toContain("Skipped · same");
});

// The path-alias case needs permission to create a file symlink in the test's temp directory.
function canCreateFileSymlink(): boolean {
  const dir = mkdtempSync(join(tmpdir(), "jig-test-change-link-probe-"));
  try {
    symlinkSync(gate, join(dir, "link"), "file");
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (
      code === "EPERM" ||
      code === "EACCES" ||
      code === "ENOTSUP" ||
      code === "ENOSYS"
    )
      return false;
    throw error;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const kind of [
  "same argument",
  "path alias",
  "copied report",
  "reserialized report",
]) {
  test.skipIf(kind === "path alias" && !canCreateFileSymlink())(
    `refuses a repeated head input via ${kind} before it can hide a removal`,
    () => {
      const dir = mkdtempSync(join(tmpdir(), "jig-test-change-repeat-"));
      try {
        const once = junit(file("a.test.ts", ran("example")));
        const shard = join(dir, "shard.xml");
        const other = join(dir, "other.xml");
        writeFileSync(shard, once);
        if (kind === "path alias") symlinkSync(shard, other, "file");
        if (kind === "copied report") writeFileSync(other, once);
        if (kind === "reserialized report") writeFileSync(other, `${once}\n`);
        const base = junit(file("a.test.ts", ran("example"), ran("example")));
        const result =
          kind === "same argument"
            ? compare(base, once, "--head", "head.xml")
            : compare(
                base,
                junit(file("b.test.ts", ran("other"))),
                "--head",
                shard,
                "--head",
                other,
              );
        expectRefused(result, "head report");
        expect(result.stderr).toContain("repeats another report");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
}

test.each(["0", "-1", "bogus", "", "2", "9007199254740993"])(
  "refuses a declared tests count of %j on the root or a nested suite",
  (count) => {
    const base = junit(file("a.test.ts", ran("x")));
    const cases = file("a.test.ts", ran("x"));
    for (const head of [
      `<testsuites tests="${count}">${cases}</testsuites>`,
      junit(
        file(
          "a.test.ts",
          `<testsuite name="inner" tests="${count}">${ran("x")}</testsuite>`,
        ),
      ),
      `<testsuite file="a.test.ts" tests="${count}">${ran("x")}</testsuite>`,
    ]) {
      const result = compare(base, head);
      expectRefused(result, "head report");
      expect(result.stderr).toMatch(
        /invalid tests count|declares .* tests but lists/,
      );
    }
  },
);

test("refuses malformed UTF-8 bytes on either side", () => {
  const valid = junit(file("a.test.ts", ran("valid")));
  const invalid = new TextEncoder().encode(valid);
  invalid[valid.indexOf("valid")] = 0xff;
  expectRefused(compare(invalid, valid), "base report");
  const result = compare(valid, invalid);
  expectRefused(result, "head report");
  expect(result.stderr).toContain("invalid UTF-8");
});

test("refuses a report file outside an explicit checkout root", () => {
  const result = compare(
    junit(file("/before/a.test.ts", ran("kept"), ran("gone"))),
    junit(file("/after/a.test.ts", ran("kept"))),
    "--base-root",
    "/before",
    "--head-root",
    "/stale",
  );
  expectRefused(result, "head report");
  expect(result.stderr).toContain('"/after/a.test.ts" is outside');
});

test("uses a usable outer path past blank testcase and inner suite paths", () => {
  const base = junit(file("a.test.ts", ran("kept"), ran("gone")));
  const head = junit(
    file(
      "a.test.ts",
      `<testsuite file=" ">${ran("kept", 'file=" "')}</testsuite>`,
    ),
  );
  const result = compare(base, head);
  expectSpawnExit(result, 0);
  expect(result.stdout).toContain("Gone · gone");
});

test("names a moved weakening when only the destination is common", () => {
  const result = compare(
    junit(
      file("old.test.ts", ran("moves")),
      file("shared.test.ts", ran("stays")),
    ),
    junit(file("shared.test.ts", skipped("moves"), ran("stays"))),
  );
  expectSpawnExit(result, 0);
  expect(result.stdout).toContain("Skipped · moves");
  expect(result.stdout).toContain("from old.test.ts");
});

test.each([
  "(unhandled error)",
  "(worker crashed)",
  "(interrupted)",
  "(aborted)",
])(
  "refuses a Bun runner failure record %s in place of a test inventory",
  (name) => {
    const base = junit(file("a.test.ts", ran("proper")));
    const head = `<testsuites name="bun test" tests="1">${file(
      "a.test.ts",
      `<testcase name="${name}" classname="" time="0" file="a.test.ts" assertions="0"><failure type="Error" message="runner failure"/></testcase>`,
    )}</testsuites>`;
    expectRefused(compare(base, head), "runner failure record");
  },
);

test("identifies which of two classes in the same suite lost a repeated title", () => {
  const first = ran("same", 'classname="First"');
  const second = ran("same", 'classname="Second"');
  const result = compare(
    junit(file("a.test.ts", group("both", first + second))),
    junit(file("a.test.ts", group("both", second))),
  );
  expectSpawnExit(result, 0);
  expect(result.stdout).toContain("Gone · same \\[both › First\\]");
  expect(result.stdout).not.toContain("Second");
});

const counted = (name: string, count: number) =>
  ran(name, `assertions="${count}"`);

test("reciprocal file moves retain suite identity and name the newly skipped case", () => {
  const result = compare(
    junit(group("A", ran("same")), group("B", skipped("same"), "b.test.ts")),
    junit(group("B", ran("same")), group("A", skipped("same"), "b.test.ts")),
  );
  expectSpawnExit(result, 0);
  expect(result.stdout).toContain("Skipped · same \\[A\\] (in b.test.ts)");
  expect(result.stdout).not.toContain("Skipped · same \\[B\\]");
});

test("reciprocal file moves retain suite identity and name the assertion drop", () => {
  const result = compare(
    junit(
      group("A", counted("same", 3)),
      group("B", counted("same", 1), "b.test.ts"),
    ),
    junit(
      group("B", counted("same", 3)),
      group("A", counted("same", 1), "b.test.ts"),
    ),
  );
  expectSpawnExit(result, 0);
  expect(result.stdout).toContain(
    "Fewer assertions · same \\[A\\] (3 → 1) (in b.test.ts)",
  );
});

test("unchanged reciprocal moves stay quiet even when the moved cases have different counts", () => {
  const a = counted("same", 3);
  const b = counted("same", 1);
  const result = compare(
    junit(group("A", a), group("B", b, "b.test.ts")),
    junit(group("B", b), group("A", a, "b.test.ts")),
  );
  expectSpawnExit(result, 0);
  expect(result.stdout).toContain("No test changes in scope.");
});

test("stable suite moves expose weakening at the only common destination", () => {
  const stays = file("c.test.ts", ran("stays"));
  const result = compare(
    junit(
      group("A", counted("same", 4)),
      group("B", counted("same", 4), "b.test.ts"),
      stays,
    ),
    junit(
      group("A", counted("same", 1), "c.test.ts"),
      group("B", counted("same", 4), "d.test.ts"),
      stays,
    ),
  );
  expectSpawnExit(result, 0);
  expect(result.stdout).toContain("1 common file");
  expect(result.stdout).toContain("Ran · same \\[A\\] (from a.test.ts)");
  expect(result.stdout).toContain("Fewer assertions · same \\[A\\] (4 → 1)");
  expect(result.stdout).not.toMatch(/New ·|Gone ·|Undecided ·|same \\\[B\\\]/);
});

test("a stable move resolves before a same-file suite rename with the same title", () => {
  const result = compare(
    junit(
      group("A", counted("same", 4)),
      group("B", counted("same", 4), "b.test.ts"),
    ),
    junit(group("Renamed A", skipped("same")), group("B", counted("same", 4))),
  );
  expectSpawnExit(result, 0);
  expect(result.stdout).toContain(
    "| Ran · same \\[A\\] | Skipped · same \\[Renamed A\\] |",
  );
  expect(result.stdout).not.toMatch(/New ·|Gone ·|Undecided ·/);
});

test("distinct classes retain identity across files even when their titles agree", () => {
  const left = ran("same", 'classname="Left"');
  const right = ran("same", 'classname="Right"');
  const result = compare(
    junit(file("a.test.ts", left), file("b.test.ts", right)),
    junit(file("c.test.ts", right), file("d.test.ts", left)),
    "--full",
  );
  expectSpawnExit(result, 0);
  expect(result.stdout).toContain("No test changes in scope.");
});

test("a common endpoint exposes all names in an undecided move", () => {
  const stays = file("c.test.ts", ran("stays"));
  const result = compare(
    junit(
      group("A", counted("same", 4)),
      group("B", counted("same", 2), "b.test.ts"),
      stays,
    ),
    junit(
      group("C", counted("same", 1), "c.test.ts"),
      group("D", counted("same", 4), "d.test.ts"),
      stays,
    ),
  );
  expectSpawnExit(result, 0);
  expect(result.stdout).toContain("**c.test.ts**");
  expect(result.stdout).toContain("Undecided ·");
  for (const name of ["A", "B", "C", "D"])
    expect(result.stdout).toContain(`same \\[${name}\\]`);
  expect(result.stdout).not.toMatch(/New ·|Gone ·|Fewer assertions ·/);
});

test("a matching count cannot hide undecided changes in repeated rows", () => {
  const five = counted("row", 5);
  const result = compare(
    junit(file("a.test.ts", five, counted("row", 2))),
    junit(file("a.test.ts", counted("row", 3), five)),
  );
  expectSpawnExit(result, 0);
  expect(result.stdout).toContain("Undecided · row");
  for (const count of [2, 3, 5])
    expect(result.stdout).toContain(`${count} assertions`);
});

test("changed rows have the same order when both reports reorder their cases", () => {
  const base = (names: string[]) =>
    junit(file("a.test.ts", ...names.map((name) => ran(name))));
  const head = (names: string[]) =>
    junit(file("a.test.ts", ...names.map(skipped)));
  const first = compare(base(["alpha", "beta"]), head(["alpha", "beta"]));
  const second = compare(base(["beta", "alpha"]), head(["beta", "alpha"]));
  expectSpawnExit(first, 0);
  expectSpawnExit(second, 0);
  expect(first.stdout).toBe(second.stdout);
  expect(first.stdout.match(/Skipped · \w+/g)).toEqual([
    "Skipped · alpha",
    "Skipped · beta",
  ]);
});

test("relative checkout roots resolve from the working directory", () => {
  const path = join(tmpdir(), "a.test.ts");
  const result = compare(
    junit(file(path, ran("stays"), ran("gone"))),
    junit(file(path, ran("stays"))),
    "--base-root",
    "..",
    "--head-root",
    "..",
  );
  expectSpawnExit(result, 0);
  expect(result.stdout).toContain("Gone · gone");
  expect(result.stdout).toContain("**a.test.ts**");
});

test("Bun distinguishes a real test named (aborted) from an import failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-test-change-bun-"));
  const source = join(dir, "native.test.ts");
  const generate = (code: string, exitCode: number) => {
    writeFileSync(source, code);
    const child = Bun.spawnSync(
      [
        process.execPath,
        "test",
        "./native.test.ts",
        "--reporter=junit",
        "--reporter-outfile=report.xml",
      ],
      { cwd: dir, stdout: "pipe", stderr: "pipe", timeout: 3_000 },
    );
    expectSpawnExit(child, exitCode);
    return Bun.file(join(dir, "report.xml")).text();
  };
  try {
    const testSource =
      'import { test, expect } from "bun:test"; test("(aborted)", () => expect(1).toBe(';
    const base = await generate(`${testSource}1));`, 0);
    const failed = await generate(`${testSource}2));`, 1);
    const broken = await generate('import "./missing-module.ts";', 1);
    const ordinary = compare(base, failed);
    expectSpawnExit(ordinary, 0);
    expect(ordinary.stdout).toContain("No test changes in scope.");
    expectRefused(compare(base, broken), "runner failure record");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a class label that repeats the source path does not hide a suite's move", () => {
  const a = 'classname="a.test.ts" assertions="4"';
  const b = 'classname="b.test.ts" assertions="1"';
  const result = compare(
    junit(group("A", ran("same", a)), group("B", ran("same", b), "b.test.ts")),
    junit(group("B", ran("same", a)), group("A", ran("same", b), "b.test.ts")),
  );
  expectSpawnExit(result, 0);
  expect(result.stdout).toContain(
    "Fewer assertions · same \\[A\\] (4 → 1) (in b.test.ts)",
  );
});

test("undecided stable-identity contenders do not consume a weaker same-title match", () => {
  const result = compare(
    junit(
      group("A", counted("same", 4)),
      group("A", counted("same", 1), "b.test.ts"),
      group("Old", ran("same"), "c.test.ts"),
    ),
    junit(
      group("A", counted("same", 2), "d.test.ts"),
      group("Renamed", skipped("same"), "c.test.ts"),
    ),
    "--full",
  );
  expectSpawnExit(result, 0);
  expect(result.stdout).toContain("Undecided · same \\[A\\]");
  expect(result.stdout).toContain(
    "| Ran · same \\[Old\\] | Skipped · same \\[Renamed\\] |",
  );
  expect(result.stdout).not.toMatch(/New ·|Gone ·|Fewer assertions ·/);
});

test("exchanging run and skip between indistinguishable rows preserves the observation", () => {
  const result = compare(
    junit(file("a.test.ts", ran("row"), skipped("row"))),
    junit(file("a.test.ts", skipped("row"), ran("row"))),
  );
  expectSpawnExit(result, 0);
  expect(result.stdout).toContain("No test changes in scope.");
});

test("a reused full name and a new same-title row do not establish which test moved", () => {
  const same = group("Original", counted("same", 4));
  const result = compare(
    junit(same),
    junit(same, group("Other", skipped("same"))),
  );
  expectSpawnExit(result, 0);
  expect(result.stdout).toContain("New · same \\[Other\\]");
  expect(result.stdout).not.toMatch(/Gone ·|Skipped ·|Fewer assertions ·/);
});
