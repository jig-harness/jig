/**
 * A due steward pass asks for an account before it reads its digest: the
 * digest is a long run of forge reads under the tick's lock, so a pass the
 * accounts or the host's load would refuse reads none of it, and a digest read
 * that fails after admission gives back what admission took.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySteward } from "../lib/actions/steward.ts";
import { settleMs } from "../lib/actions/launch-deadline.ts";
import { readRoomMs, waits } from "../lib/actions/launch.ts";
import { currentMs } from "../../shared/time.ts";
import type { StationContext } from "../lib/line-station.ts";
import { closeStateDb } from "../lib/state.ts";
import type { Action } from "../lib/types.ts";

const REPO = "example-org/admission";
const STATION: StationContext = {
  slug: REPO,
  carriedBy: () => null,
  itemsOnForge: true,
};

type ApplyArgs = Parameters<typeof applySteward>;
type Admit = NonNullable<ApplyArgs[4]>;
type Report = {
  launches: Array<{ outcome: string; detail: string }>;
  steward?: { status: string };
};

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) {
    closeStateDb(root);
    rmSync(root, { recursive: true, force: true });
  }
});

/** A stalled pickup: a backlog member no pass has judged, so the pass is due. */
const STALLED: Action = {
  stage: "notify",
  target: "#12",
  record: "tracker",
  reason: "stalled pickup",
  evidence: { state: "In Progress", idleSince: "2026-11-14T08:00:00Z" },
  cause: "stalled",
};

function setup(halted?: string) {
  const root = mkdtempSync(join(tmpdir(), "steward-admission-"));
  roots.push(root);
  const state = {
    root,
    records: [],
    machine: { steward: { enabled: true }, accounts: [] },
    ...(halted === undefined ? {} : { halted }),
  } as unknown as ApplyArgs[0];
  const report: Report & Record<string, unknown> = {
    launches: [],
    records: [],
    actions: [STALLED],
    running: [],
  };
  const seen = {
    forge: { ok: true, drives: [], open: [] },
    drives: [],
    held: new Set(),
    tracked: { pickups: [] },
    opened: {
      owner: true,
      stages: new Set(["steward"]),
      values: {},
      section: {},
      repo: { slug: REPO },
      report,
    },
  } as unknown as ApplyArgs[1];
  const calls: string[] = [];
  const rooms: Array<number | null> = [];
  const readDigest: ApplyArgs[3] = async (_s, _o, _b, _q, _r, room) => {
    calls.push("digest");
    rooms.push(room());
    return {
      ok: false,
      failure: { code: "unread", reason: "the digest could not be read" },
    };
  };
  return { state, seen, report, calls, rooms, readDigest };
}

describe("the steward's admission before its digest", () => {
  test("a tick that admits no launch reads no digest and records why the pass waits", async () => {
    const { state, seen, report, calls, readDigest } = setup(
      "the host's launches are halted this tick",
    );
    await applySteward(state, seen, STATION, readDigest);
    expect(calls).toEqual([]);
    expect(report.launches).toEqual([
      expect.objectContaining({
        outcome: "waits",
        detail: "the host's launches are halted this tick",
      }),
    ]);
    expect(report.steward?.status).toBe(
      "the host's launches are halted this tick",
    );
  });

  test("busy account slots refuse the pass before any digest read", async () => {
    const { state, seen, report, calls, readDigest } = setup();
    const admit: Admit = async (_state, _repo, action) => {
      calls.push("admit");
      return {
        outcome: waits(action, "every account's slots are busy"),
        capacity: "accounts",
      };
    };
    await applySteward(state, seen, STATION, readDigest, admit);
    expect(calls).toEqual(["admit"]);
    expect(report.launches).toEqual([
      expect.objectContaining({
        outcome: "waits",
        detail: "every account's slots are busy",
      }),
    ]);
    expect(report.steward?.status).toBe("every account's slots are busy");
  });

  /** Admission as `admitAccount` leaves a tick: the reservation held and the load charged. */
  const charging =
    (calls: string[]): Admit =>
    async (s, repo, action) => {
      calls.push("admit");
      s.admitting = {
        account: "a",
        kind: "steward",
        repo,
        target: action.target,
      } as NonNullable<typeof s.admitting>;
      const load = s.load as NonNullable<typeof s.load>;
      load.spentBytes += 100;
      load.spentSlots += 1;
      return { slots: {} as never };
    };
  const spent = () =>
    ({ spentBytes: 7, spentSlots: 2 }) as unknown as NonNullable<
      ApplyArgs[0]["load"]
    >;

  test("a digest read that fails after admission gives back the reservation and the load", async () => {
    const { state, seen, report, calls, readDigest } = setup();
    state.load = spent();
    await applySteward(state, seen, STATION, readDigest, charging(calls));
    expect(calls).toEqual(["admit", "digest"]);
    expect(state.admitting).toBeUndefined();
    expect(state.load).toEqual(spent());
    expect(report.launches).toEqual([]);
    expect(report.steward?.status).toBe("the digest could not be read");
  });

  test("a digest read that throws gives them back too", async () => {
    const { state, seen, calls } = setup();
    state.load = spent();
    const thrown = applySteward(
      state,
      seen,
      STATION,
      async () => {
        throw new Error("a defect in the read");
      },
      charging(calls),
    );
    await expect(thrown).rejects.toThrow("a defect in the read");
    expect(state.admitting).toBeUndefined();
    expect(state.load).toEqual(spent());
  });

  test("the digest's reads keep no time for identity checks admission already made", async () => {
    const { state, seen, calls, rooms, readDigest } = setup();
    state.load = spent();
    state.startedAt = currentMs();
    Object.assign(state.machine, {
      accounts: [{}, {}, {}],
      runtimeTimeoutMs: 10_000,
      workspaceTimeoutMs: 20_000,
    });
    await applySteward(state, seen, STATION, readDigest, charging(calls));
    const beforeAdmission = readRoomMs(state) as number;
    // Three accounts' checks, 10s each and their kill grace, are no longer reserved.
    expect((rooms[0] as number) - beforeAdmission).toBeGreaterThanOrEqual(
      settleMs(10_000, 3),
    );
  });

  test("the reads that tell whether a pass is due come before admission", async () => {
    const { state, seen, calls, readDigest } = setup(
      "the host's launches are halted this tick",
    );
    Object.assign(seen.tracked, {
      pickups: [{ key: "#7" }],
      tracker: {
        poolIssue: async (key: string) => {
          calls.push(`queued ${key}`);
          return null;
        },
      },
    });
    await applySteward(state, seen, STATION, readDigest);
    expect(calls).toEqual(["queued #7"]);
  });
});
