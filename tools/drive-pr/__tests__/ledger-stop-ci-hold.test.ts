/** What a person's `drives.ts --stop` says of a CI hold the stopped drive left on the pull request. */
import { describe, expect, it } from "bun:test";
import { hostname } from "node:os";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeDriverRecord } from "../../../packages/harness/src/skills/drive-pr/lib/ledger-stop.ts";
import { isoFromMs, parseMs } from "../../../plugin/shared/time.ts";
import {
  deadPid,
  driverOf,
  drives,
  HELD_CI,
  holdCi,
  ledgerOf,
  plantLock,
  posixStop,
  stage,
} from "./ledger-stop-fixtures.ts";
import { editState } from "./state-rows.ts";

describe("drives.ts --stop of a drive that holds CI", () => {
  it.skipIf(posixStop)(
    "says why the CI hold was kept, and how to release it, on a person's stop",
    async () => {
      const s = stage();
      holdCi(s);
      const owner = Bun.spawn(
        [
          process.execPath,
          "-e",
          "setInterval(() => {}, 1000)",
          "drive.ts",
          "999",
        ],
        { stdout: "ignore", stderr: "ignore" },
      );
      plantLock(s, owner.pid);
      const r = await drives(s, ["--stop", "999", "--reason", "maintenance"]);
      owner.kill("SIGKILL");
      expectSpawnExit(r, 0);
      expect(driverOf(s)?.personStop?.reason).toBe("maintenance");
      expect(ledgerOf(s)?.events?.at(-1)).toMatchObject({
        kind: "stop",
        ciHold: {
          reason: expect.stringContaining("a person stopped the drive"),
          ...HELD_CI,
        },
      });
      expect(s.forge.comments()[0]?.body).toContain(
        `release 999 --expect-head ${HELD_CI.head} --expect-transition LE_1`,
      );
    },
    60_000,
  );

  it("carries the kept CI hold its own driver recorded, never an earlier run's", async () => {
    for (const [at, reason] of [
      [1000, "the base conflicts"],
      [-1000, "a person stopped the drive"],
    ] as const) {
      const s = stage();
      holdCi(s);
      editState(s.leaf, "999", (state) => ({
        ...state,
        events: [
          {
            at: isoFromMs(parseMs(s.started) + at),
            round: 2,
            kind: "stop",
            cause: "9",
            ciHold: { reason: "the base conflicts", ...HELD_CI },
          },
        ],
      }));
      writeDriverRecord(s.leaf, "999", {
        worktree: s.forge.repo,
        started: s.started,
        pid: await deadPid(),
        host: hostname(),
        released: true,
      });
      await drives(s, ["--stop", "999", "--reason", "maintenance"]);
      expect(ledgerOf(s)?.events?.at(-1)).toMatchObject({
        kind: "stop",
        cause: "unknown",
        ciHold: { reason: expect.stringContaining(reason), ...HELD_CI },
      });
    }
  }, 60_000);
});
