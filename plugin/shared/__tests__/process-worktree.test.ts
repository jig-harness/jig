import { afterAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  expectSpawnExit,
  expectSpawnExited,
} from "../../../lib/test-helpers/expect-spawn-exit.ts";

import { openProcessWorktree } from "../process-worktree.ts";
import { fakeContext } from "./fake-context.ts";
import { ok } from "../outcome.ts";

test("an invalid launch is refused before any command or publication", async () => {
  let published = false;
  const result = await openProcessWorktree(
    {
      host: fakeContext({}),
      runHook: () => {
        expect.unreachable("an invalid launch must not run a create hook");
      },
    },
    { repository: resolve("/repo"), branch: "topic", launch: "../invalid" },
    () => {
      published = true;
      return ok(undefined);
    },
  );
  expect(result).toMatchObject({
    ok: false,
    failure: { code: "invalid-launch" },
  });
  expect(published).toBe(false);
});

test("process owner publication serializes openers from different working directories", async () => {
  const root = mkdtempSync(join(tmpdir(), "process-worktree-lock-"));
  roots.push(root);
  const repository = join(root, "repo");
  const linked = join(root, "linked");
  const ready = join(root, "ready");
  const release = join(root, "release");
  mkdirSync(repository);
  expectSpawnExit(Bun.spawnSync(["git", "-C", repository, "init"]), 0);
  expectSpawnExit(
    Bun.spawnSync([
      "git",
      "-C",
      repository,
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "initial",
    ]),
    0,
  );
  expectSpawnExit(
    Bun.spawnSync([
      "git",
      "-C",
      repository,
      "worktree",
      "add",
      "--detach",
      linked,
    ]),
    0,
  );
  const owner = resolve(import.meta.dir, "..", "process-worktree-owner.ts");
  const runner = resolve(import.meta.dir, "..", "orca-workspace", "runner.ts");
  const holder = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `import { writeFileSync, existsSync } from "node:fs";
       import { withProcessOwnerLock } from ${JSON.stringify(owner)};
       import { localContext } from ${JSON.stringify(runner)};
       const result = await withProcessOwnerLock(localContext(), ${JSON.stringify(repository)}, async () => {
         writeFileSync(${JSON.stringify(ready)}, "ready");
         while (!existsSync(${JSON.stringify(release)})) await Bun.sleep(10);
       });
       if (result === null) process.exit(1);`,
    ],
    { cwd: repository, stdout: "pipe", stderr: "pipe" },
  );
  const deadline = Date.now() + 5_000;
  while (!existsSync(ready) && Date.now() < deadline) Bun.sleepSync(10);
  expect(existsSync(ready)).toBe(true);
  const contender = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `import { withProcessOwnerLock } from ${JSON.stringify(owner)};
       import { localContext } from ${JSON.stringify(runner)};
       const result = await withProcessOwnerLock(localContext(), ${JSON.stringify(repository)}, async () => undefined, 0);
       process.exit(result === null ? 0 : 1);`,
    ],
    { cwd: linked, stdout: "pipe", stderr: "pipe" },
  );
  writeFileSync(release, "release");
  expectSpawnExit(contender, 0);
  await expectSpawnExited(holder, 0);
});

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

test("plain worktrees keep branch identity, upstream and shared admission through publication", () => {
  const root = mkdtempSync(join(tmpdir(), "process-worktree-"));
  roots.push(root);
  const config = join(root, "bunfig.toml");
  writeFileSync(config, "");
  const shared = resolve(import.meta.dir, "..");
  const program = `
    import { mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
    import { join } from "node:path";
    import { openProcessWorktree } from ${JSON.stringify(join(shared, "process-worktree.ts"))};
    import { localContext } from ${JSON.stringify(join(shared, "orca-workspace/runner.ts"))};
    import { boundedHook } from ${JSON.stringify(join(shared, "orca-workspace/port.ts"))};
    import { exclusiveGcLock } from ${JSON.stringify(join(shared, "gc-lock.ts"))};
    import { failed, ok } from ${JSON.stringify(join(shared, "outcome.ts"))};
    import { readWorktreeOwner, writeWorktreeOwner, processWorktreeRoot, withProcessOwnerLock } from ${JSON.stringify(join(shared, "process-worktree-owner.ts"))};
    const root = ${JSON.stringify(root)};
    const repo = join(root, "repo"), remote = join(root, "remote.git");
    mkdirSync(repo);
    const ctx = localContext(() => {});
    const run = (...args) => { const done = ctx.run(args); if (done.status !== 0) throw Error(done.stderr); return done.stdout.trim(); };
    run("git", "init", "--bare", remote);
    run("git", "-C", repo, "init", "--initial-branch=main");
    run("git", "-C", repo, "config", "user.email", "test@example.invalid");
    run("git", "-C", repo, "config", "user.name", "Test");
    writeFileSync(join(repo, "tracked"), "content");
    run("git", "-C", repo, "add", "."); run("git", "-C", repo, "commit", "-m", "initial");
    run("git", "-C", repo, "remote", "add", "origin", remote);
    run("git", "-C", repo, "push", "origin", "main");
    run("git", "-C", repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    run("git", "-C", repo, "branch", "topic"); run("git", "-C", repo, "push", "origin", "topic"); run("git", "-C", repo, "branch", "-D", "topic");
    const { holdHead } = await import(${JSON.stringify(resolve(shared, "../gc/kinds/worktree-head-hold.ts"))});
    const collision = async (branch, kind) => {
      const digest = new Bun.CryptoHasher("sha256").update(branch).digest("hex").slice(0, 12);
      const path = join(processWorktreeRoot(repo), branch + "-" + digest);
      run("git", "-C", repo, "worktree", "add", "--detach", path, "main");
      if (kind === "dirty") writeFileSync(join(path, "untracked"), "keep");
      if (kind === "unmerged")
        run("git", "-C", path, "commit", "--allow-empty", "-m", "unmerged");
      const old = run("git", "-C", path, "rev-parse", "HEAD");
      const result = await openProcessWorktree(
        { host: ctx, runHook: boundedHook, drivers: () => kind === "held" ? ["a live lease holds it"] : kind === "unknown" ? { unreadable: "lease database unavailable" } : [] },
        {
          repository: repo, branch, launch: "20261114T234948Z-470fe362", createHook: false,
          protectCollision: async (target, checkedOut, admin) => {
            let refused = false;
            try { await exclusiveGcLock("worktrees", async () => {}); } catch { refused = true; }
            if (!refused) throw Error("collection entered during collision pruning");
            if (await withProcessOwnerLock(ctx, repo, async () => true, 0) !== null)
              throw Error("another publication entered during collision pruning");
            return holdHead(target, { name: checkedOut ?? "HEAD", head: old, admin });
          },
        },
        () => ok(undefined),
      );
      if (kind === "clean") {
        if (!result.ok || result.value.worktree.path !== path)
          throw Error("clean collision did not open: " + JSON.stringify(result));
        if (run("git", "-C", path, "symbolic-ref", "--short", "HEAD") !== branch)
          throw Error("replacement did not check out the requested branch");
      } else {
        const reason = { dirty: "uncommitted", unmerged: "ancestor", held: "live lease", unknown: "lease database unavailable" }[kind];
        if (result.ok || result.failure.code !== "worktree-collision" ||
            !result.failure.reason.includes(path) || !result.failure.reason.includes(reason))
          throw Error("collision did not explain refusal: " + JSON.stringify(result));
        if (run("git", "-C", path, "rev-parse", "HEAD") !== old)
          throw Error("collision changed HEAD");
        if (kind === "dirty" && readFileSync(join(path, "untracked"), "utf8") !== "keep")
          throw Error("collision lost untracked work");
      }
    };
    for (const kind of ["dirty", "unmerged", "held", "unknown", "clean"])
      await collision("collision-" + kind, kind);
    const port = { host: ctx, runHook: boundedHook };
    let bound = null;
    const recovery = {
      repository: repo, branch: "replacement", launch: "20261114T234947Z-470fe362", createHook: false,
      onAttached: (path, old) => { if (!old) bound = path; return ok(undefined); },
      recoverUnowned: (path) => ok(bound === path),
    };
    const pending = await openProcessWorktree(port, { ...recovery, reserve: () => failed("reservation", "fixture") }, () => ok(undefined));
    if (pending.ok || !bound) throw Error("the reservation failed before binding the replacement");
    const refused = await openProcessWorktree(port, { ...recovery, recoverUnowned: () => ok(false) }, () => ok(undefined));
    if (refused.ok) throw Error("a different request adopted a missing owner");
    const resumed = await openProcessWorktree(port, recovery, () => ok(undefined));
    if (!resumed.ok || !resumed.value.reattached || resumed.value.worktree.path !== bound)
      throw Error("the original request could not retry its failed reservation: " + JSON.stringify(resumed));
    const seen = [];
    const publish = async (tree) => {
      const admin = run("git", "-C", tree.path, "rev-parse", "--git-dir");
      if (!readWorktreeOwner(admin).value) throw Error("owner not published");
      let refused = false;
      try { await exclusiveGcLock("worktrees", async () => {}); } catch { refused = true; }
      if (!refused) throw Error("collection entered during publication");
      seen.push(tree.path); return ok(undefined);
    };
    for (const launch of ["20261114T234948Z-470fe362", "20261114T234949Z-470fe362"]) {
      const answer = await openProcessWorktree(port, { repository: repo, branch: "topic", launch, createHook: false }, publish);
      if (!answer.ok) throw Error(answer.failure.reason);
      if (run("git", "-C", answer.value.worktree.path, "symbolic-ref", "--short", "HEAD") !== "topic") throw Error("detached branch");
      if (run("git", "-C", answer.value.worktree.path, "rev-parse", "--abbrev-ref", "@{upstream}") !== "origin/topic") throw Error("wrong upstream");
    }
    if (seen[0] !== seen[1]) throw Error("duplicate worktree");
    const admin = run("git", "-C", seen[0], "rev-parse", "--git-dir");
    const published = readWorktreeOwner(admin).value;
    if (published.pending.join() !== published.launches.join() || published.pending.length !== 2)
      throw Error("published launches were not pending: " + JSON.stringify(published));
    writeWorktreeOwner(admin, { version: 1, runtime: "process", repository: published.repository, branch: published.branch, launches: published.launches, processes: [] });
    const legacy = await openProcessWorktree(port, { repository: repo, branch: "topic", launch: "20261114T234951Z-470fe362", createHook: false }, () => ok(undefined));
    if (!legacy.ok) throw Error("legacy owner did not open: " + JSON.stringify(legacy));
    const legacyOwner = readWorktreeOwner(admin).value;
    if (legacyOwner.pending !== undefined || !legacyOwner.launches.includes("20261114T234951Z-470fe362"))
      throw Error("legacy pending uncertainty was replaced: " + JSON.stringify(legacyOwner));
    const ownerPath = join(admin, "jig-process-owner.json");
    rmSync(ownerPath); mkdirSync(ownerPath);
    const unreadable = await openProcessWorktree(port, { repository: repo, branch: "topic", launch: "20261114T234950Z-470fe362", createHook: false }, publish);
    if (unreadable.ok || unreadable.failure.cause?.cause?.cause?.code !== "owner-unreadable") throw Error("read failure cause lost");
    rmSync(ownerPath, { recursive: true });
    const writePort = { ...port, host: { ...ctx, run: (argv, options) => argv.at(-1) === "--absolute-git-dir" ? { status: 0, stdout: join(root, "absent", "admin"), stderr: "" } : ctx.run(argv, options) } };
    const unwritable = await openProcessWorktree(writePort, { repository: repo, branch: "failure", launch: "20261114T234951Z-470fe362", createHook: false }, publish);
    if (unwritable.ok || unwritable.failure.cause?.cause?.code !== "ENOENT") throw Error("write failure cause lost");

    await exclusiveGcLock("worktrees", async () => {});
    console.log(JSON.stringify(seen));
  `;
  const child = Bun.spawnSync(
    [process.execPath, "--no-env-file", `--config=${config}`, "-e", program],
    {
      env: {
        ...process.env,
        HOME: join(root, "home"),
        USERPROFILE: join(root, "home"),
        JIG_HOME: join(root, "jig"),
        JIG_USER_LAYER: "off",
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    },
  );
  expectSpawnExit(child, 0);
  expect(JSON.parse(child.stdout.toString())).toHaveLength(2);
}, 60_000);
