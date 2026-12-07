import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failed, ok } from "../../../shared/outcome.ts";
import { fakePorts } from "../../core/__tests__/fake-ports.ts";
import {
  generateIdentity,
  hashText,
  openIdentity,
  randomToken,
} from "../../core/host-crypto.ts";
import {
  approveJoin,
  type Authorized,
  offerRotation,
  openJoin,
  redeemJoin,
} from "../../core/host-operations.ts";
import { MAX_HOST_BODY_BYTES } from "../../core/host-read-size.ts";
import { hostRoutes } from "../../core/host-routes.ts";
import { NONCE_HEADER } from "../../core/host-wire.ts";
import {
  releaseInFlightRead,
  takeInFlightRead,
} from "../../core/operations.ts";
import {
  DIRECTORY_PARTITION,
  repositoryPartition,
} from "../../core/partitions.ts";
import { listenerHandlers } from "../../core/routes.ts";
import type { UnitContext } from "../../core/unit.ts";
import { hostWorldReader } from "../../core/world-host-read.ts";
import type { worldReader } from "../../core/world-reader.ts";
import {
  readWorldTargets,
  takeDueRead,
  writeWorld,
} from "../../core/world-operations.ts";
import { startListener } from "../../process/listeners.ts";
import { openHubSqlite } from "../../process/sqlite.ts";
import { createStorage } from "../storage.ts";

const scratch = mkdtempSync(join(tmpdir(), "hub-host-read-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const REPO = "example/repository";
const TARGET = { kind: "pull", repository: REPO, pull: 1 };
const ISSUE_ID = "0f1f30f9-a264-448a-8bb4-d9bf9fad7a20";
const ISSUE_TARGET = `linear:${ISSUE_ID}`;

function host(id: string): Authorized {
  return {
    host: id,
    request: {
      name: id,
      user: "example",
      machineId: id,
      publicKey: "test",
      releaseAt: 0,
      version: "0.0.0",
      repositories: [REPO],
      queues: ["ENG"],
    },
    scope: { repositories: [REPO], queues: ["ENG"] },
    kind: "host",
    nextExpiresAt: null,
    revokedAt: null,
    enrolledAt: 0,
    expiresAt: Number.MAX_SAFE_INTEGER,
  };
}

function fixture() {
  const sqlite = openHubSqlite(":memory:");
  if (!sqlite.ok) throw new Error(sqlite.failure.reason);
  const ports = fakePorts();
  const context: UnitContext = {
    unit: "host:read",
    signal: new AbortController().signal,
    deadlineAt: ports.clock.now() + 1_000,
  };
  return {
    ports: { ...ports, storage: createStorage(sqlite.value.db, sqlite.value) },
    context,
    close: () => sqlite.value.close(),
  };
}

function upstream(
  read: ReturnType<typeof worldReader>["read"],
): ReturnType<typeof worldReader> {
  return {
    read,
    inventory: async () => ok({ writes: [], next: null }),
  };
}

async function saveStalePull(
  ports: ReturnType<typeof fixture>["ports"],
  context: UnitContext,
) {
  const at = ports.clock.now();
  const saved = await ports.storage.run(
    context,
    repositoryPartition(REPO),
    writeWorld,
    {
      writes: [{ target: "pull:1", kind: "pull", facts: [] }],
      read: { at: at - 1, swept: false },
      now: at - 1,
      applied: [],
    },
  );
  expect(saved.ok).toBe(true);
  return at;
}

test("a host read defers copies that fit alone and marks copies that cannot", async () => {
  const { ports, context, close } = fixture();
  try {
    const at = ports.clock.now();
    const pulls = [1, 2, 3];
    const saved = await ports.storage.run(
      context,
      repositoryPartition(REPO),
      writeWorld,
      {
        writes: pulls.map((pull) => ({
          target: `pull:${pull}`,
          kind: "pull" as const,
          facts: [
            {
              fact: "payload",
              value: "🌊".repeat(pull === 3 ? 270_000 : 150_000),
              version: at,
            },
          ],
        })),
        read: { at, swept: false },
        now: at,
        applied: [],
      },
    );
    expect(saved.ok).toBe(true);
    const read = hostWorldReader(
      ports,
      upstream(async () => {
        throw new Error("fresh copies should not refresh");
      }),
    );
    const answer = await read(context, host("a"), {
      targets: pulls.map((pull) => ({ ...TARGET, pull })),
      notOlderThan: at,
    });
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    expect(Buffer.byteLength(answer.value.body)).toBeLessThanOrEqual(
      MAX_HOST_BODY_BYTES,
    );
    expect(JSON.parse(answer.value.body).targets).toEqual([
      expect.objectContaining({ target: "pull:1" }),
      "deferred",
      "oversized",
    ]);
  } finally {
    close();
  }
});

test("a host reads the stale copy while the worker holds its refresh lease", async () => {
  const { ports, context, close } = fixture();
  try {
    const at = await saveStalePull(ports, context);
    const partition = repositoryPartition(REPO);
    const lease = await ports.storage.run(
      context,
      partition,
      takeInFlightRead,
      {
        target: "pull:1",
        holder: "worker",
        now: at,
      },
    );
    expect(lease.ok && lease.value.taken).toBe(true);
    const read = hostWorldReader(
      ports,
      upstream(async () => {
        throw new Error("the worker owns the upstream read");
      }),
    );
    const answer = await read(
      { ...context, signal: AbortSignal.timeout(250), deadlineAt: at + 250 },
      host("a"),
      { targets: [TARGET], notOlderThan: at },
    );
    expect(answer.ok && JSON.parse(answer.value.body)).toMatchObject({
      targets: [{ confirmedAt: at - 1 }],
      failures: [{ index: 0, code: "unreachable", cause: "refresh-in-flight" }],
    });
  } finally {
    close();
  }
});

test("two hosts sharing a stale pull cause one authoritative read", async () => {
  const { ports, context, close } = fixture();
  try {
    let count = 0;
    const began = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const read = hostWorldReader(
      ports,
      upstream(async () => {
        count++;
        began.resolve();
        await finish.promise;
        return ok({
          writes: [
            {
              target: "pull:1",
              kind: "pull",
              facts: [
                { fact: "head", value: "commit", version: ports.clock.now() },
              ],
            },
          ],
          notModified: false,
        });
      }),
    );
    const input = { targets: [TARGET], notOlderThan: ports.clock.now() };
    const a = read(context, host("a"), input);
    await began.promise;
    const second = await read(context, host("b"), input);
    finish.resolve();
    const first = await a;
    expect(count).toBe(1);
    expect(second.ok && JSON.parse(second.value.body)).toEqual({
      targets: [null],
      failures: [{ index: 0, code: "unreachable", cause: "refresh-in-flight" }],
    });
    expect(
      first.ok && JSON.parse(first.value.body).targets[0].confirmedAt,
    ).toBe(ports.clock.now());
  } finally {
    close();
  }
});

const MINUTE = 60_000;

/** Write open pull requests `pulls`, confirmed by a read at `confirmedAt`, carrying the `drive` label when `drive`. */
async function savePulls(
  ports: ReturnType<typeof fixture>["ports"],
  context: UnitContext,
  pulls: readonly number[],
  confirmedAt: number,
  drive: boolean,
) {
  const saved = await ports.storage.run(
    context,
    repositoryPartition(REPO),
    writeWorld,
    {
      writes: pulls.map((pull) => ({
        target: `pull:${pull}`,
        kind: "pull" as const,
        open: { value: true, version: confirmedAt },
        driveLabel: { value: drive, version: confirmedAt },
        facts: [{ fact: "draft", value: false, version: confirmedAt }],
      })),
      read: { at: confirmedAt, swept: false },
      now: confirmedAt,
      applied: [],
    },
  );
  expect(saved.ok).toBe(true);
}

/** `ports` with every event it emits kept in `events`. */
function observing(ports: ReturnType<typeof fixture>["ports"]) {
  const events: Array<{ name: string; code?: string }> = [];
  const observed = {
    ...ports,
    observability: {
      ...ports.observability,
      event: (unit: UnitContext, event: (typeof events)[number]) => {
        events.push(event);
        return ports.observability.event(unit, event as never);
      },
    },
  } as typeof ports;
  return { observed, events };
}

test("a host's idle pulls inside the background bound and active pulls inside the active bound come from the copy, with no read-through and no mark", async () => {
  const { ports, context, close } = fixture();
  try {
    const now = ports.clock.now();
    const idle = Array.from({ length: 40 }, (_, index) => index + 1);
    const active = [41, 42];
    await savePulls(ports, context, idle, now - 30 * MINUTE, false);
    await savePulls(ports, context, active, now - 5 * MINUTE, true);
    const { observed, events } = observing(ports);
    let calls = 0;
    const read = hostWorldReader(
      observed,
      upstream(async () => {
        calls++;
        return ok({ writes: [], notModified: true });
      }),
    );
    const answer = await read(context, host("a"), {
      targets: [...idle, ...active].map((pull) => ({ ...TARGET, pull })),
      notOlderThan: now - 75 * MINUTE,
      activeNotOlderThan: now - 10 * MINUTE,
    });
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    const body = JSON.parse(answer.value.body);
    expect(calls).toBe(0);
    expect(body.failures).toBeUndefined();
    expect(body.targets).toHaveLength(42);
    expect(
      body.targets.map((copy: { active: boolean }) => copy.active),
    ).toEqual([...idle.map(() => false), ...active.map(() => true)]);
    expect(
      events.filter((event) => event.name === "hub.world.read-through-late"),
    ).toEqual([]);
    expect(
      await ports.storage.run(context, repositoryPartition(REPO), takeDueRead, {
        now: now + 60 * MINUTE,
      }),
    ).toEqual(ok(null));
  } finally {
    close();
  }
});

test("a host's active pull outside the active bound is refreshed with its active details", async () => {
  const { ports, context, close } = fixture();
  try {
    const now = ports.clock.now();
    await savePulls(ports, context, [1], now - 15 * MINUTE, true);
    let calls = 0;
    let active: boolean | undefined;
    const read = hostWorldReader(
      ports,
      upstream(async (_unit, request) => {
        calls++;
        active = request.active;
        return ok({ writes: [], notModified: true });
      }),
    );
    const answer = await read(context, host("a"), {
      targets: [TARGET],
      notOlderThan: now - 75 * MINUTE,
      activeNotOlderThan: now - 10 * MINUTE,
    });
    expect(calls).toBe(1);
    expect(active).toBe(true);
    expect(answer.ok && JSON.parse(answer.value.body).failures).toBeUndefined();
  } finally {
    close();
  }
});

test("a host's idle pull outside the background bound is refreshed without the active details", async () => {
  const { ports, context, close } = fixture();
  try {
    const now = ports.clock.now();
    await savePulls(ports, context, [1], now - 80 * MINUTE, false);
    let calls = 0;
    let active: boolean | undefined;
    const read = hostWorldReader(
      ports,
      upstream(async (_unit, request) => {
        calls++;
        active = request.active;
        return ok({ writes: [], notModified: true });
      }),
    );
    await read(context, host("a"), {
      targets: [TARGET],
      notOlderThan: now - 75 * MINUTE,
      activeNotOlderThan: now - 10 * MINUTE,
    });
    expect(calls).toBe(1);
    expect(active).toBe(false);
  } finally {
    close();
  }
});

test("a host reads a pull with no copy yet with the active details, since it may be active", async () => {
  const { ports, context, close } = fixture();
  try {
    const now = ports.clock.now();
    let active: boolean | undefined;
    const read = hostWorldReader(
      ports,
      upstream(async (_unit, request) => {
        active = request.active;
        return ok({ writes: [], notModified: true });
      }),
    );
    await read(context, host("a"), {
      targets: [TARGET],
      notOlderThan: now - 75 * MINUTE,
      activeNotOlderThan: now - 10 * MINUTE,
    });
    expect(active).toBe(true);
  } finally {
    close();
  }
});

test("a slow upstream refresh returns the held copy before the host deadline", async () => {
  const { ports, context, close } = fixture();
  try {
    const at = await saveStalePull(ports, context);
    const refresh = Promise.withResolvers<never>();
    const began = Promise.withResolvers<AbortSignal>();
    const read = hostWorldReader(
      ports,
      upstream(async (unit) => {
        began.resolve(unit.signal);
        return refresh.promise;
      }),
    );
    const signal = AbortSignal.timeout(500);
    const answer = await read(
      { ...context, signal, deadlineAt: at + 500 },
      host("a"),
      { targets: [TARGET], notOlderThan: at },
    );
    expect(signal.aborted).toBe(false);
    expect((await began.promise).aborted).toBe(true);
    expect(answer.ok && JSON.parse(answer.value.body)).toMatchObject({
      targets: [{ confirmedAt: at - 1 }],
      failures: [{ index: 0, code: "unreachable" }],
    });
  } finally {
    close();
  }
});

test("a refresh that cannot finish inside the call answers the stale copy, says so and marks the target for a background read", async () => {
  const { ports, context, close } = fixture();
  try {
    const at = await saveStalePull(ports, context);
    const events: Array<{ name: string; code?: string; fields?: unknown }> = [];
    const observed = {
      ...ports,
      observability: {
        ...ports.observability,
        event: (unit: UnitContext, event: (typeof events)[number]) => {
          events.push(event);
          return ports.observability.event(unit, event as never);
        },
      },
    } as typeof ports;
    const refresh = Promise.withResolvers<never>();
    const read = hostWorldReader(
      observed,
      upstream(async () => refresh.promise),
    );
    const answer = await read(
      { ...context, signal: AbortSignal.timeout(500), deadlineAt: at + 500 },
      host("a"),
      { targets: [TARGET], notOlderThan: at },
    );
    expect(answer.ok && JSON.parse(answer.value.body)).toMatchObject({
      targets: [{ target: "pull:1", confirmedAt: at - 1 }],
      failures: [{ index: 0, code: "unreachable", cause: "refresh-late" }],
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        name: "hub.world.read-through-late",
        code: "refresh-late",
        fields: {
          target: "pull:1",
          partition: repositoryPartition(REPO),
          marked: true,
        },
      }),
    );
    // The marked-read job takes it once the mark's delay has passed.
    expect(
      await ports.storage.run(context, repositoryPartition(REPO), takeDueRead, {
        now: at + 60_000,
      }),
    ).toEqual(ok({ target: "pull:1", kind: "pull" }));
  } finally {
    close();
  }
});

test("a host whose read-through allowance is spent gets the stale copy with that cause, the target marked", async () => {
  const { ports, context, close } = fixture();
  try {
    const at = await saveStalePull(ports, context);
    const read = hostWorldReader(
      ports,
      upstream(async () => ok({ writes: [], notModified: false })),
    );
    const others = Array.from({ length: 30 }, (_, index) => ({
      ...TARGET,
      pull: index + 2,
    }));
    expect(
      (await read(context, host("a"), { targets: others, notOlderThan: at }))
        .ok,
    ).toBe(true);
    const answer = await read(context, host("a"), {
      targets: [TARGET],
      notOlderThan: at,
    });
    expect(answer.ok && JSON.parse(answer.value.body)).toMatchObject({
      targets: [{ target: "pull:1", confirmedAt: at - 1 }],
      failures: [
        { index: 0, code: "rate-limited", cause: "read-through-budget" },
      ],
    });
    expect(
      await ports.storage.run(context, repositoryPartition(REPO), takeDueRead, {
        now: at + 60_000,
      }),
    ).toEqual(ok({ target: "pull:1", kind: "pull" }));
  } finally {
    close();
  }
});

test("SQLite contention in the outbound budget returns an unrefreshed copy", async () => {
  const { ports, context, close } = fixture();
  const file = join(scratch, "outbound-budget.sqlite");
  const writer = openHubSqlite(file);
  const budget = openHubSqlite(file, 0);
  if (!writer.ok || !budget.ok)
    throw new Error("could not open test databases");
  try {
    writer.value.client.run("BEGIN IMMEDIATE");
    const read = hostWorldReader(
      ports,
      upstream(async () => {
        budget.value.client.run("BEGIN IMMEDIATE");
        return ok({ writes: [], notModified: false });
      }),
      (thrown) => (budget.value.classify(thrown) === "busy" ? "busy" : null),
    );
    const answer = await read(context, host("a"), {
      targets: [TARGET],
      notOlderThan: ports.clock.now(),
    });
    expect(answer.ok && JSON.parse(answer.value.body)).toEqual({
      targets: [null],
      failures: [{ index: 0, code: "unreachable" }],
    });
    expect(ports.defects).toEqual([]);
  } finally {
    budget.value.close();
    writer.value.close();
    close();
  }
});

test("a host answers all fifty held copies while a writer owns the database", async () => {
  const file = join(scratch, "host-read-lock.sqlite");
  const writer = openHubSqlite(file);
  const listener = openHubSqlite(file, 0);
  if (!writer.ok || !listener.ok)
    throw new Error("could not open test databases");
  try {
    const ports = {
      ...fakePorts(),
      storage: createStorage(listener.value.db, listener.value),
    };
    const at = ports.clock.now();
    const context: UnitContext = {
      unit: "host:read",
      signal: AbortSignal.timeout(1_500),
      deadlineAt: at + 1_500,
    };
    const targets = Array.from({ length: 50 }, (_, index) => ({
      ...TARGET,
      pull: index + 1,
    }));
    for (const { pull } of targets) {
      const confirmedAt = pull <= 25 ? at : at - 1;
      const saved = await ports.storage.run(
        context,
        repositoryPartition(REPO),
        writeWorld,
        {
          writes: [{ target: `pull:${pull}`, kind: "pull", facts: [] }],
          read: { at: confirmedAt, swept: false },
          now: confirmedAt,
          applied: [],
        },
      );
      expect(saved.ok).toBe(true);
    }

    const identity = await openIdentity(await generateIdentity());
    const credential = randomToken();
    const pending = randomToken();
    const watch = randomToken();
    const scope = { repositories: [REPO], queues: ["ENG"] };
    const request = host("a").request;
    expect(
      await ports.storage.run(context, DIRECTORY_PARTITION, openJoin, {
        code: "ABCD2345",
        request,
        expiresAt: at + 60_000,
        pollHash: "poll",
        address: "127.0.0.1",
      }),
    ).toEqual(ok(true));
    expect(
      await ports.storage.run(context, DIRECTORY_PARTITION, approveJoin, {
        code: "ABCD2345",
        now: at,
        actor: "admin",
        grant: "grant",
        refused: false,
        scope,
        fingerprint: "key",
      }),
    ).toEqual(ok(true));
    expect(
      await ports.storage.run(context, DIRECTORY_PARTITION, redeemJoin, {
        code: "ABCD2345",
        now: at,
        grant: "grant",
        host: "a",
        request,
        scope,
        credentialHash: await hashText(credential),
        watchHash: await hashText(watch),
        expiresAt: at + 60_000,
      }),
    ).toEqual(ok(true));
    expect(
      await ports.storage.run(context, DIRECTORY_PARTITION, offerRotation, {
        host: "a",
        currentHash: await hashText(credential),
        nextHash: await hashText(pending),
        expiresAt: at + 60_000,
        now: at,
      }),
    ).toEqual(ok(at + 60_000));

    const reader = upstream(async () => {
      throw new Error("a locked refresh cannot reach upstream");
    });
    const read = hostWorldReader(ports, reader, (thrown) => {
      const code = listener.value.classify(thrown);
      return code === "busy" || code === "unavailable" ? code : null;
    });
    const routes = listenerHandlers({
      host: hostRoutes({ ports, identity, releaseAt: 0, readWorld: read }),
      webhooks: new Map(),
      feed: new Map(),
    });
    const bound = startListener(
      ports,
      {
        name: "host",
        bind: { hostname: "127.0.0.1", port: 0 },
        handler: routes.host,
        hostIdentity: identity,
      },
      new AbortController().signal,
    );
    if (!bound.ok) throw new Error(bound.failure.reason);
    try {
      writer.value.client.run("BEGIN IMMEDIATE");
      const answer = await fetch(`${bound.value.address}/v1/read`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${pending}`,
          "content-type": "application/json",
          [NONCE_HEADER]: randomToken(),
        },
        body: JSON.stringify({ targets, notOlderThan: at }),
        signal: AbortSignal.timeout(1_500),
      });
      expect(answer.status).toBe(200);
      expect(await answer.json()).toMatchObject({
        targets: targets.map(({ pull }) => ({
          target: `pull:${pull}`,
          confirmedAt: pull <= 25 ? at : at - 1,
        })),
        failures: targets
          .slice(25)
          .map((_, index) => ({ index: index + 25, code: "unreachable" })),
      });
      expect(ports.defects).toEqual([]);

      const write = await fetch(`${bound.value.address}/v1/report`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${pending}`,
          "content-type": "application/json",
          [NONCE_HEADER]: randomToken(),
        },
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(1_500),
      });
      expect(write.status).toBe(409);
      expect(await write.json()).toMatchObject({
        error: { code: "report-busy" },
      });
    } finally {
      await bound.value.stop();
    }
  } finally {
    listener.value.close();
    writer.value.close();
  }
});

test("a busy lease release preserves the successfully refreshed copy", async () => {
  const { ports, context, close } = fixture();
  try {
    const at = await saveStalePull(ports, context);
    const storage: typeof ports.storage = {
      ...ports.storage,
      run: (unit, partition, op, input) =>
        op.name === releaseInFlightRead.name
          ? Promise.resolve(failed("busy", "database is locked"))
          : ports.storage.run(unit, partition, op, input),
    };
    const read = hostWorldReader(
      { ...ports, storage },
      upstream(async () =>
        ok({
          writes: [{ target: "pull:1", kind: "pull", facts: [] }],
          notModified: true,
        }),
      ),
    );
    const answer = await read(context, host("a"), {
      targets: [TARGET],
      notOlderThan: at,
    });
    expect(answer.ok && JSON.parse(answer.value.body)).toMatchObject({
      targets: [{ target: "pull:1", confirmedAt: at }],
    });
    expect(answer.ok && JSON.parse(answer.value.body).failures).toBeUndefined();
  } finally {
    close();
  }
});

test("a copy read failure is isolated from other targets", async () => {
  const { ports, context, close } = fixture();
  try {
    const at = await saveStalePull(ports, context);
    const storage: typeof ports.storage = {
      ...ports.storage,
      run: (unit, partition, op, input) =>
        op.name === readWorldTargets.name &&
        partition === repositoryPartition("example/other")
          ? Promise.resolve(failed("unavailable", "copy cannot be read"))
          : ports.storage.run(unit, partition, op, input),
    };
    const read = hostWorldReader(
      { ...ports, storage },
      upstream(async () => {
        throw new Error("the held copy is already fresh");
      }),
    );
    const answer = await read(
      context,
      {
        ...host("a"),
        scope: { repositories: [REPO, "example/other"], queues: [] },
      },
      {
        targets: [{ ...TARGET, repository: "example/other" }, TARGET],
        notOlderThan: at - 1,
      },
    );
    expect(answer.ok && JSON.parse(answer.value.body)).toMatchObject({
      targets: [null, { target: "pull:1", confirmedAt: at - 1 }],
      failures: [{ index: 0, code: "unreachable" }],
    });
  } finally {
    close();
  }
});

test("a target defect survives a sibling's fresh copy", async () => {
  const { ports, context, close } = fixture();
  try {
    const at = await saveStalePull(ports, context);
    const saved = await ports.storage.run(
      context,
      repositoryPartition(REPO),
      writeWorld,
      {
        writes: [{ target: "pull:2", kind: "pull", facts: [] }],
        read: { at: at - 2, swept: false },
        now: at - 2,
        applied: [],
      },
    );
    expect(saved.ok).toBe(true);
    const read = hostWorldReader(
      ports,
      upstream(async () => {
        throw new Error("a programming defect");
      }),
    );
    const answer = await read(context, host("a"), {
      targets: [TARGET, { ...TARGET, pull: 2 }],
      notOlderThan: at - 1,
    });
    expect(answer).toMatchObject({
      ok: false,
      failure: { code: "defect" },
    });
    expect(ports.defects).toHaveLength(1);
  } finally {
    close();
  }
});

test("a host's read-through allowance resets each minute and is scoped to the host", async () => {
  const { ports, context, close } = fixture();
  try {
    let count = 0;
    const read = hostWorldReader(
      ports,
      upstream(async () => {
        count++;
        return ok({ writes: [], notModified: false });
      }),
    );
    const first = await read(context, host("a"), {
      targets: Array.from({ length: 31 }, (_, index) => ({
        ...TARGET,
        pull: index + 1,
      })),
      notOlderThan: ports.clock.now(),
    });
    expect(first.ok).toBe(true);
    expect(count).toBe(30);
    await read(context, host("b"), {
      targets: [TARGET],
      notOlderThan: ports.clock.now(),
    });
    expect(count).toBe(31);
    ports.advance(60_000);
    await read(
      { ...context, deadlineAt: ports.clock.now() + 1_000 },
      host("a"),
      {
        targets: [TARGET],
        notOlderThan: ports.clock.now(),
      },
    );
    expect(count).toBe(32);
  } finally {
    close();
  }
});

test("a Linear target supplied by id cannot disclose another team's issue", async () => {
  const { ports, context, close } = fixture();
  try {
    const read = hostWorldReader(
      ports,
      upstream(async () =>
        ok({
          writes: [
            {
              target: ISSUE_TARGET,
              kind: "linear",
              placement: {
                departed: false,
                scope: "OPS",
                version: ports.clock.now(),
              },
              facts: [
                {
                  fact: "title",
                  value: "OPS issue",
                  version: ports.clock.now(),
                },
              ],
            },
          ],
          notModified: false,
        }),
      ),
    );
    const input = {
      targets: [{ kind: "linear", id: ISSUE_ID.toUpperCase(), queue: "ENG" }],
      notOlderThan: ports.clock.now(),
    };
    const answer = await read(context, host("a"), input);
    expect(answer.ok && JSON.parse(answer.value.body)).toEqual({
      targets: [null],
    });
  } finally {
    close();
  }
});

test("a stale Linear issue can move into the host's queue on read-through", async () => {
  const { ports, context, close } = fixture();
  try {
    const at = ports.clock.now();
    const prior = await ports.storage.run(
      context,
      DIRECTORY_PARTITION,
      writeWorld,
      {
        writes: [
          {
            target: ISSUE_TARGET,
            kind: "linear",
            placement: { scope: "OPS", departed: false, version: at - 1 },
            facts: [
              { fact: "title", value: "former OPS issue", version: at - 1 },
            ],
          },
        ],
        read: { at: at - 1, swept: false },
        now: at - 1,
        applied: [],
      },
    );
    expect(prior.ok).toBe(true);
    const read = hostWorldReader(
      ports,
      upstream(async () =>
        ok({
          writes: [
            {
              target: ISSUE_TARGET,
              kind: "linear",
              placement: { scope: "ENG", departed: false, version: at },
              facts: [{ fact: "title", value: "moved to ENG", version: at }],
            },
          ],
          notModified: false,
        }),
      ),
    );
    const response = await read(context, host("a"), {
      targets: [{ kind: "linear", id: ISSUE_ID.toUpperCase(), queue: "ENG" }],
      notOlderThan: at,
    });
    expect(
      response.ok && JSON.parse(response.value.body).targets[0],
    ).toMatchObject({
      scope: "ENG",
      confirmedAt: at,
      facts: { title: { value: "moved to ENG" } },
    });
  } finally {
    close();
  }
});

test("the queue's watermark and member list come from the full paged inventory", async () => {
  const { ports, context, close } = fixture();
  try {
    const cursors: Array<string | null> = [];
    const read = hostWorldReader(ports, {
      read: async () => {
        throw new Error("a queue uses the inventory");
      },
      inventory: async (_context, team, cursor) => {
        cursors.push(cursor);
        return ok({
          writes: [
            {
              target: cursor === null ? "linear:first" : "linear:second",
              kind: "linear",
              placement: {
                scope: team,
                departed: false,
                version: ports.clock.now(),
              },
              facts: [],
            },
          ],
          next: cursor === null ? "next" : null,
        });
      },
    });
    const input = {
      targets: [{ kind: "queue", queue: "ENG" }],
      notOlderThan: ports.clock.now(),
    };
    const response = await read(context, host("a"), input);
    expect(
      response.ok && JSON.parse(response.value.body).targets[0],
    ).toMatchObject({
      issues: ["linear:first", "linear:second"],
      confirmedAt: ports.clock.now(),
    });
    expect(await read(context, host("a"), input)).toEqual(response);
    expect(cursors).toEqual([null, "next"]);
  } finally {
    close();
  }
});

test("an upstream budget hold gives the enrolled host the reset time", async () => {
  const { ports, context, close } = fixture();
  try {
    const until = ports.clock.now() + 30_000;
    const read = hostWorldReader(
      ports,
      upstream(async () => ({
        ok: false,
        failure: { code: "rate-limited", reason: "held", until },
      })),
    );
    const answer = await read(context, host("a"), {
      targets: [TARGET],
      notOlderThan: ports.clock.now(),
    });
    expect(answer.ok && JSON.parse(answer.value.body)).toEqual({
      targets: [null],
      failures: [{ index: 0, code: "rate-limited", resetAt: until }],
      resetAt: until,
    });
  } finally {
    close();
  }
});

test("human-readable Linear aliases cannot create a separate retained copy", async () => {
  const { ports, context, close } = fixture();
  try {
    const read = hostWorldReader(
      ports,
      upstream(async () => {
        throw new Error("an alias must be refused before an upstream call");
      }),
    );
    const answer = await read(context, host("a"), {
      targets: [{ kind: "linear", id: "ENG-17", queue: "ENG" }],
      notOlderThan: ports.clock.now(),
    });
    expect(answer.ok && answer.value.status).toBe(400);
  } finally {
    close();
  }
});

test("a GitHub issue of a repository in scope reads through, and one outside it is refused", async () => {
  const { ports, context, close } = fixture();
  try {
    const asked: string[] = [];
    const read = hostWorldReader(
      ports,
      upstream(async (_context, input) => {
        asked.push(`${input.kind}:${input.target}`);
        return ok({
          writes: [
            {
              target: input.target,
              kind: "issue",
              open: { value: true, version: ports.clock.now() },
              facts: [
                { fact: "title", value: "Item", version: ports.clock.now() },
              ],
            },
          ],
          notModified: false,
        });
      }),
    );
    const issue = { kind: "issue", repository: REPO, issue: 12 };
    const answer = await read(context, host("a"), {
      targets: [issue],
      notOlderThan: ports.clock.now(),
    });
    expect(asked).toEqual(["issue:issue:12"]);
    expect(answer.ok && JSON.parse(answer.value.body).targets[0]).toMatchObject(
      { target: "issue:12", kind: "issue", open: true },
    );
    const outside = await read(context, host("a"), {
      targets: [{ ...issue, repository: "other/repository" }],
      notOlderThan: 0,
    });
    expect(outside.ok && outside.value.status).toBe(403);
  } finally {
    close();
  }
});

test("a copy-only read reads nothing through, for a target never confirmed or never held", async () => {
  const { ports, context, close } = fixture();
  try {
    const at = await saveStalePull(ports, context);
    const read = hostWorldReader(
      ports,
      upstream(async () => {
        throw new Error("a copy-only read must not reach the forge");
      }),
    );
    const answer = await read(context, host("a"), {
      targets: [TARGET, { ...TARGET, pull: 2 }],
      notOlderThan: at,
      copyOnly: true,
    });
    expect(answer.ok && JSON.parse(answer.value.body)).toEqual({
      targets: [expect.objectContaining({ target: "pull:1" }), null],
    });
    const garbled = await read(context, host("a"), {
      targets: [TARGET],
      notOlderThan: at,
      copyOnly: "yes",
    });
    expect(garbled.ok && garbled.value.status).toBe(400);
  } finally {
    close();
  }
});
