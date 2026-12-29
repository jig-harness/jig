/**
 * drive-pr suite: the driver's export of the base-branch commit its autonomy
 * policy is read from (`lib/driver/policy-base.ts`). Each call runs in a
 * child process with a scrubbed environment, so the export never touches
 * this process's own.
 */

import { describe, expect, it } from "bun:test";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { gitCleanEnv, SCRIPTS, useDrivePrSuite } from "./drive-pr-harness.ts";
import { clone, forgeRemoteGit } from "./policy-base-fixture.ts";
import { prBaseGh } from "./round-plan-fixtures.ts";

useDrivePrSuite();

const STALE = "f".repeat(40);

/**
 * Resolve policy in `dir`, then print the autonomy line a driver pass
 * there reads; the exported variable starts out stale.
 */
async function exportIn(dir: string): Promise<{
  exported: string;
  line: string;
  stderr: string;
}> {
  const bin = forgeRemoteGit(dir);
  const proc = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const p = await import(process.env.PB_MODULE);
       delete process.env.DRIVE_PR_TARGET;
       await p.announcePolicyBaseForCaller("999");
       process.env.DRIVE_PR_TARGET = "999";
       const a = await import(process.env.PB_AUTONOMY);
       process.stdout.write(JSON.stringify({
         exported: process.env.DRIVE_PR_POLICY_BASE,
         line: a.describeAutonomy(a.currentAutonomy()),
       }));`,
    ],
    {
      cwd: dir,
      env: {
        ...gitCleanEnv(),
        PATH: `${bin}${delimiter}${prBaseGh()}${delimiter}${process.env.PATH}`,
        PB_MODULE: join(SCRIPTS, "lib", "driver", "policy-base.ts"),
        PB_AUTONOMY: join(SCRIPTS, "../../../../../plugin/shared/autonomy.ts"),
        JIG_CONSUMER_ROOT: dir,
        JIG_USER_LAYER: "off",
        // The suite points JIG_OVERLAY at its fixture; this probe reads the
        // clone's own working tree.
        JIG_OVERLAY: "",
        DRIVE_PR_TARGET: "999",
        DRIVE_PR_POLICY_BASE: STALE,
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
  return {
    ...(JSON.parse(stdout) as { exported: string; line: string }),
    stderr,
  };
}

describe("policy-base.ts", () => {
  it("exports the base branch's commit, and the drive reads its ceiling there", async () => {
    const dir = clone(
      "autonomy:\n  max_level: attended\n",
      "autonomy:\n  level: wide\n  max_level: wide\n",
    );
    const { exported, line } = await exportIn(dir);
    expect(exported).toMatch(/^[0-9a-f]{40}$/);
    expect(exported).not.toBe(STALE);
    expect(line).toStartWith("autonomy: attended (wide from ");
    expect(line).toContain(
      `policy from the base branch at ${exported.slice(0, 12)}`,
    );
  });

  it("bounds a stacked base by the integration branch's policy", async () => {
    const dir = clone(
      "autonomy:\n  max_level: wide\n",
      "autonomy:\n  level: wide\n  max_level: wide\n",
      true,
      true,
      "autonomy:\n  max_level: unattended\n",
    );
    const { line } = await exportIn(dir);
    expect(line).toContain("capped at unattended");
    expect(line).toContain("bounds the stacked base");
  });

  it("bounds a stacked base even when the pull request names that base as the integration branch", async () => {
    const dir = clone(
      "autonomy:\n  max_level: wide\n",
      "repository:\n  base_branch: develop\nautonomy:\n  level: wide\n  max_level: wide\n",
      true,
      true,
      "autonomy:\n  max_level: unattended\n",
    );
    const { line } = await exportIn(dir);
    expect(line).toContain("capped at unattended");
    expect(line).toContain("bounds the stacked base");
  });

  it("takes the integration branch the default branch's configuration declares, not the remote default", async () => {
    const dir = clone(
      "autonomy:\n  max_level: wide\n",
      "autonomy:\n  level: wide\n  max_level: wide\n",
      true,
      true,
      "repository:\n  base_branch: develop\nautonomy:\n  max_level: attended\n",
    );
    const { line } = await exportIn(dir);
    expect(line).toStartWith("autonomy: wide");
    expect(line).not.toContain("bounds the stacked base");
  });

  it("leaves the variable empty when the base is not in the clone, and the drive fails closed", async () => {
    const dir = clone(
      "autonomy:\n  max_level: wide\n",
      "autonomy:\n  level: wide\n  max_level: wide\n",
      false,
    );
    const { exported, line, stderr } = await exportIn(dir);
    expect(exported).toBe("");
    expect(stderr).toContain("the policy fails closed");
    expect(line).toStartWith("autonomy: attended (");
    expect(line).toContain("parked under human-decision");
  });

  it("fails closed when the base cannot be fetched, rather than reading a stale ref", async () => {
    const dir = clone(
      "autonomy:\n  max_level: wide\n",
      "autonomy:\n  level: wide\n  max_level: wide\n",
      true,
      false,
    );
    const { exported, stderr } = await exportIn(dir);
    expect(exported).toBe("");
    expect(stderr).toContain("cannot fetch origin/develop");
    expect(stderr).toContain("the policy fails closed");
  });
});
