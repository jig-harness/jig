import { afterEach, describe, expect, it } from "bun:test";
import { ok as assert } from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failed, ok } from "../../shared/outcome.ts";
import { stationDecision } from "../lib/line-station.ts";
import { currentMs } from "../../shared/time.ts";
import type { SharedClaim } from "../../shared/records/shared.ts";
import type { ApplyState } from "../lib/actions/launch.ts";
import type { ReadRecord } from "../lib/launches.ts";
import { closeStateDb, stateDb } from "../lib/state.ts";
import { planFollowups } from "../lib/plan-followups.ts";
import { stewardRecurrences } from "../lib/steward-recurring.ts";
import {
  keepStewardRun,
  stewardRecords,
  submitStewardRecords,
  type StewardDigest,
} from "../lib/steward.ts";
import { needFacts } from "../lib/steward-backlog.ts";
import { applyStewardRetryFollowup } from "../lib/steward-retry-followup.ts";
import type { RepoObservation } from "../lib/tick-observe.ts";
import type { Action } from "../lib/types.ts";

const REPO = "example/repo";
const HOST = "local-host";
const RECORD = "20261120T100000Z-00000001";
const PRIVATE = "Words supplied only to the steward database";
const ROOTS: string[] = [];

afterEach(() => {
  for (const root of ROOTS.splice(0)) {
    closeStateDb(root);
    rmSync(root, { force: true, recursive: true });
  }
});

interface Scenario {
  autonomy?: string;
  held?: boolean;
  done?: boolean;
  merged?: boolean;
  live?: boolean;
  permanent?: boolean;
  diagnosedBySteward?: boolean;
  outsideRemit?: boolean;
  uncertainDelete?: boolean;
  auditFails?: boolean;
}

function fixture(scenario: Scenario = {}, sharedRoot?: string, pr = 7) {
  const root =
    sharedRoot ?? mkdtempSync(join(tmpdir(), "steward-retry-followup-"));
  if (sharedRoot === undefined) ROOTS.push(root);
  const marker = pr + 12;
  const comments: string[] = [];
  const deleted: number[] = [];
  const records: ReadRecord[] = [
    {
      record: {
        id: RECORD,
        repo: REPO,
        pr,
        action: "followup",
        marker,
        routineTags: true,
        facts: "automatic recovery",
        createdAt: "2026-11-20T10:00:00Z",
      },
      state: { kind: "ended", exit: { at: "2026-11-20T10:01:00Z" } },
      result: "failed",
      report: {
        by: scenario.diagnosedBySteward ? "steward" : "agent",
        report: {
          cause: "tool-failed",
          concluded: scenario.permanent
            ? "Forge credentials were rejected."
            : "The forge request timed out.",
        },
      },
    } as ReadRecord,
  ];
  let claims: SharedClaim[] = [
    {
      id: marker,
      trusted: true,
      says: ok({
        run: "tick",
        host: HOST,
        record: RECORD,
        end: { state: "ended", outcome: "failed" },
      }),
    } as SharedClaim,
  ];
  const action: Action = {
    stage: "notify",
    cause: "followup-failed",
    target: `PR #${pr}`,
    reason: "follow-up failed",
    record: "forge",
    evidence: { record: RECORD, marker },
  };
  const digest: StewardDigest = {
    version: 1,
    repo: REPO,
    remit: ["retry-followup"],
    backlog: [
      {
        kind: "followup-failed",
        target: action.target,
        record: RECORD,
        facts: needFacts(action),
      },
    ],
    drives: [],
    needs: [action],
    queue: [],
    passes: [],
    failures: [],
    load: null,
  };
  const actions = [action];
  const observation = {
    opened: {
      owner: true,
      stages: new Set(["steward", "followup"]),
      section: { followupCommand: "/jig:followup" },
      repo: { slug: REPO },
      values: { autonomy: { max_level: scenario.autonomy ?? "unattended" } },
      report: { actions, unplaced: [] },
    },
    ctx: {
      host: HOST,
      login: "factory",
      records: {
        release: async (_target: unknown, marker: number) => {
          deleted.push(marker);
          claims = [];
          return scenario.uncertainDelete
            ? failed("unreadable", "the deletion response was lost")
            : ok(undefined);
        },
      },
    },
  } as unknown as RepoObservation;
  const state = {
    root,
    machine: {
      steward: {
        enabled: true,
        remit: scenario.outsideRemit ? [] : ["retry-followup"],
      },
    },
  } as unknown as ApplyState;
  function submit(record = RECORD) {
    const run = `steward-run-${stewardRecords(REPO, root).length + 1}`;
    keepStewardRun(run, digest, 1, root);
    expect(
      submitStewardRecords(
        run,
        [
          {
            kind: "retry-followup",
            target: action.target,
            record,
            reason: PRIVATE,
          },
        ],
        root,
      ),
    ).toEqual(ok("submitted"));
    const submitted = stewardRecords(REPO, root).at(-1);
    assert(submitted);
    return submitted;
  }
  const readers = {
    launches: async () => ({ records, unreadable: [] }),
    claims: async () => ok(claims),
    pull: async () =>
      ok({
        merged: scenario.merged ?? true,
        labels: [
          ...(scenario.held ? ["jig:hold"] : []),
          ...(scenario.done ? ["jig:followed-up"] : []),
        ],
      }),
    sessions: async () =>
      scenario.live
        ? ({
            ok: true as const,
            workspaces: [
              {
                prs: [pr],
                agents: [{ state: "working" }],
                unverifiableTerminals: 1,
              },
            ],
          } as Awaited<
            ReturnType<typeof import("../lib/tick-observe.ts").readSessions>
          >)
        : { ok: true as const, source: "test", workspaces: [] },
    comments: async () =>
      ok(
        comments.map((body) => ({
          body,
          user: { login: "factory" },
          author_association: "MEMBER",
        })),
      ),
    comment: async (_repo: string, _pr: number, body: string) => {
      if (scenario.auditFails)
        return failed("refused", "the audit comment timed out");
      comments.push(body);
      return ok(undefined);
    },
  };
  const run = async (id: number) => {
    const kept = stewardRecords(REPO, root).find((row) => row.id === id);
    assert(kept);
    await applyStewardRetryFollowup(state, observation, kept, digest, readers);
  };
  return {
    action,
    actions,
    comments,
    deleted,
    pr,
    records,
    root,
    run,
    submit,
    setClaims: (next: SharedClaim[]) => {
      claims = next;
    },
    currentClaims: () => claims,
  };
}

/** The standard planner sees the same merge on the tick after its failed marker is released. */
function plannedFollowup(f: ReturnType<typeof fixture>): Action[] {
  const wanted: Action[] = [];
  planFollowups(
    {
      slug: REPO,
      command: "/jig:followup",
      merged: [
        {
          number: f.pr,
          url: `https://example.test/pull/${f.pr}`,
          title: "Merged",
          head: "feature",
          mergedAt: "2026-11-20T09:00:00Z",
          markers: f.currentClaims().map(({ id }) => ({
            id,
            login: "factory",
            createdAt: "2026-11-20T10:00:00Z",
            trusted: true,
            run: {
              kind: "tick",
              record: RECORD,
              host: HOST,
              outcome: "failed",
            },
          })),
        },
      ],
      launches: f.records,
      outcomes: new Map([
        [
          f.pr,
          {
            repo: REPO,
            pr: f.pr,
            record: RECORD,
            outcome: "failed",
            at: "2026-11-20T10:01:00Z",
            created: "2026-11-20T10:00:00Z",
            routine: null,
          },
        ],
      ]),
      host: HOST,
      sessions: { ok: true, source: "test", workspaces: [] },
      staleAfterMs: 6 * 3_600_000,
      releases: new Map(),
      owner: true,
      retried: new Set(),
      rerunsHeld: null,
      nowMs: currentMs(),
    },
    { actions: [], running: [], unplaced: [], quiet: [] },
    (action) => wanted.push(action),
  );
  return wanted;
}

describe("steward retry of a failed follow-up", () => {
  it("releases the exact marker once and keeps the reason off the forge", async () => {
    const f = fixture();
    const [claim] = f.currentClaims();
    const first = f.submit();
    expect(plannedFollowup(f)).toEqual([]);
    await f.run(first.id);
    expect(f.deleted).toEqual([19]);
    expect(plannedFollowup(f)).toEqual([
      expect.objectContaining({ stage: "followup", target: f.action.target }),
    ]);
    expect(f.comments).toHaveLength(1);
    expect(f.comments[0]).toContain("retry-followup");
    expect(f.comments[0]).not.toContain(PRIVATE);
    assert(claim);
    f.setClaims([claim]);
    f.actions.push(f.action);
    const second = f.submit();
    await f.run(second.id);
    expect(f.deleted).toEqual([19]);
    expect(f.comments).toHaveLength(1);
  });

  it.each([
    { held: true },
    { done: true },
    { merged: false },
    { live: true },
    { permanent: true },
    { diagnosedBySteward: true },
  ])(
    "leaves the claim untouched when the fresh guard refuses %j",
    async (scenario) => {
      const f = fixture(scenario);
      await f.run(f.submit().id);
      expect(f.deleted).toEqual([]);
      expect(f.comments).toEqual([]);
    },
  );

  it.each([{ autonomy: "attended" }, { outsideRemit: true }])(
    "frames the decision without writing to the forge under %j",
    async (scenario) => {
      const f = fixture(scenario);
      await f.run(f.submit().id);
      expect(f.action.evidence.retryFollowupNeed).toBe(true);
      const framed = stationDecision(
        { ...f.action, cause: "followup-failed" },
        { slug: REPO, carriedBy: () => [], itemsOnForge: true },
      );
      expect(framed?.decision?.call.question).toMatch(/one retry/);
      expect(framed?.decision?.call.options.map((option) => option.id)).toEqual(
        ["rerun", "hold"],
      );
      expect(f.deleted).toEqual([]);
      expect(f.comments).toEqual([]);
    },
  );

  it("counts pending releases in the weekly allowance and records the cap for reflection", async () => {
    const first = fixture({ uncertainDelete: true });
    const pending = first.submit();
    await first.run(pending.id);
    stateDb(first.root)
      .query("UPDATE steward_records SET effect_at_ms = ? WHERE id = ?")
      .run(currentMs() - 8 * 86_400_000, pending.id);
    for (const pr of [8, 9]) {
      const next = fixture({}, first.root, pr);
      await next.run(next.submit().id);
      expect(next.deleted).toHaveLength(1);
    }
    const last = fixture({}, first.root, 10);
    await last.run(last.submit().id);
    expect(last.deleted).toEqual([]);
    expect(last.comments).toEqual([]);
    expect(
      stewardRecurrences(stateDb(first.root), REPO, currentMs()),
    ).toContainEqual(
      expect.objectContaining({ class: "retry-followup-weekly-cap", rows: 1 }),
    );
  });

  it("reconciles an accepted deletion whose response was lost without another write", async () => {
    const f = fixture({ uncertainDelete: true });
    const kept = f.submit();
    const effect = () =>
      stewardRecords(REPO, f.root).find((row) => row.id === kept.id)?.effect;
    await f.run(kept.id);
    expect(effect()).toBe("retry-followup-release:19");
    await f.run(kept.id);
    expect(effect()).toBe("retry-followup-released");
    expect(f.deleted).toEqual([19]);
    expect(f.comments).toHaveLength(1);
  });

  it.each(["held", "need-gone"])(
    "frees the allowance of an audited proposal that deleted nothing: %s",
    async (how) => {
      const scenario: Scenario = { auditFails: true };
      const f = fixture(scenario);
      const kept = f.submit();
      const effect = () =>
        stewardRecords(REPO, f.root).find((row) => row.id === kept.id)?.effect;
      await f.run(kept.id);
      expect(effect()).toBe("retry-followup-audit");
      if (how === "held") scenario.held = true;
      else f.actions.splice(0);
      await f.run(kept.id);
      expect(effect()).toBe("refused");
      expect(f.deleted).toEqual([]);
    },
  );
});
