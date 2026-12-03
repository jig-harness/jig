/**
 * The `review` mode's library in process: the report's lines, the host's
 * policy, the epics file and a submission's checks.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveRanking } from "../../../dispatch/lib/allocation-store.ts";
import { DEFAULT_REVIEW_POLICY } from "../../../dispatch/lib/progress-review-config.ts";
import { closeStateDb, stateDb } from "../../../dispatch/lib/state.ts";
import { rank } from "../../../shared/priorities/ranker.ts";
import { input, item } from "../../../shared/__tests__/priorities-fixtures.ts";
import { reviewCommand, reviewOnDemand } from "../scripts/lib/review.ts";
import type { Database } from "bun:sqlite";
import {
  PROGRESS_REVIEW_STARTS_PER_HOUR,
  reviewProgress,
} from "../../../dispatch/lib/progress-review.ts";
import { fingerprint } from "../../../dispatch/lib/progress-review-findings.ts";
import {
  findingsOf,
  scheduledTrackerWhole,
} from "../../../dispatch/lib/progress-review-store.ts";
import {
  reviewInput,
  snapshotItem,
  T0,
} from "../../../dispatch/__tests__/progress-review-fixtures.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    closeStateDb(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

function seeded() {
  const dir = mkdtempSync(join(tmpdir(), "jig-review-lib-"));
  dirs.push(dir);
  const db = stateDb(dir);
  const ranked = input({
    snapshot: {
      readAt: "2026-11-17T06:00:00.000Z",
      items: [item("#101", { priority: 1 }), item("#102")],
    },
  });
  saveRanking(db, "acme/widgets", ranked, rank(ranked), {}, 1);
  return { db, dir };
}

function captured(run: () => number): { code: number; out: string } {
  const log = spyOn(console, "log").mockImplementation(() => undefined);
  try {
    const code = run();
    return { code, out: log.mock.calls.map((c) => String(c[0])).join("\n") };
  } finally {
    log.mockRestore();
  }
}

describe("review on demand, in process", () => {
  test("names each input and the epics reading a file supplies", () => {
    const { db, dir } = seeded();
    const epics = join(dir, "epics.json");
    writeFileSync(
      epics,
      JSON.stringify({
        inProgress: ["E-1", "E-2", "E-3", "E-4"],
        closed28: [],
        readAt: "2026-11-17T06:00:00.000Z",
        complete: true,
      }),
    );
    const result = captured(() =>
      reviewOnDemand(db, "acme/widgets", {
        fresh: false,
        json: false,
        epicsFile: epics,
        policy: DEFAULT_REVIEW_POLICY,
      }),
    );
    expect(result.code).toBe(0);
    expect(result.out).toContain("input epics: complete");
    expect(result.out).toContain("epics-in-flight acme/widgets");
  });

  test("refuses an epics file of another shape", () => {
    const { db, dir } = seeded();
    const epics = join(dir, "epics.json");
    writeFileSync(epics, JSON.stringify({ inProgress: "E-1" }));
    const result = captured(() =>
      reviewOnDemand(db, "acme/widgets", {
        fresh: false,
        json: false,
        epicsFile: epics,
        policy: DEFAULT_REVIEW_POLICY,
      }),
    );
    expect(result.code).toBe(1);
    expect(result.out).toContain("must hold inProgress and closed28");
  });

  test("a submission names no draft it does not keep", () => {
    const { db, dir } = seeded();
    const first = captured(() =>
      reviewOnDemand(db, "acme/widgets", {
        fresh: false,
        json: true,
        policy: DEFAULT_REVIEW_POLICY,
      }),
    );
    const hash = JSON.parse(first.out).report.inputHash as string;
    const file = join(dir, "submission.json");
    writeFileSync(
      file,
      JSON.stringify({
        inputRevision: hash,
        findings: [
          {
            kind: "repeated-hold",
            scope: "acme/widgets",
            targets: ["#101"],
            evidence: ["item:#101"],
            inputRevision: hash,
            noMovementMs: DEFAULT_REVIEW_POLICY.noMovementMs,
            facts: {
              holdClass: "lock",
              occurrences: 3,
              interval: {},
              remedy: "split the lock",
              issue: null,
              draft: "draft-1",
            },
          },
        ],
      }),
    );
    const refused = captured(() =>
      reviewCommand(db, "acme/widgets", new Map([["submit", file]])),
    );
    expect(refused.code).toBe(1);
    expect(refused.out).toContain(
      "file draft draft-1 is neither submitted nor kept",
    );
  });
});

describe("the evidence of a whole tracker reading", () => {
  test("is the scheduled review of that ranking, whatever was reviewed on demand since", () => {
    const { db } = seeded();
    const input = (hash: string, complete: boolean, at: number) => {
      const out = reviewInput(at, [snapshotItem("#101")]);
      out.ranking = { ...out.ranking, inputHash: hash };
      out.tracker = { ...out.tracker, complete };
      return out;
    };
    reviewProgress(db, input("rank-1", true, T0), { trigger: "scheduled" });
    reviewProgress(db, input("rank-2", false, T0 + 1), {
      trigger: "on-demand",
    });
    reviewProgress(db, input("rank-1", false, T0 + 2), {
      trigger: "on-demand",
    });
    expect(scheduledTrackerWhole(db, "acme/widgets", "rank-1")).toBe(true);
    expect(scheduledTrackerWhole(db, "acme/widgets", "rank-2")).toBe(false);
  });
});

describe("the JSON output's digest", () => {
  test("is null beside a review the hour's cap held back", () => {
    const { db } = seeded();
    const json = () =>
      JSON.parse(
        captured(() =>
          reviewOnDemand(db, "acme/widgets", {
            fresh: true,
            json: true,
            policy: DEFAULT_REVIEW_POLICY,
          }),
        ).out,
      ) as { status: string; digest: unknown };
    for (let i = 0; i < PROGRESS_REVIEW_STARTS_PER_HOUR; i++)
      expect(json().digest).not.toBeNull();
    const held = json();
    expect(held.status).toBe("budget");
    expect(held.digest).toBeNull();
  });
});

describe("what a submission resolves", () => {
  const owed = (hash: string, decision: string) => ({
    kind: "decision-owed",
    scope: "acme/widgets",
    targets: ["#101"],
    evidence: ["item:#101"],
    inputRevision: hash,
    noMovementMs: DEFAULT_REVIEW_POLICY.noMovementMs,
    facts: {
      decision,
      ownerRole: "maintainer",
      ageMs: 1,
      blocked: ["#101"],
      options: ["a", "b"],
    },
  });

  /** Review `repo` with every reading whole (or the tracker partial), and return the input hash. */
  function reviewed(db: Database, trackerComplete: boolean): string {
    const input = reviewInput(T0, [
      snapshotItem("#101", { priority: 1 }),
      snapshotItem("#102"),
    ]);
    input.tracker = { ...input.tracker, complete: trackerComplete };
    const run = reviewProgress(db, input, {
      trigger: "on-demand",
      fresh: true,
    });
    if (run.status !== "reviewed") return "";
    return run.report.inputHash;
  }

  function submitted(db: Database, dir: string, value: unknown): number {
    const file = join(dir, `submission-${Math.random()}.json`);
    writeFileSync(file, JSON.stringify(value));
    return captured(() =>
      reviewCommand(db, "acme/widgets", new Map([["submit", file]])),
    ).code;
  }

  const open = (db: Database) =>
    findingsOf(db, "acme/widgets").filter((f) => f.kind === "decision-owed");

  test("a submission from partial readings resolves nothing", () => {
    const { db, dir } = seeded();
    const whole = reviewed(db, true);
    expect(
      submitted(db, dir, {
        inputRevision: whole,
        findings: [owed(whole, "d-1")],
      }),
    ).toBe(0);
    const partial = reviewed(db, false);
    expect(
      submitted(db, dir, {
        inputRevision: partial,
        findings: [],
        covers: ["decision-owed"],
      }),
    ).toBe(0);
    expect(partial).not.toBe(whole);
    expect(open(db)).toHaveLength(1);
  });

  test("from whole readings it resolves only the kinds it covers", () => {
    const { db, dir } = seeded();
    const hash = reviewed(db, true);
    const send = (value: object) =>
      submitted(db, dir, { inputRevision: hash, ...value });
    expect(send({ findings: [owed(hash, "d-1")] })).toBe(0);
    expect(send({ findings: [] })).toBe(0);
    expect(open(db)).toHaveLength(1);
    expect(send({ findings: [], covers: ["decision-owed"] })).toBe(0);
    expect(open(db)).toHaveLength(0);
  });

  test("submitting a finding of a kind does not cover that kind", () => {
    const { db, dir } = seeded();
    const hash = reviewed(db, true);
    const send = (value: object) =>
      submitted(db, dir, { inputRevision: hash, ...value });
    expect(send({ findings: [owed(hash, "d-1")] })).toBe(0);
    const second = { ...owed(hash, "d-2"), targets: ["#102"] };
    expect(send({ findings: [second] })).toBe(0);
    expect(open(db)).toHaveLength(2);
    expect(send({ findings: [second], covers: ["decision-owed"] })).toBe(0);
    expect(open(db).map((f) => f.targets)).toEqual([["#102"]]);
  });

  test("covers names judgment kinds only", () => {
    const { db, dir } = seeded();
    const hash = reviewed(db, true);
    expect(
      submitted(db, dir, {
        inputRevision: hash,
        findings: [],
        covers: ["urgent"],
      }),
    ).toBe(1);
  });

  test("an empty submission made from an earlier review resolves nothing", () => {
    const { db, dir } = seeded();
    const first = reviewed(db, true);
    expect(
      submitted(db, dir, {
        inputRevision: first,
        findings: [owed(first, "d-1")],
      }),
    ).toBe(0);
    const input = reviewInput(T0 + 1, [snapshotItem("#101")]);
    reviewProgress(db, input, { trigger: "on-demand" });
    expect(
      submitted(db, dir, {
        inputRevision: first,
        findings: [],
        covers: ["decision-owed"],
      }),
    ).toBe(1);
    expect(open(db)).toHaveLength(1);
  });

  test("a finding links no draft proposed for another finding", () => {
    const { db, dir } = seeded();
    const hash = reviewed(db, true);
    const hold = (holdClass: string, target: string, draft: string) => ({
      kind: "repeated-hold",
      scope: "acme/widgets",
      targets: [target],
      evidence: [`item:${target}`],
      inputRevision: hash,
      noMovementMs: DEFAULT_REVIEW_POLICY.noMovementMs,
      facts: {
        holdClass,
        occurrences: 3,
        interval: {},
        remedy: "split the lock",
        issue: null,
        draft,
      },
    });
    const passed = { passed: true, evidence: "e", checkedAt: "2026-11-18" };
    const own = hold("lock", "#101", "draft-1");
    const draft = {
      id: "draft-1",
      finding: fingerprint(own as never),
      title: "t",
      body: "b",
      labels: [],
      checks: {
        taxonomy: passed,
        priority: passed,
        duplicate: passed,
        scope: passed,
      },
    };
    const send = (value: object) =>
      submitted(db, dir, { inputRevision: hash, ...value });
    expect(send({ findings: [own], drafts: [draft] })).toBe(0);
    const other = hold("lock", "#102", "draft-1");
    expect(send({ findings: [other] })).toBe(1);
    expect(send({ findings: [own] })).toBe(0);
  });
});
