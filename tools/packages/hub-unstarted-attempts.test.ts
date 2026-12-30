// Scope: an attempt that its host gave back before its agent started: Work
// tells it apart from one that ended, and the host keeps no other host out.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { createRecoveredWorkProjection } from "../../packages/hub/src/adapters/viewer/recovered-work-projection.ts";
import type { ViewerReadContext } from "../../packages/hub/src/core/viewer/ports.ts";
import {
  hostChoice,
  offerToHost,
} from "../../packages/hub/src/program/host-choice.ts";
import { hostPreference } from "../../packages/hub/src/program/pull-offers.ts";
import type { StoredEnrollment } from "../../packages/hub/src/storage/enrollment-records.ts";
import {
  enrollmentScratch,
  openHost,
  request,
  scope,
} from "./hub-enrollment-fixture.ts";
import { createHostCapacity } from "../../packages/hub/src/adapters/viewer/host-capacity.ts";
import type { ViewerAccess } from "../../packages/hub/src/core/viewer/ports.ts";
import { launch, launched, openLedger } from "./hub-effects-fixture.ts";
import { REPO_ID } from "./hub-intake-fixture.ts";
import {
  claim,
  LEASE,
  type Offers,
  openOffers,
  REPO as OFFERED_REPO,
  WORK_ID,
} from "./hub-offers-fixture.ts";
import { INSTANCE_ID } from "./hub-server-data.ts";
import { signedBy } from "./hub-enrollment-fixture.ts";
import { frame } from "./hub-viewer-requests.ts";
import { pullOnHub, readAtHead, REPO, ROUND } from "./hub-rounds-fixture.ts";
import {
  bothReads,
  ISSUE,
  MINUTE,
  openWork,
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";

const HOST = "d".repeat(32);

type OnHub = Awaited<ReturnType<typeof pullOnHub>>;

/** Claim the round on `hostId` and give it back before its agent started. */
async function releasedUnstarted(
  on: OnHub,
  lease: { readonly attempt: number; readonly leaseId: string },
  hostId: string,
  reason: string,
) {
  expect(
    await on.hub.hub.releaseLease({
      workId: ROUND,
      attempt: lease.attempt,
      leaseId: lease.leaseId,
      hostId,
      authorityGeneration: 1,
      reason,
      nowMs: on.scratch.clock.now(),
      id: `release-${lease.leaseId}`,
    }),
  ).toMatchObject({ ok: true });
}

/** A round due on the first host, offered to it and claimed. */
async function claimedRound(on: OnHub) {
  await on.read({ "thread-1": 1 }, readAtHead("b".repeat(40)));
  expect(await on.offer()).toMatchObject({ ok: true });
  const lease = await on.claim();
  assert(typeof lease === "object", String(lease));
  return lease;
}

test("an attempt released before its agent started says so and why, apart from one that ended", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const start = scratch.clock.now();
  let seen: readonly string[] = [HOST];
  const reasonOf = async () => {
    const reads = createRecoveredWorkProjection({
      storage: hub.hub,
      repositories: [WIDGETS],
      now: scratch.clock.now,
    });
    const shown = await reads["work.show"]({ workId: ISSUE }, {
      access: { repositories: ["sample/widgets"], visibleHostIds: seen },
      signal: new AbortController().signal,
    } as unknown as ViewerReadContext);
    assert(shown.ok);
    const [alone, listed] = bothReads(hub, ISSUE);
    expect(listed).toEqual(alone);
    return (shown.value as unknown as { row: { reason: string } }).row.reason;
  };
  const history = "History coverage: unknown.";
  storeWork(hub, (db) => {
    db.run(
      "INSERT INTO work_order VALUES ('work',?,'refs/heads/main',41,1,NULL,1,'{\"offerId\":\"offer-1\"}')",
      [ISSUE],
    );
    db.run(
      "INSERT INTO attempt VALUES ('work',?,1,?,'boot',1,'lease-1',?,NULL,NULL,'released:runner-budget-exhausted',?)",
      [ISSUE, HOST, start + 10 * MINUTE, start],
    );
  });
  const released = (reason: string) =>
    storeWork(hub, (db) =>
      db.run("UPDATE attempt SET terminal=?", [`released:${reason}`]),
    );
  for (const [reason, why] of [
    ["runner-budget-exhausted", "its agent's account had no budget left"],
    ["runner-tool-unavailable", "the tool its agent needs was missing"],
    ["refused-before-launch", "its machine refused to start it"],
    [
      "tracker-rate-limited",
      "the tracker's request limit was reached, or its evidence could not be read",
    ],
    ["source-ineligible", "its machine found it held or closed at its source"],
    ["host-shutdown", "its machine shut down"],
    ["lease-lapsed", "its lease ended"],
    ["stopped", "it was stopped"],
  ] as const) {
    released(reason);
    expect(await reasonOf()).toBe(
      `Attempt 1 did not start: ${why}. ${history}`,
    );
  }
  // A reason it does not know is no sentence, but the start is still told.
  released("something-new");
  expect(await reasonOf()).toBe(`Attempt 1 did not start. ${history}`);
  // Why belongs to who may see the machine; that it never started does not.
  released("runner-budget-exhausted");
  seen = [];
  expect(await reasonOf()).toBe(`Attempt 1 did not start. ${history}`);
  seen = [HOST];
  // A launch reserved but never used, or refused outright, started nothing.
  const launch = (
    status: string,
    consumed: number | null,
    evidence: object = {},
  ) =>
    storeWork(hub, (db) => {
      db.run("DELETE FROM effect");
      db.run(
        "INSERT INTO effect VALUES ('work','launch-1',?,1,?,'launch','{}','digest',?,?,?,?)",
        [
          ISSUE,
          consumed === null ? null : "a".repeat(32),
          start + MINUTE,
          status,
          JSON.stringify(evidence),
          consumed,
        ],
      );
    });
  for (const status of ["reserved", "abandoned"]) {
    launch(status, null);
    expect(await reasonOf()).toBe(
      `Attempt 1 did not start: its agent's account had no budget left. ${history}`,
    );
  }
  // So did one refused outright, one proven unused, or one a person found
  // absent.
  for (const [status, evidence] of [
    ["definite-refusal", {}],
    ["confirmed-absent", { unusedAdmission: true }],
    ["operator-resolved", { operatorDecision: { decision: "absent" } }],
  ] as const) {
    launch(status, start, evidence);
    expect(await reasonOf()).toBe(
      `Attempt 1 did not start: its agent's account had no budget left. ${history}`,
    );
  }
  // An absence without that proof, or a person's word that it ran, may mean
  // it started.
  for (const [status, evidence] of [
    ["confirmed-absent", {}],
    ["operator-resolved", { operatorDecision: { decision: "applied" } }],
  ] as const) {
    launch(status, start, evidence);
    expect(await reasonOf()).toBe(
      `Attempt 1 ended: released:runner-budget-exhausted. ${history}`,
    );
  }
  // A launch that may have run makes it work that ended.
  launch("settled", start);
  expect(await reasonOf()).toBe(
    `Attempt 1 ended: released:runner-budget-exhausted. ${history}`,
  );
  // A release of finished work is no refused start.
  storeWork(hub, (db) => db.run("DELETE FROM effect"));
  released("completed");
  expect(await reasonOf()).toBe(
    `Attempt 1 ended: released:completed. ${history}`,
  );
});

test("a host that released a round before its agent started comes last for the next, so another host can claim it", async () => {
  await using on = await pullOnHub();
  const { hub, scratch, enrollment } = on;
  const store = hub.hub;
  // Less room than the first host, which would win on room alone.
  const second = openHost(scratch, hub, "second");
  await second.join({
    ...request,
    scope: { ...scope, repositories: [REPO] },
    totalSlots: 1,
  });
  for (const { hostId } of store.enrollments()) store.feedAsked(hostId);
  // The pickup that opened the pull request ran on the first host.
  expect(store.lastHostOf(ROUND)).toBe(enrollment.hostId);
  const unstarted = await claimedRound(on);
  await releasedUnstarted(
    on,
    unstarted,
    enrollment.hostId,
    "runner-budget-exhausted",
  );
  await on.read({ "thread-1": 1 }, readAtHead("b".repeat(40)));
  expect(on.due()).toEqual([ROUND]);
  expect(hostPreference(store, ROUND)).toEqual({
    prefer: undefined,
    avoid: enrollment.hostId,
  });
  // As the Hub offers a round: the refusing host comes last.
  let chosen: StoredEnrollment | undefined;
  expect(
    await offerToHost(
      {
        storage: store,
        clock: { wallMs: scratch.clock.now },
        inTurn: (run) => run(),
      },
      {
        repo: REPO,
        workId: ROUND,
        stage: "repair",
        ...hostPreference(store, ROUND),
      },
      async (host, lifetimeMs) => {
        chosen = host;
        return store.offerRound({
          ...host,
          workId: ROUND,
          offerId: "offer-to-second",
          lifetimeMs,
        });
      },
    ),
  ).toBe(true);
  const host = chosen;
  assert(host);
  expect(host.hostId).not.toBe(enrollment.hostId);
  const lease = await on.claim(host, "offer-to-second");
  assert(typeof lease === "object", String(lease));
  expect(lease.attempt).toBe(2);
  // Once the second host gives it back unstarted too, the first is preferred
  // again: no host keeps the other out.
  await releasedUnstarted(on, lease, host.hostId, "refused-before-launch");
  expect(hostPreference(store, ROUND)).toEqual({
    prefer: enrollment.hostId,
    avoid: host.hostId,
  });
});

test("a lone host that released a round before its agent started still gets the next", async () => {
  await using on = await pullOnHub();
  const { hub, scratch, enrollment } = on;
  const store = hub.hub;
  const unstarted = await claimedRound(on);
  await releasedUnstarted(
    on,
    unstarted,
    enrollment.hostId,
    "refused-before-launch",
  );
  const { host } = hostChoice(store, scratch.clock.now()).pick(
    REPO,
    undefined,
    ROUND,
    false,
    "repair",
    undefined,
    undefined,
    store.unstartedHostOf(ROUND),
  );
  expect(host?.hostId).toBe(enrollment.hostId);
});

const HOUR = 60 * MINUTE;
const account = (name: string, limitUntilMs: number | null) => ({
  name,
  provider: "anthropic",
  shared: false,
  windows: [],
  readAtMs: null,
  limitUntilMs,
});

/** What a person sees of one host whose launches ask who pays. */
async function payerViews(offers: Offers) {
  const { hub, scratch } = offers;
  const enrollment = await offers.join();
  const { hostId } = enrollment;
  const repositories = [
    { repositoryId: String(REPO_ID), repoId: OFFERED_REPO },
  ];
  const access = {
    repositories: [OFFERED_REPO],
    visibleHostIds: [hostId],
    principalId: "person",
    grantRevision: 1,
    scopeDigest: "scope",
    capabilities: ["work.read", "health.read", "fleet.read"],
    fleetScope: "all",
  } as unknown as ViewerAccess;
  const reasonOf = async (seen = access) => {
    const reads = createRecoveredWorkProjection({
      storage: hub.hub,
      repositories,
      now: scratch.clock.now,
    });
    const shown = await reads["work.show"]({ workId: WORK_ID }, {
      access: seen,
      signal: new AbortController().signal,
    } as unknown as ViewerReadContext);
    assert(shown.ok);
    return (shown.value as unknown as { row: { reason: string } }).row.reason;
  };
  let seq = 0;
  /** Hosts of every version report a refused account as one at its limit. */
  const says = async (...walls: [provider: string, untilMs: number][]) =>
    await reports(
      walls,
      walls.map(([, limitUntilMs], index) =>
        account(`Account ${"ABC"[index]}`, limitUntilMs),
      ),
    );
  const reports = async (
    walls: [provider: string, untilMs: number][],
    accountBudgets: object[],
  ) => {
    const send = signedBy(
      enrollment,
      hub.pin,
      scratch.clock,
      "/v1/status",
      frame("host.status", {
        hostSampleSeq: ++seq,
        sampledAtMs: scratch.clock.now(),
        totalSlots: 4,
        availableSlots: 4,
        activeAttempts: 0,
        degraded: true,
        accountWalls: walls.map(([provider, resetsAtMs]) => ({
          provider,
          state: "exhausted",
          resetsAtMs,
        })),
        accountBudgets,
        quotaWaits: walls.slice(0, 1).map(([, untilMs]) => ({
          workId: WORK_ID,
          untilMs,
        })),
      }),
    );
    expect((await send()).status).toBe(200);
  };
  const cardOf = () => {
    const { hosts } = createHostCapacity({
      storage: hub.hub,
      repositories,
      cursorKey: randomBytes(32),
      recoveryEpoch: 0,
      now: scratch.clock.now,
    }).summary(access);
    const card = hosts.find((each) => each.hostId === hostId);
    assert(card);
    const { accountWalls, circuitBreakerStates } = card;
    return {
      walls: accountWalls.map(({ provider }) => provider),
      holds: circuitBreakerStates,
    };
  };
  const held = (runner: string, kind = "payer") => ({
    dependency: `${kind}:${runner}`,
    state: "open" as const,
    opensUntilAtMs: null,
  });
  return { hostId, access, reasonOf, says, reports, cardOf, held };
}

test("work and the machine's card say that an account may not pay and who ends that", async () => {
  await using offers = await openOffers({
    payingAccounts: { own: new Set(["Cedar"]), standIns: new Set() },
  });
  const { hub, scratch, feed } = offers;
  const { hostId, access, reasonOf, says, cardOf, held } =
    await payerViews(offers);
  await feed.poll(null);
  await offers.dispatch();
  const served = await feed.poll(null);
  expect(await claim(offers, served, LEASE)).toMatchObject({ ok: true });
  const [event] = served.events;
  assert(event?.kind === "work.offered");
  const { workId, grantRevision, evidenceRevision } = event.payload;
  using ledger = openLedger(
    join(scratch.directory, "host"),
    INSTANCE_ID,
    scratch.clock.now,
  );
  const route = { runner: "beta", account: "Maple" };
  expect(
    await ledger.perform(
      { workId, attempt: 1, leaseId: LEASE, grantRevision, evidenceRevision },
      { ...launch, target: { ...launch.target, route } },
      async () => ({ applied: launched }),
    ),
  ).toMatchObject({ state: "not-started", code: "budget-exhausted" });
  const refusedAtMs = scratch.clock.now();
  expect(
    await hub.hub.releaseLease({
      workId,
      attempt: 1,
      leaseId: LEASE,
      hostId,
      authorityGeneration: 1,
      reason: "runner-budget-exhausted",
      nowMs: refusedAtMs,
      id: "release",
    }),
  ).toMatchObject({ ok: true });

  const why =
    "account Maple may not pay for work here until the administrator allows it in Jig's setting payer.";
  expect(await reasonOf()).toStartWith(`Attempt 1 did not start: ${why} `);
  // The account is a detail of its machine.
  expect(await reasonOf({ ...access, visibleHostIds: [] })).toStartWith(
    "Attempt 1 did not start. ",
  );

  const until = refusedAtMs + HOUR;
  // One answer holds for every runner of the account.
  await says(["beta", until], ["beta-high", until], ["own", until + MINUTE]);
  expect(cardOf()).toEqual({
    walls: ["own"],
    holds: [held("beta"), held("beta-high")],
  });
  const [report] = hub.hub.accountReports(scratch.clock.now());
  expect(report?.accounts.map(({ limitUntilMs }) => limitUntilMs)).toEqual([
    null,
    null,
    until + MINUTE,
  ]);
  expect(report?.waits).toEqual([]);

  // While the next offer is open, its row says this once.
  scratch.advance(MINUTE);
  await offers.dispatch();
  await says(["beta", until], ["own", until + MINUTE]);
  const offered = await reasonOf();
  expect(offered.split(why)).toHaveLength(2);
  expect(offered).not.toContain("skips beta");

  // A wait that outlasts the refusal has another cause, and an end.
  await says(["beta", until + 3 * HOUR]);
  expect(cardOf()).toEqual({ walls: ["beta"], holds: [] });
  const work = hub.hub.workItem(WORK_ID, [String(REPO_ID)]);
  expect(work?.offeredTo?.skipped).toEqual([
    { name: "beta", untilMs: until + 3 * HOUR },
  ]);
});

test("work and the machine's card say why a stand-in waits and why it runs", async () => {
  await using offers = await openOffers({
    payingAccounts: { own: new Set(["Cedar"]), standIns: new Set(["Birch"]) },
  });
  const { hub, scratch, feed } = offers;
  const { hostId, access, reasonOf, reports, cardOf, held } =
    await payerViews(offers);
  const step =
    "If Cedar is no longer used, the administrator takes it out of Jig's setting payer.";
  using ledger = openLedger(
    join(scratch.directory, "host"),
    INSTANCE_ID,
    scratch.clock.now,
  );
  const route = { runner: "beta", account: "Birch" };
  let cursor: string | null = null;
  const launchOf = async (attempt: number, leaseId: string) => {
    const served = await feed.poll(cursor);
    cursor = served.cursor;
    const event = served.events.findLast(({ kind }) => kind === "work.offered");
    assert(event?.kind === "work.offered");
    expect(
      await claim(offers, { ...served, events: [event] }, leaseId),
    ).toMatchObject({ ok: true });
    const { workId, grantRevision, evidenceRevision } = event.payload;
    return await ledger.perform(
      { workId, attempt, leaseId, grantRevision, evidenceRevision },
      { ...launch, target: { ...launch.target, route } },
      async () => ({ applied: launched }),
    );
  };
  await feed.poll(null);
  await reports([], [account("Cedar", null), account("Birch", null)]);
  await offers.dispatch();
  expect(await launchOf(1, LEASE)).toMatchObject({
    state: "not-started",
    code: "budget-exhausted",
  });
  const nowMs = scratch.clock.now();
  expect(
    await hub.hub.releaseLease({
      workId: WORK_ID,
      attempt: 1,
      leaseId: LEASE,
      hostId,
      authorityGeneration: 1,
      reason: "runner-budget-exhausted",
      nowMs,
      id: "release",
    }),
  ).toMatchObject({ ok: true });
  expect(await reasonOf()).toStartWith(
    `Attempt 1 did not start: account Birch only stands in, and Jig can't rule out that account Cedar can start this work. ${step} `,
  );
  // The accounts are a detail of their machine.
  expect(await reasonOf({ ...access, visibleHostIds: [] })).not.toContain(
    "Cedar",
  );
  const until = nowMs + 5 * MINUTE;
  await reports(
    [["beta", until]],
    [account("Cedar", null), account("Birch", until)],
  );
  expect(cardOf()).toEqual({ walls: [], holds: [held("beta", "stand-in")] });
  // While the next offer is open, its row says this once.
  scratch.advance(MINUTE);
  await offers.dispatch();
  await reports(
    [["beta", until]],
    [account("Cedar", null), account("Birch", until)],
  );
  const offered = await reasonOf();
  expect(offered.split(step)).toHaveLength(2);
  expect(offered).not.toContain("skips beta");

  scratch.advance(5 * MINUTE);
  await reports(
    [["own", until + HOUR]],
    [account("Cedar", until + HOUR), account("Birch", null)],
  );
  expect(cardOf()).toEqual({ walls: ["own"], holds: [] });
  expect(await launchOf(2, "2".repeat(32))).toMatchObject({ state: "running" });
  expect(await reasonOf()).toContain(
    "Account Birch stands in, as none of the payer's own accounts can start this work: Cedar is at its limit.",
  );
});
