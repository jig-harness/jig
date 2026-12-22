// Scope: the last captured release's plugin, archived from its tag outside
// this checkout, and its `jig` run as it ran then: what the parity suites
// compare the harness with.
import { expect } from "bun:test";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  loadReleases,
  type ReleaseRecord,
} from "../../design/hub-parity/baseline.ts";
import { git } from "../../plugin/artifact.ts";
import type { Ran } from "./suite.ts";

const ROOT = resolve(import.meta.dir, "..", "..", "..");

export interface FrozenPlugin {
  readonly record: ReleaseRecord;
  /** What the frozen `jig` prints for `args`, run from `cwd`. */
  readonly run: (
    args: readonly string[],
    cwd: string,
    env: Record<string, string>,
  ) => Ran;
}

/** Archives the last captured release's plugin into `scratch`. */
export function archiveFrozenPlugin(scratch: string): FrozenPlugin {
  const { records, problems } = loadReleases(
    join(ROOT, "design", "hub-parity"),
  );
  expect(problems).toEqual([]);
  const record = records.at(-1);
  if (record === undefined) throw new Error("no release was captured");
  const commit = git(ROOT, [
    "rev-parse",
    "--verify",
    `${record.tag}^{commit}`,
  ]).trim();
  expect(commit).toBe(record.commit);
  const frozen = join(scratch, "frozen");
  mkdirSync(frozen);
  expectSpawnExit(
    Bun.spawnSync(
      [
        "sh",
        "-c",
        `git archive ${commit} plugin | tar -x -C "$1"`,
        "sh",
        frozen,
      ],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    ),
    0,
    "archiving the captured release",
  );
  return {
    record,
    run: (args, cwd, env) => {
      const child = Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          `--config=${join(frozen, "plugin", "gc", "bunfig.toml")}`,
          join(frozen, "plugin", "jig.ts"),
          ...args,
        ],
        { cwd, env, stdout: "pipe", stderr: "pipe", timeout: 120_000 },
      );
      return {
        exitCode: child.exitCode ?? -1,
        stdout: child.stdout.toString(),
        stderr: child.stderr.toString(),
      };
    },
  };
}
