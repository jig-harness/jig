// Scope: giving a repository back to another dispatcher and taking it again:
// what the Hub refuses from which decision on, what it waits for, what it
// prints, and that it and the other dispatcher never both hold the repository.
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { type SQL, sql } from "drizzle-orm/sql";
import { waitingLine } from "../../packages/hub/src/program/give-back.ts";
import { createSourceBindingCommands } from "../../packages/hub/src/program/source-binding-commands.ts";
import {
  type OpenSourceWork,
  repoPartition,
} from "../../packages/hub/src/storage/index.ts";
import { sourceBindingReads } from "../../packages/hub/src/storage/source-bindings.ts";
import { REPO_ID } from "./hub-intake-fixture.ts";
import {
  claim,
  openOffers,
  REPO,
  type Served,
  stop,
} from "./hub-offers-fixture.ts";
import { issueAnswer, list, REPOSITORY } from "./hub-read-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { FORGE, keepPull, storeWork } from "./hub-work-fixture.ts";

const OPERATOR = "operator";
const WORK_ID = `issue:${FORGE}:${REPO_ID}:12`;
const subject = {
  kind: "repository",
  forgeId: FORGE,
  ownerId: REPOSITORY.ownerId,
  repoId: String(REPO_ID),
} as const;
const link = (path: string, title: string | null) => ({
  url: `https://github.com/${REPO}/${path}`,
  title,
});

/** A Hub that works the repository, and another dispatcher that starts there
 * only when it is told that the repository was given back. */
async function openTwo() {
  const offers = await openOffers({ forgeId: FORGE });
  const { hub, scratch, reads, host } = offers;
  await offers.join();
  const storage = hub.hub;
  const commands = createSourceBindingCommands({
    config: {
      registries: [],
      checkpointKeys: [],
      github: {
        webhookSecretFiles: [],
        callsPerHour: 1,
        owners: [],
        repositories: [REPOSITORY],
        pickupLabel: "ready",
      },
    },
    storage,
    instanceId: "hub",
    scope: reads.scope,
    keepsRegistry: async () => false,
    registryOf: () => undefined,
    onChange: () => undefined,
    nowMs: scratch.clock.now,
  });
  await commands.bind(REPO, OPERATOR);
  expect(storage.storedSource(subject, 0)).toBeDefined();

  let isOtherActive = false;
  const stored = () =>
    storage.storedSource(subject, storage.fence.recoveryEpoch);
  /** Whether the Hub may start something here, or something of it still runs. */
  const hubHolds = () => {
    const { record, giveBack } = stored() ?? {};
    const mayStart = record?.mode === "managed" && !giveBack;
    const runs = storage.openSourceWork(
      subject,
      scratch.clock.now(),
      storage.fence.recoveryEpoch,
    );
    return mayStart || runs.length > 0;
  };
  /** How often each side held the repository when the Hub decided something. */
  const seen = { hub: 0, other: 0, both: 0 };
  const look = () => {
    const holds = hubHolds();
    if (holds) seen.hub += 1;
    if (isOtherActive) seen.other += 1;
    if (holds && isOtherActive) seen.both += 1;
  };
  storage.onDecision(look);

  return {
    ...offers,
    commands,
    seen,
    look,
    hubHolds,
    stored,
    async giveBack(isStopping = false) {
      const answer = await commands.giveBack(REPO, OPERATOR, isStopping);
      if (answer.state === "given-back") isOtherActive = true;
      look();
      return answer;
    },
    /** The operator stops the other dispatcher, then takes it back. */
    async takeBack() {
      isOtherActive = false;
      return await commands.takeBack(REPO, OPERATOR, true);
    },
    async offered(number: string) {
      reads.answer("JigIssue", () =>
        issueAnswer({
          number: Number(number),
          labels: list([{ name: "ready" }]),
        }),
      );
      const { cursor } = await offers.feed.poll(null);
      await offers.dispatch({ repo: REPO, number });
      return await offers.feed.poll(cursor);
    },
    /** What the host is told when it renews, and how it gives the work back. */
    lease(leaseId: string) {
      const enrollment = host.state.read();
      if (!enrollment) throw new HubFixtureError("the host is not enrolled");
      const held = { leaseId, workId: WORK_ID, attempt: 1 };
      const nowMs = scratch.clock.now();
      return {
        renew: () =>
          storage.renewLeases({
            hostId: enrollment.hostId,
            boot: enrollment.incarnation,
            grantRevision: enrollment.grantRevision,
            authorityGeneration: 1,
            leases: [held],
            nowMs,
          }),
        release: (reason: string) =>
          storage.releaseLease({
            ...held,
            id: `release-${leaseId}`,
            hostId: enrollment.hostId,
            authorityGeneration: 1,
            reason,
            nowMs,
          }),
      };
    },
  };
}

type Two = Awaited<ReturnType<typeof openTwo>>;

const claimed = async (two: Two, served: Served, lease: string) => {
  const answer = await claim(two, served, lease);
  return answer.ok || answer.code;
};

test("a give-back ends offers at once, lets the attempt end, and prints what stays open", async () => {
  await using two = await openTwo();
  const { hub, scratch, seen } = two;
  expect(await claimed(two, await two.offered("12"), "lease")).toBe(true);
  const unclaimed = await two.offered("13");
  await hub.hub.addPartition(repoPartition(FORGE, String(REPO_ID)));
  await keepPull(hub, scratch.clock.now(), undefined, {
    facts: { prNumber: 7, title: "Taken over" },
  });
  await keepPull(hub, scratch.clock.now(), undefined, {
    facts: { prNumber: 8, title: "Nobody handed it over" },
  });
  storeWork(hub, (db) => {
    db.run(
      `INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
        SELECT p,'pull-takeover',item,1,?,1,'{}' FROM source_item WHERE pr_number=7`,
      [WORK_ID],
    );
  });

  const attempt: OpenSourceWork = { kind: "attempt", workId: WORK_ID };
  const waiting = {
    source: REPO,
    state: "giving-back",
    authorityGeneration: 1,
    waitsFor: [attempt],
    handoff: 1,
  };
  const first = await two.giveBack();
  expect(first).toEqual({ ...waiting, changed: true });
  expect(waitingLine(first)).toBe(
    `${REPO} gets no new work. Waiting for attempt ${WORK_ID}`,
  );
  expect(await two.giveBack()).toEqual({ ...waiting, changed: false });
  // Neither an offer from before nor a new one starts anything.
  expect(await claimed(two, unclaimed, "late")).toBe("work-unavailable");
  await expect(two.offered("14")).rejects.toMatchObject({
    code: "recovery-paused",
  });
  // The attempt that runs goes on until it ends by itself.
  const lease = two.lease("lease");
  expect(await lease.renew()).toMatchObject({ value: [{ status: "renewed" }] });
  expect(two.stored()?.record?.mode).toBe("managed");

  expect(await lease.release("completed")).toMatchObject({ ok: true });
  const done = {
    source: REPO,
    state: "given-back",
    authorityGeneration: 2,
    leftOpen: {
      pullRequests: [link("pull/7", "Taken over")],
      issues: [12, 13, 14].map((number) =>
        link(`issues/${number}`, "Sample issue"),
      ),
    },
  };
  expect(await two.giveBack()).toEqual({ ...done, changed: true });
  const decisions = hub.hub.decisions();
  expect(await two.giveBack()).toEqual({ ...done, changed: false });
  expect(await two.giveBack(true)).toEqual({ ...done, changed: false });
  expect(hub.hub.decisions()).toBe(decisions);
  expect(await claimed(two, unclaimed, "later")).toBe("work-unavailable");
  expect(seen).toMatchObject({ both: 0 });
});

test("the Hub and another dispatcher never both hold the repository, there and back", async () => {
  await using two = await openTwo();
  const { seen } = two;
  expect(await claimed(two, await two.offered("12"), "lease")).toBe(true);
  await two.giveBack();
  await two.lease("lease").renew();
  await two.giveBack();
  await two.lease("lease").release("completed");
  expect(seen.other).toBe(0);
  expect(await two.giveBack()).toMatchObject({ state: "given-back" });
  expect(two.hubHolds()).toBe(false);

  // What somebody asks of the Hub meanwhile starts nothing.
  await expect(two.offered("13")).rejects.toMatchObject({
    code: "recovery-paused",
  });
  expect(seen.other).toBeGreaterThan(1);
  // Neither way back passes over the other dispatcher.
  await expect(
    two.commands.takeBack(REPO, OPERATOR, false),
  ).rejects.toMatchObject({ code: "other-dispatcher" });
  await expect(two.commands.bind(REPO, OPERATOR)).rejects.toMatchObject({
    code: "given-back",
    message: expect.stringContaining(
      `take-back <configuration> ${REPO} --other-stopped`,
    ),
  });
  expect(two.hubHolds()).toBe(false);

  const before = seen.hub;
  expect(await two.takeBack()).toEqual({
    source: REPO,
    state: "served",
    authorityGeneration: 3,
    changed: true,
  });
  expect(await two.takeBack()).toMatchObject({ changed: false });
  expect(await claimed(two, await two.offered("14"), "again")).toBe(true);
  expect(seen.hub).toBeGreaterThan(before);
  expect(seen.both).toBe(0);
});

test("a give-back that stops the attempt lifts its own stop, and no other, when the repository comes back", async () => {
  await using two = await openTwo();
  expect(await claimed(two, await two.offered("12"), "lease")).toBe(true);
  expect(await two.giveBack(true)).toMatchObject({ state: "giving-back" });
  // Asked again, also by somebody else, it is the same stop.
  await two.commands.giveBack(REPO, "somebody-else", true);
  const lease = two.lease("lease");
  expect(await lease.renew()).toMatchObject({
    value: [{ status: "work-stopped", stopReason: "stop" }],
  });
  await lease.release("stopped");
  expect(await two.giveBack(true)).toMatchObject({ state: "given-back" });

  const stops = () => {
    let rows: unknown[] = [];
    storeWork(two.hub, (db) => {
      rows = db
        .query(
          "SELECT disposition FROM control_request WHERE action='stop' ORDER BY request_id",
        )
        .values()
        .flat();
    });
    return rows;
  };
  expect(stops()).toEqual([null]);
  await stop(two, "issue:github.com:1001:99", "stop");
  await two.takeBack();
  expect(stops()).toEqual(["superseded", null]);
});

test("a give-back can be called off while it waits, and no other dispatcher has to be stopped", async () => {
  await using two = await openTwo();
  expect(await claimed(two, await two.offered("12"), "lease")).toBe(true);
  await two.giveBack();
  await expect(two.commands.bind(REPO, OPERATOR)).rejects.toMatchObject({
    code: "giving-back",
  });
  // The owner's bindings do not go into a registry in the middle of it.
  expect(await two.hub.hub.moveToRegistry(subject, OPERATOR)).toEqual({
    ok: false,
    code: "exclusive-target-conflict",
  });
  expect(await two.commands.takeBack(REPO, OPERATOR, false)).toEqual({
    source: REPO,
    state: "served",
    authorityGeneration: 1,
    changed: true,
  });
  expect(await claimed(two, await two.offered("13"), "next")).toBe(true);
  // The next give-back of the same binding counts as well.
  expect(await two.giveBack()).toMatchObject({
    state: "giving-back",
    changed: true,
  });
});

test("a stop of the next give-back counts after one was called off", async () => {
  await using two = await openTwo();
  expect(await claimed(two, await two.offered("12"), "lease")).toBe(true);
  const lease = two.lease("lease");
  await two.giveBack(true);
  await two.commands.takeBack(REPO, OPERATOR, false);
  expect(await lease.renew()).toMatchObject({ value: [{ status: "renewed" }] });

  expect(await two.giveBack(true)).toMatchObject({ state: "giving-back" });
  expect(await lease.renew()).toMatchObject({
    value: [{ status: "work-stopped", stopReason: "stop" }],
  });
});

test("whoever waits for a give-back that was called off neither begins nor ends another", async () => {
  await using two = await openTwo();
  const { commands, hub } = two;
  expect(await claimed(two, await two.offered("12"), "lease")).toBe(true);
  const { handoff } = await two.giveBack();
  const goOn = (stop = false) =>
    commands.giveBack(REPO, OPERATOR, stop, handoff);
  expect(await goOn()).toMatchObject({ state: "giving-back", changed: false });
  await commands.takeBack(REPO, OPERATOR, false);

  const calledOff = { code: "called-off" };
  const served = { record: { mode: "managed" } };
  await expect(goOn(true)).rejects.toMatchObject(calledOff);
  expect(two.stored()).toMatchObject(served);
  expect(two.stored()?.giveBack).toBeUndefined();
  // Nor does it take the next one for its own.
  const next = await two.giveBack();
  expect(next.handoff).not.toBe(handoff);
  await expect(goOn()).rejects.toMatchObject(calledOff);

  // A removal that was decided on before the end of its give-back does nothing.
  await commands.takeBack(REPO, OPERATOR, false);
  await two.lease("lease").release("completed");
  expect(
    await hub.hub.removeSource({
      subject,
      instanceId: "hub",
      actor: OPERATOR,
      handoff: next.handoff ?? 0,
    }),
  ).toEqual({ ok: false, code: "stale-revision" });
  expect(two.stored()).toMatchObject(served);
});

test("what a give-back waits for is found by key, and only the repository's own", async () => {
  await using two = await openTwo();
  expect(await claimed(two, await two.offered("12"), "lease")).toBe(true);
  storeWork(two.hub, (sqlite) => {
    const db = drizzle(sqlite);
    const plans: string[] = [];
    const reads = sourceBindingReads({
      run: db.run.bind(db),
      all<T>(query: SQL): T[] {
        plans.push(
          ...db
            .all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${query}`)
            .map(({ detail }) => detail),
        );
        return db.all<T>(query);
      },
    });
    const open = (of: Parameters<typeof reads.openSourceWork>[0]) =>
      reads.openSourceWork(of, two.scratch.clock.now(), 0);
    const attempt: OpenSourceWork = { kind: "attempt", workId: WORK_ID };
    expect(open(subject)).toEqual([attempt]);
    const searches = plans.filter((detail) => /^(SCAN|SEARCH) /.test(detail));
    expect(searches).toEqual([
      expect.stringMatching(
        /^SEARCH exclusive_target .*resource_id>\? AND resource_id<\?/,
      ),
      expect.stringMatching(
        /^SEARCH exclusive_target .*resource_id>\? AND resource_id<\?/,
      ),
      expect.stringMatching(/^SEARCH merge_wish .*pull_id>\? AND pull_id<\?/),
    ]);
    // An ID that only begins or ends the same is another repository.
    for (const repoId of ["100", "10010", "1002", "001"])
      expect(open({ ...subject, repoId })).toEqual([]);
  });
});
