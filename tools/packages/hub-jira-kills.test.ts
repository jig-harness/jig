// Scope: a host that claims a Jira issue and is killed at any point: right
// before and right after each save and each write, while it waits for Jira, and
// while it takes the claim back. The next process settles what is left from its
// ledger and from Jira. Every process is a real one, killed for real.
import { expect, setDefaultTimeout, test } from "bun:test";
import { status } from "./hub-jira-rules.ts";
import {
  checkSettled,
  inLanes,
  ISSUE,
  type JiraWorld,
  openJiraWorld,
  runChild,
  US,
  WORK_ID,
} from "./hub-jira-e2e-world.ts";

setDefaultTimeout(120_000);
const CLAIM = ["assign", "move 21", "mark"];
const UNDO = ["move 11", "unassign", "unmark"];
const FREE = [null, "To Do"];

const run = (
  { dir, hostConfigFile }: JiraWorld,
  mode: "take" | "recover",
  killAt?: number,
) => runChild({ mode, dir, hostConfigFile, killAt });

/** Where a run from offer to end passes. */
async function pointsOf(world: JiraWorld, mode: "take" | "recover") {
  const { points } = await run(world, mode);
  return points.map((point) => point.replace(/^point \d+ /, ""));
}

async function settleKillPoints(
  _phase: string,
  group: 0 | 1 | 2,
  expected: { free: number; held: number; locked: number },
) {
  await using whole = await openJiraWorld();
  const names = await pointsOf(whole, "take");
  expect(whole.writes()).toEqual([...CLAIM, ...UNDO]);
  const firstLaunchSave = names.indexOf("before save launched");
  expect(firstLaunchSave).toBeGreaterThan(0);
  // Recovery polls to its deadline at the next four points. Give those
  // points their own case so the four waits run in parallel.
  const pending = firstLaunchSave + 1;
  const afterPending = pending + 4;
  const points = names.map((_, at) => at + 1);
  const groups = [
    points.slice(0, pending),
    points.slice(pending, afterPending),
    points.slice(afterPending),
  ] as const;
  const met = { free: 0, held: 0, locked: 0 };
  await inLanes(groups[group], async (killAt) => {
    const at = `${killAt} ${names[killAt - 1]}`;
    await using world = await openJiraWorld();
    expect((await run(world, "take", killAt)).isKilled).toBe(true);
    const before = world.writes().length;
    const agentRan = world.agentRan();
    await run(world, "recover");
    const { isFree, isHeld, isLocked } = checkSettled(world, at);
    // The claim is taken back or stays, and is never gone on with.
    const after = world.writes().slice(before);
    expect({ at, after }).toEqual({
      at,
      after: after.filter((write) => UNDO.includes(write)),
    });
    expect({ at, agentRan: world.agentRan() }).toEqual({ at, agentRan });
    if (isLocked) met.locked += 1;
    else if (isHeld) met.held += 1;
    else if (isFree) met.free += 1;
    // A write that Jira shows is settled, whoever sent it.
    const shown = CLAIM.filter((write) => world.writes().includes(write));
    expect(
      world.effects().filter((state) => state === "confirmed-applied").length,
    ).toBeGreaterThanOrEqual(shown.length);
  });
  expect(names.length).toBeGreaterThan(40);
  expect(met).toEqual(expected);
}

test.each([
  [
    "before the first launch save completes",
    0,
    { free: 15, held: 0, locked: 10 },
  ],
  ["while the launch is unresolved", 1, { free: 0, held: 0, locked: 4 }],
  [
    "from the next launch save through cleanup",
    2,
    { free: 0, held: 22, locked: 1 },
  ],
] as const)(
  "killed at any point of the claim and of the undo, the next process settles it once (%s)",
  settleKillPoints,
);

test("killed again at any point while it settles, the third process finishes", async () => {
  /** A claim that is proved, and no launch yet. */
  const before = async (world: JiraWorld) => {
    const { points } = await run(world, "take", 24);
    expect(points.at(-1)).toContain("after save granted");
    expect(world.writes()).toEqual(CLAIM);
  };
  await using whole = await openJiraWorld();
  await before(whole);
  const names = await pointsOf(whole, "recover");
  expect(whole.shown()).toEqual(FREE);
  expect(names.filter((name) => /PUT|POST|DELETE/.test(name))).toHaveLength(6);
  await inLanes(
    names.map((_, at) => at + 1),
    async (killAt) => {
      await using world = await openJiraWorld();
      await before(world);
      expect((await run(world, "recover", killAt)).isKilled).toBe(true);
      await run(world, "recover");
      const at = `${killAt} ${names[killAt - 1]}`;
      const { isHeld } = checkSettled(world, at);
      expect(world.agentRan()).toBe(false);
      // Only an undo that was saved as sent and may never have gone out.
      const isUnsure =
        /^before (PUT|POST|DELETE)/.test(names[killAt - 1] ?? "") ||
        /^before (PUT|POST|DELETE)/.test(names[killAt] ?? "");
      expect({ at, isHeld }).toEqual({ at, isHeld: isUnsure });
    },
  );
});

test.each([
  ["assignment", "after PUT assignee", ["unassign"]],
  ["move", "after POST transitions", ["move 11", "unassign"]],
] as const)(
  "killed while it waits for Jira to show the %s, the next one waits for it too",
  async (_, point, undone) => {
    await using world = await openJiraWorld();
    const names = await pointsOf(world, "take");
    await using late = await openJiraWorld();
    const { state } = late.jira;
    const lag = 3_600_000;
    let reads = 0;
    state.override = async ({ method, rawPath }) => {
      if (method === "GET" && rawPath.endsWith("/changelog")) reads += 1;
      return undefined;
    };
    const wrote = names.indexOf(point) + 1;
    // The host waits outside the ledger's turn when it is killed.
    state.beforeWrite = () => {
      if (late.writes().length === undone.length) state.historyLagMs = lag;
      return undefined;
    };
    const { isKilled } = await run(late, "take", wrote);
    expect(isKilled).toBe(true);
    state.historyLagMs = 0;
    reads = 0;
    const { nowMs } = state;
    const shown = state.override;
    state.override = async (...asked) => {
      const answer = await shown?.(...asked);
      // Jira's clock is where the history has caught up.
      if (reads > 4) state.nowMs = () => nowMs() + lag;
      return answer;
    };
    await run(late, "recover");
    expect(late.writes()).toEqual([
      ...CLAIM.slice(0, undone.length),
      ...undone,
    ]);
    expect(late.shown()).toEqual(FREE);
    expect(new Set(late.effects())).toEqual(new Set(["confirmed-applied"]));
    expect(late.work()?.refusalHold).toBeUndefined();
  },
);

test("a lease that ended before the restart is settled and told, and nothing is written", async () => {
  await using world = await openJiraWorld();
  await run(world, "take", 24);
  await world.lapse();
  const { events } = await run(world, "recover");
  expect(world.writes()).toEqual(CLAIM);
  expect(world.agentRan()).toBe(false);
  expect(events.join("\n")).toContain("The attempt's lease is over");
  // The claim's marker keeps the next attempt off, and a person hears of it at
  // once, whether the rest still stands or somebody has freed the issue.
  for (const isFreed of [false, true]) {
    await using other = await openJiraWorld();
    await run(other, "take", 24);
    await other.lapse();
    await run(other, "recover");
    if (isFreed)
      other.jira.change(ISSUE, { assignee: null, status: status("new") });
    await other.offer();
    await run(other, "take");
    expect(other.writes()).toEqual(CLAIM);
    expect(other.agentRan()).toBe(false);
    expect(other.work()?.refusalHold).toBeDefined();
    expect(JSON.stringify(other.work())).toContain(
      "comment of an earlier claim",
    );
    expect(other.obstacle()).toBe("work-held");
  }
});

test("evidence that the Hub had not heard is told by the next process", async () => {
  const stranger = { ...US, accountId: "person-2", displayName: "person-2" };
  const open = async () => {
    const world = await openJiraWorld();
    world.jira.state.afterWrite = ({ rawPath }) => {
      // Somebody else acts with the Hub's own account.
      if (rawPath.endsWith("/transitions"))
        world.jira.change(ISSUE, { assignee: stranger }, US);
      return undefined;
    };
    return world;
  };
  const isStopped = ({ storage, hub }: JiraWorld) =>
    storage.jiraProjectStopped(WORK_ID, hub.hub.fence.recoveryEpoch);
  await using whole = await open();
  const names = await pointsOf(whole, "take");
  expect(isStopped(whole)).toBe(true);
  const first = names.indexOf("after POST transitions") + 1;
  expect(first).toBeGreaterThan(0);
  let unheard = 0;
  await inLanes(
    names.map((_, at) => at + 1).slice(first - 1),
    async (killAt) => {
      await using world = await open();
      expect((await run(world, "take", killAt)).isKilled).toBe(true);
      if (!isStopped(world)) unheard += 1;
      await run(world, "recover");
      const at = `${killAt} ${names[killAt - 1]}`;
      expect({ at, isStopped: isStopped(world) }).toEqual({
        at,
        isStopped: true,
      });
      checkSettled(world, at);
      expect(world.agentRan()).toBe(false);
    },
  );
  expect(unheard).toBeGreaterThan(1);
});
