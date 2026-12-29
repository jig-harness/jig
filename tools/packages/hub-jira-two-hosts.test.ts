// Scope: two dispatchers of one Hub and one Jira issue. The first is killed
// somewhere in its claim, its lease ends, and the second is offered the issue
// while the first one comes back. Every process is a real one.
import { expect, setDefaultTimeout, test } from "bun:test";
import {
  checkSettled,
  inLanes,
  openJiraWorld,
  runChild,
} from "./hub-jira-e2e-world.ts";

setDefaultTimeout(120_000);
const CLAIM = ["assign", "move 21", "mark"];

/** The points of a run up to the start of its agent, and all of them. */
async function pointsOfARun() {
  await using world = await openJiraWorld();
  const { dir, hostConfigFile } = world;
  const { points } = await runChild({ mode: "take", dir, hostConfigFile });
  const launched = points.findIndex((name) => name.endsWith("save launched"));
  expect(launched).toBeGreaterThan(20);
  return { whole: points.length, launched };
}

test.each(["stays up", "is killed too"])(
  "of two dispatchers one claims and one agent runs, and the second %s",
  async (second) => {
    const { whole, launched } = await pointsOfARun();
    const met = { offered: 0, refused: 0, secondRan: 0, leftAlone: 0 };
    await inLanes(
      // The cut of the second one adds a run, so every other point is enough.
      Array.from({ length: launched + 1 }, (_, at) => at + 1).filter(
        (at) => second === "stays up" || at % 2 === 0,
      ),
      async (killAt) => {
        await using world = await openJiraWorld();
        const { dir, hostConfigFile } = world;
        const first = { dir, hostConfigFile };
        const other = await world.addHost();
        expect(
          (await runChild({ ...first, mode: "take", killAt })).isKilled,
        ).toBe(true);
        const before = world.writes();
        await world.lapse();
        const isOffered = await world.offer(other.hostId).then(
          () => true,
          () => false,
        );
        met[isOffered ? "offered" : "refused"] += 1;
        const two = { dir: other.dir, hostConfigFile: other.hostConfigFile };
        const isCut = second === "is killed too";
        // Another point each time, spread over the whole of the second's run.
        const cutAt = isCut ? ((killAt * 7) % whole) + 1 : undefined;
        await Promise.all([
          runChild({ ...first, mode: "recover" }),
          isOffered && runChild({ ...two, mode: "take", killAt: cutAt }),
        ]);
        if (isCut)
          await Promise.all([
            runChild({ ...first, mode: "recover" }),
            runChild({ ...two, mode: "recover" }),
          ]);
        const at = `${killAt}/${cutAt ?? "-"}`;
        const theirs = world.secondWrites();
        const writes = world.writes();
        // The first writes nothing after its lease, and the second claims only
        // an issue on which the first has written nothing.
        expect({ at, count: writes.length }).toEqual({
          at,
          count: before.length + theirs.length,
        });
        if (before.length > 0)
          expect({ at, theirs }).toEqual({ at, theirs: [] });
        expect({
          at,
          claims: writes.filter((one) => one === "assign").length,
        }).toEqual({ at, claims: writes.includes("assign") ? 1 : 0 });
        // This early no agent of the first has run, or it is the only one.
        const agents = [world.agentRan(), other.agentRan()].filter(Boolean);
        expect(agents.length).toBeLessThan(2);
        if (other.agentRan()) {
          met.secondRan += 1;
          expect(theirs.slice(0, 3)).toEqual(CLAIM);
        }
        const { isKept } = checkSettled(world, at, true);
        if (isKept) return;
        // What the first left is no work for anybody, whoever is offered it.
        await world.offer(other.hostId);
        await runChild({ ...two, mode: "take" });
        met.leftAlone += 1;
        expect({ at, writes: world.writes() }).toEqual({ at, writes });
        expect(other.agentRan()).toBe(false);
      },
    );
    expect(met.offered).toBeGreaterThan(2);
    expect(met.secondRan).toBeGreaterThan(1);
    expect(met.leftAlone).toBeGreaterThan(1);
  },
);

test("while one dispatcher holds the issue, no other is offered it", async () => {
  await using world = await openJiraWorld();
  const { dir, hostConfigFile } = world;
  const other = await world.addHost();
  await runChild({ mode: "take", dir, hostConfigFile, killAt: 24 });
  expect(world.writes()).toEqual(CLAIM);
  await expect(world.offer(other.hostId)).rejects.toThrow("offerWork refused");
});
