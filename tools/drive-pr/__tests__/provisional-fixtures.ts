/**
 * A fake forge for the provisional-decision suites: a
 * `gh` that answers from files in `$PROV_FAKE_DIR` and records what it was
 * asked to change.
 *
 * - `threads.json`: the pull request's unresolved threads, as
 *   `list-unresolved-threads.ts` reads them (`threadsPayload`).
 * - `thread-<id>.json`: one thread's comments, for the single-thread reads
 *   (`more-<id>` says the thread holds a further page of them).
 * - `comments-<N>.json`: pull request N's conversation comments.
 * - `pr-<N>.json`: `gh pr view N` (title, url, state, body, author).
 *   `login`: the signed-in login.
 * - `fail-repo-view` makes `gh repo view` fail; `repo-view.txt` is what its
 *   `--jq` form prints instead of the checkout's owner/name.
 * - Writes `replies.jsonl` (each posted reply), `resolved.txt` (each resolved
 *   thread) and `calls.log`.
 *
 * Every script is spawned in a scratch `git init` tree with `$DRIVE_PR_STATE_DIR`
 * at a clone-scoped leaf and an explicit `$DRIVE_PR_SESSION`, as the
 * triage-thread suite does, so no subprocess reads this checkout's state.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { gitIdentityEnv } from "../../../plugin/shared/drive/proc.ts";
import { stateDirIdentityToken } from "../../../packages/harness/src/skills/drive-pr/lib/state/lease.ts";
import { scopedStateDir } from "./scoped-state-dir.ts";
import { copyEmptyRepo } from "../../../plugin/shared/__tests__/scratch-repo-templates.ts";
import { commitPolicyBase } from "../../../lib/test-helpers/policy-base.ts";

export const SCRIPTS = join(
  import.meta.dir,
  "../../../packages/harness/src/skills/drive-pr",
);
export const RRC = join(SCRIPTS, "../resolve-review-comments");

const FAKE_GH = `#!/usr/bin/env bun
const fs = require("node:fs");
const F = process.env.PROV_FAKE_DIR;
const args = process.argv.slice(2);
const joined = args.join(" ");
fs.appendFileSync(F + "/calls.log", joined + "\\n");
const file = (name) => F + "/" + name;
const has = (name) => fs.existsSync(file(name));
const read = (name) => fs.readFileSync(file(name), "utf8");
const out = (text) => { process.stdout.write(text); process.exit(0); };
const value = (prefix) => (args.find((a) => a.startsWith(prefix)) ?? "").slice(prefix.length);
if (args[0] === "repo" && args[1] === "view") {
  if (has("fail-repo-view")) { process.stderr.write("repo view failed\\n"); process.exit(1); }
  if (has("repo-view.txt") && args.includes("--jq")) out(read("repo-view.txt"));
  if (args.includes("-q")) out("example-org example-repo\\n");
  if (args.includes("--jq")) out("example-org/example-repo\\n");
  out(JSON.stringify({ owner: { login: "example-org" }, name: "example-repo", nameWithOwner: "example-org/example-repo" }));
}
if (args[0] === "pr" && args[1] === "view") {
  const n = args[2];
  if (!has("pr-" + n + ".json")) { process.stderr.write("no pull request " + n + "\\n"); process.exit(1); }
  const pr = JSON.parse(read("pr-" + n + ".json"));
  if (args.includes("--jq")) out(String(pr.headRefOid ?? "") + "\\n");
  out(JSON.stringify(pr));
}
if (args[0] === "api" && args[1] === "user") {
  if (!has("login")) process.exit(1);
  out(read("login").trim() + "\\n");
}
const permissionPath = args.find((a) => a.includes("/collaborators/") && a.endsWith("/permission"));
if (permissionPath !== undefined) {
  const author = permissionPath.split("/").at(-2);
  const writers = ["operator", "lead", "alice", "bob"];
  out(JSON.stringify({ permission: writers.includes(author) ? "write" : "read" }));
}
if (joined.includes("pullRequest{number repository")) {
  const id = value("id=") || value("threadId=");
  if (has("answer-" + id + ".json")) out(read("answer-" + id + ".json"));
  const target = has("thread-" + id + "-pr.json")
    ? JSON.parse(read("thread-" + id + "-pr.json"))
    : { number: 12, repository: { nameWithOwner: "example-org/example-repo" } };
  const comments = JSON.parse(read("thread-" + id + ".json"));
  out(JSON.stringify({ data: { node: { __typename: "PullRequestReviewThread", id, isResolved: has("resolved.txt") && read("resolved.txt").split("\\n").includes(id), pullRequest: target, comments: { pageInfo: { hasNextPage: has("more-" + id) }, nodes: comments } } } }));
}
if (joined.includes("pullRequest { number state }"))
  out(JSON.stringify({ data: { node: { __typename: "PullRequestReviewThread", id: value("threadId="), pullRequest: { number: 12, state: "OPEN" } } } }));
if (joined.includes("viewer { login }")) {
  const id = value("threadId=");
  const login = has("login") ? read("login").trim() : "operator";
  const comments = JSON.parse(read("thread-" + id + ".json"));
  const replies = has("replies.jsonl") ? read("replies.jsonl").split("\\n").filter(Boolean).map(x => JSON.parse(x)).filter(x => x.threadId === id) : [];
  for (const r of replies) {
    comments.push({ author: { login: r.author, __typename: "User" }, authorAssociation: "MEMBER", body: r.body, createdAt: r.createdAt });
  }
  const repository = { nameWithOwner: "example-org/example-repo" };
  const node = { id, repository, comments: { nodes: comments, pageInfo: { hasNextPage: false, endCursor: null } } };
  if (joined.includes("editor { login }")) {
    const target = has("thread-" + id + "-pr.json") ? JSON.parse(read("thread-" + id + "-pr.json")) : { number: 12, repository };
    node.pullRequest = { state: "OPEN", ...target };
    node.isResolved = has("resolved.txt") && read("resolved.txt").split("\\n").includes(id);
    comments.forEach((c, i) => Object.assign(c, {
      id: c.id ?? ("PRRC_" + id + "_" + i),
      url: c.url ?? ("https://example.invalid/" + id + "/comment-" + i),
      lastEditedAt: c.lastEditedAt ?? null,
      editor: c.editor ?? null,
    }));
  }
  out(JSON.stringify({ data: { viewer: { login }, node } }));
}
if (joined.includes("addPullRequestReviewThreadReply")) {
  const req = JSON.parse(fs.readFileSync(0, "utf8"));
  const n = has("replies.jsonl") ? read("replies.jsonl").split("\\n").filter(Boolean).length : 0;
  const comments = JSON.parse(read("thread-" + req.variables.threadId + ".json"));
  const createdAt = new Date(Math.max(0, ...comments.map(c => Date.parse(c.createdAt))) + 60_000).toISOString();
  fs.appendFileSync(file("replies.jsonl"), JSON.stringify({ ...req.variables, author: has("login") ? read("login").trim() : "operator", createdAt }) + "\\n");
  out("https://example.invalid/reply-" + (n + 1) + "\\n");
}
if (joined.includes("unresolveReviewThread")) {
  const id = value("threadId=");
  const left = has("resolved.txt") ? read("resolved.txt").split("\\n").filter((x) => x && x !== id) : [];
  fs.writeFileSync(file("resolved.txt"), left.map((x) => x + "\\n").join(""));
  fs.appendFileSync(file("unresolved.txt"), id + "\\n");
  out("false\\n");
}
if (joined.includes("resolveReviewThread")) {
  fs.appendFileSync(file("resolved.txt"), value("threadId=") + "\\n");
  out("true\\n");
}
if (joined.includes("reviewThreads(")) out(read("threads.json"));
if (joined.includes("node(id:$id)") || joined.includes("node(id:")) {
  const id = value("id=");
  if (!has("thread-" + id + ".json")) { process.stderr.write("no thread " + id + "\\n"); process.exit(1); }
  const comments = JSON.parse(read("thread-" + id + ".json"));
  out(JSON.stringify({ data: { node: { repository: { nameWithOwner: "example-org/example-repo" }, isResolved: has("resolved.txt") && read("resolved.txt").split("\\n").includes(id), comments: { pageInfo: { hasNextPage: has("more-" + id) }, nodes: comments } } } }));
}
const issue = joined.match(/issues\\/(\\d+)\\/comments/);
if (issue && has("fail-comments-after")) {
  const reads = (has("comments-reads") ? Number(read("comments-reads")) : 0) + 1;
  fs.writeFileSync(file("comments-reads"), String(reads));
  if (reads > Number(read("fail-comments-after"))) { process.stderr.write("comments failed\\n"); process.exit(1); }
}
if (issue) out(JSON.stringify([has("comments-" + issue[1] + ".json") ? JSON.parse(read("comments-" + issue[1] + ".json")) : []]));
process.stderr.write("fake gh: unhandled " + joined + "\\n");
process.exit(1);
`;

export interface Comment {
  author: string;
  association: string;
  body: string;
  at?: string;
}

/** One thread's comments as the GraphQL readers see them. */
export function commentNodes(threadId: string, comments: Comment[]) {
  return comments.map((c, i) => ({
    url: `https://example.invalid/${threadId}/comment-${i}`,
    author: {
      login: c.author,
      __typename: c.author.endsWith("[bot]") ? "Bot" : "User",
    },
    authorAssociation: c.association,
    body: c.body,
    createdAt: c.at ?? new Date(Date.UTC(2026, 9, 27, 0, i)).toISOString(),
  }));
}

/** The unresolved-threads listing for `threads`. */
export function threadsPayload(
  threads: Array<{ id: string; comments: Comment[] }>,
): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: threads.map((t) => ({
              id: t.id,
              isResolved: false,
              isOutdated: false,
              path: "a.ts",
              line: 1,
              comments: {
                pageInfo: { hasNextPage: false },
                nodes: commentNodes(t.id, t.comments),
              },
            })),
          },
        },
      },
    },
  });
}

export interface Forge {
  dir: string;
  tree: string;
  stateDir: string;
  env: Record<string, string>;
  write(name: string, value: unknown): void;
  thread(id: string, comments: Comment[]): void;
  replies(): Array<{ threadId: string; body: string }>;
  resolved(): string[];
  calls(): string[];
}

let sharedProvisionalBin: string | null = null;
function provisionalBinDir(): string {
  if (sharedProvisionalBin === null) {
    sharedProvisionalBin = mkdtempSync(join(tmpdir(), "provisional-bin-"));
    writeFakeProgram(join(sharedProvisionalBin, "gh"), FAKE_GH);
  }
  return sharedProvisionalBin;
}

/**
 * A fake forge, a scratch tree and a state directory; `overlay` is the
 * repository's configuration, on its base branch as in its working tree.
 */
export function fakeForge(overlay = ""): Forge {
  const root = mkdtempSync(join(tmpdir(), "provisional-"));
  const dir = join(root, "forge");
  const localBin = join(root, "bin");
  const bin = provisionalBinDir();
  const tree = join(root, "tree");
  mkdirSync(dir, { recursive: true });
  mkdirSync(localBin, { recursive: true });
  copyEmptyRepo(tree, gitIdentityEnv(), false);
  writeFileSync(
    join(dir, "pr-12.json"),
    JSON.stringify({ author: { login: "pr-author" } }),
  );
  const overlayFile = join(root, "jig.yaml");
  writeFileSync(overlayFile, overlay);
  const stateDir = scopedStateDir(join(root, "state"), tree);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env))
    if (v !== undefined && !k.startsWith("GIT_") && !k.startsWith("DRIVE_PR_"))
      env[k] = v;
  Object.assign(env, {
    PATH: `${localBin}${delimiter}${bin}${delimiter}${process.env.PATH ?? ""}`,
    PROV_FAKE_DIR: dir,
    DRIVE_PR_STATE_DIR: stateDir,
    DRIVE_PR_STATE_DIR_IDENTITY: stateDirIdentityToken(stateDir),
    DRIVE_PR_SESSION: String(process.pid),
    DRIVE_PR_HANDOFF_DIR: join(root, "handoff"),
    JIG_OVERLAY: overlayFile,
    // A driver pass reads its ceiling and park classes from the base branch:
    // the base holds the same configuration.
    ...commitPolicyBase(tree, overlay),
    JIG_HOME: join(root, "home"),
    HOME: join(root, "home"),
    USERPROFILE: join(root, "home"),
  });
  const lines = (name: string) =>
    existsSync(join(dir, name))
      ? readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean)
      : [];
  return {
    dir,
    tree,
    stateDir,
    env,
    write: (name, value) =>
      writeFileSync(
        join(dir, name),
        typeof value === "string" ? value : JSON.stringify(value),
      ),
    thread: (id, comments) =>
      writeFileSync(
        join(dir, `thread-${id}.json`),
        JSON.stringify(commentNodes(id, comments)),
      ),
    replies: () => lines("replies.jsonl").map((l) => JSON.parse(l)),
    resolved: () => lines("resolved.txt"),
    calls: () => lines("calls.log"),
  };
}

/** Run a drive-pr or resolve-review-comments script in the forge's tree. */
export async function runIn(
  forge: Forge,
  script: string,
  args: string[],
  opts: { stdin?: string; env?: Record<string, string> } = {},
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn([process.execPath, script, ...args], {
    cwd: forge.tree,
    env: { ...forge.env, ...(opts.env ?? {}) },
    stdin: opts.stdin === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (opts.stdin !== undefined && proc.stdin) {
    proc.stdin.write(opts.stdin);
    await proc.stdin.end();
  }
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}
