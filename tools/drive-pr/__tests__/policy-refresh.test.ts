/**
 * drive-pr suite: the driver's refresh of the policy it judges by
 * (`lib/driver/policy-refresh.ts`). Each case runs in a child process, so the
 * exported variables never touch this process's own.
 */
import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { DRIVE_EXIT } from "../../../packages/harness/src/skills/drive-pr/lib/status/terminal-states.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { gitCleanEnv, SCRIPTS, useDrivePrSuite } from "./drive-pr-harness.ts";
import { clone, forgeRemoteGit } from "./policy-base-fixture.ts";
import { prBaseGh } from "./round-plan-fixtures.ts";

useDrivePrSuite();

const INHERITED = "f".repeat(40);
const HELD = "ci:\n  required_checks: [gates]\n  hold_label: ci:hold\n";

/** Spends the forge's rate limit in the child of `refresh`. */
const SPENT = `writeFileSync(process.env.PR_LIMITED, "");`;

interface Refreshed {
  /** The waits before another read, in seconds. */
  waits: number[];
  /** What each refresh ended with: `ok`, `limit` or the exit code. */
  ended: (string | number)[];
  base: string;
  bound: string;
  holdLabel: string | null;
  /** The integration commit and the named file that a program the pass starts in the checkout sees. */
  inPass: string[];
}

/** A `gh` for the front of `PATH` that the forge's limit refuses once `dir` holds the file `spent`. */
function limitedGh(dir: string): string {
  const bin = join(dir, "limited-gh");
  mkdirSync(bin, { recursive: true });
  writeFakeProgram(
    join(bin, "gh"),
    `#!/usr/bin/env sh
if [ -f "${join(dir, "spent")}" ]; then
  echo "GraphQL: API rate limit exceeded for user ID 1." >&2
  exit 1
fi
exec "${join(prBaseGh(), "gh")}" "$@"
`,
  );
  return bin;
}

/**
 * Refresh the policy of #999 in `dir` once for each count of `failures`, that
 * many `ls-remote` calls failing first. `before.last` runs in the child before
 * the last refresh. `announce` refreshes as a decision or a pass does.
 */
async function refresh(
  dir: string,
  failures: number[],
  before: { last?: string; announce?: boolean } = {},
): Promise<Refreshed & { stderr: string }> {
  const failing = join(dir, "failing");
  writeFileSync(failing, "0");
  const proc = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const { appendFileSync, writeFileSync } = await import("node:fs");
       const p = await import(process.env.PR_REFRESH);
       const o = await import(process.env.PR_OVERLAY);
       const waits = [], ended = [];
       const failures = JSON.parse(process.env.PR_FAILURES);
       for (const [i, count] of failures.entries()) {
         writeFileSync(process.env.PR_FAILING, String(count));
         if (i === failures.length - 1) { ${before.last ?? ""} }
         try {
           const limit = ${
             before.announce === true
               ? `(await p.announcePolicyBase("999"), null)`
               : `await p.refreshDrivePolicy("999", async (s) => { waits.push(s); })`
           };
           ended.push(limit === null ? "ok" : "limit");
         } catch (e) { ended.push(e.code ?? String(e)); }
       }
       let holdLabel = null;
       try { holdLabel = o.ciHoldLabelSetting() ?? null; } catch (e) { holdLabel = "unreadable"; }
       process.stdout.write(JSON.stringify({
         waits, ended, holdLabel,
         inPass: JSON.parse(Bun.spawnSync(
           [process.execPath, "-p", "JSON.stringify([process.env.DRIVE_PR_POLICY_BOUND, process.env.JIG_OVERLAY])"],
           { env: process.env },
         ).stdout.toString()),
         base: process.env.DRIVE_PR_POLICY_BASE,
         bound: process.env.DRIVE_PR_POLICY_BOUND,
       }));`,
    ],
    {
      cwd: dir,
      env: {
        ...gitCleanEnv(),
        PATH: [
          forgeRemoteGit(dir, failing),
          limitedGh(dir),
          process.env.PATH,
        ].join(delimiter),
        PR_REFRESH: join(SCRIPTS, "lib/driver/policy-refresh.ts"),
        PR_OVERLAY: join(
          SCRIPTS,
          "../../../../../plugin/shared/drive/overlay.ts",
        ),
        PR_FAILURES: JSON.stringify(failures),
        PR_FAILING: failing,
        PR_LIMITED: join(dir, "spent"),
        JIG_CONSUMER_ROOT: dir,
        JIG_USER_LAYER: "off",
        // The suite points JIG_OVERLAY at its fixture; these cases read the clone.
        JIG_OVERLAY: "",
        DRIVE_PR_TARGET: "999",
        DRIVE_PR_POLICY_BASE: INHERITED,
        DRIVE_PR_POLICY_BOUND: INHERITED,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expectSpawnExit({ exitCode, stdout, stderr }, 0);
  return { ...(JSON.parse(stdout) as Refreshed), stderr };
}

/** A clone whose integration branch is `develop`, so its pull request is not stacked. */
const unstacked = () =>
  clone(HELD, "{}\n", true, true, "repository:\n  base_branch: develop\n");

describe("refreshDrivePolicy", () => {
  it("reads the base again after a failed call", async () => {
    const r = await refresh(clone(HELD, "{}\n"), [1]);
    expect(r.ended).toEqual(["ok"]);
    expect(r.waits).toEqual([2]);
    expect(r.holdLabel).toBe("ci:hold");
    expect(r.stderr).toContain("reading it again in 2s");
  });

  it("leaves no variable for an environment file in the checkout to set", async () => {
    const dir = unstacked();
    writeFileSync(
      join(dir, ".env"),
      `DRIVE_PR_POLICY_BOUND=${INHERITED}\nJIG_OVERLAY=planted.yaml\n`,
    );
    // The driver itself starts without environment files.
    const r = await refresh(dir, [0], {
      last: "delete process.env.JIG_OVERLAY;",
    });
    expect(r.ended).toEqual(["ok"]);
    expect([r.bound, ...r.inPass]).toEqual(["", "", ""]);
  });

  it("stops after its waits, and still names the hold label to release", async () => {
    const r = await refresh(clone(HELD, "{}\n"), [0, 99]);
    expect(r.ended).toEqual(["ok", 1]);
    expect(r.waits).toEqual([2, 10, 30]);
    expect(r.base).toMatch(/^[0-9a-f]{40}$/);
    expect(r.holdLabel).toBe("ci:hold");
    expect(r.stderr).toContain("cannot read the base configuration");
  });

  it("never falls back to a policy that it inherited", async () => {
    const r = await refresh(clone(HELD, "{}\n"), [99]);
    expect(r.ended).toEqual([1]);
    expect([r.base, r.bound]).toEqual(["", ""]);
    expect(r.holdLabel).toBe("unreadable");
  });

  it("hands a spent rate limit to the caller without another read", async () => {
    const r = await refresh(clone(HELD, "{}\n"), [0, 0], { last: SPENT });
    expect(r.ended).toEqual(["ok", "limit"]);
    expect(r.waits).toEqual([]);
  });

  it("stops a decision or a pass on a spent rate limit as rate limited", async () => {
    const r = await refresh(clone(HELD, "{}\n"), [0, 0], {
      last: SPENT,
      announce: true,
    });
    expect(r.ended).toEqual(["ok", DRIVE_EXIT.FORGE_RATE_LIMITED]);
    expect(r.stderr).toContain("met while the drive read its base policy");
  });

  it("refuses a base that broke mid-drive, and still names the hold label to release", async () => {
    const dir = unstacked();
    const git = (...args: string[]) => {
      const run = Bun.spawnSync(["git", ...args], {
        cwd: dir,
        env: gitCleanEnv(),
        stderr: "pipe",
      });
      const stdout = run.stdout.toString().trim();
      expectSpawnExit({ ...run, stdout, stderr: run.stderr.toString() }, 0);
      return stdout;
    };
    const head = git("rev-parse", "HEAD");
    writeFileSync(join(dir, ".config", "jig.yaml"), "ci: [");
    git("commit", "-qam", "broken", "--no-verify");
    const broken = git("rev-parse", "HEAD");
    git("reset", "-q", "--hard", head);
    const push = ["push", "-q", "origin", `${broken}:refs/heads/develop`];
    const r = await refresh(dir, [0, 0], {
      last: `Bun.spawnSync(["git", "-C", ${JSON.stringify(dir)}, ...${JSON.stringify(push)}], { env: { ...process.env, PATH: ${JSON.stringify(process.env.PATH)} } });`,
    });
    expect(r.ended).toEqual(["ok", 1]);
    expect(r.stderr).toContain("could not be parsed");
    expect(r.holdLabel).toBe("ci:hold");
  });
});

/**
 * The round's status read when the refresh before it met the forge's limit:
 * the driver answers the limit like one the gate reports, by waiting for its
 * reset, and never asks the gate.
 */
it("a round whose refresh meets a spent rate limit reports it as the gate does", async () => {
  const until = "2026-12-29T12:00:00.000Z";
  const proc = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const { mock } = await import("bun:test");
       const stub = async (path, over) => {
         const actual = await import(path);
         mock.module(path, () => ({ ...actual, ...over }));
       };
       const at = (name) => process.env.PR_SCRIPTS + "/lib/" + name;
       await stub(at("driver/unpushed.ts"), { measureUnpushed: async () => null });
       await stub(at("driver/policy-refresh.ts"), {
         refreshDrivePolicy: async () => ({ until: Date.parse(${JSON.stringify(until)}), reason: "spent" }),
       });
       await stub(at("run-drive-status.ts"), {
         runDriveStatus: async () => { throw new Error("the gate was asked"); },
       });
       const { readRoundStatus } = await import(at("driver/round-status.ts"));
       console.log(JSON.stringify(await readRoundStatus({ pr: "999", inheritedHead: "" }, [], [])));`,
    ],
    {
      env: { ...gitCleanEnv(), PR_SCRIPTS: SCRIPTS },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expectSpawnExit({ exitCode, stdout, stderr }, 0);
  expect(JSON.parse(stdout)).toMatchObject({
    code: DRIVE_EXIT.FORGE_RATE_LIMITED,
    status: { rateLimit: { until, reason: "spent" } },
  });
});
