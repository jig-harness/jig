// Scope: a Jira consent that ends at any request of a claim or of its undo, and
// what the host does when it stays away, or comes back with the same account or
// with another one, at once or for the next process.
import { expect, setDefaultTimeout, test } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  checkSettled,
  inLanes,
  openJiraWorld,
  runChild,
  US,
} from "./hub-jira-e2e-world.ts";
import { openAttempts } from "./hub-linear-e2e-harness.ts";

setDefaultTimeout(120_000);
const CLAIM = ["assign", "move 21", "mark"];
const UNDO = ["move 11", "unassign", "unmark"];
const FREE = [null, "To Do"];
/** A run whose claim is proved, and whose agent has not started. */
const PROVED = 24;
const soon = async (ms: number, signal?: AbortSignal) => {
  await sleep(Math.min(ms, 5), undefined, signal ? { signal } : undefined);
};
const ACCOUNTS = {
  "stays away": undefined,
  "comes back": US.accountId,
  "comes back as another account": "person-2",
};
type Then = keyof typeof ACCOUNTS;

/** How many requests a whole run asks of Jira, from the look at the offer to
 * the last read of the undo. */
async function requestsOfARun() {
  await using world = await openJiraWorld();
  let count = 0;
  world.gate.onRequest = () => {
    count += 1;
  };
  await openAttempts(world, {}, {}, soon).takeNewest();
  expect(world.writes()).toEqual([...CLAIM, ...UNDO]);
  return count;
}

test.each([
  ["stays away", 1],
  ["comes back", 2],
  ["comes back as another account", 2],
] satisfies [Then, number][])(
  "consent that ends at any request and %s starts no agent and forgets nothing",
  async (then, step) => {
    const requests = await requestsOfARun();
    // The first two requests look at the offer, before there is an attempt.
    const points: number[] = [];
    for (let nth = 3; nth <= requests; nth += step) points.push(nth);
    expect(points.length).toBeGreaterThan(20);
    const met = { free: 0, held: 0 };
    await inLanes(points, async (nth) => {
      await using world = await openJiraWorld();
      const at = `${then} ${nth}`;
      const account = ACCOUNTS[then];
      let count = 0;
      let sent: string[] = [];
      let ranBefore = false;
      world.gate.onRequest = () => {
        count += 1;
        if (count === nth) {
          world.endConsent();
          sent = world.writes();
          ranBefore = world.agentRan();
        }
        if (count === nth + 1 && account !== undefined) world.consent(account);
      };
      const host = openAttempts(world, {}, {}, soon);
      await host.takeNewest();
      const { isFree, isHeld } = checkSettled(world, at);
      expect({ at, ran: world.agentRan() }).toEqual({ at, ran: ranBefore });
      // Only the same account may write again, and only to take back.
      const later = world.writes().slice(sent.length);
      const mayWrite = account === US.accountId ? UNDO : [];
      expect({ at, later }).toEqual({
        at,
        later: later.filter((write) => mayWrite.includes(write)),
      });
      // A person hears of all that stands, and of nothing else.
      if (!isFree) expect({ at, isHeld }).toEqual({ at, isHeld: true });
      if (sent.length === 0)
        expect({ at, isHeld }).toEqual({ at, isHeld: false });
      met[isHeld ? "held" : "free"] += 1;
    });
    expect(Math.min(...Object.values(met))).toBeGreaterThan(1);
  },
);

test.each(Object.keys(ACCOUNTS) as Then[])(
  "consent that ended before a restart and %s",
  async (then) => {
    await using world = await openJiraWorld();
    const { dir, hostConfigFile } = world;
    const child = { dir, hostConfigFile };
    const { isKilled } = await runChild({
      ...{ ...child, mode: "take", killAt: PROVED },
    });
    expect(isKilled).toBe(true);
    expect(world.writes()).toEqual(CLAIM);
    world.endConsent();
    const account = ACCOUNTS[then];
    if (account !== undefined) world.consent(account);
    await runChild({ ...child, mode: "recover" });
    expect(world.agentRan()).toBe(false);
    const { isHeld, isLocked } = checkSettled(world, then);
    // Without consent nobody can see whether the last write arrived.
    expect(isLocked).toBe(account === undefined);
    const isSame = account === US.accountId;
    expect(world.writes()).toEqual(isSame ? [...CLAIM, ...UNDO] : CLAIM);
    expect(isHeld).toBe(!isSame);
    if (isSame) expect(world.shown()).toEqual(FREE);
    else
      expect(JSON.stringify(world.work())).toContain(
        account === undefined
          ? "Jira answered 401"
          : "belongs to another account",
      );
    if (isSame) return;
    // What a person was asked to look at is not changed behind their back.
    world.consent(US.accountId);
    await runChild({ ...child, mode: "recover" });
    expect(world.writes()).toEqual(CLAIM);
    expect(checkSettled(world, then).isHeld).toBe(true);
  },
);
