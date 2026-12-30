// Scope: the dispatcher's Jira client against the writable stand-in and against
// a server that gives every kind of answer: what counts as done, refused,
// limited or unknown, that a write is sent once, that a list says when it is
// not whole, and that the token shows nowhere.
import { afterEach, expect, spyOn, test } from "bun:test";
import { createServer } from "node:net";
import {
  rateRefusal,
  throttledRefusal,
} from "../../packages/dispatcher/src/effects/rate-refusal.ts";
import { ProgramFailed } from "../../packages/dispatcher/src/host/process.ts";
import { jiraClient } from "../../packages/dispatcher/src/publisher/jira.ts";
import { JiraRefused } from "../../packages/dispatcher/src/publisher/jira-rest.ts";
import {
  JiraRateLimited,
  RateLimited,
  Unanswered,
} from "../../packages/dispatcher/src/publisher/problem.ts";
import { tokenUse } from "../../packages/dispatcher/src/publisher/settings.ts";
import * as F from "./hub-jira-fixture.ts";
import { DEFAULT_ACTOR } from "./hub-jira-rules.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { publisherScratch } from "./publisher-fixture.ts";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const T0 = 1_766_000_000_000;
const TOKEN = F.JIRA_TOKEN;
const ISSUE = "20001";
const US = DEFAULT_ACTOR.accountId;
const APP = {
  accountId: "rule-1",
  displayName: "A rule",
  accountType: "app",
  active: true,
} as const;
type Client = ReturnType<typeof jiraClient>;

const clientAt = (url: string, token = () => TOKEN) =>
  jiraClient(
    { base: `${url.replace(/\/$/, "")}/ex/jira/${F.CLOUD_ID}`, accountId: US },
    token,
  );

function standIn(options: { pageSize?: number } = {}) {
  const jira = F.startStandInJira({ writable: true, ...options });
  let now = T0;
  jira.state.nowMs = () => now;
  jira.put(F.jiraIssue(1, T0));
  return {
    jira,
    client: clientAt(jira.url),
    tick: (ms: number) => {
      now += ms;
    },
    /** Somebody renames the issue `times` times. */
    edit(times: number) {
      for (let one = 0; one < times; one += 1) {
        now += 1_000;
        jira.change(ISSUE, { summary: `Name ${now}` });
      }
    },
    [Symbol.asyncDispose]: () => jira[Symbol.asyncDispose](),
  };
}

/** A server that gives one scripted answer, and what it was asked. */
function answering(answer: (request: Request) => Response | Promise<Response>) {
  const asked: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      asked.push(request.method);
      return answer(request);
    },
  });
  return {
    asked,
    url: server.url.href,
    client: clientAt(server.url.href),
    [Symbol.asyncDispose]: () => server.stop(true),
  };
}

const said = (
  status: number,
  body: ConstructorParameters<typeof Response>[0] = null,
  headers = {},
) => new Response(body, { status, headers });

const WRITES: Readonly<
  Record<string, [done: number, (client: Client) => Promise<unknown>]>
> = {
  assign: [204, (client) => client.assign(ISSUE, US)],
  transition: [204, (client) => client.transition(ISSUE, "21")],
  addComment: [201, (client) => client.addComment(ISSUE, "Hello")],
  deleteComment: [204, (client) => client.deleteComment(ISSUE, "10001")],
};
const READS: Readonly<Record<string, (client: Client) => Promise<unknown>>> = {
  checkAccount: (client) => client.checkAccount(),
  readIssue: (client) => client.readIssue(F.PROJECT_ID, ISSUE),
  transitions: (client) => client.transitions(ISSUE),
  history: (client) => client.history(ISSUE),
  comments: (client) => client.comments(ISSUE),
};
const writes = Object.entries(WRITES);
const reads = Object.entries(READS);

/** What a call threw; every one is searched for the token below. */
const thrown: unknown[] = [];
async function failure(call: Promise<unknown>): Promise<unknown> {
  try {
    await call;
  } catch (error) {
    thrown.push(error);
    return error;
  }
  throw new HubFixtureError("the call did not fail");
}
const shown = (value: unknown): string =>
  [
    Bun.inspect(value, { depth: 20 }),
    JSON.stringify(value),
    ...(value instanceof Error
      ? [value.stack, String(value), Bun.inspect(value.cause)]
      : []),
  ].join("\n");
afterEach(() => {
  for (const error of thrown.splice(0)) {
    expect(shown(error)).not.toContain(TOKEN);
    expect(shown(error)).not.toContain("127.0.0.1");
  }
});

/** Every deadline that is asked for, shortened to `ms`. */
function shortDeadlines(ms: number) {
  const real = AbortSignal.timeout.bind(AbortSignal);
  const asked: number[] = [];
  const spy = spyOn(AbortSignal, "timeout").mockImplementation((given) => {
    asked.push(given);
    return real(ms);
  });
  return { asked, [Symbol.dispose]: () => spy.mockRestore() };
}

test("a claim's reads and writes, each once, and every body is JSON", async () => {
  await using on = standIn();
  const { client, jira, tick } = on;
  await client.checkAccount();
  expect(await client.readIssue(F.PROJECT_ID, ISSUE)).toEqual({
    id: ISSUE,
    key: "PROJ-1",
    summary: "Issue 1",
    statusId: "1",
    statusName: "To Do",
    statusCategory: "new",
    assigneeId: null,
    labels: [F.jiraConfig("").pickupLabel],
    updatedAtMs: T0,
  });
  expect(await client.transitions(ISSUE)).toEqual([
    {
      id: "21",
      name: "Start Progress",
      toStatusId: "3",
      toStatusName: "In Progress",
      toStatusCategory: "indeterminate",
      fields: [],
    },
  ]);
  tick(1_000);
  expect(await client.assign(ISSUE, US)).toEqual({ applied: true });
  tick(1_000);
  expect(await client.transition(ISSUE, "21")).toEqual({ applied: true });
  tick(1_000);
  const comment = await client.addComment(ISSUE, "Taken.\n\nLease a-1 <b>");
  expect(comment).toEqual({ commentId: "10001", createdAtMs: T0 + 3_000 });
  expect(await client.readIssue(F.PROJECT_ID, ISSUE)).toMatchObject({
    statusId: "3",
    statusCategory: "indeterminate",
    assigneeId: US,
    updatedAtMs: T0 + 3_000,
  });
  const author = { accountId: US, accountType: "atlassian" };
  expect(await client.history(ISSUE)).toEqual({
    complete: true,
    entries: [
      {
        id: "30001",
        createdAtMs: T0 + 1_000,
        author,
        items: [{ fieldId: "assignee", from: null, to: US }],
      },
      {
        id: "30002",
        createdAtMs: T0 + 2_000,
        author,
        items: [{ fieldId: "status", from: "1", fromText: "To Do", to: "3" }],
      },
    ],
  });
  expect(await client.comments(ISSUE)).toEqual({
    complete: true,
    entries: [
      {
        id: "10001",
        author,
        createdAtMs: T0 + 3_000,
        updatedAtMs: T0 + 3_000,
        text: "Taken.\n\nLease a-1 <b>",
      },
    ],
  });
  // What a transition asks for is named, for the refusal of a claim.
  expect(await client.transitions(ISSUE)).toMatchObject([
    { id: "11", fields: [] },
    {
      id: "31",
      fields: [
        {
          fieldId: "resolution",
          name: "Resolution",
          required: true,
          hasDefault: false,
        },
      ],
    },
  ]);
  expect(await client.deleteComment(ISSUE, "10001")).toEqual({ applied: true });
  expect(await client.assign(ISSUE, null)).toEqual({ applied: true });
  expect((await client.comments(ISSUE)).entries).toEqual([]);
  expect((await client.readIssue(F.PROJECT_ID, ISSUE)).assigneeId).toBeNull();
  const sent = jira.requests.filter(({ method }) => method !== "GET");
  expect(sent.map(({ method, contentType }) => [method, contentType])).toEqual([
    ["PUT", "application/json"],
    ["POST", "application/json"],
    ["POST", "application/json"],
    ["DELETE", null],
    ["PUT", "application/json"],
  ]);
  expect(new Set(jira.requests.map((one) => one.authorization))).toEqual(
    new Set([`Bearer ${TOKEN}`]),
  );
});

test.each(writes)(
  "%s: Jira's definite no is a refusal in its own words",
  async (_, [, write]) => {
    for (const status of [400, 401, 403, 404, 409, 413, 415, 422]) {
      await using jira = answering(() =>
        Response.json(
          { errorMessages: ["Not\nyou."], errors: { assignee: "Is gone." } },
          { status },
        ),
      );
      expect(await write(jira.client)).toEqual({
        refused: {
          status,
          reason: `Jira answered ${status}: Not you.; assignee: Is gone.`,
          ...(status === 401 ? { signInEnded: true } : {}),
        },
      });
      expect(jira.asked).toHaveLength(1);
    }
  },
);

test.each(writes)(
  "%s: any other answer is unknown, and nothing is sent again",
  async (_, [done, write]) => {
    const others = [200, 201, 202, 204, 205, 302, 307, 408, 410, 418, 500, 502];
    for (const status of [...others, 503, 504].filter((one) => one !== done)) {
      await using jira = answering(() => said(status));
      const error = await failure(write(jira.client));
      expect(error).toBeInstanceOf(Unanswered);
      expect(error).not.toBeInstanceOf(RateLimited);
      expect((error as Error).message).toBe(`Jira answered ${status}`);
      expect(jira.asked).toHaveLength(1);
    }
  },
);

test.each(reads)("%s: refusals, faults and nonsense", async (_, read) => {
  for (const status of [400, 401, 403, 404]) {
    await using jira = answering(() =>
      Response.json({ message: "scope does not match" }, { status }),
    );
    const error = await failure(read(jira.client));
    expect(error).toBeInstanceOf(JiraRefused);
    expect((error as JiraRefused).refusal).toEqual({
      status,
      reason: `Jira answered ${status}: scope does not match`,
      ...(status === 401 ? { signInEnded: true } : {}),
    });
    expect(jira.asked).toHaveLength(1);
  }
  const answers = [
    () => said(204),
    () => said(302),
    () => said(500),
    () => said(200, "<html>"),
    () => said(200, "[]"),
    () => said(200, "{}"),
  ];
  for (const answer of answers) {
    await using jira = answering(answer);
    expect(await failure(read(jira.client))).toBeInstanceOf(Unanswered);
    expect(jira.asked).toHaveLength(1);
  }
});

test.each([
  ...writes.map(([name, [, call]]) => [name, call] as const),
  ...reads,
])(
  "%s: a spent quota applied nothing, and the ledger knows it",
  async (_, call) => {
    const cases: [number, Record<string, string>, number | undefined][] = [
      [429, { "Retry-After": "7" }, 7_000],
      [429, {}, undefined],
      [429, { "Retry-After": "soon" }, undefined],
      [429, { "Retry-After": "1e300" }, undefined],
      [403, { "Retry-After": "30" }, 30_000],
      [403, { "X-RateLimit-Remaining": "0" }, undefined],
    ];
    for (const [status, headers, wait] of cases) {
      await using jira = answering(() => said(status, "{", headers));
      const error = await failure(call(jira.client));
      expect(error).toBeInstanceOf(JiraRateLimited);
      expect(error).toMatchObject({ httpStatus: status, retryAfterMs: wait });
      expect(jira.asked).toHaveLength(1);
      const proof = throttledRefusal(error, "tracker.write", T0);
      expect(proof).toEqual({
        kind: "tracker-http-rejected",
        httpStatus: status,
        refusedAtMs: T0,
        reason: "Jira rate limit",
      });
      expect(rateRefusal(proof ?? null)).toBe(true);
    }
    // A missing right is a refusal, whatever its words say of a limit.
    const reason = "Jira answered 403: Jira rate limit";
    const kind = "tracker-http-rejected";
    expect(rateRefusal({ kind, httpStatus: 403, reason })).toBe(false);
  },
);

test("a write that landed without an answer is unknown, and is sent once", async () => {
  await using on = standIn();
  const { client, jira } = on;
  jira.state.afterWrite = () => "kill";
  for (const write of [
    () => client.assign(ISSUE, US),
    () => client.transition(ISSUE, "21"),
    () => client.addComment(ISSUE, "Hello"),
  ])
    expect(await failure(write())).toBeInstanceOf(Unanswered);
  expect(jira.requests.map(({ method }) => method)).toEqual([
    "PUT",
    "POST",
    "POST",
  ]);
  jira.state.afterWrite = undefined;
  // Only the issue shows that all three happened.
  expect(await client.readIssue(F.PROJECT_ID, ISSUE)).toMatchObject({
    assigneeId: US,
    statusId: "3",
  });
  expect((await client.comments(ISSUE)).entries).toHaveLength(1);
});

test.each(writes)(
  "%s: a connection that a read left open is no reason to send twice",
  async (_, [, write]) => {
    // Bun sends a PUT or a DELETE again when a used connection closes on it.
    const me = JSON.stringify({ accountId: US });
    const asked: string[] = [];
    const server = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.on("data", (data) => {
        const method = /^(GET|PUT|POST|DELETE) /.exec(String(data))?.[1];
        if (method) asked.push(method);
        if (method === "GET")
          socket.write(
            `HTTP/1.1 200 OK\r\nContent-Length: ${me.length}\r\n\r\n${me}`,
          );
        else socket.destroy();
      });
    });
    const { promise, resolve } = Promise.withResolvers<void>();
    server.listen(0, "127.0.0.1", resolve);
    await promise;
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new HubFixtureError("no port");
    const client = clientAt(`http://127.0.0.1:${address.port}`);
    try {
      await client.checkAccount();
      expect(await failure(write(client))).toBeInstanceOf(Unanswered);
      expect(asked).toHaveLength(2);
    } finally {
      server.close();
    }
  },
);

test("every call has a deadline, also while the body is under way", async () => {
  using deadlines = shortDeadlines(60);
  const silent = () => new Promise<Response>(() => undefined);
  const stalled = (status: number) => () =>
    said(status, new ReadableStream({ start: (c) => c.enqueue("{") }));
  const calls = [...writes.map(([name, [, call]]) => [name, call] as const)];
  for (const [name, call] of [...calls, ...reads]) {
    await using jira = answering(silent);
    deadlines.asked.length = 0;
    expect(await failure(call(jira.client))).toBeInstanceOf(Unanswered);
    const isList = name === "history" || name === "comments";
    expect(deadlines.asked).toEqual(isList ? [60_000, 20_000] : [20_000]);
    expect(jira.asked).toHaveLength(1);
  }
  await using half = answering(stalled(201));
  expect(await failure(half.client.addComment(ISSUE, "x"))).toBeInstanceOf(
    Unanswered,
  );
  // The status alone proves a refusal.
  await using refused = answering(stalled(400));
  expect(await refused.client.transition(ISSUE, "21")).toEqual({
    refused: { status: 400, reason: "Jira answered 400" },
  });
});

test("a new comment that Jira does not name is unknown", async () => {
  const created = "2026-12-29T15:00:00.000+0100";
  for (const body of [
    "",
    "<html>",
    "{}",
    '{"id":"10001"}',
    `{"id":7,"created":"${created}"}`,
  ]) {
    await using jira = answering(() => said(201, body));
    expect(await failure(jira.client.addComment(ISSUE, "x"))).toBeInstanceOf(
      Unanswered,
    );
  }
  await using jira = answering(() =>
    Response.json({ id: "5", created }, { status: 201 }),
  );
  expect(await jira.client.addComment(ISSUE, "x")).toEqual({
    commentId: "5",
    createdAtMs: Date.UTC(2026, 11, 29, 14),
  });
});

test("Jira's words are short, on one line, and never repeat the token", async () => {
  const long = `Bearer ${TOKEN} \u0007\u202e${"é ".repeat(400)}`;
  await using jira = answering((request) =>
    Response.json(
      { errorMessages: [long, 7], errors: { x: TOKEN, y: {} } },
      { status: request.method === "GET" ? 404 : 400 },
    ),
  );
  const answer = await jira.client.assign(ISSUE, US);
  expect(shown(answer)).not.toContain(TOKEN);
  const { reason } = (answer as { refused: { reason: string } }).refused;
  expect(reason).toStartWith("Jira answered 400: Bearer [token] é é");
  expect(reason.length).toBeLessThanOrEqual(256);
  expect(reason).not.toMatch(/[\p{Cc}\p{Cf}]/u);
  const logs = (["log", "info", "warn", "error", "debug"] as const).map(
    (name) => spyOn(console, name).mockImplementation(() => undefined),
  );
  await failure(jira.client.checkAccount());
  const lines = logs.flatMap((log) => log.mock.calls);
  for (const log of logs) log.mockRestore();
  expect(lines).toEqual([]);
});

test("a redirect gets neither a second request nor the token", async () => {
  await using elsewhere = answering(() => said(200, "{}"));
  for (const status of [301, 302, 303, 307, 308]) {
    await using jira = answering(() =>
      said(status, null, { Location: elsewhere.url }),
    );
    for (const [, [, write]] of writes)
      expect(await failure(write(jira.client))).toBeInstanceOf(Unanswered);
    for (const [, read] of reads)
      expect(await failure(read(jira.client))).toBeInstanceOf(Unanswered);
  }
  expect(elsewhere.asked).toEqual([]);
});

test("a stop before a write sends nothing; one during it waits for the answer", async () => {
  const stop = new AbortController();
  await using jira = answering(async () => {
    stop.abort();
    await Bun.sleep(20);
    return said(204);
  });
  expect(await jira.client.assign(ISSUE, US, stop.signal)).toEqual({
    applied: true,
  });
  expect(
    await failure(jira.client.assign(ISSUE, US, stop.signal)),
  ).toBeInstanceOf(ProgramFailed);
  expect(jira.asked).toHaveLength(1);
});

test("what is no Jira ID is never sent", async () => {
  await using jira = answering(() => said(204));
  const { client } = jira;
  for (const id of ["PROJ-1", "", "1/../2", "0", "1?x=y"]) {
    expect(
      await failure((async () => client.transition(id, "21"))()),
    ).toBeInstanceOf(ProgramFailed);
    expect(
      await failure((async () => client.deleteComment(ISSUE, id))()),
    ).toBeInstanceOf(ProgramFailed);
    expect(await failure((async () => client.history(id))())).toBeInstanceOf(
      ProgramFailed,
    );
    expect(await failure(client.readIssue(F.PROJECT_ID, id))).toBeInstanceOf(
      ProgramFailed,
    );
  }
  // Jira would give the issue to the project's default assignee.
  for (const account of ["-1", ""])
    expect(await failure(client.assign(ISSUE, account))).toBeInstanceOf(
      ProgramFailed,
    );
  expect(jira.asked).toEqual([]);
});

test("the token has to act as the configured account", async () => {
  await using jira = answering(() => Response.json({ accountId: "person-1" }));
  const error = await failure(jira.client.checkAccount());
  expect(error).toBeInstanceOf(ProgramFailed);
  expect(String(error)).toContain("belongs to another account");
});

test("the token file is read for each request, and one that is gone sends nothing", async () => {
  await using host = publisherScratch();
  const file = join(host.root, "jira-token");
  const write = (text: string) => writeFileSync(file, text, { mode: 0o600 });
  await using on = standIn();
  const { jira } = on;
  const client = clientAt(jira.url, tokenUse.of(file));
  const ended = {
    refused: {
      reason: expect.stringContaining("There is no usable Jira token"),
      signInEnded: true as const,
    },
  };
  expect(await client.assign(ISSUE, US)).toMatchObject(ended);
  write(`${TOKEN}\n2020-01-01T00:00:00Z\n`);
  expect(await client.assign(ISSUE, US)).toMatchObject(ended);
  write(`${TOKEN}\n`);
  chmodSync(file, 0o644);
  expect(await client.assign(ISSUE, US)).toMatchObject(ended);
  const error = await failure(client.checkAccount());
  expect((error as JiraRefused).refusal.signInEnded).toBe(true);
  expect(jira.requests).toEqual([]);
  chmodSync(file, 0o600);
  await client.checkAccount();
  jira.state.token = "example-jira-access-token-002";
  expect(await client.assign(ISSUE, US)).toMatchObject({
    refused: { status: 401, signInEnded: true },
  });
  write("example-jira-access-token-002\n");
  expect(await client.assign(ISSUE, US)).toEqual({ applied: true });
  rmSync(file);
  expect(await client.assign(ISSUE, null)).toMatchObject(ended);
});

const idsOf = ({ entries }: { entries: readonly { id: string }[] }) =>
  entries.map(({ id }) => Number(id));
const upTo = (count: number) =>
  Array.from({ length: count }, (_, at) => 30_001 + at);

test("three pages of history are read to the last, the oldest first", async () => {
  await using on = standIn();
  on.edit(205);
  const read = await on.client.history(ISSUE);
  expect(read.complete).toBe(true);
  expect(idsOf(read)).toEqual(upTo(205));
  expect(on.jira.requests.map(({ query }) => query)).toEqual(
    ["0", "99", "198"].map((startAt) => ({ startAt, maxResults: "100" })),
  );
  for (let one = 0; one < 5; one += 1) await on.client.addComment(ISSUE, "x");
  await using small = standIn({ pageSize: 2 });
  for (let one = 0; one < 5; one += 1)
    await small.client.addComment(ISSUE, "x");
  small.edit(5);
  small.jira.requests.length = 0;
  expect((await small.client.comments(ISSUE)).entries).toHaveLength(5);
  expect((await small.client.comments(ISSUE)).complete).toBe(true);
  expect(
    small.jira.requests.every((one) => one.query.orderBy === "created"),
  ).toBe(true);
  expect(idsOf(await small.client.history(ISSUE))).toEqual(upTo(5));
});

test("a page that is missing leaves the history incomplete, and the first one is an error", async () => {
  await using on = standIn();
  on.edit(205);
  const at = (startAt: string, answer: () => Response) => {
    on.jira.state.override = ({ query }) =>
      query.startAt === startAt ? answer() : undefined;
  };
  const none = { startAt: 99, total: 205, isLast: false };
  const last = { id: "30100" };
  const others = Array.from({ length: 104 }, (_, id) => ({ id: `x${id}` }));
  // The right number of entries each, from another place than the one asked
  // for, with one that was there before, or after another one.
  const rest = [last, { id: "x" }, ...others];
  const twice = [last, { id: "30001" }, ...others];
  const moved = [{ id: "30101" }, { id: "x" }, ...others];
  for (const answer of [
    () => said(500),
    () => said(200, "{"),
    () => Response.json({ ...none, values: [] }),
    () => Response.json({ ...none, startAt: 0, values: rest, isLast: true }),
    () => Response.json({ ...none, values: twice, isLast: true }),
    () => Response.json({ ...none, values: moved, isLast: true }),
    () => Response.json({ ...none, total: 99, values: [last], isLast: true }),
    () => Response.json({ ...none, isLast: true, values: [last] }),
  ]) {
    at("99", answer);
    const read = await on.client.history(ISSUE);
    expect(read.complete).toBe(false);
    expect(idsOf(read).slice(0, 100)).toEqual(upTo(100));
  }
  at("0", () => said(500));
  expect(await failure(on.client.history(ISSUE))).toMatchObject({
    name: "Unanswered",
    message: "Jira answered 500",
  });
  // These two need another answer than another look.
  at("99", () => said(429, null, { "Retry-After": "1" }));
  expect(await failure(on.client.history(ISSUE))).toBeInstanceOf(
    JiraRateLimited,
  );
  at("99", () => said(401));
  expect(await failure(on.client.history(ISSUE))).toBeInstanceOf(JiraRefused);
});

test("history that grows between two pages is whole only when nothing slipped past", async () => {
  await using on = standIn();
  on.edit(150);
  const { jira, client, edit } = on;
  const between = (change: () => void) => {
    let isDone = false;
    jira.state.override = ({ query }) => {
      if (query.startAt === "99" && !isDone) {
        isDone = true;
        change();
      }
      return undefined;
    };
  };
  between(() => edit(1));
  const grown = await client.history(ISSUE);
  expect([grown.complete, idsOf(grown)]).toEqual([true, upTo(151)]);

  // An earlier entry that Jira shows late pushes the others on by one.
  await using late = standIn();
  late.edit(50);
  late.jira.change(ISSUE, { summary: "Late" }, APP, {
    visibleAtMs: T0 + 160_000,
  });
  late.edit(100);
  let isDone = false;
  late.jira.state.override = ({ query }) => {
    if (query.startAt === "99" && !isDone) {
      isDone = true;
      late.tick(20_000);
    }
    return undefined;
  };
  const slipped = await late.client.history(ISSUE);
  expect(slipped.complete).toBe(false);
  expect(idsOf(slipped)).not.toContain(30_051);
  const again = await late.client.history(ISSUE);
  expect([again.complete, idsOf(again)]).toEqual([true, upTo(151)]);
});

test("a history that gets shorter, or never ends, is not whole", async () => {
  const row = (id: number) => ({ id: String(id) });
  await using shorter = answering((request) => {
    const at = Number(new URL(request.url).searchParams.get("startAt"));
    return Response.json(
      at === 0
        ? { startAt: 0, total: 4, isLast: false, values: [row(1), row(2)] }
        : { startAt: 1, total: 3, isLast: true, values: [row(2), row(4)] },
    );
  });
  expect((await shorter.client.history(ISSUE)).complete).toBe(false);
  await using endless = answering((request) => {
    const at = Number(new URL(request.url).searchParams.get("startAt"));
    return Response.json({
      startAt: at,
      total: at + 2,
      values: [row(at + 1), row(at + 2)],
      isLast: false,
    });
  });
  const read = await endless.client.history(ISSUE);
  expect([read.complete, read.entries.length]).toEqual([false, 101]);
});

test("a comment that takes a deleted one's place hides none", async () => {
  for (const deleted of [1, 2]) {
    let ids = [1, 2, 3, 4];
    await using jira = answering((request) => {
      const at = Number(new URL(request.url).searchParams.get("startAt"));
      if (at > 0) ids = [1, 2, 3, 4, 5].filter((id) => id !== deleted);
      const comments = ids.slice(at, at + 2).map((id) => ({ id: String(id) }));
      return Response.json({ startAt: at, total: ids.length, comments });
    });
    const read = await jira.client.comments(ISSUE);
    expect([deleted, idsOf(read), read.complete]).toEqual([
      deleted,
      [1, 2],
      false,
    ]);
  }
});

test("the token goes to no address but a site's own", async () => {
  await using jira = answering(() => Response.json({ accountId: US }));
  const site = `/ex/jira/${F.CLOUD_ID}`;
  const host = jira.url.replace(/\/$/, "");
  for (const base of [
    "",
    host,
    `${host}/`,
    `${host}${site}/`,
    `${host}${site}?a=b`,
    `${host}${site}/../x`,
    `${host}/ex/jira/PROJ`,
    `${host}/xx/jira/${F.CLOUD_ID}`,
    `${host.replace("127.0.0.1", "localhost")}${site}`,
    `${host.replace("//", "//name@")}${site}`,
    `https://example.com${site}`,
    `http://api.atlassian.com${site}`,
  ])
    expect(() => jiraClient({ base, accountId: US }, () => TOKEN)).toThrow(
      "This is not the address of a Jira site",
    );
  jiraClient(
    { base: `https://api.atlassian.com${site}`, accountId: US },
    () => TOKEN,
  );
  expect(jira.asked).toEqual([]);
});

test("what cannot be read of a change is kept as such, and never as no change", async () => {
  const items = [
    { field: "Link", from: null, to: "PROJ-2" },
    { field: "status", fieldId: "status", from: "", to: 3 },
    { from: "1" },
    null,
  ];
  const values = [
    { id: "1", created: "2026-12-29T15:00:00.000+0100", items },
    { id: "2", created: "x", author: { accountId: "a" }, items: "x" },
  ];
  await using jira = answering(() =>
    Response.json({ startAt: 0, total: 2, isLast: true, values }),
  );
  expect(await jira.client.history(ISSUE)).toEqual({
    complete: true,
    entries: [
      {
        id: "1",
        createdAtMs: Date.UTC(2026, 11, 29, 14),
        author: null,
        items: [
          { fieldId: "Link", from: null, to: "PROJ-2" },
          { fieldId: "status", from: null, to: "" },
          { fieldId: "", from: "1", to: "" },
          { fieldId: "", from: "", to: "" },
        ],
      },
      {
        id: "2",
        createdAtMs: Number.NaN,
        author: { accountId: "a", accountType: null },
        items: [{ fieldId: "", from: "", to: "" }],
      },
    ],
  });
  await using nameless = answering(() =>
    Response.json({ startAt: 0, total: 1, isLast: true, values: [7] }),
  );
  expect((await nameless.client.history(ISSUE)).complete).toBe(false);
});

test("a comment's text is read through its formatting", async () => {
  const text = (words: string) => ({ type: "text", text: words });
  const body = {
    type: "doc",
    content: [
      { type: "heading", content: [text("Jig")] },
      {
        type: "panel",
        content: [
          {
            type: "paragraph",
            content: [
              text("lease "),
              { ...text("a-1"), marks: [] },
              { type: "hardBreak" },
              text("hub"),
            ],
          },
        ],
      },
    ],
  };
  const comments = [{ id: "1", body }, { id: "2" }];
  await using jira = answering(() =>
    Response.json({ startAt: 0, total: 2, comments }),
  );
  const { complete, entries } = await jira.client.comments(ISSUE);
  expect(complete).toBe(true);
  expect(entries.map((one) => one.text)).toEqual(["Jig\nlease a-1\nhub", null]);
});

test("an issue of another project, and one that is not shown whole, is no issue to claim", async () => {
  await using on = standIn();
  expect(
    String(await failure(on.client.readIssue(F.OTHER_PROJECT_ID, ISSUE))),
  ).toContain("does not belong to project");
  const fields = {
    project: { id: F.PROJECT_ID },
    summary: "x",
    status: { id: "1", name: "To Do", statusCategory: { key: "new" } },
    assignee: null,
    labels: [],
    updated: "2026-12-29T15:00:00.000+0100",
  };
  const answer = async (changed: object, id = ISSUE) => {
    await using jira = answering(() =>
      Response.json({ id, key: "PROJ-1", fields: { ...fields, ...changed } }),
    );
    return await jira.client.readIssue(F.PROJECT_ID, ISSUE);
  };
  expect(await answer({})).toMatchObject({ assigneeId: null });
  for (const changed of [
    { project: undefined },
    { assignee: undefined },
    { assignee: {} },
    { labels: undefined },
    { labels: [{}] },
    { status: { id: "1", name: "To Do" } },
    { status: undefined },
    { updated: "now" },
  ])
    expect(await failure(answer(changed))).toBeInstanceOf(Unanswered);
  expect(await failure(answer({}, "20002"))).toBeInstanceOf(Unanswered);
});

test("what Jira leaves out of a transition counts against it", async () => {
  const statusCategory = { key: "indeterminate" };
  const to = { id: "3", name: "In Progress", statusCategory };
  const answer = async (transition: object) => {
    await using jira = answering(() =>
      Response.json({ transitions: [transition] }),
    );
    return await jira.client.transitions(ISSUE);
  };
  const whole = { id: "21", name: "Start", to, fields: { reason: {} } };
  expect(await answer(whole)).toEqual([
    {
      id: "21",
      name: "Start",
      toStatusId: "3",
      toStatusName: "In Progress",
      toStatusCategory: "indeterminate",
      fields: [
        {
          fieldId: "reason",
          name: "reason",
          required: true,
          hasDefault: false,
        },
      ],
    },
  ]);
  for (const changed of [
    { id: 21 },
    { to: {} },
    { to: { ...to, statusCategory: undefined } },
    { fields: undefined },
  ])
    expect(await failure(answer({ ...whole, ...changed }))).toBeInstanceOf(
      Unanswered,
    );
});
