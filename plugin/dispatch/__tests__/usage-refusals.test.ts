/**
 * A drive launch `drive.ts` refused as a usage error on the ledger facts it
 * still shows (`settleUsageRefusals`): a person's, never launched again on
 * those facts, while a record that holds its stage, new facts and a person's
 * rearm request leave the drive as it reads.
 */
import { describe, expect, it } from "bun:test";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import {
  driveHold,
  ownRedrives,
  settleUsageRefusals,
} from "../lib/actions/drive-hold.ts";
import { latestUsageRefusals } from "../lib/launch-keep.ts";
import { settleOwnDrives } from "../lib/tick-shared.ts";
import type { LaunchClaim, LaunchRecord, ReadRecord } from "../lib/launches.ts";
import type { WrapperRefusal } from "../lib/cancellation.ts";
import { classifyEnded } from "../lib/log.ts";
import type { DrivenPr } from "../lib/types.ts";

const WHO: LaunchClaim = {
  hostId: "",
  host: "h",
  bootId: "b",
  pid: 1,
  start: "s",
  claimedAt: "2026-01-01T00:00:00.000Z",
};

const FACTS = "generation 1, exit null, heartbeat x";
const MESSAGE =
  "drive.ts --take-over: no driver holds PR #7's lock. Re-arm it without --take-over.";

function record(id: string, over: Partial<LaunchRecord> = {}): LaunchRecord {
  return {
    version: 1,
    id,
    token: "t",
    action: "rearm",
    repo: "o/a",
    repoPath: "/r",
    pr: 7,
    account: "a",
    vendor: "claude",
    configDir: "/c",
    wallBackoffMs: 1,
    replaces: null,
    facts: FACTS,
    createdAt: "2026-01-01T00:00:00.000Z",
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

function ended(
  r: LaunchRecord,
  code: number,
  at: string,
  usage?: string,
): ReadRecord {
  return {
    record: r,
    state: {
      kind: "ended",
      exit: {
        at,
        code,
        signal: null,
        ...(usage === undefined ? {} : { usage }),
      },
      process: { ...WHO, claimedAt: r.createdAt },
    },
    result: null,
  };
}

/** PR #7's ledger silent, its driver started at 00:30 by the owner below. */
const silent = (evidence: Partial<DrivenPr["evidence"]> = {}): DrivenPr => ({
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
    ...evidence,
  },
});

/** The re-arm whose driver the ledger still names running: it ended without writing its stop. */
const owner = ended(
  record("20260101T000000Z-aaaaaaaa"),
  143,
  "2026-01-01T02:00:00.000Z",
);

/** This machine's takeover of that driver, which drive.ts refused as a usage error. */
function refusedTakeover(over: Partial<LaunchRecord> = {}): ReadRecord {
  return ended(
    record("20260101T030000Z-bbbbbbbb", {
      action: "takeover",
      createdAt: "2026-01-01T03:00:00.000Z",
      ...over,
    }),
    DRIVE_EXIT.UNSUPPORTED_CLI,
    "2026-01-01T03:00:05.000Z",
    MESSAGE,
  );
}

describe("a drive launch drive.ts refused as a usage error", () => {
  it("is a person's on the same ledger facts, with the drive's message, and is not taken over again", () => {
    const records = [owner, refusedTakeover()];
    // Without the settlement, the ended owner is taken over again.
    expect(driveHold(silent(), records).kind).toBe("takeover");
    const [settled] = settleUsageRefusals([silent()], records);
    expect(settled?.class).toBe("needs-person");
    expect(settled?.why).toContain(
      "launch record 20260101T030000Z-bbbbbbbb (takeover) ended",
    );
    expect(settled?.why).toContain(MESSAGE);
    expect(settled?.evidence).toMatchObject({
      usageRefusal: "20260101T030000Z-bbbbbbbb",
      usageMessage: MESSAGE,
      driverGone: false,
      settled: true,
    });
    expect(driveHold(settled as DrivenPr, records).kind).toBe("none");
  });

  it("settles a re-arm refused the same way", () => {
    const rearm = ended(
      record("20260101T030000Z-cccccccc", {
        createdAt: "2026-01-01T03:00:00.000Z",
        facts: "generation 1, exit 8, heartbeat x",
      }),
      DRIVE_EXIT.UNSUPPORTED_CLI,
      "2026-01-01T03:00:05.000Z",
    );
    const drive: DrivenPr = {
      ...silent({ exit: 8 }),
      class: "re-armable",
    };
    const [settled] = settleUsageRefusals([drive], [rearm]);
    expect(settled?.class).toBe("needs-person");
    expect(settled?.evidence.usageMessage).toBe("its message was not kept");
  });

  it("leaves the drive as it reads while a record still holds its stage", () => {
    const pending: ReadRecord = {
      record: record("20260101T040000Z-dddddddd", {
        action: "takeover",
        createdAt: "2026-01-01T00:10:00.000Z",
      }),
      state: { kind: "pending" },
      result: null,
    };
    const [left] = settleUsageRefusals(
      [silent()],
      [owner, pending, refusedTakeover()],
    );
    expect(left?.class).toBe("silent");
  });

  it("launches again once the ledger moves, or a person asks for a re-arm", () => {
    const records = [owner, refusedTakeover()];
    const [moved] = settleUsageRefusals([silent({ generation: 2 })], records);
    expect(moved?.class).toBe("silent");
    const [asked] = settleUsageRefusals([silent({ rearm: true })], records);
    expect(asked?.class).toBe("silent");
  });

  it("leaves any other exit to the rules that already answer it", () => {
    const other = ended(
      record("20260101T030000Z-eeeeeeee", {
        action: "takeover",
        createdAt: "2026-01-01T03:00:00.000Z",
      }),
      DRIVE_EXIT.INDETERMINATE,
      "2026-01-01T03:00:05.000Z",
    );
    const [left] = settleUsageRefusals([silent()], [owner, other]);
    expect(left?.class).toBe("silent");
  });
});

describe("a refused re-arm that recorded the heads it launched at", () => {
  const heads = { pr: "p1", branch: "b1" };
  const refusedRearm = (): ReadRecord =>
    ended(
      record("20260101T030000Z-ffffffff", {
        createdAt: "2026-01-01T03:00:00.000Z",
        facts: "generation 1, exit 8, heartbeat x",
        heads: "PR head p1, branch head b1",
      }),
      DRIVE_EXIT.UNSUPPORTED_CLI,
      "2026-01-01T03:00:05.000Z",
      MESSAGE,
    );

  it("is settled as a usage refusal, with the drive's message, before the generic failed re-arm", () => {
    const drive: DrivenPr = {
      ...silent({ exit: 8 }),
      class: "re-armable",
      heads,
    };
    const [settled] = settleOwnDrives(
      [drive],
      [refusedRearm()],
      new Map(),
      "h",
    );
    expect(settled?.class).toBe("needs-person");
    expect(settled?.evidence.usageMessage).toBe(MESSAGE);
  });
});

describe("pruning", () => {
  it("keeps the latest drive record of a pull request that ended on the usage error", () => {
    const refused = refusedTakeover();
    const later = ended(
      record("20260101T050000Z-gggggggg", {
        createdAt: "2026-01-01T05:00:00.000Z",
        pr: 8,
      }),
      DRIVE_EXIT.UNSUPPORTED_CLI,
      "2026-01-01T05:00:05.000Z",
    );
    expect([...latestUsageRefusals([owner, refused, later])].sort()).toEqual([
      "20260101T030000Z-bbbbbbbb",
      "20260101T050000Z-gggggggg",
    ]);
    const superseding = ended(
      record("20260101T060000Z-hhhhhhhh", {
        createdAt: "2026-01-01T06:00:00.000Z",
      }),
      0,
      "2026-01-01T06:00:05.000Z",
    );
    expect([...latestUsageRefusals([refused, superseding])]).toEqual([]);
  });
});

describe("a drive launch its wrapper refused before the stage", () => {
  const heads = { pr: "p1", branch: "b1" };
  function refusedByWrapper(why: WrapperRefusal): ReadRecord {
    const r = record("20260101T030000Z-iiiiiiii", {
      createdAt: "2026-01-01T03:00:00.000Z",
      facts: "generation 1, exit 8, heartbeat x",
      heads: "PR head p1, branch head b1",
    });
    return {
      record: r,
      state: {
        kind: "ended",
        exit: {
          at: "2026-01-01T03:00:01.000Z",
          code: 2,
          signal: null,
          beforeStage: true,
          wrapperRefused: why,
          ...(why === "rate-limited"
            ? { startup: "quota" as const }
            : why === "unauthorized"
              ? { startup: "sign-in" as const }
              : {}),
        },
        process: { ...WHO, claimedAt: r.createdAt },
      },
      result: null,
    };
  }
  const drive: DrivenPr = {
    ...silent({ exit: 8 }),
    class: "re-armable",
    heads,
  };

  for (const why of ["rate-limited", "unauthorized"] as const)
    it(`(${why}, the account parked or held) is not drive.ts's usage error: no person is asked, and the drive is launched again once the account admits it`, () => {
      const refused = refusedByWrapper(why);
      const [settled] = settleOwnDrives([drive], [refused], new Map(), "h");
      expect(settled?.class).toBe("re-armable");
      expect(settled?.evidence.usageRefusal).toBeUndefined();
      expect(driveHold(drive, [refused]).kind).toBe("none");
      expect([...latestUsageRefusals([refused])]).toEqual([]);
      const placed = classifyEnded(refused, "2026-01-01T03:00:01.000Z", {
        takenOver: false,
        merged: null,
      });
      expect(placed.class).toBe(
        why === "rate-limited" ? "quota wall" : "refused",
      );
      expect(placed.reason).toContain("refused before its stage");
    });

  it("does not spend a stale drive's re-drive allowance before a parked account runs the stage", () => {
    const refused = refusedByWrapper("rate-limited");
    refused.record.redrive = { cause: "stalled", change: "head p1" };
    const stale: DrivenPr = {
      ...drive,
      class: "stale",
      stale: { cause: "stalled", change: "head p1" },
    };
    expect(ownRedrives(stale, [refused])).toBe(0);
  });

  for (const why of ["unreachable", "changed"] as const)
    it(`(${why}, nothing held) counts as the re-arm at these heads, bounded as a failed re-arm is, and is never drive.ts's usage error`, () => {
      const refused = refusedByWrapper(why);
      const [settled] = settleOwnDrives([drive], [refused], new Map(), "h");
      expect(settled?.class).toBe("needs-person");
      expect(settled?.evidence.usageRefusal).toBeUndefined();
      expect(settled?.why).not.toContain("usage error");
      expect([...latestUsageRefusals([refused])]).toEqual([]);
      const placed = classifyEnded(refused, "2026-01-01T03:00:01.000Z", {
        takenOver: false,
        merged: null,
      });
      expect(placed).toMatchObject({ class: "refused" });
    });

  it("says in the outcome log when the park could not be recorded", () => {
    const refused = refusedByWrapper("rate-limited");
    if (refused.state.kind !== "ended") throw new Error("expected an end");
    const unrecorded: ReadRecord = {
      ...refused,
      state: {
        ...refused.state,
        exit: { ...refused.state.exit, wallUnrecorded: true },
      },
    };
    const placed = classifyEnded(unrecorded, "2026-01-01T03:00:01.000Z", {
      takenOver: false,
      merged: null,
    });
    expect(placed.class).toBe("quota wall");
    expect(placed.reason).toContain("could not be recorded");
    expect(placed.reason).not.toContain("parked until it resets");
  });

  it("leaves the drive's earlier history as it read before the refusal", () => {
    const earlier = ended(
      record("20260101T020000Z-jjjjjjjj", {
        createdAt: "2026-01-01T02:00:00.000Z",
        facts: "generation 1, exit 8, heartbeat x",
      }),
      DRIVE_EXIT.UNSUPPORTED_CLI,
      "2026-01-01T02:00:05.000Z",
      MESSAGE,
    );
    const [settled] = settleUsageRefusals(
      [drive],
      [earlier, refusedByWrapper("rate-limited")],
    );
    expect(settled?.evidence.usageRefusal).toBe("20260101T020000Z-jjjjjjjj");
  });
});
