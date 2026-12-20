// Scope: what a round's worker is given to read, and what is refused before one
// starts. A script stands in for the host's gh.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { roundReader, type World } from "./round.ts";

const REPO = "sample/widgets";
const root = mkdtempSync(join(tmpdir(), "jig-round-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const target = {
  targetKind: "pr-branch",
  prNumber: 7,
  branch: "jig/issue-12-1",
  headSha: "a".repeat(40),
  baseSha: "b".repeat(40),
} as const;
const { targetKind: _, ...pr } = target;
const world = (more: Partial<World> = {}): World => ({
  workId: "pull:forge:1:7",
  repo: REPO,
  evidenceRevision: 1,
  headSha: target.headSha,
  baseSha: target.baseSha,
  snapshotDigest: `sha256:${"c".repeat(64)}`,
  serverTimeMs: 1,
  pr: { ...pr, mergeableState: "unknown" },
  ...more,
});
const comment = (body: string) => ({
  author: { login: "reviewer" },
  body,
  createdAt: "2026-12-16T10:00:00Z",
});
const thread = (bodies: readonly string[], more: object = {}) => ({
  id: "thread-1",
  pullRequest: { number: 7, repository: { nameWithOwner: "Sample/Widgets" } },
  path: "src/a.ts",
  line: 3,
  comments: { nodes: bodies.map(comment) },
  ...more,
});

/** Read a round while gh prints these threads and this log. */
function read(asked: World, nodes: readonly object[] = [], log?: string) {
  writeFileSync(join(root, "nodes"), JSON.stringify({ data: { nodes } }));
  if (log === undefined) rmSync(join(root, "log"), { force: true });
  else writeFileSync(join(root, "log"), log);
  const gh = join(root, "gh");
  writeFileSync(
    gh,
    `#!/bin/sh\n[ "$2" = graphql ] && exec cat '${root}/nodes'\nexec cat '${root}/log'\n`,
  );
  chmodSync(gh, 0o755);
  const limits = { signal: new AbortController().signal, timeoutMs: 5_000 };
  return roundReader({ gh }, REPO, limits)(asked, target);
}
const asks = (threadRevision: number) =>
  world({
    threads: [{ threadId: "thread-1", threadRevision, resolved: false }],
  });
const failed = world({
  failedChecks: [
    {
      provider: "github-actions",
      runId: "12",
      runAttempt: 1,
      checkName: "gates",
    },
  ],
});

test("a thread holds the comments the hub counted, and no later one", async () => {
  const { threads } = await read(asks(2), [thread(["one", "two", "three"])]);
  expect(threads).toMatchObject([
    {
      path: "src/a.ts",
      line: 3,
      comments: [{ author: "reviewer", body: "one" }, { body: "two" }],
    },
  ]);
});

test("a path that no snapshot takes is told in the comment", async () => {
  const path = "src/[name] page.ts";
  const [found] =
    (await read(asks(1), [thread(["one"], { path })])).threads ?? [];
  expect(found).not.toHaveProperty("path");
  expect(found?.comments?.[0]?.body).toBe(`[On the file ${path}]\none`);
});

test("a thread of another pull request or repository starts no round", async () => {
  for (const pullRequest of [
    { number: 8, repository: { nameWithOwner: REPO } },
    { number: 7, repository: { nameWithOwner: "sample/other" } },
  ])
    await expect(
      read(asks(1), [thread(["one"], { pullRequest })]),
    ).rejects.toThrow("not on the pull request");
  await expect(read(asks(1))).rejects.toThrow("not on the pull request");
});

test("a round that differs from the offer does not start", async () => {
  for (const more of [
    { repo: "sample/other" },
    { pr: { ...pr, headSha: "d".repeat(40), mergeableState: "unknown" } },
    { pr: { ...pr, branch: "main", mergeableState: "unknown" } },
  ] as const)
    await expect(read(world(more))).rejects.toThrow("another round");
});

test("a log is cut to what leads to its last error", async () => {
  const stamp = "2026-12-16T11:00:00.1234567Z ";
  const log = `${stamp}${"x".repeat(40_000)}\n${stamp}\u001b[31mIt broke\u001b[0m\n${stamp}##[error]Exit 1\n${"after\n".repeat(2_000)}`;
  const [check] = (await read(failed, [], log)).failedChecks ?? [];
  const { logExcerpt = "" } = check ?? {};
  expect(logExcerpt.length).toBeLessThanOrEqual(16_384);
  expect(logExcerpt).toContain("xx\nIt broke\n##[error]Exit 1\nafter");
});

test("a log that is gone leaves the check without one", async () => {
  expect((await read(failed)).failedChecks).toEqual(failed.failedChecks ?? []);
});
