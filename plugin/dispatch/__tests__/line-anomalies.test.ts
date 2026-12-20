/**
 * The line's infrastructure anomalies: needs the dispatcher can name a
 * mechanical root for are categorized apart from a person's decisions, and
 * those sharing a repository, cause, stage and signature fold into one
 * incident card, while a need that asks a person stays a decision card of
 * its own.
 */
import { describe, expect, it } from "bun:test";
import type { LineNeed } from "../lib/dashboard-contract.ts";
import { buildLine } from "../lib/line.ts";
import { withIncidents } from "../lib/line-anomalies.ts";
import { unreadNeeds } from "../lib/line-unread.ts";
import { continues } from "../lib/need-identity.ts";
import type { ReadRecord } from "../lib/launches.ts";
import type { Action } from "../lib/types.ts";
import type { RepoLineInput } from "../lib/line.ts";
import type { DrivenPr, RepoReport } from "../lib/types.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import { input, NOTHING_STORED, record, report } from "./line-fixtures.ts";

const CLAIM = {
  hostId: "",
  host: "h",
  bootId: "b",
  pid: 1,
  start: "s",
  claimedAt: "2026-11-03T15:30:00.000Z",
};

/** A follow-up's launch for `pr` that ended `afterMs` after its record was written, with no result. */
function followupEnded(pr: number, afterMs: number, code = 1): ReadRecord {
  const createdAt = `2026-11-03T15:3${pr % 10}:00.000Z`;
  return record(
    {
      id: `20261103T15300${pr % 10}Z-${String(pr).padStart(8, "0")}`,
      action: "followup",
      pr,
      createdAt,
    },
    {
      kind: "ended",
      exit: {
        at: isoFromMs(parseMs(createdAt) + afterMs),
        code,
        signal: null,
      },
      process: CLAIM,
    },
  );
}

function followupFailed(r: ReadRecord, fields: Partial<Action> = {}): Action {
  return {
    stage: "notify",
    target: `PR #${r.record.pr}`,
    record: "forge",
    reason: `failed follow-up: its pass under launch record ${r.record.id} ended without recording done`,
    evidence: { record: r.record.id },
    cause: "followup-failed",
    notice: { key: `followup-${r.record.pr}`, text: "t" },
    ...fields,
  };
}

function lineOf(actions: Action[], records: ReadRecord[], at = new Map()) {
  return buildLine(
    input({
      reports: [report({ actions })],
      records,
      stored: () => ({ ...NOTHING_STORED, notified: at }),
    }),
  );
}

describe("the line's anomaly classification", () => {
  it("folds rapid crashes of one stage on one repository into one incident card with the count, the targets and when", () => {
    const crashes = [101, 102, 103].map((pr) => followupEnded(pr, 2_000));
    const line = lineOf(
      crashes.map((r) => followupFailed(r)),
      crashes,
      new Map([
        ["followup-101", "2026-11-03T15:31:05.000Z"],
        ["followup-102", "2026-11-03T15:32:05.000Z"],
        ["followup-103", "2026-11-03T15:33:05.000Z"],
      ]),
    );
    expect(line.needs).toHaveLength(1);
    const [card] = line.needs;
    expect(card).toMatchObject({
      cause: "followup-failed",
      category: "anomaly",
      signature: "followup-rapid-exit",
      target: "PR #101",
      covers: ["PR #102", "PR #103"],
      since: "2026-11-03T15:31:05.000Z",
      incident: {
        signature: "followup-rapid-exit",
        count: 3,
        members: [
          { target: "PR #101", since: "2026-11-03T15:31:05.000Z" },
          { target: "PR #102", since: "2026-11-03T15:32:05.000Z" },
          { target: "PR #103", since: "2026-11-03T15:33:05.000Z" },
        ],
        firstSeen: "2026-11-03T15:31:05.000Z",
        lastSeen: "2026-11-03T15:33:05.000Z",
      },
    });
    expect(card?.reason).toContain(
      "3 followup-failed needs on example-org/web share the infrastructure signature followup-rapid-exit",
    );
  });

  it("leaves a follow-up that ran its course and asked a person a decision card of its own, beside the incident", () => {
    const crashes = [101, 102].map((pr) => followupEnded(pr, 2_000));
    const asked = followupEnded(104, 2_000);
    const long = followupEnded(105, 30 * 60_000);
    const clean = followupEnded(106, 2_000, 0);
    const line = lineOf(
      [
        ...crashes.map((r) => followupFailed(r)),
        followupFailed(asked, {
          evidence: { record: asked.record.id, question: "Ship it in 2.0?" },
        }),
        followupFailed(long),
        followupFailed(clean),
      ],
      [...crashes, asked, long, clean],
    );
    expect(
      line.needs.map((n) => [
        n.target,
        n.category,
        n.signature ?? null,
        n.incident?.count ?? null,
      ]),
    ).toEqual([
      ["PR #101", "anomaly", "followup-rapid-exit", 2],
      ["PR #104", "decision", null, null],
      ["PR #105", "decision", null, null],
      ["PR #106", "decision", null, null],
    ]);
  });

  it("keeps each member's own start across ticks, so the incident's first and last stay apart", () => {
    const crashes = [101, 102].map((pr) => followupEnded(pr, 2_000));
    const actions = crashes.map((r) => followupFailed(r));
    const first = buildLine(
      input({
        reports: [report({ actions: [actions[0] as Action] })],
        records: crashes,
        finishedAt: "2026-11-03T16:00:00.000Z",
      }),
    );
    const second = buildLine(
      input({
        reports: [report({ actions })],
        records: crashes,
        previousNeeds: first.needs,
        finishedAt: "2026-11-03T16:05:00.000Z",
      }),
    );
    const third = buildLine(
      input({
        reports: [report({ actions })],
        records: crashes,
        previousNeeds: second.needs,
        finishedAt: "2026-11-03T16:10:00.000Z",
      }),
    );
    for (const line of [second, third])
      expect(line.needs.map((n) => n.incident)).toEqual([
        {
          signature: "followup-rapid-exit",
          count: 2,
          members: [
            {
              target: "PR #101",
              since: "2026-11-03T16:00:00.000Z",
              details: expect.objectContaining({ pr: 101 }),
            },
            {
              target: "PR #102",
              since: "2026-11-03T16:05:00.000Z",
              details: expect.objectContaining({ pr: 102 }),
            },
          ],
          firstSeen: "2026-11-03T16:00:00.000Z",
          lastSeen: "2026-11-03T16:05:00.000Z",
        },
      ]);
  });

  it("names a drive's mechanical stops, and keeps one anomaly alone as its own card", () => {
    const drive = (pr: number, evidence: Action["evidence"]): Action => ({
      stage: "notify",
      target: `PR #${pr}`,
      record: "forge",
      reason: `its drive stopped on PR #${pr}`,
      evidence,
      cause: "needs-person",
      notice: { key: `stop-${pr}`, text: "t" },
    });
    const line = lineOf(
      [
        drive(201, { reviewerFailureApp: "the configured reviewer" }),
        drive(202, { exit: 22 }),
        drive(203, { notSettledRearms: 3 }),
        drive(204, { exit: 7 }),
      ],
      [],
    );
    expect(
      line.needs.map((n) => [n.target, n.category, n.signature ?? null]),
    ).toEqual([
      ["PR #201", "anomaly", "reviewer-failed"],
      ["PR #202", "anomaly", "drive-review-skipped"],
      ["PR #203", "anomaly", "drive-not-settled-repeated"],
      ["PR #204", "decision", null],
    ]);
    expect(line.needs.every((n) => n.incident === undefined)).toBe(true);
  });

  it("keeps a park a decision even when its launch died", () => {
    const died = record(
      { id: "20261103T153000Z-dddddddd", pr: 301 },
      { kind: "died", reason: "gone", process: CLAIM },
    );
    const park: Action = {
      stage: "notify",
      target: "PR #301",
      record: "forge",
      reason: "parked",
      evidence: { record: died.record.id },
      cause: "parked",
      notice: { key: "park", text: "t" },
    };
    const line = lineOf([park, followupFailed(died)], [died]);
    expect(line.needs.map((n) => [n.cause, n.category])).toEqual([
      ["parked", "decision"],
      ["followup-failed", "anomaly"],
    ]);
    expect(line.needs[1]?.signature).toBe("rearm-died");
  });
});

describe("incident folding", () => {
  const need = (fields: Partial<LineNeed>): LineNeed => ({
    cause: "followup-failed",
    stage: "followup",
    repo: "example-org/web",
    target: "PR #1",
    pr: 1,
    item: null,
    url: null,
    title: null,
    since: "2026-11-03T10:00:00.000Z",
    reason: "r",
    decisions: [],
    notified: null,
    workspaces: [],
    ...fields,
  });

  it("folds only anomalies sharing the repository, the cause, the stage and the signature, and takes the host's faults by their cause, each its own card", () => {
    const needs = withIncidents([
      need({ category: "anomaly", signature: "followup-died" }),
      need({
        target: "PR #2",
        category: "anomaly",
        signature: "followup-died",
      }),
      need({
        target: "PR #3",
        repo: "example-org/api",
        category: "anomaly",
        signature: "followup-died",
      }),
      need({
        target: "PR #4",
        category: "anomaly",
        signature: "followup-startup",
      }),
      need({ target: "PR #5", category: "decision" }),
      need({ target: "PR #6", category: "decision" }),
      need({ cause: "state-storage", stage: "steer", target: "state-storage" }),
      need({
        cause: "tracker-unreachable",
        stage: "steer",
        target: "account a",
      }),
      need({
        cause: "tracker-unreachable",
        stage: "steer",
        target: "account b",
      }),
    ]);
    expect(
      needs.map((n) => [n.target, n.category, n.incident?.count ?? 1]),
    ).toEqual([
      ["PR #1", "anomaly", 2],
      ["PR #3", "anomaly", 1],
      ["PR #4", "anomaly", 1],
      ["PR #5", "decision", 1],
      ["PR #6", "decision", 1],
      ["state-storage", "anomaly", 1],
      ["account a", "anomaly", 1],
      ["account b", "anomaly", 1],
    ]);
    expect(needs.at(-3)?.signature).toBe("state-storage");
  });

  it("never folds a need that carries decisions", () => {
    const decision = {
      question: "Q?",
      options: [],
    } as unknown as LineNeed["decisions"][number];
    const needs = withIncidents([
      need({ cause: "state-storage", decisions: [decision] }),
      need({ cause: "state-storage", target: "PR #2", decisions: [decision] }),
    ]);
    expect(needs.map((n) => n.category)).toEqual(["decision", "decision"]);
  });

  it("continues an individual member when a later incident covers it", () => {
    const member = need({ target: "PR #2" });
    const incident = withIncidents([
      need({ category: "anomaly", signature: "followup-died" }),
      { ...member, category: "anomaly", signature: "followup-died" },
    ])[0] as LineNeed;
    expect(continues(member, incident)).toBe(true);
  });

  it("keeps an unread incident member's own drive identity", () => {
    const previous = withIncidents([
      need({
        target: "PR #1",
        pr: 1,
        stage: "rearm",
        cause: "needs-person",
        category: "anomaly",
        signature: "followup-died",
      }),
      need({
        target: "PR #2",
        pr: 2,
        url: "https://example.test/pr/2",
        title: "second drive",
        stage: "rearm",
        cause: "needs-person",
        category: "anomaly",
        signature: "followup-died",
      }),
    ]);
    const retained = unreadNeeds(
      { slug: "example-org/web", quiet: [], unplaced: [] },
      {
        drives: [{ number: 2, readFailed: true } as DrivenPr],
      } as RepoLineInput,
      previous,
      [],
    );
    expect(retained).toEqual([
      expect.objectContaining({
        target: "PR #2",
        pr: 2,
        url: "https://example.test/pr/2",
        title: "second drive",
      }),
    ]);
  });

  it("keeps an epic's acceptance need only while its epic or the queue did not read", () => {
    const previous = [
      need({
        target: "#8",
        item: "#8",
        pr: null,
        stage: "epic-accept",
        cause: "epic-acceptance-ready",
      }),
    ];
    const report = (unplaced: RepoReport["unplaced"]) => ({
      slug: "example-org/web",
      quiet: [],
      unplaced,
    });
    const input = { drives: [] } as unknown as RepoLineInput;
    const row = {
      target: "#8",
      record: "tracker" as const,
      reason: "the tracker did not answer",
    };
    expect(
      unreadNeeds(report([{ ...row, readFailed: true }]), input, previous, []),
    ).toHaveLength(1);
    expect(
      unreadNeeds(report([]), { ...input, claimsUnread: true }, previous, []),
    ).toHaveLength(1);
    for (const [unreadEpics, kept] of [
      [{ all: true, keys: new Set<string>() }, 1],
      [{ all: false, keys: new Set(["#8"]) }, 1],
      [{ all: false, keys: new Set(["#9"]) }, 0],
    ] as const)
      expect(
        unreadNeeds(report([]), { ...input, unreadEpics }, previous, []),
      ).toHaveLength(kept);
    expect(unreadNeeds(report([]), input, previous, [])).toEqual([]);
  });
});
