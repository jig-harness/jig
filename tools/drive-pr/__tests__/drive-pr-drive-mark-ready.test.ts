/**
 * drive-pr suite: when the driver marks a draft Ready, as the base's
 * `pull_requests.mark_ready` says.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { load as loadYaml } from "../../../plugin/shared/yaml.ts";
import { PASS_LOUD, PASS_NOOP, runDriveIn } from "./drive-loop-harness.ts";
import {
  scratchClean,
  useDrivePrSuite,
  writeFixture as rawFixture,
} from "./drive-pr-harness.ts";

useDrivePrSuite();
setDefaultTimeout(120_000);

const writeFixture = (f: Parameters<typeof rawFixture>[0]) =>
  rawFixture(f, scratchClean.dir);

describe("drive.ts and pull_requests.mark_ready", () => {
  function withPolicy(dir: string, pullRequests: Record<string, unknown>) {
    const path = join(dir, "policy-overlay.json");
    const suite = loadYaml(
      readFileSync(process.env.JIG_OVERLAY as string, "utf8"),
    ) as Record<string, unknown>;
    writeFileSync(
      path,
      JSON.stringify({ ...suite, pull_requests: pullRequests }),
    );
    return { env: { JIG_OVERLAY: path } };
  }

  it("pull_requests.mark_ready: N waits for round N before marking Ready", async () => {
    const early = writeFixture({
      threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
      isDraft: true,
    });
    const r1 = await runDriveIn(
      early.dir,
      early.stateDir,
      ["--no-head-sync", "--max-rounds", "1", "--", ...PASS_LOUD],
      undefined,
      withPolicy(early.dir, { mark_ready: 2 }),
    );
    expect(r1.stderr).toContain("RAN_THE_PASS");
    expect(existsSync(join(early.dir, "ready-calls"))).toBe(false);
  });

  it("pull_requests.mark_ready: N marks Ready once round N completes", async () => {
    const due = writeFixture({
      threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
      isDraft: true,
    });
    const r2 = await runDriveIn(
      due.dir,
      due.stateDir,
      ["--no-head-sync", "--max-rounds", "2", "--", ...PASS_NOOP],
      undefined,
      {
        env: {
          ...withPolicy(due.dir, { mark_ready: 2 }).env,
          DRIVE_PR_STALL_ROUNDS: "0",
        },
      },
    );
    expect(r2.stderr).toContain("round 2 completed");
    expect(
      readFileSync(join(due.dir, "ready-calls"), "utf8").trim().split("\n"),
    ).toHaveLength(1);
  }, 120_000);

  it.each([
    ["after a round", "never", 1, true],
    ["after a round", 1, "never", false],
    ["on convergence", "never", "converged", true],
    ["on convergence", "converged", "never", false],
  ])(
    "decides %s by the base's current mark_ready, which moved from %s to %s during the round",
    async (moment, before, after, marks) => {
      const { dir, stateDir } = writeFixture({
        threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
        head: scratchClean.head,
        reviewedSha: scratchClean.head,
        isDraft: true,
      });
      const next = join(dir, "moved-overlay.json");
      writeFileSync(
        next,
        readFileSync(
          withPolicy(dir, { mark_ready: after }).env.JIG_OVERLAY,
          "utf8",
        ),
      );
      const converges = moment === "on convergence";
      const settle = converges
        ? `; jq '.data.repository.pullRequest.reviewThreads.nodes = []' "$DRIVE_PR_FIXTURES/threads.json" > "$DRIVE_PR_FIXTURES/t" && mv "$DRIVE_PR_FIXTURES/t" "$DRIVE_PR_FIXTURES/threads.json"`
        : "";
      const r = await runDriveIn(
        dir,
        stateDir,
        [
          "--no-head-sync",
          "--max-rounds",
          converges ? "2" : "1",
          "--",
          "sh",
          "-c",
          `cp "$MOVED_POLICY" "$JIG_OVERLAY"${settle}; echo "999: POLICY_""MOVED" >&2`,
        ],
        undefined,
        {
          env: {
            ...withPolicy(dir, { mark_ready: before }).env,
            MOVED_POLICY: next,
          },
        },
      );
      expect(r.stderr).toContain("POLICY_MOVED");
      if (converges) expectSpawnExit({ ...r, stdout: null }, 0);
      expect(existsSync(join(dir, "ready-calls"))).toBe(marks);
    },
  );

  it.each(["never", "converged"])(
    "pull_requests.mark_ready: %s does not mark Ready after a round",
    async (markReady) => {
      const { dir, stateDir } = writeFixture({
        threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
        isDraft: true,
      });
      const r = await runDriveIn(
        dir,
        stateDir,
        ["--no-head-sync", "--max-rounds", "1", "--", ...PASS_LOUD],
        undefined,
        withPolicy(dir, { mark_ready: markReady }),
      );
      expect(r.stderr).toContain("RAN_THE_PASS");
      expect(existsSync(join(dir, "ready-calls"))).toBe(false);
    },
  );

  it("pull_requests.mark_ready: never also keeps a converged draft a draft", async () => {
    const { dir, stateDir } = writeFixture({
      threads: [],
      reviewedSha: scratchClean.head,
      head: scratchClean.head,
      isDraft: true,
    });
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--no-head-sync", "--", ...PASS_NOOP],
      undefined,
      withPolicy(dir, { mark_ready: "never" }),
    );
    // Converged and stopped normally, so the absent call is the policy, not a
    // drive that died before reaching the transition.
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toContain("converged after");
    expect(existsSync(join(dir, "ready-calls"))).toBe(false);
  });

  it("pull_requests.mark_ready: converged marks a converged draft Ready", async () => {
    const { dir, stateDir } = writeFixture({
      threads: [],
      reviewedSha: scratchClean.head,
      head: scratchClean.head,
      isDraft: true,
    });
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--no-head-sync", "--", ...PASS_NOOP],
      undefined,
      withPolicy(dir, { mark_ready: "converged" }),
    );
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toContain("converged after");
    expect(readFileSync(join(dir, "ready-calls"), "utf8").trim()).toBe("999");
  });
});
