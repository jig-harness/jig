// Scope: what GitHub's answers say of a write whose outcome nobody saw: which
// of them are this very write, which are not, and which say nothing at all.
import { expect, test } from "bun:test";
import type { EffectTarget } from "@jig/protocol/contract";
import { digestBytes } from "../../recovery-log/integrity.ts";
import type { ForgeReader } from "../forge-reading.ts";
import { readWrite } from "../write-reading.ts";

const REPO = "sample/widgets";
const SENT = "5".repeat(40);
const OTHER = "6".repeat(40);
const SENT_AT = Date.UTC(2026, 0, 2);
const AFTER = "2026-01-02T00:00:05Z";
const BEFORE = "2026-01-01T00:00:00Z";
const digestOf = (body: string) => digestBytes(new TextEncoder().encode(body));
const missing = { code: "not-found", reason: "none" };

const push: EffectTarget = {
  repo: REPO,
  branch: "topic/one",
  expectedHeadSha: null,
  expectedNewHeadSha: SENT,
  patchDigest: digestOf("patch"),
  bindingAuthorityGeneration: 1,
};
const MARKS = `\n\n<!-- jig:publication ${"a".repeat(32)} -->\n<!-- jig:hub hub -->`;
const opening: EffectTarget = {
  action: "pr-open",
  repo: REPO,
  baseBranch: "main",
  headBranch: "topic/one",
  titleDigest: digestOf("Fix it"),
  bodyDigest: digestOf("Because."),
  bindingAuthorityGeneration: 1,
};
const BODY = "Done.\n\n<!-- jig:reply 0123 -->";
const reply: EffectTarget = {
  action: "reply-thread",
  repo: REPO,
  prNumber: 7,
  threadId: "PRRT_1",
  threadRevision: 1,
  bodyDigest: digestOf(BODY),
  bindingAuthorityGeneration: 1,
};

/** GitHub with these answers by path. Nothing is at any other path. */
const github = (
  shown: Record<string, unknown>,
  node?: unknown,
): ForgeReader => ({
  rest: async ({ path, method }) => {
    expect(method).toBeUndefined();
    const at = path.slice(`repos/${REPO}/`.length);
    return at in shown
      ? { ok: true, value: { body: JSON.stringify(shown[at]) } }
      : { ok: false, failure: missing };
  },
  graphql: async ({ query, repository }) => {
    expect(query).toStartWith("query ");
    expect(repository).toBe(REPO);
    return { ok: true, value: { node } };
  },
});
const look = (forge: ForgeReader, target: EffectTarget) =>
  readWrite(
    forge,
    { target, sentAtMs: SENT_AT, pushedCommit: SENT },
    { nowMs: 9, withinMs: 1_000, signal: new AbortController().signal },
  );

const REFS = "git/matching-refs/heads/topic/one";
const ACTIVITY = "activity?ref=refs%2Fheads%2Ftopic%2Fone&per_page=100";
const compare = (head: string) => `compare/${SENT}...${head}?per_page=1&page=2`;
const PULLS = "pulls?state=all&head=sample%3Atopic%2Fone&per_page=20";
const PULLS_TO_MAIN =
  "pulls?state=all&head=sample%3Atopic%2Fone&base=main&per_page=20";
const at = (sha: string, ref = "refs/heads/topic/one") => ({
  ref,
  object: { sha },
});
const pullOf = (over: object = {}) => ({
  number: 7,
  title: "Fix it",
  body: `Because.${MARKS}`,
  state: "open",
  created_at: AFTER,
  html_url: `https://github.com/${REPO}/pull/7`,
  head: { ref: "topic/one", sha: SENT, repo: { full_name: "Sample/widgets" } },
  base: { ref: "main" },
  ...over,
});

test.each<[string, Record<string, unknown>]>([
  [
    "at the head",
    { [REFS]: [at(OTHER, "refs/heads/topic/one-more"), at(SENT)] },
  ],
  [
    "below a later commit",
    { [REFS]: [at(OTHER)], [compare(OTHER)]: { status: "ahead" } },
  ],
  [
    "in the branch's history, before somebody rewrote it",
    {
      [REFS]: [at(OTHER)],
      [compare(OTHER)]: { status: "diverged" },
      [ACTIVITY]: [{ ref: "refs/heads/topic/one", after: SENT }],
    },
  ],
  [
    "in the pull request of a branch that is gone",
    { [REFS]: [], [PULLS]: [pullOf({ state: "closed" })] },
  ],
])("a push arrived when its commit is %s", async (_, shown) => {
  expect(await look(github(shown), push)).toMatchObject({
    plain: true,
    proof: { kind: "git-push-applied", observedCommitSha: SENT },
  });
});

test.each<[string, Record<string, unknown>]>([
  ["the branch is elsewhere", { [REFS]: [at(OTHER)] }],
  [
    "the branch only comes before the commit",
    { [REFS]: [at(OTHER)], [compare(OTHER)]: { status: "behind" } },
  ],
  [
    "only a longer name is there",
    { [REFS]: [at(SENT, "refs/heads/topic/one-more")], [PULLS]: [] },
  ],
  ["nothing is there", { [REFS]: [], [PULLS]: [] }],
])("a push is no proof of anything when %s", async (_, shown) => {
  const reading = await look(github(shown), push);
  expect(reading).toMatchObject({ plain: false });
  expect(reading).not.toHaveProperty("proof");
});

test("a repository that the Hub may not read, or that does not answer, says nothing", async () => {
  expect(await look(github({}), push)).toBeUndefined();
  expect(await look(github({}), opening)).toBeUndefined();
  const { rest } = github({});
  expect(await look({ rest }, reply)).toBeUndefined();
  const busy = { code: "unreachable", reason: "down" };
  expect(
    await look(
      {
        rest: async (request) =>
          request.path.includes("compare")
            ? { ok: false, failure: busy }
            : await github({ [REFS]: [at(OTHER)] }).rest(request),
      },
      push,
    ),
  ).toBeUndefined();
});

test("a pull request is this one only by its branches, commit, words and time", async () => {
  const shown = (...pulls: object[]) =>
    look(github({ [PULLS_TO_MAIN]: pulls }), opening);
  const proof = {
    kind: "forge-write-applied",
    forgeRecordId: "7",
    pullRequest: { repo: REPO, headCommitSha: SENT },
  };
  expect(await shown(pullOf())).toMatchObject({ plain: true, proof });
  // A person says whether one that somebody edited or opened is the one.
  for (const over of [
    { title: "Fix that" },
    { body: "Other words." },
    { created_at: BEFORE },
  ])
    expect(await shown(pullOf(over))).toMatchObject({ plain: false, proof });
  expect(await shown(pullOf(), pullOf({ number: 8 }))).toMatchObject({
    plain: false,
  });
  const head = pullOf().head;
  for (const over of [
    { head: { ...head, sha: OTHER } },
    { head: { ...head, repo: { full_name: "fork/widgets" } } },
    { base: { ref: "release" } },
  ])
    expect(await shown(pullOf(over))).not.toHaveProperty("proof");
  expect(await shown()).toMatchObject({
    plain: false,
    lines: ["There is no pull request from topic/one into main."],
  });
});

const threadOf = (comments: object[], over: object = {}) => ({
  __typename: "PullRequestReviewThread",
  isResolved: false,
  comments: { nodes: comments },
  pullRequest: { number: 7, repository: { nameWithOwner: "Sample/Widgets" } },
  ...over,
});
const comment = (id: string, body: string, createdAt = AFTER) => ({
  id,
  body,
  createdAt,
  url: `https://github.com/${REPO}/pull/7#discussion_${id}`,
  author: { login: "octo" },
});

test("a reply is this one by its text, and any later one is a person's to judge", async () => {
  const first = comment("c1", "Please fix.", BEFORE);
  expect(
    await look(github({}, threadOf([first, comment("c2", BODY)])), reply),
  ).toMatchObject({
    plain: true,
    proof: { kind: "forge-write-applied", forgeRecordId: "c2" },
    url: `https://github.com/${REPO}/pull/7#discussion_c2`,
    lines: [`octo wrote at ${AFTER}: Done.`],
  });
  expect(
    await look(github({}, threadOf([first, comment("c2", "Done!")])), reply),
  ).toMatchObject({ plain: false, proof: { forgeRecordId: "c2" } });
  const none = await look(github({}, threadOf([first])), reply);
  expect(none).toMatchObject({
    plain: false,
    lines: ["Nothing was written there since it was sent."],
  });
  expect(none).not.toHaveProperty("proof");
});

test("an answer to a review without a thread is looked for on its pull request", async () => {
  const node = {
    __typename: "PullRequestReview",
    pullRequest: {
      number: 7,
      repository: { nameWithOwner: REPO },
      comments: { nodes: [comment("c9", BODY)] },
    },
  };
  expect(await look(github({}, node), reply)).toMatchObject({
    plain: true,
    proof: { forgeRecordId: "c9" },
  });
});

test("a thread of another pull request proves nothing", async () => {
  const pullRequest = { number: 8, repository: { nameWithOwner: REPO } };
  const reading = await look(
    github({}, threadOf([comment("c2", BODY)], { pullRequest })),
    reply,
  );
  expect(reading).toMatchObject({ plain: false });
  expect(reading).not.toHaveProperty("proof");
});

test("a resolution is there while the thread is resolved", async () => {
  const resolve = { ...reply, action: "resolve-thread" } as EffectTarget;
  expect(
    await look(
      github(
        {},
        threadOf([], { isResolved: true, resolvedBy: { login: "o" } }),
      ),
      resolve,
    ),
  ).toMatchObject({
    plain: true,
    lines: ["The review thread is resolved, by o."],
  });
  const open = await look(github({}, threadOf([])), resolve);
  expect(open).toMatchObject({ plain: false });
  expect(open).not.toHaveProperty("proof");
});

test("a write to a tracker is not read here", async () => {
  const target = {
    action: "comment",
    sourceInstanceId: "github.com",
    itemId: "7",
    bodyDigest: digestOf("x"),
    bindingAuthorityGeneration: 1,
  } as EffectTarget;
  expect(await look(github({}), target)).toBeUndefined();
});

test("an answer that is no JSON says nothing", async () => {
  const forge: ForgeReader = {
    rest: async () => ({ ok: true, value: { body: "<html>" } }),
  };
  expect(await look(forge, push)).toBeUndefined();
});
