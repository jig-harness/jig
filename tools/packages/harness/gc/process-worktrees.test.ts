import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { skipsOnWindows } from "../../../../lib/test-helpers/windows-skip.ts";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { requireUnshimmedGit } from "../../../../lib/test-helpers/unshimmed-git.ts";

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
  "process trees need dead identities in their owner record, rechecked after the remove hook",
  () => {
    const root = mkdtempSync(join(tmpdir(), "gc-process-"));
    roots.push(root);
    const config = join(root, "bunfig.toml");
    writeFileSync(config, "");
    const plugin = resolve(import.meta.dir, "../../../../plugin");
    const harness = resolve(
      import.meta.dir,
      "../../../../packages/harness/src",
    );
    const program = `
    import { mkdirSync, writeFileSync, chmodSync, rmSync, existsSync, utimesSync } from "node:fs";
    import { join } from "node:path";
    import { setupWorktreeFixture } from ${JSON.stringify(join(import.meta.dir, "worktree-fixture.ts"))};
    import { worktreesKind } from ${JSON.stringify(join(harness, "gc/kinds/worktrees.ts"))};
    import { processWorktreeRoot } from ${JSON.stringify(join(harness, "shared/process-worktree-owner.ts"))};
    import { ownIdentity } from ${JSON.stringify(join(plugin, "shared/liveness.ts"))};
    const root = ${JSON.stringify(root)};
    const f = setupWorktreeFixture(root);
    const { repo, command, writeWorktreeOwner } = f;
    const flag = join(root, "damage-owner");
    mkdirSync(join(repo, ".config/worktree-hooks"), { recursive: true });
    const hook = join(repo, ".config/worktree-hooks/remove");
    writeFileSync(hook, '#!/bin/sh\\nif [ -f ' + JSON.stringify(flag) + ' ]; then printf malformed > "$(git rev-parse --git-dir)/jig-process-owner.json"; fi\\n'); chmodSync(hook, 0o755);
    writeFileSync(join(repo, ".gitignore"), ".context/\\n*.local\\n");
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
    const identity = ownIdentity();
    const dead = { ...identity, pid: 2147483647, start: "absent" };
    const owner = { version: 1, runtime: "process", repository: repo, branch: "topic", launches: [id], processes: [] };
    const writeAged = (value) => { writeWorktreeOwner(admin, value); const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000); utimesSync(join(admin, "jig-process-owner.json"), old, old); };
    writeAged(owner);
    const tip = command(["git", "rev-parse", "HEAD"]);
    const orca = join(f.bin, "orca");
    const orcaList = { ok: true, result: { truncated: false, hostScope: { hostIds: ["local"], omittedHostIds: [] }, worktrees: [{ id: "external", path: tree }] } };
    writeFileSync(orca, '#!/bin/sh\\necho ' + JSON.stringify(JSON.stringify(orcaList)) + '\\n'); chmodSync(orca, 0o755);
    const overlap = worktreesKind(repo, [], "base @ " + tip, 0, { remote: "origin", base: "main" }, orca);
    rmSync(join(admin, "jig-process-owner.json"));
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
    writeAged(owner);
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
    if (setAside.length !== 1 || setAside[0].rule !== "process-context" || setAside[0].path !== ".context/") throw Error("loose context not attributed to process-context: " + JSON.stringify(looseProof));
    for (const name of ["unfiled", "facet-move", "scout-findings.md", "decide", "explain", "intent-chain", "red-team"]) {
      const kept = join(tree, ".context", name);
      mkdirSync(kept);
      writeFileSync(join(kept, "record"), "retained work");
      const proof = await prove("finding");
      if (!proof.reason.includes(".context/" + name)) throw Error(JSON.stringify(proof));
      rmSync(kept, { recursive: true });
    }
    writeWorktreeOwner(admin, { ...owner, pending: [id] });
    const starting = await prove("unverified");
    if (!starting.reason.includes("is not recorded yet")) throw Error("a start with no recorded process was not kept: " + JSON.stringify(starting));
    writeAged({ ...owner, processes: [identity] }); await prove("unverified"); await refusedOverlap("a recorded process is alive");
    writeWorktreeOwner(admin, { ...owner, pending: [id], processes: [dead] });
    const reattached = await prove("unverified");
    if (!reattached.reason.includes("is not recorded yet")) throw Error("a fresh owner with dead identities was not kept: " + JSON.stringify(reattached));
    const gitShim = join(f.bin, "git");
    writeFileSync(gitShim, [
      "#!/bin/sh",
      'case " $* " in',
      '  *" ls-files --others "*) [ "$JIG_TEST_FAIL_LOCAL_GIT" != ignored ] || exit 1 ;;',
      '  *" ls-files -v "*) [ "$JIG_TEST_FAIL_LOCAL_GIT" != tracked ] || exit 1 ;;',
      "esac",
      'exec "$JIG_TEST_REAL_GIT" "$@"',
      "",
    ].join("\\n"), { mode: 0o755 });
    for (const [file, reason, failRead] of [
      ["uncommitted.txt", "uncommitted or untracked changes", "ignored"],
      ["notes.local", "ignored local content (notes.local)", "tracked"],
    ]) {
      const path = join(tree, file);
      writeFileSync(path, "local work");
      for (const unavailable of ["", failRead]) {
        process.env.JIG_TEST_FAIL_LOCAL_GIT = unavailable;
        const proof = await prove("unverified");
        if (!proof.reason.includes("is not recorded yet") || !proof.reason.includes(reason)) throw Error("the pending launch hid local work with failed read " + unavailable + ": " + JSON.stringify(proof));
      }
      rmSync(path);
    }
    rmSync(gitShim);
    writeWorktreeOwner(admin, { ...owner, pending: [], processes: [dead] });
    await prove("dead");
    writeAged({ ...owner, pending: [id], processes: [dead] }); await prove("dead");
    const next = "20261114T234949Z-470fe362";
    writeWorktreeOwner(admin, { ...owner, launches: [id, next], processes: [dead] });
    const legacyStart = await prove("unverified");
    if (!legacyStart.reason.includes("was written before launch pending tracking")) throw Error("a fresh legacy owner was not kept for the start grace naming its legacy record: " + JSON.stringify(legacyStart));
    writeWorktreeOwner(admin, { ...owner, launches: [id, next], processes: [dead, { ...dead, pid: 2147483646 }] });
    const legacyMany = await prove("unverified");
    if (!legacyMany.reason.includes("was written before launch pending tracking")) throw Error("a fresh legacy owner was not kept for the start grace naming its legacy record: " + JSON.stringify(legacyMany));
    writeAged({ ...owner, launches: [id, next], processes: [dead] }); await prove("dead");
    writeFileSync(join(admin, "jig-process-owner.json"), "malformed"); await prove("unverified");
    writeAged(owner); await prove("dead");
    writeFileSync(flag, "");
    const refused = await kind.exclusive(async () => { await prove("dead"); return kind.collect(resource); });
    if (refused.outcome !== "failed" || !existsSync(tree)) throw Error("owner change during hook was not refused: " + JSON.stringify(refused));
    rmSync(flag); writeAged(owner);
    await prove("dead");
    const collected = await kind.exclusive(async () => { await prove("dead"); return kind.collect(resource); });
    if (collected.outcome !== "collected" || existsSync(tree)) throw Error(JSON.stringify(collected));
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
          JIG_TEST_REAL_GIT: requireUnshimmedGit(),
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
