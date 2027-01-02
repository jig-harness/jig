/**
 * A fake forge for the drive-ledger suites and the forge claims': a `gh` that
 * keeps a pull request's issue comments in a JSON file (`comments.json`, or
 * `comments-<N>.json` for pull request N) and answers the calls the ledger
 * and the claims make (list, post, patch, delete, the signed-in login, the
 * repository and the search), recording each call. Opt-in files script the
 * races and failures:
 *
 * - `race-on-post` / `race-on-claim`: a rival comment (JSON) inserted, with
 *   the id it names, just before a ledger / claim (a takeover claim, a
 *   follow-up marker or a dispatcher's launch claim) post lands.
 * - `hide-ids`: `{ "ids": [...], "until": n }` hides those comments from
 *   every listing before the n-th, as a lagging read would.
 * - `bump-on-list` + `bump-body.json`: a concurrent writer rewrites the
 *   canonical comment on the listing that number names; with `bump-same-second`
 *   its `updated_at` does not move.
 * - `twin-on-list`: on the listing that number names, a concurrent writer
 *   replaces the ledger with one of the same generation and heartbeat but
 *   different content.
 * - `remove-on-list`: `{ "n": n, "path": p }` removes `p` on the n-th
 *   listing, as a driver releasing its lock during the reads would.
 * - `write-on-list`: `{ "n": n, "path": p, "text": t }` writes `t` to `p` on
 *   the n-th listing, as another writer updating a local file would.
 * - `fail-list-after`: every listing after that number fails.
 * - `list-override`: a listing substitutes the file's `stdout` and exit `code`.
 * - `fail-patch`: every comment update fails; a comment the file holds is
 *   added as it fails, as another clone's claim landing meanwhile would be.
 *
 * A listing asked one page at a time (`gh api -i`, as a conditional read
 * asks it) is paged by `per_page` and `page`, carries an ETag, and is
 * answered `304` with exit 1 when `If-None-Match` names the page's current
 * ETag. `answers.log` records each such page's status and each comment
 * update, in order.
 */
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
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";
import { gitIdentityEnv } from "../drive/proc.ts";
import { currentIso } from "../time.ts";
import { copyEmptyRepo } from "./scratch-repo-templates.ts";

/** The drive-pr skill's scripts, which the fake forge's suites run. */
export const SCRIPTS = join(
  import.meta.dir,
  "../../../packages/harness/src/skills/drive-pr",
);

const FAKE_GH = `#!/usr/bin/env bun
const fs = require("node:fs");
const F = process.env.LEDGER_FAKE_DIR;
const args = process.argv.slice(2);
fs.appendFileSync(F + "/calls.log", args.join(" ") + "\\n");
const has = (name) => fs.existsSync(F + "/" + name);
const text = (name) => fs.readFileSync(F + "/" + name, "utf8");
const fileFor = (pr) => F + "/" + (pr !== "" && has("comments-" + pr + ".json") ? "comments-" + pr + ".json" : "comments.json");
const read = (pr) => JSON.parse(fs.readFileSync(fileFor(pr), "utf8"));
const save = (pr, c) => fs.writeFileSync(fileFor(pr), JSON.stringify(c));
const stamp = (pr) => new Date(Date.parse("2026-10-01T11:00:00Z") + (read(pr).length + 1) * 1000).toISOString();
if (args[0] === "api" && args[1] === "user") {
  if (!has("login")) { process.stderr.write("no login\\n"); process.exit(1); }
  const login = text("login").trim();
  if (args.includes("--jq") || args.includes("-q")) console.log(login);
  else console.log(JSON.stringify({ id: 123, login }));
  process.exit(0);
}
if (args[0] === "repo" && args[1] === "view") {
  if (has("label-config") && args.includes("nameWithOwner,defaultBranchRef")) {
    console.log(JSON.stringify({ nameWithOwner: args[2], defaultBranchRef: { name: "main" } }));
    process.exit(0);
  }
  process.stdout.write("example-org/example-repo\\n");
  process.exit(0);
}
if (args[0] === "pr" && args[1] === "view" && args.includes("author")) {
  console.log(JSON.stringify({ author: { login: "pr-author" } }));
  process.exit(0);
}
if (has("label-config") && args[0] === "pr" && args[1] === "view" && args.includes("labels,headRefOid")) {
  const labels = has("label") ? [{ name: text("label") }] : [];
  console.log(JSON.stringify({ labels }));
  process.exit(0);
}
if (has("label-config") && args[0] === "pr" && args[1] === "edit" && args.includes("--add-label")) {
  if (has("reject-label")) { process.stderr.write("label unavailable\\n"); process.exit(1); }
  fs.writeFileSync(F + "/label", args[args.indexOf("--add-label") + 1]);
  process.exit(0);
}
if (args[0] !== "api") { process.stderr.write("fake gh: unhandled " + args.join(" ") + "\\n"); process.exit(1); }
let method = "GET";
let endpoint = "";
let formBody;
for (let i = 1; i < args.length; i++) {
  const a = args[i];
  if (a === "-X" || a === "--method") { method = args[++i]; continue; }
  if (a === "-f") {
    const field = args[++i] ?? "";
    if (field.startsWith("body=")) formBody = { body: field.slice(5) };
    continue;
  }
  if (a === "--jq" || a === "--input" || a === "-H") { i++; continue; }
  if (a.startsWith("-")) continue;
  if (endpoint === "") endpoint = a;
}
if (has("label-config") && method === "GET" && endpoint.split("/").at(-2) === "pulls") {
  console.log(JSON.stringify({ base: { ref: "main" } }));
  process.exit(0);
}
if (has("label-config") && endpoint.includes("/git/ref/heads/")) {
  console.log(JSON.stringify({ object: { sha: "a".repeat(40) } }));
  process.exit(0);
}
if (has("label-config") && endpoint.includes("/contents/.config/jig.yaml?ref=")) {
  console.log(JSON.stringify({ encoding: "base64", content: Buffer.from(text("label-config")).toString("base64") }));
  process.exit(0);
}
const sent = args.join(" ");
if (endpoint === "graphql" && sent.includes("on IssueComment")) {
  const c = read("").find((x) => x.node_id !== undefined && args.includes("id=" + x.node_id));
  if (c === undefined) { process.stderr.write("no such comment\\n"); process.exit(1); }
  const named = (login) => ({ login: login.replace("[bot]", "") });
  console.log(JSON.stringify({ data: { node: { author: { ...named(c.user.login), __typename: c.user.type }, body: c.body,
    lastEditedAt: c.editor === undefined ? null : c.updated_at, editor: c.editor === undefined ? null : named(c.editor) } } }));
  process.exit(0);
}
const input = args.includes("--input") ? JSON.parse(fs.readFileSync(0, "utf8")) : (formBody ?? null);
if (input !== null && method === "GET") method = "POST";
const self = has("login") ? text("login").trim() : "drive-bot";
const permission = endpoint.match(/collaborators\\/([^/]+)\\/permission$/);
if (permission) {
  const author = decodeURIComponent(permission[1]);
  const overrides = has("permissions.json") ? JSON.parse(text("permissions.json")) : {};
  const configured = overrides[author];
  if (configured === null) process.exit(1);
  const explicitWriter = fs.readdirSync(F)
    .filter((name) => /^(?:comments|review-comments)-?[0-9]*\\.json$/.test(name))
    .flatMap((name) => JSON.parse(text(name)))
    .some((comment) => comment.user?.login === author &&
      ["OWNER", "MEMBER", "COLLABORATOR"].includes(comment.author_association));
  console.log(JSON.stringify({ permission: configured ?? (explicitWriter ? "write" : "read") }));
  process.exit(0);
}
const one = endpoint.match(/issues\\/comments\\/(\\d+)/);
if (one) {
  const id = Number(one[1]);
  const all = read("");
  if (method === "DELETE") { save("", all.filter((c) => c.id !== id)); process.exit(0); }
  if (method === "PATCH") {
    if (has("pause-patch")) {
      fs.writeFileSync(F + "/patch-waiting", "waiting");
      const deadline = Date.now() + 10000;
      while (has("pause-patch") && Date.now() < deadline) Bun.sleepSync(10);
      if (has("pause-patch")) process.exit(1);
    }
    if (has("fail-patch")) {
      const late = text("fail-patch").trim();
      if (late !== "") { all.push(JSON.parse(late)); save("", all); }
      process.stderr.write("update failed\\n");
      process.exit(1);
    }
    const c = all.find((x) => x.id === id);
    if (!c) process.exit(1);
    c.body = input.body; c.updated_at = stamp("");
    fs.appendFileSync(F + "/answers.log", "PATCH " + endpoint + "\\n");
    save("", all); process.exit(0);
  }
}
const list = endpoint.match(/issues\\/(\\d+)\\/comments/);
if (list) {
  const pr = list[1];
  if (method === "POST") {
    const all = read(pr);
    const race = input.body.startsWith("<!-- drive-pr-ledger -->") ? "race-on-post" : /^<!-- (drive-pr-takeover-claim|jig-dispatch-followup|jig-dispatch-launch-claim) -->/.test(input.body) ? "race-on-claim" : "";
    if (race !== "" && has(race)) {
      all.push(JSON.parse(text(race)));
      fs.rmSync(F + "/" + race);
    }
    const id = Math.max(100, ...all.map((c) => c.id)) + 1;
    const created_at = new Date().toISOString();
    all.push({ id, body: input.body, user: { login: self }, author_association: "MEMBER", created_at, updated_at: stamp(pr) });
    save(pr, all);
    process.stdout.write(JSON.stringify({ id, html_url: "https://example.invalid/c/" + id, ...(has("post-no-created-at") ? {} : { created_at }) }));
    process.exit(0);
  }
  let n = has("list-count") ? Number(text("list-count")) : 0;
  n += 1;
  fs.writeFileSync(F + "/list-count", String(n));
  if (has("list-override")) {
    const { stdout, code } = JSON.parse(text("list-override"));
    process.stdout.write(stdout);
    process.exit(code);
  }
  if (has("fail-list-after") && n > Number(text("fail-list-after"))) {
    process.stderr.write("listing failed\\n");
    process.exit(1);
  }
  if (has("bump-on-list") && Number(text("bump-on-list")) === n) {
    const all = read(pr);
    const bump = JSON.parse(text("bump-body.json"));
    const c = all.find((x) => x.id === bump.id);
    c.body = bump.body;
    if (!has("bump-same-second")) c.updated_at = "2099-01-01T00:00:00Z";
    save(pr, all);
  }
  if (has("remove-on-list")) {
    const rm = JSON.parse(text("remove-on-list"));
    if (rm.n === n) fs.rmSync(rm.path, { recursive: true, force: true });
  }
  if (has("write-on-list")) {
    const w = JSON.parse(text("write-on-list"));
    if (w.n === n) fs.writeFileSync(w.path, w.text);
  }
  if (has("twin-on-list") && Number(text("twin-on-list")) === n) {
    const all = read(pr);
    const c = all.find((x) => x.body.startsWith("<!-- drive-pr-ledger -->"));
    c.body = c.body.replace(/^Round /m, "Round 99");
    save(pr, all);
  }
  let shown = read(pr);
  if (has("hide-ids")) {
    const hide = JSON.parse(text("hide-ids"));
    if (n < hide.until) shown = shown.filter((c) => !hide.ids.includes(c.id));
  }
  if (args.includes("-i")) {
    const query = new URLSearchParams(endpoint.split("?")[1] ?? "");
    const per = Number(query.get("per_page") ?? "30");
    const page = Number(query.get("page") ?? "1");
    const body = JSON.stringify(shown.slice((page - 1) * per, page * per));
    const etag = '"' + require("node:crypto").createHash("sha1").update(body).digest("hex") + '"';
    const asked = args.find((a) => a.startsWith("If-None-Match: "));
    const status = asked !== undefined && asked.slice(15) === etag ? 304 : 200;
    fs.appendFileSync(F + "/answers.log", status + " " + endpoint + "\\n");
    if (status === 304) {
      process.stdout.write("HTTP/2.0 304 Not Modified\\r\\nEtag: " + etag + "\\r\\n\\r\\n");
      process.exit(1);
    }
    const next = page * per < shown.length
      ? 'Link: <https://api.github.com/repos/example-org/example-repo/issues/' + pr + "/comments?per_page=" + per + "&page=" + (page + 1) + '>; rel="next"\\r\\n'
      : "";
    process.stdout.write("HTTP/2.0 200 OK\\r\\nEtag: " + etag + "\\r\\n" + next + "\\r\\n" + body);
    process.exit(0);
  }
  process.stdout.write(JSON.stringify([shown]));
  process.exit(0);
}
if (/pulls\\/\\d+\\/comments/.test(endpoint)) {
  process.stdout.write(args.includes("-i") ? 'HTTP/2.0 200 OK\\r\\nEtag: "none"\\r\\n\\r\\n[]' : "[[]]");
  process.exit(0);
}
process.stderr.write("fake gh: unhandled api " + args.join(" ") + "\\n");
process.exit(1);
`;

export interface FakeForge {
  /** The fixture directory: `comments.json`, `calls.log` and the opt-ins. */
  dir: string;
  /** A scratch repository the drive-state commands run in. */
  repo: string;
  stateDir: string;
  env: Record<string, string>;
  comments(): Array<{
    id: number;
    body: string;
    user: { login: string };
    author_association: string;
  }>;
  calls(): string[];
  /** Remove the fixture's temporary directory. */
  close(): void;
}

/** A comment as the forge returns it. */
export function forgeComment(
  id: number,
  body: string,
  login = "maintainer",
  association = "MEMBER",
  createdAt = currentIso(),
) {
  return {
    id,
    body,
    user: { login },
    author_association: association,
    created_at: createdAt,
    updated_at: "2026-10-01T11:00:00Z",
  };
}

/** The environment every child of the suite starts from, minus inherited drive and git state. */
function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(gitIdentityEnv()))
    if (v !== undefined && !k.startsWith("DRIVE_PR_") && k !== "CLAUDE_PID")
      env[k] = v;
  return env;
}

let sharedLedgerBin: string | null = null;
function ledgerBinDir(): string {
  if (sharedLedgerBin === null) {
    sharedLedgerBin = mkdtempSync(join(tmpdir(), "drive-ledger-bin-"));
    writeFakeProgram(join(sharedLedgerBin, "gh"), FAKE_GH);
  }
  return sharedLedgerBin;
}

export function fakeForge(
  comments: unknown[],
  opts: { login?: string } = {},
): FakeForge {
  const root = mkdtempSync(join(tmpdir(), "drive-ledger-"));
  const dir = join(root, "forge");
  const bin = ledgerBinDir();
  const repo = join(root, "repo");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "comments.json"), JSON.stringify(comments));
  writeFileSync(join(dir, "calls.log"), "");
  if (opts.login !== undefined) writeFileSync(join(dir, "login"), opts.login);
  const env = cleanEnv();
  copyEmptyRepo(repo, env, true);
  const stateDir = join(root, "state");
  return {
    dir,
    repo,
    stateDir,
    env: {
      ...env,
      PATH: `${bin}${delimiter}${env.PATH ?? ""}`,
      LEDGER_FAKE_DIR: dir,
      DRIVE_PR_STATE_DIR: stateDir,
      DRIVE_PR_HANDOFF_DIR: join(root, "handoff"),
    },
    comments: () =>
      JSON.parse(readFileSync(join(dir, "comments.json"), "utf8")),
    calls: () =>
      readFileSync(join(dir, "calls.log"), "utf8").split("\n").filter(Boolean),
    close: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** The variable a driver publishes for the ledger's writers. */
export function driverEnv(clone: string, floor = 0, login = "drive-bot") {
  return JSON.stringify({
    actor: "wt-bbbbbbbbbbbbbbbb",
    clone,
    login,
    floor,
    claim: null,
  });
}

/** Run a drive-pr script in the fake forge's repository. */
export async function runScript(
  forge: FakeForge,
  script: string,
  args: string[],
  env: Record<string, string> = {},
  stdin?: string,
) {
  const proc = Bun.spawn(scriptArgv(join(SCRIPTS, script), ...args), {
    cwd: forge.repo,
    env: { ...forge.env, ...env },
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}
