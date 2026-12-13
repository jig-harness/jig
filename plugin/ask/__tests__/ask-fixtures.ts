/**
 * A world for `jig ask` and `jig send`: a fake `gh` that answers the
 * conditional reads (`gh api -i <path>`) from JSON files named after the
 * path, records each call, and logs the writes `jig send` makes (a label
 * edit, a comment posted) without making them, rewrites or removes a claim
 * comment in its listing as `jig dispatch clear` settles it, a checkout whose remote
 * names the test repository, an empty home of
 * its own, and helpers that write the dispatcher's records into that home the
 * way a tick would. `jig ask` runs as a child with that home, so nothing it
 * reads or migrates is the real one.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { closeStateDb } from "../../dispatch/lib/state.ts";

export const REPO = "example-org/example-repo";
const JIG = resolve(import.meta.dir, "../../jig.ts");
const BUNFIG = resolve(import.meta.dir, "../../dispatch/bunfig.toml");

const FAKE_GH = `#!/usr/bin/env bun
const fs = require("node:fs");
const F = process.env.ASK_FAKE_DIR;
const args = process.argv.slice(2);
if (process.env.ASK_FORGE_DELAY_MS) Bun.sleepSync(Number(process.env.ASK_FORGE_DELAY_MS));
fs.appendFileSync(F + "/gh-calls.log", args.join(" ") + "\\n");
// The login a write acts as: user.json's, as gh prints it with --jq .login, after the headers when --include asks for them.
if (args[0] === "api" && args[1] === "user" && args[2] === "--jq" && args.includes("--include")) {
  const file = F + "/api/user.json";
  if (!fs.existsSync(file)) { process.stdout.write("HTTP/2.0 404 Not Found\\r\\n\\r\\n{}"); process.exit(1); }
  process.stdout.write("HTTP/2.0 200 OK\\r\\n\\r\\n" + JSON.parse(fs.readFileSync(file, "utf8")).login + "\\n");
  process.exit(0);
}
// Repository permission lookups authenticate the member-authored fixture
// comments: an author whose every fixture comment carries an association
// GitHub gives an outsider (NONE, CONTRIBUTOR) reads, everyone else writes.
// A test can still supply an exact response through api().
const permissionPath = args[0] === "api" ? args.find((arg) => arg.startsWith("repos/")) : undefined;
if (/^repos\\/[^/]+\\/[^/]+\\/collaborators\\/[^/]+\\/permission$/.test(permissionPath ?? "")) {
  const file = F + "/api/" + permissionPath.replace(/\\//g, "_") + ".json";
  const author = decodeURIComponent(permissionPath.split("/")[4]);
  const outsider = ["NONE", "CONTRIBUTOR", "FIRST_TIMER", "FIRST_TIME_CONTRIBUTOR"];
  const associations = fs.existsSync(F + "/api") ? fs.readdirSync(F + "/api")
    .filter((name) => name.endsWith(".json"))
    .flatMap((name) => { try { const v = JSON.parse(fs.readFileSync(F + "/api/" + name, "utf8")); return Array.isArray(v) ? v : []; } catch { return []; } })
    .filter((c) => c && c.user && c.user.login === author && typeof c.author_association === "string")
    .map((c) => c.author_association) : [];
  const reads = associations.length > 0 && associations.every((a) => outsider.includes(a));
  const body = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : JSON.stringify({ permission: reads ? "read" : "write" });
  process.stdout.write(args.includes("-i") || args.includes("--include") ? "HTTP/2.0 200 OK\\r\\n\\r\\n" + body : body);
  process.exit(0);
}
// A paged read is sent a page at a time with --include after its path, as the shared records' listing is.
const paged = args[0] === "api" && args.length === 3 && args[2] === "--include";
if (args[0] === "api" && (args[1] === "-i" || paged)) {
  const path = paged ? args[1] : args[args.length - 1];
  const [base, query] = path.split("?");
  const file = F + "/api/" + base.replace(/\\//g, "_") + ".json";
  if (fs.existsSync(F + "/api-fail")) { process.stdout.write("HTTP/2.0 502 Bad Gateway\\r\\n\\r\\n{}"); process.exit(1); }
  // A path's refusal: the status line and headers gh prints with -i, its error output, exit 1.
  const refusal = F + "/api-refuse/" + base.replace(/\\//g, "_") + ".json";
  if (fs.existsSync(refusal)) { const r = JSON.parse(fs.readFileSync(refusal, "utf8")); process.stdout.write(r.head + "\\r\\n\\r\\n{}"); process.stderr.write(r.stderr + "\\n"); process.exit(1); }
  if (!fs.existsSync(file)) { process.stdout.write("HTTP/2.0 404 Not Found\\r\\n\\r\\n{}"); process.exit(1); }
  let body = JSON.parse(fs.readFileSync(file, "utf8"));
  if (Array.isArray(body) && query !== undefined) {
    const q = new URLSearchParams(query);
    const per = Number(q.get("per_page") ?? "30");
    const page = Number(q.get("page") ?? "1");
    body = body.slice((page - 1) * per, page * per);
  }
  process.stdout.write("HTTP/2.0 200 OK\\r\\nEtag: \\"x\\"\\r\\n\\r\\n" + JSON.stringify(body));
  process.exit(0);
}
// A claim comment rewritten (PATCH) or withdrawn (DELETE) in the comments file that holds it; comment-write-fail refuses both.
const method = args[0] === "api" && args.includes("-X") ? args[args.indexOf("-X") + 1] : null;
if (method === "PATCH" || method === "DELETE") {
  const path = args[args.indexOf("-X") + 2];
  const id = Number((path.match(/issues\\/comments\\/(\\d+)$/) || [])[1]);
  if (fs.existsSync(F + "/comment-write-fail")) { process.stderr.write("gh: HTTP 502: Bad Gateway\\n"); process.exit(1); }
  fs.appendFileSync(F + "/gh-writes.log", JSON.stringify(args) + "\\n");
  const files = fs.readdirSync(F + "/api").filter((n) => /_issues_\\d+_comments\\.json$/.test(n)).map((n) => F + "/api/" + n);
  const file = files.find((f) => JSON.parse(fs.readFileSync(f, "utf8")).some((c) => c.id === id));
  if (file === undefined) { process.stdout.write("HTTP/2.0 404 Not Found\\r\\n\\r\\n{}"); process.stderr.write("gh: Not Found (HTTP 404)\\n"); process.exit(1); }
  const comments = JSON.parse(fs.readFileSync(file, "utf8"));
  const i = comments.findIndex((c) => c.id === id);
  if (method === "DELETE") { comments.splice(i, 1); fs.writeFileSync(file, JSON.stringify(comments)); process.stdout.write("HTTP/2.0 204 No Content\\r\\n\\r\\n"); process.exit(0); }
  comments[i] = { ...comments[i], body: JSON.parse(fs.readFileSync(0, "utf8")).body };
  fs.writeFileSync(file, JSON.stringify(comments));
  process.stdout.write(JSON.stringify(comments[i]));
  process.exit(0);
}
// The driver reads one node. An ask or send reads a batch in the context of its pull request.
const ids = args.filter((a) => a.startsWith("ids[]=")).map((a) => a.slice(6));
const single = args.find((a) => a.startsWith("id="))?.slice(3);
if (args[0] === "api" && args[1] === "graphql" && (ids.length > 0 || single)) {
  if (fs.existsSync(F + "/thread-needs-gh-repo") && process.env.GH_REPO !== fs.readFileSync(F + "/thread-needs-gh-repo", "utf8").trim()) process.exit(1);
  function thread(id) {
    const file = F + "/thread-" + id + ".json";
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { data: { node: { repository: { nameWithOwner: ${JSON.stringify(REPO)} }, comments: { pageInfo: { hasNextPage: false }, nodes: [] } } } };
  }
  const number = Number([...fs.readFileSync(F + "/gh-calls.log", "utf8").matchAll(/pulls\\/(\\d+)/g)].at(-1)?.[1]);
  const nodes = ids.map((id) => {
    const node = thread(id).data?.node;
    return node ? { id, pullRequest: { number, repository: node.repository }, ...node } : null;
  });
  process.stdout.write(JSON.stringify(single ? thread(single) : { data: { nodes } }));
  process.exit(0);
}
// The Ready predicate's board query: board.json's answer, failing when no test wrote one.
if (args[0] === "api" && args[1] === "graphql" && args.some((a) => a.includes("query DispatchBoard"))) {
  if (!fs.existsSync(F + "/board.json")) { process.stderr.write("gh: HTTP 502\\n"); process.exit(1); }
  process.stdout.write(fs.readFileSync(F + "/board.json", "utf8"));
  process.exit(0);
}
// The writes jig send makes: a label edit, and a comment posted.
if (args[0] === "pr" && args[1] === "edit") {
  fs.appendFileSync(F + "/gh-writes.log", JSON.stringify(args) + "\\n");
  process.exit(0);
}
const commentPath =
  args[0] === "api" && args[1] === "--method" && args[2] === "POST" ? args[3] :
  args[0] === "api" && args[2] === "--input" && args[3] === "-" ? args[1] : null;
if (commentPath !== null && /issues\\/\\d+\\/comments$/.test(commentPath)) {
  // post-fail-at: the forge refuses the post of that number (1 for the first), as a failure mid-way would.
  const posts = (fs.existsSync(F + "/post-count") ? Number(fs.readFileSync(F + "/post-count", "utf8")) : 0) + 1;
  fs.writeFileSync(F + "/post-count", String(posts));
  if (fs.existsSync(F + "/post-fail-at") && Number(fs.readFileSync(F + "/post-fail-at", "utf8")) === posts) {
    process.stderr.write("gh: HTTP 502: Bad Gateway\\n");
    process.exit(1);
  }
  fs.appendFileSync(F + "/gh-writes.log", JSON.stringify(args) + "\\n");
  if (args.includes("--input"))
    fs.writeFileSync(F + "/gh-posted-comment.json", fs.readFileSync(0));
  const pr = (commentPath.match(/issues\\/(\\d+)\\/comments/) || [])[1];
  process.stdout.write(JSON.stringify({ id: 901, html_url: "https://github.com/" + process.env.ASK_FAKE_REPO + "/pull/" + pr + "#issuecomment-901" }));
  process.exit(0);
}
process.stderr.write("fake gh: unhandled " + args.join(" ") + "\\n");
process.exit(1);
`;

export interface AskWorld {
  root: string;
  home: string;
  /** A checkout of the test repository. */
  repo: string;
  /** A directory in no checkout. */
  away: string;
  dir: string;
  /** The dispatcher's state directory under the world's home. */
  state: string;
  env: Record<string, string>;
  /** What `gh api -i <path>` answers for `path` (without its query). */
  api(path: string, body: unknown): void;
  /** Make `gh api -i <path>` fail: `head` is the status line and headers it prints, `stderr` gh's error output. */
  refuse(path: string, head: string, stderr: string): void;
  /** Every forge call the fake answered. */
  calls(): string[];
  /** Every write the fake took (`gh pr edit`, a comment posted), as its arguments. */
  writes(): string[][];
  ask(args: string[], cwd?: string): Promise<Spawned>;
  /** `jig <args>`, a child with the world's home and environment. */
  jig(args: string[], cwd?: string, preload?: string): Promise<Spawned>;
  close(): void;
}

export interface Spawned {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

function git(cwd: string, ...args: string[]): void {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed`);
}

export function askWorld(): AskWorld {
  const root = mkdtempSync(join(tmpdir(), "jig-ask-"));
  const home = join(root, "home");
  const bin = join(root, "bin");
  const dir = join(root, "fake");
  const repo = join(root, "checkout");
  const away = join(root, "away");
  for (const d of [
    home,
    bin,
    join(dir, "api"),
    join(dir, "api-refuse"),
    repo,
    away,
  ])
    mkdirSync(d, { recursive: true });
  writeFakeProgram(join(bin, "gh"), FAKE_GH);
  writeFileSync(join(dir, "gh-calls.log"), "");
  git(repo, "init", "-q");
  git(repo, "remote", "add", "origin", `https://github.com/${REPO}.git`);
  const state = join(home, ".local", "state", "jig", "dispatch");
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env))
    if (
      v !== undefined &&
      !k.startsWith("DRIVE_PR_") &&
      !k.startsWith("JIG_") &&
      !k.startsWith("GH_")
    )
      env[k] = v;
  Object.assign(env, {
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    HOME: home,
    USERPROFILE: home,
    JIG_HOME: join(home, ".jig"),
    JIG_USER_LAYER: "off",
    JIG_GH_CACHE: "off",
    GH_TOKEN: "test-token",
    ASK_FAKE_DIR: dir,
    ASK_FAKE_REPO: REPO,
  });
  const jig = async (
    args: string[],
    cwd = repo,
    preload?: string,
  ): Promise<Spawned> => {
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        `--config=${BUNFIG}`,
        ...(preload === undefined ? [] : ["--preload", preload]),
        JIG,
        ...args,
      ],
      { cwd, env, stdout: "pipe", stderr: "pipe" },
    );
    const deadline = setTimeout(() => child.kill(), 60_000);
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    clearTimeout(deadline);
    return { exitCode, stdout, stderr };
  };
  return {
    root,
    home,
    repo,
    away,
    dir,
    state,
    env,
    api: (path, body) =>
      writeFileSync(
        join(dir, "api", `${path.replace(/\//g, "_")}.json`),
        JSON.stringify(body),
      ),
    refuse: (path, head, stderr) =>
      writeFileSync(
        join(dir, "api-refuse", `${path.replace(/\//g, "_")}.json`),
        JSON.stringify({ head, stderr }),
      ),
    calls: () =>
      readFileSync(join(dir, "gh-calls.log"), "utf8")
        .split("\n")
        .filter((l) => l !== ""),
    writes: () => {
      const log = join(dir, "gh-writes.log");
      return existsSync(log)
        ? readFileSync(log, "utf8")
            .split("\n")
            .filter((l) => l !== "")
            .map((l) => JSON.parse(l) as string[])
        : [];
    },
    ask: (args, cwd) => jig(["ask", ...args], cwd),
    jig,
    close: () => {
      closeStateDb(state);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** A pull request as the forge's REST read returns it. */
export function pullDoc(
  number: number,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    number,
    title: `Pull request ${number}`,
    html_url: `https://github.com/${REPO}/pull/${number}`,
    state: "open",
    merged: false,
    merged_at: null,
    mergeable: true,
    head: { sha: "a".repeat(40) },
    user: { login: "author" },
    labels: [],
    ...extra,
  };
}

/** A comment as the forge's REST listing returns it. */
export function comment(
  id: number,
  body: string,
  login = "maintainer",
  association = "MEMBER",
  createdAt = "2026-11-01T10:00:00Z",
): Record<string, unknown> {
  return {
    id,
    body,
    user: { login },
    author_association: association,
    created_at: createdAt,
    updated_at: createdAt,
    html_url: `https://github.com/${REPO}/pull/1#issuecomment-${id}`,
  };
}

/** The board query's answer for PR `number` at `head`: mergeable and clean, a member's approval of the head, no configuration on the default branch. */
export function boardAnswer(number: number, head: string): string {
  const none = { pageInfo: { hasNextPage: false }, nodes: [] };
  return JSON.stringify({
    data: {
      repository: {
        squashMergeAllowed: true,
        defaultBranchRef: { target: { file: null } },
        [`pr${number}`]: {
          number,
          headRefOid: head,
          isDraft: false,
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          authorAssociation: "MEMBER",
          labels: none,
          reviewThreads: none,
          reviewRequests: none,
          latestReviews: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                state: "APPROVED",
                authorAssociation: "MEMBER",
                author: { __typename: "User", login: "maintainer" },
                commit: { oid: head },
              },
            ],
          },
          commits: {
            nodes: [{ commit: { oid: head, statusCheckRollup: null } }],
          },
        },
      },
    },
  });
}
