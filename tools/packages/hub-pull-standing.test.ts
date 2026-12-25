// Scope: what a pull request's row says of whose work it is and how long it has
// been ready to merge, through the reads that the Hub makes anyway.
import { expect, test } from "bun:test";
import type {
  ViewerRowUpdate,
  WorkListReply,
  WorkShowReply,
} from "../../packages/protocol/src/contract/entry.ts";
import { PULL_STANDING_HEADER } from "../../packages/protocol/src/contract/entry.ts";
import {
  enrollmentScratch,
  type Scratch,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import { keep } from "./hub-merge-fixture.ts";
import { PULL as REFERENCE, pullAnswer } from "./hub-read-fixture.ts";
import { openTakeover, PULL_WORK, REPO } from "./hub-takeover-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";
import {
  ISSUE,
  MINUTE,
  openWork,
  PULL,
  storeRunningAttempts,
  storeWork,
} from "./hub-work-fixture.ts";

const OPTED_IN = { [PULL_STANDING_HEADER]: "1" };
const HOST = "d".repeat(32);

async function shown(
  hub: TestHub,
  workId: string,
  headers: Record<string, string> = OPTED_IN,
): Promise<ViewerRowUpdate> {
  const read = async (kind: "work.show" | "work.list", payload: object) => {
    const reply = await ask(
      hub,
      "feed",
      `/feed/${kind.replace(".", "/")}`,
      { ...asAlice, ...headers },
      frame(kind, payload),
    );
    expect(reply.status).toBe(200);
    return reply.payload as unknown;
  };
  const { row } = (await read("work.show", {
    workId,
  })) as WorkShowReply["payload"];
  const { items } = (await read("work.list", {
    limit: 50,
  })) as WorkListReply["payload"];
  const listed = items.find((item) => item.workId === workId);
  // The list and the detail read the same facts by different ways.
  expect(listed?.openedOutside).toBe(row.openedOutside);
  expect(listed?.readySinceMs).toBe(row.readySinceMs);
  return row;
}

async function withPull(
  run: (on: {
    scratch: Scratch;
    hub: TestHub;
    /** One more read of the pull request, a minute after the last. */
    read(facts?: Parameters<typeof keep>[2]): Promise<number>;
    row(headers?: Record<string, string>): Promise<ViewerRowUpdate>;
  }) => Promise<void>,
) {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await hub.admin.allowViewer(terms);
  await run({
    scratch,
    hub,
    async read(facts = {}) {
      scratch.advance(MINUTE);
      const atMs = scratch.clock.now();
      await keep(hub, atMs, facts);
      return atMs;
    },
    row: (headers) => shown(hub, PULL, headers),
  });
}

const opening = (
  hub: TestHub,
  status: string,
  evidence: object,
  issue = ISSUE,
) =>
  storeWork(hub, (db) => {
    db.run(
      `INSERT INTO attempt VALUES ('work',?,1,?,'boot',1,'opening',1,NULL,NULL,'published',1)`,
      [issue, HOST],
    );
    db.run(
      `INSERT INTO effect VALUES ('work','opening',?,1,?,'forge.write',?,'digest',1,?,?,1)`,
      [
        issue,
        "1".repeat(32),
        JSON.stringify({
          action: "pr-open",
          repo: "sample/widgets",
          baseBranch: "main",
          headBranch: "feat/widget",
        }),
        status,
        JSON.stringify(evidence),
      ],
    );
  });

test("a pull request that nobody opened through the Hub is outside work", async () => {
  await withPull(async ({ read, row }) => {
    await read({ failed: true });
    expect(await row()).toMatchObject({
      openedOutside: true,
      mergeReadiness: "blocked",
    });
  });
});

test("a pull request that an attempt opened is the Hub's own", async () => {
  await withPull(async ({ hub, read, row }) => {
    opening(hub, "confirmed-applied", {
      appliedProof: { forgeRecordId: "7" },
    });
    await read();
    const own = await row();
    expect(own.mergeReadiness).toBeDefined();
    expect(own).not.toHaveProperty("openedOutside");
  });
});

test.each(["possibly-sent", "escalated"])(
  "an opening that is %s claims nothing on its branch",
  async (status) => {
    await withPull(async ({ hub, read, row }) => {
      opening(hub, status, {});
      const paths = ["src/widget.ts"];
      await read({ paths, headBranch: "feat/widget" });
      expect(await row()).not.toHaveProperty("openedOutside");
      // Its branch is not known, so it may be that one.
      await read();
      expect(await row()).not.toHaveProperty("openedOutside");
      await read({ paths, headBranch: "feat/another" });
      expect((await row()).openedOutside).toBe(true);
    });
  },
);

test("an opening in another repository says nothing of this one", async () => {
  await withPull(async ({ hub, read, row }) => {
    const [kind, forge, , number] = ISSUE.split(":");
    opening(
      hub,
      "possibly-sent",
      {},
      [kind, forge, "R_other", number].join(":"),
    );
    await read({ paths: ["src/widget.ts"], headBranch: "feat/widget" });
    expect((await row()).openedOutside).toBe(true);
    await read();
    expect((await row()).openedOutside).toBe(true);
  });
});

test("a pull request that was handed over is no longer outside work", async () => {
  await using on = await openTakeover();
  await on.hub.admin.allowViewer({ ...terms, repositories: [REPO] });
  // The first read shows who opened it, and the next one reads it whole.
  on.reads.answer("JigPull", () => pullAnswer({}));
  await on.reads.refresher.refresh(REFERENCE);
  await on.read({});
  expect((await shown(on.hub, PULL_WORK)).openedOutside).toBe(true);
  await on.takeOver();
  expect(await shown(on.hub, PULL_WORK)).not.toHaveProperty("openedOutside");
});

test("the wait of a ready pull request counts from the first read of the run", async () => {
  await withPull(async ({ read, row }) => {
    await read({ failed: true });
    expect(await row()).not.toHaveProperty("readySinceMs");
    const since = await read();
    await read();
    await read();
    expect(await row()).toMatchObject({
      mergeReadiness: "ready",
      readySinceMs: since,
    });
  });
});

test("a read that could not see every fact keeps the wait, unsaid", async () => {
  await withPull(async ({ read, row }) => {
    const since = await read();
    for (const facts of [
      { missingChecks: true },
      { coverage: "partial" },
    ] as const) {
      await read(facts);
      expect(await row()).not.toHaveProperty("readySinceMs");
      await read();
      expect((await row()).readySinceMs).toBe(since);
    }
  });
});

test("a partial read that sees GitHub hold it back starts the wait again", async () => {
  await withPull(async ({ read, row }) => {
    await read();
    await read({ mergeState: "BLOCKED", coverage: "partial" });
    const since = await read();
    expect((await row()).readySinceMs).toBe(since);
  });
});

test.each([
  ["a failed check", { failed: true }],
  ["a conflict", { conflict: true }],
  ["a hold label", { hold: true }],
  ["a draft", { draft: true }],
  ["a branch behind its base", { behind: true }],
] as const)("%s starts the wait again", async (_, facts) => {
  await withPull(async ({ read, row }) => {
    await read();
    await read(facts);
    expect(await row()).not.toHaveProperty("readySinceMs");
    const since = await read();
    expect((await row()).readySinceMs).toBe(since);
  });
});

test("a new head starts the wait again", async () => {
  await withPull(async ({ read, row }) => {
    await read();
    const since = await read({ head: "c".repeat(40) });
    expect((await row()).readySinceMs).toBe(since);
  });
});

test("another base starts the wait of outside work again", async () => {
  await withPull(async ({ read, row }) => {
    await read();
    const since = await read({ ref: "other" });
    expect((await row()).readySinceMs).toBe(since);
    await read({ ref: "other" });
    expect((await row()).readySinceMs).toBe(since);
  });
});

test("a hold in the Hub hides the wait and starts it again", async () => {
  await withPull(async ({ hub, read, row }) => {
    await read();
    storeWork(hub, (db) =>
      db.run(
        "INSERT INTO control_request VALUES ('work','hold-1',?,'hold','person',1,'{}',NULL)",
        [PULL],
      ),
    );
    await read();
    expect(await row()).not.toHaveProperty("readySinceMs");
    storeWork(hub, (db) =>
      db.run("UPDATE control_request SET disposition='superseded'"),
    );
    const since = await read();
    expect((await row()).readySinceMs).toBe(since);
  });
});

test("a running attempt hides the wait and starts it again", async () => {
  await withPull(async ({ scratch, hub, read, row }) => {
    await read();
    storeRunningAttempts(hub, [PULL], scratch.clock.now());
    await read();
    expect(await row()).not.toHaveProperty("readySinceMs");
    storeWork(hub, (db) =>
      db.run("UPDATE attempt SET terminal='completed' WHERE work_id=?", [PULL]),
    );
    const since = await read();
    // An attempt on it does not make the work the Hub's own.
    expect(await row()).toMatchObject({
      readySinceMs: since,
      openedOutside: true,
    });
  });
});

test("another base than it was opened for starts the wait again", async () => {
  await withPull(async ({ hub, read, row }) => {
    opening(hub, "confirmed-applied", {
      appliedProof: { forgeRecordId: "7" },
    });
    await read();
    await read({ ref: "other" });
    expect(await row()).not.toHaveProperty("readySinceMs");
    const since = await read();
    expect((await row()).readySinceMs).toBe(since);
  });
});

test("a page from before the two facts gets the row without them", async () => {
  await withPull(async ({ read, row }) => {
    await read();
    const older = await row({});
    expect(older.mergeReadiness).toBe("ready");
    expect(older).not.toHaveProperty("openedOutside");
    expect(older).not.toHaveProperty("readySinceMs");
  });
});
