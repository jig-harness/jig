/**
 * The scheduled review's epics reading, through a fake tracker port: a
 * whole read, a failed one (partial, so no finding), the 28-day window's
 * edge, the deadline, reuse of a recent reading, and a read taken only
 * past the review's gate.
 */
import { describe, expect, it } from "bun:test";
import { isoFromMs } from "../../shared/time.ts";
import { TrackerRateLimited } from "../../shared/outbound/budget-governor.ts";
import { OutboundError } from "../../shared/outbound/failure.ts";
import type {
  IssueFact,
  StartedIssueActivity,
} from "../../skills/do-item/scripts/lib/tracker/port.ts";
import {
  EPICS_REUSE_MS,
  EPICS_WINDOW_MS,
  type EpicsSource,
  readEpics,
} from "../lib/progress-review-epics.ts";
import { reviewPrepared } from "../lib/progress-review-tick.ts";
import { findingsOf } from "../lib/progress-review-store.ts";
import { stateDb } from "../lib/state.ts";
import type { PreparedPriorities } from "../lib/tick-priorities.ts";
import type { RepoReport } from "../lib/types.ts";
import {
  DEFAULT_PROGRESS_REVIEW_FOR_TESTS,
  freshRoot,
  HOUR,
  snapshotItem,
  T0,
} from "./progress-review-fixtures.ts";

const started = (epic: string): StartedIssueActivity => ({
  epic,
  startedAt: isoFromMs(T0 - HOUR),
  project: null,
  assignee: null,
  labels: ["epic"],
  children: [],
});
const closedAt = (id: string, ms: number): IssueFact => ({
  id,
  title: id,
  labels: ["epic"],
  createdAt: isoFromMs(ms - 86_400_000),
  completedAt: isoFromMs(ms),
  stateType: "completed",
  description: "",
  ancestors: [],
});

/** A fake port answering the two reads, counting its calls. */
function fakeSource(
  inProgress: string[],
  closed: IssueFact[],
  fail: unknown = null,
): EpicsSource & {
  calls: { started: number; window: number; label: string[] };
} {
  const calls = { started: 0, window: 0, label: [] as string[] };
  return {
    label: "epic",
    calls,
    tracker: {
      async startedIssueActivity(label) {
        calls.started++;
        calls.label.push(label);
        if (fail !== null) throw fail;
        return inProgress.map(started);
      },
      async issuesInWindow(query) {
        calls.window++;
        expect(query.completedIn).toEqual({
          sinceMs: T0 - EPICS_WINDOW_MS,
          untilMs: T0,
        });
        return closed;
      },
    },
  };
}

describe("reading the epics", () => {
  it("asks for no epic's children and cancels both reads at the deadline", async () => {
    const asked: { childless?: boolean | undefined; signals: AbortSignal[] } = {
      signals: [],
    };
    const hung = (signal?: AbortSignal) => {
      if (signal !== undefined) asked.signals.push(signal);
      return new Promise<never>(() => undefined);
    };
    const source: EpicsSource = {
      label: "epic",
      tracker: {
        startedIssueActivity: (_label, signal, childless) => {
          asked.childless = childless;
          return hung(signal);
        },
        issuesInWindow: (query) => hung(query.signal),
      },
    };
    await readEpics(source, T0, null, 5);
    expect(asked.childless).toBe(true);
    expect(asked.signals.map((s) => s.aborted)).toEqual([true, true]);
  });

  it("a whole read lists the epics in progress and those closed in the window", async () => {
    const source = fakeSource(["E-2", "E-1"], [closedAt("C-1", T0 - HOUR)]);
    const read = await readEpics(source, T0, null);
    expect(read).toEqual({
      reading: {
        inProgress: ["E-1", "E-2"],
        closed28: ["C-1"],
        readAt: isoFromMs(T0),
        complete: true,
      },
      reused: false,
      failure: null,
    });
    expect(source.calls.label).toEqual(["epic"]);
  });

  it("counts the window's first moment and not the one before it, nor now", async () => {
    const source = fakeSource(
      [],
      [
        closedAt("edge", T0 - EPICS_WINDOW_MS),
        closedAt("before", T0 - EPICS_WINDOW_MS - 1),
        closedAt("now", T0),
      ],
    );
    const read = await readEpics(source, T0, null);
    expect(read.reading?.closed28).toEqual(["edge"]);
  });

  it("a failed read is partial, with its failure class", async () => {
    const limited = new OutboundError("rate-limited", "slow down");
    const read = await readEpics(fakeSource([], [], limited), T0, null);
    expect(read.reading?.complete).toBe(false);
    expect(read.failure).toBe("rate-limited");
    expect(read.reading?.failure).toBe("rate-limited: slow down");
  });

  it("the budget's own refusal is a partial reading, rate-limited", async () => {
    const refused = new TrackerRateLimited(
      "linear",
      T0 + HOUR,
      "the share is spent",
    );
    const read = await readEpics(fakeSource([], [], refused), T0, null);
    expect(read.reading?.complete).toBe(false);
    expect(read.failure).toBe("rate-limited");
  });

  it("a platform abort or timeout is a partial reading, unreachable", async () => {
    const timeout = new DOMException("timed out", "TimeoutError");
    const read = await readEpics(fakeSource([], [], timeout), T0, null);
    expect(read.failure).toBe("unreachable");
  });

  it("a defect is no partial reading: it propagates", async () => {
    await expect(
      readEpics(fakeSource([], [], new TypeError("a bug")), T0, null),
    ).rejects.toThrow("a bug");
  });

  it("a read past its deadline is partial and unreachable", async () => {
    const source: EpicsSource = {
      label: "epic",
      tracker: {
        startedIssueActivity: () => new Promise(() => undefined),
        issuesInWindow: async () => [],
      },
    };
    const read = await readEpics(source, T0, null, 5);
    expect(read.reading?.complete).toBe(false);
    expect(read.failure).toBe("unreachable");
  });

  it("reuses a complete reading younger than the reuse window, without sending", async () => {
    const source = fakeSource(["E-9"], []);
    const previous = {
      inProgress: ["E-1"],
      closed28: [],
      readAt: isoFromMs(T0 - EPICS_REUSE_MS + 1),
      complete: true,
    };
    const read = await readEpics(source, T0, previous);
    expect(read.reused).toBe(true);
    expect(read.reading).toEqual(previous);
    expect(source.calls.started).toBe(0);
    const stale = await readEpics(source, T0, {
      ...previous,
      readAt: isoFromMs(T0 - EPICS_REUSE_MS),
    });
    expect(stale.reused).toBe(false);
    expect(source.calls.started).toBe(1);
  });

  it("with no tracker the reading is missing", async () => {
    expect(await readEpics(null, T0, null)).toEqual({
      reading: null,
      reused: false,
      failure: null,
    });
  });
});

/** One prepared repository, as the tick's ranking leaves it, with `source` for its epics. */
function prepared(
  root: string,
  source: EpicsSource | null,
): PreparedPriorities {
  const report = { path: "/checkout", slug: "acme/widgets" } as RepoReport;
  return {
    report,
    slug: "acme/widgets",
    read: {
      record: null,
      source: "none",
      blocked: null,
      lastValid: null,
      complete: true,
    },
    trackerComplete: true,
    weights: { weights: {}, source: "defaults", problems: [] },
    snapshot: { readAt: isoFromMs(T0), items: [snapshotItem("W-1")] },
    records: [],
    allocationBlocked: null,
    stateRoot: root,
    epics: source,
  } as unknown as PreparedPriorities;
}

const enabled = { progressReview: DEFAULT_PROGRESS_REVIEW_FOR_TESTS };

describe("the scheduled review's epics", () => {
  it("makes the epics-in-flight finding from a whole read above the threshold", async () => {
    const root = freshRoot();
    const p = prepared(root, fakeSource(["E-1", "E-2", "E-3", "E-4"], []));
    await reviewPrepared([p], enabled, T0);
    expect(p.report.progressReview?.status).toBe("reviewed");
    const kinds = findingsOf(stateDb(root), "acme/widgets").map((f) => f.kind);
    expect(kinds).toContain("epics-in-flight");
  });

  it("makes no finding from a failed read", async () => {
    const root = freshRoot();
    const p = prepared(
      root,
      fakeSource(
        ["E-1", "E-2", "E-3", "E-4"],
        [],
        new OutboundError("unreachable", "down"),
      ),
    );
    await reviewPrepared([p], enabled, T0);
    expect(p.report.progressReview?.status).toBe("reviewed");
    const kinds = findingsOf(stateDb(root), "acme/widgets").map((f) => f.kind);
    expect(kinds).not.toContain("epics-in-flight");
  });

  it("reads nothing for a review that is not due", async () => {
    const root = freshRoot();
    const first = fakeSource([], []);
    await reviewPrepared([prepared(root, first)], enabled, T0);
    const second = fakeSource([], []);
    const p = prepared(root, second);
    await reviewPrepared([p], enabled, T0 + HOUR);
    expect(p.report.progressReview?.status).toBe("not-due");
    expect(second.calls.started + second.calls.window).toBe(0);
  });

  it("a scheduled review that overruns its deadline is classed deadline", async () => {
    const root = freshRoot();
    const p = prepared(root, null);
    let now = T0;
    await reviewPrepared([p], enabled, T0, () => (now += 120_000));
    expect(p.report.progressReview?.status).toBe("failed");
    expect(p.report.progressReview?.reason).toBe("failure class deadline");
  });

  it("does nothing when the host has not enabled the review", async () => {
    const root = freshRoot();
    const source = fakeSource([], []);
    const p = prepared(root, source);
    await reviewPrepared(
      [p],
      {
        progressReview: {
          ...DEFAULT_PROGRESS_REVIEW_FOR_TESTS,
          enabled: false,
        },
      },
      T0,
    );
    expect(p.report.progressReview).toBeUndefined();
    expect(source.calls.started).toBe(0);
  });
});
