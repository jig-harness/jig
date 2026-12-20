// Scope: tests for hub-recovery-gate.ts on small suites of their own: which
// child runs let the gate pass, and what its archive holds.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import type { Child } from "./hub-recovery-gate/child-run.ts";
import { formatReport, redact, runGate } from "./hub-recovery-gate.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const DATABASE = "postgres://example-user@127.0.0.1:1/example";
const PASSES = `test("holds", () => {});`;
const FAILS = `describe("outer", () => { describe("in < out", () => {
  test("breaks", () => { throw new Error("broken"); });
}); });`;

let work = "";
let made = 0;
beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "jig-recovery-gate-test-"));
});
afterAll(() => rmSync(work, { recursive: true, force: true }));

/** A test file with this body, outside the repository. */
function suite(body: string): Child {
  const path = join(work, `suite-${++made}.test.ts`);
  writeFileSync(path, `import { describe, test } from "bun:test";\n${body}\n`);
  return { kind: "suite", path };
}

/** A command that prints this text and exits with this code. */
function check(text: string, code: number): Child {
  const path = join(work, `check-${++made}.ts`);
  writeFileSync(
    path,
    `console.log(${JSON.stringify(text)});\nprocess.exitCode = ${code};\n`,
  );
  return { kind: "check", path };
}

async function gate(
  scenarios: Record<string, readonly Child[]>,
  postgres?: string,
  withinSec?: number,
) {
  const archive = join(work, `archive-${++made}`);
  const report = await runGate(
    ROOT,
    archive,
    Object.entries(scenarios).map(([name, children]) => ({ name, children })),
    { ...process.env, JIG_HUB_POSTGRES_TEST_URL: postgres },
    withinSec,
  );
  const read = (file: string) => readFileSync(join(archive, file), "utf8");
  return { report, archive, read };
}

/** What the gate says about one child that runs alone. */
async function verdict(child: Child, postgres?: string) {
  const { report } = await gate({ only: [child] }, postgres);
  const [only] = report.scenarios;
  return {
    ok: report.ok,
    problems: only?.problems.map((line) =>
      line.split(": ").slice(1).join(": "),
    ),
    notRun: only?.notRun,
  };
}

const refused = (...problems: string[]) => ({
  ok: false,
  problems,
  notRun: [],
});

describe("the recovery gate", () => {
  test("runs every scenario after one failed, and names the failed case", async () => {
    const { report } = await gate({
      first: [suite(FAILS)],
      second: [suite(PASSES)],
    });
    expect(report.ok).toBe(false);
    expect(report.scenarios.map(({ name, status }) => [name, status])).toEqual([
      ["first", "failed"],
      ["second", "passed"],
    ]);
    expect(report.scenarios[0]?.problems[0]).toEndWith(
      "failed: outer > in < out > breaks",
    );
    expect(report.firstFailureMs).toBeGreaterThan(0);
    expect(report.firstFailureMs).toBeLessThan(report.wallMs);
    expect(formatReport(report)).toContain("FAIL  first");
  });

  test("fails on a suite that is missing", async () => {
    const child: Child = { kind: "suite", path: "tools/packages/none.test.ts" };
    expect(await verdict(child)).toEqual(refused(`missing: ${child.path}`));
  });

  test("fails on a suite that runs no test", async () => {
    const { ok, problems } = await verdict(suite(""));
    expect(ok).toBe(false);
    expect(problems).toContain("ran no test");
  });

  test("fails on a skipped case, also beside one that passed", async () => {
    const child = suite(`${PASSES} test.skip("left out", () => {});`);
    expect(await verdict(child)).toEqual({
      ...refused("skipped: left out"),
      notRun: ["left out"],
    });
  });

  test("lets a PostgreSQL case be left out only where no server is named", async () => {
    const child = suite(`${PASSES} test.skip("a PostgreSQL log", () => {});`);
    const notRun = ["a PostgreSQL log"];
    expect(await verdict(child)).toEqual({ ok: true, problems: [], notRun });
    expect(await verdict(child, DATABASE)).toEqual({
      ...refused("skipped: a PostgreSQL log"),
      notRun,
    });
  });

  test("fails on a suite whose only cases were left out", async () => {
    const child = suite(`test.skip("a PostgreSQL log", () => {});`);
    expect(await verdict(child)).toMatchObject({
      ok: false,
      problems: ["ran no test"],
    });
  });

  test("fails on a suite that dies before its report", async () => {
    const child = suite(`test("dies", () => process.exit(0));`);
    const { ok, problems } = await verdict(child);
    expect(ok).toBe(false);
    expect(problems).toContain("ran no test");
  });

  test("ends within its time when a suite hangs, and archives every scenario", async () => {
    const hangs = suite(
      `test("hangs", async () => { console.log("began"); await Bun.sleep(60_000); }, 60_000);`,
    );
    const { report, read } = await gate(
      { first: [hangs], second: [hangs] },
      undefined,
      3,
    );
    expect(report.ok).toBe(false);
    expect(report.wallMs).toBeLessThan(20_000);
    expect(report.scenarios.map(({ problems }) => problems)).toEqual([
      expect.arrayContaining([expect.stringMatching(/ran longer than \d+ s$/)]),
      expect.arrayContaining([expect.stringMatching(/ran longer than \d+ s$/)]),
    ]);
    expect(read("first/output-1.log")).toContain("began");
    expect(JSON.parse(read("report.json"))).toMatchObject({ ok: false });
  }, 60_000);

  test("leaves no folder of a suite that it had to stop", async () => {
    const note = join(work, "folder");
    const { report } = await gate(
      {
        only: [
          suite(`import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
test("hangs", async () => {
  writeFileSync(${JSON.stringify(note)}, mkdtempSync(tmpdir() + "/left-"));
  await Bun.sleep(60_000);
}, 60_000);`),
        ],
      },
      undefined,
      3,
    );
    expect(report.ok).toBe(false);
    expect(readFileSync(note, "utf8")).toContain("left-");
    expect(existsSync(readFileSync(note, "utf8"))).toBe(false);
  }, 60_000);

  test("reads the stages and the seeded faults of a check", async () => {
    const report = (ok: boolean, failures: string[], caught: boolean) =>
      JSON.stringify({
        ok,
        stages: [{ name: "replay", ms: 1.5, failures }],
        faults: [{ fault: "lost-row", layer: "storage", caught }],
      });
    expect(await verdict(check(report(true, [], true), 0))).toEqual({
      ok: true,
      problems: [],
      notRun: [],
    });
    expect(await verdict(check(report(false, ["differs"], false), 1))).toEqual(
      refused("failed: replay", "failed: lost-row in storage"),
    );
    expect(await verdict(check(report(true, [], true), 3))).toEqual(
      refused("exited 3 without naming a failure"),
    );
    const { problems } = await verdict(check("no report", 0));
    expect(problems).toContain("printed no JSON report");
  });

  test("fails on a check that reports no stage or no seeded fault", async () => {
    const stages = [{ name: "replay", ms: 1, failures: [] }];
    const faults = [{ fault: "lost-row", layer: "storage", caught: true }];
    for (const [report, problem] of [
      [{ ok: true, stages, faults: [] }, "reported no faults"],
      [{ ok: true, stages: [], faults }, "reported no stages"],
      [{ ok: true, stages }, "reported no faults"],
    ] as const)
      expect(await verdict(check(JSON.stringify(report), 0))).toMatchObject({
        ok: false,
        problems: expect.arrayContaining([problem]),
      });
  });

  test("archives why a check failed, and what it printed without a report", async () => {
    const failing = JSON.stringify({
      ok: false,
      stages: [{ name: "replay", ms: 1, failures: ["the epoch differs"] }],
    });
    const { read } = await gate({
      only: [check(failing, 1), check("no report", 1)],
    });
    expect(read("only/output-1.log")).toContain("the epoch differs");
    expect(read("only/output-2.log")).toContain("no report");
  });

  test("archives each scenario apart, with its origin, facts and output", async () => {
    const child = suite(`import { appendFileSync } from "node:fs";
test("states a fact", () => {
  appendFileSync(process.env.JIG_RECOVERY_GATE_FACTS!, '{"recoveryEpoch":1}\\n');
  console.log(process.cwd(), "${homedir()}/notes", "${DATABASE}");
});`);
    const { report, read } = await gate({
      bootstrap: [child],
      restore: [suite(PASSES)],
    });
    expect(report.ok).toBe(true);
    const bootstrap = JSON.parse(read("bootstrap/evidence.json"));
    expect(bootstrap).toMatchObject({
      scenario: "bootstrap",
      status: "passed",
      source: { dirty: expect.any(Boolean) },
      runs: [{ passed: 1, failed: 0, facts: [{ recoveryEpoch: 1 }] }],
    });
    expect(bootstrap.source.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(bootstrap.tools.bun).toStartWith(Bun.version);
    expect(bootstrap.inputs.packages["@jig/hub"]).toMatch(/^[0-9a-f]{64}$/);
    expect(bootstrap.inputs.lockfile).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.parse(read("restore/evidence.json")).runs[0].facts).toEqual([]);
    expect(read("bootstrap/output-1.log")).toContain(
      "<repository> ~/notes <postgres>",
    );
    for (const file of [
      "report.json",
      "bootstrap/evidence.json",
      "bootstrap/output-1.log",
    ])
      for (const secret of [ROOT, homedir(), DATABASE])
        expect(read(file)).not.toContain(secret);
  });

  test("writes no key, token or database address", () => {
    const key = "PRIVATE KEY-----";
    const text = `-----BEGIN ${key}\nabc\n-----END ${key} Bearer abc ${DATABASE}`;
    expect(redact(text, ROOT)).toBe("<private key> Bearer <token> <postgres>");
  });

  test("refuses to mix its evidence with an older run's", async () => {
    const archive = join(work, "used");
    mkdirSync(archive);
    writeFileSync(join(archive, "report.json"), "{}");
    const run = Bun.spawnSync(
      [
        process.execPath,
        join(ROOT, "tools/packages/hub-recovery-gate.ts"),
        "--archive",
        archive,
      ],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(run, 2);
    expect(run.stderr.toString()).toContain("not empty");
    expect(existsSync(join(archive, "bootstrap"))).toBe(false);
  });
});
