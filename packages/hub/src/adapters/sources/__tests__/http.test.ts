import {
  WORK_DIFF_BYTES,
  WORK_DIFF_FILES,
  WORK_DIFF_LINES,
} from "@jig/protocol/work-diff";
import { describe, expect, test } from "bun:test";
import {
  createHarness,
  TRACKER,
  unreachableExhausted,
} from "../../../core/__tests__/harness.ts";
import { startDeadline } from "../../../core/clock.ts";
import { governedCall } from "../../../core/governed-call.ts";
import { createGithubBudget } from "../github-budget.ts";
import { createGraphqlTransport, GRAPHQL_URL } from "../graphql-transport.ts";
import type { Fetch } from "../http.ts";
import { createRegistryApi } from "../registry-api.ts";

const NOW_S = 1_765_900_000;

function open(
  answer: () => Response | Promise<Response>,
  capacity = 100,
  onSleep?: () => Promise<void> | void,
  trackGithub = false,
) {
  const governed = createHarness({ capacity });
  const sent: { url: string; init: RequestInit }[] = [];
  const fetch: Fetch = async (url, init) => {
    sent.push({ url, init });
    return await answer();
  };
  const { clock, budget, store } = governed;
  let requests = 0;
  const http = {
    fetch,
    clock: {
      ...clock,
      sleep: async () => {
        await onSleep?.();
        return "elapsed" as const;
      },
    },
    budget,
    store,
    ...(trackGithub ? { githubBudget: createGithubBudget(clock.wallMs) } : {}),
    requestId: () => {
      requests += 1;
      return `request-${requests}`;
    },
  };
  const transport = (source: "github" | "linear", token = "example-token") =>
    createGraphqlTransport({
      ...http,
      source,
      key: TRACKER,
      token: () => token,
    });
  const ask = (source: "github" | "linear", token?: string) =>
    transport(source, token).send({
      destination: GRAPHQL_URL[source],
      operation: "Sample",
      query: "query Sample { viewer { login } }",
      variables: { number: 7 },
      deadline: startDeadline(clock, { allowancesMs: [10_000] }),
    });
  const { api, pullDiff } = createRegistryApi({
    ...http,
    governed,
    key: TRACKER,
    token: () => "example-token",
  });
  const probe = () =>
    transport("github").probe({
      deadline: startDeadline(clock, { allowancesMs: [10_000] }),
    });
  const diff = () =>
    pullDiff(
      { repositoryId: "123", prNumber: 7 },
      {
        signal: new AbortController().signal,
        deadlineAt: clock.wallMs() + 4_000,
      },
    );
  return { governed, sent, ask, api, clock, probe, diff };
}

const json = (body: unknown, status = 200, headers = {}) =>
  Response.json(body, { status, headers });
const errors = (...types: string[]) =>
  types.map((type) => ({ type, message: "private-marker" }));
const coded = (code: string) => [{ extensions: { code } }];

const invalid = { kind: "refused", code: "invalid-reply" };
const noAccess = { kind: "refused", code: "access-missing" };
const badToken = { ...noAccess, credentialRefused: true };
const down = (cause: string) => ({
  kind: "remote-failure",
  cause,
  exhausted: true,
});

describe("what an answer means to the governed call", () => {
  test.each([
    ["data", json({ data: {} }), { kind: "success", value: { data: {} } }],
    [
      "errors about a field",
      json({ data: { repository: null }, errors: errors("NOT_FOUND") }),
      { kind: "success" },
    ],
    ["no JSON", new Response("private-marker"), invalid],
    ["errors and no data", json({ errors: errors("OTHER") }), invalid],
    ["a bad token", json({}, 401), badToken],
    ["a forbidden query", json({}, 403), noAccess],
    ["a redirect", new Response(null, { status: 302 }), invalid],
    ["a fault", json({}, 502), down("server-fault")],
    [
      "a fault inside a success",
      json({ errors: errors("SERVICE_UNAVAILABLE") }),
      down("server-fault"),
    ],
    [
      "a spent quota with a wait",
      json({}, 429, { "retry-after": "60" }),
      { kind: "refused", code: "quota-wait", resetAtMs: (NOW_S + 60) * 1_000 },
    ],
    [
      "a spent quota answered as forbidden",
      json({}, 403, {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(NOW_S + 90),
      }),
      { kind: "refused", code: "quota-wait", resetAtMs: (NOW_S + 90) * 1_000 },
    ],
    [
      "a secondary limit with Retry-After despite primary quota remaining",
      json({ message: "You have exceeded a secondary rate limit." }, 403, {
        "retry-after": "75",
        "x-ratelimit-remaining": "10",
      }),
      { kind: "refused", code: "quota-wait", resetAtMs: (NOW_S + 75) * 1_000 },
    ],
    [
      "a secondary limit without Retry-After or an exhausted primary quota",
      json({ message: "You have exceeded a secondary rate limit." }, 403, {
        "x-ratelimit-remaining": "10",
        "x-ratelimit-reset": String(NOW_S + 900),
      }),
      { kind: "refused", code: "quota-wait", resetAtMs: (NOW_S + 60) * 1_000 },
    ],
    [
      "a secondary limit inside a success",
      json(
        { errors: [{ message: "You have exceeded a secondary rate limit." }] },
        200,
        { "retry-after": "75", "x-ratelimit-remaining": "10" },
      ),
      { kind: "refused", code: "quota-wait", resetAtMs: (NOW_S + 75) * 1_000 },
    ],
    [
      "a spent quota inside a success",
      json({ errors: errors("RATE_LIMITED") }),
      { kind: "refused", code: "quota-wait" },
    ],
  ])("GitHub: %s", async (_, response, expected) => {
    const { ask } = open(() => response.clone());
    const answer = await ask("github");
    expect(answer).toMatchObject(expected);
    if (answer.kind !== "success")
      expect(JSON.stringify(answer)).not.toContain("private-marker");
  });

  test.each([
    [
      "a spent quota in a refused request",
      json({ errors: coded("RATELIMITED") }, 400, {
        "x-ratelimit-requests-remaining": "0",
        "x-ratelimit-requests-reset": String((NOW_S + 30) * 1_000),
      }),
      { kind: "refused", code: "quota-wait", resetAtMs: (NOW_S + 2) * 1_000 },
    ],
    [
      "a spent complexity quota when request quota remains",
      json({ errors: coded("RATELIMITED") }, 400, {
        "x-ratelimit-requests-remaining": "1200",
        "x-ratelimit-requests-reset": String((NOW_S + 15) * 1_000),
        "x-ratelimit-complexity-remaining": "0",
        "x-ratelimit-complexity-reset": String((NOW_S + 90) * 1_000),
      }),
      { kind: "refused", code: "quota-wait", resetAtMs: (NOW_S + 2) * 1_000 },
    ],
    [
      "a complexity quota shorter than the query cost",
      json({ errors: coded("RATELIMITED") }, 400, {
        "x-complexity": "250",
        "x-ratelimit-requests-remaining": "1200",
        "x-ratelimit-requests-reset": String((NOW_S + 15) * 1_000),
        "x-ratelimit-complexity-remaining": "40",
        "x-ratelimit-complexity-reset": String((NOW_S + 120) * 1_000),
      }),
      { kind: "refused", code: "quota-wait", resetAtMs: (NOW_S + 2) * 1_000 },
    ],
    [
      "a negative complexity remaining balance on HTTP 429",
      json({ errors: coded("RATELIMITED") }, 429, {
        "x-ratelimit-complexity-remaining": "-40",
        "x-ratelimit-complexity-reset": String((NOW_S + 75) * 1_000),
      }),
      { kind: "refused", code: "quota-wait", resetAtMs: (NOW_S + 2) * 1_000 },
    ],
    [
      "a complexity reset without x-complexity or zero remaining",
      json({ errors: coded("RATELIMITED") }, 400, {
        "x-ratelimit-complexity-remaining": "50",
        "x-ratelimit-complexity-reset": String((NOW_S + 45) * 1_000),
      }),
      { kind: "refused", code: "quota-wait", resetAtMs: (NOW_S + 2) * 1_000 },
    ],
    [
      "a bad key",
      json({ errors: coded("AUTHENTICATION_ERROR") }, 400),
      noAccess,
    ],
  ])("Linear: %s", async (_, response, expected) => {
    expect(await open(() => response.clone()).ask("linear")).toEqual(
      expected as never,
    );
  });

  test("no answer at all is an outage, and its error is not repeated", async () => {
    const { ask, sent } = open(() => {
      throw new TypeError("private-marker at https://example.test");
    });
    expect(await ask("github")).toEqual(down("unreachable") as never);
    expect(sent).toHaveLength(2);
  });
});

test("a recovery check is one request, whatever it meets", async () => {
  const { probe, sent } = open(() => json({}, 503));
  expect(await probe()).toEqual({
    kind: "remote-failure",
    cause: "server-fault",
  });
  expect(sent).toHaveLength(1);
});

/** A body that goes on for ever, and how many bytes of it were taken. */
function endless() {
  const taken = { bytes: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      taken.bytes += 1024 * 1024;
      controller.enqueue(new Uint8Array(1024 * 1024).fill(32));
    },
    cancel() {
      taken.cancelled = true;
    },
  });
  return { taken, body };
}

test.each([
  ["a success", 200, 20, invalid],
  ["a refusal, which its status decides", 401, 2, badToken],
])(
  "the endless body of %s is not read to its end",
  async (_, status, mebibytes, expected) => {
    const { taken, body } = endless();
    const { ask } = open(() => new Response(body, { status }));
    expect(await ask("github")).toEqual(expected as never);
    expect(taken.cancelled).toBe(true);
    expect(taken.bytes).toBeLessThanOrEqual(mebibytes * 1024 * 1024);
  },
);

test("an outage is repeated once, and only while the budget allows it", async () => {
  let failures = 1;
  const flaky = () =>
    failures-- > 0 ? json({}, 503) : json({ data: { ok: true } });
  const { ask, sent } = open(flaky);
  expect(await ask("github")).toMatchObject({ kind: "success" });
  expect(sent).toHaveLength(2);

  failures = 1;
  const spent = open(flaky, 0);
  expect(await spent.ask("github")).toMatchObject({ exhausted: true });
  expect(spent.sent).toHaveLength(1);
});

test("an outage is not repeated once another call has opened the hold", async () => {
  let openHold: (() => Promise<void>) | undefined;
  const held = open(
    () => json({}, 503),
    100,
    async () => {
      await openHold?.();
    },
  );
  openHold = async () => {
    await governedCall(held.governed, {
      key: TRACKER,
      cost: 1,
      requestId: "concurrent-opener",
      deadline: startDeadline(held.clock, { allowancesMs: [10_000] }),
      send: async () => unreachableExhausted,
    });
  };
  const answer = await held.ask("github");
  expect(answer).toEqual({
    kind: "remote-failure",
    cause: "server-fault",
    exhausted: false,
  });
  expect(held.sent).toHaveLength(1);
  // Only the concurrent call that opened the hold spent a budget unit.
  expect(held.governed.budget.charged()).toBe(1);
});

test("a repeat whose hold opens while reserving refunds the budget and sends nothing", async () => {
  const governed = createHarness({ capacity: 100 });
  const sent: string[] = [];
  let opened = false;
  const transport = createGraphqlTransport({
    source: "github",
    key: TRACKER,
    token: () => "example-token",
    fetch: async (url) => {
      sent.push(url);
      return json({}, 503);
    },
    clock: { ...governed.clock, sleep: () => Promise.resolve("elapsed") },
    store: governed.store,
    requestId: () => "retry-request",
    budget: {
      ...governed.budget,
      async reserve(request, signal) {
        const reserved = await governed.budget.reserve(request, signal);
        if (!opened) {
          opened = true;
          await governedCall(governed, {
            key: TRACKER,
            cost: 1,
            requestId: "opener-during-reserve",
            deadline: startDeadline(governed.clock, {
              allowancesMs: [10_000],
            }),
            send: async () => unreachableExhausted,
          });
        }
        return reserved;
      },
    },
  });
  const answer = await transport.send({
    destination: GRAPHQL_URL.github,
    operation: "Sample",
    query: "query Sample { viewer { login } }",
    variables: {},
    deadline: startDeadline(governed.clock, { allowancesMs: [10_000] }),
  });
  expect(answer).toEqual({
    kind: "remote-failure",
    cause: "server-fault",
    exhausted: false,
  });
  expect(sent).toHaveLength(1);
  // The retry's reservation was refunded; only the opener spent one unit.
  expect(governed.budget.charged()).toBe(1);
});

test("an unavailable breaker store stops the repeat without hiding exhaustion", async () => {
  const governed = createHarness({ capacity: 100 });
  const sent: string[] = [];
  const transport = createGraphqlTransport({
    source: "github",
    key: TRACKER,
    token: () => "example-token",
    fetch: async (url) => {
      sent.push(url);
      return json({}, 503);
    },
    clock: { ...governed.clock, sleep: () => Promise.resolve("elapsed") },
    budget: governed.budget,
    requestId: () => "retry-request",
    store: {
      ...governed.store,
      read: async () => ({
        ok: false,
        failure: { code: "store-unavailable" },
      }),
    },
  });
  const answer = await transport.send({
    destination: GRAPHQL_URL.github,
    operation: "Sample",
    query: "query Sample { viewer { login } }",
    variables: {},
    deadline: startDeadline(governed.clock, { allowancesMs: [10_000] }),
  });
  expect(answer).toEqual({
    kind: "remote-failure",
    cause: "server-fault",
    exhausted: true,
  });
  expect(sent).toHaveLength(1);
  expect(governed.budget.charged()).toBe(0);
});

test("a request follows no redirect, checks certificates and names no user", async () => {
  const { ask, sent } = open(() => json({ data: {} }));
  await ask("github");
  await ask("linear", "lin_api_example");
  await ask("linear", "example-oauth");
  expect(sent[0]?.url).toBe("https://api.github.com/graphql");
  expect(sent[0]?.init).toMatchObject({
    method: "POST",
    redirect: "manual",
    tls: { rejectUnauthorized: true },
    headers: {
      Authorization: "Bearer example-token",
      "User-Agent": "jig-hub",
    },
  });
  expect(sent.slice(1).map(({ init }) => init.headers)).toMatchObject([
    { Authorization: "lin_api_example" },
    { Authorization: "Bearer example-oauth" },
  ]);
});

describe("the registry", () => {
  const bounds = (nowMs: number) => ({
    signal: new AbortController().signal,
    deadlineAt: nowMs + 5_000,
  });

  test("is only read, whatever the token may do", async () => {
    const { api, sent, clock } = open(() => json({ data: {} }));
    const limits = bounds(clock.wallMs());
    for (const answer of [
      await api.graphql({
        query: "mutation Move { updateRefs }",
        variables: {},
        ...limits,
      }),
      await api.rest({ method: "POST", path: "repos/a/b", ...limits }),
      await api.rest({ path: "repos/a/b", body: {}, ...limits }),
    ])
      expect(answer.ok).toBe(false);
    expect(sent).toEqual([]);
  });

  test("gives every page of a list, and none of one that goes on elsewhere", async () => {
    const link = (url: string) => ({ link: `<${url}>; rel="next"` });
    const second = "https://api.github.com/repositories/1/x?page=2";
    const list = async (last: Response) => {
      const pages = [json([1], 200, link(second)), last];
      const { api, sent, clock } = open(() => pages.shift() ?? json([3]));
      const listed = await api.pages({
        path: "repos/a/b/x",
        ...bounds(clock.wallMs()),
      });
      return { listed, sent };
    };
    const { listed, sent } = await list(
      json([2], 200, {
        link: '<https://api.github.com/repositories/1/x?page=1>; rel="prev"',
      }),
    );
    expect(listed).toEqual({ ok: true, value: [1, 2] });
    const elsewhere = await list(
      json([2], 200, link("https://elsewhere.example/x?page=3")),
    );
    expect(elsewhere.listed.ok).toBe(false);
    expect(elsewhere.sent).toHaveLength(2);
    expect(sent.map(({ url }) => url)).toEqual([
      "https://api.github.com/repos/a/b/x",
      "https://api.github.com/repositories/1/x?page=2",
    ]);
  });

  test("says a spent budget apart from a missing object", async () => {
    const missing = open(() =>
      json({ data: { repository: null }, errors: errors("NOT_FOUND") }),
    );
    const query = { query: "query Read { x }", variables: {} };
    expect(
      await missing.api.graphql({
        ...query,
        ...bounds(missing.clock.wallMs()),
      }),
    ).toMatchObject({ ok: false, failure: { code: "not-found" } });
    const spent = open(() => json({}), 0);
    expect(
      await spent.api.graphql({ ...query, ...bounds(spent.clock.wallMs()) }),
    ).toMatchObject({ ok: false, failure: { code: "rate-limited" } });
    expect(spent.sent).toEqual([]);
  });
});

test("a secondary wait holds both APIs and does not charge prevented calls", async () => {
  const { ask, api, sent, clock, governed } = open(
    () =>
      json({ message: "You have exceeded a secondary rate limit." }, 403, {
        "retry-after": "75",
        "x-ratelimit-remaining": "10",
      }),
    1,
    undefined,
    true,
  );
  expect(await ask("github")).toMatchObject({
    kind: "refused",
    code: "quota-wait",
    resetAtMs: (NOW_S + 75) * 1_000,
  });
  const path = "repos/example/sample/pulls/1";
  const rest = () =>
    api.rest({
      path,
      signal: new AbortController().signal,
      deadlineAt: clock.wallMs() + 10_000,
    });
  expect(await rest()).toMatchObject({
    ok: false,
    failure: { code: "rate-limited" },
  });
  expect(sent).toHaveLength(1);
  expect(governed.budget.charged()).toBe(0);
  await clock.advance(75_000);
  await rest();
  expect(sent).toHaveLength(2);
});

describe("how long the Hub holds its Linear reads", () => {
  /** The hold after `readers` at once met a refusal, twice in a row. */
  async function holds(retryAfter: string | undefined, readers = 1) {
    const governed = createHarness({ capacity: 100 });
    const { clock, budget, store } = governed;
    let passedMs = 0;
    const wallMs = () => clock.wallMs() + passedMs;
    const { send, quotaResetAtMs } = createGraphqlTransport({
      fetch: async () =>
        json({}, 429, retryAfter ? { "retry-after": retryAfter } : {}),
      clock: { ...clock, wallMs },
      budget,
      store,
      requestId: () => crypto.randomUUID(),
      source: "linear",
      key: TRACKER,
      token: () => "example-token",
    });
    const refused = async () => {
      await Promise.all(
        Array.from({ length: readers }, () =>
          send({
            destination: GRAPHQL_URL.linear,
            operation: "Sample",
            query: "query Sample { viewer { id } }",
            variables: {},
            deadline: startDeadline(clock, { allowancesMs: [10_000] }),
          }),
        ),
      );
      return (quotaResetAtMs() ?? wallMs()) - wallMs();
    };
    const first = await refused();
    passedMs += first;
    return [first, await refused()];
  }

  test.each([
    ["30", 1, [30_000, 30_000]],
    // Without a wait that can be used, each refusal doubles a short one.
    [undefined, 1, [2_000, 4_000]],
    ["0", 1, [2_000, 4_000]],
    ["-5", 1, [2_000, 4_000]],
    ["Wed, 21 Oct 2037 07:28:00 GMT", 1, [2_000, 4_000]],
    // No answer stops the reads for longer than the quota's own hour.
    ["99999999", 1, [3_600_000, 3_600_000]],
    [undefined, 8, [2_000, 4_000]],
  ])("Retry-After %p, %i readers at once", async (after, readers, expected) => {
    expect(await holds(after, readers)).toEqual(expected);
  });
});

const diffResponse = (body: string | ReadableStream<Uint8Array>) =>
  new Response(body, {
    headers: { "content-type": "application/vnd.github.diff; charset=utf-8" },
  });

test("pull diff reads GitHub by stable repository ID and preserves names and signs", async () => {
  const { sent, diff } = open(() =>
    diffResponse(
      [
        "diff --git a/old b/new",
        'rename from "old\\tname.ts"',
        'rename to "new \\303\\251.ts"',
        "@@ -1 +1 @@",
        "-previous",
        "+<em>literal</em>",
        "diff --git a/assets/old b/file.png b/assets/old b/file.png",
        "Binary files a/assets/old b/file.png and b/assets/old b/file.png differ",
        "",
      ].join("\n"),
    ),
  );
  expect(await diff()).toEqual({
    files: [
      {
        path: "new é.ts",
        oldPath: "old\tname.ts",
        binary: false,
        hunk: "@@ -1 +1 @@\n-previous\n+<em>literal</em>",
      },
      { path: "assets/old b/file.png", binary: true },
    ],
    truncated: false,
  });
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({
    url: "https://api.github.com/repositories/123/pulls/7",
    init: {
      method: "GET",
      redirect: "manual",
      headers: {
        Accept: "application/vnd.github.diff",
      },
    },
  });
});

test("pull diff keeps Unicode line separators inside the changed text", async () => {
  const hunk = "@@ -0,0 +1 @@\n+before\u2028diff --git a/example b/example";
  const { diff } = open(() => diffResponse(`diff --git a/a b/a\n${hunk}\n`));
  expect(await diff()).toEqual({
    files: [{ path: "a", binary: false, hunk }],
    truncated: false,
  });
});

test("pull diff bounds bytes, file count, and hunk lines separately", async () => {
  const first = "diff --git a/a b/a\n@@ -0,0 +1 @@\n+first\n";
  const cases = [
    {
      content: `${first}+${"h".repeat(WORK_DIFF_BYTES)}`,
      files: 1,
      firstLines: 2,
    },
    {
      content:
        first +
        Array.from(
          { length: WORK_DIFF_FILES },
          (_, index) =>
            `diff --git a/file${index} b/file${index}\nnew file mode 100644\n`,
        ).join(""),
      files: WORK_DIFF_FILES,
      firstLines: 2,
    },
    {
      content: first + "+line\n".repeat(WORK_DIFF_LINES),
      files: 1,
      firstLines: WORK_DIFF_LINES,
    },
  ];
  for (const { content, files, firstLines } of cases) {
    const { diff } = open(() => diffResponse(content));
    const reply = await diff();
    expect(reply?.truncated).toBe(true);
    expect(reply?.files).toHaveLength(files);
    expect(reply?.files?.[0]?.hunk?.split("\n")).toHaveLength(firstLines);
  }
  let cancelled = false;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(first));
    },
    pull(controller) {
      controller.enqueue(new Uint8Array(WORK_DIFF_BYTES));
    },
    cancel() {
      cancelled = true;
    },
  });
  const { diff } = open(() => diffResponse(stream));
  expect((await diff())?.truncated).toBe(true);
  expect(cancelled).toBe(true);
});

test("a diff redirect or ordinary API response leaves the preview unavailable", async () => {
  for (const answer of [
    () =>
      new Response(null, {
        status: 301,
        headers: { location: "https://other.invalid/diff" },
      }),
    () => json({ message: "content is unavailable" }),
    () => json({}, 502),
  ]) {
    const { diff, sent } = open(answer);
    expect(await diff()).toBeUndefined();
    expect(sent).toHaveLength(1);
  }
});
