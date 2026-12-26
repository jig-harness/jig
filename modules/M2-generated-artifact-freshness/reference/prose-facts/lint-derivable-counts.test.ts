import { afterAll, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  assertCiTimeoutAnnotation,
  assertExactLongFindings,
  assertFaultWorkersExitTwo,
  assertSignalsLeaveNoProcess,
  assertTimeoutResult,
  calibrateSmallSlowBatch,
  copyRecordDependencies,
  copyShippedLib,
  runScriptCall,
  slowParserCodeMarkdown,
  slowPostParserLintMarkdown,
  spawnScriptCall,
  writeFaultWorkers,
} from "../../../../lib/test-helpers/markdown-limit-fixtures.ts";
import { skipsOnWindows } from "../../../../lib/test-helpers/windows-skip.ts";
import {
  DEFAULT_NOUNS,
  lintProse,
  parseNouns,
  talliesOf,
} from "./lint-derivable-counts.ts";
import { phrasingPattern } from "./check-registered-facts.ts";

const gate = join(import.meta.dir, "lint-derivable-counts.ts"),
  fixture = join(import.meta.dir, "fixture");

function run(args: string[]) {
  const result = Bun.spawnSync([process.execPath, gate, ...args], {
    cwd: fixture,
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
  ["tallies of adjacent lists", ["tallies.md"], 1],
  ["constraints, labels, identifiers, code, a marker", ["constraints.md"], 0],
  ["a registered fact without the registry", ["registered.md"], 1],
  [
    "a registered fact with the registry",
    ["--registry", "facts.yaml", "registered.md"],
    0,
  ],
  [
    "several files, one with a tally",
    ["--registry", "facts.yaml", "registered.md", "tallies.md"],
    1,
  ],
  ["the repository's own nouns", ["--nouns", "nouns.txt", "tallies.md"], 0],
  [
    "a malformed registry",
    ["--registry", "facts-malformed.yaml", "registered.md"],
    2,
  ],
  ["a missing nouns file", ["--nouns", "no-such.txt", "tallies.md"], 2],
  ["a missing prose file", ["no-such.md"], 2],
  ["an empty prose file", ["empty.md"], 2],
  ["a prose file that is a directory", ["guides"], 2],
];
for (const [name, args, code] of cases)
  test(`${name} exits ${code}`, () => expectSpawnExit(run(args), code));

test("every tally is a finding with its line and the three remedies", () => {
  const result = run(["tallies.md"]);
  expectSpawnExit(result, 1);
  const lines = result.stderr.trim().split("\n");
  expect(lines.filter((line) => line.includes("[derivable-count]"))).toEqual([
    'tallies.md:3: [derivable-count] "6 passes" reads as a tally of a list the repository holds, with no check behind it',
    'tallies.md:4: [derivable-count] "Twelve skills" reads as a tally of a list the repository holds, with no check behind it',
    'tallies.md:4: [derivable-count] "4 categories" reads as a tally of a list the repository holds, with no check behind it',
    'tallies.md:5: [derivable-count] "three templates" reads as a tally of a list the repository holds, with no check behind it',
  ]);
  expect(lines[1]).toContain("drop the number");
  expect(lines[1]).toContain("register it as a fact");
  expect(lines[1]).toContain("<!-- measured -->");
});

test("the repository's nouns replace the starter list", () => {
  const result = run(["--nouns", "nouns.txt", "registered.md"]);
  expectSpawnExit(result, 1);
  expect(result.stderr).toContain('"3 guides"');
  expect(result.stderr).not.toContain('"2 tools"');
  expect(run(["--nouns", "empty.md", "tallies.md"]).stderr).toContain(
    "names no noun",
  );
});

test("a pass says what it could not see", () =>
  expect(run(["constraints.md"]).stdout).toContain(
    "OK — no unchecked tally in 1 file(s) (a judgement by shape",
  ));

test("usage errors never pass", () => {
  expectSpawnExit(run([]), 2);
  expectSpawnExit(run(["--nouns"]), 2);
  expectSpawnExit(run(["--registry"]), 2);
  expectSpawnExit(run(["--bogus", "tallies.md"]), 2);
});

const nouns = new Set(DEFAULT_NOUNS);
test("talliesOf: a cardinal before a counted noun", () => {
  expect(talliesOf("The 6 passes are: a, b.", nouns)).toEqual(["6 passes"]);
  expect(talliesOf("Twelve skills, four Modules and 3 lenses", nouns)).toEqual([
    "Twelve skills",
    "four Modules",
    "3 lenses",
  ]);
  expect(talliesOf("3 widgets and 2 of the files", nouns)).toEqual([]);
  expect(talliesOf("1 file, one module, 0 gates", nouns)).toEqual([]);
});

test("talliesOf: a constraint in the candidate's own clause exempts it", () => {
  expect(talliesOf("at most 3 retries and up to 20 files", nouns)).toEqual([]);
  expect(talliesOf("a limit of 8 files per batch", nouns)).toEqual([]);
  expect(talliesOf("send 3 files or fewer", nouns)).toEqual([]);
  expect(talliesOf("send 3 files per batch", nouns)).toEqual([]);
  expect(talliesOf("send 3 files at most", nouns)).toEqual([]);
  expect(talliesOf("the 3 files, then the rest", nouns)).toEqual(["3 files"]);
  expect(talliesOf("the 3 files performed well", nouns)).toEqual(["3 files"]);
  expect(talliesOf("≤ 8000 chars across 3 files", nouns)).toEqual([]);
  // A constraint in another sentence exempts nothing.
  expect(talliesOf("At most 3 retries. The 6 gates are below.", nouns)).toEqual(
    ["6 gates"],
  );
  expect(talliesOf("The 6 gates enforce a max of 3 retries.", nouns)).toEqual([
    "6 gates",
  ]);
});

test("talliesOf: labels, identifiers and list markers are not counts", () => {
  expect(talliesOf("step 4 gates; tier 2 tools; phase 3 jobs", nouns)).toEqual(
    [],
  );
  expect(
    talliesOf(
      "ADR-0012 rules, v2 skills, #44 files, 2026-10 docs, §3 pages",
      nouns,
    ),
  ).toEqual([]);
  expect(talliesOf("80% of files and 5+ files; 2.5 modules", nouns)).toEqual(
    [],
  );
  expect(talliesOf("2. templates come second", nouns)).toEqual([]);
  expect(talliesOf("## 3 gates", nouns)).toEqual(["3 gates"]);
  expect(talliesOf("### 3) gates", nouns)).toEqual([]);
});

test("lintProse: code is blanked, the measured marker exempts the line, a registered phrasing is not a tally", () => {
  const text = [
    "6 passes",
    "`6 passes` and ``7 gates`` here",
    "```",
    "6 passes",
    "```",
    "120 skills <!-- measured: ls skills -->",
    "120 skills <!--measured-->",
    "3 guides total and 4 guides",
  ].join("\n");
  const findings = lintProse(text, "f.md", nouns, [
    /(?<![\w-])(\d+)\s+guides\s+total(?![\w-])/gi,
  ]);
  expect(findings.map((f) => [f.line, f.problem.split('"')[1]])).toEqual([
    [1, "6 passes"],
    [8, "4 guides"],
  ]);
});

test("lintProse: a registered phrasing wrapped across lines is not a tally, and lines stay aligned", () => {
  const text = [
    "There are 3 guides",
    "total here.",
    "And 5 guides",
    "after.",
  ].join("\r\n");
  const findings = lintProse(text, "f.md", nouns, [
    phrasingPattern("N guides total"),
  ]);
  expect(findings.map((f) => [f.line, f.problem.split('"')[1]])).toEqual([
    [3, "5 guides"],
  ]);
});

test("parseNouns lowers case and drops comments, blanks and repeats", () => {
  expect([
    ...parseNouns("Recipes\n guides # also built in\n\n# only\nguides\n"),
  ]).toEqual(["recipes", "guides"]);
  expect(parseNouns("# nothing\n").size).toBe(0);
});

const repoRoot = join(import.meta.dir, "../../../..");
const cliPath = join(repoRoot, "lib/cli.ts");
const factsGate = join(import.meta.dir, "check-registered-facts.ts");
const boundedTemp = mkdtempSync(join(tmpdir(), "jig-lint-counts-limit-"));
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
    exportName: "lintDerivableCounts",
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
  await assertTimeoutResult(
    await runBounded(["tallies.md", "docs/slow.md"], { limitMs }, dir),
    {
      rule: "derivable-count",
      limitMs,
      stoppedFile: "docs/slow.md",
      earlierText: "tallies.md",
    },
  );
  const ciResult = await runBounded(
    ["tallies.md", "docs/slow.md"],
    { limitMs },
    dir,
    { GITHUB_ACTIONS: "true" },
  );
  assertCiTimeoutAnnotation(
    ciResult,
    "derivable-count",
    "docs/slow.md",
    "tallies.md",
  );
}, 20_000);

test("post-parser stall exits 2 within limit + 5 s and names the file", async () => {
  const dir = mkdtempSync(join(boundedTemp, "slow-post-"));
  cpSync(fixture, dir, { recursive: true });
  mkdirSync(join(dir, "docs"), { recursive: true });
  writeFileSync(join(dir, "docs/post-slow.md"), slowPostParserLintMarkdown());
  const limitMs = 1_000;
  await assertTimeoutResult(
    await runBounded(["tallies.md", "docs/post-slow.md"], { limitMs }, dir),
    {
      rule: "derivable-count",
      limitMs,
      stoppedFile: "docs/post-slow.md",
      earlierText: "tallies.md",
    },
  );
}, 20_000);

test("many small crafted files pass alone and hit the shared limit together", async () => {
  const batch = calibrateSmallSlowBatch("code");
  const dir = mkdtempSync(join(boundedTemp, "many-"));
  cpSync(fixture, dir, { recursive: true });
  mkdirSync(join(dir, "many"), { recursive: true });
  const files = Array.from({ length: batch.count }, (_, i) => {
    const rel = `many/small-${i}.md`;
    writeFileSync(join(dir, rel), batch.content);
    return rel;
  });
  expectSpawnExit(
    await runBounded([files[0] ?? ""], { limitMs: batch.limitMs }, dir),
    0,
  );
  const combined = await runBounded(files, { limitMs: batch.limitMs }, dir);
  expectSpawnExit(combined, 2);
  expect(combined.elapsedMs).toBeLessThan(batch.limitMs + 5_000);
  expect(combined.stderr).toMatch(
    /derivable-count: could not check: reading the Markdown files took longer than .+ s; stopped in many\/small-[1-9]\d*\.md; give the check fewer files per run/,
  );
}, 30_000);

test("worker throw or exit without an answer gives exit 2, never 0", async () => {
  await assertFaultWorkersExitTwo(
    (workerUrl) =>
      runBounded(["constraints.md"], { limitMs: 5_000, workerUrl }, fixture),
    faultWorkers,
    "derivable-count",
    "constraints.md",
  );
}, 20_000);

test("ordinary long output past 100 KiB keeps every finding in exact order", () => {
  const dir = mkdtempSync(join(boundedTemp, "long-"));
  writeFileSync(
    join(dir, "many-tallies.md"),
    Array.from({ length: 1_200 }, (_, i) => `${i + 2} passes here`).join("\n") +
      "\n",
  );
  const result = Bun.spawnSync([process.execPath, gate, "many-tallies.md"], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(result, 1);
  assertExactLongFindings(
    result.stderr.toString(),
    "derivable-count",
    Array.from(
      { length: 1_200 },
      (_, i) =>
        `many-tallies.md:${i + 1}: [derivable-count] "${i + 2} passes" reads as a tally of a list the repository holds, with no check behind it`,
    ),
  );
}, 20_000);

test.skipIf(skipsOnWindows("file-system", "uses directory symlink traversal"))(
  "symlinked path with .. opens the target traversed through the symlink",
  async () => {
    const dir = mkdtempSync(join(boundedTemp, "symlink-"));
    mkdirSync(join(dir, "real/sub"), { recursive: true });
    writeFileSync(join(dir, "real/notes.md"), "There are 6 passes here.\n");
    writeFileSync(join(dir, "notes.md"), "No tallies here.\n");
    symlinkSync(join(dir, "real/sub"), join(dir, "alias"));
    const result = await runBounded(["alias/../notes.md"], {}, dir);
    expectSpawnExit(result, 1);
    expect(result.stderr).toContain(`"6 passes"`);
  },
);

test("no process is left after SIGTERM or SIGKILL while reading Markdown", async () => {
  const dir = mkdtempSync(join(boundedTemp, "kill-"));
  cpSync(fixture, dir, { recursive: true });
  await assertSignalsLeaveNoProcess(
    (ready) =>
      spawnScriptCall({
        scriptPath: gate,
        exportName: "lintDerivableCounts",
        cliPath,
        callArgs: [
          ["constraints.md"],
          { limitMs: 30_000, workerUrl: faultWorkers.stallReadyUrl },
        ],
        cwd: dir,
        env: { JIG_TEST_READY_FILE: ready },
      }),
    dir,
  );
}, 30_000);

test("adopter copy with lib/ and no node_modules finds the Worker and enforces the limit", async () => {
  const adopter = mkdtempSync(join(tmpdir(), "jig adopter lint "));
  try {
    copyShippedLib(repoRoot, join(adopter, "lib"));
    copyRecordDependencies(repoRoot, adopter);
    const scriptDir = join(
      adopter,
      "modules/M2-generated-artifact-freshness/reference/prose-facts",
    );
    mkdirSync(scriptDir, { recursive: true });
    const copiedFacts = join(scriptDir, "check-registered-facts.ts");
    const copiedLint = join(scriptDir, "lint-derivable-counts.ts");
    cpSync(factsGate, copiedFacts);
    cpSync(gate, copiedLint);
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
      [process.execPath, copiedLint, "constraints.md"],
      { cwd: copiedFixture, stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(pass, 0, "adopter pass");

    const reg = Bun.spawnSync(
      [
        process.execPath,
        copiedLint,
        "--registry",
        "facts.yaml",
        "registered.md",
      ],
      { cwd: copiedFixture, stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(reg, 0, "adopter registered");

    const tally = Bun.spawnSync([process.execPath, copiedLint, "tallies.md"], {
      cwd: copiedFixture,
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(tally, 1, "adopter tallies");
    expect(tally.stderr.toString()).toContain("[derivable-count]");

    const timedOut = await runScriptCall({
      scriptPath: copiedLint,
      exportName: "lintDerivableCounts",
      cliPath: join(adopter, "lib/cli.ts"),
      callArgs: [["docs/slow.md"], { limitMs: 1_000 }],
      cwd: copiedFixture,
    });
    expectSpawnExit(timedOut, 2, "adopter timeout");
    expect(timedOut.elapsedMs).toBeLessThan(6_000);
    expect(timedOut.stderr).toContain("stopped in docs/slow.md");
  } finally {
    rmSync(adopter, { recursive: true, force: true });
  }
}, 30_000);
