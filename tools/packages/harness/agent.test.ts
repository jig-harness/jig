// How an agent's end reaches whoever waits for it when ending what it
// started goes wrong.
import { expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { expectSpawnExitNot } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { requireUnshimmedGit } from "../../../lib/test-helpers/unshimmed-git.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { agentEnv } from "../../../packages/harness/src/agent-env.ts";
import { startAgent } from "../../../packages/harness/src/agent.ts";
import { newMark } from "../../../packages/harness/src/marked.ts";

const launch = (program: string) =>
  startAgent({
    program,
    args: [],
    cwd: tmpdir(),
    env: {},
    mark: newMark(),
    input: "",
  });

test.skipIf(
  skipsOnWindows("process-lifecycle", "a process group is signalled"),
)("a group that cannot be signalled fails the wait for the agent", async () => {
  const denied = Object.assign(new Error("not permitted"), { code: "EPERM" });
  const kill = spyOn(process, "kill").mockImplementation(() => {
    throw denied;
  });
  try {
    const ended = launch("/bin/sh").ended.catch((error: unknown) => error);
    expect(await Promise.race([ended, Bun.sleep(3_000)])).toBe(denied);
  } finally {
    kill.mockRestore();
  }
});

test("a program that is not there is an end with its reason", async () => {
  const end = await launch("/nowhere/agent").ended;
  expect(end).toMatchObject({ code: null, failure: "ENOENT" });
});

test.each([
  "https://127.0.0.1:9/acme/app.git",
  "ssh://git@127.0.0.1:9/acme/app.git",
  "git@127.0.0.1:acme/app.git",
])("a managed agent's git does not reach %s", (remote) => {
  const ran = Bun.spawnSync([requireUnshimmedGit(), "ls-remote", remote], {
    cwd: tmpdir(),
    env: agentEnv(process.env, "claude-code"),
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExitNot(ran, 0, "git ls-remote");
  expect(ran.stderr.toString()).toContain("not allowed");
});
