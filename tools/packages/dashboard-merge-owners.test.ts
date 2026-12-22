// Scope: dashboard merges of one host for the repositories of two owners:
// which merge token each request carries, and what turns one owner off.
import { expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostConfig } from "../../packages/dispatcher/src/host/config.ts";
import type { HostHub } from "../../packages/dispatcher/src/host/hub.ts";
import { hostEffects } from "../../packages/dispatcher/src/host/publication.ts";
import type { Target } from "../../packages/dispatcher/src/publisher/merge-github.ts";
import { publisherMergeCycle } from "../../packages/dispatcher/src/publisher/merge-send.ts";
import { CLOSES_NOTHING } from "./hub-merge-fixture.ts";
import { parseSettings } from "../../packages/dispatcher/src/publisher/settings.ts";
import { mergeMountExposes } from "../../packages/harness/src/merge-isolation-inside.ts";
import type {
  PublisherMergeReply,
  PublisherMergeRequest,
} from "../../packages/protocol/src/contract/entry.ts";

type Payload = PublisherMergeRequest["payload"];
type Poll = Extract<Payload, { step: "poll" }>;

const A = "sample/widgets";
const B = "other/widgets";
const IDS: Record<string, number> = { [A]: 1001, [B]: 1002 };
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const MERGED = "c".repeat(40);

const targetIn = (repo: string): Target => ({
  actionKind: "merge.send",
  repo,
  repositoryId: String(IDS[repo]),
  prNumber: 7,
  baseRef: "main",
  baseSha: BASE,
  headSha: HEAD,
  forgeLogin: "alice-github",
  requestId: `wish-${IDS[repo]}`,
});

const TRAILER = (repo: string) =>
  `Merge-requested-by: alice-github\nMerge-request-id: wish-${IDS[repo]}`;

/** A GitHub that takes a merge without answering it, so that only the read
 * after it can settle the merge. */
function standInForge() {
  const seen: { token: string | null; call: string }[] = [];
  /** What the repositories allow, and their file on the base branch. */
  const methods = {
    merge: true,
    squash: true,
    file: null as object | null,
    /** The issue #5 that each pull request closes. */
    issue: undefined as object | undefined,
  };
  const answer = (path: string, repo: string) => {
    if (path.endsWith("/permission"))
      return Response.json({ permission: "write" });
    if (path.endsWith("/installation/repositories"))
      return Response.json({
        total_count: 2,
        repositories: Object.values(IDS).map((id) => ({ id })),
      });
    if (path.endsWith("/rules/branches/main"))
      return Response.json([{ type: "pull_request", ruleset_id: 5 }]);
    if (path.endsWith("/branches/main"))
      return Response.json({
        protection: { required_status_checks: { checks: [] } },
      });
    if (path.endsWith("/rulesets/5"))
      return Response.json({
        id: 5,
        enforcement: "active",
        current_user_can_bypass: "never",
      });
    if (path.endsWith("/issues/5"))
      return Response.json({ number: 5, state: "open", ...methods.issue });
    if (path.endsWith("/merge")) return new Response(null, { status: 502 });
    if (path.includes("/commits/"))
      return Response.json({
        commit: { message: `subject\n\n${TRAILER(repo)}` },
        parents: [{ sha: BASE }, { sha: HEAD }],
      });
    return Response.json({
      merged: true,
      merge_commit_sha: MERGED,
      head: { sha: HEAD },
      base: { ref: "main", repo: { id: IDS[repo] } },
    });
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      const last = pathname.split("/").at(-1);
      seen.push({
        token: request.headers.get("authorization"),
        call: `${request.method} ${last}`,
      });
      if (last !== "graphql")
        return answer(pathname, pathname.split("/").slice(4, 6).join("/"));
      const { variables } = (await request.json()) as {
        variables: { owner: string; name: string };
      };
      const repo = `${variables.owner}/${variables.name}`;
      const { issue } = methods;
      return Response.json({
        data: {
          repository: {
            databaseId: IDS[repo],
            nameWithOwner: repo,
            mergeCommitAllowed: methods.merge,
            squashMergeAllowed: methods.squash,
            pullRequest: {
              number: 7,
              state: "OPEN",
              isDraft: false,
              mergeable: "MERGEABLE",
              mergeStateStatus: "CLEAN",
              headRefOid: HEAD,
              baseRefName: "main",
              baseRef: { target: { oid: BASE, file: methods.file } },
              headRef: { target: { oid: HEAD, statusCheckRollup: null } },
              ...CLOSES_NOTHING,
              closingIssuesReferences: {
                nodes: issue
                  ? [{ number: 5, repository: { nameWithOwner: repo } }]
                  : [],
                pageInfo: { hasNextPage: false },
              },
            },
          },
        },
      });
    },
  });
  return { seen, methods, server };
}

type Files = Record<
  "publish" | "merge",
  { readonly sample: string; readonly other: string }
>;

/** One host with a private file for each token, a harness whose probe refuses
 * the files in `exposed`, and a hub with one wish in each repository. */
function world(
  patch: (
    files: Files,
  ) => { merge?: object } & Record<string, unknown> = () => ({}),
) {
  const root = mkdtempSync(join(tmpdir(), "jig-merge-owners-"));
  const { seen, methods, server } = standInForge();
  const file = (name: string, text = `${name}-token`) => {
    const path = join(root, name);
    writeFileSync(path, `${text}\n`, { mode: 0o600 });
    return path;
  };
  const browserState = join(root, "browser");
  mkdirSync(browserState);
  const exposed = file("exposed", "");
  const program = file(
    "harness",
    `#!/bin/sh
for path; do grep -qxF "$path" '${exposed}' && exit 1; done
echo merge isolation verified`,
  );
  chmodSync(program, 0o700);
  const files: Files = {
    publish: { sample: file("publish-a"), other: file("publish-b") },
    merge: { sample: file("merge-a"), other: file("merge-b") },
  };
  const { merge, ...changed } = patch(files);
  const front = file("front");
  const text = JSON.stringify({
    repositories: [A, B],
    tokenFiles: files.publish,
    committer: { name: "Jig", email: "jig@example.test" },
    server: server.url.origin,
    ...changed,
    merge: {
      tokenFiles: files.merge,
      dashboardOrigin: "https://dashboard.example",
      browserState,
      frontSecretFile: front,
      ...merge,
    },
  });
  const settings = parseSettings(text);
  const polls: Poll[] = [];
  const settled: Payload[] = [];
  /** What the hub answers a poll. The real one offers only what the host
   * reports as ready. */
  let offered = (poll: Poll): PublisherMergeReply["payload"] => {
    const repo = poll.forRepository;
    return poll.isolated && repo && poll.repositories.includes(repo)
      ? { step: "prepare", target: targetIn(repo) }
      : { step: "idle" };
  };
  let current: Target | undefined;
  const reply = (payload: Payload): PublisherMergeReply["payload"] => {
    const reservation = "d".repeat(32);
    if (payload.step === "poll") {
      polls.push(payload);
      const offer = offered(payload);
      current = "target" in offer ? offer.target : undefined;
      return offer;
    }
    if (payload.step === "settle") settled.push(payload);
    if (current && payload.step === "reserve")
      return { step: "reserved", reservation, target: current };
    if (current && payload.step === "consume")
      return { step: "admitted", reservation, target: current };
    return { step: "settled" };
  };
  const hub = {
    self: () => ({}),
    client: {
      signed: async (_path: string, { payload }: { payload: Payload }) => ({
        payload: reply(payload),
      }),
    },
  } as unknown as HostHub;
  const config = {
    instance: "hub",
    state: root,
    publisherFile: file("publisher.json", text),
    attempts: join(root, "attempts"),
    unpublished: join(root, "unpublished"),
    repositories: {},
    harness: { program },
  } as unknown as HostConfig;
  let nowMs = 0;
  const logged: object[] = [];
  const tick = publisherMergeCycle(
    config,
    settings,
    hub,
    () => nowMs,
    (event, details) => logged.push({ event, ...details }),
  );
  return {
    config,
    hub,
    files,
    front,
    seen,
    methods,
    polls,
    settled,
    logged,
    expose: (path: string) => writeFileSync(exposed, `${path}\n`),
    offers: (answer: typeof offered) => {
      offered = answer;
    },
    later: (ms: number) => {
      nowMs += ms;
    },
    tick: async () => tick?.(new AbortController().signal),
    [Symbol.asyncDispose]: async () => {
      await server.stop(true);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const EVERY_CALL = [
  "GET permission",
  "GET repositories",
  "GET main",
  "GET 5",
  "GET main",
  "POST graphql",
];
/** The merge App may not read issues, so the publisher's token does. */
const CLOSES = "POST graphql";
const READ_AFTER = ["PUT merge", "GET 7", `GET ${MERGED}`];

test("every request of a merge carries the merge token of its repository's owner", async () => {
  await using host = world();
  for (const owner of ["a", "b"]) {
    host.seen.length = 0;
    await host.tick();
    const merges = `Bearer merge-${owner}-token`;
    const inspected = [
      ...EVERY_CALL.map((call) => ({ token: merges, call })),
      { token: `Bearer publish-${owner}-token`, call: CLOSES },
    ];
    expect(host.seen).toEqual([
      ...inspected,
      ...inspected,
      ...READ_AFTER.map((call) => ({ token: merges, call })),
    ]);
  }
  const outcome = { kind: "merged", mergeCommitSha: MERGED };
  expect(host.settled).toMatchObject([
    { requestId: "wish-1001", outcome },
    { requestId: "wish-1002", outcome },
  ]);
});

test("an offer in the other owner's repository gets that owner's token", async () => {
  await using host = world();
  host.offers(() => ({ step: "prepare", target: targetIn(B) }));
  await host.tick();
  expect(host.polls[0]?.forRepository).toBe(A);
  expect(new Set(host.seen.map(({ token }) => token))).toEqual(
    new Set(["Bearer merge-b-token", "Bearer publish-b-token"]),
  );
});

test("an operator step added to the closed issue during review holds the merge back", async () => {
  await using host = world();
  host.offers(() => ({ step: "prepare", target: targetIn(A) }));
  const sent = () => host.seen.filter(({ call }) => call === "PUT merge");
  host.methods.issue = { labels: [{ name: "manual-ops" }], body: null };
  await host.tick();
  expect(sent()).toEqual([]);
  expect(host.seen.at(-1)).toEqual({
    token: "Bearer publish-a-token",
    call: "GET 5",
  });
  expect(host.logged).toContainEqual(
    expect.objectContaining({
      event: "merge-waiting",
      code: "operator-steps",
      reason: expect.stringContaining(`would close ${A}#5`),
    }),
  );
  host.methods.issue = { labels: [], body: null };
  await host.tick();
  expect(sent()).toHaveLength(1);
});

test("a merge without a usable method sends nothing and says why once", async () => {
  await using host = world();
  host.offers(() => ({ step: "prepare", target: targetIn(A) }));
  const text = "pull_requests:\n  merge:\n    method: merge\n";
  const object = { __typename: "Blob", oid: BASE, isTruncated: false, text };
  Object.assign(host.methods, { merge: false, file: { object } });
  await host.tick();
  await host.tick();
  Object.assign(host.methods, {
    file: {
      object: {
        ...object,
        text: "pull_requests:\n  merge:\n    method: rebase\n",
      },
    },
  });
  await host.tick();
  expect(host.seen.filter(({ call }) => call === "PUT merge")).toEqual([]);
  expect(
    host.logged.filter(
      (line) => "event" in line && line.event === "merge-waiting",
    ),
  ).toMatchObject([
    {
      requestId: "wish-1001",
      reason:
        "Nothing was merged: `pull_requests.merge.method` in .config/jig.yaml on the base branch asks for merge, which the repository or a branch rule does not allow",
    },
    { reason: expect.stringContaining("is not merge or squash") },
  ]);
});

const OFF: [string, (host: ReturnType<typeof world>) => void, string][] = [
  [
    "without a token file",
    ({ files }) => rmSync(files.merge.sample),
    "A private file of the publisher cannot be read",
  ],
  [
    "whose token has ended",
    ({ files }) =>
      writeFileSync(
        files.merge.sample,
        "merge-a-token\n2026-01-01T00:00:00Z\n",
      ),
    "The forge token ends at 2026-01-01T00:00:00Z, and nothing has renewed it",
  ],
  [
    "whose token is its publisher's",
    ({ files }) => writeFileSync(files.merge.sample, "publish-a-token\n"),
    "The merge App must use a separate credential for each owner",
  ],
  [
    "whose token is the other owner's publisher token",
    ({ files }) => writeFileSync(files.merge.sample, "publish-b-token\n"),
    "The merge App must use a separate credential for each owner",
  ],
];
for (const [name, spoil, reason] of OFF)
  test(`an owner ${name} gets no merge, and the other owner's go on`, async () => {
    await using host = world();
    spoil(host);
    // Even a hub that offers it anyway gets nothing sent.
    host.offers(({ forRepository }) => ({
      step: "prepare",
      target: targetIn(forRepository ?? A),
    }));
    await host.tick();
    expect(host.polls).toMatchObject([
      { isolated: true, repositories: [B], forRepository: A },
    ]);
    expect(host.seen).toEqual([]);
    expect(host.logged).toContainEqual({
      event: "merge-off",
      owner: "sample",
      reason,
    });
    await host.tick();
    expect(host.settled).toMatchObject([{ requestId: "wish-1002" }]);
    expect(new Set(host.seen.map(({ token }) => token))).toEqual(
      new Set(["Bearer merge-b-token", "Bearer publish-b-token"]),
    );
  });

test("two owners with one merge token are both off", async () => {
  await using host = world();
  writeFileSync(host.files.merge.other, "merge-a-token\n");
  await host.tick();
  expect(host.polls).toMatchObject([{ isolated: false }]);
  expect(host.seen).toEqual([]);
});

test("one merge token that an agent can read leaves the whole host without isolation", async () => {
  await using host = world();
  await host.tick();
  host.seen.length = 0;
  host.expose(host.files.merge.other);
  host.later(60_000);
  await host.tick();
  expect(host.polls.at(-1)).toMatchObject({
    isolated: false,
    repositories: [A, B],
  });
  expect(host.seen).toEqual([]);
  // The token it can read need not be usable now.
  writeFileSync(
    host.files.merge.other,
    "merge-b-token\n2026-01-01T00:00:00Z\n",
  );
  await host.tick();
  expect(host.polls.at(-1)).toMatchObject({ isolated: false });
  const reason =
    "An agent could reach the dashboard's session or the merge token of other";
  expect(host.logged).toContainEqual({
    event: "merge-off",
    owner: "sample",
    reason,
  });
  expect(host.logged).toContainEqual({
    event: "merge-off",
    owner: "other",
    reason,
  });
});

test("a host without the dashboard's private files reports no owner ready, and says so", async () => {
  await using lost = world(() => ({
    merge: { browserState: "/no/such/browser" },
  }));
  await expect(lost.tick()).rejects.toThrow();
  expect(lost.polls).toMatchObject([{ isolated: false }]);
  expect(lost.seen).toEqual([]);

  await using host = world();
  const eventsOf = (owner: string) =>
    host.logged.flatMap((entry) =>
      Reflect.get(entry, "owner") === owner
        ? [Reflect.get(entry, "event")]
        : [],
    );
  await host.tick();
  const secret = `${host.front}-away`;
  renameSync(host.front, secret);
  await expect(host.tick()).rejects.toThrow("private file");
  await expect(host.tick()).rejects.toThrow("private file");
  expect(host.polls.at(-1)).toMatchObject({ isolated: false });
  renameSync(secret, host.front);
  await host.tick();
  for (const owner of ["sample", "other"])
    expect(eventsOf(owner)).toEqual([
      "merge-ready",
      "merge-off",
      "merge-ready",
    ]);
});

const ONE_OWNER = [
  ["app", "merge-a-token", EVERY_CALL],
  [
    "publisher",
    "publish-a-token",
    ["GET permission", "GET main", "POST graphql"],
  ],
] as const;
for (const [identity, token, calls] of ONE_OWNER)
  test(`one owner's settings with identity ${identity} merge as before`, async () => {
    await using host = world(({ publish, merge }) => ({
      repositories: [A],
      tokenFiles: undefined,
      tokenFile: publish.sample,
      merge: {
        identity,
        tokenFiles: undefined,
        ...(identity === "app" ? { tokenFile: merge.sample } : {}),
      },
    }));
    await host.tick();
    const inspected = [
      ...calls.map((call) => ({ token: `Bearer ${token}`, call })),
      { token: "Bearer publish-a-token", call: CLOSES },
    ];
    expect(host.seen).toEqual([
      ...inspected,
      ...inspected,
      ...READ_AFTER.map((call) => ({ token: `Bearer ${token}`, call })),
    ]);
    expect(host.settled).toMatchObject([{ requestId: "wish-1001" }]);
    // A failed proof stops new merges. One that was sent is still settled.
    host.seen.length = 0;
    host.expose(host.files[identity === "app" ? "merge" : "publish"].sample);
    host.later(60_000);
    host.offers(() => ({
      step: "verify",
      reservation: "d".repeat(32),
      target: targetIn(A),
    }));
    await host.tick();
    expect(host.polls.at(-1)).toMatchObject({
      isolated: false,
      repositories: [A],
    });
    expect(host.seen).toEqual(
      ["GET 7", `GET ${MERGED}`].map((call) => ({
        token: `Bearer ${token}`,
        call,
      })),
    );
  });

test("no agent may be shown any owner's merge token file", async () => {
  await using host = world();
  const effects = hostEffects(
    host.config,
    "host",
    host.hub,
    { now: () => 0, sleep: async () => undefined },
    () => undefined,
  );
  const hidden = effects.mergePrivatePaths ?? [];
  for (const path of Object.values(host.files.merge)) {
    expect(hidden).toContain(path);
    expect(mergeMountExposes(JSON.stringify(hidden), [path])).toBe(true);
  }
});
