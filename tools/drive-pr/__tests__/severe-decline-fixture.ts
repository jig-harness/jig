/**
 * A fake forge for the severe-decline suites: review threads whose comments
 * carry node ids, permalinks, times and edits, and a reply that is stored and
 * answered with its id and text, so the posting scripts leave their receipts
 * as they do against GitHub. `$SD_FORGE` holds the threads and what was done
 * to them; the scripts run for pull request 12 in a scratch tree with a state
 * directory and a home of its own.
 */
import { afterAll, beforeAll } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { commitPolicyBase } from "../../../lib/test-helpers/policy-base.ts";
import { gitIdentityEnv } from "../../../plugin/shared/drive/proc.ts";
import { skillArgv } from "../../../plugin/shared/skill-program.ts";
import { copyEmptyRepo } from "../../../plugin/shared/__tests__/scratch-repo-templates.ts";
import { stateDirIdentityToken } from "../../../packages/harness/src/skills/drive-pr/lib/state/lease.ts";
import type { DriveState } from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import { scopedStateDir } from "./scoped-state-dir.ts";

export const SKILLS = join(
  import.meta.dir,
  "../../../packages/harness/src/skills",
);
export const TRIAGE = join(SKILLS, "drive-pr/triage-thread.ts");
export const RECONCILE = join(SKILLS, "drive-pr/reconcile-replied-threads.ts");
export const DRIVE_STATE = join(SKILLS, "drive-pr/drive-state.ts");
export const REPLY = join(SKILLS, "resolve-review-comments/reply-to-thread.ts");

const FAKE_GH = `#!/usr/bin/env bun
const fs = require("node:fs");
const file = process.env.SD_FORGE;
const forge = JSON.parse(fs.readFileSync(file, "utf8"));
const save = () => fs.writeFileSync(file, JSON.stringify(forge));
const args = process.argv.slice(2);
const joined = args.join(" ");
const out = (value) => { process.stdout.write(typeof value === "string" ? value : JSON.stringify(value)); process.exit(0); };
const value = (name) => { const a = args.find((x) => x.startsWith(name + "=")); return a === undefined ? "" : a.slice(name.length + 1); };
if (args[0] === "repo") out(args.includes("--jq") ? "example-org/example-repo\\n" : { owner: { login: "example-org" }, name: "example-repo", nameWithOwner: "example-org/example-repo" });
if (args[0] === "pr") {
  const pr = { number: 12, author: { login: "pr-author" }, headRefOid: "a".repeat(40), state: "OPEN", url: "https://example.invalid/pull/12" };
  const field = /^\\.(\\w+)$/.exec(args.at(-1));
  out(field ? pr[field[1]] + "\\n" : pr);
}
if (args[0] === "api" && args[1] === "user") out("operator\\n");
const permission = /collaborators\\/([^/]+)\\/permission/.exec(joined);
if (permission) out({ permission: ["operator", "lead"].includes(permission[1]) ? "write" : "read" });
const node = (id) => {
  const t = forge.threads[id];
  if (t === undefined) { process.stderr.write("no thread " + id + "\\n"); process.exit(1); }
  return { __typename: "PullRequestReviewThread", id, isResolved: t.resolved, isOutdated: false, path: "src/a.ts", line: 1,
    repository: { nameWithOwner: "example-org/example-repo" },
    pullRequest: { number: t.pr, state: forge.merged ? "MERGED" : "OPEN", headRefOid: "a".repeat(40), repository: { nameWithOwner: t.repo, url: "https://example.invalid" } },
    comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: t.comments } };
};
if (joined.includes("--input -")) {
  const { variables } = JSON.parse(fs.readFileSync(0, "utf8"));
  const t = forge.threads[variables.threadId];
  if (forge.failPost) process.exit(1);
  const id = "PRRC_post" + ++forge.posts;
  const at = new Date(Date.now() - 1000).toISOString().replace(/\\.\\d+Z$/, "Z");
  const url = "https://example.invalid/pull/12#" + id;
  t.comments.push({ id, url, body: variables.body, createdAt: at, lastEditedAt: null, editor: null, author: { login: "operator", __typename: "User" }, authorAssociation: "MEMBER", viewerDidAuthor: true });
  save();
  out(url + "\\n" + JSON.stringify({ id, body: variables.body }) + "\\n");
}
if (joined.includes("resolveReviewThread")) {
  if (forge.failResolve) process.exit(1);
  forge.threads[value("threadId")].resolved = true;
  save();
  out("true\\n");
}
if (joined.includes("reviewThreads(")) out({ data: { viewer: { login: "operator" }, repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: Object.keys(forge.threads).map(node) } } } } });
if (joined.includes("node(id:")) {
  if (forge.failRead && joined.includes("lastEditedAt")) process.exit(1);
  const id = value("threadId") || value("id");
  const response = { data: { viewer: { login: "operator" }, node: node(id) } };
  const evidence = joined.includes("lastEditedAt");
  if (evidence) {
    const first = response.data.node.comments.nodes[0];
    if (forge.missingEdit) delete first.lastEditedAt;
    if (forge.badEditTime) {
      first.lastEditedAt = "yesterday";
      first.editor = { login: first.author.login };
    }
    if (forge.badEditType) first.lastEditedAt = 42;
    if (forge.partialRead) {
      first.lastEditedAt = null;
      response.errors = [{ message: "incomplete comment data" }];
    }
  }
  if (forge.replaceRuling) {
    if (evidence && !forge.sawEvidence) {
      forge.sawEvidence = true;
      save();
    } else if (joined.includes("pullRequest { number state }") &&
               (forge.sawEvidence || process.env.SD_MAIN_PROBE === "1")) {
      delete forge.replaceRuling;
      save();
      const result = Bun.spawnSync([process.execPath, process.env.SD_STATE_SCRIPT, "rule", "12"], {
        stdin: Buffer.from(JSON.stringify({
          key: id, verdict: "rejected", ruledBy: "session",
          contextAt: new Date(Date.now() - 60_000).toISOString(),
        })),
      });
      if (result.exitCode !== 0) { process.stderr.write(result.stderr); process.exit(1); }
    }
  }
  if (forge.editAfterRead && (evidence || process.env.SD_MAIN_PROBE === "1")) {
    const before = JSON.stringify(response);
    forge.threads[id].comments[0].lastEditedAt = new Date().toISOString();
    delete forge.editAfterRead;
    save();
    out(before);
  }
  out(response);
}
process.stderr.write("fake gh: unhandled " + joined + "\\n");
process.exit(1);
`;

/** A comment on a fake thread; a bot's by default. */
export interface FakeComment {
  /** `null` once the account is deleted. */
  author?: string | null;
  type?: "User" | "Bot";
  body: string;
  /** Posted at this time; two hours ago by default. */
  at?: string;
  editedAt?: string;
  editor?: string;
}

/** The configured reviewer's login, whose findings carry a bold severity word. */
export const REVIEWER = "example-review";
export const HIGH =
  "🟠 **high** (high confidence, quick) — the token is never checked.";

/** `minutes` ago, in whole seconds as GitHub gives them. */
export const ago = (minutes: number): string =>
  new Date(Date.now() - minutes * 60_000).toISOString().replace(/\.\d+Z$/, "Z");

let root = "";
let bin = "";
let count = 0;

/** Registers the fake forge for the calling test file. */
export function useDeclineForge(): void {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "severe-decline-"));
    bin = join(root, "bin");
    mkdirSync(bin);
    writeFakeProgram(join(bin, "gh"), FAKE_GH);
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));
}

export interface Run {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface DeclineForge {
  env: Record<string, string>;
  /** Run a script as a driver pass does, or outside a drive. */
  run(
    script: string,
    args: string[],
    opts?: { stdin?: string; drive?: boolean; env?: Record<string, string> },
  ): Promise<Run>;
  /** `resolve-thread.ts` on its own, as a pass can call it. */
  resolve(thread: string): Promise<Run>;
  state(args: string[], stdin?: string): Promise<Run>;
  read(): Promise<DriveState>;
  rule(ruling: Record<string, unknown>): Promise<Run>;
  comment(thread: string, comment: FakeComment): void;
  /** Edit the finding that opened the thread, by its own author unless `editor` says otherwise. */
  edit(thread: string, body: string, editor?: string): void;
  bodies(thread: string): string[];
  resolved(thread: string): boolean;
  /** Set a failure the fake answers with. */
  set(
    flag:
      | "failPost"
      | "failResolve"
      | "failRead"
      | "merged"
      | "missingEdit"
      | "badEditTime"
      | "badEditType"
      | "partialRead"
      | "editAfterRead"
      | "replaceRuling",
    on: boolean,
  ): void;
}

function commentNode(thread: string, i: number, c: FakeComment) {
  const type = c.type ?? "Bot";
  return {
    id: `PRRC_${thread}_${i}`,
    url: `https://example.invalid/pull/12#${thread}-${i}`,
    body: c.body,
    createdAt: c.at ?? ago(120),
    lastEditedAt: c.editedAt ?? null,
    editor: c.editor === undefined ? null : { login: c.editor },
    author:
      c.author === null
        ? null
        : { login: c.author ?? REVIEWER, __typename: type },
    authorAssociation: type === "User" ? "MEMBER" : "NONE",
    viewerDidAuthor: false,
  };
}

const OVERLAY = `review:
  reviewer_app: ${REVIEWER}
`;

/** A fake forge holding `threads`, each its comments (`pr` other than 12 for a foreign one). */
export function declineForge(
  threads: Record<
    string,
    FakeComment[] | { pr: number; repo?: string; comments: FakeComment[] }
  >,
  overlay = OVERLAY,
): DeclineForge {
  const dir = join(root, `forge-${++count}`);
  const tree = join(dir, "tree");
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  copyEmptyRepo(tree, gitIdentityEnv(), false);
  const file = join(dir, "forge.json");
  const load = () => JSON.parse(readFileSync(file, "utf8"));
  const save = (forge: unknown) => writeFileSync(file, JSON.stringify(forge));
  save({
    posts: 0,
    threads: Object.fromEntries(
      Object.entries(threads).map(([id, given]) => {
        const {
          pr,
          comments,
          repo = "example-org/example-repo",
        } = Array.isArray(given) ? { pr: 12, comments: given } : given;
        const nodes = comments.map((c, i) => commentNode(id, i, c));
        return [id, { pr, repo, resolved: false, comments: nodes }];
      }),
    ),
  });
  const overlayFile = join(dir, "jig.yaml");
  writeFileSync(overlayFile, overlay);
  const stateDir = scopedStateDir(join(dir, "state"), tree);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env))
    if (v !== undefined && !/^(GIT_|DRIVE_PR_|RRC_)/.test(k)) env[k] = v;
  Object.assign(env, {
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    SD_FORGE: file,
    SD_STATE_SCRIPT: DRIVE_STATE,
    DRIVE_PR_STATE_DIR: stateDir,
    DRIVE_PR_STATE_DIR_IDENTITY: stateDirIdentityToken(stateDir),
    DRIVE_PR_SESSION: String(process.pid),
    DRIVE_PR_HANDOFF_DIR: join(dir, "handoff"),
    JIG_OVERLAY: overlayFile,
    ...commitPolicyBase(tree, overlay),
    JIG_HOME: home,
    HOME: home,
    USERPROFILE: home,
  });
  const spawn = async (
    argv: string[],
    opts: Parameters<DeclineForge["run"]>[2] = {},
  ): Promise<Run> => {
    const proc = Bun.spawn(argv, {
      cwd: tree,
      env: {
        ...env,
        ...(opts.drive === false ? {} : { DRIVE_PR_TARGET: "12" }),
        ...opts.env,
      },
      stdin: Buffer.from(opts.stdin ?? ""),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode };
  };
  const run: DeclineForge["run"] = (script, args, opts) =>
    spawn([process.execPath, script, ...args], opts);
  const state: DeclineForge["state"] = (args, stdin) =>
    run(DRIVE_STATE, args, stdin === undefined ? {} : { stdin });
  return {
    env,
    run,
    resolve: (thread) =>
      spawn(skillArgv("resolve-review-comments", "resolve-thread", [thread])),
    state,
    read: async () => JSON.parse((await state(["get", "12"])).stdout),
    rule: (ruling) => state(["rule", "12"], JSON.stringify(ruling)),
    comment: (thread, c) => {
      const forge = load();
      const t = forge.threads[thread];
      t.comments.push(commentNode(thread, t.comments.length, c));
      save(forge);
    },
    edit: (thread, body, editor = REVIEWER) => {
      const forge = load();
      Object.assign(forge.threads[thread].comments[0], {
        body,
        lastEditedAt: ago(0),
        editor: { login: editor },
      });
      save(forge);
    },
    bodies: (thread) =>
      load().threads[thread].comments.map((c: { body: string }) => c.body),
    resolved: (thread) => load().threads[thread].resolved,
    set: (flag, on) => save({ ...load(), [flag]: on }),
  };
}

/** A ruling that counts, unless `over` spoils it. */
export const ruling = (
  key: string,
  over: Record<string, unknown> = {},
): Record<string, unknown> => ({
  key,
  verdict: "rejected",
  ruledBy: "arbiter",
  contextAt: ago(1),
  passAnswer: "rejected",
  ...over,
});
