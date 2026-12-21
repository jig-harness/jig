// Scope: workflow changes under `.github/workflows` are not tried as a push
// when the installation lacks the `workflows` right; the item names the file,
// the right, and how a person takes the patch; granted rights push as normal;
// checking the right costs no extra GitHub request.
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { digestOf } from "../../packages/dispatcher/src/publisher/proposal.ts";
import {
  rememberOAuthScopes,
  workflowPushMissingFromFile,
  workflowPushRightForFile,
} from "../../packages/dispatcher/src/publisher/workflow-right.ts";
import {
  permissionsFile,
  permissionsText,
} from "../../packages/protocol/src/token-file.ts";
import { BRANCH, publisherScratch, REPO } from "./publisher-fixture.ts";

const WORKFLOW = ".github/workflows/ci.yml";

function workflowPatch(
  host: ReturnType<typeof publisherScratch>,
  path = WORKFLOW,
) {
  host.remote.put(path, "name: ci\non: push\n");
  host.remote.git("add", path);
  const patch = host.remote.git("diff", "--cached", "--binary");
  host.remote.git("reset", "--quiet", "--hard", host.remote.baseSha);
  host.remote.git("clean", "-dfq");
  return patch;
}

function writeAppToken(
  tokenFile: string,
  permissions?: Readonly<Record<string, "read" | "write">>,
  token = "ghs_installationtoken",
) {
  const endsAt = Temporal.Now.instant().add({ hours: 1 });
  writeFileSync(tokenFile, `${token}\n${endsAt.toString()}\n`, {
    mode: 0o600,
  });
  if (permissions !== undefined) {
    writeFileSync(
      permissionsFile(tokenFile),
      permissionsText(token, endsAt, permissions),
      { mode: 0o600 },
    );
  }
  return endsAt;
}

test("pickup changing .github/workflows without the workflows right is refused before any push", async () => {
  await using host = publisherScratch();
  writeAppToken(host.tokenFile, {
    contents: "write",
    issues: "write",
    pull_requests: "write",
  });
  const patch = workflowPatch(host);
  const request = host.request(host.propose(patch));
  const ended = await host.start().publish(request);

  expect(ended).toEqual({
    state: "person",
    reason: expect.stringContaining(WORKFLOW),
  });
  if (ended?.state !== "person") throw new Error("expected person refusal");
  expect(ended.reason).toContain("workflows");
  expect(ended.reason).toContain(`unpublished/${request.claim.leaseId}`);
  expect(ended.reason).toContain(request.claim.baseSha);
  expect(ended.reason).toContain(BRANCH);
  expect(host.remote.branches()).toEqual(["main"]);
  expect(host.forge.pulls).toEqual([]);
  expect(
    host.effects.effects.filter((e) => e.effectKind === "git.push"),
  ).toEqual([]);
  // Zero extra GitHub API requests beyond the single repository read.
  expect(host.forge.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
    `GET /repos/${REPO}`,
  ]);
  const terminal = host.reports.at(-1);
  expect(terminal).toMatchObject({
    resultKind: "terminal",
    outcome: "refused",
    summary: expect.stringContaining(WORKFLOW),
  });
});

test("pickup changing .github/workflows pushes normally when the workflows right is granted", async () => {
  await using host = publisherScratch();
  writeAppToken(host.tokenFile, {
    contents: "write",
    issues: "write",
    pull_requests: "write",
    workflows: "write",
  });
  const patch = workflowPatch(host);
  const request = host.request(host.propose(patch));
  const ended = await host
    .start({ settings: { approval: false } })
    .publish(request);

  expect(ended).toEqual({ state: "published", pullRequest: 41 });
  expect(host.remote.branches()).toContain(BRANCH);
  expect(host.remote.show("show", `${BRANCH}:${WORKFLOW}`)).toContain(
    "name: ci",
  );
  expect(
    host.forge.requests
      .filter((r) => r.method === "GET")
      .map((r) => `${r.method} ${r.path}`),
  ).toEqual([
    `GET /repos/${REPO}`,
    `GET /repos/${REPO}/pulls`,
    `GET /repos/${REPO}/pulls`,
  ]);
});

test("app installation token without a .permissions file fails closed for workflow changes", async () => {
  await using host = publisherScratch();
  writeAppToken(host.tokenFile);
  const patch = workflowPatch(host);
  const request = host.request(host.propose(patch));
  const ended = await host
    .start({ settings: { approval: false } })
    .publish(request);

  expect(ended).toEqual({
    state: "person",
    reason: expect.stringContaining(WORKFLOW),
  });
  expect(host.remote.branches()).toEqual(["main"]);
  expect(
    host.effects.effects.filter((e) => e.effectKind === "git.push"),
  ).toEqual([]);
});

test("repair round changing .github/workflows without the right is refused without pushing or replying", async () => {
  await using host = publisherScratch();
  writeAppToken(host.tokenFile, {
    contents: "write",
    pull_requests: "write",
  });
  host.remote.git("checkout", "--quiet", "-B", BRANCH);
  const head = host.remote.commit("README.md", "pr\n");
  host.remote.git("push", "--quiet", "origin", BRANCH);
  host.remote.put(WORKFLOW, "name: round\non: push\n");
  host.remote.git("add", WORKFLOW);
  const patch = host.remote.git("diff", "--cached", "--binary", head, "--");
  host.remote.git("reset", "--quiet", "--hard", host.remote.baseSha);
  host.remote.git("checkout", "--quiet", "main");
  host.remote.git("clean", "-dfq");
  host.forge.pulls.push({
    number: 41,
    title: "PR",
    body: "",
    draft: true,
    head: BRANCH,
    base: "main",
    recordedBase: host.remote.baseSha,
    recordedHeadSha: head,
  });

  const replies = JSON.stringify({
    replies: [{ threadId: "t1", threadRevision: 1, body: "Fixed." }],
  });
  writeFileSync(join(host.files, "replies.json"), replies);
  const proposed = host.propose(patch);
  const proposal = {
    ...proposed,
    artifacts: [
      ...proposed.artifacts.filter((a) => a.kind === "patch"),
      {
        artifactId: "replies",
        kind: "review-reply" as const,
        relativePath: "replies.json",
        digest: digestOf(replies),
        sizeBytes: Buffer.byteLength(replies),
      },
    ],
    threadOutcomes: [
      { threadId: "t1", threadRevision: 1, disposition: "fixed" as const },
    ],
  };
  const request = host.request(proposal, {
    baseSha: head,
    round: {
      prNumber: 41,
      branch: BRANCH,
      comparisonBaseSha: host.remote.baseSha,
    },
  });
  const ended = await host
    .start({ settings: { approval: false } })
    .publish(request);

  expect(ended).toEqual({
    state: "person",
    reason: expect.stringContaining(WORKFLOW),
  });
  expect(host.remote.show("rev-parse", BRANCH)).toBe(head);
  expect(
    host.effects.effects.filter((e) => e.effectKind === "git.push"),
  ).toEqual([]);
  expect(
    host.effects.effects.filter((e) => e.effectKind === "forge.write"),
  ).toEqual([]);
});

test.each([
  ["takes over the base's own", "name: from-base\non: push\n", true],
  ["writes its own version of a", "name: mine\non: push\n", false],
])(
  "conflict round that %s workflow file without the right",
  async (_what, workflow, isPushed) => {
    await using host = publisherScratch();
    writeAppToken(host.tokenFile, {
      contents: "write",
      pull_requests: "write",
    });
    const conflict = host.conflict({
      theirs: () => {
        host.remote.commit(WORKFLOW, "name: from-base\non: push\n");
      },
    });
    const patch = conflict.resolved({
      "README.md": "two and three\n",
      [WORKFLOW]: workflow,
    });
    const request = host.request(host.propose(patch), conflict.claim);
    const ended = await host
      .start({ settings: { approval: false } })
      .publish(request);

    expect(ended).toEqual(
      isPushed
        ? { state: "published", pullRequest: 41 }
        : { state: "person", reason: expect.stringContaining(WORKFLOW) },
    );
    expect(host.remote.show("rev-parse", BRANCH) === conflict.head).toBe(
      !isPushed,
    );
    expect(
      host.effects.effects.filter((e) => e.effectKind === "git.push"),
    ).toHaveLength(isPushed ? 1 : 0);
  },
);

test("local right checks support OAuth scope cache and publisher.json without network calls", async () => {
  await using host = publisherScratch();
  const patNoWorkflow = "ghp_pat_without_workflow_scope_test";
  writeFileSync(host.tokenFile, `${patNoWorkflow}\n`, { mode: 0o600 });
  expect(workflowPushRightForFile(host.tokenFile)).toEqual({
    state: "unknown",
  });
  rememberOAuthScopes(patNoWorkflow, "repo, read:org");
  expect(workflowPushRightForFile(host.tokenFile)).toEqual({
    state: "missing",
    kind: "oauth",
  });
  rememberOAuthScopes(patNoWorkflow, "repo, workflow");
  expect(workflowPushRightForFile(host.tokenFile)).toEqual({
    state: "granted",
  });

  const publisherFile = join(host.root, "publisher.json");
  writeFileSync(
    publisherFile,
    JSON.stringify({
      repositories: [REPO],
      tokenFile: host.tokenFile,
      committer: { name: "Jig", email: "jig@example.test" },
    }),
    { mode: 0o600 },
  );
  writeAppToken(host.tokenFile, { contents: "write", pull_requests: "write" });
  expect(workflowPushMissingFromFile(publisherFile, REPO)).toBe(true);
  writeAppToken(host.tokenFile, {
    contents: "write",
    pull_requests: "write",
    workflows: "write",
  });
  expect(workflowPushMissingFromFile(publisherFile, REPO)).toBe(false);

  // Sidecar bound to a different token with the same endsAt fails closed.
  const sameEndsAt = writeAppToken(
    host.tokenFile,
    { contents: "write", workflows: "write" },
    "ghs_old_token_with_workflows",
  );
  writeFileSync(
    host.tokenFile,
    `ghs_new_token_without_workflows\n${sameEndsAt.toString()}\n`,
    { mode: 0o600 },
  );
  expect(workflowPushRightForFile(host.tokenFile)).toEqual({
    state: "missing",
    kind: "app",
  });
});
