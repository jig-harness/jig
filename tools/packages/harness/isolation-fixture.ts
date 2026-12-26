// The isolation of a real worktree for the suites that look into one: built
// as the harness builds it, for a repository of the suite's own.
import { strict as assert } from "node:assert";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestPostgres } from "../../../packages/protocol/src/contract/entry.ts";
import { gitDirs } from "../../../packages/harness/src/checkout.ts";
import {
  type Isolation,
  isolate,
} from "../../../packages/harness/src/isolation.ts";
import type { ToolId } from "../../../packages/harness/src/tools.ts";
import { git } from "./git-fixture.ts";
import { type Home, homeEnv, runProgram, type Suite } from "./suite.ts";

export const SECRET = "secret-of-the-person";

export const write = (path: string, text: string): string => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text, { mode: 0o600 });
  return path;
};

/** The isolation of a real worktree, built as the harness builds it. */
export async function builtIn(
  { suite, installed }: { readonly suite: Suite; readonly installed: Home },
  workspace: string,
  env: Record<string, string> = {},
  id: ToolId = "claude-code",
  testPostgres?: TestPostgres,
): Promise<{ isolation: Isolation; env: Record<string, string> }> {
  const dirs = gitDirs(workspace);
  assert(dirs.ok, dirs.ok ? "" : dirs.reason);
  const outputDir = join(suite.scratch, "out", crypto.randomUUID());
  mkdirSync(outputDir, { recursive: true });
  const snapshot = write(join(outputDir, "..", "snapshot.json"), "{}");
  const record = installed.record();
  const tool = record.tools.find((one) => one.id === id);
  assert(tool, `${id} is not installed`);
  const from = { ...homeEnv(suite, installed.home), ...env };
  const isolation = await isolate(
    {
      workspace,
      outputDir,
      tool,
      targets: { threads: [], findings: [] },
      snapshot: {} as never,
      ...(testPostgres ? { testPostgres } : {}),
    },
    snapshot,
    {
      ...dirs.value,
      commit: git(workspace, ["rev-parse", "HEAD"]),
      ref: git(workspace, ["symbolic-ref", "HEAD"]),
    },
    record,
    from,
    join(realpathSync(suite.scratch), `jig-agent-${crypto.randomUUID()}`),
    Temporal.Now.instant().epochMilliseconds + 60_000,
  );
  assert(isolation.ok, isolation.ok ? "" : isolation.reason);
  return { isolation: isolation.value, env: { ...isolation.value.env } };
}

/** A repository with one commit and a secret in its configuration, and a linked worktree of it. */
export function repositoryIn(
  suite: Suite,
  name: string,
): { main: string; linked: string } {
  const main = join(suite.scratch, "repositories", name);
  mkdirSync(main, { recursive: true });
  git(main, ["init", "-q", "-b", "main"]);
  git(main, ["config", "user.name", SECRET]);
  git(main, ["config", "user.email", "a@b.example"]);
  writeFileSync(join(main, "a.txt"), "one\n");
  git(main, ["add", "."]);
  git(main, ["commit", "-q", "-m", "first"]);
  const linked = join(suite.scratch, "linked", name);
  git(main, ["worktree", "add", "-q", "-b", "jig/one", linked]);
  return { main, linked: realpathSync(linked) };
}

/** Runs `command` with exactly `env`. */
export const run = (
  command: { program: string; args: readonly string[] },
  env: Record<string, string>,
) => {
  // The test runner marks what it starts with variables of its own.
  const exact = Object.entries(env).map(([name, value]) => `${name}=${value}`);
  const args = ["-i", ...exact, command.program, ...command.args];
  // The way to the model is served by this process, so it may not block.
  return runProgram("/usr/bin/env", args, { cwd: "/", env: {} });
};
