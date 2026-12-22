import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../../lib/test-helpers/windows-skip.ts";
import { dump } from "../../../../plugin/shared/yaml.ts";
import { harnessEnv } from "./harness-env.ts";
import { gitEnvironment } from "../../../../packages/harness/src/gc/git.ts";
import type { Receipt } from "../../../../packages/harness/src/gc/types.ts";

const script = resolve(
  import.meta.dir,
  "../../../../packages/harness/src/main.ts",
);
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), "gc-isolation-"));
  roots.push(root);
  const repo = join(root, "repo");
  const user = join(root, "home");
  const bin = join(root, "bin");
  for (const dir of [repo, user, bin, join(user, ".jig")])
    mkdirSync(dir, { recursive: true });
  writeFileSync(join(bin, "gh"), '#!/bin/sh\necho "[]"\n');
  chmodSync(join(bin, "gh"), 0o755);
  const env: NodeJS.ProcessEnv = harnessEnv({
    ...gitEnvironment(),
    HOME: user,
    USERPROFILE: user,
    JIG_HOME: join(user, ".jig"),
    JIG_USER_LAYER: undefined,
    JIG_CONSUMER_ROOT: undefined,
    JIG_GC_HEAVY_LOCK: undefined,
    RESOURCE_LOCK_BYPASS: "1",
    CLAUDE_CONFIG_DIR: undefined,
    CODEX_HOME: undefined,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
  });
  const command = (args: string[]): string => {
    const result = Bun.spawnSync(args, {
      cwd: repo,
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
    expectSpawnExit(result, 0);
    return result.stdout.toString().trim();
  };
  command(["git", "init", "--initial-branch=main"]);
  command(["git", "config", "user.email", "test@example.invalid"]);
  command(["git", "config", "user.name", "Test"]);
  const declaration = {
    kinds: ["worktrees", "scratch"],
    worktree_roots: [join(root, "trees")],
    scratch_prefixes: [join(root, "scratch-")],
    regenerable_paths: [],
  };
  mkdirSync(join(repo, ".config"));
  writeFileSync(join(repo, ".config/jig.yaml"), dump({ gc: declaration }));
  command(["git", "add", "."]);
  command(["git", "commit", "-m", "fixture"]);
  const remote = join(root, "remote.git");
  command(["git", "clone", "--bare", repo, remote]);
  command(["git", "remote", "add", "origin", remote]);
  command(["git", "fetch", "origin"]);
  command([
    "git",
    "symbolic-ref",
    "refs/remotes/origin/HEAD",
    "refs/remotes/origin/main",
  ]);
  // A person's checkout and a scratch directory nothing holds.
  command(["git", "worktree", "add", "-b", "person", join(root, "trees", "p")]);
  mkdirSync(join(root, "scratch-old"));
  writeFileSync(
    join(user, ".jig", "jig.yaml"),
    dump({
      gc: {
        repositories: [
          {
            path: repo,
            remote: "origin",
            remote_url: remote,
            base_branch: "main",
            bounds: declaration,
          },
        ],
      },
    }),
  );
  return { root, repo, user, env };
}

function dryRun(f: ReturnType<typeof setup>): Receipt {
  const result = Bun.spawnSync(
    [process.execPath, "--no-env-file", script, "gc", "--json"],
    {
      cwd: f.repo,
      env: f.env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    },
  );
  expectSpawnExit(result, result.exitCode === 1 ? 1 : 0);
  return JSON.parse(result.stdout.toString()) as Receipt;
}

function plan(receipt: Receipt) {
  return receipt.resources.map(({ kind, resource, outcome, reason }) => ({
    kind,
    resource: resource.replace(/gc-isolation-[^/]+/, "ROOT"),
    outcome,
    reason: reason.replace(/gc-isolation-[^/]+/g, "ROOT"),
  }));
}

test.skipIf(skipsOnWindows("git-bash", "the fixture uses shell stubs"))(
  "a dry run plans the same worktrees with a dispatcher database present or absent, and never touches it",
  () => {
    const absent = setup();
    const before = plan(dryRun(absent));
    expect(before.some((line) => line.kind === "worktrees")).toBe(true);

    const present = setup();
    const state = join(
      present.user,
      ".local",
      "state",
      "jig",
      "dispatch",
      "state.sqlite",
    );
    mkdirSync(dirname(state), { recursive: true });
    const db = new Database(state, { create: true });
    db.run("CREATE TABLE launches (id TEXT PRIMARY KEY, record TEXT)");
    db.run("INSERT INTO launches VALUES ('x', '{}')");
    db.close();
    const digest = (): string =>
      createHash("sha256").update(readFileSync(state)).digest("hex");
    const sha = digest();
    const mtime = statSync(state).mtimeMs;
    const entries = readdirSync(dirname(state)).sort();

    const receipt = dryRun(present);
    expect(plan(receipt)).toEqual(before);
    expect(receipt.kinds.map((kind) => kind.name)).not.toContain(
      "dispatch-state",
    );
    expect(digest()).toBe(sha);
    expect(statSync(state).mtimeMs).toBe(mtime);
    expect(readdirSync(dirname(state)).sort()).toEqual(entries);
  },
  120_000,
);
