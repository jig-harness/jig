// Scope: how the host asks a repository's ops check: in a checkout of the base
// commit that it removes again, isolated from this host.
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  askOpsCheck,
  type OpsQuestion,
} from "../../packages/dispatcher/src/host/ops-check.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";

const scratch = mkdtempSync(join(tmpdir(), "jig-ops-check-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const REPO = "sample/widgets";
const COMPLETE = '{"complete": true, "evidence": "Run 5"}';
const OPS = `#!/bin/sh
test "$1" = "#7" && test ! -e "${scratch}/secret" && echo '${COMPLETE}'
`;

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(
    [
      ...[
        "git",
        "-c",
        "user.name=Owner",
        "-c",
        "user.email=owner@example.test",
      ],
      ...args,
    ],
    { cwd, stdout: "pipe", stderr: "pipe" },
  );
  expectSpawnExit(result, 0, `git ${args[0]}`);
  return result.stdout.toString().trim();
}

function host(name: string) {
  const clone = join(scratch, name);
  mkdirSync(clone);
  git(clone, "init", "--quiet");
  writeFileSync(join(clone, "ops.sh"), OPS, { mode: 0o755 });
  git(clone, "add", "--all");
  git(clone, "commit", "--quiet", "-m", "Base");
  writeFileSync(join(scratch, "secret"), "a token");
  const state = join(scratch, `${name}-state`);
  const question: OpsQuestion = {
    repo: REPO,
    baseSha: git(clone, "rev-parse", "HEAD"),
    command: ["./ops.sh"],
    key: "#7",
    leaseId: "lease",
    signal: new AbortController().signal,
  };
  const config = {
    git: "git",
    repositories: { [REPO]: clone },
    registries: {},
    state,
  };
  /** Nothing of a question stays on this host. */
  const isClean = () =>
    readdirSync(join(state, "ops-checks")).length === 0 &&
    git(clone, "worktree", "list").split("\n").length === 1;
  return { config, question, state, isClean };
}

test("the command runs in the base commit's files, which are gone afterwards", async () => {
  const { config, question, state, isClean } = host("asked");
  // What an earlier process of the same attempt left.
  mkdirSync(join(state, "ops-checks", "lease", "workspace"), {
    recursive: true,
  });
  const seen: string[] = [];
  const ask = askOpsCheck(config, async (_root, workspace, command) => {
    seen.push(readFileSync(join(workspace, "ops.sh"), "utf8"), ...command);
    return { code: 0, said: "", stdout: `${COMPLETE}\n`, isTooLong: false };
  });
  expect(await ask(question)).toEqual({
    status: "complete",
    evidence: "Run 5",
  });
  expect(seen).toEqual([OPS, "./ops.sh", "#7"]);
  expect(isClean()).toBe(true);
});

test("a check that cannot run gives no answer, and one that is stopped is asked again", async () => {
  const { config, question, isClean } = host("failing");
  const ended = { code: 2, said: "no ledger", stdout: "", isTooLong: false };
  expect(await askOpsCheck(config, async () => ended)(question)).toMatchObject({
    status: "unchecked",
    reason: expect.stringContaining("no ledger"),
  });
  const long = { ...ended, code: null, isTooLong: true };
  expect(await askOpsCheck(config, async () => long)(question)).toMatchObject({
    reason: expect.stringContaining("64 KiB"),
  });
  const missing = { ...question, baseSha: "0".repeat(40) };
  expect(await askOpsCheck(config)(missing)).toMatchObject({
    status: "unchecked",
  });
  expect(isClean()).toBe(true);
  const stop = new AbortController();
  const stopped = askOpsCheck(config, async () => {
    stop.abort();
    return ended;
  });
  await expect(stopped({ ...question, signal: stop.signal })).rejects.toThrow(
    "stopped",
  );
});

describe.skipIf(skipsIsolation("the ops check"))("in its isolation", () => {
  test("the command answers and sees nothing of this host", async () => {
    const { config, question, isClean } = host("isolated");
    expect(await askOpsCheck(config)(question)).toEqual({
      status: "complete",
      evidence: "Run 5",
    });
    expect(existsSync(join(scratch, "secret"))).toBe(true);
    expect(isClean()).toBe(true);
  });
});
