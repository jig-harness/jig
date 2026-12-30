import { expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eventually } from "./dispatcher-host-fixture.ts";
import {
  DEFAULT_SECONDS,
  dealt,
  discoverPartFiles,
  estimatedPartWallSeconds,
  formatUnmeasuredNotice,
  hasMeasuredSeconds,
  PART_FILE_RE,
  runFiles,
  SECONDS,
  secondsOf,
  SLOW_RUNNER_FACTOR,
  SLOW_RUNNER_TARGET_SECONDS,
  slowWarnings,
  SQLITE_ONLY_STORAGE_FILES,
  storagePartEstimatedSeconds,
  storagePartFiles,
  storageParts,
  summaryOf,
  timingSummary,
  validateStorageParts,
} from "./hub-postgres-storage-parts.ts";

const design = join(import.meta.dir, "../design");
const storageTests = [
  ...readdirSync(design)
    .filter((name) => /^hub-storage.*\.test\.ts$/.test(name))
    .map((name) => `tools/design/${name}`),
  "tools/packages/hub-working-set.test.ts",
  "tools/packages/hub-export-usage.test.ts",
].sort();

test("the parts together are every storage test, each of them once", () => {
  expect(storageTests.length).toBeGreaterThan(30);
  expect(storageParts.flat().sort()).toEqual(storageTests);
});

test("each part has a test file of its own, discovered with numeric ordering", () => {
  const files = discoverPartFiles(
    readdirSync(import.meta.dir).map((name) => `tools/packages/${name}`),
  );
  expect(files).toEqual(
    storageParts.map(
      (_, n) => `tools/packages/hub-postgres-storage-${n + 1}.test.ts`,
    ),
  );

  // Multi-digit wrappers must be discovered and sorted numerically, not
  // dropped by a single-digit glob or ordered lexicographically.
  const multi = discoverPartFiles([
    "tools/packages/hub-postgres-storage-10.test.ts",
    "tools/packages/hub-postgres-storage-2.test.ts",
    "tools/packages/hub-postgres-storage-1.test.ts",
    "tools/packages/hub-postgres-storage-parts.test.ts",
  ]);
  expect(multi).toEqual([
    "tools/packages/hub-postgres-storage-1.test.ts",
    "tools/packages/hub-postgres-storage-2.test.ts",
    "tools/packages/hub-postgres-storage-10.test.ts",
  ]);
  expect(PART_FILE_RE.test(multi[2] ?? "")).toBe(true);
});

test("a storage test that nobody measured goes to a part by itself", () => {
  const added = "tools/design/hub-storage-added.test.ts";
  const parts = dealt([...storageTests, added], storageParts.length);
  expect(parts.filter((part) => part.includes(added))).toHaveLength(1);
  expect(parts.flat().sort()).toEqual([...storageTests, added].sort());
});

test("a file that hangs is a timeout with its name, apart from one that fails and one that never started", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-storage-parts-"));
  try {
    const hanging = join(dir, "is-hanging");
    const made = (name: string, body: string) => {
      const file = join(dir, `${name}.test.ts`);
      writeFileSync(
        file,
        `import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
test("made up", async () => { ${body} });
test.skip("left out", () => {});
`,
      );
      return file;
    };
    const passes = made("passes", "expect(1).toBe(1);");
    const fails = made("fails", 'expect("this one").toBe("wrong");');
    const hangs = made(
      "hangs",
      `writeFileSync(${JSON.stringify(hanging)}, ""); await new Promise(() => setInterval(() => {}, 1_000));`,
    );
    const waits = made("waits", "expect(1).toBe(1);");

    const deadline = new AbortController();
    const running = runFiles([passes, fails, hangs, waits], deadline.signal, 1);
    await eventually("the made-up file hangs", () => existsSync(hanging));
    deadline.abort();
    const { times, problems } = await running;

    const [unfinished = "", failures = ""] = problems.split("1 file failed:");
    const [timeouts = "", unstarted = ""] = unfinished.split("1 file never");
    expect(timeouts).toMatch(/^1 file still ran at the deadline and was ended/);
    expect(timeouts).toMatch(/\/hangs\.test\.ts, after \d+\.\d s/);
    expect(unstarted).toMatch(/^ started, since the time was over:/);
    expect(unstarted).toContain(waits);
    expect(failures).toContain(`${fails}: expected exit 0, got 1`);
    expect(failures).toContain("this one");
    // The exit code of a killed child, where it is said. The digits alone are
    // also in a run time like "137.00ms".
    expect(problems).not.toContain("got 137");
    expect(problems).not.toContain(passes);

    const rows = times.split("\n");
    const seconds = rows.slice(0, -1).map((row) => Number.parseFloat(row));
    expect(seconds).toHaveLength(3);
    expect(seconds).toEqual(seconds.toSorted((a, b) => b - a));
    expect(times).toContain(`${passes} (1 pass, 1 skip)`);
    expect(times).toContain(`${hangs} (still running)`);
    expect(rows.at(-1)).toContain(`${waits} (not started)`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("a file that ends well without a closing summary, with no tests, or with every test skipped unexpectedly fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-storage-parts-"));
  try {
    const made = (name: string, body: string) => {
      const file = join(dir, `${name}.test.ts`);
      writeFileSync(file, body);
      return file;
    };
    const hookExit = made(
      "hook-exit",
      `import { beforeAll, test } from "bun:test";\nbeforeAll(() => process.exit(0));\ntest("never", () => {});\n`,
    );
    const afterAllExit = made(
      "after-all-exit",
      `import { afterAll, expect, test } from "bun:test";\nafterAll(() => process.exit(0));\ntest("runs", () => expect(1).toBe(1));\n`,
    );
    const spoofExit = made(
      "spoof-exit",
      `import { test } from "bun:test";\ntest("made up", () => { console.log(" 1 pass"); process.exit(0); });\n`,
    );
    const empty = made("empty", "// no tests\n");
    const unexpectedSkip = made(
      "unexpected-skip",
      `import { test } from "bun:test";\ntest.skipIf(true)("left out", () => {});\n`,
    );
    const exemptSkip = made(
      "exempt-skip",
      `import { test } from "bun:test";\ntest.skipIf(true)("sqlite only", () => {});\n`,
    );
    const { times, problems } = await runFiles(
      [hookExit, afterAllExit, spoofExit, empty, unexpectedSkip, exemptSkip],
      new AbortController().signal,
      6,
      { allowAllSkipped: (file) => file === exemptSkip },
    );
    expect(problems).toMatch(/^5 files failed:/);
    for (const silent of [hookExit, afterAllExit, spoofExit]) {
      expect(problems).toContain(`${silent} did not say how many tests it ran`);
      expect(times).toContain(`${silent} (failed)`);
    }
    expect(problems).toContain(`${empty} ran no tests`);
    expect(times).toContain(`${empty} (failed)`);
    expect(problems).toContain(`${unexpectedSkip} skipped every test`);
    expect(times).toContain(`${unexpectedSkip} (1 skip, failed)`);
    expect(problems).not.toContain(exemptSkip);
    expect(times).toContain(`${exemptSkip} (1 skip)`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("every explicitly SQLite-only storage file exists in the tracked storage tests", () => {
  expect([...SQLITE_ONLY_STORAGE_FILES].sort()).toEqual([
    "tools/design/hub-storage-consume-reads.test.ts",
    "tools/design/hub-storage-report-trim-reads.test.ts",
  ]);
  for (const file of SQLITE_ONLY_STORAGE_FILES) {
    expect(storageTests).toContain(file);
  }
});

test("a file that cannot be started fails by itself, and the files beside it end first", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-storage-parts-"));
  try {
    const slow = join(dir, "slow.test.ts");
    writeFileSync(
      slow,
      `import { test } from "bun:test";
test("made up", () => Bun.sleep(300));
`,
    );
    const { times, problems } = await runFiles(
      ["no\0such.test.ts", slow],
      new AbortController().signal,
      2,
    );
    expect(problems).toMatch(/^1 file failed:/);
    expect(times).toContain(`${slow} (1 pass)`);
    expect(times).toContain("such.test.ts (failed)");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("summaryOf reads ANSI-coloured summaries, ignores earlier count-like lines, and tolerates trailing output", () => {
  const esc = String.fromCharCode(27);
  const colouredPass = [
    `${esc}[0m${esc}[32m 2 pass${esc}[0m`,
    `${esc}[0m${esc}[2m 0 fail${esc}[0m`,
    " 2 expect() calls",
    `Ran 2 tests across 1 file. ${esc}[0m${esc}[2m[${esc}[1m2.00ms${esc}[0m${esc}[2m]${esc}[0m`,
  ].join("\n");
  expect(summaryOf("coloured.test.ts", colouredPass)).toEqual({
    tests: "2 pass",
    problem: "",
  });

  const colouredSkip = [
    `${esc}[0m${esc}[2m 0 pass${esc}[0m`,
    `${esc}[0m${esc}[33m 1 skip${esc}[0m`,
    `${esc}[0m${esc}[2m 0 fail${esc}[0m`,
    "Ran 1 test across 1 file. [3.00ms]",
  ].join("\r\n");
  expect(
    summaryOf("tools/design/hub-storage-consume-reads.test.ts", colouredSkip),
  ).toEqual({
    tests: "1 skip",
    problem: "",
  });
  expect(
    summaryOf(
      "tools/design/hub-storage-jira-keys-matrix.test.ts",
      colouredSkip,
    ),
  ).toEqual({
    tests: "1 skip",
    problem: `tools/design/hub-storage-jira-keys-matrix.test.ts skipped every test\n${colouredSkip}`,
  });

  const mixedTodoPass = [
    " 2 pass",
    " 1 skip",
    " 1 todo",
    " 0 fail",
    " 2 expect() calls",
    "Ran 4 tests across 1 file. [3.00ms]",
  ].join("\n");
  expect(summaryOf("mixed.test.ts", mixedTodoPass)).toEqual({
    tests: "2 pass, 1 skip",
    problem: "",
  });

  const noisyPass = [
    " 1 pass",
    "(pass) ok [0.05ms]",
    "",
    " 2 pass",
    " 0 fail",
    "Ran 2 tests across 1 file. [3.00ms]",
  ].join("\n");
  expect(summaryOf("noisy.test.ts", noisyPass)).toEqual({
    tests: "2 pass",
    problem: "",
  });

  const trailingOutput = [
    " 2 pass",
    " 0 fail",
    "Ran 2 tests across 1 file. [3.00ms]",
    "late descendant log line",
    " 99 fail",
  ].join("\n");
  expect(summaryOf("trailing.test.ts", trailingOutput)).toEqual({
    tests: "2 pass",
    problem: "",
  });
});

test("summaryOf rejects failures, errors, todo-only, mismatched Ran counts, duplicate labels, unexpected labels, and incomplete closing summaries", () => {
  const withFail = " 1 pass\n 1 fail\nRan 2 tests across 1 file. [3.00ms]\n";
  expect(summaryOf("failed.test.ts", withFail)).toEqual({
    tests: "1 pass, 1 fail",
    problem: `failed.test.ts reported failures despite exiting 0\n${withFail}`,
  });

  const withError =
    " 1 pass\n 0 fail\n 1 error\nRan 1 test across 1 file. [3.00ms]\n";
  expect(summaryOf("errored.test.ts", withError)).toEqual({
    tests: "1 pass",
    problem: `errored.test.ts reported failures despite exiting 0\n${withError}`,
  });

  const withErrors =
    " 1 pass\n 0 fail\n 2 errors\nRan 1 test across 1 file. [3.00ms]\n";
  expect(summaryOf("errored2.test.ts", withErrors)).toEqual({
    tests: "1 pass",
    problem: `errored2.test.ts reported failures despite exiting 0\n${withErrors}`,
  });

  const mismatch = " 1 pass\n 0 fail\nRan 2 tests across 1 file. [3.00ms]\n";
  expect(summaryOf("mismatch.test.ts", mismatch)).toEqual({
    tests: "1 pass",
    problem: `mismatch.test.ts closing summary counts (1) did not match Ran 2\n${mismatch}`,
  });

  const duplicatePass =
    " 9 pass\n 1 pass\n 0 fail\nRan 1 test across 1 file. [3.00ms]\n";
  expect(summaryOf("duplicate-pass.test.ts", duplicatePass)).toEqual({
    tests: "1 pass",
    problem: `duplicate-pass.test.ts reported duplicate closing summary count "pass"\n${duplicatePass}`,
  });

  const duplicatePassRev =
    " 1 pass\n 9 pass\n 0 fail\nRan 1 test across 1 file. [3.00ms]\n";
  expect(summaryOf("duplicate-pass-rev.test.ts", duplicatePassRev)).toEqual({
    tests: "9 pass",
    problem: `duplicate-pass-rev.test.ts reported duplicate closing summary count "pass"\n${duplicatePassRev}`,
  });

  const duplicateFail =
    " 1 fail\n 0 fail\n 1 pass\nRan 1 test across 1 file. [3.00ms]\n";
  expect(summaryOf("duplicate-fail.test.ts", duplicateFail)).toEqual({
    tests: "1 pass",
    problem: `duplicate-fail.test.ts reported duplicate closing summary count "fail"\n${duplicateFail}`,
  });

  const filtered =
    " 1 pass\n 3 filtered out\n 0 fail\nRan 1 test across 1 file. [3.00ms]\n";
  expect(summaryOf("filtered.test.ts", filtered)).toEqual({
    tests: "1 pass",
    problem: `filtered.test.ts reported unexpected closing summary count "filtered out"\n${filtered}`,
  });

  const todoOnly =
    " 0 pass\n 1 todo\n 0 fail\nRan 1 test across 1 file. [3.00ms]\n";
  expect(summaryOf("todo.test.ts", todoOnly)).toEqual({
    tests: "",
    problem: `todo.test.ts ran no tests\n${todoOnly}`,
  });

  const incomplete = "Ran 1 test across 1 file. [3.00ms]\n";
  expect(summaryOf("incomplete.test.ts", incomplete)).toEqual({
    tests: "",
    problem: `incomplete.test.ts did not say how many tests it ran\n${incomplete}`,
  });

  const incompleteWithTrailing =
    "Ran 1 test across 1 file. [3.00ms]\nlate descendant log line\n";
  expect(
    summaryOf("incomplete-trailing.test.ts", incompleteWithTrailing),
  ).toEqual({
    tests: "",
    problem: `incomplete-trailing.test.ts did not say how many tests it ran\n${incompleteWithTrailing}`,
  });
});

test("slowWarnings flags files over 3x their expected seconds and over 30 s, and ignores boundaries", () => {
  const unknown = "tools/design/hub-storage-added.test.ts";
  const ownerDuty = "tools/design/hub-storage-owner-duty.test.ts";
  const firstStart = "tools/design/hub-storage-first-start.test.ts";
  const portions = "tools/design/hub-storage-measurement-portions.test.ts";

  expect(secondsOf(unknown)).toBe(DEFAULT_SECONDS);
  expect(secondsOf(unknown)).toBe(30);
  expect(secondsOf(ownerDuty)).toBe(15);
  expect(secondsOf(firstStart)).toBe(1);
  expect(secondsOf(portions)).toBe(52);

  // Exact boundaries and fast files below the 30 s floor stay quiet.
  expect(
    slowWarnings([
      { file: unknown, seconds: 90.0 },
      { file: ownerDuty, seconds: 45.0 },
      { file: firstStart, seconds: 29.9 },
      { file: portions, seconds: 92.2 },
    ]),
  ).toEqual([]);

  // Crossing both > 3x and > 30 s emits warnings, slowest first.
  expect(
    slowWarnings([
      { file: unknown, seconds: 90.1 },
      { file: ownerDuty, seconds: 45.1 },
    ]),
  ).toEqual([
    `warning: ${unknown} took 90.1 s (expected 30 s; update SECONDS in tools/packages/hub-postgres-storage-plan.ts)`,
    `warning: ${ownerDuty} took 45.1 s (expected 15 s; update SECONDS in tools/packages/hub-postgres-storage-plan.ts)`,
  ]);

  // A stale/wrong entry for an otherwise passing file surfaces immediately.
  const wrongEntry = () => 6;
  expect(
    slowWarnings(
      [{ file: "tools/design/hub-storage-jira-keys.test.ts", seconds: 50.9 }],
      wrongEntry,
    ),
  ).toEqual([
    "warning: tools/design/hub-storage-jira-keys.test.ts took 50.9 s (expected 6 s; update SECONDS in tools/packages/hub-postgres-storage-plan.ts)",
  ]);
});

test("runFiles reports a warning for a wrong table entry without failing the run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-storage-parts-"));
  try {
    const slow = join(dir, "wrong-entry.test.ts");
    writeFileSync(
      slow,
      `import { expect, test } from "bun:test";
test("passes slowly", async () => {
  await Bun.sleep(250);
  expect(1).toBe(1);
});
`,
    );
    const { times, warnings, problems } = await runFiles(
      [slow],
      new AbortController().signal,
      1,
      { expected: () => 0.05, floor: 0.1 },
    );
    expect(problems).toBe("");
    expect(times).toContain(`${slow} (1 pass)`);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(
      /^warning: .*wrong-entry\.test\.ts took \d+\.\d s \(expected 0\.05 s; update SECONDS in tools\/packages\/hub-postgres-storage-plan\.ts\)$/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("storage parts cover every tracked file cleanly, allow unmeasured files at 30 s, and stay within the slow-runner target", () => {
  const { problems, unmeasured } = validateStorageParts(
    storageTests,
    storageParts,
  );
  if (unmeasured.length > 0) {
    console.log(formatUnmeasuredNotice(unmeasured));
  }
  expect(problems).toEqual([]);
  expect(
    hasMeasuredSeconds("tools/design/hub-storage-closing-unread.test.ts"),
  ).toBe(true);

  expect(storageParts).toHaveLength(storagePartFiles.length);
  for (const [index, part] of storageParts.entries()) {
    const slowWall = estimatedPartWallSeconds(part, {
      factor: SLOW_RUNNER_FACTOR,
    });
    expect(
      slowWall,
      `part ${index + 1} slow-runner estimate ${slowWall.toFixed(1)} s`,
    ).toBeLessThanOrEqual(SLOW_RUNNER_TARGET_SECONDS);
    expect(
      storagePartEstimatedSeconds[
        `tools/packages/hub-postgres-storage-${index + 1}.test.ts`
      ],
    ).toBe(Math.ceil(estimatedPartWallSeconds(part)));
  }

  // Raising one file to 100 s (139.0 s at 1.39x) exceeds the 130 s slow-runner
  // target even though the raw part sums remain balanced.
  const inflatedExpected = (file: string) =>
    file === "tools/design/hub-storage-measurement-charges.test.ts"
      ? 100
      : secondsOf(file);
  const inflatedParts = dealt(storageTests, storageParts.length, {
    expected: inflatedExpected,
  });
  const worstInflated = Math.max(
    ...inflatedParts.map((part) =>
      estimatedPartWallSeconds(part, {
        expected: inflatedExpected,
        factor: SLOW_RUNNER_FACTOR,
      }),
    ),
  );
  expect(worstInflated).toBeGreaterThan(SLOW_RUNNER_TARGET_SECONDS);

  // Per-part weighting remains supported when a runner leg is measurably slower.
  const synthetic = Array.from(
    { length: 20 },
    (_, i) => `tools/design/hub-storage-synthetic-${i}.test.ts`,
  );
  const weighted = dealt(synthetic, 5, {
    multiplier: (part) => (part === 5 ? 1.4 : 1),
  });
  expect(weighted).toHaveLength(5);
  expect(weighted.flat().sort()).toEqual(synthetic.toSorted());
  expect(weighted.map((part) => part.length)).toEqual([5, 4, 4, 4, 3]);
});

test("validateStorageParts keeps an unmeasured file green with a named notice and rejects partition or stale-table faults", () => {
  const added = "tools/design/hub-storage-added.test.ts";
  expect(hasMeasuredSeconds(added)).toBe(false);
  expect(secondsOf(added)).toBe(DEFAULT_SECONDS);

  // An unmeasured file counts at DEFAULT_SECONDS (30 s), is dealt to a part,
  // stays green, and is named in the diagnostic notice.
  const withAddedFiles = [...storageTests, added].sort();
  const withAddedParts = dealt(withAddedFiles, storagePartFiles.length);
  const addedResult = validateStorageParts(withAddedFiles, withAddedParts);
  expect(addedResult.problems).toEqual([]);
  expect(addedResult.unmeasured).toContain(added);
  expect(addedResult.unmeasured).toEqual(
    withAddedFiles.filter((file) => !hasMeasuredSeconds(file)),
  );
  const notice = formatUnmeasuredNotice(addedResult.unmeasured);
  expect(notice).toContain(added);
  expect(notice).toContain(`${DEFAULT_SECONDS} s`);
  expect(formatUnmeasuredNotice([])).toBe("");

  const sample = storageParts[0]?.[0];
  if (!sample) throw new Error("expected at least one storage test in part 1");

  // File in no part.
  const dropped = storageParts.map((part) =>
    part.filter((file) => file !== sample),
  );
  expect(validateStorageParts(storageTests, dropped).problems).toContain(
    `${sample} is in no storage part`,
  );

  // File in two parts.
  const duplicated = storageParts.map((part, index) =>
    index === 1 ? [...part, sample] : [...part],
  );
  expect(validateStorageParts(storageTests, duplicated).problems).toContain(
    `${sample} appears in multiple storage parts (1 and 2)`,
  );

  // Part naming a file that does not exist.
  const ghost = "tools/design/hub-storage-missing-on-disk.test.ts";
  const withGhost = storageParts.map((part, index) =>
    index === 0 ? [...part, ghost] : [...part],
  );
  expect(validateStorageParts(storageTests, withGhost).problems).toContain(
    `storage part 1 names missing file: ${ghost}`,
  );

  // Empty part.
  const withEmpty = [...storageParts.map((part) => [...part]), []];
  expect(validateStorageParts(storageTests, withEmpty).problems).toContain(
    `storage part ${storageParts.length + 1} is empty`,
  );

  // Table entry in SECONDS for a file that does not exist.
  const withStaleEntry = { ...SECONDS, "deleted-file": 12 };
  expect(
    validateStorageParts(storageTests, storageParts, withStaleEntry).problems,
  ).toContain(`SECONDS entry "deleted-file" has no matching storage test file`);
});

test("secondsOf ignores inherited Object.prototype keys such as constructor", () => {
  const proto = "tools/design/hub-storage-constructor.test.ts";
  expect(hasMeasuredSeconds(proto)).toBe(false);
  expect(secondsOf(proto)).toBe(DEFAULT_SECONDS);

  const withProto = [...storageTests, proto].sort();
  const parts = dealt(withProto, storagePartFiles.length);
  const result = validateStorageParts(withProto, parts);
  expect(result.problems).toEqual([]);
  expect(result.unmeasured).toContain(proto);
  expect(result.unmeasured).toEqual(
    withProto.filter((file) => !hasMeasuredSeconds(file)),
  );
  for (const part of parts) {
    const slowWall = estimatedPartWallSeconds(part, {
      factor: SLOW_RUNNER_FACTOR,
    });
    expect(Number.isFinite(slowWall)).toBe(true);
    expect(slowWall).toBeLessThanOrEqual(SLOW_RUNNER_TARGET_SECONDS);
  }
});

test("timingSummary reports expected and real seconds with any part multiplier", async () => {
  const runs = [
    { file: "tools/design/hub-storage-outbound.test.ts", seconds: 80.5 },
    { file: "tools/design/hub-storage-clock.test.ts", seconds: 46.9 },
  ];
  expect(timingSummary(runs, 81.2, { part: 1 })).toBe(
    "Part 1: expected 89.0 s, real 127.4 s (1.43x; wall 81.2 s)",
  );
  expect(timingSummary(runs, 81.2, { part: 5, multiplier: 1.4 })).toBe(
    "Part 5: expected 124.6 s (89.0 s x 1.4), real 127.4 s (1.43x; wall 81.2 s)",
  );
  expect(timingSummary([], 0)).toBe(
    "Total: expected 0.0 s, real 0.0 s (wall 0.0 s)",
  );

  const dir = mkdtempSync(join(tmpdir(), "jig-storage-parts-"));
  try {
    const file = join(dir, "timed.test.ts");
    writeFileSync(
      file,
      `import { expect, test } from "bun:test";
test("ok", () => expect(1).toBe(1));
`,
    );
    const { summary, problems } = await runFiles(
      [file],
      new AbortController().signal,
      1,
      { expected: () => 1, part: 5, multiplier: 1.4 },
    );
    expect(problems).toBe("");
    expect(summary).toMatch(
      /^Part 5: expected 1\.4 s \(1\.0 s x 1\.4\), real \d+\.\d s \(\d+\.\d\dx; wall \d+\.\d s\)$/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
