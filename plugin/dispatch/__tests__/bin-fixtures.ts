/**
 * The fake programs a tick's world installs on its PATH: a `gh`
 * (`WRAPPER`) that wraps the drive suite's fake forge (a `gh` that keeps
 * each pull request's comments in a file) and also answers the calls the
 * tick adds (the repository's query, answered by
 * `fixtures/repository-query-fake.ts`, the repository view, the
 * configuration file on the default branch, the pull request listings, and
 * a comment's update or removal on whichever pull request holds it, an
 * update refused while `comment-edit-fail` exists); a fake Orca command
 * (under the name Orca installs it under, `orca-ide` on Linux) answering
 * `repo list` and `worktree ps` from files, listing the worktrees it
 * creates there under the name asked for, and keeping a workspace's
 * comment, unread mark and name (`worktree set`, `worktree show`) in that
 * file; the Git shim the world's checkouts see (`GIT_SHIM`); and the fake
 * drive, doctor and Codex programs the wrapper and a pickup start in
 * tests. `fixtures.ts`'s world writes each with `writeFakeProgram` under
 * the name the real command installs.
 */
import { resolve } from "node:path";
import { TERMINAL_PULL_FIXTURE } from "./terminal-pull-fixture.ts";

export const SLUG = "example-org/example-repo";
const RELEASE_FAKE = resolve(import.meta.dir, "fixtures/release-forge-fake.ts");
const QUERY_FAKE = resolve(
  import.meta.dir,
  "fixtures",
  "repository-query-fake.ts",
);

/**
 * Git as the world's checkouts see it: `remote get-url` and a remote's
 * configured URLs name the forge URL of ${SLUG}, since a local path names no
 * repository, and a fetch or a remote listing of that URL reaches the local
 * origin the world cloned, while every other command runs real Git as it is.
 */
const GIT_SHIM = (realGit: string) => `#!/usr/bin/env bun
const forgeUrl = "https://github.com/${SLUG}.git";
let args = process.argv.slice(2);
// A fetch or a remote listing of the forge's URL reaches the world's origin, as the forge would answer it.
const reaches = args.includes("fetch") || (args.includes("ls-remote") && !args.includes("--get-url"));
if (reaches && args.includes(forgeUrl)) {
  const at = args.indexOf("-C");
  const origin = Bun.spawnSync([${JSON.stringify(realGit)}, "-C", at >= 0 ? args[at + 1] : process.cwd(), "config", "--get", "remote.origin.url"]).stdout.toString().trim();
  args = args.map((arg) => (arg === forgeUrl ? origin : arg));
}
const run = Bun.spawnSync([${JSON.stringify(realGit)}, ...args], { stdin: "inherit" });
const named = run.exitCode === 0 && ((args.includes("remote") && args.includes("get-url")) || (args.includes("config") && args.includes("--get-all") && args.some((arg) => /^remote\\..+\\.url$/.test(arg))));
process.stderr.write(run.stderr);
process.stdout.write(named ? run.stdout.toString().replace(/^.+$/gm, forgeUrl) : run.stdout);
process.exit(run.exitCode ?? 1);
`;

const WRAPPER = (driveGh: string) => `#!/usr/bin/env bun
const fs = require("node:fs");
const F = process.env.DISPATCH_FAKE_DIR;
const args = process.argv.slice(2);
fs.appendFileSync(F + "/gh-calls.log", args.join(" ").replace(/\\n/g, " ") + "\\n");
// The forge refusing the credential for its rate limit or outright, or not answering at all, while these files exist.
if (fs.existsSync(F + "/forge-rate-limited")) { process.stderr.write("gh: API rate limit exceeded for user ID 1. (HTTP 403)\\n"); process.exit(1); }
if (fs.existsSync(F + "/forge-unauthorized")) { process.stderr.write("gh: Bad credentials (HTTP 401)\\n"); process.exit(1); }
if (fs.existsSync(F + "/forge-unreachable")) { process.stderr.write("dial tcp: lookup api.github.com: no such host\\n"); process.exit(1); }
// One call refused as the first rule of forge-fails.json whose \`match\` is part of its arguments says, with that rule's \`stderr\`.
if (fs.existsSync(F + "/forge-fails.json")) {
  const rule = JSON.parse(fs.readFileSync(F + "/forge-fails.json", "utf8")).find((r) => args.join(" ").includes(r.match));
  if (rule !== undefined) { process.stderr.write(rule.stderr + "\\n"); process.exit(1); }
}
// One call held for gh-hold.json's \`ms\` before it is answered, each whose arguments contain its \`match\`: a read still in flight when the tick's deadline passes.
if (fs.existsSync(F + "/gh-hold.json")) {
  const hold = JSON.parse(fs.readFileSync(F + "/gh-hold.json", "utf8"));
  if (args.join(" ").includes(hold.match)) Bun.sleepSync(hold.ms);
}
const out = (v) => { process.stdout.write(typeof v === "string" ? v : JSON.stringify(v)); process.exit(0); };
const ci = args[0] === "api" && /\\/commits\\/([a-f0-9]+)\\/(check-runs|statuses|status)\\?/.exec(args.find((a) => a.includes("/commits/")) ?? "");
if (ci && fs.existsSync(F + "/ci-" + ci[1] + ".json")) {
  const evidence = JSON.parse(fs.readFileSync(F + "/ci-" + ci[1] + ".json", "utf8"));
  const response = { "check-runs": { total_count: evidence.length, check_runs: evidence }, status: { statuses: [] }, statuses: [] }[ci[2]];
  out(args.includes("--slurp") ? [response] : response);
}
const pullReviews = args[0] === "api" && /\\/pulls\\/(\\d+)\\/reviews\\?/.exec(args.find((a) => a.includes("/reviews?")) ?? "");
if (pullReviews && fs.existsSync(F + "/pull-reviews-" + pullReviews[1] + ".json")) {
  const reviews = JSON.parse(fs.readFileSync(F + "/pull-reviews-" + pullReviews[1] + ".json", "utf8"));
  out(args.includes("--slurp") ? [reviews] : reviews);
}
// The repository's labels as labels-repo.json lists them: a name alone is a label with no description and the forge's gray.
const repoLabels = () => (fs.existsSync(F + "/labels-repo.json") ? JSON.parse(fs.readFileSync(F + "/labels-repo.json", "utf8")) : [])
  .map((l) => (typeof l === "string" ? { name: l, description: "", color: "ededed" } : l));
const release = require(${JSON.stringify(RELEASE_FAKE)}).releaseForgeAnswer(F, args);
if (release !== undefined) out(release);
if (args[0] === "api" && args[1] === "graphql" && args.some((a) => a.includes("query DispatchRepository") || a.includes("query DispatchOpenPull"))) {
  const answer = require(${JSON.stringify(QUERY_FAKE)}).repositoryQuery(F, args, process.cwd());
  if (answer === null) { process.stderr.write("gh: HTTP 422\\n"); process.exit(1); }
  out(answer);
}
if (args[0] === "api" && args[1] === "graphql" && args.some((a) => a.includes("query DispatchComments"))) {
  const answer = require(${JSON.stringify(QUERY_FAKE)}).commentsQuery(F, args);
  if (answer === null) { process.stderr.write("gh: HTTP 422\\n"); process.exit(1); }
  out(answer);
}
if (args[0] === "api" && args[1] === "-i") require(${JSON.stringify(QUERY_FAKE)}).replyConditionalCommentPage(F, args);
if (args[0] === "api" && args[1] === "graphql") require(${JSON.stringify(QUERY_FAKE)}).replyParkedThread(F, args);
if (args[0] === "api" && args[1] === "graphql" && args.some((a) => a.includes("query DispatchBoard"))) {
  // The board read's query: board.json's answer, failing while board-fail exists or when no test wrote one.
  if (fs.existsSync(F + "/board-fail") || !fs.existsSync(F + "/board.json")) { process.stderr.write("gh: HTTP 422\\n"); process.exit(1); }
  out(fs.readFileSync(F + "/board.json", "utf8"));
}
if (args[0] === "repo" && args[1] === "view" && args.includes("nameWithOwner,defaultBranchRef"))
  // A checkout named "other" is another repository; every other is ${SLUG}.
  out({ nameWithOwner: process.cwd().endsWith("/other") ? "example-org/other-repo" : "${SLUG}", defaultBranchRef: { name: "main" } });
if (args[0] === "repo" && args[1] === "view" && args.includes("defaultBranchRef"))
  out("main");
if (args[0] === "api" && args[1] === "rate_limit")
  // What is left: 4990 unless rate-remaining says otherwise.
  out({ resources: { core: { limit: 5000, remaining: fs.existsSync(F + "/rate-remaining") ? Number(fs.readFileSync(F + "/rate-remaining", "utf8")) : 4990, reset: 1793000000 } } });
${TERMINAL_PULL_FIXTURE}
if (args[0] === "pr" && args[1] === "list") {
  const state = args[args.indexOf("--state") + 1];
  // A listing that fails while prs-<state>-fail exists.
  if (fs.existsSync(F + "/prs-" + state + "-fail")) { process.stderr.write("gh: HTTP 422\\n"); process.exit(1); }
  if (state === "all") {
    const search = args.includes("--search") ? args[args.indexOf("--search") + 1] : "";
    const term = /^"([^"]+)"/.exec(search)?.[1] ?? "";
    const withState = (s) => JSON.parse(fs.readFileSync(F + "/prs-" + s + ".json", "utf8")).map((p) => ({ ...p, state: s.toUpperCase() }));
    const all = ["open", "merged", "closed"].flatMap(withState);
    out(term === "" ? all : all.filter((p) => typeof p.body === "string" && p.body.includes(term)));
  }
  out(fs.readFileSync(F + "/prs-" + state + ".json", "utf8"));
}
if (args[0] === "pr" && args[1] === "view" && args.some((a) => a === "mergedAt,baseRefName" || a === "number,url,state,baseRefName,body")) {
  const withState = (s) => JSON.parse(fs.readFileSync(F + "/prs-" + s + ".json", "utf8")).map((p) => ({ ...p, state: s.toUpperCase() }));
  const found = ["open", "merged", "closed"].flatMap(withState).find((p) => p.number === Number(args[2]));
  if (found === undefined) { process.stderr.write("gh: no pull requests found\\n"); process.exit(1); }
  out(found);
}
if (args[0] === "pr" && args[1] === "view" && args.some((a) => a.includes("headRefOid") || a === "baseRefName,url")) {
  if (args.some((a) => a.includes("labels")) && fs.existsSync(F + "/pr-labels-fail")) { process.stderr.write("gh: labels unavailable\\n"); process.exit(1); }
  // One open pull request read again, as prs-open.json lists it.
  const listed = JSON.parse(fs.readFileSync(F + "/prs-open.json", "utf8")).find((p) => p.number === Number(args[2]));
  if (listed === undefined) { process.stderr.write("gh: no pull requests found\\n"); process.exit(1); }
  if (args.some((a) => a.includes("headRepositoryOwner"))) {
    // pr-head-from-origin: the head as origin has it, as a forge reports it, not the clone's local branch.
    const ref = (fs.existsSync(F + "/pr-head-from-origin") ? "refs/remotes/origin/" : "refs/heads/") + listed.headRefName;
    const head = Bun.spawnSync(["git", "rev-parse", "--verify", ref]);
    out({ ...listed, state: "OPEN", headRefOid: head.exitCode === 0 ? head.stdout.toString().trim() : listed.headRefOid,
      isCrossRepository: false, headRepositoryOwner: { login: "example-org" }, headRepository: { name: "example-repo" },
      url: "https://github.com/${SLUG}/pull/" + listed.number });
  }
  out({ ...listed, state: "OPEN" });
}
// A repository permission: permission-<path>.json's, else read for an author
// whose every fixture comment carries an association GitHub gives an outsider
// (NONE, CONTRIBUTOR), else write.
const permissionPath = args[0] === "api" ? args.find((arg) => arg.startsWith("repos/")) : undefined;
if (/^repos\\/[^/]+\\/[^/]+\\/collaborators\\/[^/]+\\/permission$/.test(permissionPath ?? "")) {
  const fixture = F + "/permission-" + encodeURIComponent(permissionPath) + ".json";
  const author = decodeURIComponent(permissionPath.split("/")[4]);
  const outsider = ["NONE", "CONTRIBUTOR", "FIRST_TIMER", "FIRST_TIME_CONTRIBUTOR"];
  const associations = fs.readdirSync(F)
    .filter((name) => name.startsWith("comments-") && name.endsWith(".json"))
    .flatMap((name) => { try { const v = JSON.parse(fs.readFileSync(F + "/" + name, "utf8")); return Array.isArray(v) ? v : []; } catch { return []; } })
    .filter((c) => c && c.user && c.user.login === author && typeof c.author_association === "string")
    .map((c) => c.author_association);
  const reads = associations.length > 0 && associations.every((a) => outsider.includes(a));
  out(fs.existsSync(fixture) ? JSON.parse(fs.readFileSync(fixture, "utf8")) : { permission: reads ? "read" : "write" });
}
if (args[0] === "api" && args[1] === "graphql" && args.some((a) => a.includes("reviewThreads"))) {
  // A pull request's unresolved review threads, as many as threads-<pr> says.
  const pr = (args.find((a) => a.startsWith("pr=")) ?? "pr=0").slice(3);
  const file = F + "/threads-" + pr;
  if (!fs.existsSync(file)) { process.stderr.write("gh: no threads for " + pr + "\\n"); process.exit(1); }
  const open = Number(fs.readFileSync(file, "utf8"));
  out({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: Array.from({ length: open }, () => ({ isResolved: false })) } } } } });
}
if (args[0] === "api" && args[1] === "graphql" && args.some((a) => a.includes("query DispatchHeadReviews"))) {
  // A pull request's reviews, as reviews-<pr>.json lists them: none when it does not exist.
  const file = F + "/reviews-" + (args.find((a) => a.startsWith("pr=")) ?? "pr=0").slice(3) + ".json";
  out({ data: { repository: { pullRequest: { reviews: { nodes: fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [] } } } } });
}
const single = args[0] === "api" && args.includes("-X") ? /issues\\/comments\\/(\\d+)$/.exec(args.find((a) => /issues\\/comments\\/\\d+$/.test(a)) ?? "") : null;
if (single !== null) {
  // A comment's update or removal, on whichever pull request's file holds it; an update is refused while comment-edit-fail exists.
  const id = Number(single[1]);
  const method = args[args.indexOf("-X") + 1];
  if (method === "DELETE" && fs.existsSync(F + "/comment-delete-fail")) { fs.writeFileSync(F + "/comment-delete-refused", String(id)); process.stderr.write("gh: Resource not accessible by integration (HTTP 403)\\n"); process.exit(1); }
  if (method === "PATCH" && fs.existsSync(F + "/comment-edit-fail")) { process.stderr.write("gh: Resource not accessible by integration (HTTP 403)\\n"); process.exit(1); }
  const input = method === "PATCH" ? JSON.parse(fs.readFileSync(0, "utf8")) : null;
  for (const name of fs.readdirSync(F).filter((n) => /^comments-\\d+\\.json$/.test(n))) {
    const all = JSON.parse(fs.readFileSync(F + "/" + name, "utf8"));
    const at = all.findIndex((c) => c.id === id);
    if (at < 0) continue;
    if (method === "DELETE") all.splice(at, 1); else all[at].body = input.body;
    fs.writeFileSync(F + "/" + name, JSON.stringify(all));
    if (method === "DELETE" && fs.existsSync(F + "/comment-delete-lost")) { process.stderr.write("gh: response lost\\n"); process.exit(1); }
    out("{}");
  }
  if (args.includes("--include")) process.stdout.write("HTTP/2.0 404 Not Found\\r\\n\\r\\n");
  process.stderr.write("gh: Not Found (HTTP 404)\\n");
  process.exit(1);
}
if (args[0] === "pr" && args[1] === "edit") {
  // A pull request's labels changed in prs-open.json or prs-merged.json; refused while label-edit-fail exists, or for a label labels-repo.json lacks.
  if (fs.existsSync(F + "/label-edit-fail")) { process.stderr.write("gh: Resource not accessible by integration (HTTP 403)\\n"); process.exit(1); }
  const n = Number(args[2]);
  const values = (flag) => args.flatMap((a, i) => (a === flag ? args[i + 1].split(",") : []));
  const add = values("--add-label");
  const remove = values("--remove-label");
  if (fs.existsSync(F + "/labels-repo.json")) {
    const have = repoLabels().map((l) => l.name);
    const absent = add.find((l) => !have.includes(l));
    if (absent !== undefined) { process.stderr.write("'" + absent + "' not found\\n"); process.exit(1); }
  }
  for (const state of ["open", "merged", "closed"]) {
    const file = F + "/prs-" + state + ".json";
    const all = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const p of all.filter((p) => p.number === n)) {
      const names = (p.labels ?? []).map((l) => l.name).filter((l) => !remove.includes(l));
      for (const l of add) if (!names.includes(l)) names.push(l);
      p.labels = names.map((name) => ({ name }));
    }
    fs.writeFileSync(file, JSON.stringify(all));
  }
  out("https://github.com/${SLUG}/pull/" + n + "\\n");
}
if (args[0] === "label" && args[1] === "list")
  out(repoLabels().map(({ name, description, color }) => ({ name, description, color })));
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
if (args[0] === "label" && args[1] === "create") {
  // One label added to labels-repo.json; refused while label-create-fail exists; while label-create-raced exists, another writer creates it first and this create is refused as gh refuses a label the repository already has.
  if (fs.existsSync(F + "/label-create-fail")) { process.stderr.write("gh: Resource not accessible by integration (HTTP 403)\\n"); process.exit(1); }
  const have = repoLabels();
  have.push({ name: args[2], description: flag("--description") ?? "", color: flag("--color") ?? "ededed" });
  fs.writeFileSync(F + "/labels-repo.json", JSON.stringify(have));
  if (fs.existsSync(F + "/label-create-raced")) { process.stderr.write('label with name "' + args[2] + '" already exists; use \`--force\` to update its color and description\\n'); process.exit(1); }
  out("");
}
if (args[0] === "label" && args[1] === "edit") {
  // One label of labels-repo.json given what the flags name; refused while label-describe-fail exists.
  if (fs.existsSync(F + "/label-describe-fail")) { process.stderr.write("gh: Resource not accessible by integration (HTTP 403)\\n"); process.exit(1); }
  const have = repoLabels();
  const label = have.find((l) => l.name === args[2]);
  if (label === undefined) { process.stderr.write("gh: label not found (HTTP 404)\\n"); process.exit(1); }
  if (flag("--description") !== undefined) label.description = flag("--description");
  if (flag("--color") !== undefined) label.color = flag("--color");
  fs.writeFileSync(F + "/labels-repo.json", JSON.stringify(have));
  out("");
}
if (args[0] === "api" && /^repos\\/[^/]+\\/[^/]+\\/git\\/ref\\/heads\\//.test(args[1] ?? "")) {
  // The head of the base branch, as base-head holds it; base-head-next replaces it after this read, for a base that moves between two reads.
  fs.appendFileSync(F + "/base-reads.log", args[1] + "\\n");
  if (!fs.existsSync(F + "/base-head")) { process.stderr.write("gh: Not Found (HTTP 404)\\n"); process.exit(1); }
  const sha = fs.readFileSync(F + "/base-head", "utf8");
  if (fs.existsSync(F + "/base-head-next")) fs.renameSync(F + "/base-head-next", F + "/base-head");
  out({ ref: "refs/heads/main", object: { sha, type: "commit" } });
}
const files = args[0] === "api" ? /^repos\\/[^/]+\\/[^/]+\\/pulls\\/(\\d+)\\/files\\?per_page=(\\d+)&page=(\\d+)$/.exec(args[1] ?? "") : null;
if (files !== null) {
  // The files files-<pr>.json lists, one page at a time; refused while files-<pr>-fail exists.
  if (fs.existsSync(F + "/files-" + files[1] + "-fail")) { process.stderr.write("gh: HTTP 422\\n"); process.exit(1); }
  const all = fs.existsSync(F + "/files-" + files[1] + ".json") ? JSON.parse(fs.readFileSync(F + "/files-" + files[1] + ".json", "utf8")) : [];
  const per = Number(files[2]);
  const page = Number(files[3]);
  out(all.slice((page - 1) * per, page * per).map((filename) => ({ filename })));
}
const contents = args[0] === "api" ? /\\/contents\\/(.+)\\?ref=main$/.exec(args[1] ?? "") : null;
if (contents !== null && contents[1] !== ".config/jig.yaml") {
  // Another file of the default branch, as repo-files/<path> holds it.
  const file = F + "/repo-files/" + decodeURIComponent(contents[1]);
  if (!fs.existsSync(file)) { process.stderr.write("gh: Not Found (HTTP 404)\\n"); process.exit(1); }
  out({ encoding: "base64", content: fs.readFileSync(file).toString("base64") });
}
if (args[0] === "api" && /\\/contents\\/\\.config\\/jig\\.yaml\\?ref=main$/.test(args[1] ?? "")) {
  if (!fs.existsSync(F + "/jig.yaml")) { process.stderr.write("gh: Not Found (HTTP 404)\\n"); process.exit(1); }
  out({ encoding: "base64", content: fs.readFileSync(F + "/jig.yaml").toString("base64") });
}
const r = Bun.spawnSync([${JSON.stringify(driveGh)}, ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit", env: process.env });
process.exit(r.exitCode ?? 1);
`;

const FAKE_ORCA = `#!/usr/bin/env bun
const fs = require("node:fs");
const { spawn } = require("node:child_process");
// A second host's Orca keeps its own workspaces, in DISPATCH_ORCA_DIR.
const F = process.env.DISPATCH_ORCA_DIR ?? process.env.DISPATCH_FAKE_DIR;
const args = process.argv.slice(2);
fs.appendFileSync(F + "/orca-calls.log", JSON.stringify(args) + "\\n");
const answer = (result) => { process.stdout.write(JSON.stringify({ id: "x", ok: true, result })); process.exit(0); };
if (args[0] === "terminal" && args[1] === "create") {
  // A hang past the runtime's deadline, an answer that starts nothing, or a terminal running the command.
  if (fs.existsSync(F + "/orca-terminal-hang")) { Bun.sleepSync(30000); process.exit(0); }
  if (fs.existsSync(F + "/orca-terminal-no-answer")) process.exit(0);
  if (!fs.existsSync(F + "/orca-terminal-noop")) {
    const command = args[args.indexOf("--command") + 1];
    const log = fs.openSync(F + "/terminal.log", "a");
    // With orca-terminal-shell, a shell that outlives its command as a login shell does, named by its PID as Orca names it.
    const shell = fs.existsSync(F + "/orca-terminal-shell");
    const envFile = F + "/orca-terminal-env.json";
    const env = fs.existsSync(envFile) ? JSON.parse(fs.readFileSync(envFile, "utf8")) : process.env;
    const cwdFile = F + "/orca-terminal-cwd";
    const cwd = fs.existsSync(cwdFile) ? fs.readFileSync(cwdFile, "utf8") : process.cwd();
    const child = spawn("sh", ["-c", shell ? command + "; exec sleep 60" : command], { detached: true, stdio: ["ignore", log, log], env, cwd });
    child.unref();
    if (shell) answer({ terminal: { handle: "term-1", tabId: "tab-1", processId: child.pid } });
  }
  answer({ terminal: { handle: "term-1" } });
}
if (args[0] === "terminal" && args[1] === "close") {
  if (fs.existsSync(F + "/orca-close-fail")) { process.stdout.write(JSON.stringify({ ok: false, error: { code: "refused" } })); process.exit(1); }
  const handle = args[args.indexOf("--terminal") + 1];
  // A terminal orca-terminal-paths.json places in a workspace leaves that workspace's unreportable terminals as it closes.
  const placed = fs.existsSync(F + "/orca-terminal-paths.json") ? JSON.parse(fs.readFileSync(F + "/orca-terminal-paths.json", "utf8"))[handle] : undefined;
  if (placed !== undefined) {
    const ps = JSON.parse(fs.readFileSync(F + "/orca-ps.json", "utf8"));
    for (const row of ps.worktrees.filter((w) => w.path === placed)) row.unverifiableTerminalCount = Math.max(0, row.unverifiableTerminalCount - 1);
    fs.writeFileSync(F + "/orca-ps.json", JSON.stringify(ps));
  }
  answer({ close: { handle } });
}
if (args[0] === "terminal" && args[1] === "show")
  answer({ terminal: { handle: args[args.indexOf("--terminal") + 1], tabId: "tab-1", leafId: "leaf-1" } });
if (args[0] === "terminal" && args[1] === "list") {
  // The terminals orca-terminals.json lists; none when it does not exist.
  const terminals = fs.existsSync(F + "/orca-terminals.json") ? JSON.parse(fs.readFileSync(F + "/orca-terminals.json", "utf8")) : [];
  answer({ terminals, hostScope: { hostIds: ["local"], omittedHostIds: [] } });
}
if (args[0] === "terminal" && args[1] === "read")
  // The rendered screen orca-screen.json holds.
  answer({ terminal: { handle: args[args.indexOf("--terminal") + 1], status: "running", source: "screen", tail: JSON.parse(fs.readFileSync(F + "/orca-screen.json", "utf8")), truncated: false, nextCursor: null } });
if (args[0] === "terminal" && args[1] === "send") {
  fs.appendFileSync(F + "/orca-sends.jsonl", JSON.stringify({ terminal: args[args.indexOf("--terminal") + 1], text: args[args.indexOf("--text") + 1], enter: args.includes("--enter") }) + "\\n");
  answer({ accepted: true });
}
if (args[0] === "worktree" && args[1] === "create") {
  // A real worktree of the clone, its folder and branch named after the worktree's name as Orca sanitizes it (a taken one gets a suffix), shown under the name asked for.
  const name = args[args.indexOf("--name") + 1];
  const base = args[args.indexOf("--base-branch") + 1];
  const clone = JSON.parse(fs.readFileSync(F + "/orca-repos.json", "utf8")).repos[0].path;
  const slug = name.replace(/[^A-Za-z0-9.-]+/g, "-").replace(/^-+|-+$/g, "");
  let folder = slug;
  for (let n = 2; fs.existsSync(require("node:path").join(F, "..", "worktrees", folder)); n++) folder = slug + "-" + n;
  const path = require("node:path").join(F, "..", "worktrees", folder);
  const made = Bun.spawnSync(["git", "-C", clone, "worktree", "add", "-q", "-b", "orca/" + folder, path, base], { stderr: "pipe" });
  if (made.exitCode !== 0) { process.stdout.write(JSON.stringify({ ok: false, error: { code: "git", message: made.stderr.toString() } })); process.exit(1); }
  // Listed by worktree ps from then on, on the branch git says it holds.
  const ps = JSON.parse(fs.readFileSync(F + "/orca-ps.json", "utf8"));
  const comment = args.includes("--comment") ? args[args.indexOf("--comment") + 1] : "";
  ps.worktrees.push({ worktreeId: "repo-1::" + path, repoId: "repo-1", path, branch: "", gitBranch: true, isArchived: false, displayName: name, linkedPR: args.includes("--pr") ? { number: Number(args[args.indexOf("--pr") + 1]) } : null, linkedIssue: null, linkedLinearIssue: null, linkedItems: [], comment, unread: false, unverifiableTerminalCount: 0, agents: [] });
  ps.totalCount = ps.worktrees.length;
  fs.writeFileSync(F + "/orca-ps.json", JSON.stringify(ps));
  answer({ worktree: { id: "repo-1::" + path, path, branch: "refs/heads/orca/" + folder } });
}
if (args[0] === "worktree" && (args[1] === "set" || args[1] === "show")) {
  // A workspace's comment and unread mark, kept in its worktree ps row.
  const path = args[args.indexOf("--worktree") + 1].replace(/^path:/, "");
  const ps = JSON.parse(fs.readFileSync(F + "/orca-ps.json", "utf8"));
  const row = ps.worktrees.find((w) => w.path === path);
  if (!row) { process.stdout.write(JSON.stringify({ ok: false, error: { code: "not_found" } })); process.exit(1); }
  if (args[1] === "show" && fs.existsSync(F + "/orca-show-switch")) {
    const switched = Bun.spawnSync(["git", "-C", path, "checkout", "-b", "personal-work"], { stderr: "pipe" });
    if (switched.exitCode !== 0) process.exit(1);
    fs.unlinkSync(F + "/orca-show-switch");
  }
  if (args[1] === "show" && fs.existsSync(F + "/orca-on-show.json")) {
    Object.assign(row, JSON.parse(fs.readFileSync(F + "/orca-on-show.json", "utf8")));
    fs.writeFileSync(F + "/orca-ps.json", JSON.stringify(ps));
    fs.unlinkSync(F + "/orca-on-show.json");
  }
  if (args[1] === "show" && fs.existsSync(F + "/orca-show-card.json"))
    answer({ worktree: JSON.parse(fs.readFileSync(F + "/orca-show-card.json", "utf8")) });
  // A write Orca refuses while orca-set-fail exists.
  if (args[1] === "set" && fs.existsSync(F + "/orca-set-fail")) { process.stdout.write(JSON.stringify({ ok: false, error: { code: "refused" } })); process.exit(1); }
  if (args[1] === "set" && !fs.existsSync(F + "/orca-set-noop")) {
    if (args.includes("--comment")) row.comment = args[args.indexOf("--comment") + 1];
    if (args.includes("--unread")) row.unread = true;
    if (args.includes("--display-name")) row.displayName = args[args.indexOf("--display-name") + 1];
    fs.writeFileSync(F + "/orca-ps.json", JSON.stringify(ps));
    if (fs.existsSync(F + "/orca-set-lost")) { process.stdout.write(JSON.stringify({ ok: false, error: { code: "response_lost" } })); process.exit(1); }
  }
  answer({ worktree: { id: row.worktreeId, path: row.path, comment: row.comment, isUnread: row.unread === true, displayName: row.displayName } });
}
if (args[0] === "worktree" && args[1] === "ps") {
  const ps = JSON.parse(fs.readFileSync(F + "/orca-ps.json", "utf8"));
  for (const row of ps.worktrees.filter((w) => w.gitBranch)) {
    const head = Bun.spawnSync(["git", "-C", row.path, "symbolic-ref", "--short", "HEAD"], { stderr: "pipe" });
    row.branch = "refs/heads/" + head.stdout.toString().trim();
  }
  answer(ps);
}
if (args[0] === "worktree" && args[1] === "rm") {
  // The worktree removed from git and from worktree ps, its branch deleted with --delete-branch.
  const path = args[args.indexOf("--worktree") + 1].replace(/^path:/, "");
  const ps = JSON.parse(fs.readFileSync(F + "/orca-ps.json", "utf8"));
  const row = ps.worktrees.find((w) => w.path === path);
  if (!row) { process.stdout.write(JSON.stringify({ ok: false, error: { code: "not_found" } })); process.exit(1); }
  const clone = JSON.parse(fs.readFileSync(F + "/orca-repos.json", "utf8")).repos[0].path;
  const branch = Bun.spawnSync(["git", "-C", path, "symbolic-ref", "--short", "HEAD"], { stderr: "pipe" }).stdout.toString().trim();
  const removed = Bun.spawnSync(["git", "-C", clone, "worktree", "remove", path], { stderr: "pipe" });
  if (removed.exitCode !== 0) { process.stdout.write(JSON.stringify({ ok: false, error: { code: "git", message: removed.stderr.toString() } })); process.exit(1); }
  if (args.includes("--delete-branch")) {
    const deleted = Bun.spawnSync(["git", "-C", clone, "branch", "-d", branch], { stderr: "pipe" });
    if (deleted.exitCode !== 0) { process.stdout.write(JSON.stringify({ ok: false, error: { code: "git", message: deleted.stderr.toString() } })); process.exit(1); }
  }
  ps.worktrees = ps.worktrees.filter((w) => w !== row);
  ps.totalCount = ps.worktrees.length;
  fs.writeFileSync(F + "/orca-ps.json", JSON.stringify(ps));
  answer({ removed: { path } });
}
if (args[0] === "worktree" && args[1] === "list")
  answer({ worktrees: JSON.parse(fs.readFileSync(F + "/orca-ps.json", "utf8")).worktrees.map((w) => ({ id: w.worktreeId, path: w.path, branch: w.branch })) });
const file = args[0] === "repo" && args[1] === "list" ? "orca-repos.json"
  : args[0] === "worktree" && args[1] === "ps" ? "orca-ps.json" : null;
if (file === null) { process.stdout.write(JSON.stringify({ ok: false, error: { code: "unhandled" } })); process.exit(1); }
answer(JSON.parse(fs.readFileSync(F + "/" + file, "utf8")));
`;

/** The drive the wrapper starts in tests: it records how it was started, runs while `drive-hold` exists, writes `drive-report` to the report file the wrapper named, and exits with `drive-exit`'s code. */
const FAKE_DRIVE = `const fs = require("node:fs");
const F = process.env.DISPATCH_FAKE_DIR;
fs.appendFileSync(F + "/drive-runs.jsonl", JSON.stringify({
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  configDir: process.env.CLAUDE_CONFIG_DIR ?? null,
  token: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null,
  codexHome: process.env.CODEX_HOME ?? null,
  anthropicKey: process.env.ANTHROPIC_API_KEY ?? null,
  openaiKey: process.env.OPENAI_API_KEY ?? null,
  launch: process.env.JIG_LAUNCH ?? null,
  report: process.env.JIG_DRIVER_REPORT ?? null,
}) + "\\n");
// A test of what a pass may carry names the variables to record (one per line in drive-env), never the whole environment.
if (fs.existsSync(F + "/drive-env")) {
  const names = fs.readFileSync(F + "/drive-env", "utf8").split("\\n").filter(Boolean);
  fs.writeFileSync(F + "/drive-env.json", JSON.stringify(Object.fromEntries(names.map((n) => [n, process.env[n] ?? null]))));
}
if (fs.existsSync(F + "/drive-echo-token")) {
  const token = process.env.ANTHROPIC_AUTH_TOKEN ?? "";
  const half = Math.floor(token.length / 2);
  // Each half its own write, a moment apart, so the wrapper reads the token in two pieces.
  fs.writeSync(1, "token " + token.slice(0, half)); fs.writeSync(2, "token " + token.slice(0, half));
  Bun.sleepSync(50);
  fs.writeSync(1, token.slice(half) + "\\n"); fs.writeSync(2, token.slice(half) + "\\n");
}
const until = Date.now() + 60000;
if (fs.existsSync(F + "/drive-stderr")) process.stderr.write(fs.readFileSync(F + "/drive-stderr"));
while (fs.existsSync(F + "/drive-hold") && Date.now() < until) Bun.sleepSync(50);
if (fs.existsSync(F + "/drive-output")) process.stdout.write(fs.readFileSync(F + "/drive-output"));
if (fs.existsSync(F + "/drive-report") && process.env.JIG_DRIVER_REPORT) {
  fs.mkdirSync(require("node:path").dirname(process.env.JIG_DRIVER_REPORT), { recursive: true });
  fs.writeFileSync(process.env.JIG_DRIVER_REPORT, fs.readFileSync(F + "/drive-report"));
}
process.exit(fs.existsSync(F + "/drive-exit") ? Number(fs.readFileSync(F + "/drive-exit", "utf8")) : 0);
`;

/** The drive doctor the tick reads in tests: \`doctor.json\` as \`drives.ts --json\` prints it, or no rows. */
const FAKE_DOCTOR = `const fs = require("node:fs");
const F = process.env.DISPATCH_FAKE_DIR;
fs.appendFileSync(F + "/doctor-runs.jsonl", JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + "\\n");
process.stdout.write(fs.existsSync(F + "/doctor.json") ? fs.readFileSync(F + "/doctor.json", "utf8") : JSON.stringify({ rows: [] }));
`;

/** The Codex a pickup's wrapper starts in tests: it records how it was started and runs until \`claude-exit\` appears; with \`codex-exit\`, it exits at once with that code, printing \`codex-said\`. */
const FAKE_CODEX = `#!/usr/bin/env bun
const fs = require("node:fs");
const F = process.env.DISPATCH_FAKE_DIR;
fs.appendFileSync(F + "/codex-runs.jsonl", JSON.stringify({
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  codexHome: process.env.CODEX_HOME ?? null,
  configDir: process.env.CLAUDE_CONFIG_DIR ?? null,
  token: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null,
}) + "\\n");
if (fs.existsSync(F + "/codex-exit")) {
  if (fs.existsSync(F + "/codex-said")) process.stdout.write(fs.readFileSync(F + "/codex-said", "utf8"));
  process.exit(Number(fs.readFileSync(F + "/codex-exit", "utf8")));
}
const until = Date.now() + 60000;
while (!fs.existsSync(F + "/claude-exit") && Date.now() < until) Bun.sleepSync(50);
process.exit(0);
`;

export { FAKE_CODEX, FAKE_DRIVE, FAKE_DOCTOR, FAKE_ORCA, GIT_SHIM, WRAPPER };
