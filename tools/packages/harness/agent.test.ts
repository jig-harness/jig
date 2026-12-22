// How an agent's end reaches whoever waits for it when ending what it
// started goes wrong.
import { expect, spyOn, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

test("a program that is not there reports its platform's launch failure", async () => {
  const end = await launch("/nowhere/agent").ended;
  if (process.platform === "linux") {
    expect(end).toMatchObject({ code: 127 });
    expect(end.stderr).toContain("/nowhere/agent");
  } else {
    expect(end).toMatchObject({ code: null, failure: "ENOENT" });
  }
});

test.skipIf(process.platform !== "linux")(
  "does not release an agent when guard registration fails",
  async () => {
    const marker = join(tmpdir(), `jig-agent-gate-${crypto.randomUUID()}`);
    try {
      const end = await startAgent({
        program: "/bin/sh",
        args: ["-c", `touch ${JSON.stringify(marker)}`],
        cwd: tmpdir(),
        env: {},
        mark: newMark(),
        started: () => false,
        input: "",
      }).ended;
      expect(end.code).toBe(125);
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(marker, { force: true });
    }
  },
);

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
