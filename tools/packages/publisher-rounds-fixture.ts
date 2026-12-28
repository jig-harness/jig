// Scope: what the tests of unasked rounds and follow-ups share: an open pull
// request, a round on it, a merged one with its follow-up, and their patches.
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  digestOf,
  type Proposal,
} from "../../packages/dispatcher/src/publisher/proposal.ts";
import { BRANCH, type PublisherScratch, REPO } from "./publisher-fixture.ts";

export const POLICY = ".config/jig.yaml";
export const PULL_WORK = "pull:github.com:12345:41";
export const protecting = (paths: string) =>
  `pull_requests: { publish: { protected_paths: [${paths}] } }\n`;
export const published = { state: "published", pullRequest: 41 } as const;

export function measure(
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
export function patchFor(host: PublisherScratch, path: string, text: string) {
  const head = host.remote.git("rev-parse", "HEAD").trim();
  host.remote.put(path, text);
  host.remote.git("add", path);
  const patch = host.remote.git("diff", "--cached", "--binary");
  host.remote.git("reset", "--quiet", "--hard", head);
  host.remote.git("clean", "-dfq");
  return patch;
}

/** Set up an open pull request on `BRANCH` targeting `base` with `policy`. */
export function openPull(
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
export function roundRequest(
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
export function followupRequest(
  host: PublisherScratch,
  {
    policy,
    changedPath = "README.md",
    changedText = "merged\n",
    link = false,
    base = "main",
    mainPolicy,
    assignee,
  }: {
    assignee?: string;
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
        ...(assignee ? { assignee } : {}),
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
      followup: { prNumber: 41, clearStateLabels: true },
    }),
  };
}
