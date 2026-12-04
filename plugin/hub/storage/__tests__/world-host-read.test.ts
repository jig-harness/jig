import { expect, test } from "bun:test";
import { ok } from "../../../shared/outcome.ts";
import { fakePorts } from "../../core/__tests__/fake-ports.ts";
import type { Authorized } from "../../core/host-operations.ts";
import { DIRECTORY_PARTITION } from "../../core/partitions.ts";
import type { UnitContext } from "../../core/unit.ts";
import { hostWorldReader } from "../../core/world-host-read.ts";
import type { worldReader } from "../../core/world-reader.ts";
import { writeWorld } from "../../core/world-operations.ts";
import { openHubSqlite } from "../../process/sqlite.ts";
import { createStorage } from "../storage.ts";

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
    const b = read(context, host("b"), input);
    finish.resolve();
    const [first, second] = await Promise.all([a, b]);
    expect(count).toBe(1);
    expect(first).toEqual(second);
    expect(
      first.ok && JSON.parse(first.value.body).targets[0].confirmedAt,
    ).toBe(ports.clock.now());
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
