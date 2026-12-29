import { strict as assert } from "node:assert";
import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type {
  EffectStatusReply,
  MergeWish,
  LeaseReleaseRequest,
  WorkResultRequest,
  ViewerBatchReply,
  ViewerSnapshotReply,
} from "../../packages/protocol/src/contract/entry.ts";
import type { ViewerWorkAction } from "../../packages/hub/src/storage/control.ts";
import type { PickupRecord } from "../../packages/hub/src/storage/offers.ts";
import { canonicalJson } from "../../packages/hub/src/storage/records.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { publishSeededWork } from "./hub-viewer-inbox-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";
import {
  FORGE,
  ISSUE,
  keepIssue,
  keepPull,
  PULL,
  openWork,
  storeWork,
} from "./hub-work-fixture.ts";

type Release = Extract<
  LeaseReleaseRequest["payload"],
  { workId: string }
>["reason"];
type Outcome = Extract<
  WorkResultRequest["payload"],
  { resultKind: "terminal" }
>["outcome"];
const results = {
  completed: false,
  refused: true,
  failed: true,
  aborted: true,
  asked: true,
} satisfies Record<Outcome, boolean>;
const releases = {
  completed: false,
  superseded: false,
  stopped: false,
  "host-shutdown": true,
  "refused-before-launch": true,
  "tracker-rate-limited": true,
  "source-ineligible": true,
  "runner-budget-exhausted": true,
  "runner-tool-unavailable": true,
} satisfies Record<Release, boolean>;
const attempts = [
  ...Object.entries(results),
  ...Object.entries(releases).map(
    ([reason, keep]) => [`released:${reason}`, keep] as const,
  ),
  ["released:lease-lapsed", true],
  ["published", false],
  ["unknown-attempt-state", true],
  [null, true],
] as const;
const effects = {
  reserved: true,
  abandoned: false,
  "possibly-started": true,
  running: true,
  settled: false,
  "possibly-sent": true,
  "confirmed-applied": false,
  "definite-refusal": true,
  "confirmed-absent": false,
  escalated: true,
  "operator-resolved": false,
} satisfies Record<EffectStatusReply["payload"]["state"], boolean>;

const wishes = {
  waiting: true,
  checking: true,
  sending: true,
  verifying: true,
  "needs-person": true,
  merged: false,
  ended: false,
} satisfies Record<MergeWish["stage"], boolean>;

const controls = {
  hold: true,
  stop: true,
  release: false,
  retry: false,
} satisfies Record<ViewerWorkAction, boolean>;

const orderFields = {
  pickupPosition: [2, false],
  wait: [{ kind: "overlap" }, true],
  baseRefusal: ["The base was refused.", true],
  dispatchBaseRefusal: ["The base was refused.", true],
  offerId: ["offer", false],
  offerRefused: [true, false],
  waitingForHost: [true, true],
  waitingStage: ["pickup", true],
  waiting: [{ status: "parked" }, true],
} satisfies Record<keyof PickupRecord, readonly [unknown, boolean]>;

interface Case {
  readonly name: string;
  readonly keep: boolean;
  readonly pull?: true;
  write(db: Database, workId: string, now: number): void;
}

function attempt(
  db: Database,
  workId: string,
  now: number,
  terminal: string | null,
) {
  db.run(
    "INSERT INTO attempt VALUES ('work',?,1,?,'boot',1,?,?,NULL,NULL,?,?)",
    [workId, "a".repeat(32), "b".repeat(32), now + 60_000, terminal, now],
  );
}

const cases: Case[] = [
  ...attempts.map(([status, keep]) => ({
    name: `attempt ${status}`,
    keep,
    write: (db: Database, workId: string, now: number) =>
      attempt(db, workId, now, status),
  })),
  ...Object.entries(effects).map(([status, keep]) => ({
    name: `effect ${status}`,
    keep,
    write(db: Database, workId: string, now: number) {
      attempt(db, workId, now, "completed");
      const launch = ["possibly-started", "running", "settled"].includes(
        status,
      );
      const invocation = [
        "reserved",
        "abandoned",
        "escalated",
        "operator-resolved",
      ].includes(status)
        ? null
        : "a".repeat(32);
      db.run(
        "INSERT INTO effect VALUES ('work','reservation',?,1,?,?,'{}','digest',?,?,'{}',?)",
        [
          workId,
          invocation,
          launch ? "launch" : "git.push",
          now + 60_000,
          status,
          invocation ? now : null,
        ],
      );
    },
  })),
  ...Object.entries(wishes).map(([stage, keep]) => ({
    name: `merge wish ${stage}`,
    keep,
    pull: true as const,
    write(db: Database, workId: string, now: number) {
      db.run("INSERT INTO merge_wish VALUES ('work',?,'wish',?)", [
        workId,
        canonicalJson({
          pullId: workId,
          wish: {
            requestId: "wish",
            stage,
            askedAtMs: now,
            endsAtMs: now + 60_000,
          },
        }),
      ]);
    },
  })),
  ...Object.entries({ ...controls, unknown: true }).map(([action, keep]) => ({
    name: `control ${action}`,
    keep,
    write(db: Database, workId: string) {
      db.run(
        "INSERT INTO control_request VALUES ('work','control',?,?,'administrator',1,'{}',NULL)",
        [workId, action],
      );
    },
  })),
  ...Object.entries({
    ...orderFields,
    unknown: ["new evidence", true] as const,
  }).map(([key, [value, keep]]) => ({
    name: `order ${key}`,
    keep,
    write(db: Database, workId: string) {
      db.run("UPDATE work_order SET eligibility=? WHERE work_id=?", [
        canonicalJson({ [key]: value }),
        workId,
      ]);
    },
  })),
  ...Object.entries({
    pending: true,
    claimed: false,
    declined: true,
    invalidated: false,
    unknown: true,
  }).map(([status, keep]) => ({
    name: `offer ${status}`,
    keep,
    write(db: Database, workId: string, now: number) {
      db.run(
        "INSERT INTO offer VALUES ('work','offer',?,'boot',?,1,1,?,?,'{}')",
        ["a".repeat(32), workId, status, now + 60_000],
      );
    },
  })),
  {
    name: "exhausted order",
    keep: true,
    write(db, workId) {
      db.run("UPDATE work_order SET remaining=0 WHERE work_id=?", [workId]);
    },
  },
];

const headers = { ...asAlice, "x-jig-active-work": "1" };

for (const state of ["open", "closed"] as const) {
  test.each(cases)(
    `compact roster handles $name on a ${state} subject`,
    async ({ keep, pull, write }) => {
      using scratch = enrollmentScratch();
      await using hub = await openWork(scratch);
      await hub.admin.allowViewer({
        ...terms,
        workIdentities: [{ source: FORGE, id: "alice" }],
      });

      const workId = pull ? PULL : ISSUE;
      const observe = async () => {
        scratch.advance(10);
        const title = String(scratch.clock.now());
        if (pull)
          await keepPull(hub, scratch.clock.now(), undefined, {
            facts: { state, author: "bob", mergeableState: "dirty", title },
          });
        else
          await keepIssue(hub, ISSUE, scratch.clock.now(), {
            state,
            assignee: "bob",
            title,
          });
      };
      const snapshot = async () => {
        const result = await ask(
          hub,
          "feed",
          "/feed/snapshot",
          headers,
          frame("viewer.snapshot", { views: ["work", "inbox"] }),
        );
        expect(result.status).toBe(200);
        return result.payload as unknown as ViewerSnapshotReply["payload"];
      };
      const next = async (cursor: string) => {
        const result = await ask(
          hub,
          "feed",
          "/feed/changes",
          headers,
          frame("viewer.changes", { cursor }),
        );
        expect(result.status).toBe(200);
        return result.payload as unknown as ViewerBatchReply["payload"];
      };

      await observe();
      const before = await snapshot();
      expect(before.rows.map((row) => row.workId)).not.toContain(workId);
      storeWork(hub, (db) => {
        db.run("INSERT INTO work_order VALUES ('work',?, ?,1,1,NULL,1,'{}')", [
          workId,
          workId,
        ]);
        write(db, workId, scratch.clock.now());
      });
      await publishSeededWork(hub, 1);
      await observe();
      const entered = await next(before.cursor);
      expect(entered.updates.some((row) => row.workId === workId)).toBe(keep);
      expect((await snapshot()).rows.some((row) => row.workId === workId)).toBe(
        keep,
      );

      storeWork(hub, (db) => {
        db.run("DELETE FROM effect WHERE work_id=?", [workId]);
        db.run("DELETE FROM attempt WHERE work_id=?", [workId]);
        db.run("DELETE FROM offer WHERE work_id=?", [workId]);
        db.run("DELETE FROM control_request WHERE target=?", [workId]);
        db.run("DELETE FROM merge_wish WHERE pull_id=?", [workId]);
        db.run("DELETE FROM work_order WHERE work_id=?", [workId]);
      });
      await publishSeededWork(hub, 2);
      await observe();
      assert(entered.cursor);
      expect((await next(entered.cursor)).removals.includes(workId)).toBe(keep);
      expect((await snapshot()).rows.map((row) => row.workId)).not.toContain(
        workId,
      );
    },
  );
}
