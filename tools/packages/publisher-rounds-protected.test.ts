// Scope: D42 for repair rounds. One pushes to its pull request and answers its
// review without approval unless it changes a protected path under the merge
// target's policy, read again right before each write.
import { expect, test } from "bun:test";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import type { WorkPublicationApprovedEvent } from "../../packages/protocol/src/contract/entry.ts";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  BRANCH,
  Killed,
  type PublisherScratch,
  publisherScratch,
  REPO,
} from "./publisher-fixture.ts";
import {
  POLICY,
  protecting,
  published,
  patchFor,
  openPull,
  roundRequest,
} from "./publisher-rounds-fixture.ts";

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
      .start({ settings: { dashboardApproval: true, resolveThreads: [REPO] } })
      .publish(repReq),
  ).toEqual(published);
  expect(replyHost.forge.threadReplies).toHaveLength(1);
  expect(replyHost.forge.threadResolved).toBe(false);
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

test.each([
  ["review", true],
  ["checks", true],
  ["conflict", true],
  ["checks", false],
] as const)(
  "a %s round asks again after the base protects a changed file (dashboard %p)",
  async (kind, dashboardApproval) => {
    await using host = publisherScratch();
    const makeRequest = () => {
      if (kind === "conflict") {
        host.remote.commit(POLICY, protecting(""));
        host.remote.git("push", "--quiet", "origin", "main");
        const { base, head, resolved, claim } = host.conflict();
        const patch = resolved({
          "README.md": "updated\n",
          "NOTES.md": "new\n",
        });
        return {
          baseSha: base,
          headSha: head,
          request: host.request(host.propose(patch), claim),
        };
      }
      const pull = openPull(host, protecting(""));
      return {
        ...pull,
        request: roundRequest(host, {
          ...pull,
          patch: patchFor(host, "README.md", "updated\n"),
          reply: kind === "review",
        }),
      };
    };
    const { baseSha, headSha, request } = makeRequest();
    host.effects.beforeHandOver = () => {
      host.effects.beforeHandOver = undefined;
      host.remote.git("switch", "--quiet", "main");
      host.remote.commit(POLICY, protecting("README.md, NOTES.md"));
      host.remote.git("push", "--quiet", "origin", "main");
    };

    let decision: WorkPublicationApprovedEvent | undefined;
    host.onWait((_count, nowMs) => {
      expect(host.remote.show("rev-parse", BRANCH)).toBe(headSha);
      expect(host.effects.handOvers).toEqual([]);
      const [initial, replacement] = host.reports;
      expect(initial).not.toHaveProperty("approvalId");
      if (replacement?.resultKind !== "proposal" || !replacement.approvalId)
        throw new Error("Missing replacement approval");
      const { approvalId, publicationPreview } = replacement;
      if (!dashboardApproval) {
        expect(publicationPreview).toBeUndefined();
        expectSpawnExit(host.cli("approve", approvalId), 0);
        return;
      }
      expect(publicationPreview).toMatchObject({
        protectedFiles: ["README.md"],
        round: {
          prNumber: 41,
          headSha,
          baseSha,
          patchDigest: replacement.patchDigest,
        },
      });
      if (!publicationPreview) throw new Error("Missing replacement preview");
      if (kind === "conflict")
        expect(publicationPreview.round?.conflict).toMatchObject({
          outside: [],
          files: [{ path: "README.md" }],
        });
      decision = {
        kind: "work.publication.approved",
        v: 1,
        id: "replacement-decision",
        payload: {
          workId: request.claim.workId,
          attempt: request.claim.attempt,
          approvalId,
          digest: publicationPreview.digest,
          expiresAtMs: nowMs + 60_000,
        },
      };
    });

    expect(
      await host
        .start({
          settings: { dashboardApproval },
          dashboardDecision: () => decision,
        })
        .publish(request),
    ).toEqual(published);
    expect(host.remote.show("show", `${BRANCH}:README.md`)).toBe("updated");
    if (kind === "review") expect(host.forge.threadReplies).toHaveLength(1);
    if (kind === "conflict")
      expect(host.remote.show("show", "-s", "--format=%P", BRANCH)).toBe(
        `${headSha} ${baseSha}`,
      );
  },
);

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

test.each([
  [true, true],
  [false, true],
  [false, false],
])(
  "a round answers its review once GitHub shows its push (approval %p, resolve %p)",
  async (approval, resolve) => {
    await using host = publisherScratch();
    const pull = openPull(host, protecting(approval ? "docs/**" : ""));
    const request = roundRequest(host, {
      ...pull,
      patch: patchFor(host, "README.md", "updated\n"),
      reply: true,
    });
    const [shown] = host.forge.pulls;
    Object.assign(shown ?? {}, { recordedHeadSha: pull.headSha });
    host.onWait((count) => {
      expect(host.forge.threadReplies).toEqual([]);
      expect(host.forge.threadResolved).toBe(false);
      if (count === 2)
        Object.assign(shown ?? {}, { recordedHeadSha: undefined });
    });
    expect(
      await host
        .start({
          settings: { approval, resolveThreads: resolve ? [REPO] : [] },
        })
        .publish(request),
    ).toEqual(published);
    expect(host.effects.handOvers).toEqual(
      resolve
        ? ["git.push", "forge.write", "forge.write"]
        : ["git.push", "forge.write"],
    );
    expect(host.forge.threadReplies).toHaveLength(1);
    expect(host.forge.threadResolved).toBe(resolve);
  },
);

test("a round without approval asks GitHub again when it does not answer right before a reply", async () => {
  await using host = publisherScratch();
  const pull = openPull(host, protecting(""));
  const request = roundRequest(host, {
    ...pull,
    patch: patchFor(host, "README.md", "updated\n"),
    reply: true,
  });
  let writes = 0;
  host.effects.beforeHandOver = () => {
    writes += 1;
    if (writes === 2) host.forge.unreadPull.push(502);
  };
  expect(
    await host.start({ settings: { approval: false } }).publish(request),
  ).toEqual(published);
  expect(host.effects.handOvers).toEqual(["git.push", "forge.write"]);
  expect(host.forge.threadReplies).toHaveLength(1);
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

test("an unasked round still refuses a moved head or rewritten base", async () => {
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

  // Base is rewritten before push
  await using baseHost = publisherScratch();
  const pr2 = openPull(baseHost, protecting(""));
  const req2 = roundRequest(baseHost, {
    ...pr2,
    patch: patchFor(baseHost, "README.md", "round\n"),
  });
  baseHost.effects.beforeHandOver = () => {
    baseHost.effects.beforeHandOver = undefined;
    baseHost.remote.git(
      "push",
      "--quiet",
      "--force",
      "origin",
      `${baseHost.remote.baseSha}:refs/heads/main`,
    );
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

test("a reply that arrives after a person found it missing is not made twice", async () => {
  await using host = publisherScratch();
  const request = roundRequest(host, {
    ...openPull(host, protecting("")),
    reply: true,
  });
  const reply = "forge.write:reply-thread";
  host.effects.killAfter = reply;
  await expect(host.start().publish(request)).rejects.toThrow(Killed);
  host.effects.killAfter = undefined;
  // GitHub has taken the request and does not show the reply yet.
  const late = host.forge.threadReplies.splice(0);
  expect(late).toHaveLength(1);
  host.onWait(() => {
    const { waiting } = JSON.parse(host.cli("proposals").stdout);
    if (waiting?.for !== "decision") return;
    host.effects.decideAbsent(reply);
    host.effects.beforeHandOver = () => {
      host.effects.beforeHandOver = undefined;
      host.forge.threadReplies.push(...late.splice(0));
    };
  });
  expect(await host.start().publish(request)).toEqual(published);
  expect(late).toEqual([]);
  expect(host.effects.slots).toHaveLength(2);
  expect(host.forge.threadReplies).toHaveLength(1);
});

test("the author's branch is not pushed to once it is the default branch", async () => {
  await using host = publisherScratch();
  const { headSha, baseSha } = openPull(host, protecting(""), {
    keepsBase: true,
  });
  const request = roundRequest(host, {
    headSha,
    baseSha,
    patch: patchFor(host, "README.md", "updated\n"),
  });
  Object.assign(request.claim.round ?? {}, { takenOver: true });
  host.effects.beforeHandOver = () => {
    host.effects.beforeHandOver = undefined;
    host.forge.defaultBranch = BRANCH;
  };
  expect(await host.start().publish(request)).toMatchObject({
    state: "failed",
    reason: expect.stringContaining("is the default branch now"),
  });
  expect(host.remote.show("rev-parse", BRANCH)).toBe(headSha);
});
