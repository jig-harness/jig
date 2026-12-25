// Scope: what a person can ask for once the repair rounds of a pull request
// stopped: exactly one more round at the commit the card shows, or no more
// until a person releases the stop.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type {
  ViewerBatchReply,
  ViewerSnapshotReply,
} from "../../packages/protocol/src/contract/entry.ts";
import type { PullReadinessFacts } from "../../packages/hub/src/core/pull-readiness.ts";
import type { PushRuntimeConfig } from "../../packages/hub/src/push/runtime.ts";
import { sourceItemOf } from "../../packages/hub/src/storage/index.ts";
import type { LeaseRelease } from "../../packages/hub/src/storage/lease.ts";
import { canonicalJson } from "../../packages/hub/src/storage/records.ts";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import {
  askChanges,
  askSnapshot,
  enrollHost,
  HEAD_A,
  keepManagedPull,
  mine,
  OPEN_POLICY,
  readyPullFacts,
  takeOver,
} from "./hub-viewer-inbox-fixture.ts";
import {
  ask,
  asAlice,
  bearer,
  browser,
  frame,
  HOUR,
  refused,
  terms,
} from "./hub-viewer-requests.ts";
import {
  decryptPush,
  makeDevice,
  makeVapid,
  PUBLIC_DNS,
  pushOf,
} from "./hub-web-push-fixture.ts";
import {
  FORGE,
  keepPull,
  MINUTE,
  openWork,
  PULL,
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";

const HEAD_B = "d".repeat(40);
const LIFETIME = 5 * MINUTE;
/** What the dashboard's page tells the Hub that it can show. */
const PAGE = {
  ...asAlice,
  "x-jig-shown-occurrence": "1",
  "x-jig-attempt-decline": "1",
};
type State = "open" | "merged" | "closed";

const failing = (startedAtMs: number) => ({
  policy: { ...OPEN_POLICY, requiredChecks: ["gates"] },
  checks: [
    {
      id: "chk-1",
      kind: "CheckRun" as const,
      name: "gates",
      app: null,
      required: true,
      status: "failed" as const,
      startedAtMs,
      reviewSkipped: false,
    },
  ],
});

async function snapshot(hub: TestHub) {
  const answer = await askSnapshot(hub, { views: ["work", "inbox"] }, PAGE);
  expect(answer.status).toBe(200);
  const { inbox, rows } =
    answer.payload as unknown as ViewerSnapshotReply["payload"];
  return {
    inbox,
    card: inbox.find(({ inboxId }) => inboxId.startsWith("round:")),
    row: rows.find(({ workId }) => workId === PULL),
  };
}

/** A pull request whose check stays red, on a Hub with one host. */
async function redPull(sendRaw?: PushRuntimeConfig["sendRaw"]) {
  const scratch = enrollmentScratch();
  const asked: string[] = [];
  const hub = await openWork(scratch, {
    merge: {
      looked: (repo, pull, again) => {
        asked.push(`${repo}#${pull}${again ? " now" : ""}`);
      },
    },
    ...(sendRaw
      ? {
          push: {
            vapid: makeVapid(scratch.directory),
            lookup: PUBLIC_DNS,
            sendRaw,
          },
        }
      : {}),
  });
  const enrolled = await enrollHost(hub, scratch);
  await hub.admin.allowViewer({ ...terms, ...mine });
  const red = failing(scratch.clock.now() - 1000);

  /** Let the Hub read the pull request again. An answer may lack evidence. */
  async function read(
    state: State = "open",
    headSha = HEAD_A,
    lacking: Partial<PullReadinessFacts> = {},
  ) {
    const checks = { ...red, ...lacking };
    scratch.advance(1000);
    const atMs = scratch.clock.now();
    if (headSha === HEAD_A)
      await keepManagedPull(
        hub,
        atMs,
        7,
        "Fix flaky repair",
        "feat/flaky-repair",
        state,
        checks,
      );
    else {
      const { facts, readiness } = readyPullFacts({ headSha });
      await keepPull(hub, atMs, undefined, {
        facts,
        readiness: { ...readiness, earlierLine: {}, ...checks },
      });
    }
    const ref = sourceItemOf(PULL);
    assert(ref);
    for (;;) {
      const next = hub.hub.nextSourceInvalidation(ref.partition);
      if (!next) break;
      await hub.hub.applySourceInvalidation(next);
      await hub.hub.confirmSourceInvalidation(next, atMs);
    }
  }
  await read();
  await takeOver(hub, 7);

  let offers = 0;
  async function offer() {
    const offered = await hub.hub.offerRound({
      hostId: enrolled.hostId,
      boot: enrolled.boot,
      grantRevision: 1,
      workId: PULL,
      offerId: `round-offer-${offers + 1}`,
      lifetimeMs: LIFETIME,
    });
    if (offered.ok) offers += 1;
    return offered;
  }

  /** Claim the offered round, and leave it running. */
  async function claim() {
    using db = new Database(hub.config.databasePath, { readonly: true });
    const order = db
      .query<{ evidence: number; evaluation: number }, [string]>(
        "SELECT evidence_rev AS evidence,evaluation FROM work_order WHERE work_id=?",
      )
      .get(PULL);
    assert(order);
    const nowMs = scratch.clock.now();
    const leaseId = String(offers).padStart(32, "0");
    const claimed = await hub.hub.claimWork({
      hostId: enrolled.hostId,
      boot: enrolled.boot,
      grantRevision: 1,
      nowMs,
      workId: PULL,
      expectedEvidenceRevision: order.evidence,
      evaluationGeneration: order.evaluation,
      authorityGeneration: 1,
      id: `round-claim-${offers}`,
      offerId: `round-offer-${offers}`,
      leaseId,
      expiresAtMs: nowMs + 10 * MINUTE,
    });
    expect(claimed).toMatchObject({ ok: true, changed: true });
    assert(claimed.ok && claimed.changed);
    const { attempt } = claimed.value;
    return (summary?: string) =>
      enrolled.report({
        idempotencyKey: `round-end-${attempt}`,
        workId: PULL,
        attempt,
        leaseId,
        resultKind: "terminal",
        outcome: "failed",
        evidenceRevision: order.evidence,
        completedAtMs: scratch.clock.now(),
        ...(summary === undefined ? {} : { summary }),
      });
  }

  /** Give the claimed round back before its agent started. */
  async function giveBack(reason: LeaseRelease["reason"]) {
    expect(
      await hub.hub.releaseLease({
        hostId: enrolled.hostId,
        nowMs: scratch.clock.now(),
        workId: PULL,
        attempt: offers,
        leaseId: String(offers).padStart(32, "0"),
        authorityGeneration: 1,
        reason,
        id: `round-release-${offers}`,
      }),
    ).toMatchObject({ ok: true });
  }

  /** A host claims the next round, and gives it back before its agent starts. */
  async function claimAndGiveBack(reason: LeaseRelease["reason"]) {
    expect(await offer()).toMatchObject({ ok: true, changed: true });
    await claim();
    await giveBack(reason);
  }

  /** A host claims the round and finds the pull request held at its source. */
  const refuseAtSource = () => claimAndGiveBack("source-ineligible");

  return {
    scratch,
    hub,
    refuseAtSource,
    giveBack,
    claimAndGiveBack,
    /** The pull requests the Hub was asked to read. */
    asked,
    read,
    offer,
    claim,
    due: () => hub.hub.roundsToOffer(FORGE, WIDGETS.repositoryId),
    async [Symbol.asyncDispose]() {
      await hub[Symbol.asyncDispose]();
      scratch[Symbol.dispose]();
    },
  };
}

/** The same after two rounds that left the commit as it was. */
async function handedOff(summary?: string) {
  const on = await redPull();
  for (let round = 0; round < 2; round += 1) {
    await on.read();
    expect(await on.offer()).toMatchObject({ ok: true, changed: true });
    await (await on.claim())(summary);
  }
  await on.read();
  return on;
}

type On = Awaited<ReturnType<typeof redPull>>;
type Shown = Awaited<ReturnType<typeof snapshot>>;

const oneMore = (
  { hub }: Pick<On, "hub">,
  { card, row }: Shown,
  key: string,
  headers: Record<string, string>,
) =>
  ask(
    hub,
    "feed",
    "/feed/requests/retry",
    headers,
    frame("work.retry", {
      workId: PULL,
      expectedEvidenceRevision: row?.evidenceRevision ?? 1,
      idempotencyKey: key,
      expectedInboxId: card?.occurrenceId,
    }),
  );

const stopHere = (
  { hub }: Pick<On, "hub">,
  key: string,
  headers: Record<string, string>,
) =>
  ask(
    hub,
    "feed",
    "/feed/requests/stop",
    headers,
    frame("work.stop", {
      workId: PULL,
      scope: "drive",
      reason: "No more rounds",
      idempotencyKey: key,
    }),
  );

const release = (
  { hub }: Pick<On, "hub">,
  { row }: Shown,
  headers: Record<string, string>,
) =>
  ask(
    hub,
    "feed",
    "/feed/requests/release",
    headers,
    frame("work.release", {
      workId: PULL,
      expectedEvidenceRevision: row?.evidenceRevision ?? 1,
      idempotencyKey: `release-${row?.holds?.[0]?.holdId}`,
      holdId: row?.holds?.[0]?.holdId,
    }),
  );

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

/** The rounds stopped, a person asked for one more, and the Hub read again. */
async function askedOnce() {
  const on = await handedOff();
  const shown = await snapshot(on.hub);
  const alice = await browser(on.hub);
  expect((await oneMore(on, shown, "ask", alice)).status).toBe(200);
  await on.read();
  return { ...on, shown, alice };
}

test.each(["runner-budget-exhausted", "host-shutdown"] as const)(
  "a round given back before its agent started (%s) is offered again, and its start ends the request",
  async (reason) => {
    const on = await askedOnce();
    await using _hub = on;
    const { hub, shown, alice } = on;
    await on.claimAndGiveBack(reason);
    expect((await snapshot(hub)).card).toBeUndefined();
    await on.read();
    expect((await snapshot(hub)).card).toBeUndefined();
    expect(on.due()).toEqual([PULL]);
    expect(await oneMore(on, shown, "again", alice)).toEqual(
      refused(409, "stale-revision"),
    );

    expect(await on.offer()).toMatchObject({ ok: true, changed: true });
    await (await on.claim())();
    await on.read();
    expect(on.due()).toEqual([]);
    expect(await on.offer()).toMatchObject({ ok: false });
    const { card } = await snapshot(hub);
    expect(card?.occurrenceId).toMatch(/^one-more-round:/);
    expect(card?.occurrenceId).not.toBe(shown.card?.occurrenceId);
  },
);

test("the third release in a row ends a request, and one for lack of budget does not count", async () => {
  const on = await askedOnce();
  await using _hub = on;
  for (const reason of [
    "host-shutdown",
    "runner-budget-exhausted",
    "runner-budget-exhausted",
    "host-shutdown",
    "runner-budget-exhausted",
  ] as const) {
    await on.claimAndGiveBack(reason);
    await on.read();
    expect(on.due()).toEqual([PULL]);
  }
  await on.claimAndGiveBack("host-shutdown");
  await on.read();
  expect(on.due()).toEqual([]);

  // The next press is a request of its own, with the same bound.
  const again = await snapshot(on.hub);
  expect((await oneMore(on, again, "next", on.alice)).status).toBe(200);
  await on.read();
  await on.claimAndGiveBack("host-shutdown");
  await on.read();
  expect(on.due()).toEqual([PULL]);
});

test("the third refusal at the source ends a request", async () => {
  const on = await askedOnce();
  await using _hub = on;
  for (const due of [[PULL], [PULL], []]) {
    await on.refuseAtSource();
    await on.read();
    expect(on.due()).toEqual(due);
  }
  expect((await snapshot(on.hub)).card).toBeDefined();
});

test.each(["before", "after"] as const)(
  "a stop ends a request %s its round is given back, and its release revives none",
  async (when) => {
    const on = await askedOnce();
    await using _hub = on;
    const { hub, scratch, alice } = on;
    expect(await on.offer()).toMatchObject({ ok: true, changed: true });
    await on.claim();
    if (when === "after") await on.giveBack("host-shutdown");
    expect((await stopHere(on, "stop", alice)).status).toBe(200);
    if (when === "before") await on.giveBack("host-shutdown");
    scratch.advance(1);
    expect((await release(on, await snapshot(hub), alice)).status).toBe(200);
    await on.read();
    expect(on.due()).toEqual([]);
    expect((await snapshot(hub)).card).toBeDefined();
  },
);

test("another head ends a request whose round was given back", async () => {
  const on = await askedOnce();
  await using _hub = on;
  await on.claimAndGiveBack("host-shutdown");
  await on.read("open", HEAD_B);
  await on.read();
  expect(on.due()).toEqual([]);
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
