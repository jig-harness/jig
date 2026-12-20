/**
 * The plugin's thread writers, run from a copy of the plugin: each asks drive-pr
 * whether the pull request is still open before it writes to a thread.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import {
  spawnSync,
  withoutLeakyGitEnv,
} from "../../plugin/shared/guarded-git-spawn.ts";
import { writeWorkingArtifact } from "./artifact.ts";

const root = resolve(import.meta.dirname, "../..");
const OVERLAY = `gates: {command: bun run gates}
review:
  bots: ["review-bot[bot]"]
  deferral_team: TASK
issue_tracker: {team: TASK}
`;

let scratch: string;
let writers: string;
const env: NodeJS.ProcessEnv = { ...withoutLeakyGitEnv(process.env) };
for (const name of [
  "JIG_OVERLAY",
  "JIG_REVIEW_TRIAGE_CONFIG",
  "JIG_CONSUMER_ROOT",
  "DRIVE_PR_TARGET",
])
  delete env[name];

beforeAll(() => {
  scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-writers-")));
  const home = join(scratch, "home");
  mkdirSync(home);
  Object.assign(env, { HOME: home, USERPROFILE: home });
  // The writers start drive-pr's scripts in the harness. None is installed
  // here, so the copy lies where a checkout's plugin does, which lets it run
  // the harness from its sources.
  const copy = join(scratch, "copy");
  writeWorkingArtifact(root, copy);
  mkdirSync(join(copy, ".git"));
  writers = join(copy, "plugin/skills/resolve-review-comments/scripts");
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

test.skipIf(
  skipsOnWindows("powershell", "the fake gh is a POSIX script on PATH"),
)(
  "plugin thread writers check pull request liveness before every write",
  () => {
    const consumer = join(scratch, "consumer");
    mkdirSync(join(consumer, ".config"), { recursive: true });
    const git = spawnSync("git", ["init", "-q", consumer], { env });
    expectSpawnExit({ ...git, exitCode: git.status }, 0);
    writeFileSync(join(consumer, ".config", "jig.yaml"), OVERLAY);
    const bin = join(consumer, "bin");
    mkdirSync(bin);
    const log = join(consumer, "gh.log");
    writeFileSync(
      join(bin, "gh"),
      `#!/usr/bin/env bun
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const query = args.find(arg => arg.startsWith("query=")) ?? "";
if (query.includes("viewer { login }")) {
  const id = args.find(arg => arg.startsWith("threadId="))?.slice(9);
  console.log(JSON.stringify({ data: {viewer: {login: "operator"}, node: {id, comments: {nodes: [{author: {login: "reviewer"}, createdAt: "2026-01-01T00:00:00Z"}, {author: {login: "operator"}, createdAt: "2026-01-01T00:01:00Z"}], pageInfo: {hasNextPage: false, endCursor: null}}}}}));
} else if (query.includes("node(id:$threadId)")) {
  appendFileSync(process.env.TEST_GH_LOG!, "read\\n");
  if (process.env.TEST_PR_STATE === "unreadable") process.exit(1);
  const id = args.find(arg => arg.startsWith("threadId="))?.slice(9);
  console.log(JSON.stringify({ data: { node: { __typename: "PullRequestReviewThread", id, pullRequest: { number: 42, state: process.env.TEST_PR_STATE } } } }));
} else {
  if (args.includes("--input")) readFileSync(0);
  appendFileSync(process.env.TEST_GH_LOG!, "write\\n");
  console.log("true");
}
`,
      { mode: 0o755 },
    );
    const childEnv: Record<string, string | undefined> = {
      ...env,
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      TEST_GH_LOG: log,
      JIG_TEST_SKILL_PROGRAM: join(
        root,
        "tools/packages/harness/skill-program.ts",
      ),
    };
    for (const script of [
      "reply-to-thread.ts",
      "resolve-thread.ts",
      "unresolve-thread.ts",
    ]) {
      for (const state of ["OPEN", "MERGED", "CLOSED", "unreadable"]) {
        writeFileSync(log, "");
        const result = spawnSync(
          process.execPath,
          [join(writers, script), "PRRT_plugin"],
          {
            cwd: consumer,
            env: { ...childEnv, TEST_PR_STATE: state },
            encoding: "utf8",
            input: "**accepted** Added the guard.\n",
            timeout: 15_000,
          },
        );
        expectSpawnExit(
          { ...result, exitCode: result.status },
          state === "OPEN" ? 0 : state === "unreadable" ? 1 : 5,
        );
        expect(readFileSync(log, "utf8")).toBe(
          state === "OPEN" ? "read\nwrite\n" : "read\n",
        );
      }
    }
  },
  30_000,
);
