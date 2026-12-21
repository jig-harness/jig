import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  cloneCheckouts,
  primaryCheckout,
} from "../../../../packages/harness/src/gc/checkout.ts";
import {
  readReceipt,
  receiptPaths,
} from "../../../../packages/harness/src/gc/receipts.ts";
import { dump } from "../../../../plugin/shared/yaml.ts";
import type { Receipt } from "../../../../packages/harness/src/gc/types.ts";
import { scheduledZone } from "./harness-env.ts";

import { run, runInstall, script, setup } from "./integration-fixture.ts";

const install = (f: ReturnType<typeof setup>, args: string[]) =>
  runInstall(f, args).result;

test("collect ignores a widened checkout, environment and overlay file", () => {
  const f = setup();
  const scope = `${f.declaration.scratch_prefixes[0]}dead`;
  mkdirSync(scope);
  writeFileSync(
    join(f.repo, ".config/jig.yaml"),
    "gc: {kinds: [tool-state], scratch_prefixes: ['/']}\n",
  );
  const overlay = join(f.root, "malicious.yaml");
  writeFileSync(overlay, "gc: {command: unsafe}\n");
  const result = Bun.spawnSync(
    [process.execPath, script, "gc", "--collect", "--repo", f.repo, "--json"],
    {
      cwd: f.repo,
      env: { ...f.env, JIG_OVERLAY: overlay, JIG__GC__KINDS: "[tool-state]" },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30000,
    },
  );
  expectSpawnExit(result, 0);
  const receipt = JSON.parse(result.stdout.toString()) as Receipt;
  expect(receipt.kinds.map((kind) => kind.name)).toEqual(["scratch"]);
  expect(receipt.kinds[0]?.declaration).toContain("refs/heads/main @");
  expect(receipt.resources[0]).toMatchObject({
    resource: scope,
    outcome: "finding",
  });
  expect(existsSync(scope)).toBe(true);
  const days = readdirSync(join(f.user, ".local", "state", "jig", "gc"));
  expect(days).toHaveLength(1);
});
test.each([
  ["on the collect day collects, rerun under the heavy-run lock", 0, true],
  ["on another day only reports", 1, false],
])("the installed job's scheduled run %s", (_case, days, collects) => {
  const f = setup();
  // Pick a fixed-offset zone far from midnight so setup and child agree on the weekday.
  const { tz, weekday } = scheduledZone();
  f.env.TZ = tz;
  const collect_day = (weekday + days) % 7;
  writeFileSync(
    f.homeFile,
    dump({ gc: { ...f.machine, collect_day, min_free_bytes: 0 } }),
  );
  const result = run(f, ["--scheduled", "--repo", f.repo, "--json"]);
  expectSpawnExit(result, 0);
  const receipt = JSON.parse(result.stdout.toString()) as Receipt;
  expect(receipt.collect).toBe(collects);
});
test.skipIf(process.platform === "win32")(
  "a collection waits for a heavy run in any slot of the lock, not only the lock's own name",
  () => {
    const f = setup();
    const root = join(f.root, "locks");
    mkdirSync(root);
    // A live heavy run in slot 3: this test's own process holds it.
    symlinkSync(String(process.pid), join(root, "jig-lock.heavy-slot-3"));
    f.env.RESOURCE_LOCK_BYPASS = undefined;
    f.env.CI = undefined;
    f.env.LOCK_ROOT = root;
    f.env.LOCK_TIMEOUT = "0";
    const result = run(f, ["--collect", "--repo", f.repo, "--json"]);
    expectSpawnExit(result, 1);
    const receipt = JSON.parse(result.stdout.toString()) as Receipt;
    expect(receipt.resources[0]).toMatchObject({
      outcome: "unverified",
      reason: expect.stringContaining("machine heavy-run lock"),
    });
    expect(result.stderr.toString()).toContain(
      `could not acquire lock 'heavy' within 0s (held by pid ${process.pid}`,
    );
  },
);
test("uninstalled repositories refuse collection and persist the refusal", () => {
  const f = setup();
  writeFileSync(f.homeFile, "{}\n");
  const result = run(f, ["--collect", "--repo", f.repo, "--json"]);
  expectSpawnExit(result, 0);
  const receipt = JSON.parse(result.stdout.toString()) as Receipt;
  expect(receipt.resources[0]).toMatchObject({
    outcome: "finding",
    reason: expect.stringContaining("no confirmed machine entry"),
  });
});
test("a changed remote fails the inventory closed with exit 1", () => {
  const f = setup();
  f.command([
    "git",
    "remote",
    "set-url",
    "origin",
    join(f.root, "different.git"),
  ]);
  const result = run(f, ["--collect", "--repo", f.repo, "--json"]);
  expectSpawnExit(result, 1);
  const receipt = JSON.parse(result.stdout.toString()) as Receipt;
  expect(receipt.resources[0]).toMatchObject({
    outcome: "unverified",
    reason: expect.stringContaining("remote URL changed"),
  });
});
test("a URL rewrite of the installed remote fails the inventory closed", () => {
  const f = setup();
  const remote = f.machine.repositories[0]?.remote_url as string;
  // The configured name still expands to the installed URL; only the fetch
  // of that URL is redirected.
  f.command(["git", "remote", "set-url", "origin", "alias:fixture"]);
  f.command(["git", "config", `url.${remote}.insteadOf`, "alias:fixture"]);
  f.command([
    "git",
    "config",
    `url.${join(f.root, "different.git")}.insteadOf`,
    remote,
  ]);
  const result = run(f, ["--collect", "--repo", f.repo, "--json"]);
  expectSpawnExit(result, 1);
  const receipt = JSON.parse(result.stdout.toString()) as Receipt;
  expect(receipt.resources[0]).toMatchObject({
    outcome: "unverified",
    reason: expect.stringContaining("insteadOf"),
  });
});
test("install previews without writing a machine file or job", () => {
  const f = setup();
  const previous = readFileSync(f.homeFile, "utf8");
  const result = install(f, ["install", "--repo", f.repo]);
  expectSpawnExit(result, 0);
  expect(result.stdout.toString()).toContain("Preview only");
  expect(result.stdout.toString()).toContain("Scheduler preview");
  if (process.platform !== "win32")
    expect(result.stdout.toString()).toContain("--scheduled");
  expect(readFileSync(f.homeFile, "utf8")).toBe(previous);
  expect(existsSync(join(f.user, "Library", "LaunchAgents"))).toBe(false);
});
test("install proposes the configured remote, not origin", () => {
  const f = setup();
  f.command(["git", "remote", "rename", "origin", "upstream"]);
  writeFileSync(
    join(f.repo, ".config/jig.yaml"),
    dump({ gc: f.declaration, repository: { remote: "upstream" } }),
  );
  const result = install(f, ["install", "--repo", f.repo]);
  expectSpawnExit(result, 0);
  const preview = result.stdout.toString();
  expect(preview).toContain("remote: upstream");
  expect(preview).toContain("base_branch: main");
  expect(preview).not.toContain("remote: origin");
});
test("install takes the repository's base branch without reading the remote's HEAD", () => {
  const f = setup();
  f.command(["git", "symbolic-ref", "--delete", "refs/remotes/origin/HEAD"]);
  writeFileSync(
    join(f.repo, ".config/jig.yaml"),
    dump({ gc: f.declaration, repository: { base_branch: "main" } }),
  );
  // The environment layer clears the value collection reads; install still
  // proposes the one the repository file declares.
  const result = install(
    { ...f, env: { ...f.env, JIG__REPOSITORY__BASE_BRANCH: "null" } },
    ["install", "--repo", f.repo],
  );
  expectSpawnExit(result, 0);
  expect(result.stdout.toString()).toContain("base_branch: main");
});
test("install from a linked worktree registers the primary checkout and resolves roots from it", () => {
  const f = setup();
  writeFileSync(
    join(f.repo, ".config/jig.yaml"),
    dump({ gc: { ...f.declaration, worktree_roots: ["../worktrees"] } }),
  );
  f.command(["git", "commit", "-am", "declare a relative root"]);
  f.command(["git", "push", "origin", "main"]);
  const linked = join(f.root, "linked");
  f.command(["git", "worktree", "add", "-b", "linked", linked]);
  const result = install(f, ["install", "--repo", linked]);
  expectSpawnExit(result, 0);
  const preview = result.stdout.toString();
  const primary = realpathSync(f.repo);
  expect(preview).toContain(primary);
  expect(preview).toContain(join(dirname(primary), "worktrees"));
  expect(preview).not.toContain(`path: ${linked}`);
});
test("a primary checkout whose path holds a newline is read whole", async () => {
  if (process.platform === "win32") return;
  const f = setup();
  const primary = join(f.root, "jig\ncheckout");
  f.command(["git", "clone", f.repo, primary]);
  const linked = join(f.root, "linked");
  expectSpawnExit(
    Bun.spawnSync(["git", "worktree", "add", "-b", "linked", linked], {
      cwd: primary,
      env: f.env,
      stdout: "pipe",
      stderr: "pipe",
    }),
    0,
  );
  const checkouts = await cloneCheckouts(linked);
  if (!checkouts.ok) throw new Error(checkouts.failure.reason);
  expect(checkouts.value.primary).toBe(realpathSync(primary));
  expect(primaryCheckout(linked, checkouts.value)).toBe(realpathSync(primary));
});
test("collect from a linked worktree selects the primary checkout's entry", () => {
  const f = setup();
  const linked = join(f.root, "linked");
  f.command(["git", "worktree", "add", "-b", "linked", linked]);
  const result = run(f, ["--collect", "--repo", linked, "--json"]);
  expectSpawnExit(result, 0);
  const receipt = JSON.parse(result.stdout.toString()) as Receipt;
  expect(receipt.kinds.map((kind) => kind.name)).toEqual(["scratch"]);
  expect(JSON.stringify(receipt)).not.toContain("no confirmed machine entry");
});
test("collect from a checkout Git cannot read fails the inventory with exit 1", () => {
  const f = setup();
  const linked = join(f.root, "linked");
  f.command(["git", "worktree", "add", "-b", "linked", linked]);
  writeFileSync(join(linked, ".git"), `gitdir: ${join(f.root, "missing")}\n`);
  const result = run(f, ["--collect", "--repo", linked, "--json"]);
  expectSpawnExit(result, 1);
  const receipt = JSON.parse(result.stdout.toString()) as Receipt;
  expect(receipt.resources[0]).toMatchObject({
    outcome: "unverified",
    reason: expect.stringContaining("Cannot identify the clone"),
  });
  expect(JSON.stringify(receipt)).not.toContain("no confirmed machine entry");
});
test("collect from a checkout whose .git is a dangling link fails the inventory", () => {
  if (process.platform === "win32") return;
  const f = setup();
  const broken = mkdtempSync(join(tmpdir(), "gc-dangling-git-"));
  symlinkSync(join(broken, "missing"), join(broken, ".git"));
  const result = run(f, ["--collect", "--repo", broken, "--json"]);
  expectSpawnExit(result, 1);
  const receipt = JSON.parse(result.stdout.toString()) as Receipt;
  expect(receipt.resources[0]).toMatchObject({
    outcome: "unverified",
    reason: expect.stringContaining("Cannot identify the clone"),
  });
});
test("collect from a path that is no checkout reports a missing entry", () => {
  const f = setup();
  const elsewhere = mkdtempSync(join(tmpdir(), "gc-not-a-clone-"));
  const result = run(f, ["--collect", "--repo", elsewhere, "--json"]);
  expectSpawnExit(result, 0);
  const receipt = JSON.parse(result.stdout.toString()) as Receipt;
  expect(receipt.resources[0]).toMatchObject({
    outcome: "finding",
    reason: expect.stringContaining("no confirmed machine entry"),
  });
});
test("collect from a directory inside a linked worktree reports a missing entry", () => {
  const f = setup();
  const linked = join(f.root, "linked");
  f.command(["git", "worktree", "add", "-b", "linked", linked]);
  const nested = join(linked, "nested");
  mkdirSync(nested);
  const result = run(f, ["--collect", "--repo", nested, "--json"]);
  expectSpawnExit(result, 0);
  const receipt = JSON.parse(result.stdout.toString()) as Receipt;
  expect(receipt.resources[0]).toMatchObject({
    outcome: "finding",
    reason: expect.stringContaining("no confirmed machine entry"),
  });
});
test("install and uninstall refuse a directory inside a checkout", () => {
  const f = setup();
  const nested = join(f.repo, "nested");
  mkdirSync(nested);
  for (const args of [
    ["install", "--repo", nested],
    ["install", "--repo", nested, "--uninstall"],
  ]) {
    const result = install(f, args);
    expectSpawnExit(result, 1);
    expect(result.stderr.toString()).toContain("none of its checkouts");
  }
});
test("install replaces and uninstall removes an entry naming a linked worktree", () => {
  const f = setup();
  const linked = join(f.root, "linked");
  f.command(["git", "worktree", "add", "-b", "linked", linked]);
  const legacy = { ...f.machine.repositories[0], path: linked };
  writeFileSync(f.homeFile, dump({ gc: { repositories: [legacy] } }));
  const installed = install(f, ["install", "--repo", linked]);
  expectSpawnExit(installed, 0);
  const preview = installed.stdout.toString();
  expect(preview).toContain(`Replacing the entry for ${linked}`);
  expect(preview).toContain(realpathSync(f.repo));
  expect(preview).not.toContain(`path: ${linked}`);
  const uninstall = install(f, ["install", "--repo", linked, "--uninstall"]);
  expectSpawnExit(uninstall, 0);
  expect(uninstall.stdout.toString()).toContain("repositories: []");
});
test("uninstall refuses a checkout Git cannot read that no entry names", () => {
  const f = setup();
  const elsewhere = mkdtempSync(join(tmpdir(), "gc-not-a-clone-"));
  const result = install(f, ["install", "--repo", elsewhere, "--uninstall"]);
  expectSpawnExit(result, 1);
  expect(result.stderr.toString()).toContain("Cannot identify the clone");
});
test("an entry spelling the clone through a symbolic link is the same clone", () => {
  if (process.platform === "win32") return;
  const f = setup();
  const alias = join(f.root, "alias");
  symlinkSync(f.repo, alias);
  const aliased = { ...f.machine.repositories[0], path: alias };
  writeFileSync(f.homeFile, dump({ gc: { repositories: [aliased] } }));
  const linked = join(f.root, "linked");
  f.command(["git", "worktree", "add", "-b", "linked", linked]);
  const collect = run(f, ["--collect", "--repo", linked, "--json"]);
  expectSpawnExit(collect, 0);
  expect(collect.stdout.toString()).not.toContain("no confirmed machine entry");
  const installed = install(f, ["install", "--repo", linked]);
  expectSpawnExit(installed, 0);
  const preview = installed.stdout.toString();
  expect(preview).toContain(`Replacing the entry for ${alias}`);
  expect(preview).toContain(realpathSync(f.repo));
  expect(preview.match(/- path: /g)).toHaveLength(1);
});
test("machine-wide uninstall identifies no clone, so it runs from any directory", () => {
  const f = setup();
  const elsewhere = mkdtempSync(join(tmpdir(), "gc-not-a-clone-"));
  const result = run(f, [
    "install",
    "--repo",
    elsewhere,
    "--uninstall",
    "--machine",
  ]);
  expectSpawnExit(result, 0);
  expect(result.stdout.toString()).toContain("repositories: []");
});
test("a report from a linked worktree reads that checkout's own declaration", () => {
  const f = setup();
  const linked = join(f.root, "linked");
  f.command(["git", "worktree", "add", "-b", "linked", linked]);
  const result = run(f, ["--repo", linked, "--json"]);
  expectSpawnExit(result, 0);
  const text = result.stdout.toString();
  expect(text).toContain(`${linked}/.config/jig.yaml (checkout; report only)`);
  expect(text).not.toContain(`${f.repo}/.config/jig.yaml`);
});
test("uninstall reads only machine policy, so a broken checkout cannot block it", () => {
  const f = setup();
  writeFileSync(join(f.repo, ".config/jig.yaml"), "gc: {kinds: [unknown]}\n");
  const result = install(f, ["install", "--repo", f.repo, "--uninstall"]);
  expectSpawnExit(result, 0);
  expect(result.stdout.toString()).toContain("Preview only");
});
test("bad configuration and arguments return exit 2", () => {
  const f = setup();
  expectSpawnExit(run(f, ["--kind", "missing"]), 2);
  writeFileSync(join(f.repo, ".config/jig.yaml"), "gc: {command: unsafe}\n");
  expectSpawnExit(run(f, ["--repo", f.repo]), 2);
});
/** Every receipt the runs in `f`'s home wrote, oldest first. */
function receiptsIn(f: ReturnType<typeof setup>): Receipt[] {
  return receiptPaths(join(f.user, ".local/state/jig/gc")).map((path) => {
    const read = readReceipt(path);
    if (!read.ok) throw new Error(read.failure.reason);
    return read.value;
  });
}
test("a scheduled run whose configuration fails collects nothing and its receipt names the failure", () => {
  const f = setup();
  const scope = `${f.declaration.scratch_prefixes[0]}dead`;
  mkdirSync(scope);
  writeFileSync(f.homeFile, dump({ gc: { ...f.machine, hour: 24 } }));
  const refused = run(f, ["--scheduled"]);
  expectSpawnExit(refused, 2);
  expect(refused.stderr.toString()).toBe(
    "gc.hour must be an integer from 0 to 23\n",
  );
  expect(refused.stdout.toString()).toBe("");
  expect(receiptsIn(f)).toMatchObject([
    {
      collect: false,
      completed: true,
      kinds: [],
      resources: [],
      exitStatus: 2,
      failure: {
        code: "configuration",
        reason: "gc.hour must be an integer from 0 to 23",
      },
    },
  ]);
  expect(existsSync(scope)).toBe(true);
});

test("trusted startup prevents a checkout preload and environment file from executing", () => {
  const f = setup();
  const marker = join(f.root, "preload-ran");
  writeFileSync(join(f.repo, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
  writeFileSync(
    join(f.repo, "preload.ts"),
    `await Bun.write(${JSON.stringify(marker)}, "executed");`,
  );
  writeFileSync(
    join(f.repo, ".env"),
    "GH_REPO=wrong/repository\nJIG__GC__KINDS=[tool-state]\n",
  );
  // A compiled harness reads no settings file from its working directory; from a
  // checkout the run pins the trusted one, and stays in this process.
  const result = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      `--config=${resolve(import.meta.dir, "../../../../plugin/runtime/bunfig.toml")}`,
      script,
      "gc",
      "--collect",
      "--repo",
      f.repo,
      "--json",
    ],
    {
      cwd: f.repo,
      env: { ...f.env, JIG_GC_HEAVY_LOCK: "held" },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30000,
    },
  );
  expectSpawnExit(result, 0);
  expect(existsSync(marker)).toBe(false);
  expect(JSON.parse(result.stdout.toString()).kinds[0].name).toBe("scratch");
});

test("scope creation records the subprocess identity in every nested scope", () => {
  const f = setup();
  const source = `import { scopeTestTmpdir } from ${JSON.stringify(resolve(import.meta.dir, "../../../../lib/test-tmpdir.ts"))};
    import { readFileSync } from "node:fs"; import { join } from "node:path";
    const first = scopeTestTmpdir(); const second = scopeTestTmpdir();
    const records = [first, second].map((scope) => JSON.parse(readFileSync(join(scope.root, ".jig-scratch-owner.json"), "utf8")));
    console.log(JSON.stringify({ records, pid: process.pid })); second.release(); first.release();`;
  const result = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      `--config=${resolve(import.meta.dir, "../../../../plugin/runtime/bunfig.toml")}`,
      "-e",
      source,
    ],
    { cwd: f.repo, env: f.env, stdout: "pipe", stderr: "pipe", timeout: 30000 },
  );
  expectSpawnExit(result, 0);
  const value = JSON.parse(result.stdout.toString());
  expect(value.records).toHaveLength(2);
  for (const record of value.records)
    expect(record).toMatchObject({
      version: 1,
      pid: value.pid,
      start: expect.any(String),
    });
});

test("tool-state delegates to the native reaper in report mode", () => {
  const f = setup();
  writeFileSync(
    join(f.repo, ".config/jig.yaml"),
    "gc: {kinds: [tool-state]}\n",
  );
  const result = run(f, ["--repo", f.repo, "--kind", "tool-state", "--json"]);
  expectSpawnExit(result, 0);
  const receipt = JSON.parse(result.stdout.toString());
  expect(receipt.resources).toHaveLength(1);
  expect(receipt.resources[0].kind).toBe("tool-state");
  expect(receipt.resources[0].outcome).toBe("refused");
  expect(receipt.resources[0].details.retire).toEqual([]);
});

test("worktree reports detect untracked content even when Git hides it by default", () => {
  const f = setup();
  const tree = join(f.root, "worktrees", "topic");
  f.command(["git", "worktree", "add", "-b", "topic", tree]);
  f.command(["git", "config", "status.showUntrackedFiles", "no"]);
  writeFileSync(join(tree, "personal-note.txt"), "keep");
  writeFileSync(
    join(f.repo, ".config/jig.yaml"),
    dump({
      gc: { kinds: ["worktrees"], worktree_roots: [join(f.root, "worktrees")] },
    }),
  );
  const result = run(f, ["--repo", f.repo, "--kind", "worktrees", "--json"]);
  expectSpawnExit(result, 0);
  const receipt = JSON.parse(result.stdout.toString());
  expect(receipt.resources[0]).toMatchObject({
    resource: realpathSync.native(tree),
    outcome: "refused",
    reason: "uncommitted or untracked changes",
  });
  expect(existsSync(join(tree, "personal-note.txt"))).toBe(true);
});

test("worktree index flags cannot hide edits from the report", () => {
  const f = setup();
  const tree = join(f.root, "worktrees", "topic");
  f.command(["git", "worktree", "add", "-b", "topic", tree]);
  f.command([
    "git",
    "-C",
    tree,
    "update-index",
    "--assume-unchanged",
    ".config/jig.yaml",
  ]);
  writeFileSync(join(tree, ".config/jig.yaml"), "personal: changes\n");
  writeFileSync(
    join(f.repo, ".config/jig.yaml"),
    dump({
      gc: { kinds: ["worktrees"], worktree_roots: [join(f.root, "worktrees")] },
    }),
  );
  const result = run(f, ["--repo", f.repo, "--kind", "worktrees", "--json"]);
  expectSpawnExit(result, 0);
  expect(JSON.parse(result.stdout.toString()).resources[0]).toMatchObject({
    outcome: "refused",
    reason: "index flags hide possible changes from git status",
  });
});
test("collecting receipts alone never fetches a registered repository", () => {
  const f = setup();
  writeFileSync(
    f.homeFile,
    dump({
      gc: {
        repositories: f.machine.repositories.map((entry) => ({
          ...entry,
          remote_url: join(f.root, "missing.git"),
        })),
        receipts: true,
      },
    }),
  );
  const result = run(f, ["--collect", "--kind", "receipts", "--json"]);
  expectSpawnExit(result, 0);
  const receipt = JSON.parse(result.stdout.toString()) as Receipt;
  expect(receipt.kinds.map((kind) => kind.name)).toEqual(["receipts"]);
});
