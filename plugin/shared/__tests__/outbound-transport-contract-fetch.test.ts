import { describe, expect, test } from "bun:test";
import {
  budgetGovernorWith,
  memoryBudgetStore,
} from "../outbound/budget-governor.ts";
import { validatorCache } from "../outbound/cache.ts";
import {
  type GitHubFetchOptions,
  githubFetchTransport,
} from "../outbound/github-fetch.ts";
import type { CallRecord } from "../outbound/ledger.ts";
import { Defect } from "../outcome.ts";
import { currentMs } from "../time.ts";
import {
  type Serve,
  type TransportUnderTest,
  transportContract,
} from "./outbound-transport-contract.ts";

const BASE = "https://api.github.com";
const CREDENTIAL = "github:fetch-contract";

/** A fake `fetch` over `serve`, which honours the request's signal. */
function fakeFetch(serve: Serve, asked: RequestInit[] = []) {
  return (url: string, init: RequestInit): Promise<Response> => {
    asked.push(init);
    init.signal?.throwIfAborted();
    const reply = serve(url.slice(BASE.length + 1));
    if ("network" in reply)
      return Promise.reject(new TypeError("fetch failed"));
    const empty = reply.status === 304 || reply.status === 204;
    return Promise.resolve(
      new Response(empty ? null : (reply.body ?? ""), {
        status: reply.status,
        headers: reply.headers ?? {},
      }),
    );
  };
}

/** A transport over `serve` with an in-memory budget, held bodies and ledger. */
function build(serve: Serve, extra: Partial<GitHubFetchOptions> = {}) {
  const store = memoryBudgetStore();
  const records: CallRecord[] = [];
  const kept = new Map<string, unknown>();
  const held = validatorCache({
    get: (key) => kept.get(key),
    set: (key, value) => kept.set(key, value),
  });
  const transport = githubFetchTransport({
    fetch: fakeFetch(serve),
    token: () => "fetch-contract-token",
    credential: CREDENTIAL,
    record: (call) => records.push(call),
    governor: budgetGovernorWith(store),
    held,
    wait: () => Promise.resolve(),
    ...extra,
  });
  return { store, records, held, transport };
}

const call = () => ({
  signal: new AbortController().signal,
  deadlineAt: currentMs() + 10_000,
});

transportContract("the fetch transport", (serve): TransportUnderTest => {
  const { store, records, held, transport } = build(serve);
  return {
    credential: CREDENTIAL,
    store,
    records,
    async get(path, kept) {
      if (kept !== undefined)
        held.set(
          `${CREDENTIAL}\n${BASE}/${path}`,
          `${BASE}/${path}`,
          kept.etag,
          kept.body,
        );
      const read = await transport.rest({
        ...call(),
        path,
        conditional: kept !== undefined,
      });
      return read.ok
        ? {
            failure: null,
            body: read.value.body,
            notModified: read.value.notModified,
          }
        : { failure: read.failure, body: null, notModified: false };
    },
    async pages(path) {
      const read = await transport.pages({ ...call(), path });
      return read.ok
        ? { failure: null, items: read.value }
        : { failure: read.failure, items: [] };
    },
  };
});

describe("the fetch transport, beyond the shared contract", () => {
  test("a quota owner given as a function is asked before each attempt, which is admitted and recorded under it", async () => {
    const owners = ["github:owner-a", "github:owner-b"];
    const asked: number[] = [];
    const read = build(
      () => ({
        status: 500,
        body: "{}",
        headers: {
          "x-ratelimit-resource": "core",
          "x-ratelimit-limit": "5000",
          "x-ratelimit-remaining": "4000",
          "x-ratelimit-reset": String(Math.floor(currentMs() / 1000) + 600),
        },
      }),
      {
        quotaOwner: async ({ deadlineAt }) => {
          asked.push(deadlineAt);
          return owners[asked.length - 1] ?? "github:unexpected";
        },
      },
    );
    const request = { ...call(), path: "repos/o/r" };
    await read.transport.rest(request);
    expect(asked).toEqual([request.deadlineAt, request.deadlineAt]);
    expect(read.records.map(({ owner }) => owner)).toEqual(owners);
    for (const owner of owners)
      expect(read.store.read(owner)?.requests.remaining).toBe(4000);
    expect(read.store.read(CREDENTIAL)).toBeNull();
  });

  test("a read the system answered at fault is sent once more; a write never", async () => {
    const read = build(() => ({ status: 500, body: "{}" }));
    const got = await read.transport.rest({ ...call(), path: "repos/o/r" });
    expect(got.ok ? null : got.failure.code).toBe("server-fault");
    expect(read.records).toHaveLength(2);
    const write = build(() => ({ status: 500, body: "{}" }));
    const posted = await write.transport.rest({
      ...call(),
      method: "POST",
      path: "repos/o/r/issues",
      body: { title: "t" },
    });
    expect(posted.ok ? null : posted.failure.code).toBe("server-fault");
    expect(write.records).toHaveLength(1);
  });

  test.each(["deadline", "cancellation"])(
    "does not send if owner lookup hangs past the %s",
    async (stop) => {
      const controller = new AbortController();
      let sends = 0;
      const read = build(
        () => {
          sends += 1;
          return { status: 200, body: "{}" };
        },
        {
          quotaOwner: () => {
            if (stop === "cancellation") controller.abort();
            return Promise.withResolvers<string>().promise;
          },
        },
      );
      const result = await read.transport.rest({
        path: "repos/o/r",
        signal: controller.signal,
        deadlineAt: currentMs() + (stop === "deadline" ? 100 : 10_000),
      });
      expect(result).toMatchObject({
        ok: false,
        failure: { code: "unreachable" },
      });
      expect(sends).toBe(0);
      expect(read.records).toHaveLength(1);
    },
    1_000,
  );

  test("a deadline that passes with no answer is unreachable, and a lost write says it may have landed", async () => {
    const hanging = (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason),
        );
      });
    const { transport, records } = build(() => ({ status: 200 }), {
      fetch: hanging,
    });
    const got = await transport.rest({
      signal: new AbortController().signal,
      deadlineAt: currentMs() + 50,
      method: "PATCH",
      path: "repos/o/r/issues/1",
      body: {},
    });
    expect(got.ok ? null : got.failure).toMatchObject({
      code: "unreachable",
      sent: true,
    });
    expect(records.at(-1)).toMatchObject({
      requests: 1,
      failure: "unreachable",
    });
  });

  test("a cancelled call sends nothing", async () => {
    const asked: RequestInit[] = [];
    const { transport, records } = build(() => ({ status: 200 }), {
      fetch: fakeFetch(() => ({ status: 200, body: "{}" }), asked),
    });
    const controller = new AbortController();
    controller.abort();
    const got = await transport.rest({
      signal: controller.signal,
      deadlineAt: currentMs() + 10_000,
      path: "repos/o/r",
    });
    expect(got.ok ? null : got.failure.code).toBe("unreachable");
    expect(asked).toHaveLength(0);
    expect(records.every((r) => r.requests === 0)).toBe(true);
  });

  test("a defect in what records the call reaches the caller, never reported as a cancellation", async () => {
    const { transport } = build(() => ({ status: 200, body: "{}" }), {
      record: () => {
        throw new Defect("ledger bug");
      },
    });
    await expect(
      transport.rest({ ...call(), path: "repos/o/r" }),
    ).rejects.toBeInstanceOf(Defect);
  });

  test("a defect in the injected fetch reaches the caller and is not sent again", async () => {
    const asked: RequestInit[] = [];
    const { transport } = build(() => ({ status: 200 }), {
      fetch: (_url: string, init: RequestInit) => {
        asked.push(init);
        return Promise.reject(new Defect("adapter bug"));
      },
    });
    await expect(
      transport.rest({ ...call(), path: "repos/o/r" }),
    ).rejects.toBeInstanceOf(Defect);
    expect(asked).toHaveLength(1);
  });

  test("a mutation after a fragment definition is a write, never sent again", async () => {
    const { transport, records } = build(() => ({ status: 502, body: "{}" }));
    const got = await transport.graphql({
      ...call(),
      query:
        "fragment F on Issue { id }\nmutation Close($id: ID!) { closeIssue(input: {issueId: $id}) { issue { ...F } } }",
      variables: { id: "I_1" },
    });
    expect(got.ok ? null : got.failure.code).toBe("server-fault");
    expect(records).toHaveLength(1);
  });

  test("a credential the budget holds sends nothing and fails as rate-limited", async () => {
    const asked: RequestInit[] = [];
    const { transport, records, store } = build(() => ({ status: 200 }), {
      fetch: fakeFetch(() => ({ status: 200, body: "{}" }), asked),
    });
    const until = currentMs() + 600_000;
    store.update(CREDENTIAL, () => ({
      requests: { limit: 5000, remaining: 5000, resetAt: until },
      complexity: { limit: 5000, remaining: 5000, resetAt: until },
      limitedUntil: until,
      why: "refused",
      observedAt: currentMs(),
    }));
    const got = await transport.rest({ ...call(), path: "repos/o/r" });
    expect(got.ok ? null : got.failure).toMatchObject({
      code: "rate-limited",
      until,
    });
    expect(asked).toHaveLength(0);
    expect(records.at(-1)).toMatchObject({
      requests: 0,
      failure: "rate-limited",
    });
  });

  test("no token fails as unauthorized and sends nothing", async () => {
    const asked: RequestInit[] = [];
    const { transport } = build(() => ({ status: 200 }), {
      fetch: fakeFetch(() => ({ status: 200, body: "{}" }), asked),
      token: () => null,
    });
    const got = await transport.rest({ ...call(), path: "repos/o/r" });
    expect(got.ok ? null : got.failure.code).toBe("unauthorized");
    expect(asked).toHaveLength(0);
  });

  test("a GraphQL query records the points its answer reports, and its errors fail as their class", async () => {
    const { transport, records } = build(() => ({
      status: 200,
      body: JSON.stringify({
        data: {
          rateLimit: {
            cost: 3,
            remaining: 4990,
            limit: 5000,
            resetAt: "2099-01-01T00:00:00Z",
          },
        },
      }),
    }));
    const got = await transport.graphql({
      ...call(),
      query: "query Pulls { rateLimit { cost } }",
      repository: "o/r",
    });
    expect(got.ok).toBe(true);
    expect(records.at(-1)).toMatchObject({
      operation: "Pulls",
      unit: "points",
      cost: 3,
      estimated: false,
      repository: "o/r",
    });
    const missing = build(() => ({
      status: 200,
      body: JSON.stringify({
        errors: [{ type: "NOT_FOUND", message: "gone" }],
      }),
    }));
    const lost = await missing.transport.graphql({
      ...call(),
      query: 'query { repository(owner: "o", name: "r") { id } }',
    });
    expect(lost.ok ? null : lost.failure.code).toBe("not-found");
  });

  test("an Enterprise Server's API is asked at its own host, and a next link off it is not followed", async () => {
    const urls: string[] = [];
    const { transport } = build(() => ({ status: 200 }), {
      baseUrl: "https://ghe.example/api/v3",
      fetch: (url) => {
        urls.push(url);
        return Promise.resolve(
          new Response("[1]", {
            status: 200,
            headers: {
              link: '<https://elsewhere.example/x?page=2>; rel="next"',
            },
          }),
        );
      },
    });
    const got = await transport.pages({ ...call(), path: "repos/o/r/issues" });
    expect(got).toEqual({ ok: true, value: [1] });
    expect(urls).toEqual(["https://ghe.example/api/v3/repos/o/r/issues"]);
  });

  test("a full URL is taken only on the API's exact origin, port included", async () => {
    for (const path of [
      "https://api.github.com:8443/x",
      "https://github.com/x",
      "https://user:pw@api.github.com/x",
    ]) {
      const asked: RequestInit[] = [];
      const { transport } = build(() => ({ status: 200 }), {
        fetch: fakeFetch(() => ({ status: 200, body: "{}" }), asked),
      });
      const got = await transport.rest({ ...call(), path });
      expect(got.ok ? null : got.failure.code).toBe("invalid");
      expect(asked).toHaveLength(0);
    }
  });

  test("a mutation behind a comment on the fragment's line, or a subscription, is never sent again", async () => {
    for (const query of [
      'fragment F on Issue { id } # shared fragment\nmutation Close { closeIssue(input: {issueId: "I_1"}) { issue { id } } }',
      'query Q { a(b: "# mutation") { id } }\n#mutation\nsubscription S { x }',
      '# comment\rmutation Close { closeIssue(input: {issueId: "I_1"}) { issue { id } } }',
    ]) {
      const { transport, records } = build(() => ({ status: 502, body: "{}" }));
      const got = await transport.graphql({ ...call(), query });
      expect(got.ok ? null : got.failure.code).toBe("server-fault");
      expect(records).toHaveLength(1);
    }
  });

  test("a query whose string or comment says mutation is still a read", async () => {
    const { transport, records } = build(() => ({ status: 502, body: "{}" }));
    await transport.graphql({
      ...call(),
      query: 'query { a(b: "mutation") { id } } # mutation',
    });
    expect(records.length).toBeGreaterThan(1);
  });

  test("an answer whose body cannot be read still tells the budget its headers", async () => {
    let sent = 0;
    const { transport } = build(() => ({ status: 200 }), {
      fetch: () => {
        sent += 1;
        const response = new Response("x", {
          status: 200,
          headers: {
            "x-ratelimit-limit": "5000",
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(Math.floor(currentMs() / 1000) + 600),
            "x-ratelimit-resource": "core",
          },
        });
        Object.defineProperty(response, "text", {
          value: () => Promise.reject(new TypeError("connection reset")),
        });
        return Promise.resolve(response);
      },
    });
    const got = await transport.rest({ ...call(), path: "repos/o/r" });
    expect(got.ok).toBe(false);
    // The exhausted window the headers named holds the next request back.
    const next = await transport.rest({ ...call(), path: "repos/o/r" });
    expect(next.ok ? null : next.failure.code).toBe("rate-limited");
    expect(sent).toBe(1);
  });

  test("a token that never arrives is bounded by the deadline and handed the signal", async () => {
    const asked: RequestInit[] = [];
    let given: AbortSignal | undefined;
    const { transport, records } = build(() => ({ status: 200 }), {
      fetch: fakeFetch(() => ({ status: 200, body: "{}" }), asked),
      token: (signal) => {
        given = signal;
        return new Promise<never>(() => undefined);
      },
    });
    const got = await transport.rest({
      signal: new AbortController().signal,
      deadlineAt: currentMs() + 30,
      path: "repos/o/r",
    });
    expect(got.ok ? null : got.failure.code).toBe("unreachable");
    expect(given).toBeDefined();
    expect(asked).toHaveLength(0);
    expect(records[0]).toMatchObject({ requests: 0 });
  });

  test("a provider that aborts the call itself and never settles does not hang the call", async () => {
    const asked: RequestInit[] = [];
    const controller = new AbortController();
    const { transport } = build(() => ({ status: 200 }), {
      fetch: fakeFetch(() => ({ status: 200, body: "{}" }), asked),
      token: () => {
        controller.abort();
        return new Promise<never>(() => undefined);
      },
    });
    const got = await transport.rest({
      signal: controller.signal,
      deadlineAt: currentMs() + 10_000,
      path: "repos/o/r",
    });
    expect(got.ok ? null : got.failure.code).toBe("unreachable");
    expect(asked).toHaveLength(0);
  });

  test("a call that ends while its token is acquired sends nothing", async () => {
    const asked: RequestInit[] = [];
    const controller = new AbortController();
    const { transport } = build(() => ({ status: 200 }), {
      fetch: fakeFetch(() => ({ status: 200, body: "{}" }), asked),
      token: () => {
        controller.abort();
        return "late-token";
      },
    });
    const got = await transport.rest({
      signal: controller.signal,
      deadlineAt: currentMs() + 10_000,
      path: "repos/o/r",
    });
    expect(got.ok ? null : got.failure.code).toBe("unreachable");
    expect(asked).toHaveLength(0);
  });

  test("conditional reads of two endpoints keep two validators", async () => {
    const seen: (string | undefined)[] = [];
    const { transport } = build(() => ({ status: 200 }), {
      fetch: (url, init) => {
        seen.push(new Headers(init.headers).get("if-none-match") ?? undefined);
        return Promise.resolve(
          new Response(`"${url}"`, {
            status: 200,
            headers: { etag: `"${url}"` },
          }),
        );
      },
    });
    for (const path of ["repos/o/r/a", "repos/o/r/b", "repos/o/r/a"])
      await transport.rest({ ...call(), path, conditional: true });
    expect(seen).toEqual([undefined, undefined, `"${BASE}/repos/o/r/a"`]);
  });
});

describe("GraphQL cursor paging over fetch", () => {
  const request = {
    query: `query Issues($owner: String!, $endCursor: String) {
      repository(owner: $owner, name: "r") {
        issues(first: 1, after: $endCursor) {
          nodes { id }
          pageInfo { hasNextPage endCursor }
        }
      }
      rateLimit { cost }
    }`,
    variables: { owner: "o", endCursor: "start" },
    connectionPath: ["repository", "issues"],
  };

  function data(
    id: number,
    endCursor: string | null,
    hasNextPage = endCursor !== null,
  ) {
    return {
      repository: {
        issues: { nodes: [{ id }], pageInfo: { hasNextPage, endCursor } },
      },
      rateLimit: { cost: 2 },
    };
  }

  test("reads every page in order and admits and records each request", async () => {
    const pages = [data(1, "next"), data(2, "last"), data(3, "final", false)];
    const asked: RequestInit[] = [];
    const budget = budgetGovernorWith(memoryBudgetStore());
    let admissions = 0;
    const { transport, records } = build(() => ({ status: 200 }), {
      governor: {
        ...budget,
        admit(...args) {
          admissions += 1;
          return budget.admit(...args);
        },
      },
      fetch: fakeFetch(
        () => ({
          status: 200,
          body: JSON.stringify({ data: pages[asked.length - 1] }),
        }),
        asked,
      ),
    });

    expect(await transport.graphqlPages({ ...call(), ...request })).toEqual({
      ok: true,
      value: pages,
    });
    expect(asked.map((init) => JSON.parse(String(init.body)))).toEqual(
      ["start", "next", "last"].map((endCursor) => ({
        query: request.query,
        variables: { owner: "o", endCursor },
      })),
    );
    expect(request.variables.endCursor).toBe("start");
    expect(admissions).toBe(3);
    expect(records).toHaveLength(3);
    for (const record of records)
      expect(record).toMatchObject({
        operation: "Issues",
        window: "complexity",
        requests: 1,
        unit: "points",
        cost: 2,
        estimated: false,
        failure: null,
      });
  });

  test("fails at the page cap while the connection still has a next page", async () => {
    let sent = 0;
    const { transport, records } = build(() => {
      sent += 1;
      return {
        status: 200,
        body: JSON.stringify({ data: data(sent, String(sent)) }),
      };
    });
    const got = await transport.graphqlPages({ ...call(), ...request });
    expect(got.ok ? null : got.failure.code).toBe("too-costly");
    expect(sent).toBe(100);
    expect(records).toHaveLength(100);
  });

  test("keeps the original deadline between pages", async () => {
    let now = currentMs();
    const deadlineAt = now + 10_000;
    const { transport, records } = build(
      () => {
        now = deadlineAt;
        return { status: 200, body: JSON.stringify({ data: data(1, "next") }) };
      },
      { now: () => now },
    );
    const got = await transport.graphqlPages({
      ...call(),
      ...request,
      deadlineAt,
    });
    expect(got.ok ? null : got.failure.code).toBe("unreachable");
    expect(records.filter((record) => record.requests === 1)).toHaveLength(1);
  });

  test("fails if a next page has no usable new cursor", async () => {
    for (const cursor of [null, "", "start"]) {
      const { transport, records } = build(() => ({
        status: 200,
        body: JSON.stringify({ data: data(1, cursor, true) }),
      }));
      const got = await transport.graphqlPages({ ...call(), ...request });
      expect(got.ok ? null : got.failure.code).toBe("invalid");
      expect(records).toHaveLength(1);
    }
  });

  test("refuses a mutation before sending any page", async () => {
    const { transport, records } = build(() => ({ status: 200 }));
    const got = await transport.graphqlPages({
      ...call(),
      ...request,
      query:
        'mutation Close { closeIssue(input: {issueId: "I_1"}) { issue { id } } }',
    });
    expect(got.ok ? null : got.failure.code).toBe("invalid");
    expect(records).toHaveLength(0);
  });
});
