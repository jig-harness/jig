/**
 * `tracker.ts claim` run in its own process against a fake GitHub: the
 * claim's reads and writes, and the issues an item is blocked by.
 */
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import { requireUnshimmedGit } from "../../../../lib/test-helpers/unshimmed-git.ts";
import { run } from "../../../../plugin/shared/proc.ts";
import { scriptArgs } from "../skill-script.ts";
import { TAXONOMY } from "../tracker-answers.ts";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { trackerWorld, type WorldOptions } from "./tracker-world.ts";

export type { Blocker } from "./tracker-world.ts";

export const FIXTURE = join(
  import.meta.dir,
  "fixtures",
  "preflight-fixture.ts",
);

/** A default branch that routes an item labelled `program` to the base `next`. */
export const routed =
  "pull_requests:\n  base_rules:\n    - when: {labels: [program]}\n      base: next\n";

/**
 * A `gh` whose forge applies the rule types `rules` to `next` (`null`:
 * it fails), or `later` from the second time it is asked, and has the
 * branch only where `exists`.
 */
export const forge = (
  rules: string[] | null,
  { later = rules, exists = true } = {},
) => {
  const dir = mkdtempSync(join(tmpdir(), "jig-claim-gh-"));
  writeFakeProgram(
    join(dir, "gh"),
    `#!/usr/bin/env bun
const { existsSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
const asked = ${JSON.stringify(join(dir, "asked"))};
if (args[0] === "repo" && args[2] === "acme/app") console.log(JSON.stringify({ nameWithOwner: "acme/app", defaultBranchRef: { name: "main" } }));
else if (${JSON.stringify(rules)} !== null && (args[1] ?? "").startsWith("repos/acme/app/rules/branches/next")) {
  const rules = existsSync(asked) ? ${JSON.stringify(later ?? [])} : ${JSON.stringify(rules ?? [])};
  writeFileSync(asked, "");
  console.log(JSON.stringify(rules.map((type) => ({ type }))));
} else if (${exists} && args[1] === "repos/acme/app/git/ref/heads/next")
  console.log(JSON.stringify({ object: { sha: "a".repeat(40) } }));
else { console.error("HTTP 500"); process.exit(1); }
`,
  );
  return { PATH: `${dir}${delimiter}${process.env.PATH ?? ""}` };
};

const REMOTE = "https://github.com/acme/app.git";

/**
 * A `git` in `dir` whose fetches of `REMOTE` read the clone itself, as a
 * forge would answer them, while every other command sees GitHub's address.
 */
function gitWithForge(dir: string): string {
  const bin = join(dir, "forge-bin");
  // A caller-owned checkout runs several commands.
  mkdirSync(bin, { recursive: true });
  writeFakeProgram(
    join(bin, "git"),
    `#!/usr/bin/env bun
const args = process.argv.slice(2);
const served = args.includes("fetch") ? ["-c", ${JSON.stringify(`url...insteadOf=${REMOTE}`)}] : [];
const child = Bun.spawnSync([${JSON.stringify(requireUnshimmedGit())}, ...served, ...args], {
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
process.exit(child.exitCode ?? 1);
`,
  );
  return bin;
}

/**
 * Make `dir` a clone whose default branch (`origin/HEAD`) holds `config` as
 * `.config/jig.yaml`, and whose remote has each of `bases` (a branch name and
 * the `.config/jig.yaml` it holds) beside it.
 */
function defaultBranch(
  dir: string,
  config: string,
  fetchable: boolean,
  bases: Record<string, string> = {},
  fork?: { config: string; pinned: boolean },
  rewritten = false,
): void {
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], {
      cwd: dir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
      },
      stderr: "pipe",
    });
    expectSpawnExit(r, 0, `git ${args[0]}`);
  };
  git("init", "-q", "-b", "main");
  mkdirSync(join(dir, ".config"));
  writeFileSync(join(dir, ".config", "jig.yaml"), config);
  git("add", ".config/jig.yaml", "label-taxonomy.yaml");
  git("commit", "-q", "-m", "base");
  // A base is read as the remote holds it now, so a clone with one can fetch.
  if (fetchable || Object.keys(bases).length > 0 || fork !== undefined) {
    git("remote", "add", "origin", REMOTE);
    if (rewritten) git("config", "url...insteadOf", REMOTE);
  }
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  for (const [name, held] of Object.entries(bases)) {
    git("checkout", "-q", "-b", name);
    writeFileSync(join(dir, ".config", "jig.yaml"), held);
    git("commit", "-q", "-am", name);
    git("update-ref", `refs/remotes/origin/${name}`, "HEAD");
    git("checkout", "-q", "main");
  }
  if (fork !== undefined) {
    git("checkout", "-q", "-b", "fork-main");
    writeFileSync(join(dir, ".config", "jig.yaml"), fork.config);
    git("commit", "-q", "-am", "fork policy");
    git("checkout", "-q", "main");
    git("remote", "add", "fork", ".");
    git("update-ref", "refs/remotes/fork/fork-main", "fork-main");
    git(
      "symbolic-ref",
      "refs/remotes/fork/HEAD",
      "refs/remotes/fork/fork-main",
    );
    if (fork.pinned) git("config", "--local", "jig.policyRemote", "origin");
  }
}

type CliOptions = WorldOptions & {
  overlay?: string;
  /** The working tree's whole `.config/jig.yaml`, instead of `overlay`'s additions. */
  workingConfig?: string;
  /** A caller-owned checkout, kept after the command exits. */
  cwd?: string;
  env?: Record<string, string>;
  /**
   * The default branch's `.config/jig.yaml` additions, none when absent;
   * `null`: the directory is no clone, so no default branch can be read.
   */
  committed?: string | null;
  /** The default branch's whole `.config/jig.yaml`, instead of `committed`'s additions. */
  committedConfig?: string;
  /** The clone's own `url.*.insteadOf` rule sends the remote's fetches off GitHub. */
  rewritten?: boolean;
  /** Branches on the remote beside the default branch, each with its `.config/jig.yaml` additions. */
  bases?: Record<string, string>;
  /** A second remote whose default branch omits the canonical claim policy. */
  fork?: { pinned: boolean };
  /** Alternate spelling of the issue key passed to the tracker command. */
  issueKey?: string;
  /** Arguments after `claim #5` (or command args when `command` is set). */
  args?: string[];
  /** Command to run instead of `claim`: e.g. `comment`. */
  command?: "claim" | "comment" | "start" | "write-footprint";
  /** Start with a kept default branch ref and no fetchable remote. */
  unfetchable?: boolean;
  /** Stdin text for `comment`. */
  stdin?: string;
};

/** Install the working overlay and any policy snapshot the command will read. */
function writeCheckout(dir: string, extra: CliOptions): string {
  const overlay = join(dir, "overlay.yaml");
  // All facets named, so no detection read precedes the claim's.
  const base =
    "issue_tracker:\n  adapter: github\n  github:\n    repository: acme/app\n  facets:\n    type: { store: label }\n    priority: { store: label }\n    size: { store: label }\n";
  writeFileSync(overlay, extra.workingConfig ?? base + (extra.overlay ?? ""));
  writeFileSync(join(dir, "label-taxonomy.yaml"), TAXONOMY);
  const claims = (extra.command ?? "claim") === "claim";
  if (
    extra.committed !== null &&
    (claims ||
      extra.committed !== undefined ||
      extra.committedConfig !== undefined)
  )
    defaultBranch(
      dir,
      extra.committedConfig ?? base + (extra.committed ?? ""),
      extra.command === "start" && extra.unfetchable !== true,
      Object.fromEntries(
        Object.entries(extra.bases ?? {}).map(([name, held]) => [
          name,
          base + held,
        ]),
      ),
      extra.fork === undefined ? undefined : { ...extra.fork, config: base },
      extra.rewritten,
    );
  return overlay;
}

/** Run `tracker.ts claim #5` (or `comment #5`) against a GraphQL endpoint answering as `world` does. */
export async function cli(
  labels: string[],
  logins: string[],
  race?: string,
  extra: CliOptions = {},
) {
  const world = trackerWorld(labels, logins, race, extra);
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) =>
      world.answer(
        (await request.json()) as Parameters<typeof world.answer>[0],
      ),
  });
  const dir = extra.cwd ?? mkdtempSync(join(tmpdir(), "jig-claim-"));
  try {
    const overlay = writeCheckout(dir, extra);
    const {
      stdout,
      stderr,
      code: exitCode,
    } = await run(
      [
        process.execPath,
        ...(extra.command === "write-footprint"
          ? scriptArgs("do-item/write-footprint")
          : [...scriptArgs("do-item/tracker"), extra.command ?? "claim"]),
        ...(extra.command === "start" ? [] : [extra.issueKey ?? "#5"]),
        ...(extra.args ?? []),
      ],
      {
        cwd: dir,
        env: {
          ...process.env,
          JIG_LAUNCH: "",
          CLAUDE_CODE_SESSION_ID: "",
          CLAUDECODE: "",
          CODEX_THREAD_ID: "",
          CODEX_SESSION_ID: "",
          CODEX_CI: "",
          CODEX_SHELL: "",
          OPENCODE: "",
          OPENCODE_PID: "",
          TERM_PROGRAM: "",
          JIG_OVERLAY: overlay,
          JIG_USER_LAYER: "off",
          JIG_GITHUB_GRAPHQL_URL: `http://127.0.0.1:${server.port}/graphql`,
          GH_TOKEN: "test-token",
          ...(extra.command === "start"
            ? { HOME: dir, USERPROFILE: dir, JIG_HOME: join(dir, ".jig") }
            : {}),
          ...extra.env,
          PATH: `${gitWithForge(dir)}${delimiter}${extra.env?.PATH ?? process.env.PATH ?? ""}`,
        },
        ...(extra.stdin === undefined ? {} : { stdin: extra.stdin }),
      },
    );
    const seen = existsSync(join(dir, "seen.json"))
      ? readFileSync(join(dir, "seen.json"), "utf8")
      : null;
    return {
      exitCode,
      stdout,
      stderr,
      writes: world.writes,
      seen,
      state: world.state(),
      comments: world.comments,
    };
  } finally {
    server.stop(true);
    if (extra.cwd === undefined) rmSync(dir, { recursive: true, force: true });
  }
}
