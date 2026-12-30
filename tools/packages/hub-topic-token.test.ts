// Scope: a token that a person makes for an agent, and its right to topics.
// Only the person's own session gives either, a refresh only keeps them, and
// nothing that a token could do before changes. On SQLite, and on PostgreSQL
// where a test server is given.
import { strict as assert } from "node:assert";
import { copyFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { SQL } from "bun";
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { type SQL as Statement, sql } from "drizzle-orm/sql";
import { TOPICS_USED } from "../../packages/app/src/topics-used.ts";
import { createFront } from "../../packages/front/src/front.ts";
import { topicReach } from "../../packages/hub/src/core/viewer/topic-reach.ts";
import type { Queries } from "../../packages/hub/src/storage/connection.ts";
import {
  openPostgresStorage,
  provisionPostgres,
} from "../../packages/hub/src/storage/postgres/connection.ts";
import { viewerOperations } from "../../packages/hub/src/storage/viewers.ts";
import { apiDescription } from "../../packages/protocol/generated/contract/api-description.ts";
import { TOKEN_AGENT_HEADER } from "../../packages/protocol/src/contract/entry.ts";
import { fixture, instance } from "../design/hub-storage-fixture.ts";
import {
  enrollmentScratch,
  FRONT_SECRET,
  openHub,
  ORIGIN,
  type Scratch,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import { ROUTES } from "./hub-viewer-questions.ts";
import {
  ALICE,
  ask,
  bearer,
  browser,
  hello,
  HOUR,
  issue,
  principalOfAlice,
  refreshOf,
  refused,
  revokeOf,
  signIn,
  terms,
  tokens,
} from "./hub-viewer-requests.ts";
import { disposableDatabase } from "./postgres-test-database.ts";

const MINE = "topic-of-alice";
const OTHERS = "topic-of-bob";
const ABSENT = "topic-of-nobody";
const asks = { [TOKEN_AGENT_HEADER]: "1" };
const RIGHT = { forAgent: { createTopics: true } };
const NAMED = { forAgent: { createTopics: true, topics: [MINE] } };
const shown = (createTopics: boolean, namedTopics = 0) => ({
  createTopics,
  namedTopics,
});

/** What a reply says of the terms. The fixture's type names no such field. */
const termsIn = (payload: object): unknown => Reflect.get(payload, "forAgent");
const itemsIn = (payload: object) =>
  Reflect.get(payload, "items") as readonly { readonly tokenId: string }[];

const server = process.env.JIG_HUB_POSTGRES_TEST_URL;
const ENGINES = server ? (["SQLite", "PostgreSQL"] as const) : ["SQLite"];

async function openTopics(engine: string, scratch: Scratch) {
  const database =
    engine === "PostgreSQL"
      ? await disposableDatabase(server ?? "", "storage", [], "C")
      : undefined;
  const lost = new Set<string>();
  const lookedUp: string[] = [];
  const hub = await openHub(scratch, "hub", {
    ...(database ? { postgres: { url: database.url.href } } : {}),
    personReachesTopic(principalId, topicId) {
      lookedUp.push(topicId);
      return (
        principalId === principalOfAlice &&
        topicId === MINE &&
        !lost.has(topicId)
      );
    },
  });
  await hub.admin.allowViewer(terms);
  const { databasePath } = hub.config;
  const copy = database ? undefined : `${databasePath}.before`;
  const name = database?.url.pathname.slice(1) ?? "";
  /** As the server's owner, while nobody is connected to the database. */
  async function onServer(...statements: readonly string[]) {
    await database?.owner.close({ timeout: 1 });
    await using sql = new SQL(server ?? "", { max: 1 });
    for (const statement of statements) await sql.unsafe(statement);
  }
  return {
    hub,
    lost,
    /** Every topic that the Hub asked its storage for. */
    lookedUp,
    /** Keeps the database as it is now, before the tokens of the test. */
    keep: () =>
      hub.restart(0, "reconcile", async () => {
        if (copy) {
          for (const suffix of ["", "-wal"])
            if (existsSync(databasePath + suffix))
              copyFileSync(databasePath + suffix, copy + suffix);
        } else
          await onServer(`CREATE DATABASE ${name}_before TEMPLATE ${name}`);
      }),
    /** Loses the database, puts the kept one back and restores the rest. */
    restore: () =>
      hub.restart(0, "restore", async () => {
        if (copy) {
          for (const suffix of ["", "-wal", "-shm"])
            rmSync(databasePath + suffix, { force: true });
          for (const suffix of ["", "-wal"])
            if (existsSync(copy + suffix))
              copyFileSync(copy + suffix, databasePath + suffix);
        } else
          await onServer(
            `DROP DATABASE ${name} WITH (FORCE)`,
            `ALTER DATABASE ${name}_before RENAME TO ${name}`,
          );
      }),
    async [Symbol.asyncDispose]() {
      await hub[Symbol.asyncDispose]();
      await database?.[Symbol.asyncDispose]();
    },
  };
}

const NOW = 1_000_000;

/** The stored tokens alone, and what a revocation reads of them: on PostgreSQL
 * the rows, as the server counts them, and on SQLite each step of the plans. */
async function openTokenRows(engine: string) {
  const steps: string[] = [];
  let rows = 0;
  await using opened = new AsyncDisposableStack();
  let decide: <T>(work: (tx: Queries) => T) => T;
  if (engine === "PostgreSQL") {
    const database = opened.use(
      await disposableDatabase(server ?? "", "storage", [], "C"),
    );
    const config = { url: database.url.href, instance, timeoutMs: 20_000 };
    await provisionPostgres(config);
    const store = opened.use(await openPostgresStorage(config));
    const read = (tx: Queries) =>
      Number(
        tx.all<{ n: unknown }>(
          sql`SELECT seq_tup_read+idx_tup_fetch AS n FROM pg_stat_xact_user_tables WHERE relname='credential'`,
        )[0]?.n,
      );
    decide = (work) => {
      let result: ReturnType<typeof work> | undefined;
      const decided = store.mutate("directory", [], (tx) => {
        const before = read(tx);
        result = work(tx);
        rows = read(tx) - before;
        return { ok: true, changed: true };
      });
      expect(decided.ok).toBe(true);
      return result as ReturnType<typeof work>;
    };
  } else {
    const db = drizzle(opened.use(fixture()).db);
    const plan = (query: Statement) =>
      steps.push(
        ...db
          .all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${query}`)
          .map(({ detail }) => detail),
      );
    const traced = {
      run(query: Statement) {
        plan(query);
        return db.run(query);
      },
      all<T>(query: Statement) {
        plan(query);
        return db.all<T>(query);
      },
    } as Queries;
    decide = (work) => work(traced);
  }
  const operations = viewerOperations(
    async (_partition, _also, work) => decide((tx) => work(tx, "revoke")),
    { run: assert.fail, all: assert.fail } as unknown as Queries,
    () => NOW,
  );
  const disposal = opened.move();
  return {
    /** A chain of refreshed tokens. The row at `at` holds `body` instead. */
    add: (
      subject: string,
      name: string,
      length: number,
      damaged: ReadonlyMap<number, string> = new Map(),
    ) =>
      decide((tx) => {
        for (let n = 0; n < length; n++) {
          const rotation = {
            successorId: `${name}-${n + 1}`,
            grantRevision: 1,
            graceEndsAtMs: NOW + 1,
          };
          const body = JSON.stringify({
            requestKey: `${name}-${n}`,
            ...(n + 1 < length ? { rotation } : {}),
          });
          tx.run(sql`INSERT INTO credential(p,credential_id,subject,secret_hash,kind,predecessor,scope_body,expires_ms)
            VALUES ('directory',${`${name}-${n}`},${subject},${`hash-${name}-${n}`},'viewer-token',
              ${n ? `${name}-${n - 1}` : null},${damaged.get(n) ?? body},${NOW + 2})`);
        }
      }),
    async revoke(subject: string, tokenId: string) {
      steps.length = 0;
      expect(await operations.revokeToken(subject, tokenId, NOW)).toMatchObject(
        { ok: true },
      );
      return { rows, steps: [...steps] };
    },
    /** How many tokens of a chain still work. */
    live: (name: string) =>
      decide(
        (tx) =>
          tx.all(
            sql`SELECT credential_id FROM credential WHERE credential_id LIKE ${`${name}-%`} AND revoked_ms IS NULL`,
          ).length,
      ),
    [Symbol.asyncDispose]: () => disposal.disposeAsync(),
  };
}

const stored = (hub: TestHub, tokenId: string) =>
  hub.hub.findToken(tokenId) ?? assert.fail("the token is not stored");

/** What the function says of a topic that this token created, for the token
 * `asked`, with everything as the Hub's storage has it. */
function reachOf(hub: TestHub, asked: string, createdByTokenId?: string) {
  const token = stored(hub, asked);
  const grant = hub.viewers.directory.currentGrant(
    token.principalId,
    token.sessionHash,
  );
  assert(grant.ok);
  return topicReach({
    token,
    replaced: hub.hub.replacedBy(token.principalId, asked),
    grant: grant.value,
    nowMs: token.createdAtMs,
    topic: { topicId: MINE, createdByTokenId, personReaches: true },
  });
}

async function listed(
  hub: TestHub,
  headers: Record<string, string>,
  tokenId: string,
) {
  const { payload } = await tokens(hub, headers, "list", {
    kind: "viewer.token.list",
    v: 1,
    id: "list",
    payload: {},
  });
  return itemsIn(payload).find((item) => item.tokenId === tokenId);
}

describe.each(ENGINES)("on %s", (engine) => {
  test("only the person's own session gives the right and the mark", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopics(engine, scratch);
    const { hub } = opened;
    const alice = { ...(await browser(hub)), ...asks };
    const signedIn = { ...(await signIn(hub)).write, ...asks };

    // Behind the trusted front, and in a session of the Hub's own.
    const issuedTo = (key: string, message: object) =>
      key === "own"
        ? ask(hub, "auth", "/feed/tokens/issue", signedIn, message)
        : tokens(hub, alice, "issue", message);
    for (const key of ["front", "own"]) {
      const made = await issuedTo(key, issue(key, RIGHT));
      expect(made.status).toBe(200);
      expect(termsIn(made.payload)).toEqual(shown(true));
      expect(stored(hub, made.payload.tokenId).forAgent).toEqual({
        createTopics: true,
        topics: [],
      });
      // Without an answer it is a program's, though Alice may do everything.
      const program = await issuedTo(key, issue(`${key}-none`));
      expect(program.status).toBe(200);
      expect(termsIn(program.payload)).toBeNull();
      expect(stored(hub, program.payload.tokenId).forAgent).toBeUndefined();
      expect(
        reachOf(hub, program.payload.tokenId, program.payload.tokenId),
      ).toBe("closed");
    }
    // The mark alone gives no right to create.
    const marked = await tokens(
      hub,
      alice,
      "issue",
      issue("mark", { forAgent: { createTopics: false } }),
    );
    expect(termsIn(marked.payload)).toEqual(shown(false));

    // A token never makes another one, with the right or without.
    const agent = await tokens(hub, alice, "issue", issue("agent", RIGHT));
    const itself = { ...bearer(agent.payload.token), ...asks };
    for (const body of [issue("t1"), issue("t2", RIGHT)])
      expect(await tokens(hub, itself, "issue", body)).toEqual(
        refused(403, "outside-scope"),
      );
    // Nor does one replace itself.
    expect(
      await tokens(
        hub,
        itself,
        "refresh",
        refreshOf(agent.payload.tokenId, "t3"),
      ),
    ).toEqual(refused(403, "outside-scope"));

    // Shapes that say more than the form can.
    for (const forAgent of [
      {},
      true,
      "agent",
      { createTopics: "yes" },
      { createTopics: true, everyTopic: true },
      { topics: [MINE] },
      { createTopics: true, topics: "all" },
      { createTopics: true, topics: ["*"] },
      { createTopics: true, topics: Array(51).fill(MINE) },
    ])
      expect(
        await tokens(hub, alice, "issue", issue("shape", { forAgent })),
      ).toEqual(refused(400, "invalid-request"));
  });

  test("an administrator's and a service's token get neither", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopics(engine, scratch);
    const { hub } = opened;
    const service = "service:nightly";
    await hub.admin.allowViewer({
      ...terms,
      viewer: service,
      capabilities: ["work.read"],
    });
    const wanted = {
      viewer: ALICE,
      tokenClass: "human-cli",
      label: "made for Alice",
      lifetimeMs: HOUR,
      ...RIGHT,
    } as const;
    // The command's own message with the field slipped in: it is not read.
    const forAlice = await hub.admin.issueToken(wanted);
    const forService = await hub.admin.issueToken({
      ...wanted,
      viewer: service,
      tokenClass: "service-read",
    });
    for (const { tokenId } of [forAlice, forService]) {
      expect(stored(hub, tokenId).forAgent).toBeUndefined();
      expect(reachOf(hub, tokenId, tokenId)).toBe("closed");
    }
    // Neither has a session's hash, and neither has a token of the front. Who
    // issues decides, so the same request is refused to the administrator.
    const alice = { ...(await browser(hub)), ...asks };
    const fromFront = await tokens(hub, alice, "issue", issue("front", RIGHT));
    expect(stored(hub, fromFront.payload.tokenId).sessionHash).toBeUndefined();
    expect(stored(hub, forAlice.tokenId).sessionHash).toBeUndefined();
    const { payload } = issue("admin", RIGHT) as {
      payload: Parameters<typeof hub.viewers.tokens.issue>[1];
    };
    expect(
      await hub.viewers.tokens.issue(
        { administratorFor: principalOfAlice },
        payload,
        AbortSignal.timeout(5_000),
      ),
    ).toEqual(expect.objectContaining({ ok: false, code: "outside-scope" }));

    // Alice refreshes what was made for her: she keeps it, and adds nothing.
    const next = await tokens(
      hub,
      alice,
      "refresh",
      refreshOf(forAlice.tokenId, "keep"),
    );
    expect(next.status).toBe(200);
    expect(termsIn(next.payload)).toBeNull();
    expect(stored(hub, next.payload.tokenId).forAgent).toBeUndefined();
  });

  test("a refresh keeps the terms and can't add to them", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopics(engine, scratch);
    const { hub, lost } = opened;
    const alice = { ...(await browser(hub)), ...asks };
    const first = await tokens(hub, alice, "issue", issue("first", NAMED));
    const { tokenId } = first.payload;
    expect(termsIn(first.payload)).toEqual(shown(true, 1));
    for (const more of [RIGHT, { topics: [MINE] }, { capabilities: [] }]) {
      const body = refreshOf(tokenId, "more");
      expect(
        await tokens(hub, alice, "refresh", {
          ...body,
          payload: { ...body.payload, ...more },
        }),
      ).toEqual(refused(400, "invalid-request"));
    }
    // Nor does the same key with another body give a second token, whether the
    // first one had the right or not.
    await tokens(hub, alice, "issue", issue("plain"));
    const held = hub.hub.tokensOf(principalOfAlice, 0).length;
    for (const body of [
      issue("plain", RIGHT),
      issue("first", RIGHT),
      issue("first"),
    ])
      expect(await tokens(hub, alice, "issue", body)).toEqual(
        refused(409, "key-reused"),
      );
    expect(hub.hub.tokensOf(principalOfAlice, 0)).toHaveLength(held);
    // It keeps a name whose topic Alice lost. The function asks at each use.
    lost.add(MINE);
    const second = await tokens(
      hub,
      alice,
      "refresh",
      refreshOf(tokenId, "second"),
    );
    const third = await tokens(
      hub,
      alice,
      "refresh",
      refreshOf(second.payload.tokenId, "third"),
    );
    const last = third.payload.tokenId;
    expect(termsIn(third.payload)).toEqual(shown(true, 1));
    expect(stored(hub, last).forAgent).toEqual(stored(hub, tokenId).forAgent);
    expect([...hub.hub.replacedBy(principalOfAlice, last)].sort()).toEqual(
      [tokenId, second.payload.tokenId].sort(),
    );
    expect(reachOf(hub, last, tokenId)).toBe("created");
    // A new token of hers has only what she names for it.
    const separate = await tokens(hub, alice, "issue", issue("other", RIGHT));
    expect(reachOf(hub, separate.payload.tokenId, tokenId)).toBe("closed");
    expect(
      hub.hub.replacedBy(principalOfAlice, separate.payload.tokenId),
    ).toEqual([]);
    expect(hub.hub.replacedBy("front:bob", last)).toEqual([]);
  });

  test("ending a token also ends what a refresh made from it, whoever it is for", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopics(engine, scratch);
    const { hub } = opened;
    const alice = { ...(await browser(hub)), ...asks };
    const apart = await tokens(hub, alice, "issue", issue("apart", RIGHT));
    // The first, the middle or the last one of a chain, for an agent and for a
    // program, ended by the person and by an administrator.
    for (const [name, terms] of [
      ["agent", RIGHT],
      ["program", {}],
    ] as const)
      for (const place of [0, 1, 2]) {
        const key = `${name}-${place}`;
        const made = await tokens(hub, alice, "issue", issue(key, terms));
        const chain = [made.payload];
        for (const step of ["a", "b"]) {
          const { tokenId } = chain.at(-1) ?? assert.fail("no token");
          const next = await tokens(
            hub,
            alice,
            "refresh",
            refreshOf(tokenId, `${key}-${step}`),
          );
          expect(next.status).toBe(200);
          chain.push(next.payload);
        }
        const { tokenId } = chain[place] ?? assert.fail("no token");
        if (place === 1) await hub.admin.revokeToken({ tokenId });
        else await tokens(hub, alice, "revoke", revokeOf(tokenId));
        for (const { tokenId: each, token } of chain) {
          expect(stored(hub, each).revokedAtMs).not.toBeNull();
          expect(reachOf(hub, each, each)).toBe("closed");
          expect(await hello(hub, bearer(token), "cli")).toEqual(
            refused(401, "token-revoked"),
          );
        }
      }
    // One that was made separately goes on.
    expect(stored(hub, apart.payload.tokenId).revokedAtMs).toBeNull();
  });

  test("a revocation that races a refresh leaves no token with the right", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopics(engine, scratch);
    const { hub } = opened;
    const alice = { ...(await browser(hub)), ...asks };
    for (const [round, first] of (
      ["revoke", "refresh", "administrator"] as const
    ).entries()) {
      const made = await tokens(
        hub,
        alice,
        "issue",
        issue(`race-${round}`, RIGHT),
      );
      const { tokenId } = made.payload;
      const refresh = () =>
        tokens(hub, alice, "refresh", refreshOf(tokenId, `next-${round}`));
      const revoke = () => tokens(hub, alice, "revoke", revokeOf(tokenId));
      const administrator = () => hub.admin.revokeToken({ tokenId });
      const [refreshed] = await Promise.all(
        first === "refresh"
          ? [refresh(), revoke()]
          : first === "revoke"
            ? [revoke().then(refresh)]
            : [refresh(), administrator()],
      );
      // The refresh came first, and its token ends with the other, or it was
      // refused. Nothing needs a second revocation.
      if (refreshed.status !== 200)
        expect(refreshed.status).toBeGreaterThanOrEqual(401);
      else {
        const next = refreshed.payload.tokenId;
        expect(stored(hub, tokenId).rotation?.successorId).toBe(next);
        expect(reachOf(hub, next, tokenId)).toBe("closed");
      }
      expect(hub.hub.tokensOf(principalOfAlice, 0)).toEqual([]);
      expect(await hello(hub, bearer(made.payload.token), "cli")).toEqual(
        refused(401, "token-revoked"),
      );
    }
  });

  test("ending a long chain finds each token by its key", async () => {
    await using on = await openTokenRows(engine);
    on.add("alice", "other", 700);
    on.add("alice", "chain", 300);
    const { rows, steps } = await on.revoke("alice", "chain-0");
    expect(on.live("chain")).toBe(0);
    expect(on.live("other")).toBe(700);
    if (engine === "PostgreSQL") {
      // A few rows for each token of the chain, and the person's tokens once.
      expect(rows).toBeGreaterThanOrEqual(1_000 + 300);
      expect(rows).toBeLessThan(1_000 + 10 * 300);
    } else {
      const reads = steps.filter((step) => /\bcredential\b/.test(step));
      expect(reads).not.toEqual([]);
      // By key, but for one look at the person's tokens after the walk.
      expect(
        reads.filter((step) => !step.includes("credential_id=?")),
      ).toHaveLength(1);
    }
  });

  test("a damaged row neither stops a revocation nor hides the tokens after it", async () => {
    await using on = await openTokenRows(engine);
    const after = (successorId: unknown, graceEndsAtMs: unknown = NOW + 1) =>
      JSON.stringify({
        requestKey: "key",
        rotation: { successorId, grantRevision: 1, graceEndsAtMs },
      });
    const damages = [
      '{"requestKey":"ke',
      "",
      "null",
      "[]",
      "{}",
      '{"requestKey":"key"}',
      '{"requestKey":"key","rotation":null}',
      '{"requestKey":"key","rotation":false}',
      '{"requestKey":"key","rotation":""}',
      '{"requestKey":"key","rotation":7}',
      '{"requestKey":"key","rotation":{}}',
      after(7),
      after(null),
      after({ id: "next" }),
      after("\u0000"),
      after("\ud800"),
      after("nobody"),
      after("bob-0"),
      after("apart-0"),
      after("next", "soon"),
      after("next", 1e300),
    ];
    on.add("bob", "bob", 2);
    on.add("alice", "apart", 2);
    for (const [n, damage] of damages.entries())
      for (const [place, end] of [0, 2, 4].entries()) {
        const name = `d${n}x${place}`;
        // Two of them, so that finding one of them is not enough.
        on.add(
          "alice",
          name,
          5,
          new Map([
            [1, damage],
            [3, damage],
          ]),
        );
        await on.revoke("alice", `${name}-${end}`);
        expect([damage, end, on.live(name)]).toEqual([damage, end, 0]);
      }
    // Two rows that name each other as their successors, and a third after them.
    on.add(
      "alice",
      "ring",
      3,
      new Map([
        [0, after("ring-1")],
        [1, after("ring-0")],
      ]),
    );
    await on.revoke("alice", "ring-0");
    expect(on.live("ring")).toBe(0);
    expect([on.live("bob"), on.live("apart")]).toEqual([2, 2]);
    // Somebody else's token stays, whoever asks.
    await on.revoke("alice", "bob-0");
    expect(on.live("bob")).toBe(2);
  });

  test("the recovery log gives back the same answers", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopics(engine, scratch);
    const { hub } = opened;
    await opened.keep();
    const alice = { ...(await browser(hub)), ...asks };
    const old = await tokens(hub, alice, "issue", issue("old", NAMED));
    const next = await tokens(
      hub,
      alice,
      "refresh",
      refreshOf(old.payload.tokenId, "next"),
    );
    const ended = await tokens(hub, alice, "issue", issue("ended", NAMED));
    await tokens(hub, alice, "revoke", revokeOf(ended.payload.tokenId));
    const program = await tokens(hub, alice, "issue", issue("program"));
    const ids = [old, next, ended, program].map(
      ({ payload }) => payload.tokenId,
    );
    const answers = () =>
      ids.map((tokenId) => ({
        token: stored(hub, tokenId),
        replaced: hub.hub.replacedBy(principalOfAlice, tokenId),
        named: reachOf(hub, tokenId),
        created: ids.map((by) => reachOf(hub, tokenId, by)),
      }));
    const before = answers();
    expect(before.map(({ named }) => named)).toEqual([
      "named",
      "named",
      "closed",
      "closed",
    ]);
    expect(before.map(({ created }) => created)).toEqual([
      ["created", "named", "named", "named"],
      ["created", "created", "named", "named"],
      ["closed", "closed", "closed", "closed"],
      ["closed", "closed", "closed", "closed"],
    ]);
    await opened.restore();
    expect(answers()).toEqual(before);
  });
});

test("the real front's session gives the right, and the front can't be named", async () => {
  using scratch = enrollmentScratch();
  await using opened = await openTopics("SQLite", scratch);
  const { hub } = opened;
  const unix = join(scratch.directory, "front.sock");
  const front = createFront({
    hubUrl: hub.listeners.feed.origin,
    dashboardOrigin: ORIGIN,
    secret: FRONT_SECRET,
  });
  await new Promise<void>((resolve) => front.listen(unix, resolve));
  try {
    const post = async (
      path: string,
      message: object,
      headers: Record<string, string> = {},
    ) => {
      const response = await fetch(`http://localhost${path}`, {
        unix,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-Host": new URL(ORIGIN).host,
          "Tailscale-User-Login": "alice@example.com",
          ...asks,
          ...headers,
        },
        body: JSON.stringify(message),
      });
      const { payload } = (await response.json()) as {
        payload: { csrfToken: string; tokenId: string; code?: string };
      };
      return { status: response.status, payload };
    };
    const greeted = await post("/feed/hello", {
      kind: "viewer.hello",
      v: 1,
      id: "hello",
      payload: { clientKind: "browser", protocolVersions: [1] },
    });
    const write = {
      Origin: ORIGIN,
      "X-Jig-Csrf": greeted.payload.csrfToken,
    };
    const made = await post("/feed/tokens/issue", issue("front", RIGHT), write);
    expect(made.status).toBe(200);
    expect(termsIn(made.payload)).toEqual(shown(true));
    const { tokenId } = made.payload;
    // Like an administrator's token it names no session, and is not one.
    expect(stored(hub, tokenId).sessionHash).toBeUndefined();
    expect(reachOf(hub, tokenId, tokenId)).toBe("created");
    const next = await post(
      "/feed/tokens/refresh",
      refreshOf(tokenId, "next"),
      write,
    );
    expect(termsIn(next.payload)).toEqual(shown(true));
    // Without the page's proof the front gives nothing.
    expect(
      (await post("/feed/tokens/issue", issue("forged", RIGHT))).payload.code,
    ).toBe("csrf-failed");
  } finally {
    front.closeAllConnections();
    front.close();
  }
});

test("a topic of somebody else and one that isn't there are refused alike", async () => {
  using scratch = enrollmentScratch();
  await using opened = await openTopics("SQLite", scratch);
  const { hub } = opened;
  const alice = { ...(await browser(hub)), ...asks };
  const spied: string[] = [];
  const answer = async (topics: readonly string[]) => {
    const response = await fetch(
      `${hub.listeners.feed.origin}/feed/tokens/issue`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...alice },
        body: JSON.stringify(
          issue(`named-${topics.join("-")}`, {
            forAgent: { createTopics: true, topics },
          }),
        ),
      },
    );
    const body = await response.text();
    spied.push(body);
    return { status: response.status, body: withoutIds(body) };
  };
  const closed = await answer([OTHERS]);
  expect(closed.status).toBe(404);
  expect(await answer([ABSENT])).toEqual(closed);
  // Among good ones too, wherever it stands, and it names none of them.
  expect(await answer([MINE, OTHERS])).toEqual(closed);
  expect(await answer([ABSENT, MINE])).toEqual(closed);
  expect(await answer([ABSENT, OTHERS])).toEqual(closed);
  expect(spied.join("")).not.toContain("topic-of");
  // Each name is looked up once, also after one that failed, so the time a
  // refusal takes doesn't say which name it was.
  const inOrder = (...names: string[]) => names.toSorted();
  expect(opened.lookedUp).toEqual([
    OTHERS,
    ABSENT,
    ...inOrder(MINE, OTHERS),
    ...inOrder(ABSENT, MINE),
    ...inOrder(ABSENT, OTHERS),
  ]);
  // Nothing was made.
  expect(hub.hub.tokensOf(principalOfAlice, 0)).toEqual([]);
  expect((await answer([MINE])).status).toBe(200);
});

/** A reply without what differs in every reply. */
const withoutIds = (body: string) =>
  body
    .replaceAll(/"(id|traceId)":"[^"]*"/g, '"$1":""')
    .replaceAll(/"serverTimeMs":\d+/g, '"serverTimeMs":0');

test("a Hub without topics lets nobody name one", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  await hub.admin.allowViewer(terms);
  const alice = { ...(await browser(hub)), ...asks };
  expect(await tokens(hub, alice, "issue", issue("named", NAMED))).toEqual(
    refused(404, "not-found"),
  );
  expect(
    (await tokens(hub, alice, "issue", issue("right", RIGHT))).status,
  ).toBe(200);
});

test("the right gives nothing else, and everything else doesn't give it", async () => {
  using scratch = enrollmentScratch();
  await using opened = await openTopics("SQLite", scratch);
  const { hub } = opened;
  const everything = [
    "work.read",
    "work.operate",
    "health.read",
    "fleet.read",
    "hub.export",
    "teams.configure",
  ] as const;
  await hub.admin.allowViewer({
    ...terms,
    capabilities: everything,
    fleetScope: "all",
  });
  const alice = { ...(await browser(hub)), ...asks };
  const all = await tokens(
    hub,
    alice,
    "issue",
    issue("all", { capabilities: everything }),
  );
  expect(all.status).toBe(200);
  expect(reachOf(hub, all.payload.tokenId, all.payload.tokenId)).toBe("closed");

  const [narrow, agent] = [
    await tokens(hub, alice, "issue", issue("narrow")),
    await tokens(hub, alice, "issue", issue("agent", NAMED)),
  ];
  // The greeting is the same but for what names the token's time.
  const greeting = async (token: string) => {
    const { payload } = await hello(hub, bearer(token), "cli");
    return payload;
  };
  expect(await greeting(agent.payload.token)).toEqual(
    await greeting(narrow.payload.token),
  );
  // A token for topics alone is refused: every reader of the frozen contract
  // expects a capability in each listed token.
  for (const capabilities of [[], undefined])
    expect(
      await tokens(
        hub,
        alice,
        "issue",
        issue("alone", { ...RIGHT, capabilities }),
      ),
    ).toEqual(refused(400, "invalid-request"));
  // The right widens no scope that the person lacks.
  expect(
    await tokens(
      hub,
      alice,
      "issue",
      issue("wide", { ...RIGHT, repositories: ["sample/secrets"] }),
    ),
  ).toEqual(refused(403, "outside-scope"));
});

test("a token stored before the change is a program's, and unreadable terms give nothing", async () => {
  using scratch = enrollmentScratch();
  await using opened = await openTopics("SQLite", scratch);
  const { hub } = opened;
  const alice = { ...(await browser(hub)), ...asks };
  // As an earlier Hub wrote it, as no Hub does, and with a term that a later
  // one may add as a limit.
  const bodies = [
    undefined,
    null,
    true,
    { createTopics: true },
    { topics: [MINE] },
    { createTopics: true, topics: [MINE], operations: ["topic.read"] },
  ];
  const rows: { readonly tokenId: string; readonly forAgent: unknown }[] = [];
  for (const [n, forAgent] of bodies.entries()) {
    const made = await tokens(hub, alice, "issue", issue(`row-${n}`, NAMED));
    rows.push({ tokenId: made.payload.tokenId, forAgent });
  }
  await hub.restart(0, "reconcile", async () => {
    using db = new Database(hub.config.databasePath);
    for (const { tokenId, forAgent } of rows) {
      const { terms: body } = db
        .query(
          "SELECT scope_body AS terms FROM credential WHERE credential_id=?",
        )
        .get(tokenId) as { terms: string };
      db.run("UPDATE credential SET scope_body=? WHERE credential_id=?", [
        JSON.stringify({ ...JSON.parse(body), forAgent }),
        tokenId,
      ]);
    }
  });
  const again = { ...(await browser(hub)), ...asks };
  for (const { tokenId } of rows) {
    expect(stored(hub, tokenId).forAgent).toBeUndefined();
    expect(reachOf(hub, tokenId)).toBe("closed");
    expect(reachOf(hub, tokenId, tokenId)).toBe("closed");
    expect(await listed(hub, again, tokenId)).toHaveProperty("forAgent", null);
    // Nor does a refresh, which writes the row without what it can't read.
    const next = await tokens(
      hub,
      again,
      "refresh",
      refreshOf(tokenId, `next-${tokenId}`),
    );
    expect(next.status).toBe(200);
    expect(reachOf(hub, next.payload.tokenId, tokenId)).toBe("closed");
  }
});

/** The design's commands on topics, by the names that their operations get. */
const ON_TOPICS = /topic|decision|task|shelf/i;

test("no operation offers topics until the dashboard offers the choice", () => {
  const names = ROUTES.map(({ route }) => route.name);
  expect(names.length).toBeGreaterThan(20);
  expect(names.some((name) => ON_TOPICS.test(name))).toBe(TOPICS_USED);
  const paths = Object.keys(Object(apiDescription).paths);
  expect(paths.some((path) => ON_TOPICS.test(path))).toBe(TOPICS_USED);
});

test("only a client that asks is told of the terms", async () => {
  using scratch = enrollmentScratch();
  await using opened = await openTopics("SQLite", scratch);
  const { hub } = opened;
  const older = await browser(hub);
  const newer = { ...older, ...asks };
  const made = await tokens(hub, older, "issue", issue("older", NAMED));
  expect(termsIn(made.payload)).toBeUndefined();
  const { tokenId } = made.payload;
  // An earlier client refuses a reply with any other field.
  const known = [
    "capabilities",
    "createdAtMs",
    "expiresAtMs",
    "repositories",
    "revokedAtMs",
    "tokenClass",
    "tokenId",
  ];
  expect(Object.keys((await listed(hub, older, tokenId)) ?? {}).sort()).toEqual(
    known,
  );
  expect(await listed(hub, newer, tokenId)).toHaveProperty(
    "forAgent",
    shown(true, 1),
  );
  // The token's own list, as `jig hub token list` reads it.
  const itself = bearer(made.payload.token);
  expect(await listed(hub, itself, tokenId)).not.toHaveProperty("forAgent");
  expect(await listed(hub, { ...itself, ...asks }, tokenId)).toHaveProperty(
    "forAgent",
    shown(true, 1),
  );
  // Nobody reads a topic's name there.
  const raw = JSON.stringify(await listed(hub, newer, tokenId));
  expect(raw).not.toContain(MINE);
  expect(
    hub.admin
      .viewers()
      .flatMap((viewer) => viewer.tokens)
      .find((token) => token.tokenId === tokenId) ?? {},
  ).toHaveProperty("forAgent", shown(true, 1));
});
