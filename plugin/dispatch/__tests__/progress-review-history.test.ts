/**
 * What the progress review keeps and claims over time: a pickup-queue
 * reading proves no Urgent set, a planned wait's end restarts the movable
 * clock, a renamed Urgent issue is a new input, a reopened finding keeps its
 * resolutions, a reuse keeps the retention, one process reviews at a time and
 * a receipt written again keeps its publication time.
 */
import { describe, expect, it } from "bun:test";
import { statSync, utimesSync } from "node:fs";
import {
  amendReceipt,
  takeReviewLock,
  type TickReceipt,
  writeReceipt,
} from "../receipts.ts";
import { inputHash } from "../lib/progress-review-digest.ts";
import {
  findingsOf,
  keepFindings,
  lastRun,
} from "../lib/progress-review-store.ts";
import { reviewPrepared } from "../lib/progress-review-tick.ts";
import type { PreparedPriorities } from "../lib/tick-priorities.ts";
import { reviewProgress } from "../lib/progress-review.ts";
import {
  DEFAULT_PROGRESS_REVIEW_FOR_TESTS,
  freshDb,
  freshRoot,
  HOUR,
  reviewInput,
  snapshotItem,
  T0,
  THRESHOLD,
} from "./progress-review-fixtures.ts";

const DAY = 24 * HOUR;
const REPO = "acme/widgets";

describe("a reading of the pickup queue", () => {
  it("lists the Urgent issues it knows and never says there are none", () => {
    const db = freshDb();
    const input = reviewInput(T0, [snapshotItem("W-2")]);
    input.tracker = { ...input.tracker, population: "pickups" };
    const run = reviewProgress(db, input, { trigger: "on-demand" });
    expect(run.status).toBe("reviewed");
    if (run.status !== "reviewed") return;
    expect(run.report.urgent.complete).toBe(false);
    expect(run.report.urgent.none).toBe(false);
  });
});

describe("the end of a planned wait", () => {
  it("restarts the movable clock, so the item stalls only a threshold later", () => {
    const db = freshDb();
    const waiting = snapshotItem("W-1", { priority: 1, excluded: "held" });
    const movable = snapshotItem("W-1", { priority: 1 });
    const urgentAt = (at: number, item: typeof movable) => {
      reviewProgress(db, reviewInput(at, [item]), { trigger: "on-demand" });
      return findingsOf(db, REPO).filter((f) => f.kind === "urgent").length;
    };
    expect(urgentAt(T0, waiting)).toBe(0);
    const ended = T0 + 2 * THRESHOLD;
    expect(urgentAt(ended, movable)).toBe(0);
    expect(urgentAt(ended + THRESHOLD - HOUR, movable)).toBe(0);
    expect(urgentAt(ended + THRESHOLD, movable)).toBe(1);
  });
});

describe("a renamed issue", () => {
  const hashOfTitle = (priority: 1 | 3, title: string) =>
    inputHash({
      ...reviewInput(T0, [snapshotItem("W-1", { priority, title })]),
      previous: null,
    });

  it("is a new input only when the report shows its title", () => {
    expect(hashOfTitle(1, "new")).not.toBe(hashOfTitle(1, "old"));
    expect(hashOfTitle(3, "new")).toBe(hashOfTitle(3, "old"));
  });
});

describe("a finding made again after it was resolved", () => {
  const finding = {
    kind: "decision-owed" as const,
    scope: REPO,
    targets: ["W-1"],
    facts: {},
    evidence: [],
    inputRevision: "h",
    noMovementMs: THRESHOLD,
  };

  it("keeps the earlier resolution", () => {
    const db = freshDb();
    const kinds = ["decision-owed"];
    keepFindings(db, REPO, { id: "a", atMs: T0 }, [finding], kinds);
    keepFindings(db, REPO, { id: "b", atMs: T0 + HOUR }, [], kinds);
    keepFindings(db, REPO, { id: "c", atMs: T0 + 2 * HOUR }, [finding], kinds);
    const [kept] = findingsOf(db, REPO);
    expect(kept?.firstSeenMs).toBe(T0 + 2 * HOUR);
    expect(kept?.resolutions).toEqual([
      {
        firstSeenMs: T0,
        lastSeenMs: T0,
        resolvedAtMs: T0 + HOUR,
        resolvedBy: "b",
      },
    ]);
    // Past the retention, a review drops the old resolution.
    reviewProgress(db, reviewInput(T0 + 40 * DAY, []), {
      trigger: "on-demand",
    });
    expect(findingsOf(db, REPO)[0]?.resolutions).toEqual([]);
  });
});

describe("a reused review", () => {
  it("still removes what is past the retention", () => {
    const db = freshDb();
    reviewProgress(db, reviewInput(T0, []), { trigger: "on-demand" });
    db.query(
      "INSERT INTO file_draft (id, repo, finding, title, body, labels, checks, created_at_ms, updated_at_ms) VALUES ('d', ?, 'f', 't', 'b', '[]', '{}', 0, 0)",
    ).run(REPO);
    const again = reviewProgress(db, reviewInput(T0, []), {
      trigger: "on-demand",
    });
    expect(again.status).toBe("reused");
    expect(db.query("SELECT id FROM file_draft").all()).toEqual([]);
  });
});

describe("the scheduled review's lock", () => {
  it("reviews nothing while another process reviews", async () => {
    const root = freshRoot();
    const held = takeReviewLock(root);
    const report = { path: "/nowhere" } as PreparedPriorities["report"];
    const prepared = {
      report,
      slug: REPO,
      stateRoot: root,
    } as PreparedPriorities;
    try {
      await reviewPrepared(
        [prepared],
        { progressReview: DEFAULT_PROGRESS_REVIEW_FOR_TESTS },
        T0,
      );
    } finally {
      if ("release" in held) held.release();
    }
    expect(report.progressReview?.status).toBe("held");
    expect(lastRun(freshDb(), REPO)).toBeNull();
  });
});

describe("a receipt written again", () => {
  it("keeps the time it was published at", () => {
    const root = freshRoot();
    const receipt = {
      runId: "run-1",
      startedAt: "2026-11-18T08:00:00Z",
      repos: [],
    } as unknown as TickReceipt;
    const path = writeReceipt(receipt, root);
    utimesSync(path, 1000, 1000);
    amendReceipt({ ...receipt, completed: true }, root);
    expect(statSync(path).mtimeMs).toBe(1_000_000);
  });
});
