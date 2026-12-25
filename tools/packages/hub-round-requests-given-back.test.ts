// Scope: a request for one more round whose round was given back before its
// agent started: it stays until a round starts, a stop or another head ends
// it, or the releases after it reach their bound.
import { expect, test } from "bun:test";
import {
  handedOff,
  HEAD_B,
  oneMore,
  release,
  snapshot,
  stopHere,
} from "./hub-round-requests-fixture.ts";
import { browser, refused } from "./hub-viewer-requests.ts";
import { PULL } from "./hub-work-fixture.ts";

/** The rounds stopped, a person asked for one more, and the Hub read again. */
async function askedOnce() {
  const on = await handedOff();
  const shown = await snapshot(on.hub);
  const alice = await browser(on.hub);
  expect((await oneMore(on, shown, "ask", alice)).status).toBe(200);
  await on.read();
  return { ...on, shown, alice };
}

test.each(["runner-budget-exhausted", "host-shutdown"] as const)(
  "a round given back before its agent started (%s) is offered again, and its start ends the request",
  async (reason) => {
    const on = await askedOnce();
    await using _hub = on;
    const { hub, shown, alice } = on;
    await on.claimAndGiveBack(reason);
    expect((await snapshot(hub)).card).toBeUndefined();
    await on.read();
    expect((await snapshot(hub)).card).toBeUndefined();
    expect(on.due()).toEqual([PULL]);
    expect(await oneMore(on, shown, "again", alice)).toEqual(
      refused(409, "stale-revision"),
    );

    expect(await on.offer()).toMatchObject({ ok: true, changed: true });
    await (await on.claim())();
    await on.read();
    expect(on.due()).toEqual([]);
    expect(await on.offer()).toMatchObject({ ok: false });
    const { card } = await snapshot(hub);
    expect(card?.occurrenceId).toMatch(/^one-more-round:/);
    expect(card?.occurrenceId).not.toBe(shown.card?.occurrenceId);
  },
);

test("the third release in a row ends a request, and one for lack of budget does not count", async () => {
  const on = await askedOnce();
  await using _hub = on;
  for (const reason of [
    "host-shutdown",
    "runner-budget-exhausted",
    "runner-budget-exhausted",
    "host-shutdown",
    "runner-budget-exhausted",
  ] as const) {
    await on.claimAndGiveBack(reason);
    await on.read();
    expect(on.due()).toEqual([PULL]);
  }
  await on.claimAndGiveBack("host-shutdown");
  await on.read();
  expect(on.due()).toEqual([]);

  // The next press is a request of its own, with the same bound.
  const again = await snapshot(on.hub);
  expect((await oneMore(on, again, "next", on.alice)).status).toBe(200);
  await on.read();
  await on.claimAndGiveBack("host-shutdown");
  await on.read();
  expect(on.due()).toEqual([PULL]);
});

test("the third refusal at the source ends a request", async () => {
  const on = await askedOnce();
  await using _hub = on;
  for (const due of [[PULL], [PULL], []]) {
    await on.refuseAtSource();
    await on.read();
    expect(on.due()).toEqual(due);
  }
  expect((await snapshot(on.hub)).card).toBeDefined();
});

test.each(["before", "after"] as const)(
  "a stop ends a request %s its round is given back, and its release revives none",
  async (when) => {
    const on = await askedOnce();
    await using _hub = on;
    const { hub, scratch, alice } = on;
    expect(await on.offer()).toMatchObject({ ok: true, changed: true });
    await on.claim();
    if (when === "after") await on.giveBack("host-shutdown");
    expect((await stopHere(on, "stop", alice)).status).toBe(200);
    if (when === "before") await on.giveBack("host-shutdown");
    scratch.advance(1);
    expect((await release(on, await snapshot(hub), alice)).status).toBe(200);
    await on.read();
    expect(on.due()).toEqual([]);
    expect((await snapshot(hub)).card).toBeDefined();
  },
);

test("another head ends a request whose round was given back", async () => {
  const on = await askedOnce();
  await using _hub = on;
  await on.claimAndGiveBack("host-shutdown");
  await on.read("open", HEAD_B);
  await on.read();
  expect(on.due()).toEqual([]);
});
