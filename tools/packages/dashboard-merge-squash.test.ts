// Scope: dashboard merge method selection (merge commit vs squash), ruleset
// restrictions, .config/jig.yaml choice, read-back verification, lost answers,
// version skew with older Hub/dispatcher, and follow-up after a squashed merge.
import { expect, test } from "bun:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { unshimmedGit } from "../../lib/test-helpers/unshimmed-git.ts";
import { closingRules } from "../../packages/dispatcher/src/publisher/operator-steps.ts";
import { prepareFollowup } from "../../packages/dispatcher/src/publisher/followup.ts";
import { gitRepository } from "../../packages/dispatcher/src/publisher/git.ts";
import {
  mergeGithub,
  type Target,
} from "../../packages/dispatcher/src/publisher/merge-github.ts";
import { sendMergeTick } from "../../packages/dispatcher/src/publisher/merge-send.ts";
import {
  digestOf,
  type Proposal,
} from "../../packages/dispatcher/src/publisher/proposal.ts";
import { githubTracker } from "../../packages/dispatcher/src/publisher/tracker.ts";
import { readReadiness } from "../../packages/hub/src/intake/github-readiness.ts";
import type {
  PublisherMergeReply,
  PublisherMergeRequest,
} from "../../packages/protocol/src/contract/entry.ts";
import {
  MERGE_SEND_QUERY,
  mergeReadFingerprint,
  PULL_READINESS_QUERY,
} from "../../packages/protocol/src/merge-readiness.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import {
  BASE,
  configuredPublisher,
  firstControl,
  HEAD,
  newWish,
  publisherPoll,
} from "./hub-merge-fixture.ts";
import { keepPull, openWork, PULL } from "./hub-work-fixture.ts";

const SQUASH_SHA = "c".repeat(40);
const OTHER_BASE = "d".repeat(40);
const EMPTY = {
  nodes: [],
  pageInfo: { hasNextPage: false, endCursor: null },
};
const ORIGIN = "https://forge.example.test";

const policyBlob = (text: string) => ({
  oid: BASE,
  __typename: "Blob",
  isTruncated: false,
  text,
});

const DEFAULT_POLICY_TEXT = "pull_requests:\n  merge:\n    check: none\n";

interface StandInOptions {
  mergeCommitAllowed?: boolean;
  squashMergeAllowed?: boolean;
  policy?: ReturnType<typeof policyBlob> | null | undefined;
  includePolicyKey?: boolean;
  rules?: unknown[];
  identity?: "app" | "publisher";
  title?: string;
  onMerge?: (body: Record<string, unknown>) => Response;
  landedMessage?: (sent: Record<string, unknown>) => string;
  landedParents?: (sent: Record<string, unknown>) => { sha: string }[];
  landedHeadSha?: string;
}

function makePull(
  policy: ReturnType<typeof policyBlob> | null | undefined,
  includePolicyKey = true,
  title = "Ship widget",
) {
  const target: Record<string, unknown> = { oid: BASE };
  if (includePolicyKey) {
    target.file = policy === null ? null : { object: policy };
  }
  return {
    number: 7,
    title,
    state: "OPEN",
    headRefOid: HEAD,
    baseRefName: "main",
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    labels: EMPTY,
    reviewThreads: { ...EMPTY, totalCount: 0 },
    baseRef: { target },
    headRef: { target: { oid: HEAD, statusCheckRollup: null } },
  };
}

function makeTarget(requestId = "wish-1"): Target {
  return {
    actionKind: "merge.send",
    repo: "sample/widgets",
    repositoryId: "1001",
    prNumber: 7,
    baseRef: "main",
    baseSha: BASE,
    headSha: HEAD,
    forgeLogin: "alice-github",
    requestId,
  };
}

const trailerOf = (requestId: string, login = "alice-github") =>
  `Merge-requested-by: ${login}\nMerge-request-id: ${requestId}`;

function createStandIn(opts: StandInOptions = {}) {
  const state = {
    mergeCommitAllowed: opts.mergeCommitAllowed ?? true,
    squashMergeAllowed: opts.squashMergeAllowed ?? true,
    policy:
      opts.policy === undefined ? policyBlob(DEFAULT_POLICY_TEXT) : opts.policy,
    includePolicyKey: opts.includePolicyKey ?? true,
    rules: opts.rules ?? [],
    title: opts.title ?? "Ship widget",
    onMerge: opts.onMerge,
    landedMessage: opts.landedMessage,
    landedParents: opts.landedParents,
    landedHeadSha: opts.landedHeadSha ?? HEAD,
    merged: false,
    lastSent: undefined as Record<string, unknown> | undefined,
    sentBodies: [] as Record<string, unknown>[],
    calls: [] as string[],
    inspectReads: 0,
    onGraphql: undefined as (() => void) | undefined,
  };
  const identity = opts.identity ?? "publisher";
  const fetchMock = async (url: string, init?: RequestInit) => {
    const path = url.slice(ORIGIN.length);
    const method = init?.method ?? "GET";
    state.calls.push(`${method} ${path}`);
    if (path.endsWith("/permission"))
      return Response.json({ permission: "write" });
    if (path.startsWith("/installation/repositories"))
      return Response.json({ total_count: 1, repositories: [{ id: 1001 }] });
    if (path.includes("/rules/branches/")) return Response.json(state.rules);
    if (/\/rulesets\/\d+$/.test(path)) {
      const id = Number(path.split("/").at(-1));
      return Response.json({
        id,
        enforcement: "active",
        current_user_can_bypass: "never",
      });
    }
    if (path.endsWith("/branches/main"))
      return Response.json({
        protection: { required_status_checks: { checks: [] } },
      });
    if (path === "/graphql") {
      state.inspectReads++;
      state.onGraphql?.();
      const pull = makePull(state.policy, state.includePolicyKey, state.title);
      return Response.json({
        data: {
          repository: {
            databaseId: 1001,
            nameWithOwner: "sample/widgets",
            mergeCommitAllowed: state.mergeCommitAllowed,
            squashMergeAllowed: state.squashMergeAllowed,
            pullRequest: pull,
          },
        },
      });
    }
    if (method === "PUT" && path.endsWith("/merge")) {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      state.sentBodies.push(body);
      state.lastSent = body;
      if (state.onMerge) return state.onMerge(body);
      state.merged = true;
      return Response.json({ merged: true, sha: SQUASH_SHA });
    }
    if (path.includes("/commits/")) {
      const sent = state.lastSent ?? {};
      const defaultMsg = `${String(sent.commit_title ?? "subject")}\n\n${String(sent.commit_message ?? "")}`;
      const defaultParents =
        sent.merge_method === "squash"
          ? [{ sha: BASE }]
          : [{ sha: BASE }, { sha: HEAD }];
      return Response.json({
        commit: {
          message: state.landedMessage ? state.landedMessage(sent) : defaultMsg,
        },
        parents: state.landedParents
          ? state.landedParents(sent)
          : defaultParents,
      });
    }
    return Response.json({
      merged: state.merged,
      merge_commit_sha: state.merged ? SQUASH_SHA : null,
      head: { sha: state.landedHeadSha },
      base: { ref: "main", repo: { id: 1001 } },
    });
  };
  const forge = mergeGithub({
    api: ORIGIN,
    token: () => "fake",
    identity,
    fetch: fetchMock as typeof fetch,
  });
  return { forge, state };
}

async function openHubWithPolicy(
  policy: ReturnType<typeof policyBlob> | null = policyBlob(
    DEFAULT_POLICY_TEXT,
  ),
  title = "Ship widget",
) {
  const scratch = enrollmentScratch();
  const hub = await openWork(scratch);
  const pull = makePull(policy, true, title);
  const governed = {
    ...pull,
    ...(PULL_READINESS_QUERY.includes("headTreeRef:")
      ? {
          headTreeRef: {
            target: { ...pull.headRef.target, tree: { oid: "e".repeat(40) } },
          },
        }
      : {}),
  };
  const { headers, signed, enrollment } = await configuredPublisher(
    scratch,
    hub,
    [governed, policy],
  );
  const ask = async (payload: PublisherMergeRequest["payload"]) =>
    (await signed(payload)).payload as PublisherMergeReply["payload"];
  const tick = (forge: Parameters<typeof sendMergeTick>[0]) =>
    sendMergeTick(forge, ask, publisherPoll, new AbortController().signal);
  return {
    scratch,
    hub,
    headers,
    signed,
    enrollment,
    ask,
    tick,
    pull,
    [Symbol.asyncDispose]: async () => {
      await hub[Symbol.asyncDispose]();
      scratch[Symbol.dispose]();
    },
  };
}

test("both methods allowed keeps merge commits unchanged", async () => {
  await using env = await openHubWithPolicy();
  const requestId = await newWish(env.hub, env.headers, "both-allowed");
  const { forge, state } = createStandIn({
    mergeCommitAllowed: true,
    squashMergeAllowed: true,
  });
  await env.tick(forge);
  expect(state.sentBodies).toEqual([
    {
      sha: HEAD,
      merge_method: "merge",
      commit_title: "Merge pull request #7",
      commit_message: trailerOf(requestId),
    },
  ]);
  expect((await firstControl(env.hub, env.headers)).wish).toMatchObject({
    requestId,
    stage: "merged",
    mergeCommitSha: SQUASH_SHA,
  });
});

test("squash-only repository sends one squash request and settles as merged", async () => {
  await using env = await openHubWithPolicy();
  const requestId = await newWish(env.hub, env.headers, "squash-only");
  const { forge, state } = createStandIn({
    mergeCommitAllowed: false,
    squashMergeAllowed: true,
  });
  await env.tick(forge);
  expect(state.sentBodies).toEqual([
    {
      sha: HEAD,
      merge_method: "squash",
      commit_title: "Ship widget (#7)",
      commit_message: trailerOf(requestId),
    },
  ]);
  expect((await firstControl(env.hub, env.headers)).wish).toMatchObject({
    requestId,
    stage: "merged",
    mergeCommitSha: SQUASH_SHA,
  });
});

test("repository allowing both honours pull_requests.merge.method from .config/jig.yaml", async () => {
  const squashPolicy = policyBlob(
    "pull_requests:\n  merge:\n    check: none\n    method: squash\n",
  );
  await using env = await openHubWithPolicy(squashPolicy);
  const requestId = await newWish(env.hub, env.headers, "config-squash");
  const { forge, state } = createStandIn({
    mergeCommitAllowed: true,
    squashMergeAllowed: true,
    policy: squashPolicy,
  });
  await env.tick(forge);
  expect(state.sentBodies).toHaveLength(1);
  expect(state.sentBodies[0]).toMatchObject({
    sha: HEAD,
    merge_method: "squash",
    commit_message: trailerOf(requestId),
  });
  expect((await firstControl(env.hub, env.headers)).wish).toMatchObject({
    requestId,
    stage: "merged",
    mergeCommitSha: SQUASH_SHA,
  });

  // A chosen method disallowed by GitHub sends nothing and leaves the wish waiting.
  const mergePolicy = policyBlob(
    "pull_requests:\n  merge:\n    check: none\n    method: merge\n",
  );
  await using blocked = await openHubWithPolicy(mergePolicy);
  await newWish(blocked.hub, blocked.headers, "config-disallowed");
  const disallowed = createStandIn({
    mergeCommitAllowed: false,
    squashMergeAllowed: true,
    policy: mergePolicy,
  });
  await blocked.tick(disallowed.forge);
  expect(disallowed.state.sentBodies).toHaveLength(0);
  expect((await firstControl(blocked.hub, blocked.headers)).wish).toMatchObject(
    { stage: "waiting" },
  );

  // Unknown method value (e.g. rebase) fails closed and sends nothing.
  const rebase = createStandIn({
    mergeCommitAllowed: true,
    squashMergeAllowed: true,
    policy: policyBlob(
      "pull_requests:\n  merge:\n    check: none\n    method: rebase\n",
    ),
  });
  expect(await rebase.forge.inspect(makeTarget())).toMatchObject({
    kind: "waiting",
    reason: expect.stringContaining("is not merge or squash"),
  });
});

test("neither method allowed sends nothing and leaves the wish waiting", async () => {
  await using env = await openHubWithPolicy();
  await newWish(env.hub, env.headers, "neither-allowed");
  const { forge, state } = createStandIn({
    mergeCommitAllowed: false,
    squashMergeAllowed: false,
  });
  await env.tick(forge);
  expect(state.sentBodies).toHaveLength(0);
  expect((await firstControl(env.hub, env.headers)).wish).toMatchObject({
    stage: "waiting",
    waitReason: { reason: "no-method" },
  });
});

test("a ruleset that allows less than the repository wins in app and publisher modes", async () => {
  const target = makeTarget();
  for (const identity of ["app", "publisher"] as const) {
    const onlySquash = createStandIn({
      identity,
      mergeCommitAllowed: true,
      squashMergeAllowed: true,
      rules: [
        {
          type: "pull_request",
          ruleset_id: 5,
          parameters: { allowed_merge_methods: ["squash"] },
        },
      ],
    });
    const read = await onlySquash.forge.inspect(target);
    expect(read).toMatchObject({ kind: "ready", method: "squash" });
    if (identity === "app") {
      // App mode reads branch rules once as part of the branch guard (zero extra requests).
      const ruleCalls = onlySquash.state.calls.filter((call) =>
        call.includes("/rules/branches/"),
      );
      expect(ruleCalls).toHaveLength(1);
    }

    // Multiple pull_request rules intersect: ["merge", "squash"] ∩ ["squash", "rebase"] = ["squash"].
    const intersect = createStandIn({
      identity,
      mergeCommitAllowed: true,
      squashMergeAllowed: true,
      rules: [
        {
          type: "pull_request",
          ruleset_id: 5,
          parameters: { allowed_merge_methods: ["merge", "squash"] },
        },
        {
          type: "pull_request",
          ruleset_id: 6,
          parameters: { allowed_merge_methods: ["squash", "rebase"] },
        },
      ],
    });
    expect(await intersect.forge.inspect(target)).toMatchObject({
      kind: "ready",
      method: "squash",
    });

    // Ruleset allowing only rebase leaves no usable method.
    const rebaseOnly = createStandIn({
      identity,
      mergeCommitAllowed: true,
      squashMergeAllowed: true,
      rules: [
        {
          type: "pull_request",
          ruleset_id: 5,
          parameters: { allowed_merge_methods: ["rebase"] },
        },
      ],
    });
    expect(await rebaseOnly.forge.inspect(target)).toMatchObject({
      kind: "waiting",
      reason: expect.stringContaining("allow neither"),
    });

    // Repo allows merge only while ruleset allows squash only -> empty intersection.
    const disjoint = createStandIn({
      identity,
      mergeCommitAllowed: true,
      squashMergeAllowed: false,
      rules: [
        {
          type: "pull_request",
          ruleset_id: 5,
          parameters: { allowed_merge_methods: ["squash"] },
        },
      ],
    });
    expect(await disjoint.forge.inspect(target)).toMatchObject({
      kind: "waiting",
      reason: expect.stringContaining("allow neither"),
    });
  }
});

test("settings changed between read and send never send a second method", async () => {
  // 1. Settings change between reads #1 and #2: not-sent, zero PUT requests.
  for (const field of ["mergeCommitAllowed", "squashMergeAllowed"] as const) {
    await using drift = await openHubWithPolicy();
    await newWish(drift.hub, drift.headers, `drift-${field}`);
    const drifted = createStandIn({
      mergeCommitAllowed: true,
      squashMergeAllowed: true,
    });
    drifted.state.onGraphql = () => {
      if (drifted.state.inspectReads === 2) drifted.state[field] = false;
    };
    await drift.tick(drifted.forge);
    expect(drifted.state.sentBodies).toHaveLength(0);
    expect((await firstControl(drift.hub, drift.headers)).wish).toMatchObject({
      stage: "ended",
      endReason: "check-blocked",
    });
  }

  // 2. Settings change after read #2, right before PUT /merge:
  // GitHub refuses with 405; publisher never sends a second time with another method.
  await using race = await openHubWithPolicy();
  const requestId = await newWish(race.hub, race.headers, "race-at-put");
  const raced = createStandIn({
    mergeCommitAllowed: true,
    squashMergeAllowed: true,
    onMerge: () =>
      Response.json({ message: "Method Not Allowed" }, { status: 405 }),
  });
  await race.tick(raced.forge);
  expect(raced.state.sentBodies).toHaveLength(1);
  expect(raced.state.sentBodies[0]).toMatchObject({
    sha: HEAD,
    merge_method: "merge",
  });
  expect((await firstControl(race.hub, race.headers)).wish).toMatchObject({
    requestId,
    stage: "ended",
    endReason: "forge-refused",
  });
});

test("a lost answer after a squash is found by its trailer and never sent twice", async () => {
  await using env = await openHubWithPolicy();
  const requestId = await newWish(env.hub, env.headers, "lost-squash");
  let firstObserveUnanswered = true;
  const { forge, state } = createStandIn({
    mergeCommitAllowed: false,
    squashMergeAllowed: true,
    onMerge: () => {
      // GitHub applies the squash commit, then the HTTP response is lost.
      state.merged = true;
      return new Response(null, { status: 502 });
    },
  });
  const baseObserve = forge.observe.bind(forge);
  const wrappedForge = {
    ...forge,
    async observe(
      target: Target,
      method?: "merge" | "squash",
      signal?: AbortSignal,
    ) {
      if (firstObserveUnanswered) {
        firstObserveUnanswered = false;
        return undefined;
      }
      return baseObserve(target, method, signal);
    },
  };
  await env.tick(wrappedForge);
  expect(state.sentBodies).toHaveLength(1);
  expect(state.sentBodies[0]).toMatchObject({
    sha: HEAD,
    merge_method: "squash",
    commit_message: trailerOf(requestId),
  });
  expect((await firstControl(env.hub, env.headers)).wish?.stage).toBe(
    "verifying",
  );

  // Hub restarts; next tick gets verify (no in-memory method) and settles by trailer.
  await env.hub.restart();
  await env.tick(wrappedForge);
  expect(state.sentBodies).toHaveLength(1);
  expect((await firstControl(env.hub, env.headers)).wish).toMatchObject({
    requestId,
    stage: "merged",
    mergeCommitSha: SQUASH_SHA,
  });
});

test("somebody else's squash and malformed squash commits stay contradicted", async () => {
  const target = makeTarget("wish-1");
  // Somebody else's squash of the same PR (no Jig trailers).
  const someoneElse = createStandIn({
    mergeCommitAllowed: false,
    squashMergeAllowed: true,
    landedMessage: () => "Ship widget (#7)\n\nSquashed manually by bob",
    landedParents: () => [{ sha: BASE }],
  });
  someoneElse.state.merged = true;
  expect(await someoneElse.forge.observe(target, "squash")).toEqual({
    kind: "contradicted",
  });
  expect(await someoneElse.forge.observe(target)).toEqual({
    kind: "contradicted",
  });

  // Wrong parent (base moved).
  const wrongParent = createStandIn({
    mergeCommitAllowed: false,
    squashMergeAllowed: true,
    landedMessage: () => `Ship widget (#7)\n\n${trailerOf("wish-1")}`,
    landedParents: () => [{ sha: OTHER_BASE }],
  });
  wrongParent.state.merged = true;
  expect(await wrongParent.forge.observe(target, "squash")).toEqual({
    kind: "contradicted",
  });
  expect(await wrongParent.forge.observe(target)).toEqual({
    kind: "contradicted",
  });

  // Second parent when squash was sent -> contradicted.
  const twoParents = createStandIn({
    mergeCommitAllowed: false,
    squashMergeAllowed: true,
    landedMessage: () => `Ship widget (#7)\n\n${trailerOf("wish-1")}`,
    landedParents: () => [{ sha: BASE }, { sha: HEAD }],
  });
  twoParents.state.merged = true;
  expect(await twoParents.forge.observe(target, "squash")).toEqual({
    kind: "contradicted",
  });

  // Zero parents -> contradicted.
  const zeroParents = createStandIn({
    mergeCommitAllowed: false,
    squashMergeAllowed: true,
    landedMessage: () => `Ship widget (#7)\n\n${trailerOf("wish-1")}`,
    landedParents: () => [],
  });
  zeroParents.state.merged = true;
  expect(await zeroParents.forge.observe(target, "squash")).toEqual({
    kind: "contradicted",
  });
  expect(await zeroParents.forge.observe(target)).toEqual({
    kind: "contradicted",
  });

  // Other trailer lines (wrong requestId / wrong requester) -> contradicted.
  for (const badTrailer of [
    trailerOf("wish-other"),
    trailerOf("wish-1", "bob-github"),
  ]) {
    const bad = createStandIn({
      mergeCommitAllowed: false,
      squashMergeAllowed: true,
      landedMessage: () => `Ship widget (#7)\n\n${badTrailer}`,
      landedParents: () => [{ sha: BASE }],
    });
    bad.state.merged = true;
    expect(await bad.forge.observe(target, "squash")).toEqual({
      kind: "contradicted",
    });
  }
});

test("a repository squash title or text that drops the trailer lines settles contradicted", async () => {
  await using env = await openHubWithPolicy();
  const requestId = await newWish(env.hub, env.headers, "dropped-trailer");
  const { forge, state } = createStandIn({
    mergeCommitAllowed: false,
    squashMergeAllowed: true,
    // Stand-in GitHub ignores commit_message and uses repo default PR_TITLE + BLANK.
    landedMessage: () => "Ship widget (#7)",
    landedParents: () => [{ sha: BASE }],
  });
  await env.tick(forge);
  // Publisher explicitly sent commit_title and commit_message with the trailers.
  expect(state.sentBodies).toEqual([
    {
      sha: HEAD,
      merge_method: "squash",
      commit_title: "Ship widget (#7)",
      commit_message: trailerOf(requestId),
    },
  ]);
  // Read-back catches the dropped trailers and pauses the base branch for a person.
  expect((await firstControl(env.hub, env.headers)).wish).toMatchObject({
    requestId,
    stage: "needs-person",
  });
});

test("older Hub and newer dispatcher agree in both upgrade orders (method stays out of fingerprint)", async () => {
  const policyWithMethod = policyBlob(
    "pull_requests:\n  merge:\n    check: none\n    method: squash\n",
  );
  const pull = makePull(policyWithMethod, true, "Ship widget");

  // 1. Fingerprint excludes repository merge method settings and rulesets.
  const hubReadiness = readReadiness(pull, policyWithMethod);
  expect(hubReadiness.policy?.dashboardMerge?.checkRequired).toBe(false);
  expect(hubReadiness.fingerprint).toBe(mergeReadFingerprint(pull));

  const mergeOnlyStandIn = createStandIn({
    mergeCommitAllowed: true,
    squashMergeAllowed: false,
    policy: policyBlob(DEFAULT_POLICY_TEXT),
  });
  const squashOnlyStandIn = createStandIn({
    mergeCommitAllowed: false,
    squashMergeAllowed: true,
    policy: policyBlob(DEFAULT_POLICY_TEXT),
  });
  const readMergeOnly = await mergeOnlyStandIn.forge.inspect(makeTarget());
  const readSquashOnly = await squashOnlyStandIn.forge.inspect(makeTarget());
  expect(readMergeOnly).toMatchObject({ kind: "ready", method: "merge" });
  expect(readSquashOnly).toMatchObject({ kind: "ready", method: "squash" });
  if (readMergeOnly.kind === "ready" && readSquashOnly.kind === "ready") {
    expect(readMergeOnly.evidence).toBe(readSquashOnly.evidence);
  }
  // The settings are read below `baseRef` alone, never at the head.
  expect(MERGE_SEND_QUERY.split(".config/jig.yaml")).toHaveLength(2);
  expect(MERGE_SEND_QUERY).toMatch(/baseRef \{ target \{ oid[^}]*jig\.yaml/);
  expect(MERGE_SEND_QUERY).toContain("mergeCommitAllowed");
  expect(MERGE_SEND_QUERY).toContain("squashMergeAllowed");
  expect(PULL_READINESS_QUERY).not.toContain("mergeCommitAllowed");

  // 2. Older Hub + Newer Dispatcher: Hub ignores pull_requests.merge.method,
  // newer dispatcher squashes and settles with the same fingerprint.
  await using olderHub = await openHubWithPolicy(policyWithMethod);
  const req1 = await newWish(olderHub.hub, olderHub.headers, "older-hub");
  const newerDispatcher = createStandIn({
    mergeCommitAllowed: true,
    squashMergeAllowed: true,
    policy: policyWithMethod,
  });
  await olderHub.tick(newerDispatcher.forge);
  expect(newerDispatcher.state.sentBodies).toHaveLength(1);
  expect(newerDispatcher.state.sentBodies[0]).toMatchObject({
    merge_method: "squash",
  });
  expect(
    (await firstControl(olderHub.hub, olderHub.headers)).wish,
  ).toMatchObject({
    requestId: req1,
    stage: "merged",
    mergeCommitSha: SQUASH_SHA,
  });

  // 3. Newer Hub + Older Dispatcher: older dispatcher computes mergeReadFingerprint
  // without method fields and ignores pull_requests.merge.method (always sends
  // merge commits), yet agrees with the Hub's fingerprint even on method: squash.
  await using newerHub = await openHubWithPolicy(policyWithMethod);
  const req2 = await newWish(
    newerHub.hub,
    newerHub.headers,
    "older-dispatcher",
  );
  let olderSent = 0;
  const olderForge = {
    inspect: async () =>
      ({
        kind: "ready",
        evidence: mergeReadFingerprint(pull),
        method: "merge",
        allowed: { merge: true, squash: true },
      }) as const,
    send: async () => {
      olderSent++;
      return undefined;
    },
    observe: async () =>
      ({ kind: "merged", mergeCommitSha: SQUASH_SHA }) as const,
  };
  await newerHub.tick(olderForge);
  expect(olderSent).toBe(1);
  expect(
    (await firstControl(newerHub.hub, newerHub.headers)).wish,
  ).toMatchObject({
    requestId: req2,
    stage: "merged",
    mergeCommitSha: SQUASH_SHA,
  });
});

test("follow-up and revert check work for a squashed merge commit", async () => {
  // Real git repository with a 1-parent squash commit carrying our trailers.
  const dir = mkdtempSync(join(tmpdir(), "jig-squash-git-"));
  try {
    const gitBin = unshimmedGit();
    assert(gitBin, "unshimmed git must be available");
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "Jig",
      GIT_AUTHOR_EMAIL: "jig@example.test",
      GIT_COMMITTER_NAME: "Jig",
      GIT_COMMITTER_EMAIL: "jig@example.test",
    };
    const run = (...args: string[]) => {
      const out = Bun.spawnSync([gitBin, ...args], { cwd: dir, env });
      expectSpawnExit(out, 0, `git ${args.join(" ")}`);
      return out.stdout.toString("utf8").trim();
    };
    const bareDir = join(dir, "sample", "widgets.git");
    mkdirSync(join(dir, "sample"), { recursive: true });
    run("init", "--bare", bareDir);
    run("clone", bareDir, "work");
    const work = join(dir, "work");
    const runWork = (...args: string[]) => {
      const out = Bun.spawnSync([gitBin, ...args], { cwd: work, env });
      expectSpawnExit(out, 0, `git ${args.join(" ")}`);
      return out.stdout.toString("utf8").trim();
    };
    runWork("checkout", "-b", "main");
    await Bun.write(join(work, "a.txt"), "base\n");
    runWork("add", "a.txt");
    runWork("commit", "-m", "base");
    const baseSha = runWork("rev-parse", "HEAD");
    runWork("push", "origin", "main");

    // Create a 1-parent squash commit on top of baseSha with our trailer lines.
    await Bun.write(join(work, "a.txt"), "squashed\n");
    runWork("add", "a.txt");
    runWork(
      "commit",
      "-m",
      `Ship widget (#7)\n\n${trailerOf("wish-squash-1")}`,
    );
    const squashSha = runWork("rev-parse", "HEAD");
    const parents = runWork(
      "rev-list",
      "--parents",
      "-n",
      "1",
      squashSha,
    ).split(" ");
    expect(parents).toEqual([squashSha, baseSha]);
    runWork("push", "origin", "main");

    // Publisher's gitRepository.prepare + isReverted + prepareFollowup work on the squashed merge commit.
    const cacheDir = join(dir, "cache");
    run("init", "--bare", cacheDir);
    const repo = gitRepository(
      cacheDir,
      "sample/widgets",
      {
        committer: { name: "Jig", email: "jig@example.test" },
        forge: {
          git: pathToFileURL(dir).href,
          api: ORIGIN,
        },
      },
      () => "fake-token",
    );
    await repo.prepare("main", squashSha);
    expect(await repo.isReverted(squashSha, 7)).toBe(false);

    const trackerDir = join(dir, "tracker");
    const filesDir = join(dir, "files");
    mkdirSync(filesDir, { recursive: true });
    const verdictText = JSON.stringify({
      mergeSha: squashSha,
      settledArms: [
        { armId: "tracker", status: "settled" },
        { armId: "deferrals", status: "settled" },
      ],
      summary: "Squash merge landed cleanly.",
    });
    const updatesText = JSON.stringify({
      updates: [
        {
          sourceInstanceId: "sample/widgets",
          itemId: "12",
          action: "comment",
          comment: "Closed via squashed merge.",
        },
        {
          sourceInstanceId: "sample/widgets",
          itemId: "12",
          action: "state-transition",
          state: "closed",
        },
      ],
    });
    await Bun.write(join(filesDir, "followup-verdict"), verdictText);
    await Bun.write(join(filesDir, "tracker-update"), updatesText);
    using trackerServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const { pathname } = new URL(request.url);
        if (pathname.endsWith("/pulls/7"))
          return Response.json({
            number: 7,
            body: "Closes #12",
            merged: true,
            merge_commit_sha: squashSha,
            merged_at: "2026-12-21T18:00:00Z",
            commits: 1,
            head: { ref: "jig/issue-12-1" },
            base: { ref: "main" },
          });
        if (pathname.endsWith("/issues/12"))
          return Response.json({
            number: 12,
            state: "open",
            updated_at: "2026-12-21T17:00:00Z",
            html_url: "https://github.com/sample/widgets/issues/12",
          });
        return Response.json([]);
      },
    });
    const { origin } = trackerServer.url;
    const tracker = githubTracker(origin, "sample/widgets", () => "fake-token");
    const prepared = await prepareFollowup(
      {
        workId: PULL,
        repo: "sample/widgets",
        attempt: 1,
        leaseId: "lease-1",
        evidenceRevision: 1,
        baseBranch: "main",
        baseSha: squashSha,
        authorityGeneration: 1,
        followup: { prNumber: 7 },
      },
      7,
      {
        workId: PULL,
        attempt: 1,
        evidenceRevision: 1,
        mergeSha: squashSha,
        settledArms: [],
        artifacts: [
          {
            artifactId: "followup-verdict",
            kind: "followup-verdict",
            relativePath: "followup-verdict",
            digest: digestOf(verdictText),
            sizeBytes: Buffer.byteLength(verdictText),
          },
          {
            artifactId: "tracker-update",
            kind: "tracker-update",
            relativePath: "tracker-update",
            digest: digestOf(updatesText),
            sizeBytes: Buffer.byteLength(updatesText),
          },
        ],
      } as unknown as Proposal,
      filesDir,
      {
        tracker,
        rules: async () => ({ ...closingRules("", false), baseSha: squashSha }),
        managedBase: "main",
        directory: trackerDir,
        origin: "https://github.com",
        isReverted: async () => await repo.isReverted(squashSha, 7),
        isTaken: async () => false,
      },
    );
    expect(prepared.followup.issue).toBe("12");
    expect(prepared.followup.writes.map(({ action }) => action)).toEqual([
      "comment",
      "state-transition",
    ]);

    // Reverting the 1-parent squash commit is detected by isReverted.
    runWork("revert", "--no-edit", squashSha);
    runWork("push", "origin", "main");
    await repo.prepare("main", squashSha);
    expect(await repo.isReverted(squashSha, 7)).toBe(true);

    // Hub settles the squashed merge wish and records the merged pull with SQUASH_SHA.
    await using hubEnv = await openHubWithPolicy();
    const requestId = await newWish(
      hubEnv.hub,
      hubEnv.headers,
      "squash-followup",
    );
    const { forge } = createStandIn({
      mergeCommitAllowed: false,
      squashMergeAllowed: true,
    });
    await hubEnv.tick(forge);
    expect((await firstControl(hubEnv.hub, hubEnv.headers)).wish).toMatchObject(
      { requestId, stage: "merged", mergeCommitSha: SQUASH_SHA },
    );

    // Verify readReadiness extracts the squashed merge commit SHA and Hub records the merged PR.
    const mergedReadiness = readReadiness(
      {
        ...hubEnv.pull,
        state: "MERGED",
        mergeCommit: { oid: SQUASH_SHA },
      },
      policyBlob(DEFAULT_POLICY_TEXT),
    );
    expect(mergedReadiness.mergeSha).toBe(SQUASH_SHA);
    const mergedAt = hubEnv.scratch.clock.now() + 1_000;
    await keepPull(
      hubEnv.hub,
      mergedAt,
      { coverage: "complete", events: [] },
      {
        facts: {
          state: "merged",
          headSha: HEAD,
          baseSha: BASE,
          isDraft: false,
          unresolvedThreadCount: 0,
          pullLabels: [],
          approvalEvidence: {
            baseRef: "main",
            coverage: "complete",
            events: [],
            forgeDecision: "none",
          },
        },
        readiness: {
          ...mergedReadiness,
          points: [],
        },
      },
    );
    const settled = hubEnv.hub.hub.workItem(PULL, ["1001"]);
    expect(settled?.item.state).toBe("merged");
    expect(settled?.open).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
