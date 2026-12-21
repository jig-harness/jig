// Scope: D42 for follow-ups. One writes to the tracker without approval unless
// the merged pull request touched a protected path under its merge target's
// policy, read again right before each write.
import { expect, test } from "bun:test";
import { renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import type { Proposal } from "../../packages/dispatcher/src/publisher/proposal.ts";
import {
  BRANCH,
  Killed,
  type PublisherScratch,
  publisherScratch,
  REPO,
} from "./publisher-fixture.ts";
import {
  POLICY,
  PULL_WORK,
  protecting,
  published,
  measure,
  patchFor,
  openPull,
  roundRequest,
  followupRequest,
} from "./publisher-rounds-fixture.ts";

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

test("new base protection asks again for a round and stops an unasked follow-up", async () => {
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
  roundHost.onWait(() => {
    expect(roundHost.remote.show("rev-parse", BRANCH)).toBe(pr.headSha);
    expect(roundHost.forge.threadReplies).toEqual([]);
    const { id } = JSON.parse(roundHost.cli("proposals").stdout);
    expectSpawnExit(roundHost.cli("approve", id), 0);
  });
  expect(await roundHost.start().publish(req)).toEqual(published);
  expect(roundHost.reports).toMatchObject([
    { resultKind: "proposal" },
    { resultKind: "proposal", approvalId: expect.any(String) },
    { resultKind: "terminal", outcome: "completed" },
  ]);

  // Unreadable base right before push retries instead of failing
  await using retryHost = publisherScratch();
  const retryPr = openPull(retryHost, protecting(""), { keepsBase: true });
  const retryReq = roundRequest(retryHost, {
    ...retryPr,
    patch: patchFor(retryHost, "README.md", "retried\n"),
  });
  const { bare } = retryHost.remote;
  Object.assign(retryHost.forge.pulls[0] ?? {}, {
    recordedHeadSha: retryPr.headSha,
  });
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
