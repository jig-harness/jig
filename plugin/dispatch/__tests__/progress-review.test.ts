/**
 * The progress review: a crossed no-movement bucket makes no-movement
 * findings, an unchanged input reuses the earlier output, partial data never
 * claims absence, every report carries the Urgent set, the epics-in-flight
 * measure follows its defaults, and the stage keeps its budget.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_REVIEW_POLICY,
  progressReviewSettings,
} from "../lib/progress-review-config.ts";
import { buildDigest, inputHash } from "../lib/progress-review-digest.ts";
import {
  checkFinding,
  epicsThreshold,
  fingerprint,
  mechanicalFindings,
} from "../lib/progress-review-findings.ts";
import {
  PROGRESS_REVIEW_STARTS_PER_HOUR,
  reviewProgress,
  urgentLine,
} from "../lib/progress-review.ts";
import {
  checkDraft,
  findingsOf,
  keepDraft,
  lastRun,
} from "../lib/progress-review-store.ts";
import { isoFromMs } from "../../shared/time.ts";
import {
  freshDb,
  HOUR,
  reviewInput,
  snapshotItem,
  T0,
  THRESHOLD,
} from "./progress-review-fixtures.ts";

const URGENT = snapshotItem("W-1", { priority: 1, parent: "E-1" });
const OTHER = snapshotItem("W-2", { parent: "E-1" });

describe("time buckets", () => {
  it("a crossed no-movement threshold changes the hash with no item changed", () => {
    const items = [URGENT, OTHER];
    const before = inputHash({ ...reviewInput(T0, items), previous: null });
    const sameBucket = inputHash({
      ...reviewInput(T0 + HOUR, items),
      previous: null,
    });
    const crossed = inputHash({
      ...reviewInput(T0 + THRESHOLD, items),
      previous: null,
    });
    expect(sameBucket).toBe(before);
    expect(crossed).not.toBe(before);
  });

  it("a changed time bucket triggers no-movement findings", () => {
    const db = freshDb();
    const items = [URGENT, OTHER];
    const first = reviewProgress(db, reviewInput(T0, items), {
      trigger: "scheduled",
      everyMs: HOUR,
    });
    expect(first.status).toBe("reviewed");
    if (first.status !== "reviewed") return;
    expect(first.report.proposals.filter((p) => p.kind === "urgent")).toEqual(
      [],
    );
    // Same bucket, nothing changed: reused, still no finding.
    const second = reviewProgress(db, reviewInput(T0 + 2 * HOUR, items), {
      trigger: "scheduled",
      everyMs: HOUR,
    });
    expect(second.status).toBe("reused");
    // The threshold is crossed: a new bucket, a new review, and the stall is a finding.
    const third = reviewProgress(db, reviewInput(T0 + THRESHOLD, items), {
      trigger: "scheduled",
      everyMs: HOUR,
    });
    expect(third.status).toBe("reviewed");
    if (third.status !== "reviewed") return;
    const urgent = third.report.proposals.filter((p) => p.kind === "urgent");
    expect(urgent.map((p) => p.targets)).toEqual([["W-1"]]);
    expect(urgent[0]?.facts.lastMovement).toBe(isoFromMs(T0));
    expect(urgent[0]?.noMovementMs).toBe(THRESHOLD);
    const progress = third.report.proposals.find((p) => p.kind === "progress");
    expect(progress?.facts.stalled).toBe(true);
  });

  it("work that stops just after a bucket boundary is a finding once the threshold passes, not a bucket later", () => {
    const db = freshDb();
    // T0 is an hour into a bucket: the item is first seen then.
    reviewProgress(db, reviewInput(T0, [URGENT]), { trigger: "scheduled" });
    // Half an hour into the next bucket: a new bucket, but not yet stalled.
    const early = reviewProgress(
      db,
      reviewInput(T0 + THRESHOLD - 30 * 60_000, [URGENT]),
      {
        trigger: "scheduled",
      },
    );
    expect(early.status).toBe("reviewed");
    // Same bucket, the threshold now passed: the stall is new input, not a reuse.
    const late = reviewProgress(
      db,
      reviewInput(T0 + THRESHOLD + HOUR, [URGENT]),
      {
        trigger: "scheduled",
      },
    );
    expect(late.status).toBe("reviewed");
    if (late.status !== "reviewed") return;
    expect(
      late.report.proposals
        .filter((p) => p.kind === "urgent")
        .map((p) => p.targets),
    ).toEqual([["W-1"]]);
  });

  it("a planned wait is shown as waiting, never as stalled", () => {
    const db = freshDb();
    const held = snapshotItem("W-1", {
      priority: 1,
      excluded: "blocked by W-9",
    });
    reviewProgress(db, reviewInput(T0, [held]), { trigger: "scheduled" });
    const later = reviewProgress(db, reviewInput(T0 + THRESHOLD, [held]), {
      trigger: "scheduled",
    });
    if (later.status !== "reviewed") throw new Error(later.status);
    expect(later.report.proposals.filter((p) => p.kind === "urgent")).toEqual(
      [],
    );
    expect(urgentLine(later.report.urgent)).toContain(
      "waiting: blocked by W-9",
    );
  });

  it("a stage change is movement: the clock restarts", () => {
    const db = freshDb();
    reviewProgress(db, reviewInput(T0, [URGENT]), { trigger: "scheduled" });
    const moved = { ...URGENT, state: "in_progress" };
    const later = reviewProgress(db, reviewInput(T0 + THRESHOLD, [moved]), {
      trigger: "scheduled",
    });
    if (later.status !== "reviewed") throw new Error(later.status);
    expect(later.report.proposals.filter((p) => p.kind === "urgent")).toEqual(
      [],
    );
  });
});

describe("reuse", () => {
  it("unchanged input reuses the previous output, and an on-demand reuse says so", () => {
    const db = freshDb();
    const first = reviewProgress(db, reviewInput(T0, [URGENT]), {
      trigger: "on-demand",
    });
    if (first.status !== "reviewed") throw new Error(first.status);
    const again = reviewProgress(db, reviewInput(T0 + HOUR, [URGENT]), {
      trigger: "on-demand",
    });
    expect(again.status).toBe("reused");
    if (again.status !== "reused") return;
    expect(again.report.reusedFrom).toBe(first.run);
    expect(again.report.proposals).toEqual(first.report.proposals);
    expect(lastRun(db, "acme/widgets")?.outcome).toBe("reused");
  });

  it("a fresh review runs again for an unchanged input", () => {
    const db = freshDb();
    reviewProgress(db, reviewInput(T0, [URGENT]), { trigger: "on-demand" });
    const fresh = reviewProgress(db, reviewInput(T0 + HOUR, [URGENT]), {
      trigger: "on-demand",
      fresh: true,
    });
    expect(fresh.status).toBe("reviewed");
  });

  it("a changed item is a new input", () => {
    const db = freshDb();
    reviewProgress(db, reviewInput(T0, [URGENT]), { trigger: "on-demand" });
    const changed = reviewProgress(
      db,
      reviewInput(T0 + HOUR, [URGENT, OTHER]),
      { trigger: "on-demand" },
    );
    expect(changed.status).toBe("reviewed");
  });
});

describe("partial data", () => {
  it("never supports a finding that something did not happen", () => {
    const db = freshDb();
    reviewProgress(db, reviewInput(T0, [URGENT, OTHER]), {
      trigger: "scheduled",
    });
    const partial = reviewInput(T0 + THRESHOLD, [URGENT, OTHER]);
    partial.tracker = { ...partial.tracker, complete: false };
    const later = reviewProgress(db, partial, { trigger: "scheduled" });
    if (later.status !== "reviewed") throw new Error(later.status);
    expect(later.report.proposals.filter((p) => p.kind === "urgent")).toEqual(
      [],
    );
    const progress = later.report.proposals.find((p) => p.kind === "progress");
    expect(progress?.facts.stalled).toBe(false);
    expect(progress?.facts.noMovement).toEqual({
      movable: null,
      waiting: null,
    });
    expect(later.report.urgent.complete).toBe(false);
    expect(later.report.urgent.none).toBe(false);
    expect(
      later.report.inputs.find((i) => i.name === "tracker")?.complete,
    ).toBe(false);
  });

  it("an unread launch history supports no stall either", () => {
    const db = freshDb();
    reviewProgress(db, reviewInput(T0, [URGENT]), { trigger: "scheduled" });
    const partial = reviewInput(T0 + THRESHOLD, [URGENT]);
    partial.launches = { ...partial.launches, complete: false };
    const later = reviewProgress(db, partial, { trigger: "scheduled" });
    if (later.status !== "reviewed") throw new Error(later.status);
    expect(later.report.proposals.filter((p) => p.kind === "urgent")).toEqual(
      [],
    );
  });

  it("a partial reading never resolves an open finding", () => {
    const db = freshDb();
    reviewProgress(db, reviewInput(T0, [URGENT]), { trigger: "scheduled" });
    reviewProgress(db, reviewInput(T0 + THRESHOLD, [URGENT]), {
      trigger: "scheduled",
    });
    expect(
      findingsOf(db, "acme/widgets").filter((f) => f.kind === "urgent"),
    ).toHaveLength(1);
    const partial = reviewInput(T0 + 2 * THRESHOLD, []);
    partial.tracker = { ...partial.tracker, complete: false };
    reviewProgress(db, partial, { trigger: "scheduled" });
    expect(
      findingsOf(db, "acme/widgets").filter((f) => f.kind === "urgent"),
    ).toHaveLength(1);
    // A whole reading without the stall resolves it, keeping the resolution.
    reviewProgress(db, reviewInput(T0 + 3 * THRESHOLD, []), {
      trigger: "scheduled",
    });
    expect(
      findingsOf(db, "acme/widgets").filter((f) => f.kind === "urgent"),
    ).toHaveLength(0);
    const all = findingsOf(db, "acme/widgets", true).filter(
      (f) => f.kind === "urgent",
    );
    expect(all[0]?.resolvedAtMs).toBe(T0 + 3 * THRESHOLD);
    expect(all[0]?.resolvedBy).not.toBeNull();
  });

  it("a repeated finding updates its row rather than adding one", () => {
    const db = freshDb();
    reviewProgress(db, reviewInput(T0, [URGENT]), { trigger: "scheduled" });
    reviewProgress(db, reviewInput(T0 + THRESHOLD, [URGENT]), {
      trigger: "scheduled",
    });
    reviewProgress(db, reviewInput(T0 + 2 * THRESHOLD, [URGENT]), {
      trigger: "scheduled",
    });
    const urgent = findingsOf(db, "acme/widgets").filter(
      (f) => f.kind === "urgent",
    );
    expect(urgent).toHaveLength(1);
    expect(urgent[0]?.firstSeenMs).toBe(T0 + THRESHOLD);
    expect(urgent[0]?.lastSeenMs).toBe(T0 + 2 * THRESHOLD);
  });
});

describe("the Urgent set", () => {
  it("says none when the snapshot proves it", () => {
    const db = freshDb();
    const run = reviewProgress(db, reviewInput(T0, [OTHER]), {
      trigger: "on-demand",
    });
    if (run.status !== "reviewed") throw new Error(run.status);
    expect(run.report.urgent).toMatchObject({
      complete: true,
      none: true,
      issues: [],
    });
    expect(urgentLine(run.report.urgent)).toBe("Urgent: none");
  });

  it("marks the reading incomplete when an item's priority was not read", () => {
    const db = freshDb();
    const unknown = snapshotItem("W-3", { priority: null, gaps: ["priority"] });
    const run = reviewProgress(db, reviewInput(T0, [OTHER, unknown]), {
      trigger: "on-demand",
    });
    if (run.status !== "reviewed") throw new Error(run.status);
    expect(run.report.urgent.none).toBe(false);
    expect(urgentLine(run.report.urgent)).toBe("Urgent: reading incomplete");
  });

  it("lists every Urgent issue, in reused reports too", () => {
    const db = freshDb();
    const second = snapshotItem("W-4", { priority: 1, state: "in_progress" });
    reviewProgress(db, reviewInput(T0, [URGENT, second]), {
      trigger: "on-demand",
    });
    const reused = reviewProgress(
      db,
      reviewInput(T0 + HOUR, [URGENT, second]),
      { trigger: "on-demand" },
    );
    if (reused.status !== "reused") throw new Error(reused.status);
    expect(reused.report.urgent.issues.map((i) => i.key)).toEqual([
      "W-1",
      "W-4",
    ]);
    expect(urgentLine(reused.report.urgent)).toContain("W-4 (in_progress");
  });
});

describe("epics in flight", () => {
  const inProgress = (n: number) =>
    Array.from({ length: n }, (_, i) => `E-${i + 1}`);
  const closed = (n: number) =>
    Array.from({ length: n }, (_, i) => `C-${i + 1}`);
  const findingsFor = (open: number, done: number) => {
    const input = reviewInput(T0, [], {
      epics: {
        inProgress: inProgress(open),
        closed28: closed(done),
        readAt: isoFromMs(T0),
        complete: true,
      },
    });
    return mechanicalFindings(
      buildDigest({ ...input, previous: null }),
      "rev",
      T0,
    ).filter((f) => f.kind === "epics-in-flight");
  };

  it("never sets the threshold below the floor of 3", () => {
    expect(epicsThreshold(0, DEFAULT_REVIEW_POLICY)).toBe(3);
    expect(epicsThreshold(1, DEFAULT_REVIEW_POLICY)).toBe(3);
    expect(epicsThreshold(2, DEFAULT_REVIEW_POLICY)).toBe(4);
  });

  it("at the floor: 3 in progress with none closed is no finding, 4 is", () => {
    expect(findingsFor(3, 0)).toEqual([]);
    expect(findingsFor(2, 0)).toEqual([]);
    expect(findingsFor(4, 0)).toHaveLength(1);
  });

  it("at, below and above twice the epics closed in 28 days", () => {
    expect(findingsFor(10, 5)).toEqual([]);
    expect(findingsFor(9, 5)).toEqual([]);
    const above = findingsFor(11, 5);
    expect(above).toHaveLength(1);
    expect(above[0]?.facts).toMatchObject({
      threshold: 10,
      readAt: isoFromMs(T0),
    });
    expect(above[0]?.facts.inProgress).toHaveLength(11);
    expect(above[0]?.facts.closed28).toHaveLength(5);
  });

  it("follows the host's policy numbers", () => {
    const policy = { ...DEFAULT_REVIEW_POLICY, epicsFactor: 1, epicsFloor: 5 };
    expect(epicsThreshold(3, policy)).toBe(5);
    expect(epicsThreshold(7, policy)).toBe(7);
  });

  it("an incomplete or unread epics reading makes no finding", () => {
    const input = reviewInput(T0, [], {
      epics: {
        inProgress: inProgress(9),
        closed28: [],
        readAt: isoFromMs(T0),
        complete: false,
      },
    });
    const digest = buildDigest({ ...input, previous: null });
    expect(
      mechanicalFindings(digest, "rev", T0).filter(
        (f) => f.kind === "epics-in-flight",
      ),
    ).toEqual([]);
    const unread = buildDigest({ ...reviewInput(T0, []), previous: null });
    expect(unread.sources.find((s) => s.name === "epics")).toMatchObject({
      complete: false,
      readAt: null,
    });
  });
});

describe("the stage", () => {
  it("is not due before `every` has passed", () => {
    const db = freshDb();
    reviewProgress(db, reviewInput(T0, [URGENT]), {
      trigger: "scheduled",
      everyMs: 6 * HOUR,
    });
    const early = reviewProgress(db, reviewInput(T0 + HOUR, [URGENT, OTHER]), {
      trigger: "scheduled",
      everyMs: 6 * HOUR,
    });
    expect(early.status).toBe("not-due");
  });

  it("leaves a review due, with the reason, once the hour's starts are spent", () => {
    const db = freshDb();
    for (let i = 0; i < PROGRESS_REVIEW_STARTS_PER_HOUR; i++)
      expect(
        reviewProgress(db, reviewInput(T0 + i, [snapshotItem(`W-${i}`)]), {
          trigger: "on-demand",
        }).status,
      ).toBe("reviewed");
    const spent = reviewProgress(
      db,
      reviewInput(T0 + 10, [snapshotItem("W-99")]),
      { trigger: "scheduled" },
    );
    expect(spent.status).toBe("budget");
    if (spent.status === "budget")
      expect(spent.reason).toContain("stays due for the next tick");
    const later = reviewProgress(
      db,
      reviewInput(T0 + HOUR + 10, [snapshotItem("W-99")]),
      { trigger: "scheduled" },
    );
    expect(later.status).toBe("reviewed");
  });

  it("a review past its deadline keeps no findings and records the failure class", () => {
    const db = freshDb();
    let now = T0;
    const run = reviewProgress(db, reviewInput(T0, [URGENT]), {
      trigger: "on-demand",
      clock: () => (now += 120_000),
    });
    expect(run.status).toBe("failed");
    if (run.status !== "failed") return;
    expect(run.report.failureClass).toBe("deadline");
    expect(findingsOf(db, "acme/widgets")).toEqual([]);
  });
});

describe("the tick's order", () => {
  it("reviews once the launches are applied and the repositories' locks released", () => {
    const tick = readFileSync(join(import.meta.dir, "../tick.ts"), "utf8");
    const review = tick.indexOf("await reviewPrepared(");
    expect(review).toBeGreaterThan(tick.indexOf("await applyInTurns("));
    expect(review).toBeGreaterThan(
      tick.indexOf("releaseRepositoryLocks(locks);"),
    );
  });
});

describe("the closed finding schema", () => {
  const base = {
    scope: "acme/widgets",
    targets: ["W-1"],
    evidence: ["item:W-1"],
    inputRevision: "rev",
    noMovementMs: THRESHOLD,
  };

  it("accepts only the closed kinds, each with its facts", () => {
    expect(checkFinding({ ...base, kind: "vibes", facts: {} }).ok).toBe(false);
    expect(
      checkFinding({
        ...base,
        kind: "decision-owed",
        facts: { decision: "d-1" },
      }).ok,
    ).toBe(false);
    const owed = checkFinding({
      ...base,
      kind: "decision-owed",
      facts: {
        decision: "d-1",
        ownerRole: "maintainer",
        ageMs: 5,
        blocked: ["W-1"],
        options: ["a", "b"],
      },
    });
    expect(owed.ok).toBe(true);
    expect(
      checkFinding({
        ...base,
        kind: "idle-capacity",
        facts: { free: 1, ready: [], weights: {}, exclusions: [], extra: 1 },
      }).ok,
    ).toBe(false);
  });

  it("a repeated-hold finding links an issue or a draft", () => {
    const facts = {
      holdClass: "lock",
      occurrences: 3,
      interval: {},
      remedy: "split the lock",
      issue: null,
      draft: null,
    };
    expect(checkFinding({ ...base, kind: "repeated-hold", facts }).ok).toBe(
      false,
    );
    expect(
      checkFinding({
        ...base,
        kind: "repeated-hold",
        facts: { ...facts, draft: "draft-1" },
      }).ok,
    ).toBe(true);
  });

  it("fingerprints by kind, scope and targets, whatever their order", () => {
    const a = fingerprint({ kind: "urgent", scope: "s", targets: ["B", "A"] });
    expect(a).toBe(
      fingerprint({ kind: "urgent", scope: "s", targets: ["A", "B"] }),
    );
    expect(a).not.toBe(
      fingerprint({ kind: "progress", scope: "s", targets: ["A", "B"] }),
    );
  });
});

describe("the host setting", () => {
  it("is off by default, with the policy defaults", () => {
    const read = progressReviewSettings(undefined);
    expect(read.ok && read.value).toEqual({
      enabled: false,
      everyMs: 6 * HOUR,
      policy: DEFAULT_REVIEW_POLICY,
    });
  });

  it("reads enabled, every and the policy, refusing unknown keys", () => {
    const read = progressReviewSettings({
      enabled: true,
      every: "2h",
      policy: { no_movement: "48h", epics_factor: 3, epics_floor: 4 },
    });
    expect(read.ok && read.value).toEqual({
      enabled: true,
      everyMs: 2 * HOUR,
      policy: { noMovementMs: 48 * HOUR, epicsFactor: 3, epicsFloor: 4 },
    });
    expect(progressReviewSettings({ enabled: true, deadline: "1h" }).ok).toBe(
      false,
    );
    expect(progressReviewSettings({ policy: { epics_floor: 0 } }).ok).toBe(
      false,
    );
  });
});

describe("the records registry", () => {
  it("creates and registers the review's tables", () => {
    const db = freshDb();
    const tables = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      )
      .all()
      .map((t) => t.name);
    const records = readFileSync(
      join(import.meta.dir, "../../RECORDS.md"),
      "utf8",
    );
    const header = readFileSync(
      join(import.meta.dir, "../lib/state.ts"),
      "utf8",
    );
    for (const [table, name] of [
      ["progress_review_run", "dispatch-progress-review-run"],
      ["progress_review_finding", "dispatch-progress-review-finding"],
      ["file_draft", "dispatch-file-draft"],
    ] as const) {
      expect(tables).toContain(table);
      expect(records).toContain(`\`${name}\``);
      expect(records).toContain(`\`${table}\``);
      expect(header).toContain(` * | \`${table}\` |`);
    }
  });
});

describe("file drafts", () => {
  const checks = (passed: boolean) =>
    Object.fromEntries(
      ["taxonomy", "priority", "duplicate", "scope"].map((c) => [
        c,
        { passed, evidence: `${c} checked`, checkedAt: isoFromMs(T0) },
      ]),
    );
  const draft = (passed = true) => ({
    id: "draft-1",
    finding: "f",
    title: "t",
    body: "b",
    labels: [],
    checks: checks(passed),
  });

  it("holds a draft as checked only when every filing check passed", () => {
    expect(checkDraft(draft(true)).ok).toBe(true);
    expect(checkDraft(draft(false)).ok).toBe(false);
  });

  it("keeps one repository's draft apart from another's of the same id", () => {
    const db = freshDb();
    const checked = checkDraft(draft());
    if (!checked.ok) return;
    keepDraft(db, "acme/widgets", checked.value, T0);
    keepDraft(db, "acme/gadgets", { ...checked.value, title: "other" }, T0);
    const rows = db
      .query<{ repo: string; title: string }, []>(
        "SELECT repo, title FROM file_draft ORDER BY repo",
      )
      .all();
    expect(rows).toEqual([
      { repo: "acme/gadgets", title: "other" },
      { repo: "acme/widgets", title: "t" },
    ]);
  });
});
