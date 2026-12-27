// Scope: what a person can ask for once the repair rounds of a pull request
// stopped: exactly one more round at the commit the card shows, or no more
// until a person releases the stop.
import { strict as assert } from "node:assert";
import { copyFileSync, rmSync } from "node:fs";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type {
  ViewerBatchReply,
  ViewerSnapshotReply,
} from "../../packages/protocol/src/contract/entry.ts";
import { copyDatabase } from "../../packages/hub/src/storage/copy.ts";
import { sourceItemOf } from "../../packages/hub/src/storage/index.ts";
import { canonicalJson } from "../../packages/hub/src/storage/records.ts";
import {
  handedOff,
  HEAD_B,
  type On,
  oneMore,
  PAGE,
  redPull,
  release,
  snapshot,
  stopHere,
} from "./hub-round-requests-fixture.ts";
import { askChanges, askSnapshot, HEAD_A } from "./hub-viewer-inbox-fixture.ts";
import {
  ask,
  bearer,
  browser,
  frame,
  HOUR,
  refused,
  terms,
} from "./hub-viewer-requests.ts";
import { decryptPush, makeDevice, pushOf } from "./hub-web-push-fixture.ts";
import { MINUTE, PULL, storeWork, WIDGETS } from "./hub-work-fixture.ts";

test("one more round leads to one round, also when two people press", async () => {
  await using on = await handedOff();
  const { hub } = on;
  const shown = await snapshot(hub);
  expect(shown.card).toMatchObject({
    summary: "Two repair rounds made no progress: PR #7 · Fix flaky repair",
    occurrenceId: expect.stringMatching(/^one-more-round:/),
  });
  expect(on.due()).toEqual([]);

  await hub.admin.allowViewer({ ...terms, viewer: "front:bob@example.com" });
  const alice = await browser(hub);
  const bob = await browser(hub, {
    ...alice,
    "x-jig-viewer": "bob@example.com",
  });
  const first = await oneMore(on, shown, "press-1", alice);
  expect(first.status).toBe(200);
  // The same press again is the same request, and another one is refused.
  expect(await oneMore(on, shown, "press-1", alice)).toMatchObject({
    status: 200,
    payload: first.payload,
  });
  expect(await oneMore(on, shown, "press-2", alice)).toEqual(
    refused(409, "stale-revision"),
  );
  expect(await oneMore(on, shown, "press-1", bob)).toEqual(
    refused(409, "stale-revision"),
  );

  expect((await snapshot(hub)).card).toBeUndefined();
  await on.read();
  expect(on.due()).toEqual([PULL]);
  expect(await on.offer()).toMatchObject({ ok: true, changed: true });
  expect(await on.offer()).toMatchObject({
    ok: false,
    code: "already-offered",
  });
  const end = await on.claim();
  expect(await on.offer()).toMatchObject({ ok: false });
  await end();
  await on.read();

  // The round is spent: a new card waits, and the old one starts nothing.
  expect(on.due()).toEqual([]);
  const again = await snapshot(hub);
  expect(again.card?.occurrenceId).toMatch(/^one-more-round:/);
  expect(again.card?.occurrenceId).not.toBe(shown.card?.occurrenceId);
  expect(
    await oneMore(on, { ...again, card: shown.card }, "press-3", alice),
  ).toEqual(refused(409, "stale-revision"));

  using db = new Database(hub.config.databasePath, { readonly: true });
  expect(
    db
      .query("SELECT actor,action FROM control_request WHERE target=?")
      .all(PULL),
  ).toEqual([{ actor: "front:alice:40example.com", action: "retry" }]);
});

test("one more round is refused for another head, and an earlier ask ends with its head", async () => {
  await using on = await handedOff();
  const shown = await snapshot(on.hub);
  const alice = await browser(on.hub);
  await on.read("open", HEAD_B);
  expect(await oneMore(on, shown, "late", alice)).toEqual(
    refused(409, "stale-revision"),
  );
  await on.read("open", HEAD_A);
  expect((await oneMore(on, shown, "now", alice)).status).toBe(200);
  await on.read();
  expect(on.due()).toEqual([PULL]);
});

test("one more round starts where hosts kept finding the pull request held", async () => {
  await using on = await redPull();
  for (let round = 0; round < 3; round += 1) {
    await on.read();
    await on.refuseAtSource();
  }
  await on.read();
  expect(on.due()).toEqual([]);
  const shown = await snapshot(on.hub);
  expect(shown.card?.summary).toStartWith("Machines find it held or closed");
  expect((await oneMore(on, shown, "ask", await browser(on.hub))).status).toBe(
    200,
  );
  await on.read();
  // The refusals before the press do not count against the request.
  for (const _refusal of [1, 2, 3]) {
    expect(on.due()).toEqual([PULL]);
    await on.refuseAtSource();
    await on.read();
  }
  expect(on.due()).toEqual([]);
});

test("one more round starts nothing while a round runs", async () => {
  await using on = await handedOff();
  const shown = await snapshot(on.hub);
  const alice = await browser(on.hub);
  expect((await oneMore(on, shown, "first", alice)).status).toBe(200);
  await on.read();
  expect(await on.offer()).toMatchObject({ ok: true });
  await on.claim();
  const running = await snapshot(on.hub);
  expect(running.row?.state).toBe("running");
  expect(
    await oneMore(on, { ...running, card: shown.card }, "second", alice),
  ).toEqual(refused(409, "budget-exhausted"));
  expect(on.due()).toEqual([]);
});

test("one more round starts nothing while nobody knows how a push ended", async () => {
  await using on = await handedOff();
  const { hub } = on;
  const shown = await snapshot(hub);
  const settle = (status: string) =>
    storeWork(hub, (db) => {
      db.run(
        `INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,
           target_body,digest,expires_ms,status,evidence,consumed_ms)
         VALUES ('work','push-1',?,2,?,'git.push','{}','digest',1,?,'{}',1)
         ON CONFLICT(p,reservation) DO UPDATE SET status=excluded.status`,
        [PULL, "e".repeat(32), status],
      );
    });
  settle("escalated");
  const alice = await browser(hub);
  expect(await oneMore(on, shown, "unknown", alice)).toEqual(
    refused(409, "budget-exhausted"),
  );
  expect(on.due()).toEqual([]);

  // Asked for before, it waits as well.
  settle("confirmed-absent");
  expect((await oneMore(on, shown, "known", alice)).status).toBe(200);
  await on.read();
  settle("possibly-sent");
  expect(on.due()).toEqual([]);
  expect(await on.offer()).toMatchObject({ ok: false });
  settle("confirmed-absent");
  expect(on.due()).toEqual([PULL]);
});

test("a stop survives a restart, stands in Work, and its release starts no round", async () => {
  await using on = await handedOff();
  const { hub } = on;
  const alice = await browser(hub);
  expect((await stopHere(on, "stop", alice)).status).toBe(200);
  await hub.restart(Number(new URL(hub.pin.hubUrl).port));
  await on.read();
  const stopped = await snapshot(hub);
  expect(stopped.inbox).toEqual([]);
  expect(on.due()).toEqual([]);
  expect(stopped.row).toMatchObject({
    state: "stopped",
    blockerKinds: expect.arrayContaining(["stopped"]),
    reason: expect.stringContaining("Stopped until a person releases it."),
    holds: [{ kind: "stop", placedBy: "viewer" }],
  });

  expect((await release(on, stopped, await browser(hub))).status).toBe(200);
  expect(on.due()).toEqual([]);
  expect((await snapshot(hub)).card).toBeDefined();
});

test.each(["with the stop in it", "older than the stop"])(
  "a stop survives the restore of a backup %s, and its release lets a person ask again",
  async (backup) => {
    await using on = await handedOff();
    const { hub, scratch } = on;
    const { databasePath } = hub.config;
    const image = `${databasePath}.backup`;
    if (backup === "older than the stop") copyDatabase(databasePath, image);
    expect((await stopHere(on, "stop", await browser(hub))).status).toBe(200);
    const placed = (await snapshot(hub)).row?.holds;
    expect(placed).toMatchObject([{ kind: "stop", placedBy: "viewer" }]);
    if (backup === "with the stop in it") copyDatabase(databasePath, image);

    await hub.restart(0, "restore", () => {
      for (const suffix of ["", "-wal", "-shm"])
        rmSync(databasePath + suffix, { force: true });
      copyFileSync(image, databasePath);
    });
    // Past the minutes in which a restored Hub offers nothing at all.
    scratch.advance(HOUR);
    await on.read();
    const stopped = await snapshot(hub);
    expect(stopped.inbox).toEqual([]);
    expect(stopped.row).toMatchObject({
      state: "stopped",
      blockerKinds: expect.arrayContaining(["stopped"]),
      reason: expect.stringContaining("Stopped until a person releases it."),
      holds: placed,
    });
    expect(on.due()).toEqual([]);
    expect(await on.offer()).toMatchObject({ ok: false });

    const alice = await browser(hub);
    expect((await release(on, stopped, alice)).status).toBe(200);
    const released = await snapshot(hub);
    expect(released.row?.holds ?? []).toEqual([]);
    expect(released.card).toBeDefined();
    expect(on.due()).toEqual([]);
    scratch.advance(1);
    expect((await oneMore(on, released, "ask", alice)).status).toBe(200);
    await on.read();
    expect(on.due()).toEqual([PULL]);
  },
);

test("a stop ends a round that a person asked for before it", async () => {
  await using on = await handedOff();
  const { hub, scratch } = on;
  const alice = await browser(hub);
  const shown = await snapshot(hub);
  expect((await oneMore(on, shown, "ask", alice)).status).toBe(200);
  scratch.advance(1);
  expect((await stopHere(on, "stop", alice)).status).toBe(200);
  expect(on.due()).toEqual([]);
  scratch.advance(1);
  expect((await release(on, await snapshot(hub), alice)).status).toBe(200);
  expect(on.due()).toEqual([]);

  // A person can ask again, for the same commit.
  const again = await snapshot(hub);
  scratch.advance(1);
  expect((await oneMore(on, again, "ask-again", alice)).status).toBe(200);
  await on.read();
  expect(on.due()).toEqual([PULL]);
});

test("only a person who may operate the work can ask for a round or stop", async () => {
  await using on = await handedOff();
  const { hub } = on;
  const shown = await snapshot(hub);
  await hub.admin.allowViewer({ ...terms, viewer: "service:bot" });
  const { token } = await hub.admin.issueToken({
    viewer: "service:bot",
    tokenClass: "service-read",
    label: "bot",
    lifetimeMs: HOUR,
  });
  expect((await oneMore(on, shown, "bot", bearer(token))).status).toBe(403);
  expect((await stopHere(on, "bot", bearer(token))).status).toBe(403);
  await hub.admin.allowViewer({ ...terms, capabilities: ["work.read"] });
  const reader = await browser(hub);
  expect((await oneMore(on, shown, "reader", reader)).status).toBe(403);
  expect((await stopHere(on, "reader", reader)).status).toBe(403);
  expect(on.due()).toEqual([]);
  expect((await snapshot(hub)).card).toBeDefined();
});

test.each(["merged", "closed"] as const)(
  "the card leaves once the pull request was %s elsewhere, and a round asked for never starts",
  async (state) => {
    await using on = await handedOff();
    const shown = await snapshot(on.hub);
    expect(shown.card).toBeDefined();
    expect(
      (await oneMore(on, shown, "ask", await browser(on.hub))).status,
    ).toBe(200);
    await on.read(state);
    const after = await snapshot(on.hub);
    expect(after.card).toBeUndefined();
    expect(on.due()).toEqual([]);
    expect(await oneMore(on, shown, "late", await browser(on.hub))).toEqual(
      refused(409, "stale-revision"),
    );
  },
);

/** Only a person who may see the machine reads what it wrote. */
const seesMachines = ({ hub }: Pick<On, "hub">) =>
  hub.admin.allowViewer({
    ...terms,
    capabilities: [...terms.capabilities, "fleet.read"],
    fleetScope: "all",
  });

test("the card carries what the last round said", async () => {
  await using on = await handedOff("outside-scope: The fix is elsewhere.");
  await seesMachines(on);
  expect((await snapshot(on.hub)).card).toMatchObject({
    attemptDecline: "outside-scope: The fix is elsewhere.",
  });
});

test("a pull request that never had a round can be stopped and released", async () => {
  await using on = await redPull();
  const { hub } = on;
  const alice = await browser(hub);
  expect((await stopHere(on, "stop", alice)).status).toBe(200);
  const stopped = await snapshot(hub);
  expect(stopped.row?.state).toBe("stopped");
  expect(on.due()).toEqual([]);
  expect((await release(on, stopped, alice)).status).toBe(200);
  expect(on.due()).toEqual([PULL]);
  expect(await on.offer()).toMatchObject({ ok: true, changed: true });
});

/** Keep that the Hub tried to read the pull request now, and could not. */
async function failedRead({ hub, scratch }: Pick<On, "hub" | "scratch">) {
  const ref = sourceItemOf(PULL);
  assert(ref);
  const captured = hub.hub.captureSourceTarget({
    partition: ref.partition,
    target: ref.item,
  });
  expect(
    await hub.hub.recordReadinessAttempt({
      ...captured,
      atMs: scratch.clock.now(),
      sent: false,
    }),
  ).toMatchObject({ ok: true });
}

/** An hour in which GitHub answers each read, but not whether the pull request
 * can be merged. Returns when the first of these answers came. */
async function lackEvidence(
  { read, scratch }: Pick<On, "read" | "scratch">,
  headSha = HEAD_A,
) {
  const lacking = { mergeable: "UNKNOWN" } as const;
  await read("open", headSha, lacking);
  const since = scratch.clock.now();
  while (scratch.clock.now() < since + HOUR) {
    scratch.advance(MINUTE - 1000);
    await read("open", headSha, lacking);
  }
  return since;
}

/** A pull request the Hub could not read enough of for an hour. */
async function unread(rounds = 0, said?: string) {
  const on = rounds ? await handedOff(said) : await redPull();
  const since = await lackEvidence(on);
  return { ...on, fail: () => failedRead(on), since };
}

test("a pull request that Jig could not read says so, and one more round reads it first", async () => {
  const on = await unread();
  await using _hub = on;
  const { hub } = on;
  const alice = await browser(hub);
  const shown = await snapshot(hub);
  const since = Temporal.Instant.fromEpochMilliseconds(on.since).toString();
  expect(shown.card).toMatchObject({
    summary: `Jig could not read enough of it from GitHub since ${since} — needs a person: PR #7 · Fix flaky repair`,
    occurrenceId: expect.stringMatching(/^one-more-round:/),
  });
  expect(on.due()).toEqual([]);
  expect((await oneMore(on, shown, "ask", alice)).status).toBe(200);
  expect(on.asked).toEqual(["sample/widgets#7 now"]);
  expect((await snapshot(hub)).card).toBeUndefined();
  expect(on.due()).toEqual([]);
  expect(await oneMore(on, shown, "again", alice)).toEqual(
    refused(409, "stale-revision"),
  );

  await on.read();
  expect(on.due()).toEqual([PULL]);
  expect(await on.offer()).toMatchObject({ ok: true, changed: true });
});

test("the read that a person asked for may come after the limits and still starts one round", async () => {
  const on = await unread(2);
  await using _hub = on;
  const shown = await snapshot(on.hub);
  expect((await oneMore(on, shown, "ask", await browser(on.hub))).status).toBe(
    200,
  );
  await on.read();
  expect(on.due()).toEqual([PULL]);
  expect(await on.offer()).toMatchObject({ ok: true });
  await (await on.claim())();
  await on.read();
  expect(on.due()).toEqual([]);
  expect((await snapshot(on.hub)).card?.summary).toStartWith(
    "Two repair rounds made no progress",
  );
});

test("the card comes back an hour after the press when the read still fails", async () => {
  const on = await unread();
  await using _hub = on;
  const { hub, scratch } = on;
  const alice = await browser(hub);
  const shown = await snapshot(hub);
  scratch.advance(MINUTE);
  expect((await oneMore(on, shown, "ask", alice)).status).toBe(200);
  await on.fail();
  const started = (await askSnapshot(hub, { views: ["work", "inbox"] }, PAGE))
    .payload as unknown as ViewerSnapshotReply["payload"];
  scratch.advance(HOUR - 1);
  expect((await snapshot(hub)).card).toBeUndefined();
  scratch.advance(1);
  // Only the time has passed, so the feed must wake for it by itself.
  const answer = await askChanges(hub, { cursor: started.cursor }, PAGE);
  const { inboxUpdates } =
    answer.payload as unknown as ViewerBatchReply["payload"];
  expect(inboxUpdates).toEqual([
    expect.objectContaining({
      summary: shown.card?.summary,
      createdAtMs: scratch.clock.now(),
    }),
  ]);
  const back = await snapshot(hub);
  expect(back.card?.inboxId).not.toBe(shown.card?.inboxId);
  expect((await oneMore(on, back, "once-more", alice)).status).toBe(200);
  expect((await snapshot(hub)).card).toBeUndefined();
});

test("each card that comes back after an expired wait sends one push notice", async () => {
  const device = makeDevice();
  const sent: string[] = [];
  await using on = await redPull(async ({ body }) => {
    const { kind, path } = decryptPush(body, device);
    sent.push(`${kind} ${path}`);
    return { status: 201, retryAfterHeader: null };
  });
  const { hub, scratch } = on;
  const alice = await browser(hub);
  const subscribed = await ask(
    hub,
    "feed",
    "/feed/push/subscribe",
    alice,
    frame("push.subscribe", {
      endpoint: "https://fcm.googleapis.com/alice/phone",
      keys: device.keys,
      eventKinds: ["need-parked"],
    }),
  );
  expect(subscribed.status).toBe(200);
  const notice = `need-parked /#work/${encodeURIComponent(PULL)}`;
  const notices = async () => {
    await pushOf(hub).flush();
    return sent;
  };

  await lackEvidence(on);
  expect(await notices()).toEqual([notice]);
  const told = [notice];
  for (const press of ["first", "second"]) {
    // Another read of the same expired wait tells nobody again.
    scratch.advance(MINUTE);
    await on.read("open", HEAD_A, { mergeable: "UNKNOWN" });
    expect(await notices()).toEqual(told);

    const shown = await snapshot(hub);
    expect((await oneMore(on, shown, press, alice)).status).toBe(200);
    await failedRead(on);
    scratch.advance(HOUR - 1);
    expect(await notices()).toEqual(told);
    // Only the time has passed when the card is back.
    scratch.advance(1);
    told.push(notice);
    expect(await notices()).toEqual(told);
    await failedRead(on);
    expect(await notices()).toEqual(told);
  }
});

test("a card of an earlier head asks for nothing at a later one that Jig could not read either", async () => {
  const on = await unread();
  await using _hub = on;
  const { hub } = on;
  const alice = await browser(hub);
  const earlier = await snapshot(hub);
  await lackEvidence(on, HEAD_B);
  const later = await snapshot(hub);
  expect(later.card?.occurrenceId).toStartWith("one-more-round:");
  expect(
    await oneMore(on, { ...later, card: earlier.card }, "earlier", alice),
  ).toEqual(refused(409, "stale-revision"));
  expect((await snapshot(hub)).card).toEqual(later.card);
  expect((await oneMore(on, later, "later", alice)).status).toBe(200);
});

test("storage itself refuses one more round to a service", async () => {
  await using on = await handedOff();
  const { card } = await snapshot(on.hub);
  const decide = (principalKind: "human" | "service") =>
    on.hub.hub.decideViewerWork(`direct-${principalKind}`, (rows) => ({
      value: rows.record({
        action: "retry",
        principalId: `viewer-${principalKind}`,
        principalKind,
        key: principalKind,
        payloadDigest: "digest",
        requestId: `direct-${principalKind}`,
        requestRevision: 1,
        workId: PULL,
        repoId: WIDGETS.repoId,
        attempt: null,
        arguments: { expectedInboxId: card?.occurrenceId },
        reason: null,
        outcome: {},
      }),
      keep: true,
    }));
  expect(await decide("service")).toEqual({
    ok: true,
    value: { ok: false, code: "person-required" },
  });
  expect(on.due()).toEqual([]);
  expect(await decide("human")).toEqual({ ok: true, value: undefined });
  await on.read();
  expect(on.due()).toEqual([PULL]);
});

test("one more round waits for a read that began after the press", async () => {
  await using on = await handedOff();
  const { hub, scratch } = on;
  const alice = await browser(hub);
  const shown = await snapshot(hub);
  // The last read began in this very millisecond, before the press. Its facts
  // are still fresh, and start nothing.
  expect((await oneMore(on, shown, "ask", alice)).status).toBe(200);
  expect(on.due()).toEqual([]);
  expect(await on.offer()).toMatchObject({ ok: false });
  expect((await snapshot(hub)).card).toBeUndefined();

  // While no read succeeds nobody can help, so no card comes and the request
  // stands. Work says since when, and the next read starts the round.
  await failedRead(on);
  scratch.advance(3 * HOUR);
  const waiting = await snapshot(hub);
  expect(waiting.card).toBeUndefined();
  expect(waiting.row?.reason).toContain("Jig has not read the pull request");
  expect(on.due()).toEqual([]);
  await on.read();
  expect(on.due()).toEqual([PULL]);
});

test("the card comes back when an hour of answers after the press lacked evidence", async () => {
  await using on = await handedOff();
  const shown = await snapshot(on.hub);
  const alice = await browser(on.hub);
  expect((await oneMore(on, shown, "ask", alice)).status).toBe(200);
  await lackEvidence(on);
  const back = await snapshot(on.hub);
  expect(back.card?.summary).toContain("could not read enough of it");
  expect(back.card?.occurrenceId).toBe(shown.card?.occurrenceId);
  expect(on.due()).toEqual([]);
  // The request still stands, and so does a second press.
  expect((await oneMore(on, back, "once-more", alice)).status).toBe(200);
  await on.read();
  expect(on.due()).toEqual([PULL]);
});

test("another head ends a request for good, also when the earlier one returns", async () => {
  await using on = await handedOff();
  const shown = await snapshot(on.hub);
  const alice = await browser(on.hub);
  expect((await oneMore(on, shown, "ask", alice)).status).toBe(200);
  await on.read("open", HEAD_B);
  await on.read("open", HEAD_A);
  expect(on.due()).toEqual([]);
  const back = await snapshot(on.hub);
  expect(back.card?.occurrenceId).toBe(shown.card?.occurrenceId);
  expect((await oneMore(on, back, "again", alice)).status).toBe(200);
  await on.read();
  expect(on.due()).toEqual([PULL]);
});

test.each([
  ["another head", "open", HEAD_B],
  ["a close", "closed", HEAD_A],
] as const)(
  "a request that %s ended stays ended once the Hub drops that read",
  async (_ending, state, headSha) => {
    await using on = await handedOff();
    const { hub, scratch } = on;
    const shown = await snapshot(hub);
    expect((await oneMore(on, shown, "ask", await browser(hub))).status).toBe(
      200,
    );
    await on.read(state, headSha);
    await on.read();
    expect(on.due()).toEqual([]);

    scratch.advance(30 * 24 * HOUR);
    await on.read();
    const ref = sourceItemOf(PULL);
    assert(ref);
    using db = new Database(hub.config.databasePath, { readonly: true });
    const reads = () =>
      db.query("SELECT 1 FROM observation WHERE source='forge'").all().length;
    for (let pass = 0; reads() > 1 && pass < 100; pass += 1)
      await hub.hub.maintainMeasurements(ref.partition);
    expect(reads()).toBe(1);
    expect(on.due()).toEqual([]);
    expect((await snapshot(hub)).card?.occurrenceId).toBe(
      shown.card?.occurrenceId,
    );
  },
);

test.each(["work", "target"] as const)(
  "an administrator's stop of the %s ends a request, and its release revives none",
  async (aim) => {
    await using on = await handedOff();
    const { hub } = on;
    const shown = await snapshot(hub);
    const alice = await browser(hub);
    expect((await oneMore(on, shown, "ask", alice)).status).toBe(200);
    const ref = sourceItemOf(PULL);
    assert(ref);
    expect(
      await hub.hub.recordWorkControl({
        requestId: "admin-stop",
        revision: 1,
        target:
          aim === "work" ? PULL : canonicalJson([ref.partition, ref.item]),
        action: "stop",
        actor: "administrator",
      }),
    ).toMatchObject({ ok: true, changed: true });
    storeWork(hub, (db) => {
      db.run(
        "UPDATE control_request SET disposition='superseded' WHERE request_id='admin-stop'",
      );
    });
    await on.read();
    expect(on.due()).toEqual([]);
    expect((await snapshot(hub)).card?.occurrenceId).toBe(
      shown.card?.occurrenceId,
    );
  },
);

test("a request in the millisecond of a release still leads to a round", async () => {
  await using on = await handedOff();
  const { hub } = on;
  const alice = await browser(hub);
  const shown = await snapshot(hub);
  expect((await stopHere(on, "stop", alice)).status).toBe(200);
  const stopped = await snapshot(hub);
  expect((await release(on, stopped, alice)).status).toBe(200);
  const back = await snapshot(hub);
  expect(back.card?.occurrenceId).toBe(shown.card?.occurrenceId);
  expect((await oneMore(on, back, "ask", alice)).status).toBe(200);
  await on.read();
  expect(on.due()).toEqual([PULL]);
});

test("the card of an unread pull request keeps what the last round said", async () => {
  const on = await unread(
    2,
    "outside-scope: The export test needs a licence key.",
  );
  await using _hub = on;
  await seesMachines(on);
  expect((await snapshot(on.hub)).card).toMatchObject({
    summary: expect.stringContaining("could not read"),
    attemptDecline: "outside-scope: The export test needs a licence key.",
  });
});
