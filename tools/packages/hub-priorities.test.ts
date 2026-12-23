// Scope: the declared priorities on a whole in-process Hub: the owner's command,
// the repository's record inside a read that is made anyway, the order of the
// offers that follows, and what a restart, a mistake or a missing record leaves.
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { issueTarget } from "../../packages/hub/src/intake/index.ts";
import { createDispatch } from "../../packages/hub/src/program/dispatch.ts";
import {
  createPickups,
  startPickups,
} from "../../packages/hub/src/program/pickups.ts";
import { createPrioritiesCommand } from "../../packages/hub/src/program/priorities-command.ts";
import { createPriorities } from "../../packages/hub/src/program/priorities.ts";
import { LAPSE_GRACE_MS } from "../../packages/hub/src/storage/lapse.ts";
import { WORK_LEASE_MS } from "../../packages/hub/src/storage/lease.ts";
import type {
  ViewerBatchReply,
  ViewerSnapshotReply,
} from "../../packages/protocol/src/contract/entry.ts";
import { FORGE, REPO_ID } from "./hub-intake-fixture.ts";
import { claim, openOffers, PARTITION, REPO } from "./hub-offers-fixture.ts";
import {
  baseAnswer,
  forbidden,
  issueAnswer,
  list,
  openIssuesAnswer,
  person,
} from "./hub-read-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";

const LABEL = "pickup";
const LEVELS = ["Urgent", "High", "Medium", "Low"];
const { signal } = new AbortController();
const POLICY = {
  text: "issue_tracker: { facets: { priority: { store: native } } }",
  isTruncated: false,
};

const objective = (id: string, lane: string, rest: string) =>
  `  - { id: ${id}, class: ${lane}, purpose: p, endState: e, owner: o, ${rest} }\n`;
const record = (level: string, scope: string, ...objectives: string[]) =>
  `format: priorities/v1\nlevel: ${level}\nscope: ${scope}\nrevision: 3\nobjectives:\n${objectives.join("")}`;
const epic = (scope: string, key: number) =>
  `epics: [{ scope: ${scope}, keys: ["#${key}"] }]`;

const REPOSITORY_RECORD = record(
  "repository",
  REPO,
  objective("first", "core", epic(REPO, 100)),
  objective("second", "tactical", epic(REPO, 200)),
);
const INDIVIDUAL = record(
  "individual",
  "owner",
  objective("mine", "core", epic(REPO, 200)),
  objective(
    "borrowed",
    "tactical",
    `refs: [{ level: repository, scope: ${REPO}, id: first }]`,
  ),
  objective("elsewhere", "tactical", epic("example-owner/other", 1)),
);

interface Issue {
  readonly priority?: number;
  readonly parent?: number;
  readonly labels?: readonly string[];
  readonly assigned?: boolean;
}

/** A file of the managed base as an answer with the base carries it. */
type File = { text: string; isTruncated: boolean } | null;

async function openPriorities(file: File | "denied") {
  const offers = await openOffers();
  const { hub, reads, scratch, source } = offers;
  await offers.join();
  const issues = new Map<number, Issue>();
  let current = file;
  const withRecord = <Reply extends ReturnType<typeof baseAnswer>>(
    reply: Reply,
  ): Reply => {
    if (reply.kind !== "success") return reply;
    const { repository } = reply.value.data as { repository: object };
    const denied = current === "denied";
    return {
      ...reply,
      value: {
        data: {
          repository: {
            ...repository,
            prioritiesRecord: denied ? null : current,
          },
        },
        ...(denied
          ? { errors: forbidden("repository", "prioritiesRecord") }
          : {}),
      },
    };
  };
  reads.answer("JigBase", () => withRecord(baseAnswer()));
  reads.answer("JigOpenIssues", () => withRecord(openIssuesAnswer({})));
  reads.answer("JigIssue", ({ variables }) => {
    const number = Number(variables.number);
    const { priority, parent, labels, assigned } = issues.get(number) ?? {};
    const reply = issueAnswer({
      number,
      parent:
        parent === undefined
          ? null
          : { number: parent, repository: { databaseId: REPO_ID } },
      labels: list((labels ?? [LABEL]).map((name) => ({ name }))),
      assignees: list(assigned ? [person(501)] : []),
      issueFieldValues: list(
        priority === undefined
          ? []
          : [{ name: LEVELS[priority - 1], field: { name: "Priority" } }],
      ),
    });
    if (reply.kind !== "success") return reply;
    const { repository } = reply.value.data as { repository: object };
    return {
      ...reply,
      value: {
        data: { repository: { ...repository, priorityPolicy: POLICY } },
      },
    };
  });
  const clock = {
    wallMs: scratch.clock.now,
    sleep: async () => "elapsed" as const,
  };
  /** A program that starts now: nothing it kept in memory is left. */
  const start = () => {
    const priorities = createPriorities({ storage: hub.hub, clock, source });
    return {
      priorities,
      command: createPrioritiesCommand({
        storage: hub.hub,
        clock,
        priorities,
      }),
      pickups: createPickups({
        storage: hub.hub,
        clock,
        random: randomBytes,
        source,
        label: LABEL,
        inTurn: offers.inTurn,
        priorities,
      }),
    };
  };
  let program = start();
  const numberOf = (workId: string) => Number(workId.split(":").at(-1));
  return {
    ...offers,
    /** Let the Hub read an issue as it is at the source. */
    async put(number: number, issue: Issue) {
      issues.set(number, issue);
      expect(
        await reads.refresher.refresh({
          partition: PARTITION,
          target: issueTarget(String(REPO_ID), String(number)),
        }),
      ).toEqual({ kind: "refreshed" });
    },
    file(next: File | "denied") {
      current = next;
    },
    async restart() {
      await hub.restart();
      program = start();
    },
    overall: () => program.priorities.order()?.overall,
    send: (input: object) => program.command({ actor: "operator", ...input }),
    /** The issues that one evaluation offers, in their order. */
    async offered() {
      await program.pickups.evaluate(signal);
      const { events } = await offers.feed.poll(null);
      return events.flatMap(({ payload }) =>
        "workId" in payload ? [numberOf(payload.workId)] : [],
      );
    },
    reasons: (number: number) =>
      hub.hub
        .pickupWork({
          partition: PARTITION,
          repositoryIds: [String(REPO_ID)],
          label: LABEL,
          workIdOf: (item) =>
            `issue:${FORGE}:${REPO_ID}:${JSON.parse(item)[1]}`,
        })
        .issues.find(({ workId }) => numberOf(workId) === number)?.record
        .waiting?.reasons,
  };
}

type Opened = Awaited<ReturnType<typeof openPriorities>>;

const work = (number: number) => `issue:${FORGE}:${REPO_ID}:${number}`;
const file = (text: string): File => ({ text, isTruncated: false });

/** Two epics, one issue in each, one in none and an urgent one. */
async function putBacklog(opened: Opened) {
  await opened.put(100, { labels: [] });
  await opened.put(200, { labels: [] });
  await opened.put(150, { labels: [], parent: 200 });
  await opened.put(21, { priority: 2 });
  await opened.put(22, { priority: 4, parent: 100 });
  await opened.put(23, { priority: 3, parent: 150 });
  await opened.put(24, { priority: 1 });
}

test("the repository's record orders the offers, in a read that is made anyway", async () => {
  await using plain = await openPriorities(null);
  await putBacklog(plain);
  // Without a record the tracker's priority decides.
  expect(await plain.offered()).toEqual([24, 21, 23, 22]);
  await using declared = await openPriorities(file(REPOSITORY_RECORD));
  await putBacklog(declared);
  expect(await declared.offered()).toEqual([24, 22, 23, 21]);
  const sent = ({ reads }: Opened) =>
    reads.requests.map(({ operation }) => operation);
  expect(sent(declared)).toEqual(sent(plain));
  const base = declared.reads.requests.find(
    ({ operation }) => operation === "JigBase",
  );
  expect(base?.variables.priorities).toBe("HEAD:.config/priorities.yaml");
});

test("the owner's record goes on top, is kept over a restart and can be taken back", async () => {
  await using hub = await openPriorities(file(REPOSITORY_RECORD));
  await putBacklog(hub);
  expect(await hub.send({ record: INDIVIDUAL })).toMatchObject({
    recorded: true,
    individual: { revision: 3, actor: "operator" },
  });
  expect(await hub.send({ record: INDIVIDUAL })).toMatchObject({
    recorded: false,
  });
  await hub.restart();
  expect(await hub.offered()).toEqual([24, 23, 22, 21]);
  const shown = await hub.send({});
  expect(shown).toMatchObject({
    individual: { revision: 3 },
    records: [
      {
        level: "individual",
        repositories: [REPO],
        objectives: [
          {
            name: "mine",
            lane: "core",
            share: 1,
            started: 1,
            work: [work(23)],
          },
          { name: "borrowed", lane: "tactical", share: 0.5, work: [work(22)] },
          { name: "elsewhere", lane: "tactical", share: 0.5, work: [] },
        ],
      },
    ],
    urgent: 1,
    unallocated: 1,
    problems: [
      "elsewhere: no machine may work in example-owner/other, so nothing of it starts there",
    ],
  });
  expect(await hub.send({ remove: true })).toMatchObject({
    recorded: true,
    individual: null,
    records: [{ level: "repository", revision: 3 }],
  });
  expect(await hub.send({ remove: true })).toMatchObject({ recorded: false });
});

test("an older or different record under a known revision is refused, and nothing changes", async () => {
  await using hub = await openPriorities(file(REPOSITORY_RECORD));
  await hub.send({ record: INDIVIDUAL });
  const refused = async (input: object, code: object) =>
    await expect(hub.send(input)).rejects.toMatchObject(code);
  await refused(
    { record: INDIVIDUAL.replace("revision: 3", "revision: 2") },
    { code: "stale-revision" },
  );
  await refused(
    { record: INDIVIDUAL.replace("purpose: p", "purpose: q") },
    { code: "revision-conflict" },
  );
  await refused(
    { record: REPOSITORY_RECORD },
    { message: "the record's level is repository, not individual" },
  );
  await refused(
    { weights: "lanes: {}" },
    { message: "--weights goes with the record in --file" },
  );
  const decisions = hub.hub.hub.decisions();
  // The weights may change alone, and stay when a later call leaves them out.
  const weights = "lanes: { tactical: 0 }";
  expect(await hub.send({ record: INDIVIDUAL, weights })).toMatchObject({
    recorded: true,
  });
  expect(hub.hub.hub.decisions()).toBe(decisions + 1);
  expect(await hub.send({ record: INDIVIDUAL })).toMatchObject({
    recorded: false,
    lanes: expect.arrayContaining([{ lane: "tactical", share: 0, started: 0 }]),
  });
});

test("a lane without weight waits, and says why", async () => {
  await using hub = await openPriorities(file(REPOSITORY_RECORD));
  await putBacklog(hub);
  await hub.send({ record: INDIVIDUAL, weights: "lanes: { tactical: 0 }" });
  expect(await hub.offered()).toEqual([24, 23, 21]);
  expect(hub.reasons(22)).toEqual([{ code: "lane-paused", lane: "tactical" }]);
});

test("a paused lane holds its pickup in the queue row and resumes", async () => {
  await using hub = await openPriorities(file(REPOSITORY_RECORD));
  await hub.hub.admin.allowViewer({ ...terms, repositories: [REPO] });
  await putBacklog(hub);
  await hub.send({ record: INDIVIDUAL, weights: "lanes: { tactical: 0 }" });
  expect(await hub.offered()).toEqual([24, 23, 21]);
  const snapshot = async (headers: Record<string, string>) => {
    const reply = await ask(
      hub.hub,
      "feed",
      "/feed/snapshot",
      headers,
      frame("viewer.snapshot", { views: ["work"] }),
    );
    expect(reply.status).toBe(200);
    return reply.payload as unknown as ViewerSnapshotReply["payload"];
  };
  const optedIn = { ...asAlice, "x-jig-paused-lane": "1" };
  const rowOf = async (headers: Record<string, string>) =>
    (await snapshot(headers)).rows.find(({ workId }) => workId === work(22));
  expect(await rowOf(optedIn)).toMatchObject({
    state: "waiting",
    pausedLane: "tactical",
  });
  expect((await rowOf(optedIn))?.reason).toContain(
    "the Tactical priority lane is paused.",
  );
  expect(await rowOf(asAlice)).not.toHaveProperty("pausedLane");
  // A lane change is visible to an open Queue even without an offer.
  const storage = hub.hub.hub;
  const pickup = storage
    .pickupWork({
      partition: PARTITION,
      repositoryIds: [String(REPO_ID)],
      label: LABEL,
      workIdOf: (item) => work(Number(JSON.parse(item)[1])),
    })
    .issues.find(({ workId }) => workId === work(22));
  if (!pickup?.record.waiting) throw new Error("expected waiting pickup");
  const record = {};
  for (const next of [record, pickup.record]) {
    const { cursor } = await snapshot(optedIn);
    await storage.keepPickups(
      [{ ...pickup, record: next }],
      [work(21), work(23), work(24)],
    );
    const reply = await ask(
      hub.hub,
      "feed",
      "/feed/changes",
      optedIn,
      frame("viewer.changes", { cursor, waitMs: 0 }),
    );
    expect(reply.status).toBe(200);
    const { updates } = reply.payload as unknown as ViewerBatchReply["payload"];
    const row = updates.find(({ workId }) => workId === pickup.workId);
    expect(row?.state).toBe("waiting");
    expect(row?.pausedLane).toBe(next === record ? undefined : "tactical");
  }
  // Lifting the pause offers the pickup, and its row stops saying it is held.
  await hub.send({ record: INDIVIDUAL, weights: "lanes: {}" });
  expect(await hub.offered()).toContain(22);
  const resumed = await rowOf(optedIn);
  expect(resumed).toMatchObject({ state: "queued" });
  expect(resumed).not.toHaveProperty("pausedLane");
  expect(resumed?.reason ?? "").not.toContain("paused");
});

test("a broken or unreadable record holds no issue and is named", async () => {
  for (const [broken, why] of [
    [file("format: ["), "is not YAML"],
    [{ text: "x", isTruncated: true }, "usable size"],
    ["denied", "GitHub did not return"],
  ] as const) {
    await using hub = await openPriorities(broken);
    await putBacklog(hub);
    expect(await hub.offered()).toEqual([24, 21, 23, 22]);
    expect(await hub.send({})).toMatchObject({
      records: [],
      problems: [expect.stringContaining(why)],
    });
    // The individual record still orders what it names itself.
    await hub.send({ record: INDIVIDUAL });
    expect(await hub.send({})).toMatchObject({
      records: [{ level: "individual" }],
      problems: expect.arrayContaining([
        expect.stringContaining("individual objective borrowed references"),
      ]),
    });
  }
});

test("starts of the week count until Monday, also after a restart", async () => {
  await using hub = await openPriorities(file(REPOSITORY_RECORD));
  await hub.put(100, { labels: [] });
  await hub.put(200, { labels: [] });
  await hub.put(31, { parent: 100 });
  expect(await hub.offered()).toEqual([31]);
  const served = await hub.feed.poll(null);
  expect(await claim(hub, served)).toMatchObject({ ok: true });
  await hub.restart();
  // Core got a start, so the tactical one is due before a second core one.
  await hub.put(32, { parent: 100 });
  await hub.put(33, { parent: 200 });
  expect(await hub.offered()).toEqual([33, 32]);
  expect(await hub.send({})).toMatchObject({
    lanes: expect.arrayContaining([
      expect.objectContaining({ lane: "core", started: 2 }),
    ]),
  });
  hub.scratch.advance(7 * 86_400_000);
  expect(await hub.send({})).toMatchObject({
    lanes: expect.arrayContaining([
      expect.objectContaining({ lane: "core", started: 0 }),
    ]),
  });
});

test("an issue whose parent was never read is named unless an objective has it anyway", async () => {
  await using hub = await openPriorities(file(REPOSITORY_RECORD));
  await hub.put(41, { parent: 999 });
  await hub.put(100, { parent: 998 });
  expect(await hub.offered()).toEqual([100, 41]);
  expect(await hub.send({})).toMatchObject({
    problems: [
      `${REPO} #41: a parent was not read, and what was read is in no objective, so it goes last`,
    ],
  });
});

test("a lane that had nothing to start claims no arrears", async () => {
  await using hub = await openPriorities(file(REPOSITORY_RECORD));
  await hub.put(100, { labels: [] });
  await hub.put(200, { labels: [] });
  for (const number of [51, 52, 53]) {
    await hub.put(number, { parent: 100 });
    expect(await hub.offered()).toEqual([number]);
    await claim(hub, await hub.feed.poll(null), `lease-${number}`);
  }
  expect(await hub.offered()).toEqual([]);
  await hub.put(54, { parent: 100 });
  await hub.put(55, { parent: 100 });
  await hub.put(56, { parent: 200 });
  await hub.put(57, { parent: 200 });
  expect(await hub.offered()).toEqual([54, 56, 55, 57]);
});

test("an issue that is only offered keeps its lane in the count", async () => {
  await using hub = await openPriorities(file(REPOSITORY_RECORD));
  await hub.put(100, { labels: [] });
  await hub.put(200, { labels: [] });
  await hub.put(61, { parent: 200 });
  expect(await hub.offered()).toEqual([61]);
  const waiting = await hub.feed.poll(null);
  for (const number of [51, 52, 53, 54, 55, 56]) {
    await hub.put(number, { parent: 100 });
    await hub.offered();
    const served = await hub.feed.poll(waiting.cursor);
    await claim(hub, served, `lease-${number}`);
    // Core has nothing left to start, so it counts anew; tactical has 61.
    await hub.offered();
  }
  await hub.put(57, { parent: 100 });
  await hub.put(62, { parent: 200 });
  expect((await hub.offered()).slice(-2)).toEqual([62, 57]);
});

test("a pending offer keeps its original start time after a restart", async () => {
  await using hub = await openPriorities(file(REPOSITORY_RECORD));
  await hub.put(100, { labels: [] });
  await hub.put(61, { parent: 100 });
  expect(await hub.offered()).toEqual([61]);
  const offeredAtMs = hub.scratch.clock.now();
  hub.scratch.advance(1_000);
  await hub.restart();
  expect(hub.overall()?.week.charges).toMatchObject([{ atMs: offeredAtMs }]);
});

test("other weights leave alone what earlier starts earned the peripheral lane", async () => {
  await using hub = await openPriorities(file(REPOSITORY_RECORD));
  await hub.put(100, { labels: [] });
  await hub.put(200, { labels: [] });
  await hub.put(31, { parent: 100 });
  await hub.offered();
  await claim(hub, await hub.feed.poll(null));
  hub.scratch.advance(1_000);
  const lanes =
    "lanes: { core: 0, tactical: 50, peripheral: 50, bug-other: 0 }";
  await hub.send({ record: INDIVIDUAL, weights: lanes });
  await hub.put(32, { parent: 100 });
  await hub.offered();
  const earned = () =>
    hub.overall()?.week.charges.map((charge) => charge.peripheralShare);
  expect(earned()).toEqual([0.1, 0.5]);
  await hub.send({ remove: true });
  expect(earned()).toEqual([0.1, 0.1]);
});

test("the owner's holds keep work outside the objectives waiting, and a dispatch still starts it", async () => {
  await using hub = await openPriorities(file(REPOSITORY_RECORD));
  const held = `repositories:\n  ${REPO}: { unallocated: hold }\n`;
  const shown = await hub.send({ record: INDIVIDUAL, weights: held });
  expect(shown).toMatchObject({
    unused: [],
    holds: [{ repository: REPO, held: ["work in no objective"] }],
  });
  await hub.put(100, { labels: [] });
  await hub.put(41, {});
  await hub.put(42, { parent: 100 });
  expect(await hub.offered()).toEqual([42]);
  expect(hub.reasons(41)).toEqual([
    {
      code: "unallocated-held",
      detail:
        "unallocated work is held by policy (hold); a dispatch of the issue still starts it",
    },
  ]);
  await hub.dispatch({ repo: REPO, number: "41" });
  const { events } = await hub.feed.poll(null);
  expect(
    events.flatMap(({ payload }) =>
      "workId" in payload ? [payload.workId.split(":").at(-1)] : [],
    ),
  ).toContain("41");
  // Without the hold it starts by itself again.
  await hub.send({ record: INDIVIDUAL, weights: "lanes: {}" });
  await hub.put(43, {});
  expect(await hub.offered()).toContain(43);
});

test("a dispatched issue comes back after a host stop while unallocated work stays held", async () => {
  await using hub = await openPriorities(file(REPOSITORY_RECORD));
  const held = `repositories:\n  ${REPO}: { unallocated: hold }\n`;
  await hub.send({ record: INDIVIDUAL, weights: held });
  await hub.put(41, {});
  await hub.put(44, {});
  expect(await hub.offered()).toEqual([]);
  await hub.dispatch({ repo: REPO, number: "41" });
  const served = await hub.feed.poll(null);
  expect(served.events).toHaveLength(1);
  const claimed = await claim(hub, served, "lease-41");
  expect(claimed).toMatchObject({ ok: true });
  if (!claimed.ok) throw new Error("expected claim");
  const enrollment = hub.host.state.read();
  if (!enrollment) throw new Error("expected enrolled host");
  const storage = hub.hub.hub;
  const released = await storage.releaseLease({
    id: "shutdown-41",
    idempotencyKey: "shutdown-41",
    hostId: enrollment.hostId,
    authorityGeneration: 1,
    workId: work(41),
    attempt: claimed.value.attempt,
    leaseId: claimed.value.leaseId,
    reason: "host-shutdown",
    nowMs: hub.scratch.clock.now(),
  });
  expect(released).toMatchObject({ ok: true });
  await hub.restart();
  expect(await hub.offered()).toEqual([41]);
  expect(hub.reasons(44)).toMatchObject([{ code: "unallocated-held" }]);
});

async function dispatchClaim(hub: Opened, number: number, leaseId: string) {
  const dispatch = createDispatch({
    storage: hub.hub.hub,
    clock: { wallMs: hub.scratch.clock.now },
    random: randomBytes,
    source: hub.source,
    inTurn: hub.inTurn,
  });
  await dispatch({ repo: REPO, number: String(number) });
  const served = await hub.feed.poll(null);
  const matching = {
    ...served,
    events: served.events.filter(
      ({ payload }) => "workId" in payload && payload.workId === work(number),
    ),
  };
  expect(matching.events).toHaveLength(1);
  const claimed = await claim(hub, matching, leaseId);
  expect(claimed).toMatchObject({ ok: true });
  if (!claimed.ok) throw new Error("expected claim");
  const enrollment = hub.host.state.read();
  if (!enrollment) throw new Error("expected enrolled host");
  return { claimed: claimed.value, hostId: enrollment.hostId };
}

async function releaseAttempt(
  hub: Opened,
  number: number,
  leaseId: string,
  reason: string,
) {
  const { claimed, hostId } = await dispatchClaim(hub, number, leaseId);
  const released = await hub.hub.hub.releaseLease({
    id: `${reason}-${number}-${claimed.attempt}`,
    idempotencyKey: `${reason}-${number}-${claimed.attempt}`,
    hostId,
    authorityGeneration: 1,
    workId: work(number),
    attempt: claimed.attempt,
    leaseId: claimed.leaseId,
    reason,
    nowMs: hub.scratch.clock.now(),
  });
  expect(released).toMatchObject({ ok: true });
  return claimed;
}

async function grantRetry(hub: Opened, number: number, attempt: number) {
  const key = `retry-${number}-${attempt}`;
  const retried = await hub.hub.hub.decideViewerWork(key, (rows) => {
    const refusal = rows.record({
      principalId: "front:alice@example.test",
      principalKind: "human",
      requestId: key,
      requestRevision: 1,
      action: "retry",
      workId: work(number),
      attempt: null,
      repoId: REPO,
      key,
      payloadDigest: `sha256:${"1".repeat(64)}`,
      arguments: { attempt },
      reason: null,
      outcome: { ok: true },
    });
    return { keep: refusal === undefined, value: refusal };
  });
  expect(retried).toMatchObject({ ok: true, value: undefined });
}

test("an unlabelled dispatched issue comes back after a host stop past an unallocated hold", async () => {
  await using hub = await openPriorities(file(REPOSITORY_RECORD));
  const held = `repositories:\n  ${REPO}: { unallocated: hold }\n`;
  await hub.send({ record: INDIVIDUAL, weights: held });
  await hub.put(45, { labels: [] });
  await hub.put(46, { labels: [] });
  expect(await hub.offered()).toEqual([]);
  await releaseAttempt(hub, 45, "lease-45", "host-shutdown");
  await hub.restart();
  expect(await hub.offered()).toEqual([45]);
  // Also works through startPickups when no pickup label is configured.
  await hub.put(47, { labels: [] });
  await releaseAttempt(hub, 47, "lease-47", "host-shutdown");
  const loopClock = {
    wallMs: hub.scratch.clock.now,
    sleep: (_ms: number, signal?: AbortSignal) =>
      new Promise<"elapsed" | "aborted">((resolve) => {
        if (signal?.aborted) return resolve("aborted");
        const timer = setTimeout(() => resolve("elapsed"), 5);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve("aborted");
          },
          { once: true },
        );
      }),
  };
  await using _running = startPickups({
    storage: hub.hub.hub,
    clock: loopClock,
    random: randomBytes,
    source: { ...hub.source, pickupLabel: undefined },
    inTurn: hub.inTurn,
    priorities: createPriorities({
      storage: hub.hub.hub,
      clock: loopClock,
      source: hub.source,
    }),
    onDefect: () => {
      throw new Error("pickup loop defect");
    },
  });
  const deadline = performance.now() + 4_000;
  let offered: number[] = [];
  while (performance.now() < deadline) {
    const { events } = await hub.feed.poll(null);
    offered = events.flatMap(({ payload }) =>
      "workId" in payload ? [Number(payload.workId.split(":").at(-1))] : [],
    );
    if (offered.includes(47)) break;
    await Bun.sleep(10);
  }
  expect(offered).toContain(47);
  expect(offered).not.toContain(46);
});

test("only a host stop that returned this attempt's try bypasses an unallocated hold", async () => {
  await using hub = await openPriorities(file(REPOSITORY_RECORD));
  const held = `repositories:\n  ${REPO}: { unallocated: hold }\n`;
  await hub.send({ record: INDIVIDUAL, weights: held });
  // Non-shutdown release that returns pickup budget.
  await hub.put(46, {});
  await releaseAttempt(hub, 46, "lease-46", "source-ineligible");
  // Terminal shutdown-unrelated release followed by an operator retry slot.
  await hub.put(47, {});
  const refused = await releaseAttempt(
    hub,
    47,
    "lease-47",
    "refused-before-launch",
  );
  await grantRetry(hub, 47, refused.attempt);
  // Attempt 1 returned a shutdown try; attempt 2 ended terminally and got an operator retry.
  await hub.put(48, {});
  await releaseAttempt(hub, 48, "lease-48-1", "host-shutdown");
  await hub.restart();
  expect(await hub.offered()).toEqual([48]);
  const served48 = await hub.feed.poll(null);
  const claimed48 = await claim(hub, served48, "lease-48-2");
  expect(claimed48).toMatchObject({ ok: true });
  if (!claimed48.ok) throw new Error("expected claim 48-2");
  const enrollment = hub.host.state.read();
  if (!enrollment) throw new Error("expected enrolled host");
  expect(
    await hub.hub.hub.releaseLease({
      id: "refused-48-2",
      idempotencyKey: "refused-48-2",
      hostId: enrollment.hostId,
      authorityGeneration: 1,
      workId: work(48),
      attempt: claimed48.value.attempt,
      leaseId: claimed48.value.leaseId,
      reason: "refused-before-launch",
      nowMs: hub.scratch.clock.now(),
    }),
  ).toMatchObject({ ok: true });
  await grantRetry(hub, 48, claimed48.value.attempt);
  // Earlier lapse spent the automatic retry, so a later host stop records no return.
  await hub.put(49, {});
  await dispatchClaim(hub, 49, "lease-49-1");
  hub.scratch.advance(WORK_LEASE_MS + LAPSE_GRACE_MS + 1);
  expect(await hub.hub.hub.lapseAttempts()).toMatchObject({
    ok: true,
    value: [expect.objectContaining({ workId: work(49), givenBack: true })],
  });
  const secondShutdown = await releaseAttempt(
    hub,
    49,
    "lease-49-2",
    "host-shutdown",
  );
  await grantRetry(hub, 49, secondShutdown.attempt);

  await hub.restart();
  expect(await hub.offered()).toEqual([]);
  for (const number of [46, 47, 48, 49])
    expect(hub.reasons(number)).toMatchObject([{ code: "unallocated-held" }]);
});

test("a dispatched bug-other issue returned after a host stop still waits under lane-paused", async () => {
  await using hub = await openPriorities(file(REPOSITORY_RECORD));
  const bug = { labels: [LABEL, "bug"], assigned: true, priority: 3 };
  await hub.send({
    record: INDIVIDUAL,
    weights: `repositories:\n  ${REPO}: { hold_bug_other: true }\n`,
  });
  await hub.put(52, bug);
  await releaseAttempt(hub, 52, "lease-52", "host-shutdown");
  await hub.restart();
  expect(await hub.offered()).toEqual([]);
  expect(hub.reasons(52)).toMatchObject([{ code: "lane-paused" }]);
});

test("an owner's hold of other bugs keeps them waiting in that repository", async () => {
  await using hub = await openPriorities(file(REPOSITORY_RECORD));
  const bug = { labels: [LABEL, "bug"], assigned: true, priority: 3 };
  const shown = await hub.send({
    record: INDIVIDUAL,
    weights: `repositories:\n  ${REPO}: { hold_bug_other: true }\n`,
  });
  expect(shown).toMatchObject({
    holds: [
      { repository: REPO, held: ["assigned bugs in the Other bugs lane"] },
    ],
  });
  await hub.put(51, bug);
  expect(await hub.offered()).toEqual([]);
  expect(hub.reasons(51)).toEqual([
    expect.objectContaining({ code: "lane-paused" }),
  ]);
  await hub.send({ record: INDIVIDUAL, weights: "lanes: {}" });
  expect(await hub.offered()).toEqual([51]);
});

test("the order over all repositories counts the starts each repository waited", async () => {
  await using hub = await openPriorities(file(REPOSITORY_RECORD));
  await hub.put(100, { labels: [] });
  await hub.put(31, { parent: 100 });
  await hub.offered();
  expect(hub.overall()?.startsWaited).toEqual({ [REPO]: 0 });
});

test("a repository without any records still has a stored turn", async () => {
  await using hub = await openPriorities(null);
  await hub.put(31, {});
  await hub.offered();
  await claim(hub, await hub.feed.poll(null));
  await hub.restart();
  expect(hub.overall()).toMatchObject({
    enforce: false,
    startsWaited: { [REPO]: 0 },
  });
});

test("the order over all repositories knows every objective", async () => {
  await using hub = await openPriorities(file(REPOSITORY_RECORD));
  await putBacklog(hub);
  await hub.offered();
  await hub.send({ record: INDIVIDUAL });
  expect(hub.overall()?.objectives).toMatchObject([
    { lane: "core", share: 1 },
    { lane: "tactical", share: 0.5 },
    { lane: "tactical", share: 0.5 },
  ]);
});

test("a record read after the week opened recounts what it owes", async () => {
  await using hub = await openPriorities(null);
  await hub.send({ record: INDIVIDUAL });
  await hub.put(100, { labels: [] });
  await hub.put(200, { labels: [] });
  for (const number of [31, 32]) {
    await hub.put(number, { parent: 100 });
    await hub.offered();
    await claim(hub, await hub.feed.poll(null), `lease-${number}`);
  }
  hub.scratch.advance(7 * 86_400_000);
  // Without the repository's record those starts were in no objective.
  expect(hub.overall()?.week.d0).toBe(0);
  hub.file(file(REPOSITORY_RECORD));
  const [repository] = hub.source.repositories;
  if (repository) await hub.source.reader.base(repository, signal);
  expect(hub.overall()?.week.d0).toBeCloseTo(0.2);
});

test("a parent read after the week opened recounts what it owes", async () => {
  await using hub = await openPriorities(file(REPOSITORY_RECORD));
  await hub.put(200, { labels: [] });
  for (const number of [31, 32]) {
    await hub.put(number, { parent: 100 });
    await hub.offered();
    await claim(hub, await hub.feed.poll(null), `lease-${number}`);
  }
  hub.scratch.advance(7 * 86_400_000);
  // Their parent was not read, so they were in no objective.
  expect(hub.overall()?.week.d0).toBe(0);
  await hub.put(100, { labels: [] });
  expect(hub.overall()?.week.d0).toBeCloseTo(0.2);
});

test("a week opens with what the last one owed the peripheral lane", async () => {
  await using hub = await openPriorities(file(REPOSITORY_RECORD));
  await hub.put(100, { labels: [] });
  await hub.put(200, { labels: [] });
  for (const number of [31, 32]) {
    await hub.put(number, { parent: 100 });
    await hub.offered();
    await claim(hub, await hub.feed.poll(null), `lease-${number}`);
  }
  expect(hub.overall()?.week.d0).toBe(0);
  hub.scratch.advance(7 * 86_400_000);
  // Two starts earned the floor a tenth of a start each, and none repaid it.
  expect(hub.overall()?.week.d0).toBeCloseTo(0.2);
});
