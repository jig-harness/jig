import { expect, test } from "bun:test";
import {
  mergeGithub,
  type Target,
} from "../../packages/dispatcher/src/publisher/merge-github.ts";
import { mergeReadFingerprint } from "../../packages/protocol/src/merge-readiness.ts";

const target: Target = {
  actionKind: "merge.send",
  repo: "sample/widgets",
  repositoryId: "1001",
  prNumber: 7,
  baseRef: "main",
  baseSha: "b".repeat(40),
  headSha: "a".repeat(40),
  forgeLogin: "alice-github",
  requestId: "wish-1",
};
const appCommit = "c".repeat(40);
const empty = { nodes: [], pageInfo: { hasNextPage: false } };
const origin = "https://forge.example.test";
const fixturePull = () => ({
  number: target.prNumber,
  state: "OPEN",
  isDraft: false,
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  headRefOid: target.headSha,
  baseRefName: target.baseRef,
  baseRef: { target: { oid: target.baseSha } },
  headRef: { target: { oid: target.headSha, statusCheckRollup: null } },
  labels: empty,
  reviewThreads: { ...empty, totalCount: 0 },
});

test("publisher mode requires the exact GitHub CLEAN comparison and requester write access", async () => {
  const pull = fixturePull();
  let permission = "write";
  const request = async (url: string) => {
    if (url.endsWith("/permission")) return Response.json({ permission });
    return Response.json({
      data: {
        repository: {
          databaseId: 1001,
          nameWithOwner: "Sample/Widgets",
          pullRequest: pull,
          policy: null,
        },
      },
    });
  };
  const forge = mergeGithub({
    api: origin,
    identity: "publisher",
    token: () => "fake",
    fetch: request as typeof fetch,
  });
  expect(await forge.inspect(target)).toEqual({
    kind: "ready",
    evidence: mergeReadFingerprint(pull, null),
  });
  for (const patch of [
    { mergeStateStatus: "HAS_HOOKS" },
    { headRefOid: "d".repeat(40) },
    { isDraft: true },
    { reviewThreads: { ...empty, totalCount: 1 } },
    { baseRef: { target: { oid: appCommit } } },
  ]) {
    Object.assign(pull, patch);
    expect(await forge.inspect(target)).toEqual({ kind: "waiting" });
    Object.assign(pull, fixturePull());
  }
  permission = "read";
  expect(await forge.inspect(target)).toEqual({ kind: "access-ended" });
});

test("the dedicated App requires evidence of installation and enforceable branch protection", async () => {
  let onInstallation = false;
  let bypass = ["owner"];
  const request = async (url: string) => {
    if (url.includes("/installation/repositories"))
      return Response.json({
        total_count: 1,
        repositories: [{ id: onInstallation ? 1001 : 1002 }],
      });
    if (url.endsWith("/permission"))
      return Response.json({ permission: "write" });
    if (url.includes("rulesets")) return Response.json([]);
    if (url.endsWith("/protection"))
      return Response.json({
        enforce_admins: { enabled: true },
        required_pull_request_reviews: {
          bypass_pull_request_allowances: {
            users: bypass,
            teams: [],
            apps: [],
          },
        },
      });
    return Response.json({
      data: {
        repository: {
          databaseId: 1001,
          nameWithOwner: target.repo,
          pullRequest: fixturePull(),
          policy: null,
        },
      },
    });
  };
  const forge = mergeGithub({
    api: origin,
    token: () => "fake",
    identity: "app",
    fetch: request as typeof fetch,
  });
  expect(await forge.inspect(target)).toEqual({ kind: "waiting" });
  onInstallation = true;
  expect(await forge.inspect(target)).toEqual({ kind: "waiting" });
  bypass = [];
  expect(await forge.inspect(target)).toMatchObject({ kind: "ready" });
});

test("the HTTP write pins the head and read-back proves the attributed merge commit", async () => {
  let sent: object | undefined;
  const writes: RequestInit[] = [];
  let message =
    "subject\n\nMerge-requested-by: alice-github\nMerge-request-id: wish-1";
  let parents = [{ sha: target.baseSha }, { sha: target.headSha }];
  let status = 200;
  const request = async (url: string, init?: RequestInit) => {
    if (url.endsWith("/merge")) {
      writes.push(init ?? {});
      sent = JSON.parse(String(init?.body));
      return Response.json({ merged: true }, { status });
    }
    if (url.includes("/commits/"))
      return Response.json({
        commit: {
          message,
        },
        parents,
      });
    return Response.json({
      merged: true,
      merge_commit_sha: appCommit,
      head: { sha: target.headSha },
      base: { ref: target.baseRef, repo: { id: 1001 } },
    });
  };
  const forge = mergeGithub({
    api: origin,
    token: () => "fake",
    identity: "publisher",
    fetch: request as typeof fetch,
  });
  expect(await forge.send(target)).toBeUndefined();
  expect(writes).toMatchObject([{ method: "PUT", redirect: "error" }]);
  expect(sent).toMatchObject({
    sha: target.headSha,
    merge_method: "merge",
    commit_message:
      "Merge-requested-by: alice-github\nMerge-request-id: wish-1",
  });
  expect(await forge.observe(target)).toEqual({
    kind: "merged",
    mergeCommitSha: appCommit,
  });
  message = `prefix-${message.replace("subject\n\n", "")}`;
  expect(await forge.observe(target)).toEqual({ kind: "contradicted" });
  parents = [{ sha: appCommit }, { sha: target.headSha }];
  expect(await forge.observe(target)).toEqual({ kind: "contradicted" });
  status = 405;
  expect(await forge.send(target)).toEqual({ kind: "refused" });
});
