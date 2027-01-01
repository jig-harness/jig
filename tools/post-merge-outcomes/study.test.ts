import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  spawnSync,
  withoutLeakyGitEnv,
} from "../../plugin/shared/guarded-git-spawn.ts";
import { isoFromMs, parseMs } from "../../plugin/shared/time.ts";
import { GRADES_SCHEMA } from "./audit.ts";
import { gitIn, initRepo } from "./git-history-test-fixture.ts";
import { SCHEMA as EVIDENCE_SCHEMA } from "./evidence.ts";
import { DEFAULT_PROTOCOL, digest } from "./protocol.ts";
import { SCENARIO_NAMES } from "./scenarios.ts";

const SCRIPT = resolve(import.meta.dir, "study.ts");

function run(...args: string[]) {
  const result = spawnSync("bun", [SCRIPT, ...args], {
    env: withoutLeakyGitEnv(),
    maxBuffer: 32 * 1024 * 1024,
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

const EXPECTED: Record<string, string[]> = {
  "stated-revert": [
    "stated revert: 1 of 2 over",
    "candidate repair (declared commit type) [unadjudicated]: 0 of 2 over",
  ],
  "stated-repair": [
    "stated repair: 1 of 2 over",
    "candidate repair (declared commit type) [unadjudicated]: 0 of 2 over",
  ],
  "candidate-repair": [
    "candidate repair (declared commit type) [unadjudicated]: 1 of 2 over",
    "any later revision: 1 of 2 over",
  ],
  "overlap-under": [
    "candidate repair (declared commit type) [unadjudicated]: 0 of 1 over",
    "any later revision: 1 of 1 over",
    "loosely flagged 1 of 1",
  ],
  "planned-follow-up": [
    "planned follow-up (expected work, not a repair): 1 of 2 over",
    "candidate repair (declared commit type) [unadjudicated]: 0 of 2 over",
  ],
  "mechanical-regeneration": [
    "any later revision: 0 of 2 over",
    "candidate repair (declared commit type) [unadjudicated]: 0 of 2 over",
  ],
  "open-window": ["bounds 0% to 100% (open 1, unknown 0); coverage 0%"],
  "missing-attribute": [
    "small / feature: 0 of 1 over",
    "small / unknown: 1 of 2 over",
    "fallback:",
    "unknown, never zero",
  ],
  "mapping-squash": [
    "merge mappings: squash 2, merge commit 0, rebase 0, direct 0",
    "candidate repair (declared commit type) [unadjudicated]: 1 of 2 over",
  ],
  "mapping-merge": [
    "merge mappings: squash 1, merge commit 1, rebase 0, direct 0",
    "candidate repair (declared commit type) [unadjudicated]: 1 of 2 over",
  ],
  "mapping-rebase": [
    "merge mappings: squash 1, merge commit 0, rebase 1, direct 0",
    "candidate repair (declared commit type) [unadjudicated]: 1 of 2 over",
  ],
  audit: [
    "group each row belongs to is hidden",
    "flagged 1 of 1 available, loosely flagged 1 of 1, unflagged controls 4 of 4",
    "grade: __",
  ],
};

describe("demonstration scenarios", () => {
  it("has an expectation for every scenario", () => {
    expect(Object.keys(EXPECTED).sort()).toEqual([...SCENARIO_NAMES].sort());
  });

  for (const name of SCENARIO_NAMES) {
    it(`${name} reports what it was built to show`, () => {
      const result = run("--scenario", name);
      expectSpawnExit(
        {
          exitCode: result.status,
          stdout: result.stdout,
          stderr: result.stderr,
        },
        0,
      );
      const text = result.stdout;
      expect(text.split("\n")[0]).toContain(
        "a demonstration on synthetic history",
      );
      expect(text).toContain("Candidate rates are unadjudicated");
      for (const phrase of EXPECTED[name] ?? ["?"])
        expect(text).toContain(phrase);
      if (name === "audit") {
        const rows = text
          .split("\n")
          .filter((line) => line.trimStart().startsWith("row-"));
        expect(rows).toHaveLength(6);
        for (const row of rows) {
          expect(row).not.toContain("flagged");
          expect(row).not.toContain("unflagged");
          expect(row).not.toContain("loosely");
          expect(row).not.toContain("lines ");
          expect(row).not.toContain("share ");
          expect(row).not.toContain("days ");
          expect(row).not.toContain("commit type ");
          expect(row).toContain("grade: __");
        }
      }
    });
  }
});

describe("the command boundary", () => {
  let scratch: string;

  beforeAll(() => {
    scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-study-")));
  });
  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it("prints a new digest and fractional share when a threshold is edited", () => {
    const first = run("--scenario", "candidate-repair").stdout;
    const firstDigest = /Protocol ([0-9a-f]{12})/.exec(first)?.[1];
    const protocol = {
      ...DEFAULT_PROTOCOL,
      candidate: {
        ...DEFAULT_PROTOCOL.candidate,
        minLines: 11,
        minShare: 0.504,
      },
    };
    const file = join(scratch, "protocol.json");
    writeFileSync(file, JSON.stringify(protocol));
    const second = run("--scenario", "candidate-repair", "--protocol", file);
    expectSpawnExit(
      { exitCode: second.status, stdout: second.stdout, stderr: second.stderr },
      0,
    );
    const secondDigest = /Protocol ([0-9a-f]{12})/.exec(second.stdout)?.[1];
    expect(secondDigest).toBe(digest(protocol));
    expect(secondDigest).not.toBe(firstDigest);
    expect(second.stdout).toContain("50.4% of the later change");
    expect(second.stdout).toContain(
      "candidate repair (declared commit type) [unadjudicated]: 0 of 2 over",
    );
  });

  it("exits 2 for an invalid protocol or malformed evidence", () => {
    const badProtocol = join(scratch, "bad-protocol.json");
    writeFileSync(
      badProtocol,
      JSON.stringify({ ...DEFAULT_PROTOCOL, extra: 1 }),
    );
    const protocol = run(
      "--scenario",
      "candidate-repair",
      "--protocol",
      badProtocol,
    );
    expectSpawnExit(
      {
        exitCode: protocol.status,
        stdout: protocol.stdout,
        stderr: protocol.stderr,
      },
      2,
    );
    expect(protocol.stderr).toContain("not a protocol field");
    const badEvidence = join(scratch, "bad-evidence.json");
    writeFileSync(
      badEvidence,
      JSON.stringify({ schema: "wrong", changes: {} }),
    );
    const evidence = run(
      "--scenario",
      "candidate-repair",
      "--attributes",
      badEvidence,
    );
    expectSpawnExit(
      {
        exitCode: evidence.status,
        stdout: evidence.stdout,
        stderr: evidence.stderr,
      },
      2,
    );
    expect(evidence.stderr).toContain("schema: must be");
  });

  it("runs over a local repository, sanitizes control characters, and labels candidate rates unadjudicated", () => {
    const repo = join(scratch, "repo");
    const env = withoutLeakyGitEnv();
    const git = (args: string[], date?: string) => {
      const result = spawnSync("git", args, {
        cwd: repo,
        env: date
          ? { ...env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }
          : env,
      });
      expectSpawnExit(
        {
          exitCode: result.status,
          stdout: result.stdout,
          stderr: result.stderr,
        },
        0,
      );
    };
    mkdirSync(repo, { recursive: true });
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.name", "Test"]);
    git(["config", "user.email", "test@example.com"]);
    const t0 = isoFromMs(parseMs("2026-01-01T00:00:00Z"));
    const t1 = isoFromMs(parseMs("2026-01-02T00:00:00Z"));
    const lines = (prefix: string, count: number) =>
      `${Array.from({ length: count }, (_, i) => `${prefix}-${i + 1}`).join("\n")}\n`;
    writeFileSync(join(repo, "a.txt"), lines("base", 12));
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "feat: base (#1)"], t0);
    writeFileSync(
      join(repo, "a.txt"),
      lines("base", 12).split("\n").slice(8).join("\n"),
    );
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "fix: repair base (#2)"], t1);
    const evidenceFile = join(scratch, "evidence.json");
    writeFileSync(
      evidenceFile,
      JSON.stringify({
        schema: EVIDENCE_SCHEMA,
        changes: {
          "pr#1": { model: "alpha\nforged-line\x1b[31m" },
        },
      }),
    );
    const result = run(
      "--repo",
      repo,
      "--until",
      "2026-03-01T00:00:00Z",
      "--repository",
      "example/app\nInjected",
      "--attributes",
      evidenceFile,
    );
    expectSpawnExit(
      { exitCode: result.status, stdout: result.stdout, stderr: result.stderr },
      0,
    );
    const text = result.stdout;
    expect(text.split("\n")[0]).toContain(
      "an observation of example/app\\nInjected on main to 2026-03-01",
    );
    expect(text).toContain("alpha\\nforged-line\\x1b[31m");
    expect(text).not.toContain("\x1b[31m");
    expect(text).toContain("Candidate rates are unadjudicated");
    expect(text).toContain(`Protocol ${digest(DEFAULT_PROTOCOL)}`);
    expect(text).toContain(
      "candidate repair (declared commit type) [unadjudicated]: 1 of 1 over",
    );
    expect(text).toContain("bounds 100% to 100%");
    expect(text).toContain("coverage 100% (1/1 known)");
  });

  it("prints every overall rate with a denominator of zero for an empty date range", () => {
    const repo = join(scratch, "empty-date-range");
    initRepo(repo);
    gitIn(
      ["commit", "-q", "--allow-empty", "-m", "feat: base"],
      "2026-01-01T00:00:00Z",
      repo,
    );
    const { status, stderr, stdout } = run(
      "--repo",
      repo,
      "--since",
      "2026-02-01T00:00:00Z",
      "--until",
      "2026-03-01T00:00:00Z",
    );
    expectSpawnExit({ exitCode: status, stderr, stdout }, 0);
    const expected = [
      "stated revert",
      "stated repair",
      "candidate repair (declared commit type) [unadjudicated]",
      "candidate repair (title or label fallback) [unadjudicated]",
      "planned follow-up (expected work, not a repair)",
      "any later revision",
    ].map(
      (label) =>
        `    ${label}: 0 of 0 over (no changes); fix origins in study: unknown 0/0, missing 0/0, named 0/0 (no fixes)`,
    );
    const rows = stdout.split("\n").filter((line) => /^ {4}\S/.test(line));
    expect(rows).toEqual([...expected, ...expected]);
  });

  it("states flagged precision for bound grades and rejects mismatched sheets or ordinal keys", () => {
    const first = run("--scenario", "audit", "--json");
    expectSpawnExit(
      { exitCode: first.status, stdout: first.stdout, stderr: first.stderr },
      0,
    );
    const parsed = JSON.parse(first.stdout) as {
      audit: {
        sheet: {
          sheetId: string;
          rows: {
            row: string;
            pairId: string;
            baseId: string;
            laterId: string;
          }[];
        };
      };
    };
    const flagged = parsed.audit.sheet.rows.find(
      (row) => row.baseId === "pr#1" && row.laterId === "pr#2",
    );
    expect(flagged).toBeDefined();
    const pairId = (flagged as { pairId: string }).pairId;
    const gradeFile = join(scratch, "grades.json");
    writeFileSync(
      gradeFile,
      JSON.stringify({
        schema: GRADES_SCHEMA,
        sheetId: parsed.audit.sheet.sheetId,
        grades: { [pairId]: true },
      }),
    );
    const graded = run("--scenario", "audit", "--grades", gradeFile);
    expectSpawnExit(
      { exitCode: graded.status, stdout: graded.stdout, stderr: graded.stderr },
      0,
    );
    expect(graded.stdout).toContain(
      "Flagged precision: 1 of 1 graded rows were real defects (100%)",
    );

    // Mismatched protocol changes sheetId and refuses stale grades:
    const otherProtocol = join(scratch, "other-protocol.json");
    writeFileSync(
      otherProtocol,
      JSON.stringify({
        ...DEFAULT_PROTOCOL,
        audit: { ...DEFAULT_PROTOCOL.audit, seed: 9 },
      }),
    );
    const stale = run(
      "--scenario",
      "audit",
      "--protocol",
      otherProtocol,
      "--grades",
      gradeFile,
    );
    expectSpawnExit(
      { exitCode: stale.status, stdout: stale.stdout, stderr: stale.stderr },
      2,
    );
    expect(stale.stderr).toContain("does not match audit sheet");

    // Bare ordinal key is rejected:
    const ordinalFile = join(scratch, "ordinal-grades.json");
    writeFileSync(
      ordinalFile,
      JSON.stringify({
        schema: GRADES_SCHEMA,
        sheetId: parsed.audit.sheet.sheetId,
        grades: { "row-01": true },
      }),
    );
    const rejected = run("--scenario", "audit", "--grades", ordinalFile);
    expectSpawnExit(
      {
        exitCode: rejected.status,
        stdout: rejected.stdout,
        stderr: rejected.stderr,
      },
      2,
    );
    expect(rejected.stderr).toContain("unknown or mismatched pair ids");
  });

  it("writes nothing in the working directory", () => {
    const empty = join(scratch, "empty");
    mkdirSync(empty, { recursive: true });
    const result = spawnSync(
      "bun",
      [SCRIPT, "--scenario", "candidate-repair"],
      {
        cwd: empty,
        env: withoutLeakyGitEnv(),
      },
    );
    expectSpawnExit(
      { exitCode: result.status, stdout: result.stdout, stderr: result.stderr },
      0,
    );
    expect(readdirSync(empty)).toEqual([]);
  });

  it("keeps network clients out of the study source", () => {
    const dir = import.meta.dir;
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
      const source = readFileSync(join(dir, file), "utf8");
      expect(source).not.toMatch(
        /node:(?:http|https|net|dns|tls|dgram)|(?:^|[^\w.])fetch\s*\(|WebSocket|XMLHttpRequest|Bun\.connect|Bun\.fetch/,
      );
    }
  });
});
