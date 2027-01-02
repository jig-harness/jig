// Scope: an upgrade from a channel that brings a new main key, killed at every
// change it makes to the disk. The next command repairs it, through the
// launcher, which holds each set to the key that signed it. What the machine
// knows of the keys is never behind the set in force, and never lost.
import { describe, expect, test } from "bun:test";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { activation, cuts, type Point } from "./interrupted-fixture.ts";
import {
  keyChange,
  makeKeys,
  type TrustMachine,
  trustMachine,
} from "./trust-fixture.ts";

const PARTS = 4;

/** A machine on release 2 whose channel shows a key change and release 3, signed with the new key. */
async function beforeTheChange() {
  const m = trustMachine();
  const next = { main: makeKeys(), spare: makeKeys() };
  const two = m.publish("two", 2);
  m.show("stable", { release: two });
  expectSpawnExit(
    await m.follow(two, "stable", ["--bun", process.execPath]),
    0,
  );
  m.show("stable", {
    release: m.publish("three", 3, { key: next.main.privateKey }),
    keyChanges: [keyChange(1, m.main, next, m.spare, [m.named(two)])],
  });
  m.save("before");
  return { ...m, next };
}

const upgrade = (m: TrustMachine) => m.jig(["upgrade", "--no-tool-update"]);

describe.skipIf(
  skipsOnWindows("process-lifecycle", "a kill that cannot be caught"),
)("an upgrade across a key change, killed at each step", () => {
  test.concurrent.each(Array.from({ length: PARTS }, (_, part) => part))(
    "part %i of the steps",
    async (part) => {
      using m = await beforeTheChange();
      m.rig({ count: "upgrade" });
      expectSpawnExit(await upgrade(m), 0, "nobody interrupts it");
      const steps = m.steps();
      const activates = activation(steps);
      const points: readonly Point[] = cuts(steps).filter(
        (_, at) => at % PARTS === part,
      );
      expect(points.length).toBeGreaterThan(8);
      for (const { at, how, step } of points) {
        const where = `killed ${how} step ${at}, ${step}`;
        m.restore("before");
        m.rig({ cut: { command: "upgrade", at, how } });
        expect((await upgrade(m)).signalCode, where).toBe("SIGKILL");
        m.rig();
        const sequence = at > activates ? 3 : 2;
        expect(m.record().sequence, where).toBe(sequence);
        expectSpawnExit(await m.command(["verify"]), 0, where);
        expect(m.record(), where).toMatchObject({
          sequence,
          trustedKey: (sequence === 3 ? m.next.main : m.main).text,
        });
        expect(m.pending(), where).toBeUndefined();
        expect(m.seen().keyChanges.length, where).toBeGreaterThanOrEqual(
          m.record().keyChanges ?? 99,
        );
        expectSpawnExit(await upgrade(m), 0, `${where}: once more`);
        expect(m.record(), where).toMatchObject({ sequence: 3, keyChanges: 1 });
        expect(m.downloads(), where).toEqual([]);
      }
    },
    240_000,
  );
});
