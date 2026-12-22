import { describe, expect, it } from "bun:test";
import {
  holdFallbackHead,
  holdTransitionId,
  releaseHoldCommand,
  type StopCiHoldInput,
  stopCiHoldPolicy,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/stop-ci-hold.ts";
import {
  type DriveEvent,
  isDriveEvent,
  redactedFinish,
  STOP_CI_HOLD_COMMAND_MAX,
  STOP_CI_HOLD_REASON_MAX,
  stopCiHold,
  stopCiHoldOf,
  stopSummaries,
  withOlderFinishesCut,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/events.ts";
import type { CiHoldState } from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import { READY_FAILURE_CI_HOLD } from "../../../packages/harness/src/skills/drive-pr/lib/status/probe-stop.ts";
import { DRIVE_EXIT } from "../../../packages/harness/src/skills/drive-pr/lib/status/terminal-states.ts";

const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);

const HELD: CiHoldState = {
  phase: "held",
  eventId: "LE_1",
  addedAtHead: SHA,
  actor: "drive-user",
  createdAt: "2026-09-10T10:00:00Z",
  checkRunWatermark: 100,
};

function baseInput(overrides: Partial<StopCiHoldInput> = {}): StopCiHoldInput {
  return {
    code: DRIVE_EXIT.HITL_PARKED,
    signal: false,
    dryRun: false,
    locksRetained: false,
    ownershipLost: false,
    rateLimited: false,
    hold: HELD,
    stopProbe: null,
    ...overrides,
  };
}

describe("stopCiHoldPolicy", () => {
  it("ignores dry runs, inactive holds, convergence, closed PRs, and ownership loss", () => {
    const cases: Partial<StopCiHoldInput>[] = [
      { dryRun: true },
      { hold: null },
      {
        hold: {
          phase: "released",
          eventId: "LE_2",
          head: SHA,
          actor: "drive-user",
          createdAt: "2026-09-10T10:01:00Z",
          checkRunWatermark: 100,
          source: "drive",
        },
      },
      { code: DRIVE_EXIT.CONVERGED },
      { code: DRIVE_EXIT.PR_NOT_OPEN },
      { ownershipLost: true },
      { code: DRIVE_EXIT.TAKEN_OVER },
      { code: DRIVE_EXIT.SINGLE_INSTANCE_LOCK },
      { code: DRIVE_EXIT.DRIVE_HELD_BY_OTHER_WORKTREE },
    ];
    for (const overrides of cases) {
      expect(stopCiHoldPolicy(baseInput(overrides))).toEqual({
        action: "ignore",
      });
    }
  });

  it("releases on parks, error stops, uncaught exceptions, and person-facing stops", () => {
    const releaseCodes: (number | null)[] = [
      DRIVE_EXIT.HITL_PARKED,
      DRIVE_EXIT.QUOTA_PARKED,
      DRIVE_EXIT.INDETERMINATE,
      DRIVE_EXIT.UNSUPPORTED_CLI,
      DRIVE_EXIT.MAX_ROUNDS,
      DRIVE_EXIT.REVIEWER_FAILED,
      DRIVE_EXIT.STALLED,
      DRIVE_EXIT.PASS_DEADLINE,
      DRIVE_EXIT.MAILBOX_STOPPED,
      DRIVE_EXIT.MAILBOX_PAUSE_TIMEOUT,
      DRIVE_EXIT.REVIEW_SKIPPED,
      DRIVE_EXIT.CI_REPAIR_SPENT,
      DRIVE_EXIT.CI_INFRA_PERSISTED,
      null,
    ];
    for (const code of releaseCodes) {
      expect(stopCiHoldPolicy(baseInput({ code }))).toEqual({
        action: "release",
      });
    }
    expect(
      stopCiHoldPolicy(
        baseInput({
          code: DRIVE_EXIT.INDETERMINATE,
          stopProbe: {
            state: "FINAL_CI_FAILURE",
            reason: "gh pr checks failed",
          },
        }),
      ),
    ).toEqual({ action: "release" });
  });

  it("keeps with an explicit reason for locks retained, signals, rate limits, conflict, short re-arm stops, acquiring, adopted, and failed release", () => {
    const keepCases: Array<[Partial<StopCiHoldInput>, string]> = [
      [
        { locksRetained: true },
        "pass whose termination could not be witnessed",
      ],
      [{ signal: true, code: null }, "signal"],
      [{ rateLimited: true }, "rate limit"],
      [{ code: DRIVE_EXIT.FORGE_RATE_LIMITED }, "rate limit"],
      [{ code: DRIVE_EXIT.CHECK_RUNS_UNREADABLE }, "check-runs listing"],
      [{ code: DRIVE_EXIT.PR_CONFLICTING }, "conflicts with its base"],
      [{ code: DRIVE_EXIT.NOT_SETTLED }, "not settled"],
      [{ code: DRIVE_EXIT.WORKTREE_UNCLEAN }, "worktree"],
      [{ code: DRIVE_EXIT.PASS_PERMISSION_REQUIRED }, "permission"],
      [
        {
          hold: {
            phase: "acquiring",
            previousEventId: null,
            head: SHA,
            actor: "drive-user",
            createdAt: "2026-09-10T10:00:00Z",
            checkRunWatermark: 100,
          },
        },
        "interrupted CI hold acquisition",
      ],
      [{ hold: { ...HELD, adopted: true } }, "adopted"],
      [
        {
          code: DRIVE_EXIT.INDETERMINATE,
          stopProbe: {
            state: READY_FAILURE_CI_HOLD,
            reason: "mark-ready failed and release failed",
          },
        },
        "mark-ready failed and release failed",
      ],
      [
        {
          code: DRIVE_EXIT.INDETERMINATE,
          stopProbe: {
            state: "FINAL_CI_FAILURE",
            reason: "ci-hold.ts release: timeline unreachable",
          },
        },
        "ci-hold.ts release: timeline unreachable",
      ],
    ];
    for (const [overrides, fragment] of keepCases) {
      const result = stopCiHoldPolicy(baseInput(overrides));
      expect(result.action).toBe("keep");
      if (result.action === "keep") {
        expect(result.reason).toContain(fragment);
      }
    }
  });
});

describe("hold command and metadata helpers", () => {
  it("extracts transition ids and fallback heads across hold phases", () => {
    expect(holdTransitionId(HELD)).toBe("LE_1");
    expect(
      holdTransitionId({
        phase: "releasing",
        head: OTHER_SHA,
        heldEventId: "LE_9",
        addedAtHead: SHA,
        heldActor: "drive-user",
        heldCreatedAt: "2026-09-10T10:00:00Z",
        actor: "drive-user",
        createdAt: "2026-09-10T10:01:00Z",
        checkRunWatermark: 100,
      }),
    ).toBe("LE_9");
    expect(
      holdTransitionId({
        phase: "acquiring",
        previousEventId: null,
        head: SHA,
        actor: "drive-user",
        createdAt: "2026-09-10T10:00:00Z",
        checkRunWatermark: 100,
      }),
    ).toBeNull();

    expect(
      holdFallbackHead(HELD, { attemptsHead: OTHER_SHA, lastCountedHead: SHA }),
    ).toBe(OTHER_SHA);
    expect(
      holdFallbackHead(HELD, { attemptsHead: "", lastCountedHead: OTHER_SHA }),
    ).toBe(OTHER_SHA);
    expect(holdFallbackHead(HELD)).toBe(SHA);
  });

  it("formats a single guarded ci-hold release command", () => {
    expect(releaseHoldCommand("42", SHA, "LE_1", "/tmp/ci-hold.ts")).toBe(
      `bun /tmp/ci-hold.ts release 42 --expect-head ${SHA} --expect-transition LE_1`,
    );
    expect(releaseHoldCommand("42", null, null, "/tmp/ci-hold.ts")).toBe(
      "bun /tmp/ci-hold.ts release 42 --expect-head '<head>'",
    );
  });
});

describe("stop event ciHold records", () => {
  const stopEvent: DriveEvent = {
    at: "2026-09-10T10:02:00Z",
    round: 1,
    kind: "stop",
    cause: "8",
    ciHold: {
      reason: "kept for @alice because adopted",
      command: `bun /tmp/ci-hold.ts release 42 --expect-head ${SHA} --expect-transition LE_1`,
    },
  };

  it("normalizes, validates, reads, summarizes, redacts, and prunes older stop ciHold records", () => {
    expect(stopCiHoldOf(null)).toBeUndefined();
    expect(stopCiHoldOf({ reason: "  ", command: "cmd" })).toBeUndefined();
    const bounded = stopCiHoldOf({
      reason: "x".repeat(STOP_CI_HOLD_REASON_MAX + 50),
      command: "y".repeat(STOP_CI_HOLD_COMMAND_MAX + 50),
    });
    expect(bounded?.reason.length).toBe(STOP_CI_HOLD_REASON_MAX);
    expect(bounded?.command.length).toBe(STOP_CI_HOLD_COMMAND_MAX);

    expect(isDriveEvent(stopEvent)).toBe(true);
    expect(
      isDriveEvent({
        ...stopEvent,
        kind: "rearm",
        cause: "answered",
      }),
    ).toBe(false);
    expect(
      stopCiHold([
        {
          ...stopEvent,
          ciHold: { reason: "line1\nline2", command: "bun ci-hold.ts" },
        },
      ]),
    ).toBeNull();

    expect(stopCiHold([stopEvent], 8)).toEqual({
      reason: "kept for @alice because adopted",
      command: `bun /tmp/ci-hold.ts release 42 --expect-head ${SHA} --expect-transition LE_1`,
    });
    expect(stopCiHold([stopEvent], 1)).toBeNull();
    expect(stopCiHold([stopEvent])).toEqual({
      reason: "kept for @alice because adopted",
      command: `bun /tmp/ci-hold.ts release 42 --expect-head ${SHA} --expect-transition LE_1`,
    });

    const lines = stopSummaries([stopEvent], { state: "stopped", exit: 8 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("CI hold kept:");
    expect(lines[0]).toContain("@\u200Balice");
    expect(lines[0]).toContain("--expect-transition LE_1");

    const redacted = redactedFinish({
      ...stopEvent,
      ciHold: {
        reason: "token ghp_123456789012345678901234567890123456 leaked",
        command: `bun /tmp/ci-hold.ts release 42 --expect-head ${SHA}`,
      },
    });
    expect(
      (redacted.ciHold as { reason: string } | undefined)?.reason,
    ).not.toContain("ghp_123456789012345678901234567890123456");

    const newerStop: DriveEvent = {
      ...stopEvent,
      at: "2026-09-10T10:05:00Z",
      cause: "9",
      ciHold: {
        reason: "PR conflicts with base",
        command: `bun /tmp/ci-hold.ts release 42 --expect-head ${OTHER_SHA}`,
      },
    };
    const pruned = withOlderFinishesCut({
      events: [stopEvent, newerStop],
      cut: [] as string[],
    });
    expect(pruned.events[0]?.ciHold).toBeUndefined();
    expect(pruned.events[1]?.ciHold).toEqual(newerStop.ciHold);
    expect(pruned.cut).toContain("the older finish details");
  });
});
