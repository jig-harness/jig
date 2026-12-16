/**
 * The reflection route's anomalies: an infrastructure incident of the newest
 * line that repeats, or one whose signature is terminal, becomes one finding
 * in the reflection store per repository, stage and signature per week,
 * naming the signature, the count, the targets and the times; a lone
 * anomaly that may still clear and a person's decision record nothing.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseReflection } from "../../skills/reflect/scripts/lib/settings.ts";
import type { LineNeed } from "../lib/dashboard-contract.ts";
import {
  type RepoReflection,
  routeRecurrences,
} from "../lib/reflection-route.ts";
import { recordableAnomalies } from "../lib/reflection-anomalies.ts";
import { closeStateDb } from "../lib/state.ts";
import { failed, ok } from "../../shared/outcome.ts";
import { parseMs } from "../../shared/time.ts";
import { type FakeStore, fakeStore } from "./reflection-fixtures.ts";

const REPO = "example-org/web";
const DAY = 86_400_000;
/** Noon UTC on Wednesday 4 November 2026. */
const WEDNESDAY = parseMs("2026-11-04T12:00:00.000Z");

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    closeStateDb(join(dir, "state"));
    rmSync(dir, { recursive: true, force: true });
  }
});

function fixture(): { root: string; repo: RepoReflection; store: FakeStore } {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-anomalies-"));
  dirs.push(dir);
  const root = join(dir, "state");
  const checkout = join(dir, "checkout");
  for (const d of [root, checkout]) mkdirSync(d, { recursive: true });
  const store = fakeStore(dir);
  const reflection = parseReflection(
    { store: "command", command: store.command, timeout_sec: 2 },
    checkout,
  );
  return {
    root,
    store,
    repo: {
      slug: REPO,
      path: checkout,
      reflection: { ok: true, value: reflection },
      owner: true,
    },
  };
}

function need(fields: Partial<LineNeed>): LineNeed {
  return {
    cause: "followup-failed",
    stage: "followup",
    repo: REPO,
    target: "PR #101",
    pr: 101,
    item: null,
    url: null,
    title: null,
    since: "2026-11-04T10:00:00.000Z",
    reason: "failed follow-up: a run's own words",
    decisions: [],
    notified: null,
    workspaces: [],
    ...fields,
  };
}

const INCIDENT = need({
  category: "anomaly",
  signature: "followup-rapid-exit",
  covers: ["PR #102", "PR #103"],
  incident: {
    signature: "followup-rapid-exit",
    count: 3,
    members: [
      { target: "PR #101", since: "2026-11-04T10:00:00.000Z" },
      { target: "PR #102", since: "2026-11-04T10:30:00.000Z" },
      { target: "PR #103", since: "2026-11-04T11:00:00.000Z" },
    ],
    firstSeen: "2026-11-04T10:00:00.000Z",
    lastSeen: "2026-11-04T11:00:00.000Z",
  },
});

function route(
  f: ReturnType<typeof fixture>,
  nowMs: number,
  needs: LineNeed[],
  apply = true,
) {
  return routeRecurrences([f.repo], {
    apply,
    nowMs,
    timeZone: "UTC",
    root: f.root,
    needs: () => ok(needs),
  });
}

describe("anomalies recorded in the reflection store", () => {
  it("aggregates one signature's evidence and attributes host faults through an enabled route", () => {
    const incident = INCIDENT.incident;
    if (incident === undefined) throw new Error("fixture has no incident");
    const anomalies = recordableAnomalies(
      [
        { ...INCIDENT, cause: "followup-failed" },
        {
          ...INCIDENT,
          cause: "needs-person",
          target: "PR #104",
          incident: {
            ...incident,
            members: [
              { target: "PR #104", since: "2026-11-04T11:30:00.000Z" },
              { target: "PR #105", since: "2026-11-04T11:45:00.000Z" },
            ],
            count: 2,
            firstSeen: "2026-11-04T11:30:00.000Z",
            lastSeen: "2026-11-04T11:45:00.000Z",
          },
        },
        need({
          repo: "host",
          target: "tracker",
          category: "anomaly",
          signature: "tracker-unreachable",
        }),
      ],
      REPO,
    );
    expect(anomalies).toHaveLength(2);
    expect(anomalies[0]?.incident?.count).toBe(5);
    expect(anomalies[0]?.incident?.members.map((m) => m.target)).toEqual([
      "PR #101",
      "PR #102",
      "PR #103",
      "PR #104",
      "PR #105",
    ]);
    expect(anomalies[1]).toMatchObject({
      repo: "host",
      signature: "tracker-unreachable",
    });
  });

  it("records a repeated incident once, with its signature, count, targets and times, and nothing of a need's own words", async () => {
    const f = fixture();
    const report = await route(f, WEDNESDAY, [INCIDENT]);
    expect(report?.recorded.map((r) => [r.class, r.stage, r.week])).toEqual([
      ["followup-rapid-exit", "followup", "2026-W45"],
    ]);
    const [finding] = f.store.events();
    expect(finding).toMatchObject({
      kind: "error",
      severity: "medium",
      class: "dispatch-anomaly-followup-rapid-exit",
      target: { scope: "tool", tool: "jig", name: "dispatch" },
    });
    for (const part of [
      "3 followup-failed needs",
      "followup-rapid-exit",
      "PR #101, PR #102, PR #103",
      "2026-11-04T10:00:00.000Z",
      "2026-11-04T11:00:00.000Z",
    ])
      expect(finding?.description).toContain(part);
    expect(finding?.description).not.toContain("a run's own words");
  });

  it("records the signature once a week however many ticks still show it, and again in a later week", async () => {
    const f = fixture();
    await route(f, WEDNESDAY, [INCIDENT]);
    expect(await route(f, WEDNESDAY + 3_600_000, [INCIDENT])).toBeNull();
    expect(f.store.events()).toHaveLength(1);
    const next = await route(f, WEDNESDAY + 7 * DAY, [INCIDENT]);
    expect(next?.recorded.map((r) => r.week)).toEqual(["2026-W46"]);
    expect(f.store.events()).toHaveLength(2);
  });

  it("records a terminal signature on its first occurrence, and neither a lone anomaly nor a decision", async () => {
    const f = fixture();
    const report = await route(f, WEDNESDAY, [
      need({
        cause: "needs-person",
        stage: "rearm",
        target: "PR #201",
        category: "anomaly",
        signature: "reviewer-failed",
      }),
      need({
        target: "PR #202",
        category: "anomaly",
        signature: "followup-died",
      }),
      need({ target: "PR #203", category: "decision" }),
      { ...INCIDENT, repo: "example-org/api" },
    ]);
    expect(report?.recorded.map((r) => r.class)).toEqual(["reviewer-failed"]);
    expect(f.store.events()[0]?.severity).toBe("high");
  });

  it("says on the receipt when the newest line does not read, and still records the recurring classes", async () => {
    const f = fixture();
    const report = await routeRecurrences([f.repo], {
      apply: true,
      nowMs: WEDNESDAY,
      timeZone: "UTC",
      root: f.root,
      needs: () =>
        failed("line-unreadable", "the newest tick's line is not JSON"),
    });
    expect(report?.failures).toEqual([
      {
        repo: REPO,
        code: "line-unreadable",
        reason:
          "the newest tick's line is not JSON; its infrastructure anomalies are recorded once a line reads",
      },
    ]);
    expect(f.store.events()).toEqual([]);
  });

  it("lists what it would record in a tick that only reports, and appends nothing", async () => {
    const f = fixture();
    const report = await route(f, WEDNESDAY, [INCIDENT], false);
    expect(report?.would.map((r) => r.class)).toEqual(["followup-rapid-exit"]);
    expect(f.store.calls()).toEqual([]);
  });
});
