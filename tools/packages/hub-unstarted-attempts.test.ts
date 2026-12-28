// Scope: an attempt that its host gave back before its agent started: Work
// tells it apart from one that ended, and the host keeps no other host out.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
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
