/**
 * The storage contract's part for the change feed: a sample of each of its
 * operations for the query-plan check (`contract.ts` reads `CHANGE_SAMPLES`
 * beside its own), and the feed's rules over each adapter's store, as
 * tests `storageContract` registers: the log's order with no gap, the bumps
 * the world view's changes write, the cap on held calls, and the cursor's
 * order, expiry and resynchronization as `changes` answers them.
 */
import { describe, expect, test } from "bun:test";
import {
  readChanges,
  takeChangeHold,
  releaseChangeHold,
} from "../../core/change-operations.ts";
import { fakePorts } from "../../core/__tests__/fake-ports.ts";
import { CHANGE_LOG_MS } from "../../core/change-cursor.ts";
import { hostChanges } from "../../core/changes.ts";
import { generateIdentity, openIdentity } from "../../core/host-crypto.ts";
import type { Authorized } from "../../core/host-operations.ts";
import { trimExpired } from "../../core/operations.ts";
import {
  DIRECTORY_PARTITION,
  hostPartition,
  repositoryPartition,
} from "../../core/partitions.ts";
import type { StorageOperation, StoragePort } from "../../core/storage.ts";
import type { UnitContext } from "../../core/unit.ts";
import {
  removeUnswept,
  type TargetWrite,
  writeWorld,
} from "../../core/world-operations.ts";

export const REPOSITORY = "acme/widgets";
export const P = repositoryPartition(REPOSITORY);
const HOST = hostPartition("sample-host");
export const T0 = 1_800_000_000_000;
export const ISSUE = "0f1f30f9-a264-448a-8bb4-d9bf9fad7a20";
const OTHER_ISSUE = "72da581a-d860-4f71-801e-cb414c81e4fa";

/** A sample input and the searches its query plan makes (`contract.ts`'s `Sample`). */
interface ChangeSample {
  readonly partition: string;
  readonly input: unknown;
  readonly searches: readonly string[];
}

const LOG_FROM =
  "change_log USING INDEX sqlite_autoindex_change_log_1 (partition=? AND seq>?)";
const LOG_FIRST =
  "change_log USING INDEX sqlite_autoindex_change_log_1 (partition=?)";
const LOG_TARGET =
  "change_log USING INDEX change_log_target (partition=? AND target=? AND seq>?)";
const LOG_SCOPE =
  "change_log USING INDEX change_log_scope (partition=? AND scope=? AND seq>?)";
const HEAD_KEY =
  "change_heads USING INDEX sqlite_autoindex_change_heads_1 (partition=?)";
const HOLDS_LIVE =
  "change_holds USING INDEX change_holds_until (partition=? AND until_at>?)";

/** One sample per change feed operation; an insert by its key shows no plan. */
export const CHANGE_SAMPLES: Record<string, readonly ChangeSample[]> = {
  readChanges: [
    {
      partition: P,
      input: { after: 3, limit: 10 },
      searches: [HEAD_KEY, LOG_FROM, LOG_FIRST],
    },
    {
      partition: DIRECTORY_PARTITION,
      input: { after: 3, limit: 10, targets: ["pull:1"], scopes: ["ENG"] },
      searches: [HEAD_KEY, LOG_SCOPE, LOG_FIRST],
    },
    {
      partition: P,
      input: { after: 3, limit: 10, targets: ["pull:1", "pull:2"] },
      searches: [HEAD_KEY, LOG_TARGET, LOG_FIRST],
    },
    {
      partition: DIRECTORY_PARTITION,
      input: { after: 3, limit: 10, scopes: ["ENG", "OPS"] },
      searches: [HEAD_KEY, LOG_SCOPE, LOG_FIRST],
    },
  ],
  takeChangeHold: [
    {
      partition: HOST,
      input: {
        holder: "h",
        kind: "watch",
        now: T0,
        until: T0 + 1,
        cap: 32,
        watchCap: 31,
      },
      searches: [HOLDS_LIVE],
    },
  ],
  releaseChangeHold: [
    {
      partition: HOST,
      input: { holder: "h" },
      searches: [
        "change_holds USING INDEX sqlite_autoindex_change_holds_1 (partition=? AND holder=?)",
      ],
    },
  ],
};

/** The bump's own searches inside every change that may bump: the head, and the target's team. */
export const BUMP_SEARCHES = [
  HEAD_KEY,
  HEAD_KEY,
  "world_targets USING INDEX sqlite_autoindex_world_targets_1 (partition=? AND target=?)",
];

/** The plans of a trim of the change log and of held calls. */
export const CHANGE_TRIM_SAMPLES: readonly ChangeSample[] = [
  {
    partition: P,
    input: { table: "change_log", column: "at", before: T0, limit: 100 },
    // The first row young enough to keep, then the rows before it, oldest
    // first, each deleted by its key.
    searches: [
      "change_log USING INDEX change_log_at (partition=? AND at>?)",
      "change_log USING INDEX sqlite_autoindex_change_log_1 (partition=? AND seq<?)",
      "change_log USING INDEX sqlite_autoindex_change_log_1 (partition=? AND seq=?)",
    ],
  },
  {
    partition: HOST,
    input: {
      table: "change_holds",
      column: "until_at",
      before: T0,
      limit: 100,
    },
    searches: [
      "change_holds USING INDEX change_holds_until (partition=? AND until_at<?)",
      "change_holds USING INTEGER PRIMARY KEY (rowid=?)",
    ],
  },
];

export function host(
  queues: readonly string[] = ["ENG"],
  id = "sample-host",
): Authorized {
  const scope = { repositories: [REPOSITORY], queues };
  return {
    host: id,
    request: {
      ...scope,
      name: id,
      user: id,
      machineId: id,
      publicKey: "test",
      releaseAt: 0,
      version: "0.0.0",
    },
    scope,
    kind: "host",
    nextExpiresAt: null,
    revokedAt: null,
    enrolledAt: 0,
    expiresAt: Number.MAX_SAFE_INTEGER,
  };
}

export const pull = (
  number: number,
  facts: Record<string, string>,
  version: number,
): TargetWrite => ({
  target: `pull:${number}`,
  kind: "pull",
  facts: Object.entries(facts).map(([fact, value]) => ({
    fact,
    value,
    version,
  })),
});

export const issue = (
  id: string,
  team: string,
  title: string,
  version: number,
): TargetWrite => ({
  target: `linear:${id}`,
  kind: "linear",
  placement: { scope: team, departed: false, version },
  facts: [{ fact: "issue", value: { title }, version }],
});

export interface Answer {
  readonly status: number;
  readonly body: {
    cursor?: string | undefined;
    changes?: Record<string, unknown>[];
    resync?: {
      code: string;
      repositories: string[];
      queues: string[];
      targets: unknown[];
    };
    more?: boolean;
    error?: { code: string };
  };
}

/**
 * One store for the change feed's tests: its operations, world writes and
 * `changes` calls on a pinned clock, sealing cursors with `sealing` when
 * given (two stores that share it hold the same hub's cursors).
 */
export async function changeStore(
  store: () => { readonly storage: StoragePort },
  sealing?: Awaited<ReturnType<typeof openIdentity>>,
) {
  const { storage } = store();
  let now = T0;
  const context = (): UnitContext => ({
    unit: "test:changes",
    signal: new AbortController().signal,
    deadlineAt: now + 60_000,
  });
  const run = async <I, R>(
    op: StorageOperation<I, R>,
    input: I,
    partition = P,
  ): Promise<R> => {
    const outcome = await storage.run(context(), partition, op, input);
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.failure));
    return outcome.value;
  };
  const write = (writes: readonly TargetWrite[], partition = P) =>
    run(writeWorld, { writes, now, read: null, applied: [] }, partition);
  const identity = sealing ?? (await openIdentity(await generateIdentity()));
  const changes = (seal = identity) =>
    hostChanges({
      ports: {
        storage,
        clock: { now: () => now },
        changes: { moved: () => undefined, wait: async () => "elapsed" },
        observability: fakePorts().observability,
      },
      identity: seal,
    });
  const call = async (
    body: Record<string, unknown>,
    who = host(),
    seal = identity,
  ): Promise<Answer> => {
    const answered = await changes(seal)(context(), who, {
      holdMs: 0,
      ...body,
    });
    if (!answered.ok) throw new Error(JSON.stringify(answered.failure));
    return {
      status: answered.value.status,
      body: JSON.parse(answered.value.body) as Answer["body"],
    };
  };
  return {
    storage,
    run,
    write,
    call,
    identity,
    advance: (ms: number) => {
      now += ms;
    },
    now: () => now,
  };
}

/** Registers the change feed's rules against stores `store` gives. */
export function changesContract(
  store: () => { readonly storage: StoragePort },
): void {
  const opened = (sealing?: Awaited<ReturnType<typeof openIdentity>>) =>
    changeStore(store, sealing);
  describe("the change feed", () => {
    test("each change that moves a target's facts bumps its version once, in order with no gap, with the kinds that moved", async () => {
      const { run, write } = await opened();
      expect(
        await write([
          pull(1, { head: "a", state: "open", "check:1": "queued" }, 1),
        ]),
      ).toMatchObject({ bumped: 1 });
      expect(await write([pull(1, { head: "a" }, 2)])).toMatchObject({
        bumped: 0,
      });
      await write([
        pull(2, { labels: "drive" }, 3),
        { ...pull(1, { "review:9": "approved" }, 3), moved: ["comments"] },
      ]);
      await write([
        {
          target: "repo",
          kind: "repo",
          facts: [{ fact: "openPulls", value: "[1,2]", version: 4 }],
        },
      ]);
      await write([
        { target: "pull:2", kind: "pull", facts: [], moved: ["comments"] },
      ]);
      const read = await run(readChanges, { after: 0, limit: 10 });
      expect(read.head).toMatchObject({ seq: 4, startedAt: T0 });
      expect(read.first).toBe(1);
      expect(
        read.changes.map(({ seq, target, kinds }) => [seq, target, kinds]),
      ).toEqual([
        [1, "pull:1", ["head", "checks", "state"]],
        [2, "pull:2", ["labels"]],
        [3, "pull:1", ["reviews", "comments"]],
        [4, "pull:2", ["comments"]],
      ]);
      expect(
        (await run(readChanges, { after: 1, limit: 1 })).changes.map(
          (row) => row.seq,
        ),
      ).toEqual([2]);
      expect(
        (
          await run(readChanges, { after: 0, limit: 10, targets: ["pull:2"] })
        ).changes.map((row) => row.seq),
      ).toEqual([2, 4]);
    });

    test("an issue's bump carries its team, and a sweep's departure bumps its state", async () => {
      const { run, write } = await opened();
      await write(
        [issue(ISSUE, "ENG", "one", 1), issue(OTHER_ISSUE, "OPS", "two", 1)],
        DIRECTORY_PARTITION,
      );
      expect(
        (
          await run(
            readChanges,
            { after: 0, limit: 10, scopes: ["ENG"] },
            DIRECTORY_PARTITION,
          )
        ).changes.map(({ target, scope, kinds }) => [target, scope, kinds]),
      ).toEqual([[`linear:${ISSUE}`, "ENG", ["state"]]]);
      expect(
        await run(
          removeUnswept,
          { scope: "ENG", before: T0 + 10, now: T0 + 500 },
          DIRECTORY_PARTITION,
        ),
      ).toEqual({ removed: [`linear:${ISSUE}`], bumped: 1 });
      const after = await run(
        readChanges,
        { after: 2, limit: 10 },
        DIRECTORY_PARTITION,
      );
      expect(
        after.changes.map(({ target, scope, kinds }) => [target, scope, kinds]),
      ).toEqual([[`linear:${ISSUE}`, "ENG", ["state"]]]);
    });

    test("the log keeps its head when trimmed, and its first number shows what was trimmed", async () => {
      const { run, write, advance, now } = await opened();
      await write([pull(1, { head: "a" }, 1)]);
      advance(CHANGE_LOG_MS + 1);
      await write([pull(1, { head: "b" }, 2)]);
      expect(
        await run(trimExpired, {
          table: "change_log",
          column: "at",
          before: now() - CHANGE_LOG_MS,
          limit: 10,
        }),
      ).toEqual({ deleted: 1 });
      const read = await run(readChanges, { after: 0, limit: 10 });
      expect(read.head?.seq).toBe(2);
      expect(read.first).toBe(2);
    });

    test("a host holds at most its cap of calls; one past its deadline or released stops counting", async () => {
      const { run } = await opened();
      const take = (
        holder: string,
        until = T0 + 1_000,
        kind: "host" | "watch" = "host",
      ) =>
        run(
          takeChangeHold,
          { holder, kind, now: T0, until, cap: 3, watchCap: 2 },
          HOST,
        );
      expect(await take("a")).toEqual({ taken: true, freeAt: null });
      expect(await take("b", T0)).toEqual({ taken: true, freeAt: null });
      expect(await take("c")).toEqual({ taken: true, freeAt: null });
      expect(await take("d", T0 + 1_000, "watch")).toEqual({
        taken: true,
        freeAt: null,
      });
      // All three slots the host holds end together, so the next call may
      // go out then.
      expect(await take("e")).toEqual({
        taken: false,
        freeAt: T0 + 1_000,
      });
      expect(await run(releaseChangeHold, { holder: "a" }, HOST)).toEqual({
        released: true,
      });
      // The watch credential holds at most its own cap, the rest stays the host's.
      expect(await take("f", T0 + 1_000, "watch")).toEqual({
        taken: true,
        freeAt: null,
      });
      expect(await run(releaseChangeHold, { holder: "c" }, HOST)).toEqual({
        released: true,
      });
      // The host's whole share is free but the watch credential's is not:
      // a watch call waits for its own earliest hold to end.
      expect(await take("g", T0 + 1_000, "watch")).toEqual({
        taken: false,
        freeAt: T0 + 1_000,
      });
      expect(await take("g")).toEqual({ taken: true, freeAt: null });
    });

    test("a first call is answered at once with the current cursor and a resynchronization", async () => {
      const { call, write } = await opened();
      await write([pull(1, { head: "a" }, 1)]);
      const first = await call({ scope: true });
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({
        changes: [],
        resync: {
          code: "first-call",
          repositories: [REPOSITORY],
          queues: ["ENG"],
          targets: [],
        },
      });
      // Nothing moved past it: the same cursor comes back.
      const again = await call({ scope: true, cursor: first.body.cursor });
      expect(again.body).toEqual({ cursor: first.body.cursor, changes: [] });
    });

    test("a cursor returns every bump after it, in order, and moves past them", async () => {
      const { call, write } = await opened();
      const { body } = await call({ scope: true });
      await write([pull(1, { head: "a" }, 1)]);
      await write([
        pull(2, { "status:ci": "pending" }, 1),
        pull(1, { labels: "x" }, 2),
      ]);
      await write(
        [issue(ISSUE, "ENG", "one", 1), issue(OTHER_ISSUE, "OPS", "two", 1)],
        DIRECTORY_PARTITION,
      );
      const next = await call({ scope: true, cursor: body.cursor });
      expect(next.body.changes).toEqual([
        {
          kind: "linear",
          queue: "ENG",
          id: ISSUE,
          version: 1,
          kinds: ["state"],
        },
        {
          kind: "pull",
          repository: REPOSITORY,
          pull: 1,
          version: 1,
          kinds: ["head"],
        },
        {
          kind: "pull",
          repository: REPOSITORY,
          pull: 2,
          version: 2,
          kinds: ["checks"],
        },
        {
          kind: "pull",
          repository: REPOSITORY,
          pull: 1,
          version: 3,
          kinds: ["labels"],
        },
      ]);
      expect(next.body.resync).toBeUndefined();
      expect(
        (await call({ scope: true, cursor: next.body.cursor })).body.changes,
      ).toEqual([]);
    });

    test("a target subscription answers its own bumps past its version in its kinds", async () => {
      const { call, write } = await opened();
      const target = {
        kind: "pull",
        repository: REPOSITORY,
        pull: 1,
        kinds: ["checks"],
      };
      const { body } = await call({ targets: [target] });
      expect(body.resync).toMatchObject({
        code: "first-call",
        repositories: [],
        targets: [{ kind: "pull", repository: REPOSITORY, pull: 1 }],
      });
      await write([
        pull(1, { head: "a" }, 1),
        pull(2, { "check:1": "done" }, 1),
      ]);
      await write([pull(1, { "check:1": "done" }, 2)]);
      const next = await call({ targets: [target], cursor: body.cursor });
      expect(next.body.changes).toEqual([
        {
          kind: "pull",
          repository: REPOSITORY,
          pull: 1,
          version: 3,
          kinds: ["checks"],
        },
      ]);
      expect(
        (
          await call({
            targets: [{ ...target, kinds: undefined, after: 3 }],
            cursor: body.cursor,
          })
        ).body.changes,
      ).toEqual([]);
    });

    test("a review comment found beside another change names reviews too", async () => {
      const { run, write } = await opened();
      await write([
        pull(
          1,
          { "check:1": "done", reviewComments: "a", threadInventory: "b" },
          1,
        ),
      ]);
      const read = await run(readChanges, { after: 0, limit: 10 });
      expect(read.changes.map((row) => row.kinds)).toEqual([
        ["checks", "reviews"],
      ]);
    });

    test("two subscriptions to one target keep each one's version with its kinds", async () => {
      const { call, write } = await opened();
      const target = { kind: "pull", repository: REPOSITORY, pull: 1 };
      const targets = [
        { ...target, after: 100, kinds: ["checks"] },
        { ...target, after: 0, kinds: ["reviews"] },
      ];
      const { body } = await call({ targets });
      await write([pull(1, { "check:1": "done" }, 1)]);
      await write([pull(1, { "review:1": "approved" }, 2)]);
      const next = await call({ targets, cursor: body.cursor });
      expect(next.body.changes?.map((change) => change.version)).toEqual([2]);
    });

    test("an issue subscription answers its queue's bumps only, and another queue is resynchronized", async () => {
      const { call, write } = await opened();
      const as = host(["ENG", "OPS"]);
      const eng = { kind: "linear", queue: "ENG", id: ISSUE };
      const ops = { kind: "linear", queue: "OPS", id: ISSUE };
      const { body } = await call({ targets: [eng] }, as);
      await write([issue(ISSUE, "OPS", "one", 1)], DIRECTORY_PARTITION);
      const quiet = await call(
        { targets: [eng], cursor: body.cursor, holdMs: 0 },
        as,
      );
      expect(quiet.body.changes).toEqual([]);
      const switched = await call({ targets: [ops], cursor: body.cursor }, as);
      expect(switched.body.resync).toMatchObject({
        code: "subscription-added",
        targets: [ops],
      });
    });

    test("a subscription that gains a partition resynchronizes it alone", async () => {
      const { call, write } = await opened();
      const target = { kind: "pull", repository: REPOSITORY, pull: 1 };
      const { body } = await call({ targets: [target] });
      await write([pull(1, { head: "a" }, 1)]);
      const widened = await call({
        targets: [target, { kind: "linear", queue: "eng", id: ISSUE }],
        cursor: body.cursor,
      });
      expect(widened.body.changes).toEqual([
        {
          kind: "pull",
          repository: REPOSITORY,
          pull: 1,
          version: 1,
          kinds: ["head"],
        },
      ]);
      expect(widened.body.resync).toEqual({
        code: "subscription-added",
        repositories: [],
        queues: [],
        targets: [{ kind: "linear", queue: "ENG", id: ISSUE }],
      });
    });

    test("an old cursor, another hub's or another host's is expired with a fresh cursor", async () => {
      const { call, advance } = await opened();
      const { body } = await call({ scope: true });
      const expired = (answer: Answer) => {
        expect(answer.status).toBe(200);
        expect(answer.body.resync?.code).toBe("cursor-expired");
        expect(answer.body.changes).toEqual([]);
        expect(answer.body.cursor).toBeString();
        expect(answer.body.cursor).not.toBe(body.cursor);
      };
      const other = await openIdentity(await generateIdentity());
      expired(await call({ scope: true, cursor: body.cursor }, host(), other));
      expired(
        await call(
          { scope: true, cursor: body.cursor },
          host(["ENG"], "another-host"),
        ),
      );
      advance(CHANGE_LOG_MS + 1);
      expired(await call({ scope: true, cursor: body.cursor }));
    });

    test("a cursor naming a log begun again or rolled back is expired", async () => {
      const first = await opened();
      await first.write([pull(1, { head: "a" }, 1)]);
      await first.write([pull(1, { head: "b" }, 2)]);
      const { body } = await first.call({ scope: true });
      // The same partition in another store: a log begun later, or one that
      // holds fewer bumps than the cursor has seen.
      const begunAgain = await opened(first.identity);
      begunAgain.advance(5);
      await begunAgain.write([pull(1, { head: "a" }, 1)]);
      const rolledBack = await opened(first.identity);
      await rolledBack.write([pull(1, { head: "a" }, 1)]);
      // Begun at the same moment and already past the cursor: only the
      // log's own id tells it apart.
      const rebuilt = await opened(first.identity);
      for (const head of ["a", "b", "c"])
        await rebuilt.write([pull(1, { head }, head.charCodeAt(0))]);
      for (const store of [begunAgain, rolledBack, rebuilt]) {
        const answer = await store.call({ scope: true, cursor: body.cursor });
        expect(answer.body.resync?.code).toBe("cursor-expired");
      }
    });

    test("a cursor the log was trimmed past is expired", async () => {
      const shared = await opened();
      const { body } = await shared.call({
        targets: [{ kind: "pull", repository: REPOSITORY, pull: 1 }],
      });
      await shared.write([pull(1, { head: "a" }, 1)]);
      const after = await shared.call({
        targets: [{ kind: "pull", repository: REPOSITORY, pull: 1 }],
        cursor: body.cursor,
      });
      expect(after.body.changes).toHaveLength(1);
      // The log trimmed past the cursor's position leaves a gap.
      await shared.write([pull(1, { head: "b" }, 2)]);
      shared.advance(CHANGE_LOG_MS - 1);
      await shared.write([pull(1, { head: "c" }, 3)]);
      await shared.run(trimExpired, {
        table: "change_log",
        column: "at",
        before: shared.now() - 1,
        limit: 10,
      });
      const gap = await shared.call({
        targets: [{ kind: "pull", repository: REPOSITORY, pull: 1 }],
        cursor: after.body.cursor,
      });
      expect(gap.body.resync?.code).toBe("cursor-expired");
      expect(gap.body.changes).toEqual([]);
    });

    test("a subscription outside the approved scope and a malformed cursor are refused with codes", async () => {
      const { call } = await opened();
      const outside = await call({
        targets: [{ kind: "pull", repository: "other/hidden", pull: 1 }],
      });
      expect([outside.status, outside.body.error?.code]).toEqual([
        403,
        "outside-scope",
      ]);
      const team = await call({
        targets: [{ kind: "linear", queue: "OPS", id: ISSUE }],
      });
      expect([team.status, team.body.error?.code]).toEqual([
        403,
        "outside-scope",
      ]);
      const malformed = await call({ scope: true, cursor: "not a cursor" });
      expect([malformed.status, malformed.body.error?.code]).toEqual([
        400,
        "invalid-cursor",
      ]);
      const nothing = await call({});
      expect([nothing.status, nothing.body.error?.code]).toEqual([
        400,
        "invalid-changes",
      ]);
      const long = await call({ scope: true, holdMs: 55_001 });
      expect([long.status, long.body.error?.code]).toEqual([
        400,
        "invalid-changes",
      ]);
    });
  });
}
