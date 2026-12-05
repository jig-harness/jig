/**
 * A launch its wrapper refused before the stage, as other hosts and this
 * host's attempt limits read it: a refusal that parks or holds the account
 * (`rate-limited`, `unauthorized`) is published as a launch that never
 * executed, so no host reads it as a takeover, an arm or a spent attempt; a
 * refusal that holds nothing (`unreachable`, `changed`) counts as an attempt,
 * so a refusal that repeats every tick is bounded.
 */
import { describe, expect, it } from "bun:test";
import { ok } from "../../shared/outcome.ts";
import { parseMs } from "../../shared/time.ts";
import type { LaunchEnd, SharedClaim } from "../../shared/records/shared.ts";
import { driveHold, factsOf } from "../lib/actions/drive-hold.ts";
import type { WrapperRefusal } from "../lib/cancellation.ts";
import { stoppingLaunch } from "../lib/drive-report-need.ts";
import type { LaunchClaim, LaunchRecord, ReadRecord } from "../lib/launches.ts";
import { localRecoverySpent } from "../lib/no-cause-stops.ts";
import { endOfRecord } from "../lib/shared-launch-ends.ts";
import { foreignHold } from "../lib/shared-launches.ts";
import type { DrivenPr } from "../lib/types.ts";

const WHO: LaunchClaim = {
  hostId: "",
  host: "h",
  bootId: "b",
  pid: 1,
  start: "s",
  claimedAt: "2026-01-01T00:00:00.000Z",
};

function record(id: string, over: Partial<LaunchRecord> = {}): LaunchRecord {
  return {
    version: 1,
    id,
    token: "t",
    action: "takeover",
    repo: "o/a",
    repoPath: "/r",
    pr: 7,
    account: "a",
    vendor: "opencode",
    configDir: "/c",
    wallBackoffMs: 1,
    replaces: null,
    facts: "generation 1, exit null, heartbeat x",
    createdAt: "2026-01-01T03:00:00.000Z",
    workspace: null,
    attempts: [],
    item: null,
    agentId: null,
    model: null,
    effort: null,
    released: false,
    command: null,
    marker: null,
    ...over,
  };
}

function refused(
  why: WrapperRefusal,
  over: Partial<LaunchRecord> = {},
  id = "20260101T030000Z-aaaaaaaa",
): ReadRecord {
  const r = record(id, over);
  return {
    record: r,
    state: {
      kind: "ended",
      exit: {
        at: r.createdAt.replace(":00.000Z", ":01.000Z"),
        code: 2,
        signal: null,
        beforeStage: true,
        wrapperRefused: why,
      },
      process: { ...WHO, claimedAt: r.createdAt },
    },
    result: null,
  };
}

/** PR #7's ledger silent; its driver started at 00:30. */
const SILENT: DrivenPr = {
  number: 7,
  url: "",
  title: "",
  head: "h",
  class: "silent",
  why: "drive ledger silent",
  evidence: {
    generation: 1,
    exit: null,
    heartbeat: "x",
    started: "2026-01-01T00:30:00.000Z",
    driverGone: true,
  },
};

/** Another host's claim of PR #7, made on `pr`'s facts, that ended as `end`. */
function foreignClaim(
  pr: DrivenPr,
  action: "takeover" | "rearm",
  end: LaunchEnd | null,
): SharedClaim {
  return {
    id: 1,
    stage: "drive",
    login: "maintainer",
    createdAt: "2026-01-01T03:00:00.000Z",
    trusted: true,
    says: ok({
      pr: 7,
      attempt: 1,
      at: "2026-01-01T03:00:00.000Z",
      run: "tick",
      action,
      record: "foreign-record",
      host: "foreign-host",
      owner: true,
      facts: factsOf(pr),
      change: null,
      conflictStop: false,
      end,
      legacy: false,
    }),
  };
}

const NOW = "2026-01-01T03:05:00.000Z";

describe("the claim end of a launch its wrapper refused", () => {
  for (const why of ["rate-limited", "unauthorized"] as const)
    it(`(${why}) says it never executed, so another host neither counts it as a takeover nor as an arm`, () => {
      const end = endOfRecord(refused(why), NOW);
      expect(end).toMatchObject({
        state: "died",
        executed: false,
        reason: expect.stringContaining("refused by its wrapper"),
      });
      const takeover = foreignClaim(SILENT, "takeover", end);
      expect(foreignHold(SILENT, ok([takeover]), "local-host").kind).not.toBe(
        "refused",
      );
      const unarmed: DrivenPr = { ...SILENT, class: "unarmed" };
      const arm = foreignClaim(unarmed, "rearm", end);
      expect(foreignHold(unarmed, ok([arm]), "local-host").kind).toBe("none");
    });

  for (const why of ["unreachable", "changed"] as const)
    it(`(${why}) is published as the attempt it was, which another host counts`, () => {
      const end = endOfRecord(refused(why), NOW);
      expect(end).toMatchObject({ state: "ended", exit: 2 });
      const takeover = foreignClaim(SILENT, "takeover", end);
      expect(foreignHold(SILENT, ok([takeover]), "local-host").kind).toBe(
        "refused",
      );
    });
});

describe("an operator retries an unarmed head", () => {
  for (const why of ["unreachable", "changed"] as const)
    it(`(${why}) spends the initial arm and allows one launch per new request on either host`, () => {
      const pr: DrivenPr = {
        ...SILENT,
        class: "unarmed",
        evidence: { headSha: "abc" },
      };
      const request: DrivenPr = {
        ...pr,
        evidence: { ...pr.evidence, rearm: true, rearmRequestId: 99 },
      };
      const local = refused(why, { action: "rearm", facts: factsOf(pr) });
      const shared = foreignClaim(pr, "rearm", endOfRecord(local, NOW));
      expect(driveHold(pr, [local]).kind).toBe("armed");
      expect(foreignHold(pr, ok([shared]), "local-host").kind).toBe("armed");
      expect(driveHold(request, [local]).kind).toBe("none");
      expect(foreignHold(request, ok([shared]), "local-host").kind).toBe(
        "none",
      );

      const second = refused(why, {
        action: "rearm",
        facts: factsOf(request),
      });
      const retry = foreignClaim(request, "rearm", endOfRecord(second, NOW));
      for (const reading of [pr, request]) {
        expect(driveHold(reading, [second]).kind).toBe("armed");
        expect(foreignHold(reading, ok([retry]), "local-host").kind).toBe(
          "armed",
        );
      }
    });

  it("does not spend a request whose reservation was cancelled before execution", () => {
    const pr: DrivenPr = {
      ...SILENT,
      class: "unarmed",
      evidence: { headSha: "abc" },
    };
    const request: DrivenPr = {
      ...pr,
      evidence: { ...pr.evidence, rearm: true, rearmRequestId: 99 },
    };
    const cancelledRecord = record("20260101T030100Z-cccccccc", {
      action: "rearm",
      facts: factsOf(request),
      cancelledAt: NOW,
      attempts: [
        {
          at: NOW,
          outcome: "failed",
          detail: "the shared claim withdrawal failed",
        },
      ],
    });
    const cancelled: ReadRecord = {
      record: cancelledRecord,
      state: {
        kind: "died",
        reason: "cancelled before execution",
        process: { ...WHO, pid: 0 },
      },
      result: null,
    };

    const end = endOfRecord(cancelled, NOW);
    expect(end).toMatchObject({ state: "died", executed: false });
    expect(driveHold(request, [cancelled]).kind).toBe("none");
    const shared = foreignClaim(request, "rearm", end);
    expect(foreignHold(request, ok([shared]), "local-host").kind).toBe("none");

    const executed = refused(
      "changed",
      { action: "rearm", facts: factsOf(request) },
      "20260101T030200Z-dddddddd",
    );
    expect(driveHold(request, [executed]).kind).toBe("armed");
  });
});

describe("a refusal that repeats every tick", () => {
  const nowMs = parseMs("2026-01-01T03:30:00.000Z");
  const attempts = (why: WrapperRefusal) =>
    ["a", "b", "c"].map((n, i) =>
      refused(
        why,
        {
          action: "rearm",
          facts: "recovery: generation 1",
          createdAt: `2026-01-01T03:0${i}:00.000Z`,
        },
        `20260101T030${i}00Z-${n.repeat(8)}`,
      ),
    );

  for (const why of ["unreachable", "changed"] as const)
    it(`(${why}) spends the recovery budget, so it stops`, () => {
      expect(localRecoverySpent("o/a", 7, attempts(why), nowMs)).toContain(
        "needs a person",
      );
    });

  for (const why of ["rate-limited", "unauthorized"] as const)
    it(`(${why}) spends none of it: the account's park or hold bounds it`, () => {
      expect(localRecoverySpent("o/a", 7, attempts(why), nowMs)).toBeNull();
    });
});

describe("the launch whose closing report a stop is", () => {
  it("passes over a later launch its wrapper refused, which ran nothing", () => {
    const ran: ReadRecord = {
      record: record("20260101T010000Z-bbbbbbbb", {
        action: "rearm",
        createdAt: "2026-01-01T01:00:00.000Z",
      }),
      state: {
        kind: "ended",
        exit: { at: "2026-01-01T02:00:00.000Z", code: 8, signal: null },
        process: { ...WHO, claimedAt: "2026-01-01T01:00:00.000Z" },
      },
      result: null,
    };
    const stopped: DrivenPr = {
      ...SILENT,
      class: "re-armable",
      evidence: {
        ...SILENT.evidence,
        exit: 8,
        heartbeat: "2026-01-01T01:59:00.000Z",
        started: "2026-01-01T01:00:10.000Z",
      },
    };
    const later = refused("unreachable", { action: "rearm" });
    expect(stoppingLaunch(stopped, [ran, later])?.record.id).toBe(
      ran.record.id,
    );
  });
});
