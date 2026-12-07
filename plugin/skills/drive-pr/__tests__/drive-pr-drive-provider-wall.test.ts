import { describe, expect, it } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { QUOTA_PARKED_EXIT } from "../scripts/lib/driver/settings.ts";
import {
  DORMANT_ARM,
  REVIEWER_RUN,
  scratchClean,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";
import {
  skipLongDriveFixture,
  spawnDriveIn,
  state,
} from "./drive-loop-harness.ts";

useDrivePrSuite();

const SPENT_CREDIT = readFileSync(
  join(
    import.meta.dir,
    "../../../shared/__tests__/fixtures/provider-answers/opencode-200-spent-credit.txt",
  ),
  "utf8",
).trimEnd();

describe.skipIf(skipLongDriveFixture)(
  "drive.ts on a provider account with a refusal",
  () => {
    const rateLimit = JSON.stringify({
      type: "error",
      error: { type: "provider.go-limit", message: "Allowance exhausted" },
    });
    const cases = [
      { task: "review", answer: SPENT_CREDIT, window: "too-costly" },
      { task: "ci-repair", answer: SPENT_CREDIT, window: "too-costly" },
      { task: "conflict-resolve", answer: SPENT_CREDIT, window: "too-costly" },
      { task: "review", answer: rateLimit, window: "rate-limited" },
      { task: "ci-repair", answer: rateLimit, window: "rate-limited" },
    ] as const;
    for (const { task, answer, window } of cases) {
      it(`parks the account after a failed ${task} pass with ${window}`, async () => {
        const fixture = {
          threads:
            task === "review"
              ? [{ id: "PRRT_a", path: "a.ts", bot: true }]
              : [],
          head: scratchClean.head,
          reviewedSha: scratchClean.head,
          checkRuns: [REVIEWER_RUN, DORMANT_ARM],
          ...(task === "ci-repair"
            ? {
                statuses: [
                  { context: "build", state: "failure", description: "failed" },
                ],
              }
            : {}),
          ...(task === "conflict-resolve"
            ? { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }
            : {}),
        };
        const { dir, stateDir } = writeFixture(fixture, scratchClean.dir);
        const agent = join(dir, "opencode");
        writeFileSync(
          agent,
          [
            "#!/bin/sh",
            'printf "%s\\n" "provider fixture task: $' +
              '{DRIVE_PR_ROUND_TASK:-review}" >&2',
            'printf "%s" "$1"',
            "exit 1",
          ].join("\n"),
          { mode: 0o755 },
        );
        const overlay = join(dir, "provider-wall.yaml");
        const launch = "20261115T080000Z-abcdef02";
        const report = join(dir, "runs", launch, "drive-report.json");
        writeFileSync(
          overlay,
          [
            "repository:",
            "  base_branch: develop",
            "review:",
            '  bots: ["review-bot[bot]"]',
            "  reviewer_app: example-review",
            "ci:",
            "  required_checks: [build]",
            "",
          ].join("\n"),
        );
        const proc = spawnDriveIn(
          dir,
          stateDir,
          [
            "--keep-draft",
            "--no-head-sync",
            "--",
            agent,
            answer,
            "pass for 999",
          ],
          undefined,
          {
            env: {
              JIG_OVERLAY: overlay,
              JIG_LAUNCH: launch,
              JIG_DRIVER_REPORT: report,
              JIG_PROVIDER_IDENTITY: "provider:example:0123456789ab",
              DRIVE_PR_CI_REPAIR_ROUNDS: "1",
              DRIVE_PR_CONFLICT_REPAIR_ROUNDS: "1",
            },
          },
        );
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        expect(stderr).toContain(`provider fixture task: ${task}`);
        expectSpawnExit({ stdout, stderr, exitCode }, QUOTA_PARKED_EXIT);
        expect(stderr).toContain("provider account");
        expect(stderr).toContain(window);
        expect(JSON.parse(readFileSync(report, "utf8")).report).toMatchObject({
          concluded: expect.stringMatching(
            new RegExp(
              `provider account ending in [0-9a-f]{8} \\(${window}\\)`,
            ),
          ),
          suggested_next: { owner: "line" },
        });
        const persisted = await state(stateDir, ["get", "999"]);
        expect(JSON.parse(persisted.stdout).quotaPark).toMatchObject({
          vendor: "opencode",
          window,
          resetAt: null,
          account: expect.stringMatching(/^acct-/),
        });
      }, 60_000);
    }

    it("accepts a conflict pass that printed a rate limit and exited 0, without parking", async () => {
      const recovered = JSON.stringify({
        type: "error",
        error: { type: "provider.go-limit", retryAfterMs: 1_000 },
      });
      const { dir, stateDir } = writeFixture(
        {
          threads: [],
          head: scratchClean.head,
          reviewedSha: scratchClean.head,
          checkRuns: [REVIEWER_RUN, DORMANT_ARM],
          mergeable: "CONFLICTING",
          mergeStateStatus: "DIRTY",
        },
        scratchClean.dir,
      );
      const agent = join(dir, "opencode");
      writeFileSync(
        agent,
        ["#!/bin/sh", 'printf "%s" "$1"', "exit 0"].join("\n"),
        { mode: 0o755 },
      );
      const proc = spawnDriveIn(
        dir,
        stateDir,
        [
          "--keep-draft",
          "--no-head-sync",
          "--",
          agent,
          recovered,
          "pass for 999",
        ],
        undefined,
        {
          env: {
            JIG_PROVIDER_IDENTITY: "provider:example:0123456789ab",
            DRIVE_PR_CONFLICT_REPAIR_ROUNDS: "1",
          },
        },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      // The pass did its work, so the wall it printed on the way is not the
      // drive's stop: the fixture's base merge is still owed, and the round
      // ends on that conflict, not on the account.
      expectSpawnExit({ stdout, stderr, exitCode }, 9);
      expect(stderr).not.toContain("provider account");
      expect(stderr).not.toContain("SLEEPING");
      const persisted = await state(stateDir, ["get", "999"]);
      expect(JSON.parse(persisted.stdout).quotaPark).toBeNull();
    }, 60_000);

    it("parks a conflict wall instead of sleeping once no conflict pass remains", async () => {
      const retry = JSON.stringify({
        type: "error",
        error: { type: "provider.go-limit", retryAfterMs: 1_000 },
      });
      const { dir, stateDir } = writeFixture(
        {
          threads: [],
          head: scratchClean.head,
          reviewedSha: scratchClean.head,
          checkRuns: [REVIEWER_RUN, DORMANT_ARM],
          mergeable: "CONFLICTING",
          mergeStateStatus: "DIRTY",
        },
        scratchClean.dir,
      );
      const agent = join(dir, "opencode");
      writeFileSync(
        agent,
        ["#!/bin/sh", 'printf "%s" "$1"', "exit 1"].join("\n"),
        { mode: 0o755 },
      );
      const overlay = join(dir, "provider-wall.yaml");
      writeFileSync(
        overlay,
        [
          "repository:",
          "  base_branch: develop",
          "review:",
          '  bots: ["review-bot[bot]"]',
          "  reviewer_app: example-review",
          "ci:",
          "  required_checks: [build]",
          "",
        ].join("\n"),
      );
      const proc = spawnDriveIn(
        dir,
        stateDir,
        ["--keep-draft", "--no-head-sync", "--", agent, retry, "pass for 999"],
        undefined,
        {
          env: {
            JIG_OVERLAY: overlay,
            JIG_PROVIDER_IDENTITY: "provider:example:0123456789ab",
            DRIVE_PR_CONFLICT_REPAIR_ROUNDS: "1",
          },
        },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expectSpawnExit({ stdout, stderr, exitCode }, QUOTA_PARKED_EXIT);
      expect(stderr).toContain("provider account");
      expect(stderr).toContain("rate-limited");
      expect(stderr).toContain(
        "no conflict-resolution pass remains to use the reopened window",
      );
      const persisted = await state(stateDir, ["get", "999"]);
      expect(JSON.parse(persisted.stdout).quotaPark).toMatchObject({
        vendor: "opencode",
        window: "rate-limited",
        resetAt: expect.stringMatching(/^2026-/),
      });
    }, 60_000);
  },
);
