// Scope: what the card of a task says of the person's presses, over every way
// in which a request, its reply, the connection and the task itself can go. The
// Hub of this test keeps what really arrived, and each sentence is held against
// that.
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  askId,
  EVENTS,
  type Press,
  standing,
  type World,
  withoutHolds,
  world,
} from "./task-world.ts";

const WORDS = "The vault is down.";

let back: () => void;
beforeEach(() => {
  back = withoutHolds();
});
afterEach(() => back());

const ACTS = ["done", "words"] as const;
const FIRST: readonly (Press | undefined)[] = [
  undefined,
  ...ACTS.flatMap((act): Press[] => [
    [act, "reply-lost"],
    [act, "request-lost"],
  ]),
];
const SECOND: readonly (Press | undefined)[] = [
  undefined,
  ...ACTS.flatMap((act) =>
    (["arrives", "reply-lost", "request-lost", "busy", "offline"] as const).map(
      (fate): Press => [act, fate],
    ),
  ),
];
const ABOUT = {
  done: { kept: "dones", what: "“Done”" },
  words: { kept: "words", what: "words" },
} as const;

/** What is wrong with the sentence, as the Hub of the test knows better. */
function faults(at: World, says: string, isRead: boolean): string[] {
  const { hub } = at;
  const wrong: string[] = [];
  const must = (holds: boolean, why: string) => holds || wrong.push(why);
  for (const act of ACTS) {
    const { kept, what } = ABOUT[act];
    if (
      new RegExp(`Your ${what} (?:was|were) not (?:sent|recorded)`).test(says)
    )
      must(hub[kept].size === 0, `${what} is recorded`);
  }
  const unsure = /[Yy]our (?:earlier )?([^.]*) may be recorded or not/g;
  const maybe = [...says.matchAll(unsure)].map(([, what]) => what).join(" ");
  for (const act of ACTS) {
    const { what } = ABOUT[act];
    const isLost = says.includes(
      `Your ${what} ${act === "done" ? "was" : "were"} not`,
    );
    must(!isLost || !maybe.includes(what), "it says two things at once");
  }
  if (says.includes("Your words are recorded"))
    must(hub.words.size === 1, "the words are not recorded");
  if (!isRead) return wrong;
  // The number of each *Done* and the version tell the fate of every one.
  const isTold =
    hub.state !== "open" || hub.doneNo > at.before || hub.revision > 1;
  must(!isTold || !maybe.includes("Done"), "the card shows what became of it");
  must(!/No connection|Jig is/.test(says), "that is over");
  must(standing(hub).test(says), "it does not say where the task stands");
  return wrong;
}

test("no sentence about a press is false, whatever became of it and of the task", async () => {
  const wrong: string[] = [];
  let cells = 0;
  for (const isReopened of [false, true])
    for (const isReadBetween of [false, true])
      for (const first of FIRST)
        for (const second of SECOND)
          for (const [event, happens] of Object.entries(EVENTS))
            for (const isBack of [true, false]) {
              cells += 1;
              const at = world({ isReopened });
              const name = `${isReopened ? "opened again before; " : ""}${first ?? "nothing"}; ${second ?? "nothing"}; ${isReadBetween ? "read" : "not read"} between; the task ${event}; ${isBack ? "connected" : "offline"}`;
              await at.connects("live");
              at.says();
              await at.connects("live", isReadBetween);
              for (const press of [first, second])
                if (press) await at.press(press);
              if (!isBack) await at.connects("offline");
              happens(at);
              if (isBack) await at.connects("live");
              const says = at.says();
              const found = faults(at, says, isBack);
              if (isBack && says.includes("again is safe")) {
                const before = at.hub.words.size + at.hub.dones.size;
                const act = says.includes("“Done” may") ? "done" : "words";
                await at.press([act, "arrives"]);
                const { kept } = ABOUT[act];
                if (
                  at.hub[kept].size !== 1 ||
                  at.hub.words.size + at.hub.dones.size > before + 1
                )
                  found.push("sending it again is not safe");
                found.push(...faults(at, at.says(), true));
              }
              wrong.push(...found.map((why) => `${name}: ${why}: ${says}`));
              at.tasks.dispose();
            }
  expect(cells).toBe(
    2 * 2 * FIRST.length * SECOND.length * Object.keys(EVENTS).length * 2,
  );
  expect({ wrong: wrong.length, such: wrong.slice(0, 12) }).toEqual({
    wrong: 0,
    such: [],
  });
}, 60_000);

const OPEN = "Waits for you.";
const CHANGED =
  "This task changed while you read it. Version 2 stands now, and you read version 1.";
const AGAIN = "Open again since then.";
const REOPENED = `${AGAIN} The agent opened it again, and says why.`;
/** What the card says, without the hour of this machine. */
const saysOf = (at: World) =>
  at.says().replace(/^Open again since [^.]+\./, AGAIN);
const DONE = /^Done, on your word, .+ The agent has not received it yet\.$/;
const WITHDRAWN = "The agent withdrew this task. Nothing is left to do.";
for (const [presses, event, says] of [
  [["done:reply-lost", "done:offline"], "stays as it is", DONE],
  [["done:reply-lost", "done:busy"], "stays as it is", DONE],
  [["done:reply-lost", "done:offline"], "is opened again", REOPENED],
  [
    ["done:request-lost", "done:offline"],
    "gets other words",
    `${OPEN} ${CHANGED} Your “Done” was not sent.`,
  ],
  [
    ["done:request-lost", "done:offline"],
    "stays as it is",
    "Waits for you. There was no connection to Jig. Your earlier “Done” may be recorded or not. Sending it again is safe.",
  ],
  [
    ["done:offline"],
    "stays as it is",
    "Waits for you. There was no connection to Jig. Your “Done” was not sent.",
  ],
  [["done:offline"], "is done on another device", DONE],
  [["done:offline"], "is withdrawn", WITHDRAWN],
  [
    ["words:reply-lost", "words:offline"],
    "gets other words",
    `${OPEN} ${CHANGED} Your earlier words may be recorded or not.`,
  ],
  [
    ["words:reply-lost", "words:busy"],
    "stays as it is",
    "Waits for you. Jig was busy. Send it again. Your earlier words may be recorded or not. Sending it again is safe.",
  ],
  [
    ["words:offline"],
    "gets other words",
    `${OPEN} ${CHANGED} Your words were not sent.`,
  ],
  [
    ["words:arrives"],
    "stays as it is",
    "Waits for you. Your words are recorded for the agent.",
  ],
  [
    ["words:arrives"],
    "is withdrawn",
    `${WITHDRAWN} Your words are recorded for the agent.`,
  ],
  [
    ["words:arrives"],
    "gets other words",
    `${OPEN} ${CHANGED} Your words are recorded for the agent.`,
  ],
  [
    ["done:request-lost", "words:arrives"],
    "stays as it is",
    "Waits for you. Your words are recorded for the agent. Your earlier “Done” may be recorded or not. Sending it again is safe.",
  ],
  [
    ["done:request-lost", "words:request-lost"],
    "stays as it is",
    "Waits for you. Jig’s reply did not arrive, so your words may be recorded or not. Sending it again is safe. Your earlier “Done” may be recorded or not. Sending it again is safe.",
  ],
] as const)
  test(`after ${presses.join(" and ")} the task ${event}`, async () => {
    const at = world();
    await at.connects("live");
    at.says();
    await at.connects("live", false);
    for (const press of presses)
      await at.press(press.split(":") as unknown as Press);
    EVENTS[event]?.(at);
    await at.connects("live");
    if (typeof says === "string") expect(saysOf(at)).toBe(says);
    else expect(at.says()).toMatch(says);
    at.tasks.dispose();
  });

test("the same words after a task was done and opened again are a new message", async () => {
  const at = world();
  await at.connects("live");
  at.says();
  await at.press(["words", "reply-lost"]);
  at.reopens();
  await at.connects("live");
  expect(saysOf(at)).toBe(
    `${REOPENED} Your earlier words may be recorded or not.`,
  );
  at.tasks.showNow(askId);
  await at.press(["words", "arrives"]);
  expect([...at.hub.words.values()]).toEqual([WORDS, WORDS]);
  expect(saysOf(at)).toBe(
    `${AGAIN} Your words are recorded for the agent. Your earlier words may be recorded or not.`,
  );
  at.tasks.dispose();
});

test("other words leave open what became of the first, and never call it safe to repeat them", async () => {
  const at = world();
  await at.connects("live");
  at.says();
  await at.press(["words", "request-lost"]);
  await at.press(["words", "arrives"], "Something else.");
  expect(at.says()).toBe(
    "Waits for you. Your words are recorded for the agent. Your earlier words may be recorded or not.",
  );
  at.tasks.dispose();
});
