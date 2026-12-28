// Scope: a press acts on exactly what its card showed. The Hub names each hold,
// publication and merge-ready head it shows, and checks the name a press brings
// back inside the transaction that writes.
import { strict as assert } from "node:assert";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type {
  MergeStatusReply,
  PublicationShowReply,
  ViewerBatchReply,
  ViewerSnapshotReply,
} from "../../packages/protocol/src/contract/entry.ts";
import { publicationPreviewBytes } from "../../packages/protocol/src/publication-preview.ts";
import { digestOf } from "../../packages/dispatcher/src/publisher/proposal.ts";
import { hold as adminHold } from "../design/hub-storage-recovery-fixture.ts";
import {
  enrollmentScratch,
  openHub,
  type Scratch,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import {
  browserPost,
  DESKTOP,
  keep,
  mergeTerms,
  wish,
} from "./hub-merge-fixture.ts";
import {
  holdNamed,
  asAlice,
  ask,
  bearer,
  browser,
  frame,
  issue,
  refused,
  terms,
  tokens,
} from "./hub-viewer-requests.ts";
import { ISSUE, openWork, PULL } from "./hub-work-fixture.ts";
import { claimedWork, repositories, WORK } from "./hub-work-result-fixture.ts";

const ASKS = { "x-jig-shown-occurrence": "1" };
const asBob = { ...asAlice, "x-jig-viewer": "bob@example.com" };
type Headers = Record<string, string>;

/** A Hub with one claimed work item, and two people who may operate it. */
async function open(scratch: Scratch) {
  const hub = await openHub(scratch, "hub", { repositories });
  const host = await claimedWork(hub, scratch);
  await hub.admin.allowViewer(terms);
  await hub.admin.allowViewer({ ...terms, viewer: "front:bob@example.com" });
  const alice = { ...(await browser(hub)), ...ASKS };
  const bob = { ...(await browser(hub, asBob)), ...ASKS };
  return { hub, host, alice, bob };
}

const control = (
  hub: TestHub,
  who: Headers,
  verb: "hold" | "stop" | "release",
  key: string,
  extra: object = {},
) =>
  ask(
    hub,
    "feed",
    `/feed/requests/${verb}`,
    who,
    frame(`work.${verb}`, {
      workId: WORK,
      idempotencyKey: key,
      ...(verb === "stop"
        ? { scope: "drive", reason: "Stop" }
        : { expectedEvidenceRevision: 1 }),
      ...(verb === "hold" ? { reason: "Wait" } : {}),
      ...extra,
    }),
  );

async function placed(
  hub: TestHub,
  who: Headers,
  verb: "hold" | "stop",
  key: string,
): Promise<string> {
  const { status, payload } = await control(hub, who, verb, key);
  expect(status).toBe(200);
  return (payload as unknown as { requestId: string }).requestId;
}

async function snapshot(hub: TestHub, who: Headers) {
  const reply = await ask(
    hub,
    "feed",
    "/feed/snapshot",
    who,
    frame("viewer.snapshot", { views: ["work"] }),
  );
  expect(reply.status).toBe(200);
  return reply.payload as unknown as ViewerSnapshotReply["payload"];
}

async function rowOf(hub: TestHub, who: Headers) {
  const row = (await snapshot(hub, who)).rows.find(
    ({ workId }) => workId === WORK,
  );
  assert(row);
  return row;
}

const holdIds = async (hub: TestHub, who: Headers) =>
  (await rowOf(hub, who)).holds?.map(({ holdId }) => holdId).sort();

/** The controls that still block the work, as the evaluator reads them. */
function inForce(hub: TestHub): readonly string[] {
  using db = new Database(hub.config.databasePath, { readonly: true });
  return db
    .query<{ request_id: string }, []>(
      `SELECT request_id FROM control_request WHERE disposition IS NULL
        AND action IN ('hold','stop') ORDER BY request_id`,
    )
    .all()
    .map(({ request_id }) => request_id);
}

test("a release lifts the hold it names and leaves every other hold and stop", async () => {
  using scratch = enrollmentScratch();
  const { hub, alice, bob } = await open(scratch);
  await using _ = hub;
  await hub.hub.recordWorkControl({ ...adminHold("admin-1"), target: WORK });
  const bobs = await placed(hub, bob, "hold", "bob-hold");
  const { cursor } = await snapshot(hub, alice);
  const stopped = await placed(hub, alice, "stop", "alice-stop");
  // The feed tells of a further control on work that was held already.
  const changes = await ask(
    hub,
    "feed",
    "/feed/changes",
    alice,
    frame("viewer.changes", { cursor }),
  );
  const { updates } = changes.payload as unknown as ViewerBatchReply["payload"];
  expect(updates[0]?.holds).toHaveLength(3);

  const { holds } = await rowOf(hub, alice);
  const at = scratch.clock.now();
  expect(holds).toEqual(
    expect.arrayContaining([
      { holdId: holdNamed("admin-1"), kind: "hold", placedBy: "administrator" },
      {
        holdId: holdNamed(bobs),
        kind: "hold",
        placedBy: "viewer",
        placedAtMs: at,
      },
      {
        holdId: holdNamed(stopped),
        kind: "stop",
        placedBy: "viewer",
        placedAtMs: at,
      },
    ]),
  );
  expect(holds).toHaveLength(3);
  // The names tell nobody who placed a hold.
  expect(JSON.stringify(holds)).not.toMatch(/bob|admin-1/);

  const own = await control(hub, alice, "release", "one", {
    holdId: holdNamed(stopped),
  });
  expect(own.status).toBe(200);
  expect(inForce(hub)).toEqual(["admin-1", bobs].sort());
  expect(await rowOf(hub, alice)).toMatchObject({ blockerKinds: ["hold"] });
  expect(await holdIds(hub, alice)).toEqual(
    ["admin-1", bobs].map(holdNamed).sort(),
  );

  for (const holdId of [bobs, "admin-1"].map(holdNamed))
    expect(
      (await control(hub, alice, "release", holdId, { holdId })).status,
    ).toBe(200);
  expect(inForce(hub)).toEqual([]);
  expect(await rowOf(hub, alice)).not.toHaveProperty("holds");
});

test("a release that names no hold lifts nothing, however few there are", async () => {
  using scratch = enrollmentScratch();
  const { hub, alice, bob } = await open(scratch);
  await using _ = hub;
  const unnamed = async (key: string, code = "work-stopped") => {
    const reply = await control(hub, alice, "release", key);
    expect(reply).toEqual(refused(409, code));
    return (reply.payload as unknown as { reason: string }).reason;
  };
  // The card was empty when it was drawn; somebody else held the work since.
  const only = await placed(hub, bob, "hold", "first");
  const one = await unnamed("only");
  expect(one).toContain("1 hold or stop is in force");
  expect(one).toContain("holdId");
  expect(inForce(hub)).toEqual([only]);

  const other = await placed(hub, alice, "stop", "second");
  expect(await unnamed("several")).toContain("2 holds or stops are in force");
  expect(inForce(hub)).toEqual([only, other].sort());

  for (const requestId of [only, other])
    expect(
      (
        await control(hub, alice, "release", `lift-${requestId}`, {
          holdId: holdNamed(requestId),
        })
      ).status,
    ).toBe(200);
  expect(await unnamed("none", "stale-revision")).toContain(
    "No hold or stop is in force",
  );
});

test("a release refuses a hold that another one has replaced", async () => {
  using scratch = enrollmentScratch();
  const { hub, alice, bob } = await open(scratch);
  await using _ = hub;
  const shown = await placed(hub, alice, "hold", "shown");
  expect(
    (await control(hub, bob, "release", "bob", { holdId: holdNamed(shown) }))
      .status,
  ).toBe(200);
  const next = await placed(hub, bob, "hold", "next");
  for (const holdId of [shown, holdNamed(shown), "never-placed"])
    expect(
      await control(hub, alice, "release", `stale-${holdId}`, { holdId }),
    ).toEqual(refused(409, "stale-revision"));
  expect(inForce(hub)).toEqual([next]);
});

test("the stop of an attempt names it, and never ends one that nobody was shown", async () => {
  using scratch = enrollmentScratch();
  const { hub, alice } = await open(scratch);
  await using _ = hub;
  expect(await rowOf(hub, alice)).toMatchObject({ attempt: 1 });
  const stop = (key: string, extra: object) =>
    control(hub, alice, "stop", key, { scope: "attempt", ...extra });
  const unnamed = await stop("unnamed", {});
  expect(unnamed).toEqual(refused(400, "invalid-request"));
  expect(unnamed.payload).toMatchObject({
    reason: expect.stringContaining("The newest is attempt 1"),
  });
  expect(await stop("other", { attempt: 2 })).toEqual(
    refused(409, "stale-revision"),
  );
  expect(inForce(hub)).toEqual([]);
  expect((await stop("named", { attempt: 1 })).status).toBe(200);
  expect(inForce(hub)).toHaveLength(1);
  // The stop of the whole drive is about the work, whichever attempt runs.
  expect((await control(hub, alice, "stop", "drive")).status).toBe(200);
});

test("two people, a double press and a lost answer lift one hold once", async () => {
  using scratch = enrollmentScratch();
  const { hub, alice, bob } = await open(scratch);
  await using _ = hub;
  const holdId = holdNamed(await placed(hub, bob, "hold", "hold"));
  const both = await Promise.all([
    control(hub, alice, "release", "alice", { holdId }),
    control(hub, bob, "release", "bob", { holdId }),
  ]);
  expect(both.map(({ status }) => status).sort()).toEqual([200, 409]);
  expect(both).toContainEqual(refused(409, "stale-revision"));

  const second = await placed(hub, bob, "hold", "again");
  const press = () =>
    control(hub, alice, "release", "press", { holdId: holdNamed(second) });
  const [one, two] = await Promise.all([press(), press()]);
  expect(one.status).toBe(200);
  expect(two.payload).toEqual(one.payload);

  // The answer was lost. Meanwhile the work was held again.
  const third = await placed(hub, bob, "hold", "third");
  expect((await press()).payload).toMatchObject({
    requestId: (one.payload as unknown as { requestId: string }).requestId,
  });
  expect(inForce(hub)).toEqual([third]);
  expect(
    await control(hub, alice, "release", "press", { holdId: holdNamed(third) }),
  ).toEqual(refused(409, "key-reused"));
});

test("an administrator's hold is releasable whatever its request is called", async () => {
  using scratch = enrollmentScratch();
  const { hub, alice } = await open(scratch);
  await using _ = hub;
  const requestId = `freeze until the review ${"x".repeat(200)}`;
  await hub.hub.recordWorkControl({ ...adminHold(requestId), target: WORK });
  await placed(hub, alice, "hold", "own");
  const named = (await rowOf(hub, alice)).holds?.find(
    ({ placedBy }) => placedBy === "administrator",
  );
  assert(named);
  expect(named.holdId).toMatch(/^hold:[0-9a-f]{32}$/);
  // A request that is called like the name of another is told apart from it.
  await hub.hub.recordWorkControl({
    ...adminHold(named.holdId),
    target: WORK,
  });
  expect(
    (await control(hub, alice, "release", "r", { holdId: named.holdId }))
      .status,
  ).toBe(200);
  expect(inForce(hub)).not.toContain(requestId);
  expect(inForce(hub)).toContain(named.holdId);
  expect(inForce(hub)).toHaveLength(2);
});

test("naming a hold gives nobody a right they lack", async () => {
  using scratch = enrollmentScratch();
  const { hub, alice } = await open(scratch);
  await using _ = hub;
  const placedId = await placed(hub, alice, "hold", "hold");
  const holdId = holdNamed(placedId);
  const issued = await tokens(hub, alice, "issue", issue("read-only"));
  expect(
    await control(hub, bearer(issued.payload.token), "release", "reader", {
      holdId,
    }),
  ).toEqual(refused(403, "outside-scope"));
  expect(inForce(hub)).toEqual([placedId]);
});

test("a row that only a label holds has nothing to release", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await keep(hub, scratch.clock.now(), { hold: true });
  const alice = { ...(await browser(hub)), ...ASKS };
  const pull = (await snapshot(hub, alice)).rows.find(
    ({ workId }) => workId === PULL,
  );
  expect(pull).toMatchObject({ blockerKinds: ["hold"], holds: [] });
});

test("a viewer that does not ask reads rows without the names", async () => {
  using scratch = enrollmentScratch();
  const { hub, alice } = await open(scratch);
  await using _ = hub;
  await placed(hub, alice, "hold", "hold");
  const { "x-jig-shown-occurrence": _asks, ...older } = alice;
  expect(await rowOf(hub, older)).toMatchObject({ blockerKinds: ["hold"] });
  expect(await rowOf(hub, older)).not.toHaveProperty("holds");
  expect(await rowOf(hub, older)).not.toHaveProperty("attempt");
});

test("a decision about a publication names the Inbox item it was made on", async () => {
  using scratch = enrollmentScratch();
  const verified: string[] = [];
  await using hub = await openHub(scratch, "hub", {
    repositories,
    dashboardApprovalHosts: verified,
  });
  const host = await claimedWork(hub, scratch);
  const [enrollment] = hub.hub.enrollments();
  assert(enrollment);
  verified.push(enrollment.hostId);
  for (const viewer of ["front:alice@example.com", "front:bob@example.com"])
    await hub.admin.allowViewer({
      ...terms,
      viewer,
      capabilities: ["work.read", "work.operate", "fleet.read"],
      fleetScope: "all",
    });
  const alice = { ...(await browser(hub)), ...ASKS };
  const propose = async (approvalId: string, body: string, key = "") => {
    const preview = {
      commit: "a".repeat(40),
      title: "The result",
      body,
      files: ["README.md"],
      protectedFiles: [],
      diff: "+line",
    };
    const digest = digestOf(publicationPreviewBytes(preview));
    await host.report(
      {
        resultKind: "proposal",
        outcome: "proposed",
        idempotencyKey: `proposal-${approvalId}${key}`,
        approvalId,
        patchDigest: digestOf(body),
        publicationPreview: { ...preview, digest },
      },
      crypto.randomUUID(),
    );
    return digest;
  };
  const post = (verb: "show" | "decide", payload: object, who = alice) =>
    ask(
      hub,
      "feed",
      `/feed/work/publication/${verb}`,
      who,
      frame(`work.publication.${verb}`, { workId: WORK, ...payload }),
    );
  const shown = async (who?: typeof alice) =>
    (await post("show", {}, who))
      .payload as unknown as PublicationShowReply["payload"];
  const card = async () =>
    (await snapshotInbox(hub, alice)).find(
      ({ category }) => category === "review-ready",
    )?.occurrenceId;

  await propose("a".repeat(24), "First");
  const first = await card();
  assert(first);
  expect(await shown()).toMatchObject({ occurrenceId: first });
  const { "x-jig-shown-occurrence": _asks, ...older } = alice;
  expect(await shown(older as typeof alice)).not.toHaveProperty("occurrenceId");

  // The host revises its result and keeps the approval it asked for.
  const revised = await propose("a".repeat(24), "Revised", "-revised");
  const third = await card();
  expect(third).not.toBe(first);
  expect(await shown()).toMatchObject({ occurrenceId: third });
  expect(
    await post("decide", {
      attempt: 1,
      digest: revised,
      action: "approve",
      expectedOccurrenceId: first,
      idempotencyKey: "revised",
    }),
  ).toEqual(refused(409, "stale-revision"));

  // The card stays on screen while the host replaces its result.
  const digest = await propose("b".repeat(24), "Second");
  const second = await card();
  expect(second).not.toBe(first);
  const approve = { attempt: 1, digest, action: "approve" };
  expect(
    await post("decide", {
      ...approve,
      expectedOccurrenceId: first,
      idempotencyKey: "stale",
    }),
  ).toEqual(refused(409, "stale-revision"));
  expect(await shown()).not.toHaveProperty("decision");
  const press = {
    ...approve,
    expectedOccurrenceId: second,
    idempotencyKey: "press",
  };
  const accepted = await post("decide", press);
  expect(accepted.status).toBe(200);
  expect((await post("decide", press)).payload).toEqual(accepted.payload);
  // An app from before the name still decides on the digest it read.
  expect(
    (await post("decide", { ...approve, idempotencyKey: "older" })).status,
  ).toBe(200);

  // Alice's page still shows this approval while Bob takes it back and gives
  // his own. Her withdrawal is about the one she was shown.
  const approved = (await shown()).occurrenceId;
  const decide = (action: string, key: string, seen?: string, who = alice) =>
    post(
      "decide",
      {
        attempt: 1,
        digest,
        action,
        expectedOccurrenceId: seen,
        idempotencyKey: key,
      },
      who,
    );
  const bob = { ...(await browser(hub, asBob)), ...ASKS };
  expect((await decide("withdraw", "bob-1", approved, bob)).status).toBe(200);
  const waiting = await card();
  expect(waiting).not.toBe(second);
  expect((await decide("approve", "bob-2", waiting, bob)).status).toBe(200);
  expect(await decide("withdraw", "alice-1", approved)).toEqual(
    refused(409, "stale-revision"),
  );
  expect(await shown()).toMatchObject({
    decision: { state: "approved", actor: expect.stringContaining("bob") },
  });
  expect(
    (await decide("withdraw", "alice-2", (await shown()).occurrenceId)).status,
  ).toBe(200);
});

async function snapshotInbox(hub: TestHub, who: Headers) {
  const reply = await ask(
    hub,
    "feed",
    "/feed/snapshot",
    who,
    frame("viewer.snapshot", { views: ["inbox"] }),
  );
  return (reply.payload as unknown as ViewerSnapshotReply["payload"]).inbox;
}

test("a merge names the ready head its card showed, and a held one what holds it", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch, {
    merge: { readiness: () => ({ identityReady: true }) },
  });
  await hub.admin.allowViewer({
    ...mergeTerms,
    capabilities: ["work.read", "work.merge", "work.operate"],
  });
  await keep(hub, scratch.clock.now(), { paths: ["src/widget.ts"] });
  const alice = { ...(await browser(hub)), ...DESKTOP, ...ASKS };
  const read = async (who: Headers = alice, workIds = [PULL]) => {
    const { payload } = await browserPost(hub, who, "show", { workIds });
    const [item] = (payload as unknown as MergeStatusReply["payload"]).items;
    assert(item);
    return item;
  };
  const before = await read();
  expect(before.occurrenceId).toMatch(/^merge-ready:/);
  expect((await read(alice, [ISSUE])).occurrenceId).toBe(
    before.occurrenceId as string,
  );
  const ready = (await snapshotInbox(hub, alice)).find(
    ({ category }) => category === "merge-ready",
  );
  expect(ready?.occurrenceId).toBe(before.occurrenceId as string);

  // The same head, read again: another base, another check, another review.
  scratch.advance(1_000);
  await keep(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
    base: "d".repeat(40),
  });
  const reread = await read();
  expect(reread.headSha).toBe(before.headSha as string);
  expect(reread.evidenceRevision).not.toBe(before.evidenceRevision);
  expect(reread.occurrenceId).not.toBe(before.occurrenceId);
  expect(
    await browserPost(hub, alice, "wish", {
      ...wish(reread.evidenceRevision),
      expectedOccurrenceId: before.occurrenceId,
    }),
  ).toEqual(refused(409, "stale-revision"));
  expect((await read()).wish).toBeUndefined();

  const head = "c".repeat(40);
  scratch.advance(1_000);
  await keep(hub, scratch.clock.now(), { paths: ["src/widget.ts"], head });
  const after = await read();
  expect(after.occurrenceId).not.toBe(before.occurrenceId);
  const current = wish(after.evidenceRevision, { expectedHeadSha: head });
  expect(
    await browserPost(hub, alice, "wish", {
      ...current,
      expectedOccurrenceId: before.occurrenceId,
    }),
  ).toEqual(refused(409, "stale-revision"));
  expect((await read()).wish).toBeUndefined();

  await hub.hub.recordWorkControl({ ...adminHold("admin-1"), target: PULL });
  expect((await read()).releases).toMatchObject([
    {
      workId: PULL,
      holds: [
        {
          holdId: holdNamed("admin-1"),
          kind: "hold",
          placedBy: "administrator",
        },
      ],
    },
  ]);
  const { "x-jig-shown-occurrence": _asks, ...older } = alice;
  const plain = await read(older);
  expect(plain).not.toHaveProperty("occurrenceId");
  expect(plain.releases?.[0]).toBeDefined();
  expect(plain.releases?.[0]).not.toHaveProperty("holds");
});
