// Scope: the size of the viewer feed's replies: a change that is larger than a
// client accepts comes in parts it does accept, and a record that no part can
// carry is refused by name at the Hub.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import {
  readViewerBody,
  viewerReplyLimit,
} from "../../packages/protocol/src/bindings/cli.ts";
import type {
  ViewerBatchReply,
  ViewerSnapshotReply,
} from "../../packages/protocol/src/contract/entry.ts";
import {
  type Delta,
  MAX_RECORD_BYTES,
  splitBatch,
} from "../../packages/hub/src/adapters/viewer/feed-batch.ts";
import {
  jsonBytes,
  MAX_FEED_REPLY_BYTES,
} from "../../packages/hub/src/adapters/viewer/icon-budget.ts";
import {
  BatchAssembly,
  SnapshotAssembly,
} from "../../packages/app/src/viewer-state.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { asAlice, ask, frame, refused } from "./hub-viewer-requests.ts";
import {
  cliToken,
  client,
  FORGE,
  ISSUE,
  keepIssue,
  openWork,
  storeWork,
} from "./hub-work-fixture.ts";

const LIMIT = viewerReplyLimit("viewer.changes");

/** The parts of a batch without anything but its rows and what is given. */
const split = (
  deltas: readonly Delta[],
  health?: Parameters<typeof splitBatch>[3],
  inbox: Parameters<typeof splitBatch>[5] = [],
) =>
  splitBatch(
    deltas,
    100,
    (seq) => `cursor-${seq}`,
    health,
    undefined,
    inbox,
    [],
    false,
  );

const rowOf = (workId: string, bytes: number) =>
  ({ row: { workId, title: "x".repeat(bytes) } }) as unknown as Delta;
const idsOf = (parts: ReturnType<typeof split>) => {
  assert(!("ok" in parts), "the batch was refused");
  return parts.map(({ updates, removals }) => [
    ...updates.map(({ workId }) => workId),
    ...removals,
  ]);
};

test("a client takes a reply of exactly 4 MiB and refuses one byte more", async () => {
  expect(LIMIT).toBe(4_194_304);
  const read = (bytes: number) =>
    readViewerBody(new Response("x".repeat(bytes)), LIMIT);
  expect(await read(LIMIT)).toHaveLength(LIMIT);
  expect(await read(LIMIT + 1)).toBeNull();
});

test("a change of fewer than 200 rows but over 4 MiB reaches a client in parts it accepts", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { payload } = await ask(
    hub,
    "feed",
    "/feed/snapshot",
    asAlice,
    frame("viewer.snapshot", { views: ["work"] }),
  );
  const base = new SnapshotAssembly().add(
    payload as unknown as ViewerSnapshotReply["payload"],
  );
  assert(typeof base === "object");
  // As many and as long labels as the schema of a row allows, of a character
  // that takes six bytes in JSON.
  const facts = {
    issueLabels: Array.from(
      { length: 64 },
      (_, index) => `${index}`.padStart(4, "0") + "\u0001".repeat(60),
    ),
  };
  const all = Array.from(
    { length: 190 },
    (_, index) => `issue:${FORGE}:1001:${1_000 + index}`,
  );
  for (const workId of all)
    await keepIssue(hub, workId, scratch.clock.now(), facts);

  const parts: ViewerBatchReply["payload"][] = [];
  const assembly = new BatchAssembly(base);
  let next: { batchId: string; partIndex: number } | undefined;
  let view: ReturnType<BatchAssembly["add"]> | undefined;
  do {
    const response = await fetch(`${hub.listeners.feed?.origin}/feed/changes`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...asAlice },
      body: JSON.stringify(
        frame("viewer.changes", { cursor: base.cursor, ...next }),
      ),
    });
    const body = await readViewerBody(response, LIMIT);
    assert(body !== null, `part ${parts.length + 1} is larger than 4 MiB`);
    expect(response.status).toBe(200);
    const part = JSON.parse(body).payload as ViewerBatchReply["payload"];
    parts.push(part);
    view = assembly.add(part);
    next = "rows" in view ? undefined : view;
  } while (next);

  expect(jsonBytes(parts.flatMap(({ updates }) => updates))).toBeGreaterThan(
    LIMIT,
  );
  expect(parts.length).toBeGreaterThan(1);
  expect(parts.slice(0, -1).map(({ cursor }) => cursor)).toEqual(
    parts.slice(1).map(() => null),
  );
  expect(
    parts.flatMap(({ updates }) => updates.map(({ workId }) => workId)).sort(),
  ).toEqual(all);
  assert(view && "rows" in view);
  for (const workId of all) expect(view.rows.has(workId)).toBe(true);
}, 60_000);

test("parts keep the order of a batch, carry each record once and stay within the size", () => {
  const sizes = [
    900_000,
    MAX_FEED_REPLY_BYTES - 1_000,
    40,
    MAX_RECORD_BYTES - 1_000,
    40,
    1_500_000,
    1_500_000,
    1_500_000,
  ];
  const deltas = [
    ...sizes.map((bytes, index) => rowOf(`w${index}`, bytes)),
    { gone: "gone" },
  ];
  const parts = split(deltas);
  expect(idsOf(parts)).toEqual([
    ["w0"],
    ["w1", "w2"],
    ["w3"],
    ["w4", "w5", "w6"],
    ["w7", "gone"],
  ]);
  assert(!("ok" in parts));
  for (const part of parts) expect(jsonBytes(part)).toBeLessThan(LIMIT);
  expect(parts.map(({ batchPart }) => batchPart)).toEqual([1, 2, 3, 4, 5]);
  expect(parts.map(({ cursor }) => cursor)).toEqual([
    null,
    null,
    null,
    null,
    "cursor-104",
  ]);
});

test("small records are cut by count alone, and none leaves one part", () => {
  const small = (count: number) =>
    Array.from({ length: count }, (_, index) => ({ gone: `w${index}` }));
  const lengths = (count: number) =>
    idsOf(split(small(count))).map(({ length }) => length);
  expect(lengths(0)).toEqual([0]);
  expect(lengths(200)).toEqual([200]);
  expect(lengths(401)).toEqual([200, 200, 1]);
});

test("the first part keeps room for the health it carries", () => {
  const health = { note: "h".repeat(1_000_000) } as never;
  const parts = split([rowOf("w0", 2_000_000), rowOf("w1", 1_000_000)], health);
  expect(idsOf(parts)).toEqual([["w0"], ["w1"]]);
  assert(!("ok" in parts));
  expect(parts.map((part) => "healthDelta" in part)).toEqual([true, false]);
  for (const part of parts)
    expect(jsonBytes(part)).toBeLessThan(MAX_FEED_REPLY_BYTES + 1_000);
});

test("the largest record leaves room for the longest cursor and the most rounds", () => {
  const row = rowOf("w", MAX_RECORD_BYTES - 1_000);
  const parts = split([row]);
  assert(!("ok" in parts));
  const counts = Array.from({ length: 20 }, () => Number.MAX_SAFE_INTEGER);
  const reply = frame("viewer.batch", {
    ...parts[0],
    cursor: "c".repeat(4_096),
    updates: [
      {
        ...("row" in row ? row.row : {}),
        reviewRounds: {
          count: Number.MAX_SAFE_INTEGER,
          keptFromMs: Number.MAX_SAFE_INTEGER,
          newComments: counts,
          openComments: counts,
          comments: Number.MAX_SAFE_INTEGER,
          partial: true,
          openThreads: Number.MAX_SAFE_INTEGER,
          openThreadsRound: Number.MAX_SAFE_INTEGER,
        },
      },
    ],
    scopeDigest: "0".repeat(64),
    grantRevision: Number.MAX_SAFE_INTEGER,
    grantExpiresAtMs: Number.MAX_SAFE_INTEGER,
    serverTimeMs: Number.MAX_SAFE_INTEGER,
  });
  expect(jsonBytes(reply) + 1_000).toBeLessThan(LIMIT);
});

test("a record that no part can carry is refused by name", () => {
  const refusal = {
    ok: false,
    code: "payload-too-large",
    reason: "One record of this update is larger than a reply can carry.",
  } as const;
  expect(split([rowOf("small", 10), rowOf("large", LIMIT)])).toEqual(refusal);
  const item = { inboxId: "one", summary: "x".repeat(LIMIT) } as never;
  expect(split([], undefined, [item])).toEqual(refusal);
});

test("a viewer whose change holds such a record reads the name of the refusal", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { payload } = await ask(
    hub,
    "feed",
    "/feed/snapshot",
    asAlice,
    frame("viewer.snapshot", { views: ["work"] }),
  );
  const { cursor } = payload as unknown as ViewerSnapshotReply["payload"];
  const commandLine = client(hub, await cliToken(hub));
  expect((await commandLine.hello()).ok).toBe(true);
  const own = await commandLine.call(
    "viewer.snapshot",
    frame("viewer.snapshot", { views: ["work"] }),
  );
  assert(own.ok);
  await keepIssue(hub, ISSUE, scratch.clock.now(), { title: "Renamed" });
  // No source may report such a title, so it is stored past the checks.
  storeWork(hub, (db) => {
    // Leave the checkpoint of so large a write to the Hub.
    db.exec("PRAGMA wal_autocheckpoint=0");
    db.run("UPDATE source_item SET title=? WHERE title='Renamed'", [
      "private".repeat(LIMIT / 7 + 1),
    ]);
  });
  const message = frame("viewer.changes", { cursor });
  const answer = await ask(hub, "feed", "/feed/changes", asAlice, message);
  expect(answer).toEqual(refused(413, "payload-too-large"));
  expect(answer.payload).toMatchObject({
    reason: "One record of this update is larger than a reply can carry.",
  });
  // The command line's own client passes the name on.
  const called = await commandLine.call(
    "viewer.changes",
    frame("viewer.changes", { cursor: own.reply.payload.cursor }),
  );
  expect(called).toMatchObject({
    ok: false,
    error: { payload: { code: "payload-too-large" } },
  });
});
