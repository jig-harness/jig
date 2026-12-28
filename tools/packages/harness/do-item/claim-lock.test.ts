import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { overrideMarkerLine } from "../../../../packages/harness/src/shared/pickup/blocker-override.ts";
import { claimLockKey } from "../../../../packages/harness/src/shared/pickup/claim-lock.ts";
import { cli } from "./claim-cli.ts";

test("uses the resolved tracker namespace in a claim lock key", () => {
  expect(
    claimLockKey({ adapter: "github", team: "jig-harness/jig" }, "#12"),
  ).toBe("github:jig-harness/jig:#12");
  expect(
    claimLockKey({ adapter: "github", team: "another/repository" }, "#12"),
  ).not.toBe("github:jig-harness/jig:#12");
  expect(
    claimLockKey({ adapter: "github", team: "Jig-Harness/Jig" }, "#12"),
  ).toBe("github:jig-harness/jig:#12");
});

test("the tracker CLI distinguishes a held claim lock from a refusal", async () => {
  const home = mkdtempSync(join(tmpdir(), "jig-claim-lock-cli-"));
  const env = { HOME: home, USERPROFILE: home, JIG_LAUNCH: "" };
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const first = cli([], [], undefined, {
    env,
    async beforeReply(op) {
      if (op !== "TrackerAssign") return;
      entered.resolve();
      await release.promise;
    },
  });
  try {
    await Promise.race([
      entered.promise,
      first.then((out) => {
        throw new Error(
          `first claim left before acquiring the lock: ${out.stderr}`,
        );
      }),
    ]);
    const second = await cli([], [], undefined, { env });
    expectSpawnExit(second, 12);
    expect(JSON.parse(second.stdout)).toMatchObject({
      outcome: "retry",
      issue: "#5",
      why: "lock",
    });
    expect(second.writes).toEqual([]);
  } finally {
    release.resolve();
    const out = await first;
    rmSync(home, { recursive: true, force: true });
    expectSpawnExit(out, 0);
  }
}, 20000);

test("override recovery waits for the initial claim's audit comment lock", async () => {
  const home = mkdtempSync(join(tmpdir(), "jig-override-lock-cli-"));
  const env = { HOME: home, USERPROFILE: home, JIG_LAUNCH: "" };
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const first = cli([], [], undefined, {
    env,
    blockers: [{ number: 3, state: "OPEN" }],
    args: ["--override-blockers", "start with independent work"],
    async beforeReply(op) {
      if (op !== "TrackerComment") return;
      entered.resolve();
      await release.promise;
    },
  });
  try {
    await Promise.race([
      entered.promise,
      first.then((out) => {
        throw new Error(
          `first claim left before posting its audit comment: ${out.stderr}`,
        );
      }),
    ]);
    const second = await cli([], [], undefined, {
      env,
      command: "comment",
      stdin: `## Blocker override\n\n${overrideMarkerLine("retry-attempt")}\n`,
    });
    expectSpawnExit(second, 1);
    expect(JSON.parse(second.stdout)).toMatchObject({
      status: "indeterminate",
      posted: false,
      reason: expect.stringContaining("claim lock"),
    });
    expect(second.writes).toEqual([]);
  } finally {
    release.resolve();
    const out = await first;
    rmSync(home, { recursive: true, force: true });
    expectSpawnExit(out, 0);
  }
}, 20000);
