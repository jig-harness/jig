import { expect, test } from "bun:test";
import type { WorkListReply } from "../../packages/protocol/src/contract/entry.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import {
  FORGE,
  keepIssue,
  keepPull,
  openWork,
  PULL,
  storeWork,
} from "./hub-work-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";

const id = (number: number) => `issue:${FORGE}:1001:${number}`;
const headers = { ...asAlice, "x-jig-work-outside": "1" };

test("hub records, not tracker claims, put work into Active in Mine and Everyone", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const now = scratch.clock.now();
  await hub.admin.allowViewer({
    ...terms,
    workIdentities: [{ source: FORGE, id: "alice" }],
  });
  const fixtures = [
    [60, "in-progress", "Running sample", "open", "alice"],
    [61, "in-progress", "Next step sample", "open", "alice"],
    [62, "in-progress", "Next slot sample", "open", "alice"],
    [63, "blocked", "Parked sample", "open", "alice"],
    [64, "in-progress", "Waiting for person sample", "open", "alice"],
    [65, "in-progress", "Handed over sample", "open", "alice"],
    [66, "in-progress", "First slot sample", "open", "alice"],
    [67, undefined, "Todo sample", "Todo", "alice"],
    [68, "in-progress", "Tracker claim sample", "In Progress", "alice"],
    [69, "blocked", "Tracker blocked sample", "Blocked", "alice"],
    [70, "queued", "Tracker review sample", "In Review", "alice"],
    [71, "in-progress", "Tracker operator step sample", "Ops Pending", "alice"],
    [72, "in-progress", "Teammate claim sample", "open", "bob"],
    [73, "backlogged", "Backlog sample", "open", "alice"],
    [74, "in-progress", "Linked sample", "open", "alice"],
    [75, "in-progress", "Teammate running sample", "open", "bob"],
    [76, "queued", "Teammate Todo sample", "open", "bob"],
  ] as const;
  for (const [number, workflowState, title, state, assignee] of fixtures)
    await keepIssue(hub, id(number), now, {
      ...(workflowState ? { workflowState } : {}),
      title,
      state,
      assignee,
    });
  await keepPull(hub, now, undefined, {
    facts: { author: "alice" },
    closes: [id(74)],
  });
  function attempt(number: number, terminal: string | null) {
    storeWork(hub, (db) => {
      db.run(
        `INSERT INTO attempt VALUES ('work',?,1,?,'boot',1,?,?,NULL,NULL,?,1)`,
        [id(number), "d".repeat(32), `lease-${number}`, now + 60_000, terminal],
      );
    });
  }
  storeWork(hub, (db) => {
    for (const [number, due, eligibility] of [
      [60, null, {}],
      [61, now + 1_000, {}],
      [62, null, { waitingStage: "pickup" }],
      [63, null, {}],
      [64, null, {}],
      [65, null, {}],
      [66, null, { waitingStage: "pickup" }],
      [68, null, {}],
      [74, null, {}],
      [75, null, {}],
    ] as const)
      db.run(
        `INSERT INTO work_order (p,work_id,target,evidence_rev,evaluation,next_due,remaining,eligibility)
       VALUES ('work',?,?,1,1,?,1,?)`,
        [id(number), id(number), due, JSON.stringify(eligibility)],
      );
    for (const [number, key] of [
      [63, "parked"],
      [64, "question:approver"],
      [69, "question:before-start"],
    ] as const)
      db.run(
        `INSERT INTO control_request (p,request_id,target,action,actor,revision,arguments)
         VALUES ('work',?,?,'hold','person',?,'{}')`,
        [key, id(number), now],
      );
    db.run(
      `INSERT INTO offer VALUES ('work','handoff',?,'boot',?,1,1,'pending',?,'{}')`,
      ["d".repeat(32), id(65), now + 60_000],
    );
  });
  for (const [number, terminal] of [
    [60, null],
    [61, "finished"],
    [62, "finished"],
    [63, "failed"],
    [64, "asked"],
    [74, null],
    [75, null],
  ] as const)
    attempt(number, terminal);
  const read = async (group: string, workScope: string, query?: string) => {
    const answer = await ask(
      hub,
      "feed",
      "/feed/work/list",
      headers,
      frame("work.list", {
        filter: { group, workScope, ...(query === undefined ? {} : { query }) },
      }),
    );
    expect(answer.status).toBe(200);
    return answer.payload as unknown as WorkListReply["payload"];
  };
  for (const workScope of ["mine", "everyone"]) {
    const active = [
      60,
      61,
      62,
      63,
      64,
      ...(workScope === "everyone" ? [75] : []),
    ];
    for (const [group, ids] of [
      ["active", active.map(id)],
      ["pulls", [PULL]],
      ["queue", [65, 66, 67].map(id)],
      ["outside", [68, 69, 70, 71].map(id)],
    ] as const) {
      const result = await read(group, workScope);
      expect(result.items.map(({ workId }) => workId).sort()).toEqual(
        ids.toSorted(),
      );
      expect(result.groupCounts).toEqual({
        active: active.length,
        pulls: 1,
        queue: 3,
        outsideProgress: 4,
      });
    }
  }
  expect((await read("active", "mine", "sample")).groupCounts).toEqual({
    active: 5,
    pulls: 0,
    queue: 3,
    outsideProgress: 4,
  });
  const first = await read("outside", "mine", "Tracker");
  expect(first.items).toContainEqual(
    expect.objectContaining({ workId: id(70), trackerState: "In Review" }),
  );
  expect(first.items).toContainEqual(
    expect.objectContaining({ workId: id(71), trackerState: "Ops Pending" }),
  );
  attempt(68, null);
  await keepPull(hub, now + 1, undefined, {
    facts: { prNumber: 8, author: "bob" },
    closes: [id(69)],
  });
  expect(
    (await read("outside", "mine")).items.map(({ workId }) => workId).sort(),
  ).toEqual([70, 71].map(id));
  expect(
    (await read("active", "mine")).items.map(({ workId }) => workId),
  ).toContain(id(68));
  await hub.admin.allowViewer(terms);
  const unidentified = await read("queue", "everyone");
  expect(unidentified.items.map(({ workId }) => workId).sort()).toEqual(
    [65, 66].map(id),
  );
  expect(unidentified.groupCounts?.outsideProgress).toBe(0);
});

test("hub work linked to a pull request the viewer does not see stays in Active", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const now = scratch.clock.now();
  await hub.admin.allowViewer({
    ...terms,
    workIdentities: [{ source: FORGE, id: "alice" }],
  });
  await keepIssue(hub, id(80), now, {
    title: "Unassigned running",
    state: "open",
  });
  storeWork(hub, (db) => {
    db.run(
      `INSERT INTO attempt VALUES ('work',?,1,?,'boot',1,?,?,NULL,NULL,NULL,1)`,
      [id(80), "d".repeat(32), "lease-80", now + 60_000],
    );
  });
  await keepPull(hub, now + 1, undefined, {
    facts: { prNumber: 8, author: "bob" },
    closes: [id(80)],
  });
  const groups: Record<string, string[]> = {};
  for (const group of ["active", "pulls", "queue", "outside"]) {
    const answer = await ask(
      hub,
      "feed",
      "/feed/work/list",
      headers,
      frame("work.list", { filter: { group, workScope: "mine" } }),
    );
    const payload = answer.payload as unknown as WorkListReply["payload"];
    groups[group] = payload.items.map(({ workId }) => workId);
  }
  expect(groups).toEqual({
    active: [id(80)],
    pulls: [],
    queue: [],
    outside: [],
  });
});
