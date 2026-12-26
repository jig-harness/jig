import { expect, test } from "bun:test";
import { createGithubBudget } from "../../packages/hub/src/adapters/sources/github-budget.ts";
import { createGraphqlTransport } from "../../packages/hub/src/adapters/sources/graphql-transport.ts";
import {
  createHarness,
  TRACKER,
  uniqueRequestId,
} from "../../packages/hub/src/core/__tests__/harness.ts";
import {
  nextRound,
  reviewEvidenceAt,
} from "../../packages/hub/src/drives/round.ts";
import { createGithubReader } from "../../packages/hub/src/intake/github-reader.ts";
import { repoPartition } from "../../packages/hub/src/storage/records.ts";
import { BASE, FORGE, HEAD } from "./hub-intake-fixture.ts";
import { list, PULL, pullData, REPOSITORY } from "./hub-read-fixture.ts";

const person = (login = "writer", databaseId = 42) => ({
  authorAssociation: "CONTRIBUTOR",
  author: { __typename: "User" },
  reviewActor: { __typename: "User", login, databaseId },
});
const bot = { authorAssociation: "NONE", author: { __typename: "Bot" } };
const thread = (id: string, ...nodes: unknown[]) => ({
  id,
  isResolved: false,
  comments: { totalCount: nodes.length, nodes },
});

function fixture() {
  const governed = createHarness();
  const { clock } = governed;
  const budget = createGithubBudget(clock.wallMs);
  const paths: string[] = [];
  const queries: string[] = [];
  const budgetKeys: (string | undefined)[] = [];
  let generation = 1;
  const admissions: {
    budgetKey: string | undefined;
    priority: boolean | undefined;
  }[] = [];
  const repositories = [
    REPOSITORY,
    { ...REPOSITORY, repositoryId: "9999", name: "Other" },
  ];
  let threads = [thread("thread", person())];
  let state = "OPEN";
  let reply = (_path: string) => permission("write");
  const transport = createGraphqlTransport({
    source: "github",
    key: TRACKER,
    token: () => "fake-app-installation",
    requestId: uniqueRequestId,
    clock,
    budget: governed.budget,
    store: governed.store,
    githubBudget: budget,
    async fetch(url, init) {
      if (init.method === "GET") {
        expect(init.redirect).toBe("manual");
        const path = new URL(url).pathname;
        paths.push(path);
        return reply(path);
      }
      const { variables, query } = JSON.parse(String(init.body));
      queries.push(query);
      const repository = repositories.find(
        ({ name }) => name === variables.name,
      );
      if (!repository) return Response.json({ data: { repository: null } });
      return Response.json({
        data: {
          repository: {
            databaseId: Number(repository.repositoryId),
            owner: { databaseId: Number(repository.ownerId) },
            nameWithOwner: `${repository.owner}/${repository.name}`,
            pullRequest: pullData({
              state,
              isDraft: true,
              mergeable: "MERGEABLE",
              baseRef: { target: { oid: BASE, file: null } },
              headRef: { target: { oid: HEAD, statusCheckRollup: null } },
              reviewThreads: { ...list(threads), totalCount: threads.length },
              latestOpinionatedReviews: list([]),
            }),
          },
        },
      });
    },
  });
  const reader = createGithubReader({
    forgeId: FORGE,
    repositories,
    key: TRACKER,
    governed,
    transport(request) {
      budgetKeys.push(request.budgetKey);
      if (request.query === "")
        admissions.push({
          budgetKey: request.budgetKey,
          priority: request.priority,
        });
      return transport.send(request);
    },
    budgetFor: (id, priority) => (priority ? "reserve" : `repo-${id}`),
    requestId: uniqueRequestId,
    tracksReadiness: () => true,
    scope: {
      check: async () => ({ kind: "served", authorityGeneration: generation }),
    },
  });
  return {
    clock,
    budget,
    paths,
    queries,
    admissions,
    budgetKeys,
    followupThreads: () =>
      reader.followupThreads(
        REPOSITORY.repositoryId,
        7,
        "f".repeat(40),
        new AbortController().signal,
      ),
    rebind: () => {
      generation++;
    },
    threads: (next: typeof threads) => {
      threads = next;
    },
    state: (next: string) => {
      state = next;
    },
    reply: (next: typeof reply) => {
      reply = next;
    },
    async read(partition = PULL.partition) {
      const result = await reader.read(
        { ...PULL, partition },
        undefined,
        "repair",
      );
      if (
        !result.ok ||
        result.value.kind !== "found" ||
        !result.value.pullReadiness
      )
        throw new Error(JSON.stringify(result));
      return result.value.pullReadiness;
    },
  };
}

function permission(
  permission: string,
  user = { type: "User", login: "Writer", id: 42 },
) {
  return Response.json({ permission, role_name: "custom-role", user });
}

test.each([
  ["write", "writer"],
  ["maintain", "writer_enterprise"],
  ["admin", "writer"],
])("admits a matching repository User with %s (%s)", async (role, login) => {
  const run = fixture();
  run.threads([thread("thread", person(login))]);
  run.reply(() =>
    permission(role, { type: "User", login: login.toUpperCase(), id: 42 }),
  );
  const evidence = await run.read();
  expect(evidence.reviewPermissionPoints).toEqual([
    expect.objectContaining({ id: "thread", revision: 1 }),
  ]);
  expect(run.queries[0]).toContain("reviewActor: author");
  expect(run.paths).toEqual([
    `/repositories/${REPOSITORY.repositoryId}/collaborators/${login}/permission`,
  ]);
  expect(run.admissions).toEqual([
    { budgetKey: `repo-${REPOSITORY.repositoryId}`, priority: false },
  ]);
});

test("review permission expires for a fresh round decision and keeps the existing fingerprint", async () => {
  const run = fixture();
  const evidence = await run.read();
  const nowMs = run.clock.wallMs();
  expect(evidence.reviewPermissionPoints?.[0]?.expiresAtMs).toBe(
    nowMs + 120_000,
  );
  const facts = {
    pull: {
      repo: "example-owner/sample",
      prNumber: 7,
      branch: "topic",
      headSha: HEAD,
      baseSha: BASE,
    },
    isOpen: true,
    isDraft: true,
    held: false,
    working: false,
    unsettled: false,
    elsewhere: false,
    answered: new Map<string, number>(),
    rounds: [],
  };
  expect(
    nextRound({
      ...facts,
      readiness: reviewEvidenceAt(evidence, nowMs + 119_999),
    }),
  ).toMatchObject({
    kind: "round",
    round: { task: "review.respond", points: [{ id: "thread", revision: 1 }] },
  });
  const expired = reviewEvidenceAt(evidence, nowMs + 120_000);
  expect(nextRound({ ...facts, readiness: expired })).toEqual({ kind: "none" });
  expect(expired.reviewPermissionSkipped).toBe(true);

  const { reviewActor: _notSelected, ...oldFields } = person();
  run.threads([thread("thread", oldFields)]);
  expect((await run.read()).fingerprint).toBe(evidence.fingerprint);
});

test.each([
  ["read", () => permission("read")],
  ["triage", () => permission("triage")],
  ["none", () => permission("none")],
  [
    "role name alone",
    () =>
      Response.json({
        role_name: "admin",
        user: { type: "User", login: "writer", id: 42 },
      }),
  ],
  [
    "same login Bot",
    () => permission("admin", { type: "Bot", login: "writer", id: 42 }),
  ],
  [
    "reused login",
    () => permission("admin", { type: "User", login: "writer", id: 43 }),
  ],
  [
    "renamed login",
    () => permission("admin", { type: "User", login: "renamed", id: 42 }),
  ],
  ["deleted user", () => Response.json({ permission: "admin", user: null })],
  ["not found", () => new Response(null, { status: 404 })],
  ["unreadable", () => new Response("broken")],
  ["outage", () => new Response(null, { status: 503 })],
  [
    "redirect",
    () =>
      new Response(null, {
        status: 301,
        headers: { Location: "https://api.github.com/elsewhere" },
      }),
  ],
])("passes over %s and tries again after expiry", async (_label, reply) => {
  const run = fixture();
  run.reply(reply);
  for (let read = 0; read < 2; read++) {
    const evidence = await run.read();
    expect(evidence.reviewPermissionPoints).toBeUndefined();
    expect(evidence.reviewPermissionSkipped).toBe(true);
  }
  expect(run.paths).toHaveLength(1);
  await run.clock.advance(120_000);
  run.reply(() => permission("write"));
  expect((await run.read()).reviewPermissionPoints).toHaveLength(1);
  expect(run.paths).toHaveLength(2);
});

test("reuses one lookup across concurrent reads and threads, with its original expiry and repository", async () => {
  const run = fixture();
  run.threads([thread("first", person()), thread("second", person("Writer"))]);
  const answers = await Promise.all([run.read(), run.read()]);
  const points = answers[0]?.reviewPermissionPoints;
  expect(points).toHaveLength(2);
  expect(answers[1]?.reviewPermissionPoints).toEqual(points);
  await run.clock.advance(60_000);
  expect((await run.read()).reviewPermissionPoints).toEqual(points);
  expect(run.paths).toHaveLength(1);
  run.reply(() => permission("read"));
  expect(
    (await run.read(repoPartition(FORGE, "9999"))).reviewPermissionPoints,
  ).toBeUndefined();
  await run.clock.advance(60_000);
  expect((await run.read()).reviewPermissionPoints).toBeUndefined();
  expect(run.paths).toHaveLength(3);
});

test("the permission read addresses the verified repository ID even if its name was reused", async () => {
  const run = fixture();
  run.reply((path) =>
    path.startsWith("/repos/") ? permission("write") : permission("none"),
  );
  const evidence = await run.read();
  expect(evidence.reviewPermissionPoints).toBeUndefined();
  expect(evidence.reviewPermissionSkipped).toBe(true);
  expect(run.paths).toEqual([
    `/repositories/${REPOSITORY.repositoryId}/collaborators/writer/permission`,
  ]);
});

test("a new authority generation cannot borrow a cached grant or bypass the read interval", async () => {
  const run = fixture();
  expect((await run.read()).reviewPermissionPoints).toHaveLength(1);
  run.rebind();
  expect((await run.read()).reviewPermissionPoints).toBeUndefined();
  expect(run.paths).toHaveLength(1);
  await run.clock.advance(120_000);
  expect((await run.read()).reviewPermissionPoints).toHaveLength(1);
  expect(run.paths).toHaveLength(2);
});

test("looks up only newest comments of open threads, and bounds the cost of 100 distinct strangers", async () => {
  const run = fixture();
  run.reply(() => permission("none"));
  run.threads([
    { ...thread("resolved", person()), isResolved: true },
    thread("bot", person(), bot),
    thread("member", person(), { ...person(), authorAssociation: "MEMBER" }),
    thread("deleted", {
      authorAssociation: "CONTRIBUTOR",
      author: null,
      reviewActor: null,
    }),
    thread(
      "many",
      ...Array.from({ length: 49 }, (_, i) => person(`older-${i}`)),
      person("newest"),
    ),
    ...Array.from({ length: 95 }, (_, i) =>
      thread(`outside-${i}`, person(`outside-${i}`)),
    ),
  ]);
  const evidence = await run.read();
  expect(evidence.points).toEqual([
    { id: "bot", revision: 2 },
    { id: "member", revision: 2 },
  ]);
  expect(run.paths[0]).toEndWith("/newest/permission");
  expect(run.paths).toHaveLength(4);
  run.state("CLOSED");
  await run.clock.advance(120_000);
  await run.read();
  expect(run.paths).toHaveLength(4);
});

test.each(["core", "graphql"] as const)(
  "never spends the GitHub %s reserve on a permission read",
  async (resource) => {
    const run = fixture();
    run.budget.observe(
      resource,
      new Headers({
        "x-ratelimit-limit": "100",
        "x-ratelimit-remaining": "20",
        "x-ratelimit-reset": String(Math.ceil(run.clock.wallMs() / 1000) + 60),
      }),
    );
    expect((await run.read()).reviewPermissionSkipped).toBe(true);
    expect(run.paths).toEqual([]);
  },
);

test("the per-pull bound still reaches a writer behind previously checked strangers", async () => {
  const run = fixture();
  run.threads([
    ...Array.from({ length: 8 }, (_, i) =>
      thread(`outside-${i}`, person(`outside-${i}`)),
    ),
    thread("thread", person()),
  ]);
  run.reply((path) =>
    path.endsWith("/writer/permission")
      ? permission("write")
      : permission("none"),
  );
  for (let scan = 0; scan < 2; scan++) {
    expect((await run.read()).reviewPermissionPoints).toBeUndefined();
    await run.clock.advance(120_000);
  }
  expect((await run.read()).reviewPermissionPoints).toEqual([
    expect.objectContaining({ id: "thread", revision: 1 }),
  ]);
  expect(run.paths.slice(0, 9)).toEqual([
    ...Array.from(
      { length: 8 },
      (_, i) =>
        `/repositories/${REPOSITORY.repositoryId}/collaborators/outside-${i}/permission`,
    ),
    `/repositories/${REPOSITORY.repositoryId}/collaborators/writer/permission`,
  ]);
});

test("the review threads of a merge are read from the reserved share", async () => {
  const run = fixture();
  await run.followupThreads();
  expect(run.queries).toHaveLength(1);
  expect(run.budgetKeys).toEqual(["reserve"]);
});
