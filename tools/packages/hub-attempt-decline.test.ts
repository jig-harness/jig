import { expect, test } from "bun:test";
import { renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { copyDatabase } from "../../packages/hub/src/storage/copy.ts";
import type {
  ViewerBatchReply,
  ViewerSnapshotReply,
  WorkShowReply,
} from "../../packages/protocol/src/contract/entry.ts";
import { enrollmentScratch, openHub } from "./hub-enrollment-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";
import { claimedWork, repositories, WORK } from "./hub-work-result-fixture.ts";

const optedIn = { ...asAlice, "x-jig-attempt-decline": "1" };
const asBob = { ...optedIn, "x-jig-viewer": "bob@example.com" };
const asCarol = { ...optedIn, "x-jig-viewer": "carol@example.com" };

type Hub = Awaited<ReturnType<typeof openHub>>;

async function snapshot(hub: Hub, headers: Record<string, string> = optedIn) {
  const { status, payload } = await ask(
    hub,
    "feed",
    "/feed/snapshot",
    headers,
    frame("viewer.snapshot", { views: ["inbox"] }),
  );
  expect(status).toBe(200);
  return payload as unknown as ViewerSnapshotReply["payload"];
}

async function work(hub: Hub, headers: Record<string, string> = optedIn) {
  return ask(
    hub,
    "feed",
    "/feed/work/show",
    headers,
    frame("work.show", { workId: WORK }),
  );
}

async function shownWork(hub: Hub, headers: Record<string, string> = optedIn) {
  const { status, payload } = await work(hub, headers);
  expect(status).toBe(200);
  return (payload as unknown as WorkShowReply["payload"]).row;
}

test("a spent pickup keeps its agent's decline in Inbox and Work through restart and recovery", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "attempt-decline", { repositories });
  const { report } = await claimedWork(hub, scratch);
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "fleet.read"],
    fleetScope: "all",
  });
  await hub.admin.allowViewer({ ...terms, viewer: "front:bob@example.com" });
  await hub.admin.allowViewer({
    ...terms,
    viewer: "front:carol@example.com",
    repositories: [],
    fleetScope: "all",
  });
  const backup = join(scratch.directory, "before-decline.sqlite");
  copyDatabase(hub.config.databasePath, backup);

  const { cursor } = await snapshot(hub);
  const words =
    "outside-scope: **Needs a decision** <b>first</b> [file](https://example.com)";
  const summary = `${words}\x1b[31m\n\u202e${"x".repeat(512)}`;
  const attemptDecline = `${words}  ${"x".repeat(512)}`.slice(0, 512);
  await report({ outcome: "failed", summary });

  const spent = { workId: WORK, category: "budget-exhausted", attemptDecline };
  const batch = await ask(
    hub,
    "feed",
    "/feed/changes",
    optedIn,
    frame("viewer.changes", { cursor }),
  );
  expect(batch.status).toBe(200);
  expect(
    (batch.payload as unknown as ViewerBatchReply["payload"]).inboxUpdates,
  ).toMatchObject([spent]);

  const showsDecline = async () => {
    expect((await snapshot(hub)).inbox).toMatchObject([spent]);
    expect(await shownWork(hub)).toMatchObject({ attemptDecline });
  };
  await showsDecline();

  for (const viewer of [asAlice, asBob]) {
    const [item] = (await snapshot(hub, viewer)).inbox;
    expect(item).toMatchObject({ workId: WORK, category: "budget-exhausted" });
    expect(item).not.toHaveProperty("attemptDecline");
    expect(JSON.stringify(item)).not.toContain(words);
    const row = await shownWork(hub, viewer);
    expect(row).not.toHaveProperty("attemptDecline");
    expect(JSON.stringify(row)).not.toContain(words);
  }
  expect((await snapshot(hub, asCarol)).inbox).toEqual([]);
  const denied = await work(hub, asCarol);
  expect([403, 404]).toContain(denied.status);
  expect(JSON.stringify(denied.payload)).not.toContain(words);

  await hub.restart();
  await showsDecline();
  await hub.restart(0, "restore", () => {
    for (const suffix of ["-wal", "-shm"])
      rmSync(hub.config.databasePath + suffix, { force: true });
    renameSync(backup, hub.config.databasePath);
  });
  await showsDecline();
});

test.each([
  undefined,
  "The harness ended without an answer",
  "outside-scope: ",
])(
  "a failed pickup without a decline reason keeps its usual Inbox and Work text (%s)",
  async (summary) => {
    using scratch = enrollmentScratch();
    await using hub = await openHub(scratch, "attempt-decline", {
      repositories,
    });
    const { report } = await claimedWork(hub, scratch);
    await hub.admin.allowViewer({
      ...terms,
      capabilities: ["work.read", "fleet.read"],
      fleetScope: "all",
    });
    await report({ outcome: "failed", ...(summary ? { summary } : {}) });

    const [item] = (await snapshot(hub)).inbox;
    expect(item).toMatchObject({
      category: "budget-exhausted",
      summary: "No attempts remain: widgets-7",
    });
    expect(item).not.toHaveProperty("attemptDecline");
    const row = await shownWork(hub);
    expect(row.reason).toBe(
      "Attempt 1 ended: failed. No attempts remain. History coverage: unknown.",
    );
    expect(row).not.toHaveProperty("attemptDecline");
  },
);
