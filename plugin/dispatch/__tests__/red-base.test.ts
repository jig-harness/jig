import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closingReportOf } from "../../shared/closing-report.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import type { ApplyState } from "../lib/actions/launch.ts";
import { releaseRedBaseReservations } from "../lib/actions/red-base-pending.ts";
import { claimRecord, type ReadRecord, writeRecord } from "../lib/launches.ts";
import { planTick } from "../lib/plan.ts";
import { activeRedBase, settleRedBases } from "../lib/red-base.ts";
import { emptyReport } from "../lib/tick-context.ts";
import type { WantedItem } from "../lib/types.ts";
import { SLUG } from "./fixtures.ts";
import { planInput } from "./plan-input-fixtures.ts";
import { issue } from "./served-fixtures.ts";

const NOW = parseMs("2026-11-18T08:00:00Z");
const BASE = "a".repeat(40);
const NEXT = "b".repeat(40);
const CHECK = "tests/unit.test.ts";
const MINUTE = 60_000;

function failedPickup(n: number, base = BASE, check = CHECK, minutesAgo = n) {
  const item = `#${n}`;
  return {
    record: {
      id: minutesAgo === n ? `run-${n}` : `run-${n}-${minutesAgo}`,
      action: "pickup",
      repo: SLUG,
      item,
      headless: true,
      createdAt: isoFromMs(NOW - (minutesAgo + 1) * MINUTE),
      workspace: { id: item, path: `/work/${n}` },
      claimedItems: [item],
      ...(n === 1 ? { relaunchFailedPickup: true } : {}),
    } as ReadRecord["record"] & {
      item: string;
      workspace: { id: string; path: string };
    },
    state: {
      kind: "ended",
      exit: { at: isoFromMs(NOW - minutesAgo * MINUTE), code: 0, signal: null },
      process: null,
    },
    result: "failed",
    report: {
      at: isoFromMs(NOW - minutesAgo * MINUTE),
      by: "agent",
      report: {
        schema: "closing-report/v1",
        cause: "gates-failed",
        concluded: "A check failed.",
        suggested_next: { owner: "none", step: "Wait for the base to move." },
        gate_failure: { base, check },
      },
    },
  } satisfies ReadRecord;
}

function wanted(n: number, priority: number): WantedItem {
  const key = `#${n}`;
  return {
    key,
    title: "Task",
    state: "Todo",
    url: null,
    assignee: "factory-bot",
    assignedBy: "maintainer",
    queueIssue: { ...issue(key), priority },
  };
}

function input(launches: ReturnType<typeof failedPickup>[], baseHead = BASE) {
  const original = planInput(NOW, {});
  return planInput(NOW, {
    baseHead,
    launches,
    claimed: launches.map(({ record }) => ({
      key: record.item,
      title: "Task",
      state: "In progress",
    })),
    pickups: [wanted(4, 2)],
    section: { ...original.section, stalledScope: "assigned" },
    sessions: {
      ok: true,
      source: "fake",
      workspaces: launches.map(({ record }) => ({
        ...record.workspace,
        branch: `task-${record.id}`,
        name: "task",
        items: [record.item],
        prs: [],
        agents: [],
        unread: null,
        comment: "",
        unverifiableTerminals: 0,
      })),
    },
    trees: () => ({
      kind: "read",
      head: "c".repeat(40),
      unpushed: 1,
      uncommitted: 0,
    }),
  });
}

const cluster = () => [failedPickup(1), failedPickup(2), failedPickup(3)];
const pick = (plan: ReturnType<typeof planTick>) =>
  plan.actions.filter((action) => action.stage === "pickup");

describe("a repository whose base repeatedly fails a check", () => {
  it("raises one need and holds ordinary pickups and retries", () => {
    const plan = planTick(input(cluster()));
    expect(plan.actions).toHaveLength(1);
    expect(plan.actions[0]).toMatchObject({
      cause: "red-base",
      evidence: { check: CHECK, base: BASE, runs: "run-3, run-2, run-1" },
    });
    expect(plan.quiet.filter((row) => row.class === "red-base")).toHaveLength(
      4,
    );
  });

  it.each([
    [
      "different bases",
      [failedPickup(1), failedPickup(2, NEXT), failedPickup(3)],
    ],
    [
      "different checks",
      [failedPickup(1), failedPickup(2, BASE, "other"), failedPickup(3)],
    ],
    [
      "outside the window",
      [failedPickup(1), failedPickup(2), failedPickup(3, BASE, CHECK, 62)],
    ],
    [
      "retries of one item",
      [
        failedPickup(1),
        failedPickup(1, BASE, CHECK, 2),
        failedPickup(1, BASE, CHECK, 3),
      ],
    ],
  ] as const)("keeps admitting pickups with %s", (_name, launches) => {
    const plan = planTick(input([...launches]));
    expect(plan.actions.some((action) => action.cause === "red-base")).toBe(
      false,
    );
    expect(pick(plan).some((action) => action.target === "#4")).toBe(true);
  });

  it("resumes the original trees when the base moves or its commit is acknowledged", () => {
    const changed = input(cluster(), NEXT);
    const acknowledged = input(cluster());
    acknowledged.section.redBaseResumeAt = BASE;
    for (const candidate of [changed, acknowledged]) {
      const plan = planTick(candidate);
      expect(plan.actions.some((action) => action.cause === "red-base")).toBe(
        false,
      );
      expect(pick(plan).map((action) => action.target)).toEqual([
        "#4",
        "#1",
        "#2",
        "#3",
      ]);
      expect(pick(plan)[1]?.relaunch).toMatchObject({
        record: "run-1",
        dependency: `red base ${BASE}`,
        workspace: { path: "/work/1" },
      });
    }
  });

  it("continues an expedited pickup, a drive and a follow-up", () => {
    const candidate = input(cluster());
    candidate.pickups.push(wanted(8, 1));
    candidate.drives = [
      {
        number: 7,
        title: "Open fix",
        url: `https://github.com/${SLUG}/pull/7`,
        head: "fix",
        class: "silent",
        why: "its driver is gone",
        evidence: { driverGone: true, unlaunched: true },
      },
    ];
    candidate.merged = [
      {
        number: 6,
        title: "Merged fix",
        url: `https://github.com/${SLUG}/pull/6`,
        head: "merged",
        mergedAt: isoFromMs(NOW - MINUTE),
        markers: [],
      },
    ];
    const plan = planTick(candidate);
    expect(pick(plan).map((action) => action.target)).toEqual(["#8"]);
    expect(plan.actions.map((action) => action.stage)).toContain("rearm");
    expect(plan.actions.map((action) => action.stage)).toContain("followup");
  });
});

it("checks gate-failure reports before keeping their evidence", () => {
  const report = failedPickup(1).report.report;
  expect(closingReportOf(JSON.stringify(report))).toMatchObject({
    ok: true,
    value: { gate_failure: { base: BASE, check: CHECK } },
  });
  expect(
    closingReportOf(
      JSON.stringify({
        ...report,
        gate_failure: { ...report.gate_failure, output: "raw output" },
      }),
    ).ok,
  ).toBe(false);
  expect(
    closingReportOf(JSON.stringify({ ...report, cause: "tool-failed" })).ok,
  ).toBe(false);
  expect(
    closingReportOf(
      JSON.stringify({
        ...report,
        gate_failure: { base: BASE.slice(0, 7), check: CHECK },
      }),
    ).ok,
  ).toBe(false);
});

it("keeps a pause after launch collection and clears it on a confirmed new head", () => {
  const entries = new Map<string, unknown>();
  const store = {
    read: <T>(key: string) => (entries.get(key) ?? null) as T | null,
    set: (key: string, value: unknown) => void entries.set(key, value),
  };
  const section = input([]).section;
  const reading = settleRedBases(SLUG, cluster(), section, BASE, true, store);
  expect(reading.clusters).toHaveLength(1);
  const late = failedPickup(9);
  const kept = settleRedBases(SLUG, [late], section, undefined, true, store);
  expect(kept.clusters[0]?.runs.some((run) => run.id === "run-9")).toBe(true);
  expect(activeRedBase(kept.clusters, kept.head, undefined)?.base).toBe(BASE);

  const resumed = settleRedBases(SLUG, [late], section, NEXT, true, store);
  expect(
    activeRedBase(resumed.clusters, resumed.head, undefined),
  ).toBeUndefined();
  expect(resumed.clusters[0]?.runs.some((run) => run.id === "run-9")).toBe(
    true,
  );
  const unread = settleRedBases(SLUG, [late], section, undefined, false, store);
  expect(
    activeRedBase(unread.clusters, unread.head, undefined),
  ).toBeUndefined();
});

it.each([false, true])(
  "releases paused pickup capacity unless its wrapper claimed the reservation (%s)",
  (claimed) => {
    const root = mkdtempSync(join(tmpdir(), "jig-red-base-"));
    try {
      const record = {
        ...failedPickup(4).record,
        id: "20261118T075900Z-dadadada",
        version: 1,
        vendor: "claude",
        account: "test",
        configDir: "/example/config",
        replaces: null,
        attempts: [],
      } as const;
      writeRecord({ ...record, attempts: [] }, root);
      const process = {
        pid: 123,
        start: "fixture",
        hostId: "fixture",
        host: "fixture",
        bootId: "fixture",
        claimedAt: isoFromMs(NOW),
      };
      if (claimed) expect(claimRecord(record.id, process, root)).toBe(true);
      const state = {
        root,
        records: [{ record, state: { kind: "pending" }, result: null }],
        table: [
          {
            held: 1,
            account: {
              name: record.account,
              vendor: record.vendor,
              configDir: record.configDir,
              maxPerAccount: 1,
            },
          },
        ],
      } as unknown as ApplyState;
      const report = {
        ...emptyReport("/example/repo", ""),
        redBase: "the repository base is red",
      };
      releaseRedBaseReservations(state, SLUG, report, input([]).section, [
        wanted(4, 2),
        wanted(8, 1),
      ]);
      expect(state.table[0]?.held).toBe(claimed ? 1 : 0);
      expect(state.records).toHaveLength(claimed ? 1 : 0);
      expect(report.launches).toHaveLength(claimed ? 0 : 1);
      expect(claimRecord(record.id, process, root)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
