// Scope: the card of a task keeps to one rule whatever comes in whatever order:
// it shows what the Hub's newest good read says, and what the page remembers of
// a press only adds to that. Two devices, the agent, lost and late requests and
// old reads take turns here, and then one good read is held against the Hub.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { canEnd, isBehind, type TaskAct } from "../topic-tasks.ts";
import {
  askId,
  EVENTS,
  type Press,
  standing,
  type World,
  withoutHolds,
  world,
} from "./task-world.ts";

let back: () => void;
beforeEach(() => {
  back = withoutHolds();
});
afterEach(() => back());

const PRESSES: readonly Press[] = (["done", "words"] as const).flatMap((act) =>
  (
    [
      "arrives",
      "reply-lost",
      "request-lost",
      "late",
      "slow",
      "slow-lost",
      "busy",
      "offline",
    ] as const
  ).map((fate): Press => [act, fate]),
);

/** Everything that can happen between two looks at the card. */
const STEPS: Readonly<Record<string, (at: World) => unknown>> = {
  ...Object.fromEntries(
    PRESSES.map((press) => [press.join(" "), (at: World) => at.press(press)]),
  ),
  ...EVENTS,
  "waits no more": ({ hub }) => {
    if (hub.closedBy === "waits") hub.closedBy = null;
  },
  "a late press arrives": (at) => at.letLateOnesArrive(),
  "a slow press lands": (at) => at.letPressesLand(),
  "a good read": (at) => at.connects("live"),
  "a read without a reply": (at) => at.connects("live", false),
  "a read stays on its way": async (at) => {
    at.holdsReads(true);
    await at.connects("live");
    at.holdsReads(false);
  },
  "the old read arrives": (at) => at.letReadsGo(),
  "the old read and a slow press arrive at once": (at) => at.letBothGo(),
  "a good read while the card is closed": (at) => {
    at.tasks.open(undefined);
    return at.connects("live");
  },
  "the person looks at it as it is now": (at) => at.tasks.showNow(askId),
  "the person leaves the card and comes back": (at) => {
    at.tasks.open(undefined);
    at.says();
  },
};
const NAMES = Object.keys(STEPS);

const SAID: Readonly<Record<TaskAct, RegExp>> = {
  done: /Your “Done” was not (?:sent|recorded)/,
  words: /Your words were not (?:sent|recorded)/,
};
/** Each place where a task can stand. The card names one, and only one. */
const PLACES =
  /Waits for you\.|Open again since|Done, on|withdrew this task|This task waits for|are not shown any more/g;

/** Where the card and the Hub differ. `isRead`: nothing happened at the Hub
 * since the newest good read. Else the card shows what that read said. */
function differs(at: World, isRead: boolean): string[] {
  const draft = at.draft();
  const stand = at.heard();
  if (!stand) return ["nothing was read"];
  if (draft.sending) return [];
  const { state, closedBy, revision, doneNo, done, isErased } = stand;
  const says = at.says();
  const wrong: string[] = [];
  const must = (holds: boolean, why: string) => {
    if (!holds) wrong.push(why);
  };
  must(standing(stand).test(says), "it does not say where the task stands");
  must(
    (at.tasks.waiting.length === 1) === (state === "open" && closedBy === null),
    "the list and the card differ",
  );
  must(
    !says.includes("may be old") || !at.isLastGood(),
    "it was read a moment ago",
  );
  // A refusal can know more than the read before it.
  if (isRead) {
    must(says.match(PLACES)?.length === 1, "it names two places");
    must(
      !/No connection|Jig is/.test(says),
      "it speaks of a moment that is over",
    );
  }
  const isShown = !isErased && (state === "open" || state === "done");
  const isOther = isShown && draft.read?.revision !== revision;
  must(
    isOther === says.includes(`Version ${revision} stands now`),
    "it hides a version, or calls one new that is not",
  );
  const told = draft.read?.done?.reopened ? draft.read.doneNo : 0;
  const isUntold =
    isShown && state === "open" && !!done?.reopened && told !== doneNo;
  must(
    isBehind(draft) === (isOther || isUntold),
    "the button to what is new stands wrong",
  );
  const isOpen = state === "open" && closedBy === null;
  must(
    canEnd(draft) === (isOpen && !isOther && !isUntold),
    "the button Done stands wrong",
  );
  for (const act of ["done", "words"] as const) {
    if (!SAID[act].test(says)) continue;
    const kept: ReadonlyMap<string, unknown> =
      act === "done" ? at.hub.dones : at.hub.words;
    const { key, seen } = at.last[act] ?? {};
    must(key === undefined || !kept.has(key), `it calls ${act} unsent`);
    must(!at.isUnheard(act, seen), `it calls an earlier ${act} unsent`);
  }
  must(
    draft.lost.every(
      ({ act, asked }) =>
        act === "words" ||
        (state === "open" &&
          asked.doneSeen === doneNo &&
          asked.revision === revision),
    ),
    "it doubts a Done that the Hub has settled",
  );
  return wrong.map((why) => `${why}: ${says}`);
}

async function walked(
  names: readonly string[],
  isReopened: boolean,
): Promise<string[]> {
  const at = world({ isReopened });
  await at.connects("live");
  at.says();
  const wrong: string[] = [];
  const look = async (after: string, isRead: boolean) => {
    // Opening the card may begin a read, whose reply comes a moment later.
    at.says();
    await Bun.sleep(0);
    wrong.push(
      ...differs(at, isRead).map(
        (why) =>
          `${isReopened ? "opened again; " : ""}${names.join("; ")} (after ${after}): ${why}`,
      ),
    );
  };
  for (const name of names) {
    await STEPS[name]?.(at);
    await look(name, false);
  }
  await at.letPressesLand();
  await at.letReadsGo();
  await at.connects("live");
  await look("one more good read", true);
  at.tasks.dispose();
  return wrong;
}

/** The same numbers in each run, so a red one can be walked again. */
function drawn(seed: number): () => number {
  let at = seed;
  return () => {
    at = (Math.imul(at, 1_103_515_245) + 12_345) >>> 0;
    return (at >>> 16) / 65_536;
  };
}

/** Orders in which a page once went wrong, or would without one of its steps. */
const KNOWN: readonly string[][] = [
  ["a read stays on its way", "done arrives", "the old read arrives"],
  [
    "a read stays on its way",
    "done arrives",
    "the old read arrives",
    "the person leaves the card and comes back",
  ],
  [
    "a read stays on its way",
    "words arrives",
    "is done on another device",
    "a good read",
    "the old read arrives",
  ],
  [
    "a read stays on its way",
    "done slow",
    "a read without a reply",
    "the old read and a slow press arrive at once",
  ],
  [
    "words slow",
    "is done on another device",
    "a good read",
    "a read without a reply",
    "a slow press lands",
  ],
  [
    "done slow-lost",
    "a good read",
    "a read without a reply",
    "a slow press lands",
  ],
  [
    "done slow",
    "is opened again",
    "a good read",
    "a read without a reply",
    "a slow press lands",
  ],
  [
    "words request-lost",
    "a read without a reply",
    "a read without a reply",
    "a good read while the card is closed",
  ],
];

const DEPTH = Number(process.env.TASK_ORDERS_DEPTH ?? 2);
const DRAWN = Number(process.env.TASK_ORDERS_DRAWN ?? 3_000);
const SEED = Number(process.env.TASK_ORDERS_SEED ?? 5_718);

test("no known order leaves the card behind the Hub", async () => {
  const wrong: string[] = [];
  for (const isReopened of [false, true])
    for (const walk of KNOWN) wrong.push(...(await walked(walk, isReopened)));
  expect(wrong).toEqual([]);
});

test("after a good read the card says what the Hub says, in every order of two steps", async () => {
  const wrong: string[] = [];
  let walks: string[][] = [[]];
  for (let depth = 0; depth < DEPTH; depth += 1)
    walks = walks.flatMap((walk) => NAMES.map((name) => [...walk, name]));
  for (const isReopened of [false, true])
    for (const walk of walks) wrong.push(...(await walked(walk, isReopened)));
  expect({ wrong: wrong.length, such: wrong.slice(0, 12) }).toEqual({
    wrong: 0,
    such: [],
  });
}, 120_000);

test("and in long orders drawn by chance", async () => {
  const wrong: string[] = [];
  const next = drawn(SEED);
  for (let walk = 0; walk < DRAWN; walk += 1) {
    const names = Array.from(
      { length: 3 + Math.floor(next() * 8) },
      () => NAMES[Math.floor(next() * NAMES.length)] ?? "a good read",
    );
    wrong.push(...(await walked(names, walk % 2 === 1)));
  }
  expect({ wrong: wrong.length, such: wrong.slice(0, 12) }).toEqual({
    wrong: 0,
    such: [],
  });
}, 120_000);
