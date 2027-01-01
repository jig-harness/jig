import { describe, expect, it } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import {
  CI_REPAIR_SPENT_EXIT,
  MAILBOX_PAUSE_TIMEOUT_EXIT,
  MAILBOX_STOPPED_EXIT,
  QUOTA_PARKED_EXIT,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/settings.ts";
import {
  lastDiagnosisAt,
  diagnosisPrefix,
  diagnosisSkippedPrefix,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/ci-actions.ts";
import {
  DORMANT_ARM,
  PREV,
  REVIEWER_RUN,
  makeScratchRepo,
  scratchClean,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";
import {
  FAILING_RUN,
  skipLongDriveFixture,
  state,
} from "./drive-loop-harness.ts";
import { runDriveIn, spawnDriveIn } from "./scratch-policy.ts";

useDrivePrSuite();

const SPENT_CREDIT = readFileSync(
  join(
    import.meta.dir,
    "../../../plugin/shared/__tests__/fixtures/provider-answers/opencode-200-spent-credit.txt",
  ),
  "utf8",
).trimEnd();

const RETRY_WINDOW = JSON.stringify({
  type: "error",
  error: { type: "provider.go-limit", retryAfterMs: 1_000 },
});

const PROVIDER_ACCOUNT = "provider:example:0123456789ab";
const DIAGNOSIS = "the fixture gate failed";
const MAILBOX_PATH = join(
  import.meta.dir,
  "../../../packages/harness/src/skills/drive-pr/lib/state/mailbox.ts",
);

const diagnosisCases = [
  ["receipt only", null, true, CI_REPAIR_SPENT_EXIT],
  ["receipt and stop", "stop", true, MAILBOX_STOPPED_EXIT],
  ["receipt and pause timeout", "pause", true, MAILBOX_PAUSE_TIMEOUT_EXIT],
  ["stop without a receipt", "stop", false, MAILBOX_STOPPED_EXIT],
  [
    "pause timeout without a receipt",
    "pause",
    false,
    MAILBOX_PAUSE_TIMEOUT_EXIT,
  ],
] as const;

describe.skipIf(skipLongDriveFixture)(
  "a provider wall at the end of a repair",
  () => {
    it.each(diagnosisCases)(
      "settles diagnosis with %s",
      async (_label, directive, hasReceipt, expectedExit) => {
        const tree = makeScratchRepo(
          `provider-diagnosis-${expectedExit}-${hasReceipt}`,
        );
        const { dir, stateDir } = writeFixture(
          {
            threads: [],
            head: tree.head,
            reviewedSha: tree.head,
            checkRuns: [REVIEWER_RUN, DORMANT_ARM, FAILING_RUN],
          },
          tree.dir,
        );
        const pass = writeFakeProgram(
          join(dir, "opencode"),
          [
            "#!/usr/bin/env bun",
            `import { appendDirective } from ${JSON.stringify(MAILBOX_PATH)};`,
            'if (process.env.DRIVE_PR_ROUND_TASK !== "ci-diagnose") process.exit(0);',
            hasReceipt
              ? `await Bun.write(process.env.DRIVE_PR_CI_DIAGNOSIS_REPORT, JSON.stringify({diagnosis: ${JSON.stringify(DIAGNOSIS)}, issue: "#4321"}));`
              : "",
            `console.log(${JSON.stringify(SPENT_CREDIT)});`,
            directive === null
              ? ""
              : `await appendDirective(process.env.DRIVE_PR_MAILBOX_DIR, "999", "test", ${JSON.stringify(directive)});`,
            "process.exit(1);",
          ].join("\n"),
        );
        const result = await runDriveIn(
          dir,
          stateDir,
          ["--keep-draft", "--no-head-sync", "--", pass, "pass for 999"],
          tree.dir,
          {
            env: {
              DRIVE_PR_CI_REPAIR_ROUNDS: "1",
              DRIVE_PR_MAILBOX_DIR: join(dir, "mailbox"),
              DRIVE_PR_PAUSE_MAX_SEC: "1",
              JIG_PROVIDER_IDENTITY: PROVIDER_ACCOUNT,
            },
          },
        );
        expectSpawnExit({ ...result, stdout: null }, expectedExit);
        const persisted = await state(stateDir, ["get", "999"], tree.dir);
        expectSpawnExit(persisted, 0);
        const stored = JSON.parse(persisted.stdout);
        expect(
          lastDiagnosisAt(stored.ciActions, tree.head)?.detail,
        ).toStartWith(
          hasReceipt
            ? `${diagnosisPrefix(tree.head)}issue #4321. ${DIAGNOSIS}`
            : diagnosisSkippedPrefix(tree.head),
        );
        expect(stored.quotaPark).toBeNull();
      },
      120_000,
    );

    const verificationWalls = [
      ["too-costly", SPENT_CREDIT, null, QUOTA_PARKED_EXIT],
      ["rate-limited", RETRY_WINDOW, null, QUOTA_PARKED_EXIT],
      ["credit refusal with stop", SPENT_CREDIT, "stop", MAILBOX_STOPPED_EXIT],
      [
        "credit refusal with pause timeout",
        SPENT_CREDIT,
        "pause",
        MAILBOX_PAUSE_TIMEOUT_EXIT,
      ],
    ] as const;
    it.each(verificationWalls)(
      "retries backlog verification on another account after %s",
      async (label, answer, directive, expectedExit) => {
        const tree = makeScratchRepo(
          `provider-backlog-${label.replaceAll(" ", "-")}`,
        );
        const { dir, stateDir } = writeFixture(
          {
            threads: [],
            head: tree.head,
            reviewedSha: tree.head,
            backlogEntries: [
              {
                fingerprint: "carried-provider-wall",
                path: "AGENTS.md",
                line: null,
                severity: "low",
                dimension: "maintainability",
                category: "drift",
                comment: "Verify that the current tree handles this finding.",
                redetection: "carried-forward",
                lastConfirmedSha: PREV,
                blocking: true,
              },
            ],
          },
          tree.dir,
        );
        const pass = writeFakeProgram(
          join(dir, "opencode"),
          [
            "#!/usr/bin/env bun",
            `import { appendDirective } from ${JSON.stringify(MAILBOX_PATH)};`,
            'console.error("provider fixture task:", process.env.DRIVE_PR_ROUND_TASK);',
            `if (process.env.JIG_PROVIDER_IDENTITY === ${JSON.stringify(PROVIDER_ACCOUNT)}) {`,
            `  console.log(${JSON.stringify(answer)});`,
            directive === null
              ? ""
              : `  await appendDirective(process.env.DRIVE_PR_MAILBOX_DIR, "999", "test", ${JSON.stringify(directive)});`,
            "}",
            "process.exit(1);",
          ].join("\n"),
        );
        const args = [
          "--keep-draft",
          "--no-head-sync",
          "--max-rounds",
          "1",
          "--",
          pass,
          "pass for 999",
        ];
        const first = await runDriveIn(dir, stateDir, args, tree.dir, {
          env: {
            JIG_PROVIDER_IDENTITY: PROVIDER_ACCOUNT,
            DRIVE_PR_MAILBOX_DIR: join(dir, "mailbox"),
            DRIVE_PR_PAUSE_MAX_SEC: "1",
          },
        });
        expectSpawnExit({ ...first, stdout: null }, expectedExit);
        expect(first.stderr).toContain("provider fixture task: backlog-verify");
        if (directive === null) expect(first.stderr).toContain(`(${label})`);

        const second = await runDriveIn(dir, stateDir, args, tree.dir, {
          env: { JIG_PROVIDER_IDENTITY: "provider:example:abcdef012345" },
        });
        expectSpawnExit({ ...second, stdout: null }, 1);
        expect(second.stderr).toContain(
          "provider fixture task: backlog-verify",
        );
      },
      120_000,
    );
  },
);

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

/** A fixture whose PR conflicts with its base, so the drive owes a conflict pass. */
function conflictWallFixture() {
  return writeFixture(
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
}

/** The pass agent for a conflicting PR: it prints the answer and exits as told. */
function conflictingPassAgent(dir: string, exitCode: 0 | 1): string {
  const agent = join(dir, "opencode");
  writeFileSync(
    agent,
    ["#!/bin/sh", 'printf "%s" "$1"', `exit ${exitCode}`].join("\n"),
    { mode: 0o755 },
  );
  return agent;
}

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
        const overlay = writeWallOverlay(dir);
        const launch = "20261115T080000Z-abcdef02";
        const report = join(dir, "runs", launch, "drive-report.json");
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
      const { dir, stateDir } = conflictWallFixture();
      const agent = conflictingPassAgent(dir, 0);
      const proc = spawnDriveIn(
        dir,
        stateDir,
        [
          "--keep-draft",
          "--no-head-sync",
          "--",
          agent,
          RETRY_WINDOW,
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
      const { dir, stateDir } = conflictWallFixture();
      const agent = conflictingPassAgent(dir, 1);
      const overlay = writeWallOverlay(dir);
      const proc = spawnDriveIn(
        dir,
        stateDir,
        [
          "--keep-draft",
          "--no-head-sync",
          "--",
          agent,
          RETRY_WINDOW,
          "pass for 999",
        ],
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
        resetAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      });
    }, 60_000);
  },
);
