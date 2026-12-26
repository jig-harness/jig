import { afterAll, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  assertFaultWorkersExitTwo,
  assertSignalsLeaveNoProcess,
  calibrateSmallSlowBatch,
  copyRecordDependencies,
  copyShippedLib,
  goneWithin,
  runScriptCall,
  slowParserCodeMarkdown,
  slowPostParserFactsMarkdown,
  spawnScriptCall,
  survivingDescendants,
  writeFaultWorkers,
} from "../../../../lib/test-helpers/markdown-limit-fixtures.ts";
import {
  type Fact,
  parseRegistry,
  phrasingPattern,
  scanProse,
} from "./check-registered-facts.ts";

const gate = join(import.meta.dir, "check-registered-facts.ts"),
  fixture = join(import.meta.dir, "fixture");

function run(args: string[], cwd = fixture) {
  const result = Bun.spawnSync([process.execPath, gate, ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

const cases: [string, string[], number][] = [
  ["every stated copy agrees", ["facts.yaml", "instructions.md"], 0],
  [
    "several files at once",
    ["facts.yaml", "instructions.md", "registered.md"],
    0,
  ],
  ["a stated copy disagrees", ["facts.yaml", "stated-drift.md"], 1],
  ["a phrasing without N", ["facts-malformed.yaml", "instructions.md"], 2],
  [
    "a registry that declares nothing",
    ["facts-no-facts.yaml", "instructions.md"],
    2,
  ],
  [
    "a derive command that fails",
    ["facts-command-fails.yaml", "instructions.md"],
    2,
  ],
  [
    "a derive command whose output may be cut off",
    ["facts-command-incomplete.yaml", "instructions.md"],
    2,
  ],
  [
    "a derive command that prints no count",
    ["facts-not-a-count.yaml", "instructions.md"],
    2,
  ],
  [
    "a files glob that matches nothing",
    ["facts-no-match.yaml", "instructions.md"],
    2,
  ],
  ["a missing registry", ["no-such.yaml", "instructions.md"], 2],
  ["a missing prose file", ["facts.yaml", "no-such.md"], 2],
  ["an empty prose file", ["facts.yaml", "empty.md"], 2],
  ["a prose file that is a directory", ["facts.yaml", "guides"], 2],
];
for (const [name, args, code] of cases)
  test(`${name} exits ${code}`, () => expectSpawnExit(run(args), code));

test("drift names the copy, the derived value and the source, once per copy", () => {
  const result = run(["facts.yaml", "stated-drift.md"]);
  expectSpawnExit(result, 1);
  const lines = result.stderr.trim().split("\n");
  expect(lines).toHaveLength(2);
  expect(lines[0]).toBe(
    'stated-drift.md:3: [registered-fact] states "7 guides total", but guides (guides/**/*.md) has 3',
  );
  expect(lines[1]).toContain("restate it as 3");
  expect(result.stdout).toContain("guides derives to 3 from guides/**/*.md");
  expect(result.stdout).toContain("tools derives to 2 from `echo 2`");
});

test("a pass counts the stated copies; a fact nobody states is not a finding", () => {
  expect(run(["facts.yaml", "instructions.md"]).stdout).toContain(
    "OK — 2 stated copies of 2 fact(s) in 1 file(s); none disagrees",
  );
  expect(run(["facts.yaml", "guides/setup.md"]).stdout).toContain(
    "OK — 0 stated copies of 2 fact(s)",
  );
});

test("--root resolves the registry, the globs, the command and the prose", () => {
  expectSpawnExit(
    run(["--root", fixture, "facts.yaml", "instructions.md"], import.meta.dir),
    0,
  );
  expectSpawnExit(run(["facts.yaml", "instructions.md"], import.meta.dir), 2);
});

test("could-not-check says why", () => {
  expect(run(["facts-no-match.yaml", "instructions.md"]).stderr).toContain(
    "a wrong glob, not an empty set",
  );
  expect(run(["facts-not-a-count.yaml", "instructions.md"]).stderr).toContain(
    'printed "many", not a count',
  );
  expect(run(["facts-past-2-53.yaml", "instructions.md"]).stderr).toContain(
    "printed 9007199254740993, past 2^53",
  );
  expect(run(["facts-command-fails.yaml", "instructions.md"]).stderr).toContain(
    'the command of "tools" exited 3',
  );
  expect(
    run(["facts-command-incomplete.yaml", "instructions.md"]).stderr,
  ).toContain("the count may be cut off");
});

test("usage errors never pass", () => {
  expectSpawnExit(run([]), 2);
  expectSpawnExit(run(["facts.yaml"]), 2);
  expectSpawnExit(run(["--root"]), 2);
  expectSpawnExit(run(["--bogus", "facts.yaml", "instructions.md"]), 2);
});

test("parseRegistry refuses what it cannot derive or recognize", () => {
  const bad = (text: string, reason: string) =>
    expect(() => parseRegistry(text)).toThrow(reason);
  bad("", "empty");
  bad("facts: [", "not YAML");
  bad("other: 1", "non-empty `facts:` list");
  bad("facts:\n  - files: a\n    phrasings: [N a]", "needs an id");
  bad(
    "facts:\n  - id: a\n    phrasings: [N a]",
    "exactly one of files, command",
  );
  bad(
    "facts:\n  - id: a\n    files: a\n    command: b\n    phrasings: [N a]",
    "exactly one of files, command",
  );
  bad("facts:\n  - id: a\n    files: a\n    phrasings: []", "phrasings");
  bad(
    "facts:\n  - id: a\n    files: a\n    phrasings: [N a N]",
    "exactly one N",
  );
  bad(
    "facts:\n  - id: a\n    files: a\n    phrasings: [N a]\n    extra: 1",
    "unknown field extra",
  );
  bad(
    "facts:\n  - id: a\n    files: a\n    phrasings: [N a]\n  - id: a\n    files: b\n    phrasings: [N b]",
    "declared twice",
  );
  bad(
    "facts:\n  - id: a\n    command: echo 1\n    exclude: [x]\n    phrasings: [N a]",
    "exclude goes with files",
  );
  const [fact] = parseRegistry(
    "facts:\n  - id: a\n    files: a/*.md\n    phrasings: [N a total]",
  );
  expect(fact?.source).toEqual({ files: ["a/*.md"], exclude: [] });
});

test("a phrasing matches whole words, any case and spacing, and captures the number", () => {
  const match = (phrasing: string, text: string) =>
    [...text.matchAll(phrasingPattern(phrasing))].map((m) => m[1]);
  expect(match("N guides total", "3 guides total; 13  Guides Total")).toEqual([
    "3",
    "13",
  ]);
  expect(match("N guides total", "13 guides totals; 3 guides-total")).toEqual(
    [],
  );
  expect(match("a total of N guides", "a total of 4 guides")).toEqual(["4"]);
  expect(match("N (approx.) guides", "7 (approx.) guides")).toEqual(["7"]);
});

test("scanProse skips code and reports every drifted copy", () => {
  const fact: Fact = {
    id: "g",
    source: { files: ["g"], exclude: [] },
    phrasings: ["N guides total"],
  };
  const { stated, findings } = scanProse(
    "3 guides total\n`9 guides total` 8 guides total\n```\n7 guides total\n```\n",
    new Map([[fact, 3]]),
    "f.md",
  );
  expect(stated).toBe(2);
  expect(findings.map((f) => [f.line, f.problem])).toEqual([
    [2, 'states "8 guides total", but g (g) has 3'],
  ]);
});

test("each files glob must match a file, not only their union", () => {
  const result = run(["facts-glob-partly-wrong.yaml", "instructions.md"]);
  expectSpawnExit(result, 2);
  expect(result.stderr).toContain('the files glob "recpies/**/*.md"');
});

test("a derive command is one string, never a list", () => {
  const result = run(["facts-command-list.yaml", "instructions.md"]);
  expectSpawnExit(result, 2);
  expect(result.stderr).toContain("must be one command, as a string");
});

test("N beside punctuation is a placeholder in both validation and matching", () => {
  const match = (phrasing: string, text: string) =>
    [...text.matchAll(phrasingPattern(phrasing))].map((m) => m[1]);
  expect(match("(N) guides total", "(7) guides total")).toEqual(["7"]);
  expect(match("N, guides total", "7, guides total")).toEqual(["7"]);
  expect(match("N: guides", "7: guides; 17: guides")).toEqual(["7", "17"]);
  const [fact] = parseRegistry(
    "facts:\n  - id: a\n    files: a\n    phrasings: ['(N) a']",
  );
  expect(fact?.phrasings).toEqual(["(N) a"]);
});

test("scanProse compares a stated number exactly, past 2^53 too", () => {
  const fact: Fact = {
    id: "g",
    source: { files: ["g"], exclude: [] },
    phrasings: ["N guides total"],
  };
  const { findings } = scanProse(
    "9007199254740993 guides total. 007 guides total.",
    new Map([[fact, 9007199254740992]]),
    "f.md",
  );
  expect(findings.map((f) => f.problem)).toEqual([
    'states "9007199254740993 guides total", but g (g) has 9007199254740992',
    'states "007 guides total", but g (g) has 9007199254740992',
  ]);
});

test("scanProse sees a phrasing wrapped across lines and counts a copy once", () => {
  const fact: Fact = {
    id: "g",
    source: { files: ["g"], exclude: [] },
    phrasings: ["N guides total", "There are N guides total"],
  };
  const { stated, findings } = scanProse(
    "Intro.\nThere are 7 guides\ntotal, and 7\nguides total.\n",
    new Map([[fact, 3]]),
    "f.md",
  );
  expect(stated).toBe(2);
  expect(findings.map((f) => [f.line, f.problem])).toEqual([
    [2, 'states "7 guides total", but g (g) has 3'],
    [3, 'states "7 guides total", but g (g) has 3'],
  ]);
});

test("a backtick run with a backtick in its info string is a code span, not a fence", () => {
  const fact: Fact = {
    id: "g",
    source: { files: ["g"], exclude: [] },
    phrasings: ["N guides total"],
  };
  const { findings } = scanProse(
    "```example```\n7 guides total\n",
    new Map([[fact, 3]]),
    "f.md",
  );
  expect(findings.map((f) => f.line)).toEqual([2]);
});

test("a code span may cross a line but not a blank one", () => {
  const fact: Fact = {
    id: "g",
    source: { files: ["g"], exclude: [] },
    phrasings: ["N guides total"],
  };
  const { findings } = scanProse(
    "see `7\nguides total` here\n7 guides total\n\n`7 guides\n\ntotal`\n",
    new Map([[fact, 3]]),
    "f.md",
  );
  expect(findings.map((f) => f.line)).toEqual([3, 5]);
});

test("a code span crosses one line however the line ends", () => {
  const fact: Fact = {
    id: "g",
    source: { files: ["g"], exclude: [] },
    phrasings: ["N guides total"],
  };
  for (const end of ["\n", "\r\n", "\r"]) {
    const { findings } = scanProse(
      `see \`7${end}guides total\` here${end}`,
      new Map([[fact, 3]]),
      "f.md",
    );
    expect(findings).toEqual([]);
  }
});

test("a code span stops at a blank line however the lines end", () => {
  const fact: Fact = {
    id: "g",
    source: { files: ["g"], exclude: [] },
    phrasings: ["N guides total"],
  };
  for (const end of ["\r\n", "\r"]) {
    const { findings } = scanProse(
      `intro \`${end}${end}7 guides total${end}${end}end \`${end}`,
      new Map([[fact, 3]]),
      "f.md",
    );
    expect(findings.map((f) => f.problem)).toEqual([
      'states "7 guides total", but g (g) has 3',
    ]);
  }
});

test("a code span stays within its block", () => {
  const fact: Fact = {
    id: "g",
    source: { files: ["g"], exclude: [] },
    phrasings: ["N guides total"],
  };
  const blocks = [
    "# `Heading\n7 guides total\nend`\n",
    "a `b\n# 7 guides total `\n",
    "a `b\n***\n7 guides total `\n",
    "a `b\n| 7 guides total ` |\n| --- |\n",
    "| a |\n| --- |\n| `b |\n| 7 guides total ` |\n",
    "| a |\n| --- |\n| `b |\n- 7 guides total `\n",
    "- # `Heading\n  7 guides total `\n",
    "- a `b\n- 7 guides total `\n",
    "a `b\n1. 7 guides total `\n",
    "- a `b\n2. 7 guides total `\n",
    "> a `b\n> - 7 guides total `\n",
    "> > a `b\n> 2. 7 guides total `\n",
    "a `b\n- \n7 guides total `\n",
    "a `b\n> 7 guides total `\n",
    "a `b\n===\n7 guides total `\n",
  ];
  for (const text of blocks) {
    const { findings } = scanProse(text, new Map([[fact, 3]]), "f.md");
    expect(findings.length).toBe(1);
  }
  const within = [
    "- a `b\n  7 guides total `\n",
    "- a `b\n  2. 7 guides total `\n",
    "| a |\n| --- |\n| b |\n- `7 guides\n  total`\n",
    "a `b\n| 7 guides total ` |\n| --- | --- |\n",
    "a `b\n| 7 guides total ` | c |\n| --- |\n",
    "> a `b\n> 7 guides total `\n",
    "> a `b\n7 guides total `\n",
    "Example: `sample\n2. 7 guides total\nend`\n",
    "a `b\n| 7 guides total\nend `\n",
    "a `b\n| 7 guides total ` |\n",
    "> a `b\n> 2. 7 guides total `\n",
  ];
  for (const text of within) {
    const { findings } = scanProse(text, new Map([[fact, 3]]), "f.md");
    expect(findings).toEqual([]);
  }
});

test("a fence opened and closed on CRLF lines is code", () => {
  const fact: Fact = {
    id: "g",
    source: { files: ["g"], exclude: [] },
    phrasings: ["N guides total"],
  };
  const { findings } = scanProse(
    "~~~\r\n7 guides total\r\n~~~\r\n7 guides total\r\n",
    new Map([[fact, 3]]),
    "f.md",
  );
  expect(findings.map((f) => f.line)).toEqual([4]);
});

test("an escaped backtick opens no code span, and an escaped backslash does not escape it", () => {
  const fact: Fact = {
    id: "g",
    source: { files: ["g"], exclude: [] },
    phrasings: ["N guides total"],
  };
  const { findings } = scanProse(
    "a \\` 7 guides total \\` b\nc \\\\` 7 guides total ` d\n",
    new Map([[fact, 3]]),
    "f.md",
  );
  expect(findings.map((f) => f.line)).toEqual([1]);
});

test("scanProse masks inline code in shortcut and collapsed reference labels", () => {
  const fact: Fact = {
    id: "g",
    source: { files: ["g"], exclude: [] },
    phrasings: ["N guides total"],
  };
  for (const text of [
    "[`7 guides total`]\n\n[`7 guides total`]: https://example.com\n",
    "[`7 guides total`][]\n\n[`7 guides total`]: https://example.com\n",
    '[`7 guides\ntotal`]\n\n[`7 GUIDES TOTAL`]: https://example.com "Guides"\n',
    "[`7 guides total`] and [`7 guides total`][]\n\n[`7 guides total`]: <https://example.com>\n",
    "> [`7 guides total`]\n>\n> [`7 guides total`]: https://example.com\n",
  ]) {
    const { stated, findings } = scanProse(text, new Map([[fact, 3]]), "f.md");
    expect({ text, stated, findings }).toEqual({
      text,
      stated: 0,
      findings: [],
    });
  }
});

test("scanProse still masks an ordinary inline code sample after 100 code-labeled references", () => {
  const fact: Fact = {
    id: "g",
    source: { files: ["g"], exclude: [] },
    phrasings: ["N guides total"],
  };
  for (const suffix of ["", "[]"]) {
    const refs = Array.from(
      { length: 100 },
      (_, i) =>
        `[\`item ${i}\`]${suffix}\n\n[\`item ${i}\`]: https://example.com/${i}\n`,
    ).join("\n");
    const text = `${refs}\n\`7 guides total\`\n`;
    const { stated, findings } = scanProse(text, new Map([[fact, 3]]), "f.md");
    expect({ suffix, stated, findings }).toEqual({
      suffix,
      stated: 0,
      findings: [],
    });
  }
});

test("scanProse masks code spans in Unicode-folded, full-reference, and 999-byte reference labels", () => {
  const fact: Fact = {
    id: "g",
    source: { files: ["g"], exclude: [] },
    phrasings: ["N guides total"],
  };
  const maxLabel = `\`7 guides total\` ${"x".repeat(982)}`;
  for (const text of [
    "[Straße `7 guides total`]\n\n[STRASSE `7 guides total`]: /test\n",
    "[example][`7 guides total`]\n\n[`7 guides total`]: /test\n",
    `[${maxLabel}]\n\n[${maxLabel}]: /test\n`,
  ]) {
    const { stated, findings } = scanProse(text, new Map([[fact, 3]]), "f.md");
    expect({ text, stated, findings }).toEqual({
      text,
      stated: 0,
      findings: [],
    });
  }
});

const repoRoot = join(import.meta.dir, "../../../..");
const cliPath = join(repoRoot, "lib/cli.ts");
const boundedTemp = mkdtempSync(join(tmpdir(), "jig-reg-facts-limit-"));
afterAll(() => rmSync(boundedTemp, { recursive: true, force: true }));
const faultWorkers = writeFaultWorkers(join(boundedTemp, "fault-workers"));

function runBounded(
  args: string[],
  options: { limitMs?: number; workerUrl?: string },
  cwd: string,
  env?: Record<string, string | undefined>,
) {
  return runScriptCall({
    scriptPath: gate,
    exportName: "checkRegisteredFacts",
    cliPath,
    callArgs: [args, options],
    cwd,
    env,
  });
}

test("1 MiB stalled Markdown exits 2 within limit + 5 s, names the file, and prints no partial findings", async () => {
  const dir = mkdtempSync(join(boundedTemp, "slow-parser-"));
  cpSync(fixture, dir, { recursive: true });
  mkdirSync(join(dir, "docs"), { recursive: true });
  writeFileSync(join(dir, "docs/slow.md"), slowParserCodeMarkdown());
  const limitMs = 1_000;
  const result = await runBounded(
    ["facts.yaml", "stated-drift.md", "docs/slow.md"],
    { limitMs },
    dir,
  );
  expectSpawnExit(result, 2);
  expect(result.elapsedMs).toBeLessThan(limitMs + 5_000);
  expect(result.stderr).toContain(
    "registered-fact: could not check: reading the Markdown files took longer than 1 s; stopped in docs/slow.md; give the check fewer files per run",
  );
  expect(result.stderr).not.toContain("stated-drift.md");
  expect(result.stdout).toBe("");
  expect(await goneWithin(result.pid, 5_000)).toBe(true);
  expect(await survivingDescendants(result.pid)).toEqual([]);
}, 20_000);

test("post-parser stall exits 2 within limit + 5 s and names the file", async () => {
  const dir = mkdtempSync(join(boundedTemp, "slow-post-"));
  cpSync(fixture, dir, { recursive: true });
  mkdirSync(join(dir, "docs"), { recursive: true });
  writeFileSync(join(dir, "docs/post-slow.md"), slowPostParserFactsMarkdown());
  const limitMs = 1_000;
  const result = await runBounded(
    ["facts.yaml", "stated-drift.md", "docs/post-slow.md"],
    { limitMs },
    dir,
  );
  expectSpawnExit(result, 2);
  expect(result.elapsedMs).toBeLessThan(limitMs + 5_000);
  expect(result.stderr).toContain(
    "registered-fact: could not check: reading the Markdown files took longer than 1 s; stopped in docs/post-slow.md; give the check fewer files per run",
  );
  expect(result.stderr).not.toContain("stated-drift.md");
  expect(result.stdout).toBe("");
}, 20_000);

test("many small crafted files pass alone and hit the shared limit together", async () => {
  const batch = calibrateSmallSlowBatch("code");
  const dir = mkdtempSync(join(boundedTemp, "many-"));
  cpSync(fixture, dir, { recursive: true });
  mkdirSync(join(dir, "many"), { recursive: true });
  const files: string[] = [];
  for (let i = 0; i < batch.count; i++) {
    const rel = `many/small-${i}.md`;
    writeFileSync(join(dir, rel), batch.content);
    files.push(rel);
  }
  const single = await runBounded(
    ["facts.yaml", files[0] ?? ""],
    { limitMs: batch.limitMs },
    dir,
  );
  expectSpawnExit(single, 0);

  const combined = await runBounded(
    ["facts.yaml", ...files],
    { limitMs: batch.limitMs },
    dir,
  );
  expectSpawnExit(combined, 2);
  expect(combined.elapsedMs).toBeLessThan(batch.limitMs + 5_000);
  expect(combined.stderr).toMatch(
    /registered-fact: could not check: reading the Markdown files took longer than .+ s; stopped in many\/small-\d+\.md; give the check fewer files per run/,
  );
}, 30_000);

test("worker throw or exit without an answer gives exit 2, never 0", async () => {
  await assertFaultWorkersExitTwo(
    (workerUrl) =>
      runBounded(
        ["facts.yaml", "instructions.md"],
        { limitMs: 5_000, workerUrl },
        fixture,
      ),
    faultWorkers,
    "registered-fact",
    "instructions.md",
  );
}, 20_000);

test("ordinary long output past 100 KiB keeps every finding, and command: entries stay outside the Markdown limit", async () => {
  const dir = mkdtempSync(join(boundedTemp, "long-"));
  cpSync(fixture, dir, { recursive: true });
  writeFileSync(join(dir, "long-drift.md"), "7 guides total\n".repeat(1_200));
  const longRun = run(["facts.yaml", "long-drift.md"], dir);
  expectSpawnExit(longRun, 1);
  expect(longRun.stderr.length).toBeGreaterThan(100_000);
  const lines = longRun.stderr
    .trim()
    .split("\n")
    .filter((line) => line.includes("[registered-fact]"));
  expect(lines).toHaveLength(1_200);

  const bunExe = process.execPath.replaceAll("\\", "/");
  writeFileSync(
    join(dir, "slow-cmd-facts.yaml"),
    `facts:
  - id: tools
    command: "${bunExe} -e \x27await Bun.sleep(1200); console.log(2)\x27"
    phrasings: ["N tools listed"]
`,
  );
  const cmdRun = await runBounded(
    ["slow-cmd-facts.yaml", "instructions.md"],
    { limitMs: 700 },
    dir,
  );
  expectSpawnExit(cmdRun, 0);
  expect(cmdRun.stdout).toContain("tools derives to 2");
}, 20_000);

test("no process is left after SIGTERM or SIGKILL while reading Markdown", async () => {
  const dir = mkdtempSync(join(boundedTemp, "kill-"));
  cpSync(fixture, dir, { recursive: true });
  await assertSignalsLeaveNoProcess(
    (ready) =>
      spawnScriptCall({
        scriptPath: gate,
        exportName: "checkRegisteredFacts",
        cliPath,
        callArgs: [
          ["facts.yaml", "instructions.md"],
          { limitMs: 30_000, workerUrl: faultWorkers.stallReadyUrl },
        ],
        cwd: dir,
        env: { JIG_TEST_READY_FILE: ready },
      }),
    dir,
  );
}, 30_000);

test("adopter copy with lib/ and no node_modules finds the Worker and enforces the limit", async () => {
  const adopter = mkdtempSync(join(tmpdir(), "jig adopter facts "));
  try {
    copyShippedLib(repoRoot, join(adopter, "lib"));
    copyRecordDependencies(repoRoot, adopter);
    const scriptDir = join(
      adopter,
      "modules/M2-generated-artifact-freshness/reference/prose-facts",
    );
    mkdirSync(scriptDir, { recursive: true });
    const copiedGate = join(scriptDir, "check-registered-facts.ts");
    cpSync(gate, copiedGate);
    const copiedFixture = join(adopter, "fixture");
    cpSync(fixture, copiedFixture, { recursive: true });
    mkdirSync(join(copiedFixture, "docs"), { recursive: true });
    writeFileSync(
      join(copiedFixture, "docs/slow.md"),
      slowParserCodeMarkdown(),
    );

    expect(existsSync(join(adopter, "node_modules"))).toBe(false);
    expect(existsSync(join(adopter, "package.json"))).toBe(false);

    const pass = Bun.spawnSync(
      [process.execPath, copiedGate, "facts.yaml", "instructions.md"],
      { cwd: copiedFixture, stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(pass, 0, "adopter pass");
    expect(pass.stdout.toString()).toContain("OK — 2 stated copies");

    const drift = Bun.spawnSync(
      [process.execPath, copiedGate, "facts.yaml", "stated-drift.md"],
      { cwd: copiedFixture, stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(drift, 1, "adopter drift");
    expect(drift.stderr.toString()).toContain("[registered-fact]");

    const timedOut = await runScriptCall({
      scriptPath: copiedGate,
      exportName: "checkRegisteredFacts",
      cliPath: join(adopter, "lib/cli.ts"),
      callArgs: [["facts.yaml", "docs/slow.md"], { limitMs: 1_000 }],
      cwd: copiedFixture,
    });
    expectSpawnExit(timedOut, 2, "adopter timeout");
    expect(timedOut.elapsedMs).toBeLessThan(6_000);
    expect(timedOut.stderr).toContain("stopped in docs/slow.md");
  } finally {
    rmSync(adopter, { recursive: true, force: true });
  }
}, 30_000);
