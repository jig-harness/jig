// Scope: the view position that a whole Hub sends with each read of Work. It
// belongs to the viewer who asked, moves with the changes that viewer's grant
// admits, and is one count over the snapshot, the changes, the list and the
// detail, so the dashboard can order their answers.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import {
  readPosition,
  type ReadPosition,
} from "../../packages/app/src/view-position.ts";
import type { ViewerAccess } from "../../packages/hub/src/core/viewer/ports.ts";
import { FEED_DECISIONS } from "../../packages/hub/src/storage/feed-changes.ts";
import {
  VIEW_IDLE_MS,
  viewPositions,
} from "../../packages/hub/src/viewer/view-positions.ts";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import { asAlice, frame, hello, terms } from "./hub-viewer-requests.ts";
import {
  HIDDEN,
  ISSUE,
  keepIssue,
  keepPull,
  openWork,
  PULL,
  SECRETS,
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";

const asBob = { ...asAlice, "x-jig-viewer": "bob@example.com" };
type Who = typeof asAlice;

async function read(hub: TestHub, who: Who, kind: string, payload: object) {
  const path = kind.replace("viewer.", "").replace(".", "/");
  const response = await fetch(`${hub.listeners.feed?.origin}/feed/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...who },
    body: JSON.stringify(frame(kind, payload)),
  });
  const body = (await response.json()) as {
    payload: { cursor: string; updates?: { workId: string }[] };
  };
  expect(response.status, JSON.stringify(body)).toBe(200);
  const position = readPosition(response.headers);
  assert(position, `${kind} has no position`);
  return { position, ...body.payload };
}

const snapshot = (hub: TestHub, who: Who) =>
  read(hub, who, "viewer.snapshot", { views: ["work", "merge"] });
const listed = async (hub: TestHub, who: Who) =>
  (await read(hub, who, "work.list", {})).position.serial;

/** Alice reads one repository and Bob reads both. */
async function openBoth(scratch: ReturnType<typeof enrollmentScratch>) {
  const hub = await openWork(scratch);
  await hub.admin.allowViewer({
    ...terms,
    viewer: "front:bob@example.com",
    repositories: [WIDGETS.repoId, SECRETS.repoId],
  });
  return hub;
}

test("a change moves the position of each viewer whose grant admits it", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openBoth(scratch);
  const now = scratch.clock.now();
  const alice = await listed(hub, asAlice);
  const bob = await listed(hub, asBob);

  await keepIssue(hub, HIDDEN, now + 1, { title: "One" });
  expect(await listed(hub, asAlice)).toBe(alice);
  const bobAfterOne = await listed(hub, asBob);
  expect(bobAfterOne).toBeGreaterThan(bob);

  await keepIssue(hub, ISSUE, now + 2, { title: "Both" });
  const aliceAfterBoth = await listed(hub, asAlice);
  expect(aliceAfterBoth).toBeGreaterThan(alice);
  expect(await listed(hub, asBob)).toBeGreaterThan(bobAfterOne);

  const step = aliceAfterBoth - alice;
  for (const at of [3, 4, 5])
    await keepIssue(hub, HIDDEN, now + at, { title: `Other ${at}` });
  await keepPull(hub, now + 5, undefined, {
    repository: SECRETS,
    closes: [ISSUE],
  });
  await keepIssue(hub, ISSUE, now + 6, { title: "Both again" });
  expect((await listed(hub, asAlice)) - aliceAfterBoth).toBe(step);
});

test("an item counts for the repository it was in at the time of each change", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openBoth(scratch);
  const now = scratch.clock.now();
  const moveTo = (repositoryId: string, atMs: number) =>
    storeMove(hub, repositoryId, atMs);
  const alice = await listed(hub, asAlice);
  await keepIssue(hub, HIDDEN, now + 1, { title: "One" });
  await keepIssue(hub, HIDDEN, now + 2, { title: "Two" });
  await moveTo(WIDGETS.repositoryId, now + 3);
  // Only the move itself is a change of what Alice may see.
  expect(await listed(hub, asAlice)).toBe(alice + 1);
  await moveTo(SECRETS.repositoryId, now + 4);
  await keepIssue(hub, HIDDEN, now + 5, { title: "Three" });
  expect(await listed(hub, asAlice)).toBe(alice + 2);
});

async function storeMove(hub: TestHub, repositoryId: string, atMs: number) {
  const moved = await hub.hub.recordTrustedRead({
    captured: hub.hub.captureSourceTarget({
      partition: "tracker:github.com",
      target: JSON.stringify(["1002", "3"]),
    }),
    sourceUpdatedAtMs: atMs,
    coverage: "complete",
    reads: [
      {
        kind: "tracker",
        verifiedRepositoryId: repositoryId,
        observation: {
          sourceInstanceId: "github.com",
          namespace: "1002",
          itemId: "3",
          observedAtMs: atMs,
          state: "open",
          title: "Moved",
        },
      },
    ],
  });
  expect(moved).toEqual({ ok: true, changed: true });
}

test("every read of one viewer gives the same count", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openBoth(scratch);
  const now = scratch.clock.now();
  const reads = async (cursor: string) => {
    const batch = await read(hub, asAlice, "viewer.changes", { cursor });
    return [
      batch.position,
      (await snapshot(hub, asAlice)).position,
      (await read(hub, asAlice, "work.list", {})).position,
      (await read(hub, asAlice, "work.show", { workId: ISSUE })).position,
    ].map(({ serial }: ReadPosition) => serial);
  };
  const first = await snapshot(hub, asAlice);
  const { serial } = first.position;
  expect(await reads(first.cursor)).toEqual([serial, serial, serial, serial]);
  await keepIssue(hub, HIDDEN, now + 1, { title: "Other" });
  expect(await reads(first.cursor)).toEqual([serial, serial, serial, serial]);
  await keepPull(hub, now + 2, undefined, {});
  const moved = await reads(first.cursor);
  expect(new Set(moved).size).toBe(1);
  expect(moved[0]).toBeGreaterThan(serial);
});

test("a held poll is answered with a position after the one it asked from", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openBoth(scratch);
  const greeting = await fetch(`${hub.listeners.feed?.origin}/feed/hello`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...asAlice },
    body: JSON.stringify(
      frame("viewer.hello", { clientKind: "browser", protocolVersions: [1] }),
    ),
  });
  expect(greeting.headers.get("x-jig-view-position")).toBe("1");
  const { cursor, position } = await snapshot(hub, asAlice);
  const held = read(hub, asAlice, "viewer.changes", { cursor, waitMs: 20_000 });
  await keepIssue(hub, ISSUE, scratch.clock.now() + 1, { title: "Changed" });
  const batch = await held;
  expect(batch.updates?.map(({ workId }) => workId)).toEqual([ISSUE]);
  expect(batch.position.serial).toBeGreaterThan(position.serial);
});

test("work, holds and links on a viewer's items move the position", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openBoth(scratch);
  const now = scratch.clock.now();
  await keepPull(hub, now, undefined, {});
  let last = await listed(hub, asAlice);
  const movesOn = async (change: Promise<unknown>) => {
    await change;
    const next = await listed(hub, asAlice);
    expect(next).toBeGreaterThan(last);
    last = next;
  };
  await movesOn(keepPull(hub, now + 1, undefined, { closes: [ISSUE] }));
  await movesOn(keepPull(hub, now + 2, undefined, { closes: [] }));
  await movesOn(
    keepPull(hub, now + 3, undefined, { facts: { unresolvedThreadCount: 3 } }),
  );
  expect(PULL).toContain(WIDGETS.repositoryId);
});

test.each([1_500, 19_500])(
  "a viewer who does not read is followed for as long as the feed goes on, among %d",
  (viewers) => {
    let serial = 0;
    let decided: () => void = () => undefined;
    const asked: number[] = [];
    const positions = viewPositions({
      hub: {
        feedPosition: (atMs: number) => ({ serial, atMs }),
        feedAdmittedSince(since: number) {
          asked.push(serial - since);
          return serial - since > FEED_DECISIONS
            ? undefined
            : { serial, admitted: since < 7 && serial >= 7 ? [7] : [] };
        },
        onDecision(listener: () => void) {
          decided = listener;
          return () => undefined;
        },
      } as unknown as Parameters<typeof viewPositions>[0]["hub"],
      repositories: [WIDGETS],
      now: () => 1_000,
    });
    const access = {
      principalId: "alice",
      capabilities: ["work.read"],
      repositories: [WIDGETS.repoId],
    } as unknown as ViewerAccess;
    const first = positions.of(access, { serial, atMs: 1_000 });
    // More viewers than decisions between two looks at a view.
    const others = Array.from({ length: viewers }, (_, at) => ({
      ...access,
      principalId: `viewer-${at}`,
    }));
    for (const other of others) positions.of(other, { serial, atMs: 1_000 });
    let most = 0;
    while (serial < 2 * FEED_DECISIONS + 10) {
      serial += 1;
      const before = asked.length;
      decided();
      most = Math.max(most, asked.length - before);
    }
    for (const viewer of [access, ...others])
      expect(positions.of(viewer, { serial, atMs: 1_000 })).toBe(first + 1);
    // Each view has its turn soon, and no decision waits for many of them.
    expect(asked.every((behind) => behind <= FEED_DECISIONS / 5)).toBe(true);
    expect(most).toBeLessThanOrEqual(Math.ceil((viewers + 1) / 1_000));
  },
);

const accessOf = async (hub: TestHub): Promise<ViewerAccess> => {
  const { scopeDigest } = (await hello(hub, asAlice)).payload;
  return {
    principalId: "alice",
    audience: "browser",
    grantRevision: 1,
    scopeDigest,
    capabilities: ["work.read"],
    repositories: [WIDGETS.repoId],
  } as unknown as ViewerAccess;
};

test("each person and each scope of one person has a count of its own", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openBoth(scratch);
  const wide = {
    ...(await accessOf(hub)),
    scopeDigest: "wide",
    repositories: [WIDGETS.repoId, SECRETS.repoId],
  };
  const narrow = {
    ...wide,
    scopeDigest: "narrow",
    repositories: [WIDGETS.repoId],
  };
  const start = scratch.clock.now();
  let nowMs = start;
  const open = () =>
    viewPositions({
      hub: hub.hub,
      repositories: [WIDGETS, SECRETS],
      now: () => nowMs,
    });
  const positions = open();
  const of = (access: ViewerAccess, from = positions) =>
    from.of(access, hub.hub.feedPosition(nowMs));
  const [wideFirst, narrowFirst] = [of(wide), of(narrow)];
  await keepIssue(hub, HIDDEN, start + 1, { title: "One" });
  expect(of(wide)).toBe(wideFirst + 1);
  expect(of(narrow)).toBe(narrowFirst);

  // Another person with the same grant starts as if nobody had read before.
  nowMs += 1_000;
  const other = { ...narrow, principalId: "bob" };
  expect(of(other)).toBe(of(other, open()));
});

test("a position never goes back over a restart, an idle hour or a gap", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openBoth(scratch);
  const access = await accessOf(hub);
  let nowMs = scratch.clock.now();
  const open = () =>
    viewPositions({
      hub: hub.hub,
      repositories: [WIDGETS, SECRETS],
      now: () => nowMs,
    });
  const at = () => hub.hub.feedPosition(nowMs);
  let positions = open();
  const old = at();
  const first = positions.of(access, old);
  await keepIssue(hub, ISSUE, nowMs + 1, { title: "Changed" });
  const second = positions.of(access, at());
  expect(second).toBe(first + 1);
  // An answer that was read earlier and is sent later keeps its place.
  expect(positions.of(access, old)).toBe(first);

  nowMs += 1_000;
  positions = open();
  const restarted = positions.of(access, at());
  expect(restarted).toBeGreaterThan(second);
  expect(positions.of(access, old)).toBeLessThan(restarted);

  nowMs += VIEW_IDLE_MS + 1;
  expect(positions.of(access, at())).toBeGreaterThan(restarted);

  // A start is after every count of a Hub that decided often and briefly.
  for (const more of [1, 2, 3, 4, 5])
    await keepIssue(hub, ISSUE, nowMs + more, { title: `Often ${more}` });
  const often = positions.of(access, at());
  nowMs += 1;
  positions = open();
  expect(positions.of(access, at())).toBeGreaterThan(often);

  // The feed keeps a bounded number of decisions.
  const beforeGap = positions.of(access, at());
  storeWork(hub, (db) =>
    db.run("UPDATE recovery_position SET serial=serial+30000"),
  );
  expect(positions.of(access, at())).toBeGreaterThan(beforeGap);
});
