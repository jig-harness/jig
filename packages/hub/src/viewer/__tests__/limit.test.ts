import { expect, test } from "bun:test";
import { heldPolls, viewerLimiter } from "../limit.ts";

const NOW = 1_800_000_000_000;

type Admission = ReturnType<ReturnType<typeof viewerLimiter>>;

function admitted(result: Admission) {
  if (typeof result !== "function") throw new Error(result.reason);
  return result;
}

const limited = { code: "rate-limited", retryMs: 2_000 };
const busy = { code: "hub-busy", retryMs: 2_000 };

test("polls leave 32 slots for other requests, and the total stays at 128", () => {
  const admit = viewerLimiter(() => NOW);
  const polls: (() => void)[] = [];
  for (let viewer = 0; viewer < 12; viewer++)
    for (let poll = 0; poll < 8; poll++)
      polls.push(admitted(admit(`viewer-${viewer}`, true)));
  expect(admit("late", true)).toMatchObject(busy);
  for (let index = 0; index < 32; index++)
    admitted(admit(`operator-${index % 2}`));
  expect(admit("operator-2")).toMatchObject(busy);
  expect(admit("viewer-0", true)).toMatchObject(limited);
  expect(admit("viewer-0")).toMatchObject(busy);

  polls[0]?.();
  admitted(admit("late", true));
  expect(admit("operator-2")).toMatchObject(busy);
});

test("one viewer holds at most 24 slots, whatever its requests are", () => {
  const admit = viewerLimiter(() => NOW);
  const held: (() => void)[] = [];
  for (let request = 0; request < 24; request++)
    held.push(admitted(admit("viewer", request < 8)));
  expect(admit("viewer")).toMatchObject(limited);
  admitted(admit("other"));

  held[23]?.();
  expect(admit("viewer", true)).toMatchObject(limited);
  admitted(admit("viewer"));
  expect(admit("viewer")).toMatchObject(limited);

  held[0]?.();
  admitted(admit("viewer", true));
});

test("a request refused for want of a slot does not spend the minute budget", () => {
  const admit = viewerLimiter(() => NOW);
  for (let poll = 0; poll < 8; poll++) admitted(admit("viewer", true));
  for (let refused = 0; refused < 300; refused++)
    expect(admit("viewer", true)).toMatchObject(limited);
  for (let request = 8; request < 240; request++) admitted(admit("viewer"))();
  expect(admit("viewer")).toMatchObject({
    code: "rate-limited",
    retryMs: 60_000,
  });
});

test("the active-caller bound answers hub-busy with a retry delay", () => {
  const admit = viewerLimiter(() => NOW);
  for (let viewer = 0; viewer < 4_096; viewer++)
    admitted(admit(`viewer-${viewer}`))();
  expect(admit("one-more")).toMatchObject({
    code: "hub-busy",
    retryMs: 2_000,
  });
});

test("waits hold 32 slots of the polls and 16 for one person, and spend nothing of theirs", () => {
  const { admit, admitWait } = heldPolls(() => NOW);
  const held: ((() => void) | undefined)[] = [];
  for (let wait = 0; wait < 16; wait++) held.push(admitWait("alice"));
  expect(admitWait("alice")).toBeUndefined();
  for (let wait = 0; wait < 16; wait++) held.push(admitWait("bob"));
  expect(held).not.toContain(undefined);
  expect(admitWait("carol")).toBeUndefined();

  // Alice's own 24 requests are all there, and 64 polls of pages.
  for (let request = 0; request < 24; request++)
    admitted(admit("alice", request < 8));
  for (let poll = 8; poll < 64; poll++)
    admitted(admit(`viewer-${Math.floor(poll / 8)}`, true));
  expect(admit("late", true)).toMatchObject(busy);

  // A freed place goes to whoever asks next, and a page may take it too.
  held[0]?.();
  admitted(admit("late", true));
  expect(admitWait("carol")).toBeUndefined();
  held[1]?.();
  expect(admitWait("carol")).toBeFunction();
});
