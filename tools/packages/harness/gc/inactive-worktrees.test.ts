import { expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../../lib/test-helpers/windows-skip.ts";
import { dump } from "../../../../plugin/shared/yaml.ts";
import { gc, idle, line, setup } from "./orca-fixture.ts";

test.skipIf(
  skipsOnWindows(
    "git-bash",
    "the fixture uses a shell script as Git's SSH transport",
  ),
)(
  "only an installed opt-in collects an idle worktree from a retired manager",
  () => {
    const f = setup();
    try {
      // The active manager's registry does not hold this checkout.
      f.writeState({ worktrees: [] });
      const [installed] = f.machine.repositories;
      if (installed === undefined)
        throw new Error("Missing fixture installation");
      const declaration = {
        ...installed.bounds,
        inactive_worktree_roots: [dirname(f.tree)],
      };
      const collect = () => gc(f, ["--collect", "--json"]);

      idle(f);
      expect(line(collect()).outcome).toBe("refused");

      writeFileSync(
        join(f.repo, ".config/jig.yaml"),
        dump({ gc: declaration }),
      );
      f.command(["git", "add", ".config/jig.yaml"]);
      f.command(["git", "commit", "-m", "Set inactive roots"]);
      f.command(["git", "push", "origin", "main"]);
      const widened = collect();
      expectSpawnExit(widened, 0);
      expect(widened.stdout.toString()).toContain(
        "base declaration exceeds installed bounds",
      );
      expect(existsSync(f.tree)).toBe(true);

      writeFileSync(
        join(f.root, "home", ".jig", "jig.yaml"),
        dump({
          gc: {
            ...f.machine,
            repositories: [{ ...installed, bounds: declaration }],
          },
        }),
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
        proof: expect.stringContaining("pull request merged"),
      });
      expect(existsSync(f.tree)).toBe(false);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  },
  60_000,
);
