/**
 * The change feed on the host protocol, over the process adapter's store
 * and change wait port: a held call answers within its hold when nothing
 * moved, an applied delivery, a re-validation and a sweep each bump the
 * target and wake the call held for it, a host's 33rd held call is
 * refused, the watch credential reaches `changes` and `read` and nothing
 * else, and a call that meets another writer's lock waits for it to take
 * its hold, or is told to try again shortly when the lock outlasts that
 * wait.
 */
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { NO_LINEAR_ROWS } from "./linear-stubs.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ok, type Outcome } from "../../../shared/outcome.ts";
import { currentMs } from "../../../shared/time.ts";
import { fakePorts } from "../../core/__tests__/fake-ports.ts";
import {
  type IntakeHarness,
  intakeHarness,
} from "../../core/__tests__/webhook-harness.ts";
import { applyHandler } from "../../core/apply-deliveries.ts";
import {
  releaseChangeHold,
  takeChangeHold,
} from "../../core/change-operations.ts";
import { signalingStorage } from "../../core/change-wait.ts";
import { CHANGES_RETRY_MS, hostChanges } from "../../core/changes.ts";
import {
  generateIdentity,
  hashText,
  openIdentity,
  randomToken,
} from "../../core/host-crypto.ts";
import {
  approveJoin,
  openJoin,
  redeemJoin,
} from "../../core/host-operations.ts";
import { hostRoutes } from "../../core/host-routes.ts";
import { CHANGES_BUSY_CODE } from "../../core/host-wire.ts";
import {
  DIRECTORY_PARTITION,
  hostPartition,
  repositoryPartition,
} from "../../core/partitions.ts";
import type { HubEvent } from "../../core/observability.ts";
import type { HubPorts } from "../../core/ports.ts";
import type { UnitContext } from "../../core/unit.ts";
import { codedResponse } from "../../core/routes.ts";
import type { HubResponse } from "../../core/serving.ts";
import { runUnit } from "../../core/unit.ts";
import { APPLY_JOB } from "../../core/webhooks.ts";
import {
  readWorldTargets,
  type TargetWrite,
  writeWorld,
} from "../../core/world-operations.ts";
import type { WorldReader } from "../../core/world-reader.ts";
import { ACTIVE_INTERVAL_MS } from "../../core/world-refresh.ts";
import {
  ACTIVE_JOB,
  reconciliationHandler,
  SWEEP_JOB,
} from "../../core/world-scheduling.ts";
import { processChanges } from "../../process/changes.ts";
import { openHubSqlite } from "../../process/sqlite.ts";
import { createStorage } from "../storage.ts";

const REPOSITORY = "acme/widgets";
const PARTITION = repositoryPartition(REPOSITORY);
const START = 1_800_000_000_000;
const HEAD = "a".repeat(40);
const encoder = new TextEncoder();

let closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers) close();
  closers = [];
});

interface Answer {
  readonly status: number;
  readonly body: {
    cursor?: string;
    queues?: string[];
    changes?: ({ version: number; kinds: string[] } & Record<
      string,
      unknown
    >)[];
    resync?: { code: string };
    error?: { code: string; retryMs?: number };
  };
}

/** The host protocol's change feed over `ports`, with one host enrolled. */
async function feed(
  base: HubPorts,
  heldCalls?: number,
  holdTakeMs?: number,
  queues: readonly string[] = [],
) {
  // A re-check longer than any test waits: only a bump's signal wakes a call in time.
  const changes = processChanges(base, 60_000);
  const ports: HubPorts = {
    ...base,
    storage: signalingStorage(base.storage, changes),
    changes,
  };
  const identity = await openIdentity(await generateIdentity());
  const routes = hostRoutes({
    ports,
    identity,
    releaseAt: START,
    readWorld: async () => ok(codedResponse(200, "unused", "unused")),
    changes: hostChanges({
      ports,
      identity,
      ...(heldCalls === undefined ? {} : { heldCalls }),
      ...(holdTakeMs === undefined ? {} : { holdTakeMs }),
    }),
  });
  const credential = randomToken();
  const watch = randomToken();
  const scope = { repositories: [REPOSITORY], queues: [...queues] };
  const request = {
    ...scope,
    name: "host",
    user: "host",
    machineId: "host",
    version: "0.1.0",
    releaseAt: START,
    publicKey: "test-key",
  };
  const now = base.clock.now();
  const directory = async <I, R>(
    op: Parameters<typeof base.storage.run<I, R>>[2],
    input: I,
  ) =>
    runUnit(base, { name: "test:enroll", timeoutMs: 1_000 }, (context) =>
      base.storage.run(context, DIRECTORY_PARTITION, op, input),
    );
  await directory(openJoin, {
    code: "ABCD2345",
    request,
    expiresAt: now + 60_000,
    pollHash: "poll",
    address: "127.0.0.1",
  });
  await directory(approveJoin, {
    code: "ABCD2345",
    now,
    actor: "admin",
    grant: "grant",
    refused: false,
    scope,
    fingerprint: "host",
  });
  expect(
    await directory(redeemJoin, {
      code: "ABCD2345",
      now,
      grant: "grant",
      host: "host",
      request,
      scope,
      credentialHash: await hashText(credential),
      watchHash: await hashText(watch),
      expiresAt: now + 24 * 60 * 60_000,
    }),
  ).toEqual(ok(true));

  const call = async (
    path: string,
    body: unknown,
    bearer = credential,
    stop?: AbortSignal,
  ): Promise<Answer> => {
    const handler = routes.get(path);
    if (!handler) throw new Error(`no route ${path}`);
    const answered: Outcome<HubResponse> = await runUnit(
      ports,
      {
        name: `host:/v1/${path}`,
        timeoutMs: 60_000,
        ...(stop === undefined ? {} : { stop }),
      },
      (context) =>
        handler(context, {
          method: "POST",
          path: `/v1/${path}`,
          query: {},
          credential: bearer,
          signatureHeaders: {},
          body: encoder.encode(JSON.stringify(body)),
          receivedAt: base.clock.now(),
        }),
    );
    if (!answered.ok) throw new Error(JSON.stringify(answered.failure));
    return {
      status: answered.value.status,
      body: JSON.parse(answered.value.body) as Answer["body"],
    };
  };
  /** The cursor a first call gets for `subscription`. */
  const cursor = async (subscription: Record<string, unknown>) => {
    const first = await call("changes", subscription);
    expect(first.body.resync?.code).toBe("first-call");
    return first.body.cursor as string;
  };
  return { ports, call, cursor, credential, watch };
}

function store() {
  const opened = openHubSqlite(":memory:");
  if (!opened.ok) throw new Error(opened.failure.reason);
  const sqlite = opened.value;
  closers.push(() => sqlite.close());
  return { ...fakePorts(START), storage: createStorage(sqlite.db, sqlite) };
}

/**
 * The store over a database file on the host calls' fail-fast connection
 * (no busy timeout), with a second connection that can hold its write lock
 * as the worker's and intake's writes do.
 */
function contendedStore() {
  const dir = mkdtempSync(join(tmpdir(), "hub-change-feed-"));
  const file = join(dir, "hub.sqlite");
  const opened = openHubSqlite(file, 0);
  if (!opened.ok) throw new Error(opened.failure.reason);
  const sqlite = opened.value;
  const writer = new Database(file);
  const base = fakePorts(START);
  const events: HubEvent[] = [];
  let locked = false;
  const unlock = () => {
    if (locked) writer.run("ROLLBACK");
    locked = false;
  };
  closers.push(() => {
    unlock();
    writer.close();
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    ports: {
      ...base,
      storage: createStorage(sqlite.db, sqlite),
      observability: {
        ...base.observability,
        event: (context: UnitContext, event: HubEvent) => {
          events.push(event);
          return base.observability.event(context, event);
        },
      },
    },
    events,
    lock: () => {
      writer.run("BEGIN IMMEDIATE");
      locked = true;
    },
    unlock,
  };
}

const pullTarget = (pull: number, kinds?: string[]) => ({
  kind: "pull",
  repository: REPOSITORY,
  pull,
  ...(kinds === undefined ? {} : { kinds }),
});

/** Resolves once `answer` settled, or rejects after `ms` real milliseconds. */
async function within<T>(answer: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`no answer within ${ms} ms`)),
      ms,
    );
  });
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(timer);
  }
}

test("a call with nothing moved returns within its hold, with the same cursor", async () => {
  const { call, cursor } = await feed(store());
  const held = await cursor({ scope: true });
  const began = currentMs();
  const answer = await within(
    call("changes", { scope: true, cursor: held, holdMs: 300 }),
    5_000,
  );
  expect(currentMs() - began).toBeGreaterThanOrEqual(250);
  expect(answer).toEqual({
    status: 200,
    body: { cursor: held, changes: [] },
  });
});

test("a call that meets another writer's lock waits for it, takes its hold and answers as usual", async () => {
  const store = contendedStore();
  const { call, cursor } = await feed(store.ports);
  const held = await cursor({ scope: true });
  store.lock();
  // The lock is held for less than the call's wait for it.
  const unlocking = setTimeout(store.unlock, 200);
  try {
    const answer = await within(
      call("changes", { scope: true, cursor: held, holdMs: 0 }),
      5_000,
    );
    expect(answer).toEqual({
      status: 200,
      body: { cursor: held, changes: [] },
    });
  } finally {
    clearTimeout(unlocking);
    store.unlock();
  }
});

test("a call whose wait the lock outlasts is told to try again shortly, with a code", async () => {
  const store = contendedStore();
  const { call, cursor } = await feed(store.ports, undefined, 100);
  const held = await cursor({ scope: true });
  store.lock();
  try {
    const answer = await within(
      call("changes", { scope: true, cursor: held, holdMs: 0 }),
      5_000,
    );
    expect(answer.status).toBe(409);
    expect(answer.body.error?.code).toBe(CHANGES_BUSY_CODE);
    // Well inside the minute a host rests after a failed call.
    expect(answer.body.error?.retryMs).toBe(CHANGES_RETRY_MS);
    expect(CHANGES_RETRY_MS).toBeLessThan(60_000);
  } finally {
    store.unlock();
  }
  // Once the lock is gone, the same cursor is served.
  expect(
    await call("changes", { scope: true, cursor: held, holdMs: 0 }),
  ).toEqual({ status: 200, body: { cursor: held, changes: [] } });
});

test("a release that cannot get the lock is reported, and the call still answers", async () => {
  const store = contendedStore();
  const { ports, call, cursor } = await feed(store.ports);
  const held = await cursor({ scope: true });
  const answering = call("changes", { scope: true, cursor: held, holdMs: 300 });
  await holding(ports, 1);
  store.lock();
  try {
    expect(await within(answering, 5_000)).toEqual({
      status: 200,
      body: { cursor: held, changes: [] },
    });
    expect(
      store.events.filter(
        (event) => event.name === "hub.changes.release-failed",
      ),
    ).toMatchObject([
      { code: "busy", fields: { partition: hostPartition("host") } },
    ]);
  } finally {
    store.unlock();
  }
});

function pullPayload(at: number, action: string, labels: string[] = []) {
  return {
    action,
    repository: { full_name: REPOSITORY },
    pull_request: {
      number: 7,
      updated_at: new Date(at).toISOString(),
      title: "Test",
      head: { sha: HEAD },
      draft: false,
      labels: labels.map((name) => ({ name })),
      state: "open",
    },
  };
}

test("an applied delivery bumps the pull request with the kinds that moved, and the call held for it answers", async () => {
  const harness: IntakeHarness = intakeHarness();
  closers.push(() => harness.close());
  const { ports, call, cursor } = await feed(harness.ports);
  // The webhook routes read the same ports object: they now signal too.
  Object.assign(harness.ports, {
    storage: ports.storage,
    changes: ports.changes,
  });
  const apply = () =>
    runUnit(ports, { name: "test:apply", timeoutMs: 30_000 }, (context) =>
      applyHandler(ports, (_context, after) =>
        ok([PARTITION].filter((name) => name > after)),
      )(context, { job: APPLY_JOB, dueAt: ports.clock.now() }),
    );
  const target = pullTarget(7);
  const held = await cursor({ targets: [target] });

  const waiting = call("changes", {
    targets: [target],
    cursor: held,
    holdMs: 20_000,
  });
  expect(
    (
      await harness.github(pullPayload(ports.clock.now(), "opened"), "d1", {
        event: "pull_request",
      })
    ).status,
  ).toBe(202);
  expect(await apply()).toEqual(ok(undefined));
  const opened = await within(waiting, 5_000);
  expect(opened.body.changes).toEqual([
    {
      kind: "pull",
      repository: REPOSITORY,
      pull: 7,
      version: 1,
      kinds: ["head", "labels", "state"],
    },
  ]);

  // A label applied in a later delivery moves `labels` alone.
  harness.ports.advance(1_000);
  const labelled = call("changes", {
    targets: [target],
    cursor: opened.body.cursor,
    holdMs: 20_000,
  });
  await harness.github(
    pullPayload(ports.clock.now(), "labeled", ["drive"]),
    "d2",
    { event: "pull_request" },
  );
  await apply();
  const second = await within(labelled, 5_000);
  expect(second.body.changes?.map((change) => change.kinds)).toEqual([
    ["labels"],
  ]);

  // A comment on the pull request moves `comments`, though the hub keeps no comment text.
  const commented = call("changes", {
    targets: [pullTarget(7, ["comments"])],
    cursor: second.body.cursor,
    holdMs: 20_000,
  });
  await harness.github(
    {
      action: "created",
      repository: { full_name: REPOSITORY },
      issue: {
        number: 7,
        pull_request: { url: "https://example.invalid/pull/7" },
      },
      comment: { id: 1, body: "looks good" },
    },
    "d3",
    { event: "issue_comment" },
  );
  await apply();
  const third = await within(commented, 5_000);
  expect(third.body.changes).toEqual([
    {
      kind: "pull",
      repository: REPOSITORY,
      pull: 7,
      version: 3,
      kinds: ["comments"],
    },
  ]);
});

const draftPull = (
  number: number,
  draft: boolean,
  version: number,
): TargetWrite => ({
  target: `pull:${number}`,
  kind: "pull",
  open: { value: true, version },
  facts: [{ fact: "draft", value: draft, version }],
});

test("a re-validation and a sweep that find a change each bump the target, and the call held for it answers", async () => {
  const base = store();
  const { ports, call, cursor } = await feed(base);
  const put = (writes: readonly TargetWrite[]) =>
    runUnit(ports, { name: "test:put", timeoutMs: 1_000 }, (context) =>
      ports.storage.run(context, PARTITION, writeWorld, {
        writes,
        applied: [],
        now: ports.clock.now(),
        read: null,
      }),
    );
  await put([
    {
      ...draftPull(1, false, START),
      driveLabel: { value: true, version: START },
    },
    draftPull(2, false, START),
  ]);
  let draft = false;
  const reader: WorldReader = {
    ...NO_LINEAR_ROWS,
    read: async (_context, input) =>
      ok({
        writes:
          input.kind === "repo"
            ? [{ target: input.target, kind: "repo", facts: [] }]
            : [
                draftPull(
                  input.active ? 1 : 2,
                  draft,
                  draft ? ports.clock.now() : START,
                ),
              ],
        notModified: !draft,
      }),
    inventory: async () => ok({ writes: [], next: null }),
  };
  const setup = {
    github: true,
    queues: [],
    repositories: () => ok([REPOSITORY]),
  };
  const job = (active: boolean) =>
    runUnit(ports, { name: "test:job", timeoutMs: 30_000 }, (context) =>
      reconciliationHandler(
        ports,
        reader,
        setup,
        active,
      )(context, {
        job: active ? ACTIVE_JOB : SWEEP_JOB,
        dueAt: ports.clock.now(),
      }),
    );
  expect(await job(true)).toEqual(ok(undefined));
  expect(await job(false)).toEqual(ok(undefined));

  for (const [active, pull] of [
    [true, 1],
    [false, 2],
  ] as const) {
    // The job comes due first: the hold runs on the same clock.
    base.advance(active ? ACTIVE_INTERVAL_MS : 60 * 60_000);
    const target = pullTarget(pull, ["state"]);
    const held = await cursor({ targets: [target] });
    const waiting = call("changes", {
      targets: [target],
      cursor: held,
      holdMs: 20_000,
    });
    draft = true;
    expect(await job(active)).toEqual(ok(undefined));
    const answer = await within(waiting, 5_000);
    expect(answer.body.changes).toEqual([
      expect.objectContaining({ pull, kinds: ["state"] }),
    ]);
  }
});

/** Polls `probe` until it is refused with 429, or fails after 5 seconds. */
async function refusedOnce(probe: () => Promise<Answer>): Promise<Answer> {
  const deadline = currentMs() + 5_000;
  while (currentMs() < deadline) {
    const answer = await probe();
    if (answer.status === 429) return answer;
    await new Promise((resume) => setTimeout(resume, 10));
  }
  throw new Error("no call was refused within 5 seconds");
}

/** Polls until the host holds `count` calls: a probe slot is free only below it. */
async function holding(ports: HubPorts, count: number): Promise<void> {
  const deadline = currentMs() + 5_000;
  while (currentMs() < deadline) {
    const probe = await runUnit(
      ports,
      { name: "test:probe", timeoutMs: 1_000 },
      async (context) => {
        const partition = hostPartition("host");
        const taken = await ports.storage.run(
          context,
          partition,
          takeChangeHold,
          {
            holder: "probe",
            kind: "host",
            now: ports.clock.now(),
            // Expired as it is taken, so the probe never counts against a real call.
            until: ports.clock.now(),
            cap: count,
            watchCap: count,
          },
        );
        if (taken.ok && taken.value.taken)
          await ports.storage.run(context, partition, releaseChangeHold, {
            holder: "probe",
          });
        return taken;
      },
    );
    if (probe.ok && !probe.value.taken) return;
    await new Promise((resume) => setTimeout(resume, 10));
  }
  throw new Error(`the host did not hold ${count} calls within 5 seconds`);
}

test("a host holds its scope call and 31 watch calls, and its 33rd held call is refused with a code; the watch credential reaches only changes and read", async () => {
  const { ports, call, cursor, watch } = await feed(store());
  const held = await cursor({ scope: true });
  const subscription = { scope: true, cursor: held };
  const scope = call("changes", { ...subscription, holdMs: 1_500 });
  await holding(ports, 1);
  const watching = Array.from({ length: 31 }, () =>
    call("changes", { ...subscription, holdMs: 1_500 }, watch),
  );
  await holding(ports, 32);
  const watchRefused = await call(
    "changes",
    { ...subscription, holdMs: 0 },
    watch,
  );
  expect(watchRefused.body.error?.code).toBe("too-many-held-calls");
  const refused = await call("changes", { ...subscription, holdMs: 0 });
  expect(refused.body.error?.code).toBe("too-many-held-calls");
  // The refusal names when the held calls' slots end — each is the call's
  // deadline, at most the sixty-second ceiling of a changes call — so the
  // caller rests at least that long instead of guessing.
  for (const answer of [watchRefused, refused]) {
    expect(answer.body.error?.retryMs).toBeGreaterThan(0);
    expect(answer.body.error?.retryMs).toBeLessThanOrEqual(60_000);
  }
  const answers = await within(Promise.all([scope, ...watching]), 10_000);
  expect(answers.map((answer) => answer.status)).toEqual(
    Array.from({ length: 32 }, () => 200),
  );
  // Every slot is free again once its call is answered.
  expect((await call("changes", { ...subscription, holdMs: 0 })).status).toBe(
    200,
  );

  // With 31 watch calls held, the host's own credential still has its slot.
  const watched = Array.from({ length: 31 }, () =>
    call("changes", { ...subscription, holdMs: 1_500 }, watch),
  );
  await holding(ports, 31);
  const own = await call("changes", { ...subscription, holdMs: 0 });
  expect(own.status).toBe(200);
  await within(Promise.all(watched), 10_000);
  const hello = {
    version: "0.1.0",
    releaseAt: START,
    incarnation: "test",
    capabilities: [],
    repositories: [REPOSITORY],
    queues: [],
  };
  const report = {
    incarnation: "test",
    records: [
      {
        repository: REPOSITORY,
        kind: "line",
        key: "k",
        generation: 0,
        revision: 1,
        body: {},
      },
    ],
  };
  const read = { targets: [pullTarget(1)], notOlderThan: 0 };
  for (const [path, body] of [
    ["hello", hello],
    ["report", report],
  ] as const)
    expect((await call(path, body, watch)).status).toBe(401);
  expect((await call("read", read, watch)).status).toBe(200);
  expect((await call("hello", hello)).body).toMatchObject({
    capabilities: [
      "report-v1",
      "report-drive-polls-v1",
      "report-line-parts-v1",
      "claims-v1",
      "owner-leases-v1",
      "budget-counts-v1",
      "read-v1",
      "changes-v1",
    ],
  });
});

test("a split line over the part limit is acknowledged and reported", async () => {
  const store = contendedStore();
  const { call } = await feed(store.ports);
  const answer = await call("report", {
    incarnation: "test",
    records: [
      {
        repository: REPOSITORY,
        kind: "line-part",
        key: "latest",
        generation: 1,
        revision: 18,
        body: { count: 17 },
      },
    ],
  });
  expect(answer.status).toBe(200);
  expect(
    store.events.filter((event) => event.name === "hub.report.line-skipped"),
  ).toMatchObject([
    {
      code: "line-too-large",
      fields: {
        host: "host",
        repository: REPOSITORY,
        generation: 1,
        parts: 17,
      },
    },
  ]);
});

test("a split line refused at the hub is acknowledged, named in the answer and reported", async () => {
  const store = contendedStore();
  const { call } = await feed(store.ports);
  const answer = await call("report", {
    incarnation: "test",
    records: [
      {
        repository: REPOSITORY,
        kind: "line-part",
        key: "latest",
        generation: 1,
        revision: 2,
        body: { count: 1, digest: "0".repeat(64) },
      },
    ],
  });
  const refused = { repository: REPOSITORY, generation: 1 };
  expect(answer).toMatchObject({
    status: 200,
    body: {
      acknowledgement: 2,
      refused: [{ ...refused, reason: "incomplete-line" }],
    },
  });
  expect(
    store.events.filter((event) => event.name === "hub.report.line-refused"),
  ).toMatchObject([
    { code: "incomplete-line", fields: { host: "host", ...refused } },
  ]);
});

test("a held call whose unit stops frees its slot", async () => {
  const { call, cursor } = await feed(store(), 1);
  const held = await cursor({ scope: true });
  const subscription = { scope: true, cursor: held };
  const stop = new AbortController();
  const stopped = call(
    "changes",
    { ...subscription, holdMs: 20_000 },
    undefined,
    stop.signal,
  ).catch((error: unknown) => String(error));
  await refusedOnce(() => call("changes", { ...subscription, holdMs: 0 }));
  stop.abort();
  expect(await within(stopped, 5_000)).toContain("aborted");
  const deadline = currentMs() + 5_000;
  let status = 429;
  while (status === 429 && currentMs() < deadline) {
    status = (await call("changes", { ...subscription, holdMs: 0 })).status;
    if (status === 429) await new Promise((resume) => setTimeout(resume, 10));
  }
  expect(status).toBe(200);
});

test("a GitHub Issues queue item, a drive ledger comment and a merge each bump a version the feed serves", async () => {
  const harness: IntakeHarness = intakeHarness();
  closers.push(() => harness.close());
  const { ports, call, cursor } = await feed(harness.ports);
  Object.assign(harness.ports, {
    storage: ports.storage,
    changes: ports.changes,
  });
  const apply = () =>
    runUnit(ports, { name: "test:apply", timeoutMs: 30_000 }, (context) =>
      applyHandler(ports, (_context, after) =>
        ok([PARTITION].filter((name) => name > after)),
      )(context, { job: APPLY_JOB, dueAt: ports.clock.now() }),
    );
  const iso = () => new Date(ports.clock.now()).toISOString();
  let position = await cursor({ scope: true });
  /** The changes the next held call answers once `deliver` was applied. */
  const after = async (deliver: () => Promise<unknown>) => {
    const waiting = call("changes", {
      scope: true,
      cursor: position,
      holdMs: 20_000,
    });
    await deliver();
    expect(await apply()).toEqual(ok(undefined));
    const answer = await within(waiting, 5_000);
    position = answer.body.cursor as string;
    return answer.body.changes;
  };

  // An issue of a queue kept on GitHub Issues.
  const queued = await after(() =>
    harness.github(
      {
        action: "opened",
        repository: { full_name: REPOSITORY },
        issue: {
          number: 12,
          title: "Queue item",
          state: "open",
          body: "Do the work",
          created_at: iso(),
          updated_at: iso(),
          labels: [{ name: "ready" }],
          assignees: [],
        },
      },
      "q1",
      { event: "issues" },
    ),
  );
  expect(queued).toEqual([
    {
      kind: "issue",
      repository: REPOSITORY,
      issue: 12,
      version: 1,
      kinds: ["labels", "state"],
    },
  ]);

  // A drive ledger comment on an open pull request.
  harness.ports.advance(1_000);
  await after(() =>
    harness.github(pullPayload(ports.clock.now(), "opened"), "p1", {
      event: "pull_request",
    }),
  );
  harness.ports.advance(1_000);
  const ledger = await after(() =>
    harness.github(
      {
        action: "created",
        repository: { full_name: REPOSITORY },
        issue: {
          number: 7,
          pull_request: { url: "https://example.invalid/pull/7" },
        },
        comment: {
          id: 41,
          body: "<!-- drive ledger -->",
          user: { login: "driver" },
          created_at: iso(),
          updated_at: iso(),
        },
      },
      "c1",
      { event: "issue_comment" },
    ),
  );
  expect(ledger).toEqual([
    {
      kind: "pull",
      repository: REPOSITORY,
      pull: 7,
      version: 3,
      kinds: ["comments"],
    },
  ]);

  // The pull request merges.
  harness.ports.advance(1_000);
  const merge = pullPayload(ports.clock.now(), "closed");
  const merged = await after(() =>
    harness.github(
      {
        ...merge,
        pull_request: {
          ...merge.pull_request,
          state: "closed",
          merged: true,
          merged_at: iso(),
        },
      },
      "p2",
      { event: "pull_request" },
    ),
  );
  expect(merged).toEqual([
    {
      kind: "pull",
      repository: REPOSITORY,
      pull: 7,
      version: 4,
      kinds: ["state"],
    },
  ]);

  // The comment kept is what a host's `read` of the pull request serves.
  const held = await runUnit(
    ports,
    { name: "test:held", timeoutMs: 1_000 },
    (context) =>
      ports.storage.run(context, PARTITION, readWorldTargets, {
        targets: ["pull:7", "issue:12"],
      }),
  );
  expect(held.ok).toBe(true);
  if (!held.ok) return;
  const [pull, issue] = held.value;
  expect(pull?.facts["comment:41"]?.value).toMatchObject({
    author: "driver",
    body: "<!-- drive ledger -->",
  });
  expect(pull?.facts.mergedAt?.value).toBeString();
  expect(issue).toMatchObject({ kind: "issue", open: true });
});

test("a host approved for a linear:<team> namespace receives scope bumps for that Linear team", async () => {
  const { ports, call, cursor } = await feed(store(), undefined, undefined, [
    "linear:eng",
  ]);
  const start = await cursor({ scope: true });
  const id = "11111111-1111-4111-8111-111111111111";
  const written = await runUnit(
    ports,
    { name: "test:linear-bump", timeoutMs: 1_000 },
    (context) =>
      ports.storage.run(context, DIRECTORY_PARTITION, writeWorld, {
        writes: [
          {
            target: `linear:${id}`,
            kind: "linear",
            placement: { scope: "ENG", departed: false, version: START },
            facts: [
              {
                fact: "issue",
                value: { identifier: "ENG-1", state: "s1" },
                version: START,
              },
            ],
          },
        ],
        now: START,
        read: { at: START, swept: false },
        applied: [],
      }),
  );
  expect(written.ok).toBe(true);
  const answer = await call("changes", {
    scope: true,
    cursor: start,
    holdMs: 0,
  });
  expect(answer.status).toBe(200);
  expect(answer.body.changes).toEqual([
    expect.objectContaining({
      kind: "linear",
      queue: "ENG",
      id,
      kinds: ["state"],
    }),
  ]);
});

test("hello matches a requested linear:<team> queue against an approved bare team key", async () => {
  const { call } = await feed(store(), undefined, undefined, ["ENG"]);
  const answer = await call("hello", {
    incarnation: "11111111-1111-4111-8111-111111111111",
    version: "0.0.0",
    releaseAt: START,
    repositories: [REPOSITORY],
    queues: ["linear:eng", "linear:ops"],
    capabilities: [],
  });
  expect(answer.status).toBe(200);
  expect(answer.body.queues).toEqual(["linear:eng"]);
});
