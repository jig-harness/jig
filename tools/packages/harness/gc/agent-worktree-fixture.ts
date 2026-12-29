/**
 * The fixture the agent-worktree tests build on: a repository whose agent
 * tool's worktree lives under `.claude/worktrees`, with a fake forge (`gh`),
 * a fake `lsof` and a real remote the fixture serves locally, plus the
 * verifier declarations the content-verifier tests share.
 *
 * The forge repository is derived from the remote URL, so the fixture remote
 * is `fakeforge:acme/app.git`, served from a local bare clone through an SSH
 * command the repository configures; `gh` is a fake answering the pull
 * request the test sets, `lsof` a fake reporting no process holding the
 * worktree, and `sh` a fake answering the working-directory probe with a
 * process listing the fixture chooses, so the proof does not depend on what
 * else the machine has mounted or which processes work on it.
 */
import { unshimmedGit } from "../../../../lib/test-helpers/unshimmed-git.ts";
import { ageHeadReflog } from "./age-head-reflog.ts";
import { FixtureError, receiptOf } from "./receipt-of.ts";
import { expect } from "bun:test";
import {
  chmodSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import { dump } from "../../../../plugin/shared/yaml.ts";
import type { ReceiptLine } from "../../../../packages/harness/src/gc/types.ts";
import { FIXTURE_REMOTE, setupWorktreeFixture } from "./worktree-fixture.ts";

const script = resolve(
  import.meta.dir,
  "../../../../packages/harness/src/main.ts",
);
const REMOTE = FIXTURE_REMOTE;
const DAY_MS = 86_400_000;

/** Every fixture root a test made, removed once its file's tests end. */
const made: string[] = [];

/** Remove the roots this file's tests made; call it from `afterAll`. */
export function cleanupFixtures(): void {
  for (const root of made) rmSync(root, { recursive: true, force: true });
}

export type Fixture = ReturnType<typeof setup>;

export function setup(regenerable_paths?: string[], verify = false) {
  // Linux verifier tests need a complete trusted path. The test runner's
  // private temporary directory can itself sit beneath a group-writable
  // sandbox directory, which correctly makes a verifier there unavailable.
  const temporaryRoot = process.platform === "linux" ? "/tmp" : tmpdir();
  const root = realpathSync.native(
    mkdtempSync(join(temporaryRoot, "gc-agent-")),
  );
  made.push(root);
  const { repo, user, bin, env, command, holderScan } =
    setupWorktreeFixture(root);
  // A declared root that does not hold the agent tool's worktrees.
  const verifier = join(
    root,
    process.platform === "win32" ? "verify-output.exe" : "verify-output",
  );
  const declaration = {
    kinds: ["worktrees"],
    worktree_roots: [join(root, "worktrees")],
    scratch_prefixes: [],
    ...(regenerable_paths === undefined ? {} : { regenerable_paths }),
    ...(verify ? { verified_files: { "output/generated": verifier } } : {}),
  };
  mkdirSync(join(repo, ".config", "worktree-hooks"), { recursive: true });
  writeFileSync(join(repo, ".config/jig.yaml"), dump({ gc: declaration }));
  writeFileSync(
    join(repo, ".gitignore"),
    ".claude/\n.fallow/\ndist/\nprivate-note\noutput/\n",
  );
  writeFileSync(
    join(repo, ".config/worktree-hooks/remove"),
    // With `commit-during-hook` present, the hook commits in the tree: a
    // subagent's commit landing between the final proof and the removal.
    `#!/bin/sh\necho "removing $(pwd)" > ${JSON.stringify(join(root, "hook-ran"))}\n[ -f ${JSON.stringify(join(root, "commit-during-hook"))} ] && git -c user.email=t@example.invalid -c user.name=T commit -q --allow-empty -m late\nexit 0\n`,
  );
  chmodSync(join(repo, ".config/worktree-hooks/remove"), 0o755);
  command(["git", "add", "."]);
  command(["git", "commit", "-m", "fixture"]);
  command(["git", "remote", "add", "origin", REMOTE]);
  command(["git", "push", "origin", "main"]);
  command(["git", "fetch", "origin"]);
  command([
    "git",
    "symbolic-ref",
    "refs/remotes/origin/HEAD",
    "refs/remotes/origin/main",
  ]);
  const tree = join(repo, ".claude", "worktrees", "agent-a1");
  command(["git", "worktree", "add", "-b", "topic", tree]);
  writeFileSync(join(tree, "change.txt"), "the subagent's change\n");
  command(["git", "add", "change.txt"], tree);
  command(["git", "commit", "-m", "change"], tree);
  command(["git", "push", "origin", "topic"], tree);
  /**
   * The fake `gh`, answering a pull request in `state` at the tree's current
   * head, by branch (`gh pr list`) and by commit (`gh api`, in the REST
   * form); `NONE` answers no pull request either way.
   */
  const forge = (state: "MERGED" | "OPEN" | "NONE"): void => {
    const head = command(["git", "-C", tree, "rev-parse", "HEAD"]);
    const listed =
      state === "NONE"
        ? []
        : [
            {
              state,
              headRefOid: head,
              headRepository: { name: "app" },
              headRepositoryOwner: { login: "acme" },
            },
          ];
    const rest =
      state === "NONE"
        ? []
        : [
            {
              state: state === "OPEN" ? "open" : "closed",
              merged_at: state === "MERGED" ? "2026-11-01T00:00:00Z" : null,
              head: { sha: head },
              number: 7,
            },
          ];
    writeFakeProgram(
      join(bin, "gh"),
      `#!/usr/bin/env bun
const rest = process.argv.includes("api");
console.log(JSON.stringify(rest ? ${JSON.stringify(rest)} : ${JSON.stringify(listed)}));
`,
    );
  };
  forge("MERGED");
  /**
   * The fake `lsof`: it writes `warnings` to standard error, then ends with
   * `end`, by default finding no holder.
   */
  const lsof = (warnings = "", end = "exit 1"): void => {
    writeFakeProgram(
      join(bin, "lsof"),
      `#!/bin/sh\ncat >&2 <<'WARNINGS'\n${warnings}WARNINGS\n${end}\n`,
    );
  };
  lsof();
  /**
   * A `git` on `PATH` in front of the real one, acting in the tree at one
   * point of the collection: `scan` commits during the second tracked-state
   * scan after the remove hook (the final one, before the identity
   * comparison); `window` tries a commit right before `git worktree remove`,
   * first staging a file when `stage` is set, and writes the attempt's exit
   * code and error output to `window-commit`.
   */
  const gitAt = (point: "scan" | "window", stage = false): void => {
    const real = unshimmedGit();
    if (real === null) throw new FixtureError("git is not on PATH");
    writeFakeProgram(
      join(bin, "git"),
      `#!/usr/bin/env bun
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const real = ${JSON.stringify(real)};
const tree = ${JSON.stringify(tree)};
const root = ${JSON.stringify(root)};
const args = process.argv.slice(2);
const at = args[args.indexOf("-C") + 1] ?? "";
const run = (more, pipe = false) =>
  Bun.spawnSync([real, "-c", "user.email=t@example.invalid", "-c", "user.name=T", ...more], {
    cwd: tree,
    stdio: ["ignore", pipe ? "pipe" : "inherit", pipe ? "pipe" : "inherit"],
  });
const hookRan = existsSync(root + "/hook-ran");
const point = ${JSON.stringify(point)};
if (point === "scan" && hookRan && at.endsWith("agent-a1") && args.includes("ls-files") && args.includes("-v")) {
  const counter = root + "/scans";
  const seen = (existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0) + 1;
  writeFileSync(counter, String(seen));
  if (seen === 2) run(["commit", "-q", "--allow-empty", "-m", "late"]);
}
if (point === "window" && args.includes("worktree") && args.includes("remove")) {
  if (${JSON.stringify(stage)}) {
    writeFileSync(tree + "/staged.txt", "staged in the window\\n");
    run(["add", "staged.txt"]);
  }
  const tried = run(["commit", "-q", "--allow-empty", "-m", "window"], true);
  writeFileSync(root + "/window-commit", tried.exitCode + "\\n" + tried.stderr.toString());
}
const result = Bun.spawnSync([real, ...args], { stdio: ["inherit", "inherit", "inherit"] });
process.exit(result.exitCode ?? 1);
`,
    );
  };
  const machine = {
    ...(verify ? { verifier_roots: [root] } : {}),
    repositories: [
      {
        path: repo,
        remote: "origin",
        remote_url: REMOTE,
        base_branch: "main",
        bounds: {
          ...declaration,
          regenerable_paths: regenerable_paths ?? [".fallow"],
        },
      },
    ],
  };
  mkdirSync(join(user, ".jig"));
  writeFileSync(join(user, ".jig", "jig.yaml"), dump({ gc: machine }));
  const state = join(user, ".local", "state", "jig", "gc");
  mkdirSync(state, { recursive: true });
  writeFileSync(
    join(state, "marking-since"),
    `${Temporal.Now.instant()
      .subtract({ milliseconds: 30 * DAY_MS })
      .toString({ fractionalSecondDigits: 3 })}\n`,
  );
  return {
    root,
    repo,
    tree,
    env,
    command,
    forge,
    lsof,
    gitAt,
    holderScan,
    verifier,
    user,
    machine,
  };
}

/** Every entry of the worktree and its git directory, eight days old. */
export function idle(f: Fixture, { head = true } = {}): void {
  const then = (Temporal.Now.instant().epochMilliseconds - 8 * DAY_MS) / 1000;
  const age = (path: string): void => {
    if (lstatSync(path).isDirectory())
      for (const entry of readdirSync(path)) age(join(path, entry));
    if (lstatSync(path).isSymbolicLink()) lutimesSync(path, then, then);
    else utimesSync(path, then, then);
  };
  age(f.tree);
  if (head) {
    const admin = join(f.repo, ".git", "worktrees", "agent-a1");
    ageHeadReflog(admin, then);
    age(admin);
  }
}

export function gc(f: Fixture, args: string[], platform?: NodeJS.Platform) {
  let entry = script;
  if (platform !== undefined) {
    entry = join(f.root, `run-gc-${platform}.ts`);
    writeFileSync(
      entry,
      `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });\nawait import(${JSON.stringify(script)});\n`,
    );
  }
  return Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      entry,
      "gc",
      "--repo",
      f.repo,
      "--kind",
      "worktrees",
      "--json",
      ...args,
    ],
    {
      cwd: f.repo,
      // Keep collecting runs inside this wrapper process when simulating
      // another platform, instead of letting the collecting run start a child process.
      env:
        platform === undefined
          ? f.env
          : { ...f.env, JIG_GC_HEAVY_LOCK: "held" },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    },
  );
}

/** The run's one receipt line; a collection that failed ends the run with exit 1. */
export function line(result: ReturnType<typeof gc>, exit = 0): ReceiptLine {
  expectSpawnExit(result, exit);
  const receipt = receiptOf(result.stdout);
  expect(receipt.resources).toHaveLength(1);
  return receipt.resources[0] as ReceiptLine;
}

/** A verifier that records that it ran at `ran`, then accepts the file. */
export function recordingVerifier(path: string, ran: string): void {
  writeFakeProgram(path, `#!/bin/sh\ntouch ${JSON.stringify(ran)}\nexit 0\n`);
}

/**
 * Declare `verifier` for `output/generated` in both the repository's file and
 * the machine's installed bounds, and publish it on the fixture's base, so
 * only the verifier's own authorization can refuse it. `roots` are the
 * machine's trusted installation roots; `worktreeRoots` overrides the
 * declared worktree roots in both declarations.
 */
export function declareVerifier(
  f: Fixture,
  verifier: string,
  options: {
    roots?: string[];
    worktreeRoots?: string[];
    message: string;
  },
): void {
  const worktreeRoots = options.worktreeRoots ?? [join(f.root, "worktrees")];
  writeFileSync(
    join(f.repo, ".config/jig.yaml"),
    dump({
      gc: {
        kinds: ["worktrees"],
        worktree_roots: worktreeRoots,
        scratch_prefixes: [],
        verified_files: { "output/generated": verifier },
      },
    }),
  );
  f.command(["git", "add", ".config/jig.yaml"]);
  f.command(["git", "commit", "-m", options.message]);
  f.command(["git", "push", "origin", "main"]);
  const installed = f.machine.repositories[0];
  if (installed === undefined)
    throw new FixtureError("the fixture names no installed repository");
  writeFileSync(
    join(f.user, ".jig", "jig.yaml"),
    dump({
      gc: {
        ...f.machine,
        verifier_roots: options.roots ?? f.machine.verifier_roots ?? [f.root],
        repositories: [
          {
            ...installed,
            bounds: {
              ...installed.bounds,
              worktree_roots: worktreeRoots,
              verified_files: { "output/generated": verifier },
            },
          },
        ],
      },
    }),
  );
}

/**
 * Give the worktree a declared `output/generated`, collect, and assert the
 * verifier's outcome for it. The worktree is kept either way, since a
 * verified file is preserved rather than removed.
 */
export function expectVerifiedFile(f: Fixture, outcome: string): void {
  mkdirSync(join(f.tree, "output"));
  writeFileSync(join(f.tree, "output/generated"), "generated");
  idle(f);
  expect(line(gc(f, []))).toMatchObject({
    outcome: "finding",
    details: { verifiedFiles: [{ path: "output/generated", outcome }] },
  });
}
