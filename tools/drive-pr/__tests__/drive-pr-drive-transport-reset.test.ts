/**
 * drive-pr suite: a review pass or CI-repair pass that exited non-zero on a
 * confirmed transient provider transport reset (`Transport: ECONNRESET`, or the
 * forwarder's explicitly marked `502 jig_upstream_error`) restarts within
 * `drive.pass_transport_retries`, without charging `drive.ci_repair_rounds` or
 * parking the account, and stops once that durable budget is spent.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  DORMANT_ARM,
  REVIEWER_RUN,
  scratchClean,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";
import { runDriveIn, state } from "./drive-loop-harness.ts";
import { ownTree } from "./drive-pr-pickup-fixtures.ts";

useDrivePrSuite();

const OPENCODE_RESET =
  'printf \'%s\\n\' \'{"type":"error","error":{"type":"unknown","message":"Transport: ECONNRESET: The socket connection was closed unexpectedly"}}\' >&2\nexit 1';
const FORWARDER_RESET =
  'printf \'%s\\n\' \'API Error: 502 {"status":502,"transport":"ECONNRESET","error":{"type":"jig_upstream_error","message":"Jig could not reach provider host api.example"}}\' >&2\nexit 1';

const ENV = {
  JIG__DRIVE__PASS_TRANSPORT_RETRIES: "1",
  DRIVE_PR_CI_REPAIR_ROUNDS: "1",
};

const WALL_OVERLAY = [
  "repository:",
  "  base_branch: develop",
  "review:",
  '  bots: ["review-bot[bot]"]',
  "  reviewer_app: example-review",
  "ci:",
  "  required_checks: [build]",
  "",
].join("\n");

function writeWallOverlay(dir: string): string {
  const overlay = join(dir, "provider-wall.yaml");
  writeFileSync(overlay, WALL_OVERLAY);
  return overlay;
}

/**
 * A preload that lets a CI-repair pass read the policy base at the tree's own
 * HEAD: the scratch fixture has no fetchable origin to resolve it from.
 */
function policyBasePreload(dir: string): string {
  const module = join(
    import.meta.dir,
    "../../../packages/harness/src/skills/drive-pr/lib/driver/policy-base.ts",
  );
  const preload = join(dir, "policy-preload.ts");
  writeFileSync(
    preload,
    [
      'import { mock } from "bun:test";',
      `const path = ${JSON.stringify(module)};`,
      "const m = await import(path);",
      "mock.module(path, () => ({",
      "  ...m,",
      "  announcePolicyBase: async () => {",
      '    const r = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: process.cwd() });',
      "    process.env.DRIVE_PR_POLICY_BASE = r.stdout.toString().trim();",
      "    delete process.env.DRIVE_PR_POLICY_BASE_UNREADABLE;",
      "  },",
      "}));",
      "",
    ].join("\n"),
  );
  return preload;
}

describe("drive.ts restarts a pass after a transient provider transport reset", () => {
  it("restarts a review pass within drive.pass_transport_retries, then stops naming the budget", async () => {
    const { dir, stateDir } = writeFixture(
      {
        threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
        head: scratchClean.head,
        reviewedSha: scratchClean.head,
        checkRuns: [REVIEWER_RUN, DORMANT_ARM],
      },
      scratchClean.dir,
    );
    const args = [
      "--no-head-sync",
      "--max-rounds",
      "3",
      "--",
      "sh",
      "-c",
      OPENCODE_RESET,
      "pass for 999",
    ];
    const r = await runDriveIn(dir, stateDir, args, scratchClean.dir, {
      env: ENV,
    });
    expectSpawnExit({ ...r, stdout: null }, 1);
    expect(r.stderr).toContain("transport retry 1 of 1");
    expect(r.stderr).toContain("provider transport retry budget is spent");
    expect(r.stderr).toContain("drive.pass_transport_retries");
    expect(r.stderr).toContain("Transport: ECONNRESET");
    const after = await state(stateDir, ["get", "999"], scratchClean.dir);
    const parsed = JSON.parse(after.stdout);
    expect(parsed.transportRetries).toBe(1);
    expect(parsed.quotaPark).toBeNull();
    expect(parsed.deadlineRetries ?? 0).toBe(0);

    // The durable count spans a re-arm: the budget is already spent.
    const again = await runDriveIn(dir, stateDir, args, scratchClean.dir, {
      env: ENV,
    });
    expectSpawnExit({ ...again, stdout: null }, 1);
    expect(again.stderr).not.toContain("Restarting: transport retry");
    expect(again.stderr).toContain("1 restart(s) already taken by this drive");
    const persisted = await state(stateDir, ["get", "999"], scratchClean.dir);
    expect(JSON.parse(persisted.stdout).transportRetries).toBe(1);
  }, 120_000);

  it("publishes the count to the drive ledger before the replacement pass", async () => {
    const tree = ownTree("transport-ledger");
    const { dir, stateDir } = writeFixture(
      {
        threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
        head: scratchClean.head,
        reviewedSha: scratchClean.head,
        checkRuns: [REVIEWER_RUN, DORMANT_ARM],
      },
      tree,
    );
    // The comment listing fails from the first pass on, so the ledger cannot be written, so only the publish
    // that admits the restart can keep a second pass from running.
    const script = `echo ran >> '${join(dir, "passes")}'\n: > '${join(dir, "paginate-fails")}'\n${OPENCODE_RESET}`;
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--no-head-sync", "--", "sh", "-c", script, "pass for 999"],
      tree,
      { env: { ...ENV, DRIVE_PR_LEDGER: "on" } },
    );
    expectSpawnExit({ ...r, stdout: null }, 1);
    expect(r.stderr).toContain("Could not publish this restart");
    expect(r.stderr).not.toContain("Restarting: transport retry");
    expect(readFileSync(join(dir, "passes"), "utf8")).toBe("ran\n");
  }, 120_000);

  it("restarts a CI-repair pass after the forwarder's 502 without charging its repair budget", async () => {
    const { dir, stateDir } = writeFixture(
      {
        threads: [],
        head: scratchClean.head,
        reviewedSha: scratchClean.head,
        checkRuns: [REVIEWER_RUN, DORMANT_ARM],
        statuses: [
          { context: "build", state: "failure", description: "failed" },
        ],
      },
      scratchClean.dir,
    );
    const preload = policyBasePreload(dir);
    const overlay = writeWallOverlay(dir);
    const r = await runDriveIn(
      dir,
      stateDir,
      [
        "--keep-draft",
        "--no-head-sync",
        "--",
        "sh",
        "-c",
        FORWARDER_RESET,
        "pass for 999",
      ],
      scratchClean.dir,
      {
        preload,
        env: {
          ...ENV,
          JIG_OVERLAY: overlay,
          DRIVE_PR_CONFLICT_REPAIR_ROUNDS: "1",
        },
      },
    );
    expectSpawnExit({ ...r, stdout: null }, 1);
    expect(r.stderr).toContain("transport retry 1 of 1");
    expect(r.stderr).toContain("CI-repair pass");
    expect(r.stderr).toContain("provider transport retry budget is spent");
    const after = await state(stateDir, ["get", "999"], scratchClean.dir);
    const parsed = JSON.parse(after.stdout);
    expect(parsed.transportRetries).toBe(1);
    expect(parsed.quotaPark).toBeNull();
    expect(parsed.ciActions ?? []).toEqual([]);
  }, 120_000);

  it("bumps and clears the durable transport count through drive-state.ts", async () => {
    const tree = ownTree("transport-count");
    const { dir, stateDir } = writeFixture({ threads: [] }, tree);
    const bumped = await state(
      stateDir,
      ["transport-retries", "999", "--set", "bump"],
      tree,
    );
    expectSpawnExit(bumped, 0, "drive-state.ts transport-retries");
    expect(bumped.stdout.trim()).toBe("1");
    const read = await state(stateDir, ["get", "999"], tree);
    expect(JSON.parse(read.stdout).transportRetries).toBe(1);
    const cleared = await state(
      stateDir,
      ["transport-retries", "999", "--set", "clear"],
      tree,
    );
    expectSpawnExit(cleared, 0, "drive-state.ts transport-retries");
    expect(cleared.stdout.trim()).toBe("0");
    expect(
      JSON.parse((await state(stateDir, ["get", "999"], tree)).stdout)
        .transportRetries,
    ).toBe(0);
    expect(dir).toBeDefined();
  }, 60_000);

  it("refuses a malformed drive.pass_transport_retries before spawning a pass", async () => {
    const { dir, stateDir } = writeFixture(
      {
        threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
        head: scratchClean.head,
        reviewedSha: scratchClean.head,
      },
      scratchClean.dir,
    );
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--no-head-sync", "--", "sh", "-c", "echo RAN_THE_PASS; exit 0"],
      scratchClean.dir,
      { env: { JIG__DRIVE__PASS_TRANSPORT_RETRIES: "ten" } },
    );
    expectSpawnExit({ ...r, stdout: null }, 1);
    expect(r.stderr).toContain(
      "drive.pass_transport_retries must be a whole number",
    );
    expect(r.stderr).not.toContain("RAN_THE_PASS");
  }, 120_000);
});
