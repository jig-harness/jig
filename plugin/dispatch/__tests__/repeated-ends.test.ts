/**
 * Launches of one drive that keep ending the same way are backed off and
 * capped (`repeated-ends.ts`): re-arms of a `NOT_SETTLED` ledger that stop
 * `NOT_SETTLED` again on one pull request head, while each run moves the
 * ledger, and takeovers of a silent driver this host started that fail on the
 * same ledger facts. A new head or moved ledger facts start the count again.
 */
import { describe, expect, it } from "bun:test";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { stoppingLaunch } from "../lib/drive-report-need.ts";
import { driveHold, factsOf } from "../lib/actions/drive-hold.ts";
import { latestRepeatedEnds } from "../lib/launch-keep.ts";
import {
  NOT_SETTLED_ENDS_KEPT,
  UNREAD_HEAD,
} from "../lib/repeated-end-caps.ts";
import type { LaunchClaim, LaunchRecord, ReadRecord } from "../lib/launches.ts";
import { stopNotice } from "../lib/notices.ts";
import {
  FAILED_TAKEOVERS,
  NOT_SETTLED_REARMS,
  retryWaiting,
  settleFailedTakeovers,
  settleRepeatedNotSettled,
} from "../lib/repeated-ends.ts";
import { stopEvidence } from "../lib/sources/ledger-stop-evidence.ts";
import type { Ledger } from "../../skills/drive-pr/scripts/lib/state/ledger.ts";
import { settleOwnDrives } from "../lib/tick-shared.ts";
import type { DrivenPr } from "../lib/types.ts";
import { currentMs, isoFromMs } from "../../shared/time.ts";

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const NOT_SETTLED = DRIVE_EXIT.NOT_SETTLED;

const minutesAgo = (m: number) => isoFromMs(currentMs() - m * 60_000);

function claim(claimedAt: string): LaunchClaim {
  return {
    hostId: "",
    host: "h",
    bootId: "b",
    pid: 1,
    start: "s",
    claimedAt,
  };
}

let seq = 0;

/** A drive launch of PR #7 on `facts`, which ended `code` `ago` minutes ago after running `ran` minutes. */
function launch(
  action: "rearm" | "takeover",
  facts: string,
  code: number,
  ago: number,
  over: Partial<LaunchRecord> = {},
  ran = 1,
): ReadRecord {
  seq += 1;
  const createdAt = minutesAgo(ago + ran);
  const record: LaunchRecord = {
    version: 1,
    id: `20260101T0000${String(seq).padStart(2, "0")}Z-aaaaaaaa`,
    token: "t",
    action,
    repo: "o/a",
    repoPath: "/r",
    pr: 7,
    account: "a",
    vendor: "claude",
    configDir: "/c",
    wallBackoffMs: 1,
    replaces: null,
    facts,
    createdAt,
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
  return {
    record,
    state: {
      kind: "ended",
      exit: { at: minutesAgo(ago), code, signal: null },
      process: claim(createdAt),
    },
    result: null,
  };
}

/** PR #7's ledger, stopped `NOT_SETTLED` at ledger generation `generation`, its pull request at `head`. */
function notSettled(generation: number, head = HEAD): DrivenPr {
  return {
    number: 7,
    url: "https://example.test/pull/7",
    title: "t",
    head: "feature/7",
    class: "re-armable",
    why: `stopped ${NOT_SETTLED} (not judgeable yet): re-arm on any account`,
    evidence: {
      generation,
      exit: NOT_SETTLED,
      heartbeat: `beat ${generation}`,
      headSha: head,
    },
  };
}

/** A re-arm at `head` that ran on the ledger of generation `generation` and stopped `NOT_SETTLED` again `ago` minutes ago. */
function notSettledRearm(
  generation: number,
  ago: number,
  head = HEAD,
): ReadRecord {
  return launch(
    "rearm",
    factsOf(notSettled(generation, head)),
    NOT_SETTLED,
    ago,
    {
      heads: `PR head ${head}, branch head ${head}`,
    },
  );
}

describe("re-arms that keep stopping NOT_SETTLED on one head", () => {
  it("back off after the first, though each run moved the ledger", () => {
    const records = [notSettledRearm(1, 5)];
    const [pr] = settleOwnDrives([notSettled(2)], records, new Map(), "h");
    expect(pr?.class).toBe("re-armable");
    expect(pr?.retryAfter).toBeDefined();
    expect(retryWaiting(pr as DrivenPr, currentMs())).toContain(
      `re-arm 1 of ${NOT_SETTLED_REARMS}`,
    );
    expect(retryWaiting(pr as DrivenPr, currentMs() + 16 * 60_000)).toBeNull();
  });

  it("double the backoff with each", () => {
    const one = settleRepeatedNotSettled(
      [notSettled(2)],
      [notSettledRearm(1, 0)],
    )[0];
    const two = settleRepeatedNotSettled(
      [notSettled(3)],
      [notSettledRearm(1, 40), notSettledRearm(2, 0)],
    )[0];
    const wait = (pr: DrivenPr | undefined) =>
      Date.parse(pr?.retryAfter ?? "") - currentMs();
    expect(wait(two)).toBeGreaterThan(wait(one) * 1.5);
  });

  it("are a person's at the cap, notified once for the head and the ledger", () => {
    const records = Array.from({ length: NOT_SETTLED_REARMS }, (_, i) =>
      notSettledRearm(i + 1, 200 - i * 60),
    );
    const [pr] = settleOwnDrives(
      [notSettled(NOT_SETTLED_REARMS + 1)],
      records,
      new Map(),
      "h",
    );
    expect(pr?.class).toBe("needs-person");
    expect(pr?.why).toContain(`after ${NOT_SETTLED_REARMS} re-arms in a row`);
    expect(pr?.retryAfter).toBeUndefined();
    const notice = stopNotice("o/a", pr as DrivenPr);
    expect(notice.key).toBe(
      stopNotice("o/a", { ...(pr as DrivenPr), why: "read again" }).key,
    );
  });

  it("start again on a new head", () => {
    const records = Array.from({ length: NOT_SETTLED_REARMS }, (_, i) =>
      notSettledRearm(i + 1, 200 - i * 60),
    );
    const [pr] = settleRepeatedNotSettled(
      [notSettled(NOT_SETTLED_REARMS + 1, OTHER)],
      records,
    );
    expect(pr?.class).toBe("re-armable");
    expect(pr?.retryAfter).toBeUndefined();
  });

  it("start again after a re-arm that ended any other way", () => {
    const records = [
      notSettledRearm(1, 300),
      notSettledRearm(2, 200),
      launch("rearm", factsOf(notSettled(3)), DRIVE_EXIT.HITL_PARKED, 100, {
        heads: `PR head ${HEAD}, branch head ${HEAD}`,
      }),
      notSettledRearm(4, 0),
    ];
    const [pr] = settleRepeatedNotSettled([notSettled(5)], records);
    expect(pr?.class).toBe("re-armable");
    expect(pr?.evidence.notSettledRearms).toBe(1);
  });

  it("keeps counting across a takeover and a re-arm launched without a cause", () => {
    const first = notSettledRearm(1, 200);
    const records = [
      first,
      launch("takeover", factsOf(notSettled(2)), 1, 150, {}),
      notSettledRearm(3, 100),
      launch("rearm", "no-cause: generation 4", 1, 50, {}),
      notSettledRearm(5, 0),
    ];
    const [pr] = settleRepeatedNotSettled([notSettled(6)], records);
    expect(pr?.class).toBe("needs-person");
    expect(pr?.evidence.notSettledRearms).toBe(3);
    expect(latestRepeatedEnds(records)).toContain(first.record.id);
  });

  it("leave a person's rearm request to launch", () => {
    const records = Array.from({ length: NOT_SETTLED_REARMS }, (_, i) =>
      notSettledRearm(i + 1, 200 - i * 60),
    );
    const asked = notSettled(9);
    asked.evidence.rearm = true;
    const [pr] = settleRepeatedNotSettled([asked], records);
    expect(pr).toBe(asked);
  });

  it("keeps unread launches separate from a readable head", () => {
    const known = notSettled(4);
    const unread = notSettled(4);
    delete unread.evidence.headSha;
    const records = [
      notSettledRearm(1, 200),
      notSettledRearm(2, 100),
      launch("rearm", factsOf(unread), NOT_SETTLED, 0, {}),
    ];
    const readings = settleRepeatedNotSettled([unread, known, unread], records);
    expect(readings.map((pr) => pr.evidence.notSettledRearms)).toEqual([
      2, 2, 2,
    ]);
    expect(readings.map((pr) => pr.class)).toEqual([
      "re-armable",
      "re-armable",
      "re-armable",
    ]);
  });

  it("caps unread re-arms without attributing them to a later readable head", () => {
    const unread = notSettled(2);
    delete unread.evidence.headSha;
    const records = [launch("rearm", factsOf(unread), NOT_SETTLED, 0, {})];
    const [pr] = settleRepeatedNotSettled([notSettled(3)], records);
    expect(pr?.evidence.notSettledHead).toBe(UNREAD_HEAD);
    expect(pr?.evidence.notSettledRearms).toBe(1);
    expect(pr?.retryAfter).toBeDefined();
  });

  it("uses the newest unread stop for a recorded run's backoff", () => {
    const unread = notSettled(4);
    delete unread.evidence.headSha;
    const records = [
      notSettledRearm(1, 200),
      notSettledRearm(2, 100),
      launch("rearm", factsOf(unread), NOT_SETTLED, 0, {}),
    ];
    const [pr] = settleRepeatedNotSettled([notSettled(5)], records);
    expect(pr?.evidence.notSettledRearms).toBe(2);
    expect(pr?.retryAfter).toBeDefined();
  });

  it("does not let a longer unread tail cap a readable head", () => {
    const unread = notSettled(5);
    delete unread.evidence.headSha;
    const records = [
      notSettledRearm(1, 500),
      notSettledRearm(2, 400),
      ...Array.from({ length: NOT_SETTLED_REARMS }, (_, index) =>
        launch("rearm", factsOf(unread), NOT_SETTLED, 300 - index * 30, {}),
      ),
    ];
    const [known] = settleRepeatedNotSettled([notSettled(6)], records);
    expect(known?.class).toBe("re-armable");
    expect(known?.evidence.notSettledHead).toBe(HEAD);
    expect(known?.evidence.notSettledRearms).toBe(2);
  });

  it("caps a longer unread tail while the current head is unreadable", () => {
    const unread = notSettled(5);
    delete unread.evidence.headSha;
    const records = [
      notSettledRearm(1, 500),
      notSettledRearm(2, 400),
      ...Array.from({ length: NOT_SETTLED_REARMS }, (_, index) =>
        launch("rearm", factsOf(unread), NOT_SETTLED, 300 - index * 30, {}),
      ),
    ];
    const [unknown] = settleRepeatedNotSettled([unread], records);
    expect(unknown?.class).toBe("needs-person");
    expect(unknown?.evidence.notSettledHead).toBe(UNREAD_HEAD);
    expect(unknown?.evidence.notSettledRearms).toBe(NOT_SETTLED_REARMS);
  });

  it("caps unread launches after a readable head changes", () => {
    const unread = notSettled(5);
    delete unread.evidence.headSha;
    const records = [
      notSettledRearm(1, 500),
      ...Array.from({ length: NOT_SETTLED_REARMS }, (_, index) =>
        launch("rearm", factsOf(unread), NOT_SETTLED, 300 - index * 30, {}),
      ),
    ];
    const [changed] = settleRepeatedNotSettled([notSettled(6, OTHER)], records);
    expect(changed?.class).toBe("needs-person");
    expect(changed?.evidence.notSettledHead).toBe(UNREAD_HEAD);
    expect(changed?.evidence.notSettledRearms).toBe(NOT_SETTLED_REARMS);
  });

  it("keeps independent unread and known-head runs through pruning", () => {
    const unread = notSettled(4);
    delete unread.evidence.headSha;
    const knownBefore = Array.from({ length: 2 }, (_, index) =>
      notSettledRearm(index + 1, 300 - index * 30),
    );
    const unreadRun = Array.from({ length: 3 }, (_, index) =>
      launch("rearm", factsOf(unread), NOT_SETTLED, 200 - index * 30, {}),
    );
    const knownAfter = notSettledRearm(6, 0);
    const records = [...knownBefore, ...unreadRun, knownAfter];
    const kept = latestRepeatedEnds(records);
    expect(knownBefore.every((record) => kept.has(record.record.id))).toBe(
      true,
    );
    expect(unreadRun.every((record) => kept.has(record.record.id))).toBe(true);
    expect(kept.has(knownAfter.record.id)).toBe(true);
    const [known] = settleRepeatedNotSettled([notSettled(7)], records);
    expect(known?.evidence.notSettledRearms).toBe(3);
  });

  it("still cap re-arms whose heads did not read", () => {
    const unread = (generation: number): DrivenPr => {
      const pr = notSettled(generation);
      delete pr.evidence.headSha;
      return pr;
    };
    const records = Array.from({ length: NOT_SETTLED_REARMS }, (_, i) =>
      launch("rearm", factsOf(unread(i + 1)), NOT_SETTLED, 200 - i * 60, {}),
    );
    const [pr] = settleRepeatedNotSettled(
      [unread(NOT_SETTLED_REARMS + 1)],
      records,
    );
    expect(pr?.class).toBe("needs-person");
  });

  it("read the pull request's head beside a NOT_SETTLED stop", () => {
    const ledger = {
      driver: { state: "stopped", exit: NOT_SETTLED },
    } as unknown as Ledger;
    expect(
      stopEvidence(ledger, { head: HEAD, mergeable: "MERGEABLE" }, false),
    ).toMatchObject({ headSha: HEAD });
  });
});

/** PR #7's silent ledger, at generation 4, whose driver started `started`. */
function silent(heartbeat = "beat 4"): DrivenPr {
  return {
    number: 7,
    url: "https://example.test/pull/7",
    title: "t",
    head: "feature/7",
    class: "silent",
    why: "heartbeat 90 min old, past the 30-min lease window",
    running: true,
    evidence: {
      generation: 4,
      exit: null,
      heartbeat,
      started: minutesAgo(500),
      driverGone: true,
    },
  };
}

/** The re-arm of this host that started the silent driver. */
function owner(): ReadRecord {
  return launch(
    "rearm",
    "generation 3, exit 4, heartbeat beat 3",
    0,
    400,
    {},
    110,
  );
}

function takeovers(n: number, code = DRIVE_EXIT.INDETERMINATE): ReadRecord[] {
  return Array.from({ length: n }, (_, i) =>
    launch("takeover", factsOf(silent()), code, 120 - i * 40, {
      replaces: owner().record.id,
    }),
  );
}

describe("takeovers of this host's silent driver that keep failing on one set of ledger facts", () => {
  it("are takeovers of the driver's own launch record", () => {
    expect(driveHold(silent(), [owner()]).kind).toBe("takeover");
  });

  it("back off after the first", () => {
    const records = [owner(), ...takeovers(1)];
    const [pr] = settleOwnDrives([silent()], records, new Map(), "h");
    expect(pr?.class).toBe("silent");
    expect(pr?.evidence.failedTakeovers).toBe(1);
    expect(pr?.retryAfter).toBeDefined();
  });

  it("raises one need when a takeover's doctor read fails, with or without a launch owning the driver", () => {
    const [takeover] = takeovers(1);
    if (takeover?.state.kind !== "ended")
      throw new Error("expected an ended takeover");
    takeover.state.exit.context = `drive.ts: status probe stopped: ${JSON.stringify(
      {
        code: DRIVE_EXIT.INDETERMINATE,
        state: "TAKEOVER_DOCTOR_READ_FAILED",
        reason: "could not read drives.ts --doctor for PR #7",
        failure: "read",
      },
    )}\n`;
    for (const records of [[owner(), takeover], [takeover]]) {
      const [pr] = settleOwnDrives([silent()], records, new Map(), "h");
      expect(pr).toMatchObject({
        class: "needs-person",
        evidence: {
          takeoverExit: DRIVE_EXIT.INDETERMINATE,
          probeState: "TAKEOVER_DOCTOR_READ_FAILED",
          probeFailure: "read",
        },
      });
      expect(stoppingLaunch(pr as DrivenPr, records)).toBe(takeover);
      expect(pr?.why).toContain("could not read drives.ts --doctor");
      expect(pr?.retryAfter).toBeUndefined();
      expect(driveHold(pr as DrivenPr, records).kind).toBe("none");
    }
  });

  it("are a person's at the cap, notified once for the ledger facts, with no further takeover", () => {
    const records = [owner(), ...takeovers(FAILED_TAKEOVERS)];
    const [pr] = settleOwnDrives([silent()], records, new Map(), "h");
    expect(pr?.class).toBe("needs-person");
    expect(pr?.evidence.takeoverExit).toBe(DRIVE_EXIT.INDETERMINATE);
    expect(pr?.evidence.settled).toBe(true);
    expect(driveHold(pr as DrivenPr, records).kind).toBe("none");
    const notice = stopNotice("o/a", pr as DrivenPr);
    expect(notice.key).toContain("takeovers failed");
    expect(notice.key).toBe(
      stopNotice("o/a", { ...(pr as DrivenPr), why: "read again" }).key,
    );
  });

  it("start again once the ledger moves", () => {
    const records = [owner(), ...takeovers(FAILED_TAKEOVERS)];
    const [pr] = settleFailedTakeovers([silent("beat 5")], records);
    expect(pr?.class).toBe("silent");
    expect(pr?.retryAfter).toBeUndefined();
  });

  it("leave a refusal of a second driver to its own rule", () => {
    const records = [
      owner(),
      ...takeovers(FAILED_TAKEOVERS, DRIVE_EXIT.SINGLE_INSTANCE_LOCK),
    ];
    const [pr] = settleFailedTakeovers([silent()], records);
    expect(pr?.class).toBe("silent");
    expect(pr?.evidence.failedTakeovers).toBeUndefined();
  });
});

describe("what starts the count again or still counts", () => {
  it("a re-arm a person's rearm request made starts the count again", () => {
    const records = Array.from({ length: NOT_SETTLED_REARMS }, (_, i) =>
      notSettledRearm(i + 1, 200 - i * 60),
    );
    const asked = records.at(-1) as ReadRecord;
    asked.record.rearmRequestId = 42;
    const [pr] = settleRepeatedNotSettled(
      [notSettled(NOT_SETTLED_REARMS + 1)],
      records,
    );
    expect(pr?.class).toBe("re-armable");
    expect(pr?.retryAfter).toBeUndefined();
  });

  it("a takeover killed by a signal counts as failed", () => {
    const killed = takeovers(FAILED_TAKEOVERS).map((r) => ({
      ...r,
      state: {
        ...r.state,
        exit: { at: minutesAgo(1), code: null, signal: "SIGKILL" },
      },
    })) as ReadRecord[];
    const [pr] = settleFailedTakeovers([silent()], [owner(), ...killed]);
    expect(pr?.class).toBe("needs-person");
    expect(pr?.evidence.takeoverExit).toBe("SIGKILL");
  });

  it("an end time that does not read backs off from the launch, not the epoch", () => {
    const run = notSettledRearm(1, 5);
    const unread = {
      ...run,
      state: {
        ...run.state,
        exit: { at: "not a time", code: NOT_SETTLED, signal: null },
      },
    } as ReadRecord;
    const [pr] = settleRepeatedNotSettled([notSettled(2)], [unread]);
    expect(retryWaiting(pr as DrivenPr, currentMs())).not.toBeNull();
  });

  it("a running launch that started the driver does not hide the capped takeovers from a person", () => {
    const started = owner();
    const alive = {
      ...started,
      state: { kind: "alive", process: claim(started.record.createdAt) },
    } as ReadRecord;
    const records = [alive, ...takeovers(FAILED_TAKEOVERS)];
    const [pr] = settleOwnDrives([silent()], records, new Map(), "h");
    expect(pr?.class).toBe("needs-person");
    expect(driveHold(pr as DrivenPr, records).kind).toBe("none");
  });
});

describe("launch record retention", () => {
  it("keeps a drive's run of failed ends, up to the highest cap the machine file takes", () => {
    const records = [
      notSettledRearm(1, 1000),
      ...Array.from({ length: NOT_SETTLED_ENDS_KEPT + 1 }, (_, i) =>
        notSettledRearm(i + 2, 900 - i * 60),
      ),
    ];
    const kept = latestRepeatedEnds(records);
    expect(kept.size).toBe(Math.max(NOT_SETTLED_ENDS_KEPT, FAILED_TAKEOVERS));
    expect(kept.has(records.at(-1)?.record.id ?? "")).toBe(true);
    expect(kept.has(records[0]?.record.id ?? "")).toBe(false);
  });

  it("keeps the full cap of exits attributed to a head across pruning", () => {
    const known = Array.from({ length: NOT_SETTLED_ENDS_KEPT }, (_, index) =>
      notSettledRearm(index + 1, (NOT_SETTLED_ENDS_KEPT - index) * 10),
    );
    const records = known;
    const kept = latestRepeatedEnds(records);
    const pruned = records.filter((r) => kept.has(r.record.id));
    const [stillCapped] = settleRepeatedNotSettled(
      [notSettled(NOT_SETTLED_ENDS_KEPT + 2)],
      pruned,
      { backoffMs: 15 * 60_000, notifyAfter: NOT_SETTLED_ENDS_KEPT },
    );
    expect(stillCapped?.class).toBe("needs-person");
    expect(stillCapped?.evidence.notSettledRearms).toBe(NOT_SETTLED_ENDS_KEPT);
  });

  it("keeps the owner record that started the driver beside its failed takeovers", () => {
    const own = owner();
    const run = takeovers(FAILED_TAKEOVERS);
    const kept = latestRepeatedEnds([own, ...run]);
    expect(kept.has(own.record.id)).toBe(true);
  });

  it("keeps nothing past a launch that ended cleanly", () => {
    const records = [notSettledRearm(1, 300), launch("rearm", "f", 0, 0)];
    expect(latestRepeatedEnds(records).size).toBe(0);
  });
});
