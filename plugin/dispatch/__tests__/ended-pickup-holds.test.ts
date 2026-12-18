/**
 * What an ended pickup record still holds: a batch pass that claimed some of
 * its members holds only those, whatever its result, so the members it never
 * claimed are wanted again; an item an ended record holds with no rule to
 * release it is a framed need; and a slot of an epic's width is never given
 * to a child an ended record keeps from starting.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  endedPassOver,
  pickupHold,
  recordsWanted,
  releaseEnded,
} from "../lib/actions/pickup-hold.ts";
import { releaseRecord } from "../lib/station-ports.ts";
import {
  type LaunchRecord,
  readEnded,
  type ReadRecord,
  recordExit,
  writeRecord,
} from "../lib/launches.ts";
import { leftBehindWorkspaces } from "../lib/actions/pickup-hold.ts";
import { planPickups } from "../lib/plan-pickups.ts";
import { stationDecision } from "../lib/line-station.ts";
import {
  ambiguousClaimReason,
  unnotedClaimReason,
} from "../../shared/pickup-refusal.ts";
import type { Workspace } from "../lib/runtime/port.ts";
import { closeStateDb } from "../lib/state.ts";
import type { DispatchSection, WantedItem } from "../lib/types.ts";

const SLUG = "example-org/example-repo";
it("names a validation wait when a pickup ended without moving its item", () => {
  const launch = endedBatch(["#7"], "failed", []);
  launch.record.testLockWait = {
    pid: 12,
    workspace: "/work/w",
    since: "2026-11-12T17:00:00.000Z",
    observedAt: "2026-11-12T17:21:00.000Z",
    waiting: true,
  };
  const result = plan(["#7"], [launch]);
  expect(
    result.actions.find((a) => a.cause === "pickup-ended")?.reason,
  ).toContain("last seen waiting for the test lock for 21m");
});
it("keeps a structured start-state refusal quiet without recommending release", () => {
  const launch = endedBatch(["#7"], "failed", []);
  const reason =
    "#7 is in Backlog (backlog); do_item.claim_from lets work start only from todo (Todo)";
  const at = "2026-11-12T16:40:00.000Z";
  launch.refusal = { reason, updatedAt: at };
  const result = plan(["#7"], [launch]);
  expect(result.actions).toEqual([]);
  expect(result.quiet).toContainEqual(
    expect.objectContaining({
      target: "#7",
      class: "pickup-refused",
      why: expect.stringContaining(reason),
    }),
  );
  expect(pickupHold("#7", [launch], undefined, NOW, "alex", "Todo").kind).toBe(
    "none",
  );
});

it("does not infer a start-state refusal from a closing report", () => {
  const launch = endedBatch(["#7"], "failed", []);
  launch.report = {
    by: "agent",
    at: "2026-11-12T16:40:00.000Z",
    report: {
      schema: "closing-report/v1",
      concluded:
        "#7 is in Backlog (backlog); do_item.claim_from lets work start only from todo (Todo)",
      cause: "refused",
      suggested_next: { owner: "none", step: "Wait for a state change." },
      evidence: ["item:#7"],
    },
  };
  expect(
    pickupHold("#7", [launch], undefined, NOW, "alex", "Backlog").kind,
  ).toBe("ended");
});
const NOW = Date.parse("2026-11-14T12:00:00Z");

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) {
    closeStateDb(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-ended-holds-"));
  roots.push(dir);
  return dir;
}

/** An ended pickup of `members` (a batch when there are several) that recorded `result` and claimed `claimed`. */
function endedBatch(
  members: string[],
  result: "done" | "failed" | null,
  claimed: string[],
): ReadRecord {
  const record = {
    id: "2026-11-12T16-40-41-000Z-batch",
    account: "a",
    action: "pickup",
    repo: SLUG,
    item: members[0],
    pr: null,
    workspace: null,
    ...(members.length === 1
      ? {}
      : { batchItems: members.map((key) => ({ key })) }),
    createdAt: "2026-11-12T16:40:41.000Z",
    released: false,
    ...(claimed.length === 0 ? {} : { claimedItems: claimed }),
  } as unknown as LaunchRecord;
  return {
    record,
    state: {
      kind: "ended",
      exit: { at: "2026-11-12T17:22:00Z", code: 0, signal: null },
      process: null,
    },
    result,
  };
}

function wanted(key: string): WantedItem {
  return {
    key,
    title: `task ${key}`,
    url: null,
    state: "Backlog",
    assignee: "alex",
    assignedBy: "writer",
  };
}

/** One tick's pickup plan over `pickups`. */
function plan(
  pickups: string[],
  launches: ReadRecord[],
  workspaces: Workspace[] = [],
  claimed: string[] = [],
) {
  return planPickups({
    slug: SLUG,
    section: { stalledAfterMs: 3_600_000 } as DispatchSection,
    pickups: pickups.map(wanted),
    claimed: claimed.map((key) => ({ ...wanted(key), state: "In Progress" })),
    sessions: { ok: true, source: "test", workspaces },
    launches,
    idleSince: new Map(),
    nowMs: NOW,
  });
}

/** One tick's release, as the tick runs it after its plan, with `claimed` in progress. */
function release(
  records: ReadRecord[],
  pickups: string[],
  claimed: string[],
  dir: string,
) {
  releaseEnded(
    records,
    SLUG,
    recordsWanted(
      pickups.map((key) => ({ key })),
      [],
      records,
    ),
    new Set(claimed),
    new Set(pickups),
    dir,
  );
}

describe("a batch pickup that ended after claiming one member", () => {
  for (const result of ["done", "failed"] as const) {
    it(`leaves the members it never claimed wanted on the next tick when it recorded ${result}`, () => {
      const dir = root();
      const records = [endedBatch(["#923", "#924", "#925"], result, ["#923"])];
      const first = plan(["#924", "#925"], records);
      expect(
        first.actions.filter((a) => a.stage === "pickup").map((a) => a.target),
      ).toEqual(["#924", "#925"]);
      expect(first.actions.some((a) => a.stage === "notify")).toBe(false);
      // The claimed member is still in progress.
      release(records, ["#924", "#925"], ["#923"], dir);
      expect(records[0]?.record.releasedItems).toEqual(["#924", "#925"]);
      expect(records[0]?.record.released).toBe(false);
      // The claimed member keeps today's rule: its record still holds it.
      expect(pickupHold("#923", records).kind).toBe("ended");
      const next = plan(["#924", "#925"], records);
      expect(
        next.actions.filter((a) => a.stage === "pickup").map((a) => a.target),
      ).toEqual(["#924", "#925"]);
    });
  }

  for (const result of ["done", "failed"] as const) {
    it(`wants the anchor it left out for its own pickup when it recorded ${result}`, () => {
      const dir = root();
      const records = [
        endedBatch(["#464", "#713", "#715"], result, ["#713", "#715"]),
      ];
      const next = plan(["#464"], records);
      expect(
        next.actions.filter((a) => a.stage === "pickup").map((a) => a.target),
      ).toEqual(["#464"]);
      expect(next.actions.some((a) => a.stage === "notify")).toBe(false);
      release(records, ["#464"], ["#713", "#715"], dir);
      expect(records[0]?.record.releasedItems).toEqual(["#464"]);
    });
  }

  it("does not read the batch's workspace, still joined to the anchor it left out, as the anchor's session", () => {
    const records = [
      endedBatch(["#464", "#713", "#715"], "done", ["#713", "#715"]),
    ];
    const [read] = records;
    if (read !== undefined)
      read.record.workspace = { id: "w1", path: "/tree/batch" };
    const drive = {
      id: "w1",
      path: "/tree/batch",
      items: ["#464"],
      agents: [{ id: "a1", state: "working" }],
    } as unknown as Workspace;
    const next = plan(["#464"], records, [drive]);
    expect(
      next.actions.filter((a) => a.stage === "pickup").map((a) => a.target),
    ).toEqual(["#464"]);
    expect(next.running).toEqual([]);
  });

  it("gives the workspace back to the anchor once its own pickup ran there", () => {
    const [batch] = [endedBatch(["#464", "#713"], "done", ["#713"])];
    const [own] = [endedBatch(["#464"], "done", [])];
    if (batch === undefined || own === undefined) throw new Error("no record");
    batch.record.workspace = { id: "w1", path: "/tree/batch" };
    expect([...leftBehindWorkspaces("#464", [batch])]).toEqual(["/tree/batch"]);
    own.record.id = "2026-11-12T18-00-00-000Z-own";
    own.record.createdAt = "2026-11-12T18:00:00.000Z";
    own.record.workspace = { id: "w1", path: "/tree/batch" };
    expect([...leftBehindWorkspaces("#464", [batch, own])]).toEqual([]);
  });

  function questionedBatch(question: string): ReadRecord {
    const read = endedBatch(["#923", "#924", "#925"], "failed", ["#923"]);
    if (read.state.kind === "ended")
      read.state.exit.said = `Question: ${question}\n`;
    return read;
  }

  /** The record as a tick stores it, with its exit written, so the station reads it back. */
  function persist(read: ReadRecord, dir: string): void {
    Object.assign(read.record, {
      version: 1,
      id: "20261112T164041Z-aaaaaaaa",
      token: "t",
      repoPath: "/work/example-repo",
      configDir: "/home/example/.claude",
      facts: "f",
      vendor: "claude",
      wallBackoffMs: 0,
      replaces: null,
      attempts: [],
      batchItems: read.record.batchItems?.map((i) => ({
        ...i,
        person: "writer",
      })),
    });
    writeRecord(read.record, dir);
    if (read.state.kind === "ended")
      recordExit(read.record.id, read.state.exit, dir);
  }

  function releasePersistedMember(
    read: ReadRecord,
    dir: string,
    key: string,
  ): void {
    const inputs = {
      repo: { slug: SLUG },
      root: dir,
    } as unknown as Parameters<typeof releaseRecord>[0];
    expect(releaseRecord(inputs, key, read.record.id)).toBeNull();
  }

  function questionTargets(keys: string[], records: ReadRecord[]): string[] {
    return plan(keys, records)
      .actions.filter((a) => a.cause === "pickup-question")
      .map((a) => a.target);
  }

  it("shows a batch question only on the member it names", () => {
    const read = questionedBatch("Should #924 follow the shared approach?");
    expect(questionTargets(["#923", "#924", "#925"], [read])).toEqual(["#924"]);
  });

  it("uses the report's affected member when it supersedes the trailing question", () => {
    const read = questionedBatch("Should #923 change its scope?");
    read.report = {
      at: "2026-11-12T17:23:00.000Z",
      by: "agent",
      report: {
        schema: "closing-report/v1",
        concluded: "A scope decision remains.",
        question: "Should #924 change its scope?",
        suggested_next: {
          step: "Decide the scope.",
          owner: "person",
          act: "Decide",
        },
      },
    };
    expect(questionTargets(["#923", "#924", "#925"], [read])).toEqual(["#924"]);
  });

  it("keeps an unwritten preserved decision on its named batch member", () => {
    const read = questionedBatch("Should #923 change its scope?");
    read.result = null;
    expect(read.result).toBeNull();
    read.unwritten = "2026-11-12T17:22:00.000Z";
    read.report = {
      at: "2026-11-12T17:23:00.000Z",
      by: "agent",
      report: {
        schema: "closing-report/v1",
        concluded: "A scope decision remains.",
        question: "Should #924 change its scope?",
        decision: {
          call: { question: "Should #924 change its scope?" },
        } as never,
        suggested_next: {
          step: "Decide the scope.",
          owner: "person",
          act: "Decide",
        },
      },
    };
    expect(questionTargets(["#923", "#924", "#925"], [read])).toEqual(["#924"]);
  });

  it("shows an unnamed batch question once on its anchor", () => {
    const read = questionedBatch(
      "Should the batch follow the shared approach?",
    );
    expect(questionTargets(["#925", "#924", "#923"], [read])).toEqual(["#923"]);
    read.record.releasedItems = ["#923"];
    expect(questionTargets(["#925", "#924", "#923"], [read])).toEqual([]);
  });

  it("does not move an old question to siblings when its owner parks on its own", () => {
    const batch = questionedBatch("Should #924 follow the shared approach?");
    const own = endedBatch(["#924"], "failed", ["#924"]);
    own.record.id = "2026-11-13T16-40-41-000Z-own";
    own.record.createdAt = "2026-11-13T16:40:41.000Z";
    if (own.state.kind === "ended")
      own.state.exit.said = "Question: Should this item change its scope?\n";
    expect(questionTargets(["#923", "#925"], [batch])).toEqual([]);
    const next = plan(["#923", "#924", "#925"], [batch, own]);
    expect(next.actions.filter((a) => a.cause === "pickup-question")).toEqual([
      expect.objectContaining({
        target: "#924",
        evidence: expect.objectContaining({
          record: own.record.id,
        }),
      }),
    ]);
    own.record.released = true;
    const claimed = plan(["#923", "#925"], [batch, own], [], ["#924"]);
    expect(
      claimed.actions.filter((a) => a.cause === "pickup-question"),
    ).toEqual([]);
  });

  it("releases the members a question does not name, with no need for them", () => {
    const dir = root();
    const read = questionedBatch("Should #924 change its scope?");
    const next = plan(["#924", "#925"], [read]);
    expect(
      next.actions.filter((a) => a.stage === "pickup").map((a) => a.target),
    ).toEqual(["#925"]);
    expect(next.actions.filter((a) => a.cause === "pickup-ended")).toEqual([]);
    expect(
      next.actions.filter((a) => a.cause === "pickup-question"),
    ).toMatchObject([{ target: "#924" }]);
    release([read], ["#924", "#925"], ["#923"], dir);
    expect(read.record.releasedItems).toEqual(["#925"]);
    expect(pickupHold("#924", [read]).kind).toBe("ended");
  });

  it("releases the members a question does not name when the pass claimed none", () => {
    const dir = root();
    const read = endedBatch(["#923", "#924", "#925"], "failed", []);
    if (read.state.kind === "ended")
      read.state.exit.said = "Question: Should #923 and #99 change scope?\n";
    const next = plan(["#923", "#924", "#925"], [read]);
    expect(
      next.actions.filter((a) => a.stage === "pickup").map((a) => a.target),
    ).toEqual(["#924", "#925"]);
    expect(next.actions.filter((a) => a.cause === "pickup-ended")).toEqual([]);
    release([read], ["#923", "#924", "#925"], [], dir);
    expect(read.record.releasedItems).toEqual(["#924", "#925"]);
  });

  it("releases the members the claimed member's question does not name", () => {
    const dir = root();
    const read = questionedBatch("Should #923 change its scope?");
    const next = plan(["#924", "#925"], [read], [], ["#923"]);
    expect(
      next.actions.filter((a) => a.stage === "pickup").map((a) => a.target),
    ).toEqual(["#924", "#925"]);
    expect(next.actions.filter((a) => a.cause === "pickup-ended")).toEqual([]);
    release([read], ["#924", "#925"], ["#923"], dir);
    expect(read.record.releasedItems).toEqual(["#924", "#925"]);
  });

  it("keeps every member held when the batch stopped on a host fault", () => {
    const dir = root();
    const read = questionedBatch("No space left on device for #924");
    read.record.claimedItems = ["#923", "#924", "#925"];
    release([read], ["#924"], ["#923", "#925"], dir);
    expect(read.record.releasedItems ?? []).toEqual(["#924"]);
    expect(read.record.released).toBe(false);
  });

  it("raises a host-fault question once on the batch anchor", () => {
    const read = questionedBatch("No space left on device for #924");
    const next = plan([], [read], [], ["#923", "#924", "#925"]);
    expect(
      next.actions.filter((a) => a.cause === "pickup-question"),
    ).toMatchObject([{ target: "#923" }]);
    expect(
      next.quiet.filter((q) => q.why.includes("waits on the question")),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ target: "#924" }),
        expect.objectContaining({ target: "#925" }),
      ]),
    );
  });

  it("keeps every member of a legacy record that only knows a claim was seen, whatever the question names", () => {
    const read = questionedBatch("Should #924 change its scope?");
    delete (read.record as { claimedItems?: string[] }).claimedItems;
    (read.record as { claimedSeen?: boolean }).claimedSeen = true;
    expect(pickupHold("#925", [read]).kind).toBe("ended");
  });

  it("shows a whole-batch question on a claimed anchor, so its siblings have a need to wait on", () => {
    const read = questionedBatch(
      "Should the batch follow the shared approach?",
    );
    const next = plan(["#924", "#925"], [read], [], ["#923"]);
    expect(
      next.actions.filter((a) => a.cause === "pickup-question"),
    ).toMatchObject([{ target: "#923" }]);
  });

  it("holds the siblings of a whole-batch question as one need on its anchor, no need of their own", () => {
    const read = questionedBatch(
      "Should the batch follow the shared approach?",
    );
    const next = plan(["#924", "#925"], [read]);
    expect(next.actions).toEqual([]);
    expect(next.quiet.map((q) => [q.target, q.class])).toEqual([
      ["#924", "pickup-ended"],
      ["#925", "pickup-ended"],
    ]);
    expect(next.quiet[0]?.why).toContain("asked on #923");
    expect(pickupHold("#924", [read]).kind).toBe("ended");
  });

  it("settles every unclaimed member when the whole-batch question is answered", async () => {
    const dir = root();
    const read = questionedBatch(
      "Should the batch follow the shared approach?",
    );
    persist(read, dir);
    releasePersistedMember(read, dir, "#923");
    const after = readEnded(read.record.id, dir);
    expect(after?.record.releasedItems).toEqual(["#923", "#924", "#925"]);
    expect(after?.record.released).toBe(true);
  });

  it("frees the siblings of a whole-batch question once its anchor is released on its own", () => {
    const dir = root();
    const read = questionedBatch(
      "Should the batch follow the shared approach?",
    );
    // The claimed anchor goes back to the queue, which releases its record alone.
    release([read], ["#923", "#924", "#925"], [], dir);
    expect(read.record.releasedItems).toContain("#923");
    release([read], ["#924", "#925"], [], dir);
    expect(read.record.released).toBe(true);
    const next = plan(["#924", "#925"], [read]);
    expect(
      next.actions.filter((a) => a.stage === "pickup").map((a) => a.target),
    ).toEqual(["#924", "#925"]);
    expect(next.quiet).toEqual([]);
  });

  it("quiets a claimed sibling only when its claimed anchor raised the whole-batch question", () => {
    const read = questionedBatch(
      "Should the batch follow the shared approach?",
    );
    const next = plan([], [read], [], ["#923", "#924"]);
    expect(
      next.actions.filter((a) => a.cause === "pickup-question"),
    ).toMatchObject([{ target: "#923" }]);
    expect(
      next.quiet.filter((q) => q.why.includes("waits on the question")),
    ).toMatchObject([{ target: "#924" }]);
  });

  it("plans a claimed sibling as any claimed item once the anchor of a whole-batch question is released", () => {
    const dir = root();
    const read = questionedBatch(
      "Should the batch follow the shared approach?",
    );
    release([read], ["#923", "#924", "#925"], [], dir);
    expect(read.record.releasedItems).toContain("#923");
    const next = plan([], [read], [], ["#924"]);
    expect(
      next.quiet.filter((q) => q.why.includes("waits on the question")),
    ).toEqual([]);
  });

  it("keeps a whole-batch question's anchor when a claimed sibling is released", () => {
    const dir = root();
    const read = endedBatch(["#923", "#924", "#925"], "failed", ["#924"]);
    if (read.state.kind === "ended")
      read.state.exit.said =
        "Question: Should the batch follow the shared approach?\n";
    persist(read, dir);
    releasePersistedMember(read, dir, "#924");
    expect(readEnded(read.record.id, dir)?.record.releasedItems).toEqual([
      "#924",
    ]);
  });

  it("can release only the settled member without releasing named siblings", () => {
    const dir = root();
    const read = questionedBatch("Should #924 change its scope?");
    read.record.claimedItems = ["#923", "#924", "#925"];
    persist(read, dir);
    const inputs = {
      repo: { slug: SLUG },
      root: dir,
    } as unknown as Parameters<typeof releaseRecord>[0];

    expect(
      releaseRecord(inputs, "#924", read.record.id, false, false),
    ).toBeNull();
    expect(readEnded(read.record.id, dir)?.record.releasedItems).toEqual([
      "#924",
    ]);
  });

  it("holds claimed siblings quietly until the named member's question is answered", () => {
    const dir = root();
    const members = ["#923", "#924", "#925"];
    const read = questionedBatch("Should #924 change its scope?");
    read.record.claimedItems = members;

    const next = plan([], [read], [], members);
    expect(next.actions.map((a) => [a.target, a.cause])).toEqual([
      ["#924", "pickup-question"],
    ]);
    expect(next.quiet.map((q) => q.target)).toEqual(["#923", "#925"]);
    expect(next.quiet.every((q) => q.why.includes("asked on #924"))).toBe(true);
    expect(pickupHold("#923", [read]).kind).toBe("ended");
    expect(pickupHold("#925", [read]).kind).toBe("ended");

    persist(read, dir);
    releasePersistedMember(read, dir, "#924");
    const after = readEnded(read.record.id, dir);
    expect(after?.record.released).toBe(true);
  });

  it("releases the claimed siblings on the tick that releases the named member", () => {
    const dir = root();
    const read = questionedBatch("Should #924 change its scope?");
    read.record.claimedItems = ["#923", "#924", "#925"];

    release([read], ["#924"], ["#923", "#925"], dir);

    expect(read.record.released).toBe(true);
    expect(pickupHold("#923", [read]).kind).toBe("none");
    expect(pickupHold("#925", [read]).kind).toBe("none");
  });

  it("keeps the other named member and claimed sibling until the last named member is released", () => {
    const dir = root();
    const read = questionedBatch("Should #924 and #925 change their scope?");
    persist(read, dir);
    releasePersistedMember(read, dir, "#924");
    expect(readEnded(read.record.id, dir)?.record.releasedItems).toEqual([
      "#924",
    ]);
    releasePersistedMember(read, dir, "#925");
    expect(readEnded(read.record.id, dir)?.record.released).toBe(true);
  });

  it("does not recognize an HTML entity as a GitHub member key", () => {
    const read = questionedBatch("Should &#924; follow the shared approach?");
    expect(questionTargets(["#923", "#924", "#925"], [read])).toEqual(["#923"]);
  });

  it("keeps every member of a batch that claimed none, each a need for a person", () => {
    const records = [endedBatch(["#1043", "#1047"], "failed", [])];
    const next = plan(["#1043", "#1047"], records);
    expect(next.actions.filter((a) => a.stage === "pickup")).toEqual([]);
    expect(
      next.actions
        .filter((a) => a.cause === "pickup-ended")
        .map((a) => a.target),
    ).toEqual(["#1043", "#1047"]);
  });
});

describe("an item an ended pickup record holds", () => {
  it("raises one framed need naming the record, with the same notice key each tick", () => {
    const records = [endedBatch(["#493"], null, [])];
    const needs = [plan(["#493"], records), plan(["#493"], records)].map((p) =>
      p.actions.filter((a) => a.cause === "pickup-ended"),
    );
    for (const need of needs) expect(need).toHaveLength(1);
    expect(needs[0]?.[0]).toMatchObject({
      stage: "notify",
      target: "#493",
      evidence: {
        record: "2026-11-12T16-40-41-000Z-batch",
        stage: "pickup",
        ended: "its session exited, failed (no result recorded)",
      },
    });
    expect(needs[1]?.[0]?.notice?.key).toBe(needs[0]?.[0]?.notice?.key);
    expect(plan(["#493"], records).quiet).toEqual([]);
  });
});

describe("an epic's slot", () => {
  it("is passed over for a child an ended record holds, never for one free to start", () => {
    const records = [endedBatch(["#493"], null, [])];
    const passOver = endedPassOver(records, SLUG, NOW);
    expect(passOver({ identifier: "#493" })).toContain(
      "launch record 2026-11-12T16-40-41-000Z-batch ended",
    );
    expect(passOver({ identifier: "#373" })).toBeNull();
    // Another repository's record of the same key holds nothing here.
    expect(
      endedPassOver(records, "example-org/other", NOW)({ identifier: "#493" }),
    ).toBeNull();
  });
});

describe("why an ended pickup record holds its item", () => {
  const launch = () => endedBatch(["#7"], "done", []);

  it("names the unreleased record and never says an unassigned item stayed assigned", () => {
    const records = [launch()];
    const result = planPickups({
      slug: SLUG,
      section: { stalledAfterMs: 3_600_000 } as DispatchSection,
      pickups: [{ ...wanted("#7"), pooled: true, assignee: "factory" }],
      claimed: [],
      sessions: { ok: true, source: "test", workspaces: [] },
      launches: records,
      idleSince: new Map(),
      nowMs: NOW,
    });
    const reason =
      result.actions.find((a) => a.cause === "pickup-ended")?.reason ?? "";
    expect(reason).toContain(
      `launch record ${records[0]?.record.id} ended (its session exited, done) and has not been released`,
    );
    expect(reason).not.toContain("assigned");
    const hold = pickupHold("#7", records, undefined, NOW);
    expect(hold.kind === "ended" ? hold.why : "").not.toContain("assigned");
  });

  it("names the record and the assignee for an item still assigned", () => {
    const records = [launch()];
    const reason =
      plan(["#7"], records).actions.find((a) => a.cause === "pickup-ended")
        ?.reason ?? "";
    expect(reason).toContain("has not been released");
    expect(reason).toContain("still assigned to alex");
  });
});

describe("why an ended pickup record holds an item its claim would assign", () => {
  const reasonFor = (item: WantedItem) => {
    const records = [endedBatch([item.key], "done", [])];
    const result = planPickups({
      slug: SLUG,
      section: { stalledAfterMs: 3_600_000 } as DispatchSection,
      pickups: [item],
      claimed: [],
      sessions: { ok: true, source: "test", workspaces: [] },
      launches: records,
      idleSince: new Map(),
      nowMs: NOW,
    });
    return result.actions.find((a) => a.cause === "pickup-ended")?.reason ?? "";
  };

  it("never says an epic's inherited child or a pulled blocker stayed assigned", () => {
    for (const extra of [
      { factoryAncestor: "#1" },
      { ancestorEpic: "#1", servedPerson: "alex" },
      { blockingFor: "#2" },
    ]) {
      const reason = reasonFor({ ...wanted("#7"), ...extra });
      expect(reason).toContain("has not been released");
      expect(reason).not.toContain("assigned");
    }
  });

  it("takes the assignment from the tracker's read where the plan has one", () => {
    const queueIssue = (assignee: { id: string; name: string } | null) =>
      ({ identifier: "#7", assignee }) as unknown as NonNullable<
        WantedItem["queueIssue"]
      >;
    expect(
      reasonFor({ ...wanted("#7"), queueIssue: queueIssue(null) }),
    ).not.toContain("assigned");
    expect(
      reasonFor({
        ...wanted("#7"),
        queueIssue: queueIssue({ id: "u1", name: "Dana Lee" }),
      }),
    ).toContain("still assigned to Dana Lee");
  });
});

it("offers Release when a served claim landed without its launch note", () => {
  const launch = endedBatch(["#7"], "failed", []);
  launch.record.servedPerson = "alex@example.test";
  const updatedAt = "2026-11-12T16:42:00.000Z";
  launch.refusal = {
    reason: "#7 is no longer open and not started",
    updatedAt,
  };
  const input = {
    slug: SLUG,
    section: { stalledAfterMs: 3_600_000 } as DispatchSection,
    pickups: [],
    claimed: [
      {
        key: "#7",
        title: "task #7",
        state: "In Progress",
        served: true as const,
        servedAssignee: "Alex",
        soleServedIdentity: "Alex@example.test",
        updatedAt,
      },
    ],
    sessions: { ok: true as const, source: "test", workspaces: [] },
    launches: [launch],
    idleSince: new Map(),
    nowMs: NOW,
    prOpen: {
      prs: [],
      prOpen: () => "PR Open",
      owner: true,
      pickup: true,
      links: () => false,
    },
  };
  const need = planPickups(input).actions[0];
  expect(need).toBeUndefined();
  const noteFailure = `${unnotedClaimReason(launch.record.id, "#7")} SQLite is unavailable`;
  launch.refusal = { reason: noteFailure, updatedAt };
  const notedNeed = planPickups(input).actions[0];
  expect(notedNeed?.reason).toContain("tracker claim landed");
  if (notedNeed?.cause !== "pickup-ended")
    throw new Error("expected a pickup-ended need");
  const card = stationDecision(
    { ...notedNeed, cause: notedNeed.cause },
    {
      slug: SLUG,
      itemsOnForge: true,
      carriedBy: () => [],
    },
  );
  expect(card?.decision?.call.recommended).toBe("release");
  expect(card?.decision?.alreadyDone).toContain("claim landed");
  expect(planPickups(input).actions[0]?.evidence.unrecordedClaimAt).toBe(
    updatedAt,
  );

  launch.refusal = {
    reason: `${ambiguousClaimReason(launch.record.id, "#7")} after a lost response`,
    updatedAt,
  };
  const ambiguousNeed = planPickups(input).actions[0];
  if (ambiguousNeed?.cause !== "pickup-question")
    throw new Error("expected an ambiguous-claim pickup question");
  expect([
    ambiguousNeed.reason,
    ambiguousNeed.evidence.unrecordedClaimAt,
  ]).toEqual([expect.stringContaining("may have landed"), updatedAt]);
  const ambiguousCard = stationDecision(
    { ...ambiguousNeed, cause: ambiguousNeed.cause },
    {
      slug: SLUG,
      itemsOnForge: true,
      carriedBy: () => [],
    },
  );
  expect(ambiguousCard?.decision?.call.recommended).toBe("hold");
  expect(ambiguousCard?.decision?.alreadyDone).not.toContain("claim landed");

  launch.refusal = { reason: noteFailure, updatedAt };

  for (const claimMarker of ["found", "unread"] as const) {
    const [item] = input.claimed;
    if (item === undefined) throw new Error("missing claimed fixture");
    expect(
      planPickups({ ...input, claimed: [{ ...item, claimMarker }] }).actions,
    ).toEqual([]);
  }

  delete launch.refusal;
  launch.report = {
    by: "agent",
    at: "2026-11-12T16:43:00.000Z",
    report: {
      schema: "closing-report/v1",
      concluded:
        "The first tracker request timed out. The claim retry refused it as already started.",
      cause: "refused",
      suggested_next: { owner: "none", step: "Wait for a state change." },
      evidence: ["item:#7"],
    },
  };
  expect(planPickups(input).actions).toEqual([]);

  for (const change of [
    { soleServedIdentity: "" },
    { soleServedIdentity: "someone-else" },
    { updatedAt: "2026-11-12T17:00:00.000Z" },
  ]) {
    const [item] = input.claimed;
    if (item === undefined) throw new Error("missing claimed fixture");
    expect(
      planPickups({ ...input, claimed: [{ ...item, ...change }] }).actions,
    ).toEqual([]);
  }
});
