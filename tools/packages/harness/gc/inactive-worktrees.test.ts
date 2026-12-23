import { expect, test } from "bun:test";
import { existsSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../../lib/test-helpers/windows-skip.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import { dump } from "../../../../plugin/shared/yaml.ts";
import { gc, idle, line, setup } from "./orca-fixture.ts";

const posixOnly = skipsOnWindows(
  "git-bash",
  "the fixture uses a shell script as Git's SSH transport",
);
const homeConfig = (f: ReturnType<typeof setup>) =>
  join(f.root, "home", ".jig", "jig.yaml");

function declareInactive(f: ReturnType<typeof setup>) {
  const [installed] = f.machine.repositories;
  if (installed === undefined) throw new Error("Missing fixture installation");
  const declaration = {
    ...installed.bounds,
    inactive_worktree_roots: [dirname(f.tree)],
  };
  writeFileSync(join(f.repo, ".config/jig.yaml"), dump({ gc: declaration }));
  f.command(["git", "add", ".config/jig.yaml"]);
  f.command(["git", "commit", "-m", "Set inactive roots"]);
  f.command(["git", "push", "origin", "main"]);
  return [{ ...installed, bounds: declaration }];
}

test.skipIf(posixOnly).each([
  ["merged", "pull request merged"],
  ["absent", "holds no commit the base lacks"],
])(
  "only an installed opt-in collects an idle worktree from a retired manager (%s PR)",
  (request, proof) => {
    const f = setup();
    try {
      // The active manager's registry does not hold this checkout.
      f.writeState({ worktrees: [] });
      if (request === "absent")
        writeFakeProgram(join(f.root, "bin", "gh"), "#!/bin/sh\necho '[]'\n");
      const collect = () => gc(f, ["--collect", "--json"]);

      idle(f);
      expect(line(collect()).outcome).toBe(
        request === "absent" ? "finding" : "refused",
      );

      const repositories = declareInactive(f);
      const widened = collect();
      expectSpawnExit(widened, 0);
      expect(widened.stdout.toString()).toContain(
        "base declaration exceeds installed bounds",
      );
      expect(existsSync(f.tree)).toBe(true);

      writeFileSync(
        homeConfig(f),
        dump({ gc: { ...f.machine, repositories } }),
      );
      const dirty = join(f.tree, "untracked.txt");
      writeFileSync(dirty, "local work");
      expect(line(collect())).toMatchObject({
        outcome: "refused",
        reason: "uncommitted or untracked changes",
      });
      expect(existsSync(dirty)).toBe(true);
      rmSync(dirty);
      idle(f);
      expect(line(collect())).toMatchObject({
        resource: f.tree,
        outcome: "collected",
        proof: expect.stringContaining(proof),
      });
      expect(existsSync(f.tree)).toBe(false);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  },
  60_000,
);

test.skipIf(posixOnly).each(["symlink", "symlink with parent traversal"])(
  "keeps an inactive worktree when an aliased Orca removal is outstanding after Orca is disabled (%s)",
  (kind) => {
    const f = setup();
    try {
      const alias = join(f.root, "alias");
      const throughParent = kind === "symlink with parent traversal";
      symlinkSync(throughParent ? f.tree : dirname(f.tree), alias, "junction");
      // Preserve the dot-dot so the filesystem resolves the link before it.
      const claimedPath = throughParent
        ? `${alias}/../${basename(f.tree)}`
        : join(alias, basename(f.tree));
      const guard = resolve(
        import.meta.dir,
        "../../../../packages/harness/src/shared/orca-guard.ts",
      );
      const submitted = Bun.spawnSync(
        [
          process.execPath,
          "-e",
          `import { admit } from ${JSON.stringify(guard)};
          const [path, repo, root] = process.argv.slice(1);
          const admission = admit(path, repo, root);
          if (!admission.ok || !admission.value.submit().ok) process.exit(1);`,
          claimedPath,
          f.repo,
          f.guard,
        ],
        { env: f.env, timeout: 30_000, stdout: "pipe", stderr: "pipe" },
      );
      expectSpawnExit(submitted, 0);
      const collect = () => gc(f, ["--collect", "--json"]);
      idle(f);

      writeFileSync(
        homeConfig(f),
        dump({ gc: { repositories: declareInactive(f) } }),
      );
      expect(line(collect())).toMatchObject({
        resource: f.tree,
        outcome: "refused",
        reason: expect.stringContaining("an Orca removal claim still stands"),
      });
      expect(existsSync(f.tree)).toBe(true);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  },
  60_000,
);
