import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { dump } from "../../shared/yaml.ts";

const JIG = resolve(import.meta.dir, "../../jig.ts");

/** An isolated machine and repository for a previewed `jig gc install` run. */
export interface GcInstallFixture {
  root: string;
  home: string;
  repo: string;
  preview(args: string[]): string;
  dispose(): void;
}

/** Set up a machine configuration and repository without changing its scheduler. */
export function gcInstallFixture(
  prefix: string,
  config: Record<string, unknown>,
): GcInstallFixture {
  const root = mkdtempSync(join(tmpdir(), `${prefix}-`));
  const home = join(root, "home");
  const repo = join(root, "repo");
  mkdirSync(join(home, ".jig"), { recursive: true });
  mkdirSync(repo);
  expectSpawnExit(Bun.spawnSync(["git", "init", "-q", repo]), 0);
  writeFileSync(join(home, ".jig", "jig.yaml"), dump(config));

  return {
    root,
    home,
    repo,
    preview(args: string[]): string {
      const done = Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          `--config=${join(dirname(JIG), "gc", "bunfig.toml")}`,
          JIG,
          "gc",
          "install",
          "--repo",
          repo,
          "--uninstall",
          ...args,
        ],
        {
          cwd: repo,
          env: {
            PATH: process.env.PATH,
            HOME: home,
            USERPROFILE: home,
            JIG_HOME: join(home, ".jig"),
            RESOURCE_LOCK_BYPASS: "1",
          },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 30000,
        },
      );
      expectSpawnExit(done, 0);
      return done.stdout.toString();
    },
    dispose(): void {
      rmSync(root, { recursive: true, force: true });
    },
  };
}
