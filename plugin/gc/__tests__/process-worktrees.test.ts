import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

test.skipIf(
  skipsOnWindows(
    "git-bash",
    "the fixture remote and remove hook use shell scripts",
  ),
)(
  "process trees need ended launches and dead identities, rechecked after the remove hook",
  () => {
    const root = mkdtempSync(join(tmpdir(), "gc-process-"));
    roots.push(root);
    const config = join(root, "bunfig.toml");
    writeFileSync(config, "");
    const plugin = resolve(import.meta.dir, "../..");
    const program = `
    import { mkdirSync, writeFileSync, chmodSync, rmSync, existsSync } from "node:fs";
    import { join } from "node:path";
    import { setupWorktreeFixture } from ${JSON.stringify(join(plugin, "gc/__tests__/worktree-fixture.ts"))};
    import { worktreesKind } from ${JSON.stringify(join(plugin, "gc/kinds/worktrees.ts"))};
    import { processWorktreeRoot, writeWorktreeOwner } from ${JSON.stringify(join(plugin, "shared/process-worktree-owner.ts"))};
    import { stateDb } from ${JSON.stringify(join(plugin, "dispatch/lib/state.ts"))};
    import { ownIdentity } from ${JSON.stringify(join(plugin, "shared/liveness.ts"))};
    const root = ${JSON.stringify(root)};
    const f = setupWorktreeFixture(root);
    const { repo, command } = f;
    const flag = join(root, "damage-owner");
    mkdirSync(join(repo, ".config/worktree-hooks"), { recursive: true });
    const hook = join(repo, ".config/worktree-hooks/remove");
    writeFileSync(hook, '#!/bin/sh\\nif [ -f ' + JSON.stringify(flag) + ' ]; then printf malformed > "$(git rev-parse --git-dir)/jig-process-owner.json"; fi\\n'); chmodSync(hook, 0o755);
    writeFileSync(join(repo, ".gitignore"), ".context/\\n");
    command(["git", "add", "."]); command(["git", "commit", "-m", "initial"]);
    command(["git", "remote", "add", "origin", "fakeforge:acme/app.git"]); command(["git", "push", "origin", "main"]);
    command(["git", "fetch", "origin"]);
    command(["git", "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    const tree = join(processWorktreeRoot(repo), "topic");
    command(["git", "worktree", "add", "-b", "topic", tree]);
    const admin = command(["git", "-C", tree, "rev-parse", "--git-dir"]);
    writeFileSync(join(f.bin, "gh"), '#!/bin/sh\\necho "[]"\\n'); chmodSync(join(f.bin, "gh"), 0o755);
    writeFileSync(join(f.bin, "lsof"), '#!/bin/sh\\nexit 1\\n'); chmodSync(join(f.bin, "lsof"), 0o755);
    const id = "20261114T234948Z-470fe362";
    const owner = { version: 1, runtime: "process", repository: repo, branch: "topic", launches: [id], processes: [] };
    const record = { version: 1, runtime: "process", id, token: "token", action: "pickup", repo: "acme/app", repoPath: repo, item: "#1", pr: null, account: "account", vendor: "codex", configDir: root, wallBackoffMs: 1000, replaces: null, facts: "", createdAt: "2026-11-14T23:49:48.000Z", workspace: { id: tree, path: tree }, attempts: [] };
    const db = stateDb();
    const identity = ownIdentity();
    const dead = { ...identity, pid: 2147483647, start: "absent" };
    const claim = { ...dead, claimedAt: record.createdAt };
    const exit = { at: record.createdAt, code: 0, signal: null };
    db.query("INSERT INTO launches (id, repo, action, item, created_at, record, claim, exit) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(id, record.repo, "pickup", "#1", record.createdAt, JSON.stringify(record), JSON.stringify(claim), JSON.stringify(exit));
    writeWorktreeOwner(admin, owner);
    const tip = command(["git", "rev-parse", "HEAD"]);
    const orca = join(f.bin, "orca");
    const orcaList = { ok: true, result: { truncated: false, hostScope: { hostIds: ["local"], omittedHostIds: [] }, worktrees: [{ id: "external", path: tree }] } };
    writeFileSync(orca, '#!/bin/sh\\necho ' + JSON.stringify(JSON.stringify(orcaList)) + '\\n'); chmodSync(orca, 0o755);
    const overlap = worktreesKind(repo, [], "base @ " + tip, 0, { remote: "origin", base: "main" }, orca);
    rmSync(join(admin, "jig-process-owner.json"));
    db.query("UPDATE launches SET exit = NULL, claim = ? WHERE id = ?").run(JSON.stringify({ ...identity, claimedAt: record.createdAt }), id);
    const missingOwnerInventory = await overlap.inventory();
    if (!missingOwnerInventory.ok || missingOwnerInventory.value[0].details.runtime !== "process") throw Error("missing owner let Orca overwrite process root ownership");
    const missingOwnerTree = missingOwnerInventory.value[0];
    const missingOwnerProof = await overlap.prove(missingOwnerTree);
    if (missingOwnerProof.state !== "unverified") throw Error("missing owner was not kept");
    const missingOwnerCollect = await overlap.collect(missingOwnerTree);
    if (missingOwnerCollect.outcome !== "failed" || !existsSync(tree)) throw Error("missing owner reached Orca collection");
    const processOnly = worktreesKind(repo, [], "base @ " + tip, 0, { remote: "origin", base: "main" });
    const processOnlyInventory = await processOnly.inventory();
    if (!processOnlyInventory.ok || processOnlyInventory.value[0].details.runtime !== "process") throw Error("process root without owner was not classified");
    const processOnlyProof = await processOnly.prove(processOnlyInventory.value[0]);
    if (processOnlyProof.state !== "unverified" || !processOnlyProof.reason.includes("owner record is missing")) throw Error("missing process owner did not fail proof");
    db.query("UPDATE launches SET exit = ?, claim = ? WHERE id = ?").run(JSON.stringify(exit), JSON.stringify(claim), id);
    writeWorktreeOwner(admin, owner);
    const overlapInventory = await overlap.inventory();
    if (!overlapInventory.ok || overlapInventory.value[0].details.runtime !== "process") throw Error("Orca overwrote process ownership");
    const overlapTree = overlapInventory.value[0];
    const refusedOverlap = async (evidence) => { const proof = await overlap.prove(overlapTree); if (proof.state !== "unverified" || !proof.reason.includes(evidence)) throw Error("a dual-listed tree was not kept for " + evidence + ": " + JSON.stringify(proof)); };
    await refusedOverlap("Orca's registry (orca worktree ps) lists no agents for it");
    const kind = worktreesKind(repo, [], "base @ " + tip, 0, { remote: "origin", base: "main" });
    const inventory = await kind.inventory(); if (!inventory.ok || inventory.value.length !== 1) throw Error("runs root not inventoried");
    const resource = inventory.value[0];
    if (resource.details.runtime !== "process") throw Error("not process runtime");
    const prove = async (state) => { const proof = await kind.prove(resource); if (proof.state !== state) throw Error(JSON.stringify(proof)); return proof; };
    await prove("dead");
    mkdirSync(join(tree, ".context", "batch"), { recursive: true });
    writeFileSync(join(tree, ".context", "threads.json"), "[]");
    writeFileSync(join(tree, ".context", "batch", "notes"), "working notes");
    const looseProof = await prove("dead");
    const setAside = looseProof.details?.setAside ?? [];
    if (!setAside.length || !setAside.every((part) => part.rule === "process-context" && part.path.startsWith(".context/"))) throw Error("loose context not attributed to process-context: " + JSON.stringify(looseProof));
    for (const name of ["unfiled", "facet-move", "scout-findings.md", "decide", "explain", "intent-chain", "red-team"]) {
      const kept = join(tree, ".context", name);
      mkdirSync(kept);
      writeFileSync(join(kept, "record"), "retained work");
      const proof = await prove("finding");
      if (!proof.reason.includes(".context/" + name)) throw Error(JSON.stringify(proof));
      rmSync(kept, { recursive: true });
    }
    db.query("UPDATE launches SET exit = NULL WHERE id = ?").run(id); await prove("unverified"); await refusedOverlap("launch");
    db.query("UPDATE launches SET exit = ?, claim = ? WHERE id = ?").run(JSON.stringify(exit), JSON.stringify({ ...identity, claimedAt: record.createdAt }), id); await prove("unverified"); await refusedOverlap("a recorded process is alive");
    const handoff = { ...claim, supervision: { supervisor: null, child: null } };
    const refusedBeforeStage = { ...exit, code: 3, beforeStage: true };
    const changeLaunch = db.query("UPDATE launches SET exit = ?, claim = ? WHERE id = ?");
    changeLaunch.run(JSON.stringify(exit), JSON.stringify(handoff), id);
    await prove("unverified");
    changeLaunch.run(JSON.stringify(refusedBeforeStage), JSON.stringify(handoff), id);
    await prove("dead");
    const supervisorStillRunning = { ...handoff, supervision: { supervisor: identity, child: null } };
    changeLaunch.run(JSON.stringify(refusedBeforeStage), JSON.stringify(supervisorStillRunning), id);
    await prove("unverified");
    changeLaunch.run(JSON.stringify(exit), JSON.stringify(claim), id);
    const extra = { ...record, id: "20261114T234949Z-470fe362" };
    db.query("INSERT INTO launches (id, repo, action, item, created_at, record) VALUES (?, ?, ?, ?, ?, ?)").run(extra.id, extra.repo, "pickup", "#1", record.createdAt, JSON.stringify(extra)); await prove("unverified");
    db.query("DELETE FROM launches WHERE id = ?").run(extra.id);
    writeFileSync(join(admin, "jig-process-owner.json"), "malformed"); await prove("unverified");
    writeWorktreeOwner(admin, owner); await prove("dead");
    writeFileSync(flag, "");
    const refused = await kind.exclusive(async () => { await prove("dead"); return kind.collect(resource); });
    if (refused.outcome !== "failed" || !existsSync(tree)) throw Error("owner change during hook was not refused: " + JSON.stringify(refused));
    rmSync(flag); writeWorktreeOwner(admin, owner);
    db.query("INSERT INTO process_worktree_completions (id, record, claim, exit) VALUES (?, ?, ?, ?)").run(id, JSON.stringify(record), JSON.stringify(claim), JSON.stringify(exit));
    db.query("DELETE FROM launches WHERE id = ?").run(id);
    await prove("dead");
    const collected = await kind.exclusive(async () => { await prove("dead"); return kind.collect(resource); });
    if (collected.outcome !== "collected" || existsSync(tree)) throw Error(JSON.stringify(collected));
    if (db.query("SELECT id FROM process_worktree_completions").all().length !== 0) throw Error("removed process worktree retained completion evidence");
    console.log("collected with final owner proof");
  `;
    const child = Bun.spawnSync(
      [process.execPath, "--no-env-file", `--config=${config}`, "-e", program],
      {
        env: {
          ...process.env,
          HOME: join(root, "home"),
          USERPROFILE: join(root, "home"),
          JIG_HOME: join(root, "home/.jig"),
          JIG_USER_LAYER: "off",
          JIG_OVERLAY: undefined,
          RESOURCE_LOCK_BYPASS: "1",
          PATH: `${join(root, "bin")}${delimiter}${process.env.PATH ?? ""}`,
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 60_000,
      },
    );
    expectSpawnExit(child, 0);
    expect(child.stdout.toString()).toContain(
      "collected with final owner proof",
    );
  },
  60_000,
);
