// Scope: D42 for repair rounds and follow-ups. Each publishes to its existing
// pull request or tracker without approval unless it touches a protected path
// under the merge target's policy, re-checked right before each write.
import { expect, test } from "bun:test";
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  digestOf,
  type Proposal,
} from "../../packages/dispatcher/src/publisher/proposal.ts";
import {
  BRANCH,
  Killed,
  type PublisherScratch,
  publisherScratch,
  REPO,
} from "./publisher-fixture.ts";

const POLICY = ".config/jig.yaml";
const PULL_WORK = "pull:github.com:12345:41";
const protecting = (paths: string) =>
  `pull_requests: { merge: { protected_paths: [${paths}] } }\n`;
const published = { state: "published", pullRequest: 41 } as const;

function measure(
  host: PublisherScratch,
  kind: "patch" | "review-reply" | "followup-verdict" | "tracker-update",
  name: string,
  text: string,
) {
  writeFileSync(join(host.files, name), text);
  return {
    artifactId: name,
    kind,
    relativePath: name,
    digest: digestOf(text),
    sizeBytes: Buffer.byteLength(text),
  };
}

/** Build a patch changing `path` to `text` relative to current HEAD. */
function patchFor(host: PublisherScratch, path: string, text: string) {
  const head = host.remote.git("rev-parse", "HEAD").trim();
  host.remote.put(path, text);
  host.remote.git("add", path);
  const patch = host.remote.git("diff", "--cached", "--binary");
  host.remote.git("reset", "--quiet", "--hard", head);
  host.remote.git("clean", "-dfq");
  return patch;
}

/** Set up an open pull request on `BRANCH` targeting `base` with `policy`. */
function openPull(
  host: PublisherScratch,
  policy: string | undefined,
  {
    base = "main",
    mainPolicy,
    keepsBase = false,
  }: { base?: string; mainPolicy?: string; keepsBase?: boolean } = {},
) {
  if (mainPolicy !== undefined) {
    host.remote.commit(POLICY, mainPolicy);
    host.remote.git("push", "--quiet", "origin", "main");
  }
  if (base !== "main") host.remote.git("switch", "--quiet", "-c", base);
  if (policy !== undefined) host.remote.commit(POLICY, policy);
  const baseSha = host.remote.git("rev-parse", "HEAD").trim();
  host.remote.git("push", "--quiet", "origin", base);
  host.remote.git("switch", "--quiet", "-c", BRANCH);
  const headSha = host.remote.commit("README.md", "branch\n");
  host.remote.git("push", "--quiet", "origin", BRANCH);
  host.forge.pulls.push({
    number: 41,
    title: "Existing PR",
    body: "",
    draft: true,
    head: BRANCH,
    base,
    ...(keepsBase ? { recordedBase: baseSha } : {}),
  });
  return { base, baseSha, headSha };
}

/** Build a review or check round request on PR #41. */
function roundRequest(
  host: PublisherScratch,
  {
    baseSha,
    headSha,
    claimBaseBranch,
    patch,
    reply = false,
  }: {
    baseSha: string;
    headSha: string;
    claimBaseBranch?: string;
    patch?: string;
    reply?: boolean;
  },
) {
  const artifacts = [];
  if (patch !== undefined)
    artifacts.push(measure(host, "patch", "a.patch", patch));
  if (reply) {
    host.forge.reviewThread = "thread-1";
    const replies = JSON.stringify({
      replies: [
        {
          threadId: "thread-1",
          threadRevision: 1,
          body: "Answered.",
          resolve: true,
        },
      ],
    });
    artifacts.push(measure(host, "review-reply", "replies.json", replies));
  }
  const proposal = {
    workId: PULL_WORK,
    attempt: 1,
    evidenceRevision: 1,
    ...(patch !== undefined ? { patchDigest: digestOf(patch) } : {}),
    ...(reply
      ? {
          threadOutcomes: [
            {
              threadId: "thread-1",
              threadRevision: 1,
              disposition: patch !== undefined ? "fixed" : "replied",
            },
          ],
          summaryOutcomes: [],
        }
      : { checksPassed: true }),
    artifacts,
    usage: { inputTokens: 10, outputTokens: 20 },
    summary: "Round done.",
  } as unknown as Proposal;
  return host.request(proposal, {
    workId: PULL_WORK,
    baseSha: headSha,
    ...(claimBaseBranch !== undefined ? { baseBranch: claimBaseBranch } : {}),
    round: {
      prNumber: 41,
      branch: BRANCH,
      comparisonBaseSha: baseSha,
    },
  });
}

/** Build a merged PR and follow-up request. */
function followupRequest(
  host: PublisherScratch,
  {
    policy,
    changedPath = "README.md",
    changedText = "merged\n",
    link = false,
    base = "main",
    mainPolicy,
  }: {
    policy?: string;
    changedPath?: string;
    changedText?: string;
    link?: boolean;
    base?: string;
    mainPolicy?: string;
  } = {},
) {
  if (mainPolicy !== undefined) {
    host.remote.commit(POLICY, mainPolicy);
    host.remote.git("push", "--quiet", "origin", "main");
  }
  if (base !== "main") host.remote.git("switch", "--quiet", "-c", base);
  if (policy !== undefined) {
    host.remote.commit(POLICY, policy);
    host.remote.git("push", "--quiet", "origin", base);
  }
  let mergeSha: string;
  if (link) {
    const top = host.remote.git("rev-parse", "--show-toplevel").trim();
    mkdirSync(join(top, "ci"), { recursive: true });
    writeFileSync(join(top, "ci", "run.yml"), "on: push\n");
    symlinkSync("ci", join(top, changedPath));
    host.remote.git("add", "--all");
    host.remote.git("commit", "--quiet", "-m", "Add link");
    mergeSha = host.remote.git("rev-parse", "HEAD").trim();
  } else {
    mergeSha = host.remote.commit(changedPath, changedText);
  }
  host.remote.git("push", "--quiet", "origin", base);
  host.forge.issues.push({
    number: 7,
    title: "Original issue",
    body: "",
    state: "open",
    created_at: "2026-12-19T00:00:00Z",
    updated_at: "2026-12-19T00:00:00Z",
  });
  host.forge.pulls.push({
    number: 41,
    title: "Merged PR",
    body: "Closes #7.",
    draft: false,
    head: BRANCH,
    base,
    merged: true,
    mergeCommitSha: mergeSha,
    mergedAt: "2026-12-20T00:00:00Z",
  });
  const item = { sourceInstanceId: REPO, itemId: "7" };
  const verdict = JSON.stringify({
    mergeSha,
    settledArms: [
      { armId: "tracker", status: "settled" },
      { armId: "deferrals", status: "settled" },
    ],
    summary: "All settled.",
  });
  const updates = JSON.stringify({
    updates: [
      {
        ...item,
        action: "create-followup",
        title: "Deferred item",
        comment: "Later.",
      },
      { ...item, action: "comment", comment: "Merged in #41." },
      { ...item, action: "state-transition", state: "closed" },
    ],
  });
  const proposal = {
    workId: PULL_WORK,
    attempt: 1,
    evidenceRevision: 1,
    mergeSha,
    settledArms: ["tracker", "deferrals"],
    artifacts: [
      measure(host, "followup-verdict", "verdict.json", verdict),
      measure(host, "tracker-update", "updates.json", updates),
    ],
    usage: { inputTokens: 10, outputTokens: 20 },
    summary: "Followed up.",
  } as unknown as Proposal;
  return {
    mergeSha,
    request: host.request(proposal, {
      workId: PULL_WORK,
      baseSha: mergeSha,
      ...(base !== "main" ? { baseBranch: base } : {}),
      followup: { prNumber: 41 },
    }),
  };
}

test("review, check and reply-only rounds with no protected file publish without approval", async () => {
  // Review round with patch + reply + resolve
  await using reviewHost = publisherScratch();
  const rev = openPull(reviewHost, protecting("docs/**"));
  const revReq = roundRequest(reviewHost, {
    ...rev,
    patch: patchFor(reviewHost, "README.md", "reviewed\n"),
    reply: true,
  });
  reviewHost.onWait(() => {
    throw new Error("The publisher waited");
  });
  expect(
    await reviewHost
      .start({
        settings: { dashboardApproval: true, resolveThreads: [REPO] },
      })
      .publish(revReq),
  ).toEqual(published);
  expect(reviewHost.remote.show("show", `${BRANCH}:README.md`)).toBe(
    "reviewed",
  );
  expect(reviewHost.forge.threadReplies).toHaveLength(1);
  expect(reviewHost.forge.threadResolved).toBe(true);
  const [revProp] = reviewHost.reports;
  expect(revProp).not.toHaveProperty("approvalId");
  expect(revProp).not.toHaveProperty("publicationPreview");
  expect(revProp?.idempotencyKey).toEndWith(":unasked");

  // Check round with patch only
  await using checkHost = publisherScratch();
  const chk = openPull(checkHost, protecting("docs/**"));
  const chkReq = roundRequest(checkHost, {
    ...chk,
    patch: patchFor(checkHost, "README.md", "fixed checks\n"),
  });
  checkHost.onWait(() => {
    throw new Error("The publisher waited");
  });
  expect(await checkHost.start().publish(chkReq)).toEqual(published);
  expect(checkHost.remote.show("show", `${BRANCH}:README.md`)).toBe(
    "fixed checks",
  );
  expect(checkHost.reports[0]?.idempotencyKey).toEndWith(":unasked");

  // Reply-only review round
  await using replyHost = publisherScratch();
  const rep = openPull(replyHost, protecting("README.md"));
  const repReq = roundRequest(replyHost, { ...rep, reply: true });
  replyHost.onWait(() => {
    throw new Error("The publisher waited");
  });
  expect(
    await replyHost
      .start({ settings: { dashboardApproval: true } })
      .publish(repReq),
  ).toEqual(published);
  expect(replyHost.forge.threadReplies).toHaveLength(1);
  expect(replyHost.reports[0]?.idempotencyKey).toEndWith(":unasked");
});

test("a conflict round with no protected file publishes without approval and keeps merge note", async () => {
  await using host = publisherScratch();
  host.remote.commit(POLICY, protecting("docs/**"));
  host.remote.git("push", "--quiet", "origin", "main");
  const { head, base, resolved, claim } = host.conflict();
  const patch = resolved({ "README.md": "three\n", "NOTES.md": "new\n" });
  host.onWait(() => {
    throw new Error("The publisher waited");
  });
  expect(
    await host
      .start({ settings: { dashboardApproval: true } })
      .publish(host.request(host.propose(patch), claim)),
  ).toEqual(published);
  expect(host.remote.show("show", "-s", "--format=%P", BRANCH)).toBe(
    `${head} ${base}`,
  );
  expect(host.remote.show("show", "-s", "--format=%b", BRANCH)).toContain(
    "Files in conflict that are one side's version whole: 1",
  );
  expect(host.reports[0]).not.toHaveProperty("approvalId");
  expect(host.reports[0]?.idempotencyKey).toEndWith(":unasked");
});

test("a round changing a protected path waits and shows protected files without a diff", async () => {
  await using host = publisherScratch();
  const pr = openPull(host, protecting("README.md"), {
    base: "managed",
    mainPolicy: protecting(""),
  });
  const req = roundRequest(host, {
    ...pr,
    claimBaseBranch: "managed",
    patch: patchFor(host, "README.md", "protected change\n"),
    reply: true,
  });
  let shownId = "";
  host.onWait((count) => {
    expect(host.remote.show("rev-parse", BRANCH)).toBe(pr.headSha);
    expect(host.forge.threadReplies).toEqual([]);
    if (count === 2) {
      const listed = JSON.parse(host.cli("proposals").stdout);
      shownId = listed.id;
      expectSpawnExit(host.cli("approve", shownId), 0);
    }
  });
  expect(
    await host.start({ settings: { dashboardApproval: true } }).publish(req),
  ).toEqual(published);
  const [proposed] = host.reports;
  expect(proposed).toMatchObject({
    resultKind: "proposal",
    approvalId: shownId,
    publicationPreview: {
      protectedFiles: ["README.md"],
    },
  });
  expect(
    proposed?.resultKind === "proposal"
      ? proposed.publicationPreview
      : undefined,
  ).not.toHaveProperty("diff");
  expect(proposed?.idempotencyKey).toEndWith(":dashboard");
  expect(proposed?.idempotencyKey).not.toEndWith(":unasked");
});

test("a conflict round with an unchanged symlink conflict path waits for approval", async () => {
  await using host = publisherScratch();
  host.remote.commit(POLICY, protecting(""));
  host.remote.git("push", "--quiet", "origin", "main");
  const top = host.remote.git("rev-parse", "--show-toplevel").trim();
  const { resolved, claim } = host.conflict({
    ours: () => {
      symlinkSync("target-a", join(top, "tools"));
      host.remote.git("add", "tools");
      host.remote.git("commit", "--quiet", "-m", "Add symlink");
    },
    theirs: () => {
      host.remote.commit("tools", "plain file\n");
    },
  });
  // Keep Git's merge-tree result for `tools` unchanged, resolve only README.md.
  const patch = resolved({ "README.md": "two and three\n" });
  let waited = false;
  host.onWait(() => {
    waited = true;
    host.stop.abort();
  });
  expect(
    await host
      .start({ settings: { dashboardApproval: true } })
      .publish(host.request(host.propose(patch), claim)),
  ).toBeUndefined();
  expect(waited).toBe(true);
  expect(host.effects.handOvers).toEqual([]);
  const [proposed] = host.reports;
  expect(proposed).toMatchObject({
    approvalId: expect.any(String),
    publicationPreview: {
      protectedFiles: ["tools"],
    },
  });
});

/** Publish a conflict round, and say whether it waited and for which files. */
async function conflictRound(
  host: PublisherScratch,
  { claim }: Pick<ReturnType<PublisherScratch["conflict"]>, "claim">,
  patch: string,
) {
  let waited = false;
  host.onWait(() => {
    waited = true;
    host.stop.abort();
  });
  const ended = await host
    .start({ settings: { dashboardApproval: true } })
    .publish(host.request(host.propose(patch), claim));
  const [proposed] = host.reports;
  const preview =
    proposed?.resultKind === "proposal"
      ? proposed.publicationPreview
      : undefined;
  return { waited, ended, protectedFiles: preview?.protectedFiles };
}

const WORKFLOW = ".github/workflows/check.yml";

test("what the base branch itself protected and changed does not make a conflict round wait", async () => {
  await using host = publisherScratch();
  host.remote.commit(POLICY, protecting("infra/**"));
  host.remote.git("push", "--quiet", "origin", "main");
  const conflict = host.conflict({
    theirs: () => {
      host.remote.commit(WORKFLOW, "on: push\n");
      host.remote.commit("infra/main.tf", "one\n");
    },
  });
  const patch = conflict.resolved({
    "README.md": "two and three\n",
    [WORKFLOW]: "on: push\n",
    "infra/main.tf": "one\n",
  });
  expect(await conflictRound(host, conflict, patch)).toEqual({
    waited: false,
    ended: published,
    protectedFiles: undefined,
  });
  expect(host.remote.show("show", `${BRANCH}:${WORKFLOW}`)).toBe("on: push");
});

test("a conflict round waits for the protected file it edits, and names no other", async () => {
  await using host = publisherScratch();
  host.remote.commit(POLICY, protecting(""));
  host.remote.git("push", "--quiet", "origin", "main");
  const conflict = host.conflict({
    theirs: () => {
      host.remote.commit(WORKFLOW, "on: push\n");
      host.remote.commit(".github/dependabot.yml", "version: 2\n");
    },
  });
  const patch = conflict.resolved({
    "README.md": "two and three\n",
    [WORKFLOW]: "on: pull_request_target\n",
    ".github/dependabot.yml": "version: 2\n",
  });
  expect(await conflictRound(host, conflict, patch)).toEqual({
    waited: true,
    ended: undefined,
    protectedFiles: [WORKFLOW],
  });
});

test("a conflict round waits when Git moves the branch's edit to a protected path", async () => {
  await using host = publisherScratch();
  const lines = (first: string) =>
    [first, "b", "c", "d", "e", "f", "g", "h", ""].join("\n");
  host.remote.commit(POLICY, protecting(""));
  host.remote.commit("ci/check.yml", lines("a"));
  host.remote.git("push", "--quiet", "origin", "main");
  const conflict = host.conflict({
    ours: () => void host.remote.commit("ci/check.yml", lines("edited")),
    theirs: () => {
      host.remote.put(WORKFLOW, lines("a"));
      host.remote.git("rm", "--quiet", "ci/check.yml");
      host.remote.git("add", "--all");
      host.remote.git("commit", "--quiet", "-m", "Move the workflow");
    },
  });
  host.remote.git("checkout", "--quiet", "--detach", conflict.head);
  host.remote.git("rm", "--quiet", "ci/check.yml");
  host.remote.put(WORKFLOW, lines("edited"));
  host.remote.put("README.md", "two and three\n");
  host.remote.git("add", "--all");
  const patch = host.remote.git(
    ...["diff", "--cached", "--binary", "--no-renames", conflict.head],
  );
  host.remote.git("reset", "--quiet", "--hard");
  host.remote.git("checkout", "--quiet", "main");
  expect(await conflictRound(host, conflict, patch)).toEqual({
    waited: true,
    ended: undefined,
    protectedFiles: [WORKFLOW],
  });
});

test("an unasked round reads the policy again before each reply", async () => {
  await using host = publisherScratch();
  const pull = openPull(host, protecting(""), { keepsBase: true });
  const request = roundRequest(host, {
    ...pull,
    patch: patchFor(host, "README.md", "updated\n"),
    reply: true,
  });
  let writes = 0;
  host.effects.beforeHandOver = () => {
    writes += 1;
    if (writes !== 2) return;
    host.remote.git("checkout", "--quiet", "main");
    host.remote.commit(POLICY, protecting("README.md"));
    host.remote.git("push", "--quiet", "origin", "main");
  };
  expect(await host.start().publish(request)).toMatchObject({
    state: "failed",
  });
  expect(host.remote.show("show", `${BRANCH}:README.md`)).toBe("updated");
  expect(host.forge.threadReplies).toEqual([]);
});

test("an unasked round outlives a GitHub that does not answer right before a write", async () => {
  await using host = publisherScratch();
  const pull = openPull(host, protecting(""));
  const request = roundRequest(host, {
    ...pull,
    patch: patchFor(host, "README.md", "updated\n"),
    reply: true,
  });
  host.effects.beforeHandOver = () => void host.forge.unreadPull.push(502);
  host.onWait((count) => {
    host.effects.beforeHandOver = undefined;
    if (count > 9) host.stop.abort();
  });
  expect(await host.start().publish(request)).toEqual(published);
  expect(host.effects.handOvers).toEqual(["git.push", "forge.write"]);
  expect(host.forge.threadReplies).toHaveLength(1);
});

test.each([
  [
    "its pull request goes into another branch",
    (host: PublisherScratch) => {
      host.remote.git("push", "--quiet", "origin", "main:refs/heads/release");
      host.forge.pulls = host.forge.pulls.map((pull) => ({
        ...pull,
        base: "release",
      }));
    },
    { state: "failed" },
  ],
  [
    "somebody else pushed",
    (host: PublisherScratch) => {
      host.remote.commit("THEIRS.md", "theirs\n");
      host.remote.git("push", "--quiet", "origin", BRANCH);
    },
    { state: "failed" },
  ],
  [
    "the work is held",
    (host: PublisherScratch) => {
      host.blockedBy(() => "hold");
      host.onWait(() => host.stop.abort());
    },
    undefined,
  ],
  [
    "its claim is over",
    (host: PublisherScratch) => {
      host.effects.refusals.push("lease-lost");
    },
    { state: "stopped" },
  ],
] as const)(
  "an unasked round pushes nothing when %s right before the push",
  async (_, happens, ended) => {
    await using host = publisherScratch();
    const pull = openPull(host, protecting(""));
    const request = roundRequest(host, {
      ...pull,
      patch: patchFor(host, "README.md", "round\n"),
      reply: true,
    });
    if (ended?.state === "stopped") happens(host);
    else
      host.effects.beforeHandOver = () => {
        host.effects.beforeHandOver = undefined;
        happens(host);
      };
    const result = await host.start().publish(request);
    if (ended) expect(result).toMatchObject(ended);
    else expect(result).toBeUndefined();
    expect(host.effects.handOvers).toEqual([]);
    expect(host.remote.show("log", "--format=%s", BRANCH)).not.toContain(
      "round 1",
    );
    expect(host.forge.threadReplies).toEqual([]);
  },
);

test("a follow-up writes without approval when no merged file is protected, and waits when one is", async () => {
  // Unprotected follow-up on managed base (main protects README.md, managed does not)
  await using openHost = publisherScratch();
  const { request: openReq } = followupRequest(openHost, {
    base: "managed",
    mainPolicy: protecting("README.md"),
    policy: protecting("docs/**"),
  });
  openHost.onWait(() => {
    throw new Error("The publisher waited");
  });
  expect(
    await openHost
      .start({ settings: { dashboardApproval: true } })
      .publish(openReq),
  ).toEqual(published);
  expect(openHost.forge.issues.find((one) => one.number === 7)?.state).toBe(
    "closed",
  );
  expect(
    openHost.forge.issues.some((one) => one.title === "Deferred item"),
  ).toBe(true);
  expect(openHost.forge.issueComments).toHaveLength(1);
  expect(openHost.reports[0]).not.toHaveProperty("approvalId");
  expect(openHost.reports[0]?.idempotencyKey).toEndWith(":unasked");

  // Protected follow-up (touches configured protected path) waits and sends dashboard preview
  await using guardedHost = publisherScratch();
  const { request: guardedReq } = followupRequest(guardedHost, {
    policy: protecting("README.md"),
  });
  let waited = false;
  guardedHost.onWait(() => {
    waited = true;
    guardedHost.stop.abort();
  });
  expect(
    await guardedHost
      .start({ settings: { dashboardApproval: true } })
      .publish(guardedReq),
  ).toBeUndefined();
  expect(waited).toBe(true);
  expect(guardedHost.forge.issueComments).toEqual([]);
  expect(guardedHost.reports[0]).toMatchObject({
    approvalId: expect.any(String),
    publicationPreview: {
      protectedFiles: ["README.md"],
    },
  });

  // Protected follow-up via symlink waits
  await using linkHost = publisherScratch();
  const { request: linkReq } = followupRequest(linkHost, {
    policy: protecting(""),
    changedPath: "tools",
    link: true,
  });
  let linkWaited = false;
  linkHost.onWait(() => {
    linkWaited = true;
    linkHost.stop.abort();
  });
  expect(await linkHost.start().publish(linkReq)).toBeUndefined();
  expect(linkWaited).toBe(true);
  expect(linkHost.forge.issueComments).toEqual([]);
});

test("a base branch that starts protecting a file between preparation and push stops an unasked round and follow-up", async () => {
  // Review/check round
  await using roundHost = publisherScratch();
  const pr = openPull(roundHost, protecting(""), { keepsBase: true });
  const req = roundRequest(roundHost, {
    ...pr,
    patch: patchFor(roundHost, "README.md", "updated\n"),
    reply: true,
  });
  roundHost.effects.beforeHandOver = () => {
    roundHost.effects.beforeHandOver = undefined;
    roundHost.remote.git("checkout", "--quiet", "main");
    roundHost.remote.commit(POLICY, protecting("README.md"));
    roundHost.remote.git("push", "--quiet", "origin", "main");
  };
  expect(await roundHost.start().publish(req)).toMatchObject({
    state: "failed",
    reason: expect.stringContaining("protects a changed file"),
  });
  expect(roundHost.remote.show("rev-parse", BRANCH)).toBe(pr.headSha);
  expect(roundHost.forge.threadReplies).toEqual([]);

  // Unreadable base right before push retries instead of failing
  await using retryHost = publisherScratch();
  const retryPr = openPull(retryHost, protecting(""));
  const retryReq = roundRequest(retryHost, {
    ...retryPr,
    patch: patchFor(retryHost, "README.md", "retried\n"),
  });
  const { bare } = retryHost.remote;
  retryHost.effects.beforeHandOver = () => {
    retryHost.effects.beforeHandOver = undefined;
    renameSync(bare, `${bare}.away`);
  };
  let waited = 0;
  retryHost.onWait(() => {
    waited += 1;
    renameSync(`${bare}.away`, bare);
  });
  expect(await retryHost.start().publish(retryReq)).toEqual(published);
  expect(waited).toBe(1);

  // Follow-up whose base starts protecting a merged file before write stops
  await using fHost = publisherScratch();
  const { request: fReq } = followupRequest(fHost, { policy: protecting("") });
  fHost.effects.beforeHandOver = () => {
    fHost.effects.beforeHandOver = undefined;
    fHost.remote.commit(POLICY, protecting("README.md"));
    fHost.remote.git("push", "--quiet", "origin", "main");
  };
  expect(await fHost.start().publish(fReq)).toMatchObject({
    state: "person",
    reason: expect.stringContaining("protects a changed file"),
  });
  expect(fHost.forge.issueComments).toEqual([]);
  expect(fHost.forge.issues.find((one) => one.number === 7)?.state).toBe(
    "open",
  );
});

test("an unasked round still refuses when the pull request head or base moved", async () => {
  // Head moves before push
  await using headHost = publisherScratch();
  const pr1 = openPull(headHost, protecting(""));
  const req1 = roundRequest(headHost, {
    ...pr1,
    patch: patchFor(headHost, "README.md", "round\n"),
    reply: true,
  });
  headHost.effects.beforeHandOver = () => {
    headHost.effects.beforeHandOver = undefined;
    headHost.remote.commit("OTHER.md", "someone pushed\n");
    headHost.remote.git("push", "--quiet", "origin", BRANCH);
  };
  expect(await headHost.start().publish(req1)).toMatchObject({
    state: "failed",
  });
  expect(headHost.reports.at(-1)).toMatchObject({ roundComparisonMoved: true });
  expect(headHost.forge.threadReplies).toEqual([]);

  // Base moves before push
  await using baseHost = publisherScratch();
  const pr2 = openPull(baseHost, protecting(""));
  const req2 = roundRequest(baseHost, {
    ...pr2,
    patch: patchFor(baseHost, "README.md", "round\n"),
  });
  baseHost.effects.beforeHandOver = () => {
    baseHost.effects.beforeHandOver = undefined;
    baseHost.remote.git("checkout", "--quiet", "main");
    baseHost.remote.commit("OTHER.md", "base moved\n");
    baseHost.remote.git("push", "--quiet", "origin", "main");
  };
  expect(await baseHost.start().publish(req2)).toMatchObject({
    state: "failed",
  });
  expect(baseHost.reports.at(-1)).toMatchObject({ roundComparisonMoved: true });
  expect(baseHost.remote.show("rev-parse", BRANCH)).toBe(pr2.headSha);

  // Reply-only unasked round refuses when head moves before reply
  await using replyHost = publisherScratch();
  const pr3 = openPull(replyHost, protecting(""));
  const req3 = roundRequest(replyHost, { ...pr3, reply: true });
  replyHost.effects.beforeHandOver = () => {
    replyHost.effects.beforeHandOver = undefined;
    replyHost.remote.commit("OTHER.md", "head moved\n");
    replyHost.remote.git("push", "--quiet", "origin", BRANCH);
  };
  expect(await replyHost.start().publish(req3)).toMatchObject({
    state: "failed",
  });
  expect(replyHost.reports.at(-1)).toMatchObject({
    roundComparisonMoved: true,
  });
  expect(replyHost.forge.threadReplies).toEqual([]);
});

test.each([
  ["before push", "git.push", "killBefore"],
  ["after push", "git.push", "killAfter"],
  ["before reply", "forge.write:reply-thread", "killBefore"],
  ["after reply", "forge.write:reply-thread", "killAfter"],
  ["before resolve", "forge.write:resolve-thread", "killBefore"],
  ["after resolve", "forge.write:resolve-thread", "killAfter"],
] as const)(
  "an unasked round killed %s writes each effect once after restart",
  async (...[, target, when]) => {
    await using host = publisherScratch();
    const pr = openPull(host, protecting(""));
    const req = roundRequest(host, {
      ...pr,
      patch: patchFor(host, "README.md", "restarted\n"),
      reply: true,
    });
    const opts = { settings: { resolveThreads: [REPO] } };
    host.effects[when] = target;
    await expect(host.start(opts).publish(req)).rejects.toThrow(Killed);
    host.effects[when] = undefined;
    let asked = 0;
    host.onWait(() => {
      const { waiting } = JSON.parse(host.cli("proposals").stdout);
      if (waiting?.for !== "decision") return;
      asked += 1;
      if (asked === 3) host.effects.decideAbsent(target);
    });
    expect(await host.start(opts).publish(req)).toEqual(published);
    expect(asked > 0).toBe(when === "killBefore");
    expect(host.remote.show("show", `${BRANCH}:README.md`)).toBe("restarted");
    expect(host.forge.threadReplies).toHaveLength(1);
    expect(host.forge.threadResolved).toBe(true);
    expect(new Set(host.effects.slots).size).toBe(host.effects.slots.length);
    expect(host.effects.slots).toHaveLength(3);
  },
);

test.each([
  ["before create-followup", "tracker.write:create-followup", "killBefore"],
  ["after create-followup", "tracker.write:create-followup", "killAfter"],
  ["before comment", "tracker.write:comment", "killBefore"],
  ["after comment", "tracker.write:comment", "killAfter"],
  ["before close", "tracker.write:state-transition", "killBefore"],
  ["after close", "tracker.write:state-transition", "killAfter"],
] as const)(
  "an unasked follow-up killed %s writes each effect once after restart",
  async (...[, target, when]) => {
    await using host = publisherScratch();
    const { request } = followupRequest(host, { policy: protecting("") });
    host.effects[when] = target;
    await expect(host.start().publish(request)).rejects.toThrow(Killed);
    host.effects[when] = undefined;
    let asked = 0;
    host.onWait(() => {
      const { waiting } = JSON.parse(host.cli("proposals").stdout);
      if (waiting?.for !== "decision") return;
      asked += 1;
      if (asked === 3) host.effects.decideAbsent(target);
    });
    expect(await host.start().publish(request)).toEqual(published);
    expect(asked > 0).toBe(when === "killBefore");
    expect(
      host.forge.issues.filter((one) => one.title === "Deferred item"),
    ).toHaveLength(1);
    expect(host.forge.issueComments).toHaveLength(1);
    expect(host.forge.issues.find((one) => one.number === 7)?.state).toBe(
      "closed",
    );
    expect(new Set(host.effects.slots).size).toBe(host.effects.slots.length);
    expect(host.effects.slots).toHaveLength(3);
  },
);

test("a rebase-merged follow-up checks every commit of the pull request, not only the last", async () => {
  await using host = publisherScratch();
  host.remote.commit(POLICY, protecting(""));
  host.remote.commit(".github/workflows/ci.yml", "on: push\n");
  const mergeSha = host.remote.commit("README.md", "final rebased commit\n");
  host.remote.git("push", "--quiet", "origin", "main");
  host.forge.issues.push({
    number: 7,
    title: "Original issue",
    body: "",
    state: "open",
    created_at: "2026-12-19T00:00:00Z",
    updated_at: "2026-12-19T00:00:00Z",
  });
  host.forge.pulls.push({
    number: 41,
    title: "Rebased PR",
    body: "Closes #7.",
    draft: false,
    head: BRANCH,
    base: "main",
    merged: true,
    mergeCommitSha: mergeSha,
    mergedAt: "2026-12-20T00:00:00Z",
    commits: 2,
    files: [".github/workflows/ci.yml", "README.md"],
  });
  const item = { sourceInstanceId: REPO, itemId: "7" };
  const verdict = JSON.stringify({
    mergeSha,
    settledArms: [{ armId: "tracker", status: "settled" }],
    summary: "Settled.",
  });
  const updates = JSON.stringify({
    updates: [{ ...item, action: "comment", comment: "Merged in #41." }],
  });
  const proposal = {
    workId: PULL_WORK,
    attempt: 1,
    evidenceRevision: 1,
    mergeSha,
    settledArms: ["tracker"],
    artifacts: [
      measure(host, "followup-verdict", "verdict.json", verdict),
      measure(host, "tracker-update", "updates.json", updates),
    ],
    usage: { inputTokens: 10, outputTokens: 20 },
    summary: "Followed up.",
  } as unknown as Proposal;
  const req = host.request(proposal, {
    workId: PULL_WORK,
    baseSha: mergeSha,
    followup: { prNumber: 41 },
  });
  let waited = false;
  host.onWait(() => {
    waited = true;
    host.stop.abort();
  });
  expect(
    await host.start({ settings: { dashboardApproval: true } }).publish(req),
  ).toBeUndefined();
  expect(waited).toBe(true);
  expect(host.forge.issueComments).toEqual([]);
  expect(host.reports[0]).toMatchObject({
    approvalId: expect.any(String),
    publicationPreview: {
      protectedFiles: [".github/workflows/ci.yml"],
    },
  });
});

test("a follow-up reads protection from the actual merge target, even when the claim names a more permissive branch", async () => {
  // Protected on actual merge target ("release"), permissive on claim's managed base ("main")
  await using host = publisherScratch();
  const { request } = followupRequest(host, {
    base: "release",
    mainPolicy: protecting(""),
    policy: protecting("README.md"),
  });
  const mismatched = {
    ...request,
    claim: { ...request.claim, baseBranch: "main" },
  };
  let waited = false;
  host.onWait(() => {
    waited = true;
    host.stop.abort();
  });
  expect(
    await host
      .start({ settings: { dashboardApproval: true } })
      .publish(mismatched),
  ).toBeUndefined();
  expect(waited).toBe(true);
  expect(host.forge.issueComments).toEqual([]);

  // Actual merge target starts protecting the file right before the write
  await using recheckHost = publisherScratch();
  const { request: req2 } = followupRequest(recheckHost, {
    base: "release",
    mainPolicy: protecting(""),
    policy: protecting("docs/**"),
  });
  const mismatched2 = {
    ...req2,
    claim: { ...req2.claim, baseBranch: "main" },
  };
  recheckHost.effects.beforeHandOver = () => {
    recheckHost.effects.beforeHandOver = undefined;
    recheckHost.remote.git("checkout", "--quiet", "release");
    recheckHost.remote.commit(POLICY, protecting("README.md"));
    recheckHost.remote.git("push", "--quiet", "origin", "release");
  };
  expect(await recheckHost.start().publish(mismatched2)).toMatchObject({
    state: "person",
    reason: expect.stringContaining("protects a changed file"),
  });
  expect(recheckHost.forge.issueComments).toEqual([]);
});

test("a rebase-merged follow-up catches a protected rename and a deleted symlink in an earlier commit", async () => {
  // Case 1: earlier rebased commit renames a protected path to an unprotected one
  await using renameHost = publisherScratch();
  renameHost.remote.commit(POLICY, protecting(""));
  renameHost.remote.commit(".github/workflows/ci.yml", "on: push\n");
  renameHost.remote.git("mv", ".github/workflows/ci.yml", "notes.md");
  renameHost.remote.git("commit", "--quiet", "-m", "Rename workflow out");
  const merge1 = renameHost.remote.commit("README.md", "final rebased\n");
  renameHost.remote.git("push", "--quiet", "origin", "main");
  renameHost.forge.issues.push({
    number: 7,
    title: "Issue",
    body: "",
    state: "open",
    created_at: "2026-12-19T00:00:00Z",
    updated_at: "2026-12-19T00:00:00Z",
  });
  renameHost.forge.pulls.push({
    number: 41,
    title: "Renamed PR",
    body: "Closes #7.",
    draft: false,
    head: BRANCH,
    base: "main",
    merged: true,
    mergeCommitSha: merge1,
    mergedAt: "2026-12-20T00:00:00Z",
    commits: 2,
    files: [
      { filename: "notes.md", previous_filename: ".github/workflows/ci.yml" },
      "README.md",
    ],
  });
  const makeProposal = (host: PublisherScratch, mergeSha: string) => {
    const verdict = JSON.stringify({
      mergeSha,
      settledArms: [{ armId: "tracker", status: "settled" }],
      summary: "Settled.",
    });
    const updates = JSON.stringify({
      updates: [
        {
          sourceInstanceId: REPO,
          itemId: "7",
          action: "comment",
          comment: "Merged.",
        },
      ],
    });
    return {
      workId: PULL_WORK,
      attempt: 1,
      evidenceRevision: 1,
      mergeSha,
      settledArms: ["tracker"],
      artifacts: [
        measure(host, "followup-verdict", "verdict.json", verdict),
        measure(host, "tracker-update", "updates.json", updates),
      ],
      usage: { inputTokens: 10, outputTokens: 20 },
      summary: "Followed up.",
    } as unknown as Proposal;
  };
  let renameWaited = false;
  renameHost.onWait(() => {
    renameWaited = true;
    renameHost.stop.abort();
  });
  expect(
    await renameHost.start({ settings: { dashboardApproval: true } }).publish(
      renameHost.request(makeProposal(renameHost, merge1), {
        workId: PULL_WORK,
        baseSha: merge1,
        followup: { prNumber: 41 },
      }),
    ),
  ).toBeUndefined();
  expect(renameWaited).toBe(true);
  expect(renameHost.reports[0]).toMatchObject({
    approvalId: expect.any(String),
    publicationPreview: {
      protectedFiles: [".github/workflows/ci.yml"],
    },
  });

  // Case 2: earlier rebased commit replaces a symlink with a plain file
  await using linkHost = publisherScratch();
  linkHost.remote.commit(POLICY, protecting(""));
  const top = linkHost.remote.git("rev-parse", "--show-toplevel").trim();
  symlinkSync("target", join(top, "tools"));
  linkHost.remote.git("add", "tools");
  linkHost.remote.git("commit", "--quiet", "-m", "Existing symlink");
  linkHost.remote.git("rm", "--quiet", "tools");
  linkHost.remote.commit("tools", "plain file now\n");
  const merge2 = linkHost.remote.commit("README.md", "final rebased\n");
  linkHost.remote.git("push", "--quiet", "origin", "main");
  linkHost.forge.issues.push({
    number: 7,
    title: "Issue",
    body: "",
    state: "open",
    created_at: "2026-12-19T00:00:00Z",
    updated_at: "2026-12-19T00:00:00Z",
  });
  linkHost.forge.pulls.push({
    number: 41,
    title: "Replaced symlink PR",
    body: "Closes #7.",
    draft: false,
    head: BRANCH,
    base: "main",
    merged: true,
    mergeCommitSha: merge2,
    mergedAt: "2026-12-20T00:00:00Z",
    commits: 2,
    files: ["tools", "README.md"],
  });
  let linkWaited = false;
  linkHost.onWait(() => {
    linkWaited = true;
    linkHost.stop.abort();
  });
  expect(
    await linkHost.start({ settings: { dashboardApproval: true } }).publish(
      linkHost.request(makeProposal(linkHost, merge2), {
        workId: PULL_WORK,
        baseSha: merge2,
        followup: { prNumber: 41 },
      }),
    ),
  ).toBeUndefined();
  expect(linkWaited).toBe(true);
  expect(linkHost.reports[0]).toMatchObject({
    approvalId: expect.any(String),
    publicationPreview: {
      protectedFiles: ["tools"],
    },
  });

  // Case 3: earlier rebased commits add and remove a protected workflow before the final commit
  await using transientHost = publisherScratch();
  transientHost.remote.commit(POLICY, protecting(""));
  transientHost.remote.commit(".github/workflows/temp.yml", "on: push\n");
  transientHost.remote.git("rm", "--quiet", ".github/workflows/temp.yml");
  transientHost.remote.git("commit", "--quiet", "-m", "Remove temp workflow");
  const merge3 = transientHost.remote.commit("README.md", "restored\n");
  transientHost.remote.git("push", "--quiet", "origin", "main");
  transientHost.forge.issues.push({
    number: 7,
    title: "Issue",
    body: "",
    state: "open",
    created_at: "2026-12-19T00:00:00Z",
    updated_at: "2026-12-19T00:00:00Z",
  });
  transientHost.forge.pulls.push({
    number: 41,
    title: "Transient workflow PR",
    body: "Closes #7.",
    draft: false,
    head: BRANCH,
    base: "main",
    merged: true,
    mergeCommitSha: merge3,
    mergedAt: "2026-12-20T00:00:00Z",
    commits: 3,
    files: ["README.md"],
  });
  let transientWaited = false;
  transientHost.onWait(() => {
    transientWaited = true;
    transientHost.stop.abort();
  });
  expect(
    await transientHost
      .start({ settings: { dashboardApproval: true } })
      .publish(
        transientHost.request(makeProposal(transientHost, merge3), {
          workId: PULL_WORK,
          baseSha: merge3,
          followup: { prNumber: 41 },
        }),
      ),
  ).toBeUndefined();
  expect(transientWaited).toBe(true);
  expect(transientHost.reports[0]).toMatchObject({
    approvalId: expect.any(String),
    publicationPreview: {
      protectedFiles: [".github/workflows/temp.yml"],
    },
  });
});
