import { expect, test } from "bun:test";
import { desktopCommand, mergeStatus, ServerClock } from "../merge-evidence.ts";
import { BatchAssembly, SnapshotAssembly } from "../viewer-state.ts";
import {
  checking,
  firstPart,
  heartbeat,
  NOW,
  ready,
  snapshot,
} from "./fixtures.ts";

test("a snapshot publishes all pages with the first page's feed cursor", () => {
  const pages = new SnapshotAssembly();
  expect(
    pages.add({
      ...snapshot,
      page: { ...snapshot.page, hasMore: true, nextCursor: "snapshot-next" },
    }),
  ).toBe("snapshot-next");
  const result = pages.add({
    ...snapshot,
    cursor: "feed-later",
    streamSeq: 21,
    rows: [],
  });
  if (typeof result === "string") throw new Error("snapshot did not commit");
  expect(result.cursor).toBe("feed-start");
  expect(result.streamSeq).toBe(20);
  expect(result.rows.get(ready.workId)).toEqual(ready);
});

test("a split revision clears readiness and the command only at its atomic commit", () => {
  const view = new SnapshotAssembly().add(snapshot);
  if (typeof view === "string") throw new Error("snapshot did not commit");
  const split = new BatchAssembly(view);
  expect(split.add(firstPart)).toEqual({
    batchId: "b".repeat(32),
    partIndex: 2,
  });
  expect(mergeStatus(ready, NOW)).toBe("ready");
  expect(view.cursor).toBe(snapshot.cursor);
  expect(view.rows.get(ready.workId)?.mergeCommand).toBe(ready.mergeCommand);
  const commit = split.add({
    ...firstPart,
    batchPart: 2,
    streamSeq: 22,
    cursor: "feed-next",
    updates: [],
    healthDelta: { ...view.health, degradedSources: ["forge"] },
  });
  if (!("rows" in commit)) throw new Error("batch did not commit");
  expect(commit.cursor).toBe("feed-next");
  expect(commit.rows.get(ready.workId)).toBe(checking);
  expect(mergeStatus(checking, NOW)).toBe("checking");
  expect(commit.health.degradedSources).toEqual(["forge"]);
});

test("a reused cursor cannot commit a newer revision", () => {
  const view = new SnapshotAssembly().add(snapshot);
  if (typeof view === "string") throw new Error("snapshot did not commit");
  expect(() =>
    new BatchAssembly(view).add({
      ...heartbeat,
      streamSeq: 21,
      updates: [checking],
    }),
  ).toThrow("feed-sequence");
});

test("readiness expires on the Hub clock and a poll cannot renew the same facts", () => {
  let local = 10;
  const clock = new ServerClock(() => local);
  clock.observe(NOW, local);
  const desktop = { live: true, phone: false, canOperate: true };
  expect(desktopCommand(ready, clock.now(), desktop)).toBe(
    ready.mergeCommand ?? undefined,
  );
  expect(
    desktopCommand(ready, clock.now(), { ...desktop, live: false }),
  ).toBeUndefined();
  expect(
    desktopCommand(ready, clock.now(), { ...desktop, phone: true }),
  ).toBeUndefined();
  local += 599_999;
  expect(mergeStatus(ready, clock.now())).toBe("ready");
  local += 1;
  expect(mergeStatus(ready, clock.now())).toBe("checking");
  clock.observe(NOW + 900_000, local);
  expect(desktopCommand(ready, clock.now(), desktop)).toBeUndefined();
});

test("the evidence age caps a longer wire expiry", () => {
  const row = { ...ready, readinessExpiresAtMs: NOW + 900_000 };
  expect(mergeStatus(row, NOW + 599_999)).toBe("ready");
  expect(mergeStatus(row, NOW + 600_000)).toBe("checking");
});

test("snapshot and batch assembly keep validated repoIcons and drop unsafe entries", () => {
  const validSvg = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>', "utf8").toString("base64")}`;
  const view = new SnapshotAssembly().add({
    ...snapshot,
    repoIcons: {
      "example/app": validSvg,
      "example/bad": "https://evil.example/x.svg",
    },
  });
  if (typeof view === "string") throw new Error("snapshot did not commit");
  expect(view.repoIcons?.get("example/app")).toBe(validSvg);
  expect(view.repoIcons?.has("example/bad")).toBe(false);

  const cleared = new BatchAssembly(view).add({
    ...heartbeat,
    cursor: "feed-icons-cleared",
    streamSeq: 21,
    repoIcons: {},
  });
  if (!("rows" in cleared)) throw new Error("batch did not commit");
  expect(cleared.repoIcons?.size).toBe(0);
});

test("a whole Inbox takes the place of the one here, and nothing old stays", () => {
  const item = (inboxId: string) => ({
    inboxId,
    workId: ready.workId,
    repoId: ready.repoId,
    category: "needs-decision" as const,
    summary: inboxId,
    createdAtMs: NOW,
  });
  const base = new SnapshotAssembly().add({
    ...snapshot,
    inbox: [item("withdrawn"), item("open")],
  });
  if (typeof base === "string") throw new Error("snapshot did not commit");
  const whole = { ...heartbeat, streamSeq: 21, cursor: "feed-next" };
  const next = new BatchAssembly(base).add({
    ...whole,
    inboxReplaced: true,
    inboxUpdates: [item("open"), item("new")],
  });
  if (!("rows" in next)) throw new Error("batch did not commit");
  expect([...next.inbox.keys()]).toEqual(["open", "new"]);
  expect(next.rows).toBe(base.rows);
  const emptied = new BatchAssembly(base).add({
    ...whole,
    inboxReplaced: true,
  });
  if (!("rows" in emptied)) throw new Error("batch did not commit");
  expect(emptied.inbox.size).toBe(0);
});
