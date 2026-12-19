// How an agent's end reaches whoever waits for it when ending what it
// started goes wrong.
import { expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { startAgent } from "../../../packages/harness/src/agent.ts";

const launch = (program: string) =>
  startAgent({ program, args: [], cwd: tmpdir(), env: {}, input: "" });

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
