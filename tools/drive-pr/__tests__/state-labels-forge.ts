/**
 * A forge for the drive's own state label, in front of another fake `gh`:
 * it serves the repository, its default branch's `.config/jig.yaml`, the pull
 * request's base (the default branch), labels and head, and the label edits, and passes every other
 * call to the `gh` it stands in front of.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { currentMs } from "../../../plugin/shared/time.ts";

/** The default branch's configuration with the labels on, as the forge serves it. */
const LABELS_ON = "dispatch:\n  labels:\n    enabled: true\n";

/**
 * A `gh` that serves the repository and its default branch's
 * `.config/jig.yaml` (`jig.yaml` beside it) and the pull request's author, keeps its labels
 * in `labels.json` and its head in `head` (the label read's own), logs each
 * label edit to `edits.log`, refuses every edit while `edit-refused` exists,
 * refuses an addition while `refuse-add` exists (leaving the removals of that
 * call applied, as `gh`'s independent mutations would) and a removal while
 * `refuse-remove` exists (leaving the additions applied), puts
 * `status-after-converged.json` in place of the fixture's `status.json` once
 * an edit adds `jig:converged` (CI the label write disturbed). A push or a
 * label replacement can be injected after that addition. Everything else
 * runs through the stub forge.
 */
const LABEL_GH = (stub: string, fixture: string) => `#!/usr/bin/env bun
const fs = require("node:fs");
const path = require("node:path");
const dir = path.dirname(process.argv[1]);
const args = process.argv.slice(2);
const file = path.join(dir, "labels.json");
const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
const out = (v) => { process.stdout.write(JSON.stringify(v)); process.exit(0); };
if (args[0] === "repo" && args[1] === "view" && args.at(-1) === "nameWithOwner,defaultBranchRef")
  out({ nameWithOwner: "example/project", defaultBranchRef: { name: "main" } });
if (args[0] === "api" && (args[1] ?? "").startsWith("repos/example/project/pulls/"))
  out({ base: { ref: "main" } });
if (args[0] === "api" && args[1] === "repos/example/project/git/ref/heads/main")
  out({ object: { sha: "a".repeat(40) } });
if (args[0] === "api" && args[1] === "repos/example/project/contents/.config/jig.yaml?ref=" + "a".repeat(40))
  out({ encoding: "base64", content: fs.readFileSync(path.join(dir, "jig.yaml")).toString("base64") });
if (args[0] === "pr" && args[1] === "view" && args.at(-2) === "--json" && args.at(-1) === "labels,headRefOid") {
  const reads = path.join(dir, "label-read-count");
  const readCount = fs.existsSync(reads) ? Number(fs.readFileSync(reads, "utf8")) : 0;
  fs.writeFileSync(reads, String(readCount + 1));
  if (fs.existsSync(path.join(dir, "malformed-label-read"))) out(null);
  if (fs.existsSync(path.join(dir, "malformed-label-read-after-first")) && readCount > 0) out(null);
  if (fs.existsSync(path.join(dir, "fail-ownership-recheck")))
    fs.writeFileSync(
      path.join(${JSON.stringify(fixture)}, "fail-list-after"),
      fs.readFileSync(path.join(${JSON.stringify(fixture)}, "list-count"), "utf8"),
    );
  out({ labels: read().map((name) => ({ name })), headRefOid: fs.readFileSync(path.join(dir, "head"), "utf8") });
}
if (args[0] === "pr" && args[1] === "view" && args.at(-2) === "--json" && args.at(-1) === "author")
  out({ author: { login: "example-user" } });
const values = (flag) => args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));
const add = values("--add-label");
const remove = values("--remove-label");
if (args[0] === "pr" && args[1] === "edit" && [...add, ...remove].some((l) => l.startsWith("jig:"))) {
  fs.appendFileSync(path.join(dir, "edits.log"), JSON.stringify({ add, remove }) + "\\n");
  if (fs.existsSync(path.join(dir, "edit-refused"))) {
    process.stderr.write("could not add label: 'jig:driving' not found\\n");
    process.exit(1);
  }
  if (fs.existsSync(path.join(dir, "refuse-add")) && add.length > 0) {
    fs.writeFileSync(file, JSON.stringify(read().filter((l) => !remove.includes(l))));
    process.stderr.write("could not add label: 'jig:driving' not found\\n");
    process.exit(1);
  }
  if (fs.existsSync(path.join(dir, "refuse-remove")) && remove.length > 0) {
    fs.writeFileSync(file, JSON.stringify([...new Set([...read(), ...add])]));
    process.stderr.write("could not remove label: 'jig:stale' not found\\n");
    process.exit(1);
  }
  fs.writeFileSync(file, JSON.stringify([...read().filter((l) => !remove.includes(l)), ...add]));
  const after = path.join(dir, "status-after-converged.json");
  if (add.includes("jig:converged")) {
    const posted = path.join(${JSON.stringify(fixture)}, "posted.jsonl");
    if (fs.existsSync(posted)) {
      const comments = require("node:child_process").execFileSync("jq", ["-s", ".", posted]);
      fs.writeFileSync(path.join(dir, "comments-at-converged.json"), comments);
    }
    if (fs.existsSync(after))
      fs.copyFileSync(after, path.join(${JSON.stringify(fixture)}, "status.json"));
    if (fs.existsSync(path.join(dir, "push-after-converged")))
      fs.writeFileSync(path.join(dir, "head"), "b".repeat(40));
    if (fs.existsSync(path.join(dir, "replace-converged-with-stale")))
      fs.writeFileSync(file, JSON.stringify([...new Set(read().filter((l) => l !== "jig:converged").concat("jig:stale"))]));
  }
  process.exit(0);
}
const limitFile = path.join(dir, "limit-watch-after");
if (fs.existsSync(limitFile) && read().includes("jig:converged") &&
    args[0] === "pr" && args[1] === "view" && args.at(-1) === "state,headRefOid,labels") {
  const reads = path.join(dir, "watch-reads");
  const count = fs.existsSync(reads) ? Number(fs.readFileSync(reads, "utf8")) : 0;
  fs.writeFileSync(reads, String(count + 1));
  if (count === Number(fs.readFileSync(limitFile, "utf8"))) {
    process.stderr.write("GraphQL: API rate limit exceeded for user ID 1.\\n");
    process.exit(1);
  }
}
const shortLimit = path.join(dir, "short-ci-limit");
if (fs.existsSync(shortLimit) && read().includes("jig:converged") &&
    args[0] === "api" && args.some((arg) => arg.includes("/check-runs"))) {
  fs.unlinkSync(shortLimit);
  process.stdout.write("HTTP/2.0 429 Too Many Requests\\r\\nRetry-After: 1\\r\\n\\r\\n");
  process.stderr.write("HTTP 429: rate limit exceeded\\n");
  process.exit(1);
}
const explicitLimit = path.join(dir, "explicit-ci-limit");
if (fs.existsSync(explicitLimit) && read().includes("jig:converged") &&
    args[0] === "api" && args.some((arg) => arg.includes("/check-runs"))) {
  const reset = Math.ceil(${currentMs()} / 1000) + 24 * 60 * 60;
  fs.unlinkSync(explicitLimit);
  fs.writeFileSync(path.join(dir, "explicit-ci-reset"), String(reset));
  process.stdout.write("HTTP/2.0 429 Too Many Requests\\r\\nx-ratelimit-remaining: 0\\r\\nx-ratelimit-reset: " + reset + "\\r\\n\\r\\n{\\"message\\":\\"API rate limit exceeded\\"}");
  process.stderr.write("HTTP 429: rate limit exceeded\\n");
  process.exit(1);
}
const stopLimit = path.join(dir, "limit-stopped-ledger-read");
if (fs.existsSync(stopLimit) && read().includes("jig:converged") &&
    JSON.parse(process.env.DRIVE_PR_LEDGER_DRIVER || "{}").stopped === 0 &&
    args[0] === "api" && args.some((arg) => arg.includes("/issues/999/comments?"))) {
  fs.unlinkSync(stopLimit);
  process.stderr.write("GraphQL: API rate limit exceeded for user ID 1.\\n");
  process.exit(1);
}
const child = require("node:child_process").spawnSync(${JSON.stringify(stub)}, args, { stdio: "inherit" });
process.exit(child.status ?? 1);
`;

/**
 * A label forge in `dir/label-bin`, in front of the `gh` at `stub`, its pull
 * request carrying `labels` at head `head`; put `bin` first on `PATH`.
 */
export function labelForge(
  dir: string,
  stub: string,
  labels: string[],
  head: string,
) {
  const bin = join(dir, "label-bin");
  mkdirSync(bin, { recursive: true });
  writeFakeProgram(join(bin, "gh"), LABEL_GH(stub, dir));
  writeFileSync(join(bin, "labels.json"), JSON.stringify(labels));
  writeFileSync(join(bin, "jig.yaml"), LABELS_ON);
  writeFileSync(join(bin, "head"), head);
  return {
    bin,
    labels: (): string[] =>
      JSON.parse(readFileSync(join(bin, "labels.json"), "utf8")),
    edits: (): Array<{ add: string[]; remove: string[] }> =>
      existsSync(join(bin, "edits.log"))
        ? readFileSync(join(bin, "edits.log"), "utf8")
            .trim()
            .split("\n")
            .map((l) => JSON.parse(l))
        : [],
  };
}
