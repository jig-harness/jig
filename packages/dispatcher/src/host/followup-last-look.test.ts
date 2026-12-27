// Scope: the last look of a follow-up reads the issue itself strictly last across
// every read gap (GitHub and a Linear HTTP stand-in) and preserves refusal precedence.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EnrollmentFailure,
  HubRefusal,
} from "@jig/protocol/enrollment-failure";
import { linearClient } from "../publisher/linear.ts";
import { marksOf } from "../publisher/marks.ts";
import { publisherDirectory } from "../publisher/publications.ts";
import {
  type FollowupTarget,
  readFollowupEvidence,
  readMerge,
} from "./followup.ts";
import type { HostHub } from "./hub.ts";
import { IssueIneligible } from "./issue.ts";
import {
  linearReadFailure,
  RequestLimited,
  untilReadable,
} from "./request-limit.ts";
import { lastLook } from "./unread.ts";

const scratch = mkdtempSync(join(tmpdir(), "jig-followup-last-look-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const REPO = "example-owner/sample";
const MERGE = "a".repeat(40);
const AT = "2026-12-16T10:00:00Z";

type Mutation = "hold" | "edit" | "close";
type GitHubGap =
  | "during-hub"
  | "after-pull"
  | "after-issue-1"
  | "after-comments-1"
  | "after-comments-2"
  | "after-filed"
  | "after-own-issues";

const GITHUB_GAPS: readonly GitHubGap[] = [
  "during-hub",
  "after-pull",
  "after-issue-1",
  "after-comments-1",
  "after-comments-2",
  "after-filed",
  "after-own-issues",
];
const MUTATIONS: readonly Mutation[] = ["hold", "edit", "close"];

function applyGitHubMutation(
  issue: Record<string, unknown>,
  mutation: Mutation,
) {
  if (mutation === "hold") return { ...issue, labels: [{ name: "jig:hold" }] };
  if (mutation === "edit") return { ...issue, body: "Changed during look." };
  return { ...issue, state: "closed" };
}

function expectGitHubMutation(
  tracker:
    | { labels: readonly string[]; body?: string; state: string }
    | undefined,
  mutation: Mutation,
) {
  if (mutation === "hold") expect(tracker?.labels).toContain("jig:hold");
  else if (mutation === "edit")
    expect(tracker?.body).toBe("Changed during look.");
  else expect(tracker?.state).toBe("closed");
}

test.each(
  GITHUB_GAPS.flatMap((gap) =>
    MUTATIONS.map((mutation) => [gap, mutation] as const),
  ),
)("last look on a GitHub issue catches %s (%s)", async (gap, mutation) => {
  const dir = mkdtempSync(join(scratch, "gh-gap-"));
  const { key } = marksOf(publisherDirectory(dir), REPO, 41, MERGE);
  const issueFile = join(dir, "issue.json");
  const baseIssue = {
    number: 12,
    state: "open",
    title: "Sample issue",
    body: "Original text.",
    comments: 60,
    repository_url: `https://api.github.com/repos/${REPO}`,
    labels: [],
  };
  writeFileSync(issueFile, JSON.stringify(baseIssue));
  const mutate = () =>
    writeFileSync(
      issueFile,
      JSON.stringify(applyGitHubMutation(baseIssue, mutation)),
    );
  const mutateAfterPath: Partial<Record<GitHubGap, string>> = {
    "after-pull": "pulls/41",
    "after-issue-1": "issues/12",
    "after-comments-1": "issues/12/comments?per_page=50&page=1",
    "after-comments-2": "issues/12/comments?per_page=50&page=2",
    "after-filed": `issues?state=all&sort=created&direction=desc&per_page=100&since=${AT}`,
  };
  const trigger = mutateAfterPath[gap] ?? "";
  const answers = {
    "pulls/41": {
      merged: true,
      merge_commit_sha: MERGE,
      merged_at: AT,
      title: "The sample",
      body: "Why.",
      labels: [],
      head: { ref: "jig/issue-12-1", sha: MERGE },
      base: { sha: MERGE },
    },
    "issues/12/comments?per_page=50&page=1": [
      { user: { login: "a" }, body: "C1", created_at: AT },
    ],
    "issues/12/comments?per_page=50&page=2": [
      { user: { login: "a" }, body: "C2", created_at: AT },
    ],
    [`issues?state=all&sort=created&direction=desc&per_page=100&since=${AT}`]: [
      { number: 77, node_id: "node-77", title: "Left over", body: key },
    ],
  };
  const answersFile = join(dir, "answers.json");
  const firedFile = join(dir, "fired");
  writeFileSync(answersFile, JSON.stringify(answers));
  const gh = join(dir, "gh");
  writeFileSync(
    gh,
    `#!${process.execPath}
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const path = process.argv.at(-1).replace("repos/${REPO}/", "");
const answers = JSON.parse(readFileSync(${JSON.stringify(answersFile)}, "utf8"));
const body = path === "issues/12"
  ? readFileSync(${JSON.stringify(issueFile)}, "utf8")
  : JSON.stringify(answers[path] ?? []);
console.log(body);
if (${JSON.stringify(trigger)} && path === ${JSON.stringify(trigger)} && !existsSync(${JSON.stringify(firedFile)})) {
  writeFileSync(${JSON.stringify(firedFile)}, "1");
  writeFileSync(${JSON.stringify(issueFile)}, ${JSON.stringify(JSON.stringify(applyGitHubMutation(baseIssue, mutation)))});
}
`,
    { mode: 0o700 },
  );
  const hub: Pick<HostHub, "world"> = {
    async world() {
      if (gap === "during-hub") {
        await Bun.sleep(100);
        mutate();
        await Bun.sleep(50);
      }
      return {
        workId: "w1",
        repo: REPO,
        evidenceRevision: 5,
        threads: [],
        snapshotDigest: "sha256:0",
        serverTimeMs: Date.now(),
      };
    },
  };
  const ownIssues = async (
    _repo: string,
    nodeIds: readonly string[],
  ): Promise<ReadonlySet<string>> => {
    if (gap === "after-own-issues") mutate();
    return new Set(nodeIds);
  };
  const target = {
    targetKind: "followup",
    prNumber: 41,
    mergeSha: MERGE,
    owedArms: ["tracker"],
  } as unknown as FollowupTarget;
  const readEvidence = readFollowupEvidence(
    { gh, state: dir, ownIssues },
    hub,
    "w1",
    5,
    REPO,
    target,
    undefined,
    (_r, _b, limits, fn, isRunning) =>
      fn(isRunning ? [] : ["jig:hold"], limits),
    Date.now,
  );
  const evidence = await readEvidence(
    AbortSignal.timeout(10_000),
    10_000,
    true,
  );
  expectGitHubMutation(evidence.tracker, mutation);
});

test("a hold placed after the first GitHub issue read still wins over an unread Hub before launch", async () => {
  const dir = mkdtempSync(join(scratch, "gh-prelaunch-"));
  const issueFile = join(dir, "issue.json");
  const baseIssue = {
    number: 12,
    state: "open",
    title: "Sample issue",
    body: "Original text.",
    comments: 0,
    repository_url: `https://api.github.com/repos/${REPO}`,
    labels: [],
  };
  writeFileSync(issueFile, JSON.stringify(baseIssue));
  const gh = join(dir, "gh");
  writeFileSync(
    gh,
    `#!${process.execPath}
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const path = process.argv.at(-1).replace("repos/${REPO}/", "");
if (path === "pulls/41") {
  console.log(JSON.stringify({
    merged: true, merge_commit_sha: ${JSON.stringify(MERGE)}, merged_at: ${JSON.stringify(AT)},
    title: "T", body: "B", labels: [], head: { ref: "jig/issue-12-1", sha: ${JSON.stringify(MERGE)} }, base: { sha: ${JSON.stringify(MERGE)} },
  }));
} else if (path === "issues/12") {
  console.log(readFileSync(${JSON.stringify(issueFile)}, "utf8"));
  const marker = ${JSON.stringify(join(dir, "held"))};
  if (!existsSync(marker)) {
    writeFileSync(marker, "1");
    writeFileSync(${JSON.stringify(issueFile)}, ${JSON.stringify(JSON.stringify({ ...baseIssue, labels: [{ name: "jig:hold" }] }))});
  }
} else {
  console.log("[]");
}
`,
    { mode: 0o700 },
  );
  const hub: Pick<HostHub, "world"> = {
    async world() {
      throw new HubRefusal("not-found", "quota-wait", 30_000);
    },
  };
  const target = {
    targetKind: "followup",
    prNumber: 41,
    mergeSha: MERGE,
    owedArms: ["tracker"],
  } as unknown as FollowupTarget;
  const readEvidence = readFollowupEvidence(
    { gh, state: dir, ownIssues: async () => new Set() },
    hub,
    "w1",
    5,
    REPO,
    target,
    undefined,
    (_r, _b, limits, fn, isRunning) =>
      fn(isRunning ? [] : ["jig:hold"], limits),
    Date.now,
  );
  await expect(
    readEvidence(AbortSignal.timeout(10_000), 10_000, false),
  ).rejects.toBeInstanceOf(IssueIneligible);
});

test("a damaged second GitHub issue read counts as unread", async () => {
  const dir = mkdtempSync(join(scratch, "gh-damaged-2-"));
  const countFile = join(dir, "count");
  writeFileSync(countFile, "0");
  const gh = join(dir, "gh");
  writeFileSync(
    gh,
    `#!${process.execPath}
import { readFileSync, writeFileSync } from "node:fs";
const path = process.argv.at(-1).replace("repos/${REPO}/", "");
if (path === "pulls/41") {
  console.log(JSON.stringify({
    merged: true, merge_commit_sha: ${JSON.stringify(MERGE)}, merged_at: ${JSON.stringify(AT)},
    title: "T", body: "B", labels: [], head: { ref: "jig/issue-12-1", sha: ${JSON.stringify(MERGE)} }, base: { sha: ${JSON.stringify(MERGE)} },
  }));
} else if (path === "issues/12") {
  const n = Number(readFileSync(${JSON.stringify(countFile)}, "utf8")) + 1;
  writeFileSync(${JSON.stringify(countFile)}, String(n));
  console.log(n === 1 ? JSON.stringify({
    number: 12, state: "open", title: "T", body: "B", comments: 0,
    repository_url: "https://api.github.com/repos/${REPO}", labels: [],
  }) : "{}");
} else {
  console.log("[]");
}
`,
    { mode: 0o700 },
  );
  const target = {
    targetKind: "followup",
    prNumber: 41,
    mergeSha: MERGE,
    owedArms: ["tracker"],
  } as unknown as FollowupTarget;
  const run = () =>
    readMerge(
      { gh, state: dir, ownIssues: async () => new Set() },
      REPO,
      target,
      { signal: AbortSignal.timeout(10_000), timeoutMs: 10_000 },
      undefined,
      [],
    );
  await expect(untilReadable(run)).rejects.toBeInstanceOf(RequestLimited);
});

type LinearGap = "during-hub" | "after-hub-before-pull" | "after-pull";
const LINEAR_GAPS: readonly LinearGap[] = [
  "during-hub",
  "after-hub-before-pull",
  "after-pull",
];

function startLinearStandIn() {
  const state = {
    labels: [] as string[],
    description: "Original Linear body.",
    stateName: "In Progress",
    stateType: "started",
    status: 200,
    delayMs: 0,
    reads: 0,
  };
  const server = Bun.serve({
    port: 0,
    async fetch() {
      state.reads += 1;
      if (state.delayMs > 0) await Bun.sleep(state.delayMs);
      if (state.status !== 200)
        return new Response("down", { status: state.status });
      return Response.json({
        data: {
          organization: { id: "org-1" },
          viewer: { id: "viewer-1", displayName: "Jig" },
          team: {
            id: "team-1",
            states: {
              nodes: [
                { id: "st-1", name: "In Progress", type: "started" },
                { id: "st-2", name: "Done", type: "completed" },
              ],
            },
            issues: {
              nodes: [
                {
                  id: "lin-42",
                  identifier: "ENG-42",
                  title: "Linear issue",
                  description: state.description,
                  url: "https://linear.app/org/issue/ENG-42",
                  trashed: false,
                  updatedAt: AT,
                  state: {
                    id: state.stateType === "completed" ? "st-2" : "st-1",
                    name: state.stateName,
                    type: state.stateType,
                  },
                  assignee: null,
                  labels: {
                    nodes: state.labels.map((name) => ({ name })),
                    pageInfo: { hasNextPage: false },
                  },
                  comments: {
                    nodes: [],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                  attachments: { nodes: [] },
                  relations: { nodes: [] },
                  inverseRelations: { nodes: [] },
                },
              ],
            },
          },
        },
      });
    },
  });
  const client = linearClient("org-1", server.url.href, () => "lin-token");
  const readLinear = async (
    _workId: string,
    _repo: string,
    limits: { readonly signal: AbortSignal; readonly timeoutMs: number },
    options: { readonly openOnly: boolean },
  ) => {
    try {
      return (
        await client.readIssue("team-1", "lin-42", { ...options, ...limits })
      ).issue;
    } catch (error) {
      throw linearReadFailure(error);
    }
  };
  return {
    state,
    readLinear,
    mutate(mutation: Mutation) {
      if (mutation === "hold") state.labels = ["jig:hold"];
      else if (mutation === "edit")
        state.description = "Edited Linear during look.";
      else {
        state.stateName = "Done";
        state.stateType = "completed";
      }
    },
    stop: () => server.stop(true),
  };
}

test.each(
  LINEAR_GAPS.flatMap((gap) =>
    MUTATIONS.map((mutation) => [gap, mutation] as const),
  ),
)("last look on a Linear stand-in catches %s (%s)", async (gap, mutation) => {
  const linear = startLinearStandIn();
  try {
    const dir = mkdtempSync(join(scratch, "lin-gap-"));
    const pullDoneFile = join(dir, "pull-done");
    const gh = join(dir, "gh");
    writeFileSync(
      gh,
      `#!${process.execPath}
import { writeFileSync } from "node:fs";
if (${JSON.stringify(gap === "after-hub-before-pull")}) await Bun.sleep(100);
console.log(JSON.stringify({
  merged: true, merge_commit_sha: ${JSON.stringify(MERGE)}, merged_at: ${JSON.stringify(AT)},
  title: "Linear merge", body: "Body", labels: [],
  head: { ref: "jig/issue-lin-42-1", sha: ${JSON.stringify(MERGE)} },
  base: { sha: ${JSON.stringify(MERGE)} },
}));
writeFileSync(${JSON.stringify(pullDoneFile)}, "1");
`,
      { mode: 0o700 },
    );
    const hub: Pick<HostHub, "world"> = {
      async world() {
        if (gap === "during-hub") {
          await Bun.sleep(100);
          linear.mutate(mutation);
          await Bun.sleep(50);
        } else if (gap === "after-hub-before-pull") {
          linear.mutate(mutation);
        }
        return {
          workId: "w-lin",
          repo: REPO,
          evidenceRevision: 5,
          threads: [],
          snapshotDigest: "sha256:0",
          serverTimeMs: Date.now(),
        };
      },
    };
    const target = {
      targetKind: "followup",
      prNumber: 41,
      mergeSha: MERGE,
      owedArms: ["tracker"],
      issueWorkId: "issue:org-1:team-1:lin-42",
    } as unknown as FollowupTarget;
    const readLinearWithHook: typeof linear.readLinear = async (
      workId,
      repo,
      limits,
      options,
    ) => {
      if (gap === "after-pull") linear.mutate(mutation);
      return await linear.readLinear(workId, repo, limits, options);
    };
    const readEvidence = readFollowupEvidence(
      { gh, state: dir, ownIssues: async () => new Set() },
      hub,
      "w-lin",
      5,
      REPO,
      target,
      readLinearWithHook,
      (_r, _b, limits, fn, isRunning) =>
        fn(isRunning ? [] : ["jig:hold"], limits),
      Date.now,
    );
    const evidence = await readEvidence(
      AbortSignal.timeout(10_000),
      10_000,
      true,
    );
    if (mutation === "hold")
      expect(evidence.tracker?.labels).toContain("jig:hold");
    else if (mutation === "edit")
      expect(evidence.tracker?.body).toBe("Edited Linear during look.");
    else expect(evidence.tracker?.state).toBe("Done");
  } finally {
    linear.stop();
  }
});

test("Linear stand-in keeps a finished result on Linear error or Hub timeout, and holds win before launch", async () => {
  const linear = startLinearStandIn();
  try {
    const dir = mkdtempSync(join(scratch, "lin-unread-"));
    const gh = join(dir, "gh");
    writeFileSync(
      gh,
      `#!${process.execPath}
console.log(JSON.stringify({
  merged: true, merge_commit_sha: ${JSON.stringify(MERGE)}, merged_at: ${JSON.stringify(AT)},
  title: "Linear merge", body: "Body", labels: [],
  head: { ref: "jig/issue-lin-42-1", sha: ${JSON.stringify(MERGE)} },
  base: { sha: ${JSON.stringify(MERGE)} },
}));
`,
      { mode: 0o700 },
    );
    const target = {
      targetKind: "followup",
      prNumber: 41,
      mergeSha: MERGE,
      owedArms: ["tracker"],
      issueWorkId: "issue:org-1:team-1:lin-42",
    } as unknown as FollowupTarget;

    let hubWaitMs = 0;
    let hubRefuses = false;
    const hub: Pick<HostHub, "world"> = {
      async world(_id, _threadsOnly, limits) {
        if (hubRefuses) throw new HubRefusal("not-found", "quota-wait", 30_000);
        if (hubWaitMs > 0) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, hubWaitMs);
            limits?.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                reject(new EnrollmentFailure("hub-unreachable", "timed out"));
              },
              { once: true },
            );
          });
        }
        return {
          workId: "w-lin",
          repo: REPO,
          evidenceRevision: 5,
          threads: [],
          snapshotDigest: "sha256:0",
          serverTimeMs: Date.now(),
        };
      },
    };
    const readEvidence = readFollowupEvidence(
      { gh, state: dir, ownIssues: async () => new Set() },
      hub,
      "w-lin",
      5,
      REPO,
      target,
      linear.readLinear,
      (_r, _b, limits, fn, isRunning) =>
        fn(isRunning ? [] : ["jig:hold"], limits),
      Date.now,
    );

    linear.state.status = 500;
    await expect(
      readEvidence(AbortSignal.timeout(4_000), 4_000, true),
    ).rejects.toBeInstanceOf(RequestLimited);
    linear.state.status = 200;
    const recovered = await readEvidence(
      AbortSignal.timeout(4_000),
      4_000,
      true,
    );
    expect(recovered.tracker?.itemId).toBe("lin-42");

    hubWaitMs = 5_000;
    const look = lastLook(
      (over) => readEvidence(over, 200, true),
      () => 150,
    );
    linear.mutate("hold");
    await expect(look.refresh()).rejects.toBeInstanceOf(RequestLimited);
    hubWaitMs = 0;
    const next = await readEvidence(AbortSignal.timeout(4_000), 4_000, true);
    expect(next.tracker?.labels).toContain("jig:hold");

    hubRefuses = true;
    await expect(
      readEvidence(AbortSignal.timeout(4_000), 4_000, false),
    ).rejects.toBeInstanceOf(IssueIneligible);
  } finally {
    linear.stop();
  }
});

test("a Hub read timeout before launch preserves EnrollmentFailure instead of aborting a second issue read", async () => {
  const dir = mkdtempSync(join(scratch, "gh-hub-timeout-prelaunch-"));
  const issueCountFile = join(dir, "issue-reads");
  writeFileSync(issueCountFile, "0");
  const gh = join(dir, "gh");
  writeFileSync(
    gh,
    `#!${process.execPath}
import { readFileSync, writeFileSync } from "node:fs";
const path = process.argv.at(-1).replace("repos/${REPO}/", "");
if (path === "pulls/41") {
  console.log(JSON.stringify({
    merged: true, merge_commit_sha: ${JSON.stringify(MERGE)}, merged_at: ${JSON.stringify(AT)},
    title: "T", body: "B", labels: [],
    head: { ref: "jig/issue-12-1", sha: ${JSON.stringify(MERGE)} }, base: { sha: ${JSON.stringify(MERGE)} },
  }));
} else if (path === "issues/12") {
  const n = Number(readFileSync(${JSON.stringify(issueCountFile)}, "utf8")) + 1;
  writeFileSync(${JSON.stringify(issueCountFile)}, String(n));
  console.log(JSON.stringify({
    number: 12, state: "open", title: "T", body: "B", comments: 0,
    repository_url: "https://api.github.com/repos/${REPO}", labels: [],
  }));
} else {
  console.log("[]");
}
`,
    { mode: 0o700 },
  );
  const hub: Pick<HostHub, "world"> = {
    async world(_id, _threadsOnly, limits) {
      await new Promise<void>((_, reject) => {
        limits?.signal?.addEventListener(
          "abort",
          () => reject(new EnrollmentFailure("hub-unreachable", "timed out")),
          { once: true },
        );
      });
      throw new Error("unreachable");
    },
  };
  const target = {
    targetKind: "followup",
    prNumber: 41,
    mergeSha: MERGE,
    owedArms: ["tracker"],
  } as unknown as FollowupTarget;
  const readEvidence = readFollowupEvidence(
    { gh, state: dir, ownIssues: async () => new Set() },
    hub,
    "w1",
    5,
    REPO,
    target,
    undefined,
    (_r, _b, limits, fn) =>
      fn(["jig:hold"], {
        signal: AbortSignal.any([
          limits.signal,
          AbortSignal.timeout(limits.timeoutMs),
        ]),
        timeoutMs: limits.timeoutMs,
      }),
    Date.now,
  );
  await expect(
    readEvidence(new AbortController().signal, 150, false),
  ).rejects.toBeInstanceOf(EnrollmentFailure);
  expect(Number(readFileSync(issueCountFile, "utf8"))).toBe(1);
});

test("on last look, a GitHub rate-limit preserves its retry wait and a Hub unread skips the second issue read", async () => {
  const dir = mkdtempSync(join(scratch, "gh-precedence-"));
  const modeFile = join(dir, "mode");
  const issueCountFile = join(dir, "issue-reads");
  writeFileSync(issueCountFile, "0");
  const gh = join(dir, "gh");
  writeFileSync(
    gh,
    `#!${process.execPath}
import { readFileSync, writeFileSync } from "node:fs";
const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
const path = process.argv.at(-1).replace("repos/${REPO}/", "");
if (mode === "gh-limit" && path === "pulls/41") {
  console.log("HTTP/2 403\\r\\nretry-after: 12\\r\\n\\r\\nAPI rate limit exceeded");
  process.exit(1);
}
if (mode === "slow-pull" && path === "pulls/41") {
  await Bun.sleep(5_000);
}
if (path === "pulls/41") {
  console.log(JSON.stringify({
    merged: true, merge_commit_sha: ${JSON.stringify(MERGE)}, merged_at: ${JSON.stringify(AT)},
    title: "T", body: "B", labels: [],
    head: { ref: "jig/issue-12-1", sha: ${JSON.stringify(MERGE)} }, base: { sha: ${JSON.stringify(MERGE)} },
  }));
} else if (path === "issues/12") {
  const n = Number(readFileSync(${JSON.stringify(issueCountFile)}, "utf8")) + 1;
  writeFileSync(${JSON.stringify(issueCountFile)}, String(n));
  console.log(JSON.stringify({
    number: 12, state: "open", title: "T", body: "B", comments: 0,
    repository_url: "https://api.github.com/repos/${REPO}", labels: [],
  }));
} else {
  console.log("[]");
}
`,
    { mode: 0o700 },
  );
  const target = {
    targetKind: "followup",
    prNumber: 41,
    mergeSha: MERGE,
    owedArms: ["tracker"],
  } as unknown as FollowupTarget;

  // Case 1: gh hits 403 retry-after: 12 while Hub is pending and turns its abort into EnrollmentFailure.
  writeFileSync(modeFile, "gh-limit");
  const readGhLimited = readFollowupEvidence(
    { gh, state: dir, ownIssues: async () => new Set() },
    {
      async world(_id, _threadsOnly, limits) {
        await new Promise<void>((_, reject) => {
          limits?.signal?.addEventListener(
            "abort",
            () => reject(new EnrollmentFailure("hub-unreachable", "aborted")),
            { once: true },
          );
        });
        throw new Error("unreachable");
      },
    },
    "w1",
    5,
    REPO,
    target,
    undefined,
    (_r, _b, limits, fn) => fn([], limits),
    Date.now,
  );
  let ghError: unknown;
  try {
    await readGhLimited(AbortSignal.timeout(4_000), 4_000, true);
  } catch (error) {
    ghError = error;
  }
  expect(ghError).toBeInstanceOf(RequestLimited);
  expect((ghError as RequestLimited).waitMs).toBe(12_000);

  // Case 2: Hub answers unread with retryMs=9_000 while gh is slow; Hub retryMs wins and no issue read runs.
  writeFileSync(modeFile, "slow-pull");
  writeFileSync(issueCountFile, "0");
  const readHubLimited = readFollowupEvidence(
    { gh, state: dir, ownIssues: async () => new Set() },
    {
      async world() {
        await Bun.sleep(20);
        throw new HubRefusal("not-found", "quota-wait", 9_000);
      },
    },
    "w1",
    5,
    REPO,
    target,
    undefined,
    (_r, _b, limits, fn) => fn([], limits),
    Date.now,
  );
  let hubError: unknown;
  try {
    await readHubLimited(AbortSignal.timeout(4_000), 4_000, true);
  } catch (error) {
    hubError = error;
  }
  expect(hubError).toBeInstanceOf(RequestLimited);
  expect((hubError as RequestLimited).waitMs).toBe(9_000);
  expect(Number(readFileSync(issueCountFile, "utf8"))).toBe(0);
});
