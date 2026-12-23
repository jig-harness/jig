// Scope: offers made without a command: which marked issues the running Hub
// offers to its host, what it keeps of the ones that wait, and when it looks
// again. The evaluator's own rules have their suite beside it.
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { issueNames } from "../../packages/hub/src/program/pickup-input.ts";
import {
  createPickups,
  startPickups,
} from "../../packages/hub/src/program/pickups.ts";
import { notifyWork } from "../../packages/hub/src/intake/drain.ts";
import {
  issueTarget,
  type ScopeAnswer,
} from "../../packages/hub/src/intake/index.ts";
import { FORGE, REPO_ID } from "./hub-intake-fixture.ts";
import {
  claim,
  deliver,
  feedOf,
  ISSUE,
  OFFER_MS,
  openOffers,
  PARTITION,
  stop,
  WORK_ID,
} from "./hub-offers-fixture.ts";
import { baseAnswer, issueAnswer, list, outage } from "./hub-read-fixture.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { openHost, request, signedBy } from "./hub-enrollment-fixture.ts";
import { createRecoveredWorkProjection } from "../../packages/hub/src/adapters/viewer/recovered-work-projection.ts";
import type { ViewerReadContext } from "../../packages/hub/src/core/viewer/ports.ts";

const LABEL = "pickup";
const MARKED = list([{ name: LABEL }]);
const { signal } = new AbortController();
const target = (number: number) => issueTarget(String(REPO_ID), String(number));
const workId = (number: number) => `issue:${FORGE}:${REPO_ID}:${number}`;
const blockedBy = (...numbers: number[]) =>
  list(
    numbers.map((number) => ({
      number,
      repository: { databaseId: REPO_ID },
    })),
  );

type Fields = Record<string, unknown>;

/** A Hub whose issues a test sets. Each change has a later update time. */
async function openPickups(join = true) {
  const offers = await openOffers();
  const { hub, reads, scratch, source, inTurn } = offers;
  if (join) await offers.join();
  const issues = new Map<number, Fields>();
  const started = scratch.clock.now();
  let changes = 0;
  reads.answer("JigIssue", ({ variables }) =>
    issueAnswer({
      number: variables.number,
      ...issues.get(variables.number as number),
    }),
  );
  const options = () => ({
    storage: hub.hub,
    clock: {
      wallMs: scratch.clock.now,
      sleep: async () => {
        await Bun.sleep(1);
        return "elapsed" as const;
      },
    },
    random: randomBytes,
    source,
    label: LABEL,
    inTurn,
  });
  const set = (number: number, fields: Fields) => {
    changes += 1;
    const updatedAt = Temporal.Instant.fromEpochMilliseconds(
      started + changes * 1_000,
    ).toString();
    issues.set(number, { labels: MARKED, updatedAt, ...fields });
  };
  return {
    ...offers,
    options,
    set,
    /** Change an issue at the source, and let the Hub read it. */
    async change(number: number, fields: Fields = {}) {
      set(number, fields);
      const result = await reads.refresher.refresh({
        partition: PARTITION,
        target: target(number),
      });
      expect(result).toEqual({ kind: "refreshed" });
    },
    evaluate: () => createPickups(options()).evaluate(signal),
    /** The open offers of the host, by work ID. */
    async offered() {
      const { events } = await offers.feed.poll(null);
      return events.map(({ payload }) =>
        "workId" in payload ? payload.workId : "",
      );
    },
    /** What is stored about a marked issue. */
    stored(number: number) {
      const { workIdOf } = issueNames(source);
      const issue = hub.hub
        .pickupWork({
          partition: PARTITION,
          repositoryIds: [String(REPO_ID)],
          label: LABEL,
          workIdOf,
        })
        .issues.find((found) => found.workId === workId(number));
      if (!issue) throw new HubFixtureError("the issue is not marked");
      return issue;
    },
    reasons(number: number) {
      return this.stored(number).record.waiting?.reasons.map(
        ({ code }) => code,
      );
    },
    [Symbol.asyncDispose]: () => offers[Symbol.asyncDispose](),
  };
}

type Pickups = Awaited<ReturnType<typeof openPickups>>;

test("a marked issue is offered once, and the offer and a wait outlive a restart", async () => {
  await using pickups = await openPickups();
  const { hub, scratch, reads } = pickups;
  await pickups.change(12);
  await pickups.change(13, { labels: list([{ name: "other" }]) });
  await pickups.change(14, { blockedBy: blockedBy(12) });
  expect(await pickups.evaluate()).toBe(scratch.clock.now() + OFFER_MS);
  expect(await pickups.offered()).toEqual([WORK_ID]);
  const { offer, record } = pickups.stored(12);
  expect(offer).toMatchObject({ evaluation: 1 });
  const wait = {
    sinceMs: scratch.clock.now(),
    tier3SinceMs: null,
    promotedMs: null,
  };
  expect(record).toEqual({
    offerId: offer?.offerId ?? "",
    pickupPosition: 0,
    wait,
  });
  expect(pickups.stored(14).record).toEqual({
    waiting: {
      status: "blocked",
      reasons: [{ code: "blocked-by", blockerIds: [WORK_ID] }],
      nextDeadlineMs: null,
    },
  });

  await hub.restart();
  const decisions = hub.hub.decisions();
  const read = reads.requests.length;
  expect(await pickups.evaluate()).toBe(offer?.expiresAtMs ?? 0);
  expect(pickups.stored(12)).toMatchObject({ offer, record });
  expect(pickups.reasons(14)).toEqual(["blocked-by"]);
  // Nothing changed, so nothing is written or asked.
  expect(hub.hub.decisions()).toBe(decisions);
  expect(reads.requests).toHaveLength(read);

  scratch.advance(OFFER_MS);
  await pickups.evaluate();
  expect(await pickups.offered()).toEqual([WORK_ID]);
  expect(pickups.stored(12).offer).toMatchObject({ evaluation: 2 });
});

test("an issue that may not start waits, and the Hub keeps the reason", async () => {
  for (const [reason, prepare] of [
    [
      "held",
      (pickups: Pickups) =>
        pickups.change(12, {
          labels: list([{ name: LABEL }, { name: "jig:hold" }]),
        }),
    ],
    ["held", (pickups: Pickups) => stop(pickups, WORK_ID, "hold")],
    ["stopped", (pickups: Pickups) => stop(pickups, WORK_ID, "stop")],
    // A delivery that was not read yet may say anything.
    ["not-ready", deliver],
    [
      "not-ready",
      (pickups: Pickups) =>
        pickups.change(12, { blockedBy: list(blockedBy(12).nodes, "more") }),
    ],
  ] as const) {
    await using pickups = await openPickups();
    await pickups.change(12);
    await prepare(pickups);
    await pickups.evaluate();
    expect(await pickups.offered()).toEqual([]);
    expect(pickups.reasons(12)).toEqual([reason]);
  }
  await using alone = await openPickups(false);
  await alone.change(12);
  await alone.evaluate();
  expect(alone.reasons(12)).toEqual(["not-granted"]);
});

test("only one host that is connected and may work there gets an offer", async () => {
  await using pickups = await openPickups();
  const { hub, options } = pickups;
  await pickups.change(12);
  const [only] = hub.hub.enrollments();
  if (!only) throw new HubFixtureError("the host is not enrolled");
  for (const hosts of [
    [{ ...only, boot: "earlier" }],
    [only, { ...only, hostId: "other" }],
    [{ ...only, scope: { ...only.scope, repositories: ["other/one"] } }],
  ]) {
    const storage = { ...hub.hub, enrollments: () => hosts };
    await createPickups({ ...options(), storage }).evaluate(signal);
    expect(pickups.reasons(12)).toEqual(["not-granted"]);
  }
  await pickups.evaluate();
  expect(await pickups.offered()).toEqual([WORK_ID]);
});

test("nothing is offered during a quarantine, and the end of it counts", async () => {
  await using pickups = await openPickups();
  const { hub, scratch } = pickups;
  await pickups.change(12);
  await pickups.evaluate();
  await hub.restart(0, "restore");
  const { active, endsAtMs } = hub.hub.quarantine();
  expect(active).toBe(true);
  expect(await pickups.evaluate()).toBe(endsAtMs);
  expect(pickups.stored(12).offer).toBeUndefined();
  expect(pickups.reasons(12)).toEqual(["hub-down"]);

  // The restore ended the offer of the backup, so the issue is offered anew.
  if (endsAtMs === null) throw new HubFixtureError("the quarantine has no end");
  scratch.advance(endsAtMs - scratch.clock.now());
  await pickups.evaluate();
  expect(pickups.stored(12).offer).toBeDefined();
});

test("a previously unknown closed dependency lets its issue receive an offer in this evaluation", async () => {
  await using pickups = await openPickups();
  pickups.set(9, { state: "CLOSED", labels: list([]) });
  await pickups.change(12, { blockedBy: blockedBy(9) });
  const before = pickups.reads.requests.length;
  await pickups.evaluate();
  expect(
    pickups.reads.requests
      .slice(before)
      .map(({ variables }) => variables.number),
  ).toContain(9);
  expect(await pickups.offered()).toEqual([WORK_ID]);
});

test("a dependency holds its issue until it is closed, and again when it reopens", async () => {
  await using pickups = await openPickups();
  const { reads, options } = pickups;
  // Nothing ever named 9, which was closed long ago.
  pickups.set(9, { state: "CLOSED", labels: list([]) });
  await pickups.change(8, { labels: list([]) });
  await pickups.change(12, { blockedBy: blockedBy(8, 9) });
  const before = reads.requests.length;
  const evaluation = options();
  const original = evaluation.storage;
  let fullReads = 0;
  const storage = {
    ...original,
    pickupWork(query: Parameters<typeof original.pickupWork>[0]) {
      fullReads++;
      return original.pickupWork(query);
    },
  };
  await createPickups({ ...evaluation, storage }).evaluate(signal);
  expect(fullReads).toBe(2);
  expect(
    reads.requests.slice(before).map(({ variables }) => variables.number),
  ).toEqual([9]);
  expect(pickups.stored(12).record.waiting?.reasons).toEqual([
    { code: "blocked-by", blockerIds: [workId(8)] },
  ]);

  await pickups.change(8, { state: "CLOSED", labels: list([]) });
  await pickups.evaluate();
  expect(await pickups.offered()).toEqual([WORK_ID]);

  const offered = await pickups.feed.poll(null);
  await pickups.change(8, { labels: list([]) });
  expect(await claim(pickups, offered)).toMatchObject({
    code: "stale-evidence",
  });
  await pickups.evaluate();
  expect(await pickups.offered()).toEqual([]);
  expect(pickups.reasons(12)).toEqual(["blocked-by"]);

  // An issue that is closed itself is done, whatever its label says.
  await pickups.change(8, { state: "CLOSED", labels: list([]) });
  await pickups.change(12, { state: "CLOSED" });
  await pickups.evaluate();
  expect(await pickups.offered()).toEqual([]);
});

test("a command racing the pickup label yields one offer and one claim", async () => {
  await using pickups = await openPickups();
  await pickups.change(12);
  const [dispatched, evaluated] = await Promise.allSettled([
    pickups.dispatch(),
    pickups.evaluate(),
  ]);
  expect(evaluated.status).toBe("fulfilled");
  if (dispatched.status === "rejected")
    expect(dispatched.reason).toMatchObject({ code: "already-offered" });
  const served = await pickups.feed.poll(null);
  expect(served.events).toHaveLength(1);
  const results = await Promise.all([
    claim(pickups, served, "lease-first"),
    claim(pickups, served, "lease-second"),
  ]);
  expect(results.filter(({ ok }) => ok)).toHaveLength(1);
  expect(await pickups.offered()).toEqual([]);
});

test("a labelled issue that the Hub never acted on starts once when a person dispatches it", async () => {
  await using pickups = await openPickups();
  await pickups.change(12);
  expect(pickups.stored(12).offer).toBeUndefined();
  const { offerId } = await pickups.dispatch();
  // The Hub comes to the label only now, and finds the issue offered.
  await pickups.evaluate();
  expect(pickups.stored(12).offer).toMatchObject({ offerId });
  const served = await pickups.feed.poll(null);
  expect(served.events).toHaveLength(1);
  expect(await claim(pickups, served)).toMatchObject({ ok: true });
  await pickups.evaluate();
  expect(await pickups.offered()).toEqual([]);
});

test("a finished attempt is not followed by another one without a command", async () => {
  await using pickups = await openPickups();
  const { feed, scratch, dispatch } = pickups;
  await pickups.change(12);
  await pickups.evaluate();
  const claimed = await claim(pickups, await feed.poll(null));
  expect(claimed).toMatchObject({ ok: true });
  // The lease has its own row, so a renewal of it changes no record.
  const released = await pickups.evaluate();
  expect(released).toBe(scratch.clock.now() + 120_000);
  expect(pickups.stored(12).record).not.toHaveProperty("waiting");
  scratch.advance(120_000);
  await pickups.change(12, { title: "Changed" });
  await pickups.evaluate();
  expect(await pickups.offered()).toEqual([]);
  expect(pickups.reasons(12)).toEqual(["budget-exhausted"]);
  await expect(dispatch()).rejects.toMatchObject({ code: "already-claimed" });
});

test("the offer of a command is left alone, also while the issue is blocked", async () => {
  await using pickups = await openPickups();
  await pickups.change(8, { labels: list([]) });
  await pickups.change(12, { blockedBy: blockedBy(8) });
  await pickups.evaluate();
  const { offerId } = await pickups.dispatch(ISSUE);
  await pickups.evaluate();
  expect(pickups.stored(12).offer).toMatchObject({ offerId });
  expect(pickups.reasons(12)).toEqual(["blocked-by"]);
});

test("an answer about an earlier generation records no offer", async () => {
  await using pickups = await openPickups();
  const { hub, options, scratch } = pickups;
  await pickups.change(12);
  let late = 0;
  const overtaken = createPickups({
    ...options(),
    storage: {
      ...hub.hub,
      offerWork: async (...[terms]: Parameters<typeof hub.hub.offerWork>) => {
        late += 1;
        const first = await hub.hub.offerWork({ ...terms, offerId: "first" });
        expect(first.ok).toBe(true);
        scratch.advance(OFFER_MS);
        return await hub.hub.offerWork(terms);
      },
    },
  });
  await overtaken.evaluate(signal);
  expect(late).toBe(1);
  expect(await pickups.offered()).toEqual([]);
});

test("a dependency that opens while the offer is recorded stops it", async () => {
  await using pickups = await openPickups();
  const { hub, options } = pickups;
  await pickups.change(8, { state: "CLOSED", labels: list([]) });
  await pickups.change(12, { blockedBy: blockedBy(8) });
  const reopened = {
    ...hub.hub,
    offerWork: async (...[terms]: Parameters<typeof hub.hub.offerWork>) => {
      await pickups.change(8, { labels: list([]) });
      return await hub.hub.offerWork(terms);
    },
  };
  await createPickups({ ...options(), storage: reopened }).evaluate(signal);
  expect(pickups.stored(12).offer).toBeUndefined();
});

test("a dependency with a delivery that was not read yet stops the offer", async () => {
  await using pickups = await openPickups();
  await pickups.change(8, { state: "CLOSED", labels: list([]) });
  await pickups.change(12, { blockedBy: blockedBy(8) });
  await deliver(pickups, target(8));
  await pickups.evaluate();
  expect(await pickups.offered()).toEqual([]);
  // The work partition hears of the delivery before the read answers.
  await notifyWork(
    { storage: pickups.hub.hub, nowMs: pickups.scratch.clock.now },
    PARTITION,
  );
  await pickups.evaluate();
  expect(await pickups.offered()).toEqual([]);
  // The read finds it still closed.
  await pickups.change(8, { state: "CLOSED", labels: list([]) });
  await pickups.evaluate();
  expect(await pickups.offered()).toEqual([WORK_ID]);
});

test("a reason found before a command made its offer is not kept", async () => {
  await using pickups = await openPickups();
  const { hub, options } = pickups;
  await pickups.change(8, { labels: list([]) });
  await pickups.change(12, { blockedBy: blockedBy(8) });
  const overtaken = {
    ...hub.hub,
    keepPickups: async (...kept: Parameters<typeof hub.hub.keepPickups>) => {
      await pickups.dispatch(ISSUE);
      return await hub.hub.keepPickups(...kept);
    },
  };
  await createPickups({ ...options(), storage: overtaken }).evaluate(signal);
  expect(pickups.stored(12).record).toEqual({});
  await pickups.evaluate();
  expect(pickups.reasons(12)).toEqual(["blocked-by"]);
});

test("an unread base and an unverified binding are asked for again", async () => {
  await using pickups = await openPickups();
  const { reads, scratch, source, options } = pickups;
  await pickups.change(13);
  await pickups.evaluate();
  await pickups.change(12);
  reads.answer("JigBase", () => outage);
  const retryAtMs = scratch.clock.now() + 60_000;
  expect(await pickups.evaluate()).toBe(retryAtMs);
  expect(pickups.reasons(12)).toEqual(["missing-base-sha"]);
  expect(await pickups.offered()).toEqual([workId(13)]);

  for (const [kind, again] of [
    ["unavailable", retryAtMs],
    ["outside", null],
  ] as const) {
    const unbound = createPickups({
      ...options(),
      source: {
        ...source,
        scope: { check: async () => ({ kind, cause: "down" }) as never },
      },
    });
    expect(await unbound.evaluate(signal)).toBe(again);
    expect(pickups.reasons(12)).toEqual(["not-enrolled"]);
  }
});

test("a slow registry does not hold the pickups of repositories whose bindings answered", async () => {
  await using testHub = await openPickups();
  const options = testHub.options();
  const [first] = options.source.repositories;
  if (!first) throw new HubFixtureError("the repository is missing");
  const second = { ...first, name: "Second", repositoryId: "1002" };
  const firstName = "example-owner/sample";
  const secondName = "example-owner/second";
  await testHub.change(12);
  const seed = testHub.stored(12);
  const candidates = [
    [first, 12],
    [second, 12],
  ] as const;
  const offered: string[] = [];
  const storage: typeof options.storage = {
    ...options.storage,
    enrollments: () =>
      options.storage.enrollments().map((host) => ({
        ...host,
        scope: { ...host.scope, repositories: [firstName, secondName] },
      })),
    pickupWork: (query) => ({
      ...options.storage.pickupWork(query),
      issues: candidates.map(([repo, number]) => {
        const item = issueTarget(repo.repositoryId, String(number));
        return {
          ...seed,
          workId: query.workIdOf(item),
          current: true,
          item: { ...seed.item, item },
        };
      }),
    }),
    offerWork: async ({ repo, offered: target }) => {
      if (target.targetKind !== "pickup")
        throw new HubFixtureError("expected a pickup");
      offered.push(`${repo}#${target.itemId}`);
      return { ok: true, changed: true };
    },
    keepPickups: async () => ({ ok: true, changed: false }),
  };
  const { evaluate } = createPickups({
    ...options,
    bindingWaitMs: 1,
    storage,
    source: {
      ...options.source,
      repositories: [first, second],
      scope: {
        ...options.source.scope,
        check: (subject) =>
          subject.kind === "repository" &&
          subject.repoId === second.repositoryId
            ? new Promise<never>(() => undefined)
            : Promise.resolve({ kind: "served", authorityGeneration: 1 }),
      },
      reader: {
        ...options.source.reader,
        base: () => options.source.reader.base(first),
      },
    },
  });
  const evaluation = evaluate(signal);
  await eventually(
    "the fast repository's pickup",
    () => offered.length > 0,
    500,
  );
  await evaluation;
  expect(offered).toEqual([`${firstName}#12`]);
});

/** A Hub with one marked issue whose binding check answers when a test says so. */
async function openHeldCheck() {
  const pickups = await openPickups();
  await pickups.change(12);
  const checks: {
    readonly signal: AbortSignal | undefined;
    readonly answer: (answer: ScopeAnswer) => void;
  }[] = [];
  const options = pickups.options();
  const { evaluate } = createPickups({
    ...options,
    bindingWaitMs: 1,
    source: {
      ...options.source,
      scope: {
        check: (_subject, _priority, stop) => {
          const { promise, resolve } = Promise.withResolvers<ScopeAnswer>();
          checks.push({ signal: stop, answer: resolve });
          return promise;
        },
      },
    },
  });
  return { ...pickups, checks, evaluate: () => evaluate(signal) };
}

test("a binding check that outlasts its evaluation serves a later one", async () => {
  await using pickups = await openHeldCheck();
  const { checks, scratch } = pickups;
  expect(await pickups.evaluate()).toBe(scratch.clock.now() + 1);
  expect(await pickups.offered()).toEqual([]);

  checks[0]?.answer({ kind: "served", authorityGeneration: 1 });
  scratch.advance(59_999);
  await pickups.evaluate();
  expect(await pickups.offered()).toEqual([WORK_ID]);
  expect(checks).toHaveLength(1);

  // An answer is used once, so the next evaluation asks again.
  await pickups.evaluate();
  expect(checks).toHaveLength(2);
});

test("a stalled binding check is waited on by each evaluation and replaced after a minute", async () => {
  await using pickups = await openHeldCheck();
  const { checks, scratch } = pickups;
  for (let round = 0; round < 3; round += 1) await pickups.evaluate();
  expect(checks).toHaveLength(1);
  expect(checks[0]?.signal?.aborted).toBe(false);

  scratch.advance(60_000);
  await pickups.evaluate();
  expect(checks).toHaveLength(2);
  expect(checks[0]?.signal?.aborted).toBe(true);
  expect(checks[1]?.signal?.aborted).toBe(false);

  // What the replaced check says late counts for nothing.
  checks[0]?.answer({ kind: "served", authorityGeneration: 1 });
  await pickups.evaluate();
  expect(await pickups.offered()).toEqual([]);
  expect(checks).toHaveLength(2);
});

test("an issue that no host has room to pick up says so, and is offered once one has", async () => {
  await using pickups = await openPickups();
  const { hub, host, scratch } = pickups;
  await pickups.change(12);
  const report = async (hostSampleSeq: number, pickup: number) =>
    expect(
      await signedBy(
        host.state.current(),
        hub.pin,
        scratch.clock,
        "/v1/status",
        {
          kind: "host.status",
          v: 1,
          id: `status-${hostSampleSeq}`,
          payload: {
            hostSampleSeq,
            sampledAtMs: scratch.clock.now(),
            availableSlots: 1,
            activeAttempts: 0,
            degraded: false,
            usableSlots: 1,
            stageSlots: { pickup, repair: 1, followup: 1, review: 1 },
          },
        },
      )(),
    ).toMatchObject({ status: 200 });
  await report(1, 0);
  await pickups.evaluate();
  expect(await pickups.offered()).toEqual([]);
  expect(pickups.reasons(12)).toEqual(["capacity-limit"]);
  const reads = createRecoveredWorkProjection({
    storage: hub.hub,
    repositories: [{ repositoryId: String(REPO_ID), repoId: ISSUE.repo }],
    now: scratch.clock.now,
  });
  expect(
    await reads["work.show"]({ workId: WORK_ID }, {
      access: { repositories: [ISSUE.repo], visibleHostIds: [] },
      signal,
    } as unknown as ViewerReadContext),
  ).toMatchObject({
    ok: true,
    value: {
      row: {
        state: "waiting",
        reason: expect.stringContaining("no machine has room for a pickup"),
      },
    },
  });
  await report(2, 1);
  await pickups.evaluate();
  expect(await pickups.offered()).toEqual([WORK_ID]);
});

test("an issue that loses its label keeps no record", async () => {
  await using pickups = await openPickups();
  await pickups.change(8, { labels: list([]) });
  await pickups.change(12, { blockedBy: blockedBy(8) });
  await pickups.evaluate();
  await pickups.change(12, { labels: list([]) });
  await pickups.evaluate();
  await pickups.change(12, { labels: list([{ name: LABEL }]) });
  expect(pickups.stored(12).record).toEqual({});
});

test("only a decision or a deadline starts an evaluation", async () => {
  await using pickups = await openPickups();
  const { hub, options, scratch, source } = pickups;
  let looks = 0;
  const work = hub.hub.pickupWork;
  const defects: string[] = [];
  const storage = {
    ...hub.hub,
    pickupWork: (query: Parameters<typeof work>[0]) => {
      looks += 1;
      return work(query);
    },
  };
  const until = async (what: string, done: () => boolean) => {
    const end = performance.now() + 4_000;
    while (!done()) {
      if (performance.now() > end) throw new HubFixtureError(what);
      await Bun.sleep(1);
    }
  };
  const settled = async () => {
    let last = -1;
    while (last !== looks) {
      last = looks;
      await Bun.sleep(50);
    }
    return looks;
  };
  await using running = startPickups({
    ...options(),
    source: { ...source, pickupLabel: LABEL },
    storage,
    onDefect: () => defects.push("defect"),
  });
  await settled();
  await pickups.change(12);
  await until("no offer", () => pickups.stored(12).offer !== undefined);
  const quiet = await settled();
  await Bun.sleep(50);
  expect(looks).toBe(quiet);

  const generation = pickups.stored(12).offer?.evaluation ?? 0;
  scratch.advance(OFFER_MS);
  await until(
    "no new offer",
    () => pickups.stored(12).offer?.evaluation === generation + 1,
  );
  await running?.[Symbol.asyncDispose]();
  const ended = looks;
  await pickups.change(12);
  await Bun.sleep(20);
  expect(looks).toBe(ended);
  // Without a label nothing is offered unasked.
  const onDefect = () => defects.push("defect");
  const withoutLabel = startPickups({ ...options(), onDefect });
  expect(withoutLabel).toBeDefined();
  await withoutLabel?.[Symbol.asyncDispose]();
  expect(looks).toBe(ended);
  expect(defects).toEqual([]);
});

test("repositories alternate as one slot frees, with priority and age within each turn", async () => {
  await using testHub = await openPickups();
  const options = testHub.options();
  const [first] = options.source.repositories;
  if (!first) throw new HubFixtureError("the repository is missing");
  const second = { ...first, name: "Second", repositoryId: "1002" };
  const sameName = { ...first, repositoryId: "1003" };
  const secondName = "example-owner/second";
  const firstName = "example-owner/sample";
  await testHub.change(12);
  const seed = testHub.stored(12);
  const candidates = [
    [sameName, 99, 4],
    [first, 12, 4],
    [first, 13, 1],
    [first, 14, 4],
    [second, 12, 4],
    [second, 13, 4],
  ] as const;
  const offered: string[] = [];
  let free = true;
  const storage: typeof options.storage = {
    ...options.storage,
    enrollments: () =>
      options.storage.enrollments().map((host) => ({
        ...host,
        scope: { ...host.scope, repositories: [firstName, secondName] },
      })),
    pickupWork: (query) => ({
      ...options.storage.pickupWork(query),
      issues: candidates.flatMap(([repo, number, priority]) => {
        const name = `${repo.owner.toLowerCase()}/${repo.name.toLowerCase()}`;
        if (offered.includes(`${name}#${number}`)) return [];
        const item = issueTarget(repo.repositoryId, String(number));
        return [
          {
            ...seed,
            workId: query.workIdOf(item),
            current: number !== 99,
            item: { ...seed.item, item, priority },
          },
        ];
      }),
    }),
    offerWork: async ({ repo, offered: target }) => {
      if (!free) return { ok: false, code: "busy", sqliteErrno: 5 };
      if (target.targetKind !== "pickup")
        throw new HubFixtureError("expected a pickup");
      free = false;
      offered.push(`${repo}#${target.itemId}`);
      return { ok: true, changed: true };
    },
    keepPickups: async () => ({ ok: true, changed: false }),
  };
  const { evaluate } = createPickups({
    ...options,
    storage,
    source: {
      ...options.source,
      repositories: [first, second, sameName],
      scope: {
        ...options.source.scope,
        check: async () => ({ kind: "served", authorityGeneration: 1 }),
      },
      reader: {
        ...options.source.reader,
        base: () => options.source.reader.base(first),
      },
    },
  });
  for (const _candidate of candidates) {
    free = true;
    await evaluate(signal);
  }
  expect(offered).toEqual([
    `${firstName}#13`,
    `${secondName}#12`,
    `${firstName}#12`,
    `${secondName}#13`,
    `${firstName}#14`,
  ]);
});

test.each(
  (
    [
      [
        "dispatch: {allowed_providers: [openai]}",
        "No runner allowed by dispatch.allowed_providers",
      ],
      ["dispatch: {allowed_providers: [unknown-provider]}", "unknown-provider"],
      ["dispatch: {allowed_providers: openai}", "dispatch.allowed_providers"],
      ["dispatch: {}", "could not read dispatch.allowed_providers", true],
      [
        "dispatch: {allowed_providers: []}",
        "No runner allowed by dispatch.allowed_providers",
      ],
      ["dispatch: {allowed_providers: null}", null],
      ["dispatch: {}", null],
      [
        "dispatch: {test_postgres: {major: 16, url_env: [PATH]}}",
        "dispatch.test_postgres",
      ],
      [
        "dispatch: {allowed_providers: [openai], allowed_providers: null}",
        "is invalid",
      ],
    ] as const
  ).map(([yaml, reason, truncated = false]) => ({ yaml, reason, truncated })),
)(
  "pickup reads dispatch policy at the repository base ($yaml)",
  async ({ yaml, reason, truncated }) => {
    await using pickups = await openPickups();
    const { hub, reads, scratch } = pickups;
    reads.answer("JigBase", ({ variables }) => {
      expect(variables.policy).toBe("HEAD:.config/jig.yaml");
      return baseAnswer(undefined, {
        isTruncated: truncated,
        text: yaml,
      });
    });
    await pickups.change(12);
    await pickups.evaluate();
    expect(await pickups.offered()).toEqual(reason ? [] : [WORK_ID]);
    if (reason) {
      const projection = createRecoveredWorkProjection({
        storage: hub.hub,
        repositories: [{ repositoryId: String(REPO_ID), repoId: ISSUE.repo }],
        now: scratch.clock.now,
      });
      expect(
        await projection["work.show"]({ workId: WORK_ID }, {
          access: { repositories: [ISSUE.repo], visibleHostIds: [] },
          signal,
        } as unknown as ViewerReadContext),
      ).toMatchObject({
        ok: true,
        value: { row: { reason: expect.stringContaining(reason) } },
      });
    }
  },
);

test("pickup holds for PostgreSQL and offers only to a host with the required major", async () => {
  await using pickups = await openPickups();
  const { hub, reads, scratch } = pickups;
  const second = openHost(scratch, hub, "postgres-host");
  const other = feedOf(second, hub, scratch);
  await second.join({
    ...request,
    scope: { repositories: [ISSUE.repo], queues: ["default"] },
  });
  reads.answer("JigBase", () =>
    baseAnswer(undefined, {
      isTruncated: false,
      text: "dispatch: {test_postgres: {major: 16, url_env: [TEST_DATABASE_URL]}}",
    }),
  );
  await pickups.change(12);
  await pickups.feed.poll(null);
  await other.poll(null);
  await pickups.evaluate();
  expect(await pickups.offered()).toEqual([]);
  expect((await other.poll(null)).events).toEqual([]);
  const projection = createRecoveredWorkProjection({
    storage: hub.hub,
    repositories: [{ repositoryId: String(REPO_ID), repoId: ISSUE.repo }],
    now: scratch.clock.now,
  });
  expect(
    await projection["work.show"]({ workId: WORK_ID }, {
      access: { repositories: [ISSUE.repo], visibleHostIds: [] },
      signal,
    } as unknown as ViewerReadContext),
  ).toMatchObject({
    ok: true,
    value: {
      row: {
        state: "blocked",
        reason: expect.stringContaining(
          "No eligible host provides PostgreSQL 16 for this pickup.",
        ),
      },
    },
  });

  const enrollment = second.state.read();
  if (!enrollment) throw new HubFixtureError("the host is not enrolled");
  const report = (hostSampleSeq: number, testPostgresMajors: number[]) =>
    signedBy(enrollment, hub.pin, scratch.clock, "/v1/status", {
      kind: "host.status",
      v: 1,
      id: `postgres-${hostSampleSeq}`,
      payload: {
        hostSampleSeq,
        sampledAtMs: scratch.clock.now(),
        availableSlots: 1,
        activeAttempts: 0,
        degraded: false,
        testPostgresMajors,
      },
    })();
  expect(await report(1, [17])).toMatchObject({ status: 200 });
  await pickups.evaluate();
  expect((await other.poll(null)).events).toEqual([]);
  expect(await report(2, [16, 17])).toMatchObject({ status: 200 });
  await pickups.evaluate();
  expect(await pickups.offered()).toEqual([]);
  expect((await other.poll(null)).events).toMatchObject([
    {
      payload: {
        workId: WORK_ID,
        target: { testPostgres: { major: 16, urlEnv: ["TEST_DATABASE_URL"] } },
      },
    },
  ]);
});
