// Scope: a dashboard merge that would make GitHub close an issue which may
// still owe an operator step.
import { expect, test } from "bun:test";
import {
  mergeGithub,
  type Target,
} from "../../packages/dispatcher/src/publisher/merge-github.ts";
import { sendMergeTick } from "../../packages/dispatcher/src/publisher/merge-send.ts";
import { closingRefs } from "../../packages/dispatcher/src/publisher/pickup-close.ts";
import type { PublisherMergeRequest } from "../../packages/protocol/src/contract/entry.ts";
import {
  BASE,
  CLOSES_NOTHING,
  HEAD,
  publisherPoll,
} from "./hub-merge-fixture.ts";
import { publisherScratch, REPO } from "./publisher-fixture.ts";

const API = "https://api.forge.example.test";
const WEB = "https://github.com";

const target: Target = {
  actionKind: "merge.send",
  repo: REPO,
  repositoryId: "1001",
  prNumber: 41,
  baseRef: "main",
  baseSha: BASE,
  headSha: HEAD,
  forgeLogin: "alice-github",
  requestId: "wish-1",
};

type Shown = Record<string, unknown>;
const OWED = { labels: [{ name: "Manual-Ops" }] };
const CHECKLIST = { body: "## Operator checklist\n\n- [ ] Rotate the key" };

/** GitHub with one pull request that is ready to merge. */
function github() {
  const state = {
    body: "",
    title: "Ship widget",
    /** Pages of commit messages. */
    commits: [["Ship widget"]],
    issues: {} as Record<string, Shown>,
    defaultBranch: "main",
    /** The branch that the pull request merges into. */
    baseRef: "main",
    config: undefined as string | undefined,
    squashOnly: false,
    issuesUnread: false,
    /** The configuration of each other repository that the token may read. */
    others: {} as Record<string, string | null>,
    /** The newest number of each repository whose issues it may list. */
    newest: { [REPO]: 8 } as Record<string, number>,
    sent: [] as unknown[],
    onRead: undefined as (() => void) | undefined,
  };
  const issue = (key: string): Shown | undefined => {
    const [, number] = key.split("#");
    return (
      state.issues[key] && {
        number: Number(number),
        state: "open",
        labels: [],
        body: null,
        ...state.issues[key],
      }
    );
  };
  function otherRules(repo: string) {
    const text = state.others[repo];
    if (text === undefined)
      return Response.json({
        data: { repository: null },
        errors: [{ type: "NOT_FOUND" }],
      });
    const object = { __typename: "Blob", oid: BASE, isTruncated: false, text };
    const file = text === null ? null : { object };
    return Response.json({
      data: { repository: { defaultBranchRef: { target: { file } } } },
    });
  }
  function newestIssue(repo: string) {
    const number = state.newest[repo];
    return number === undefined
      ? Response.json({}, { status: 404 })
      : Response.json([{ number }]);
  }
  function graphql(init?: RequestInit) {
    const { query, variables } = JSON.parse(String(init?.body)) as {
      query: string;
      variables: { owner: string; name: string; commits?: string };
    };
    if (query.includes("JigIssueRules"))
      return otherRules(`${variables.owner}/${variables.name}`);
    const readsIssues = query.includes("closingIssuesReferences");
    if (readsIssues) state.onRead?.();
    if (readsIssues && state.issuesUnread)
      return Response.json({ data: null, errors: [{ type: "FORBIDDEN" }] });
    const page = Number(variables.commits ?? 0);
    const object = {
      __typename: "Blob",
      oid: BASE,
      isTruncated: false,
      text: state.config,
    };
    return Response.json({
      data: {
        repository: {
          databaseId: 1001,
          nameWithOwner: REPO,
          mergeCommitAllowed: !state.squashOnly,
          squashMergeAllowed: true,
          pullRequest: {
            ...CLOSES_NOTHING,
            number: 41,
            title: state.title,
            state: "OPEN",
            isDraft: false,
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            headRefOid: HEAD,
            baseRefName: state.baseRef,
            baseRef: {
              target: { oid: BASE, file: state.config ? { object } : null },
            },
            headRef: { target: { oid: HEAD, statusCheckRollup: null } },
            baseRepository: {
              url: `${WEB}/${REPO}`,
              defaultBranchRef: { name: state.defaultBranch },
            },
            // GitHub links what the description closes.
            closingIssuesReferences: {
              nodes: closingRefs(state.body, REPO, WEB).map(
                ({ repo, number }) => ({
                  number,
                  repository: { nameWithOwner: repo },
                }),
              ),
              pageInfo: { hasNextPage: false },
            },
            commits: {
              nodes: (state.commits[page] ?? []).map((message) => ({
                commit: { message },
              })),
              pageInfo: {
                hasNextPage: page + 1 < state.commits.length,
                endCursor: String(page + 1),
              },
            },
          },
        },
      },
    });
  }
  const forge = mergeGithub({
    api: API,
    identity: "publisher",
    token: () => "fake",
    fetch: (async (url: string, init?: RequestInit) => {
      const path = url.slice(API.length);
      if (path === "/graphql") return graphql(init);
      if (path.endsWith("/permission"))
        return Response.json({ permission: "write" });
      if (path.includes("/rules/branches/")) return Response.json([]);
      if (init?.method === "PUT") {
        state.sent.push(JSON.parse(String(init.body)));
        return Response.json({}, { status: 405 });
      }
      const [, listed] =
        /^\/repos\/(.+)\/issues\?state=all&sort=created&direction=desc&per_page=1$/.exec(
          path,
        ) ?? [];
      if (listed) return newestIssue(listed);
      const [, repo, number] =
        /^\/repos\/(.+)\/issues\/(\d+)$/.exec(path) ?? [];
      const shown = issue(`${repo}#${number}`);
      return shown ? Response.json(shown) : Response.json({}, { status: 404 });
    }) as typeof fetch,
  });
  /** One managed merge, and what the publisher tells the Hub. */
  async function merge() {
    const told: PublisherMergeRequest["payload"][] = [];
    const reservation = "d".repeat(32);
    await sendMergeTick(
      forge,
      async (payload) => {
        told.push(payload);
        if (payload.step === "poll") return { step: "prepare", target };
        if (payload.step === "reserve")
          return { step: "reserved", reservation, target };
        if (payload.step === "consume")
          return { step: "admitted", reservation, target };
        return { step: "settled" };
      },
      { ...publisherPoll, repositories: [REPO] },
      new AbortController().signal,
    );
    return told.at(-1);
  }
  return { state, merge, inspect: () => forge.inspect(target) };
}

const held = {
  step: "waiting",
  requestId: "wish-1",
  reason: "operator-steps",
} as const;

test("a draft opened while its issue was clear does not close it once a step is owed", async () => {
  await using host = publisherScratch();
  const issue = {
    number: 7,
    state: "open" as const,
    title: "Ship widget",
    body: "",
    labels: [] as { name: string }[],
    created_at: "2026-12-20T00:00:00Z",
    updated_at: "2026-12-20T00:00:00Z",
  };
  host.forge.issues.push(issue);
  await host
    .start({ settings: { approval: false } })
    .publish(host.request(host.propose(host.patch(), { body: "Closes #7" })));
  const body = host.forge.pulls[0]?.body ?? "";
  expect(body).toStartWith("Closes #7\n");

  const { state, merge } = github();
  Object.assign(state, { body, issues: { [`${REPO}#7`]: issue } });
  issue.labels.push({ name: "manual-ops" });
  expect(await merge()).toEqual(held);
  expect(state.sent).toEqual([]);
  // The person who does the merge can leave the issue open instead.
  state.body = body.replace("Closes", "Refs");
  await merge();
  expect(state.sent).toHaveLength(1);
});

test("a step added between the reservation and the send stops the send", async () => {
  const { state, merge } = github();
  Object.assign(state, { body: "Fixes #7", issues: { [`${REPO}#7`]: {} } });
  let reads = 0;
  state.onRead = () => {
    if (++reads === 2) state.issues[`${REPO}#7`] = CHECKLIST;
  };
  expect(await merge()).toMatchObject({
    step: "settle",
    outcome: { kind: "not-sent" },
  });
  expect(state.sent).toEqual([]);
});

const OPS = "plan_epic: { ops_check_command: [bun, ops.ts] }\n";
const BY_HAND =
  "issue_tracker: { adapter: github, labels: { manual_ops: by-hand } }\n";
const CASES: [string, Partial<ReturnType<typeof github>["state"]>, string][] = [
  ["a clean issue", { issues: { [`${REPO}#7`]: {} } }, "ready"],
  [
    "an unticked checklist",
    { issues: { [`${REPO}#7`]: CHECKLIST } },
    "operator-steps",
  ],
  [
    "an owing issue that is closed already",
    { issues: { [`${REPO}#7`]: { ...OWED, state: "closed" } } },
    "ready",
  ],
  [
    "an owing issue under another default branch",
    { issues: { [`${REPO}#7`]: OWED }, defaultBranch: "trunk" },
    "ready",
  ],
  [
    "a configured ops check",
    { issues: { [`${REPO}#7`]: {} }, config: OPS },
    "operator-steps",
  ],
  [
    "the repository's own label",
    {
      issues: { [`${REPO}#7`]: { labels: [{ name: "by-hand" }] } },
      config: BY_HAND,
    },
    "operator-steps",
  ],
  ["a linked issue that is not shown", {}, "issue-unread"],
  [
    "an issue without its description",
    { issues: { [`${REPO}#7`]: { body: undefined } } },
    "operator-steps",
  ],
  [
    "an issue without its labels",
    { issues: { [`${REPO}#7`]: { labels: undefined } } },
    "issue-unread",
  ],
  ["a token that may not read issues", { issuesUnread: true }, "issue-unread"],
  [
    "an owing issue of another repository",
    {
      body: "Closes other/tracker#3",
      issues: { "other/tracker#3": OWED },
      others: { "other/tracker": null },
    },
    "operator-steps",
  ],
  [
    "a clean issue of another repository",
    {
      body: "Closes other/tracker#3",
      issues: { "other/tracker#3": {} },
      others: { "other/tracker": null },
      // The rules of the base branch are not for that issue.
      config: OPS,
    },
    "ready",
  ],
  [
    "an issue with the label of its own repository",
    {
      body: "Closes other/tracker#3",
      issues: { "other/tracker#3": { labels: [{ name: "by-hand" }] } },
      others: { "other/tracker": BY_HAND },
    },
    "operator-steps",
  ],
  [
    "an issue whose own repository has an ops check",
    {
      body: "Closes other/tracker#3",
      issues: { "other/tracker#3": {} },
      others: { "other/tracker": OPS },
    },
    "operator-steps",
  ],
  [
    "an issue whose repository does not show its rules",
    { body: "Closes other/tracker#3", issues: { "other/tracker#3": {} } },
    "operator-steps",
  ],
];
test("a pull request retargeted to the default branch after the readiness read waits", async () => {
  const { state, inspect } = github();
  Object.assign(state, {
    body: "Closes #7",
    issues: { [`${REPO}#7`]: OWED },
    defaultBranch: "trunk",
  });
  expect(await inspect()).toMatchObject({ kind: "ready" });
  state.onRead = () => {
    state.baseRef = "trunk";
  };
  expect(await inspect()).toMatchObject({ code: "issue-unread" });
});

test.each(CASES)("a merge that closes %s", async (_name, patch, expected) => {
  const { state, inspect } = github();
  Object.assign(state, { body: "Closes #7" }, patch);
  const read = await inspect();
  expect(read.kind === "waiting" ? read.code : read.kind).toBe(
    expected as never,
  );
});

test("only the commit messages that reach the default branch count", async () => {
  const { state, inspect } = github();
  state.issues = { [`${REPO}#7`]: OWED, [`${REPO}#8`]: { pull_request: {} } };
  // A pull request, and an issue that is not there, close with nothing.
  state.commits = [["Fixes #8", "Fixes #9"], ["Ship\n\nCloses #7"]];
  expect(await inspect()).toMatchObject({ code: "operator-steps" });
  state.squashOnly = true;
  expect(await inspect()).toMatchObject({ kind: "ready", method: "squash" });
  state.title = `Ship, resolves ${WEB}/${REPO}/issues/7`;
  expect(await inspect()).toMatchObject({ code: "operator-steps" });
  state.title = `Ship, resolves https://elsewhere.example/${REPO}/issues/7`;
  expect(await inspect()).toMatchObject({ kind: "ready" });
});

test.each([
  ["a number that its repository has not reached", "Fixes #9", "ready"],
  ["the newest number, which GitHub does not show", "Fixes #8", "issue-unread"],
  ["an issue of a hidden repository", "Fixes other/private#3", "issue-unread"],
])("a commit message that names %s", async (_name, message, expected) => {
  const { state, inspect } = github();
  state.commits = [[message]];
  const read = await inspect();
  expect(read.kind === "waiting" ? read.code : read.kind).toBe(
    expected as never,
  );
});
