// Scope: a Jira issue that Jira cannot show keeps back only itself. The Hub's
// own pickup loop runs on simulated time over a real loopback server.
import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { issueTarget } from "../../packages/hub/src/intake/index.ts";
import { createPickupConfirmation } from "../../packages/hub/src/program/pickup-confirmation.ts";
import { startPickups } from "../../packages/hub/src/program/pickups.ts";
import {
  blockedBy,
  type JiraRequest,
  openJiraHub,
  PROJECT_ID,
  status,
} from "./hub-jira-fixture.ts";
import {
  itemOf,
  lost,
  meetClocks,
  MINUTE,
  optionsOf,
  put,
  refused,
  SECOND,
  started,
  together,
  wait,
  type World,
} from "./hub-jira-offers.ts";
import { HubFixtureError } from "./hub-server-data.ts";

// A busy machine takes longer to answer over the loopback.
setDefaultTimeout(180_000);

const URGENT = { priority: { id: "1", name: "Highest" } };
const LATER = { priority: { id: "5", name: "Lowest" } };
const DONE = { labels: [], status: status("done") };
const WELL = [80, 81];
const NEW = 90;

type Later = (ms: number) => Promise<undefined>;
type Answer = (later: Later) => Response | Promise<Response>;
const limited = (seconds?: number) =>
  new Response("{}", {
    status: 429,
    headers: seconds === undefined ? {} : { "retry-after": String(seconds) },
  });
const SICK: Readonly<Record<string, Answer>> = {
  "a 500": () => refused(500),
  "a 503": () => refused(503),
  "no answer": async (later) => {
    await later(10 * MINUTE);
    return refused(500);
  },
  "an answer that breaks off": lost,
  "a 429 without a time": () => limited(),
  "a 429 that names 30 seconds": () => limited(30),
};

const numbersTo = (count: number) =>
  Array.from({ length: count }, (_, index) => index + 1);

/** The Hub with its own loop. `sick` never get an answer they could use. */
async function openSick(
  sick: readonly number[],
  answer: Answer,
  prepare: (world: World) => void,
  blockers: readonly number[] = [],
) {
  const stack = new AsyncDisposableStack();
  const world = stack.use(await openJiraHub());
  const { jira, clock, hub } = world;
  jira.state.nowMs = clock.wallMs;
  prepare(world);
  for (const number of WELL) put(world, number);
  // The Hub stores an issue while it is open, and then hears that it closed.
  for (const number of blockers) put(world, number, { labels: [] });
  stack.use(await started(world, [...sick, ...WELL, ...blockers]));
  for (const number of blockers) put(world, number, DONE);
  await world.pass(
    () =>
      blockers.every((number) => itemOf(world, number)?.workflow === "done"),
    20 * MINUTE,
  );
  await wait(world, 20 * SECOND);
  // Every limit runs on the Hub's simulated time.
  const limits = stack.use(spyOn(AbortSignal, "timeout"));
  limits.mockImplementation((ms) => {
    const ended = new AbortController();
    void clock.sleep(ms).then(() => ended.abort());
    return ended.signal;
  });
  // A request that Jira is slow to answer does not hold up the time.
  const closing = new AbortController();
  let slow = 0;
  const later: Later = async (ms) => {
    slow += 1;
    await clock.sleep(ms, closing.signal);
    slow -= 1;
  };
  const pass = async (ms: number) => {
    const until = clock.monotonicMs() + ms;
    while (clock.monotonicMs() < until) {
      await clock.advance(Math.min(250, until - clock.monotonicMs()));
      meetClocks(world);
      // Nor does it run on while the Hub waits for its real disk.
      do await Bun.sleep(2);
      while (world.inFlight() > slow || hub.hub.isWriting());
    }
  };
  const items = new Set(sick.map((number) => String(20_000 + number)));
  const heal = () => {
    jira.state.override = undefined;
  };
  jira.state.override = ({ item }) =>
    items.has(item) ? answer(later) : undefined;
  await together(world, SECOND);
  const beganMs = clock.monotonicMs();
  const seconds = () => (clock.monotonicMs() - beganMs) / SECOND;
  const offeredAt = new Map<number, number>();
  const offerWork = hub.hub.offerWork.bind(hub.hub);
  const offered = stack.use(spyOn(hub.hub, "offerWork"));
  offered.mockImplementation(async (terms) => {
    const answered = await offerWork(terms);
    const number = Number(terms.workId.split(":").at(-1)) - 20_000;
    if (answered.ok && !offeredAt.has(number)) offeredAt.set(number, seconds());
    return answered;
  });
  const from = jira.requests.length;
  const { confirm } = optionsOf(world).source.refresher;
  if (!confirm) throw new HubFixtureError("the Hub reads nothing again");
  const tries = new Map<string, number>();
  const confirms = stack.use(
    spyOn(optionsOf(world).source.refresher, "confirm"),
  );
  confirms.mockImplementation(async (target, signal) => {
    const read = await confirm(target, signal);
    const isSent = read?.kind !== "unread" || read.sent !== false;
    if (isSent) tries.set(target.target, (tries.get(target.target) ?? 0) + 1);
    return read;
  });
  let defects = 0;
  const start = () =>
    startPickups({
      ...optionsOf(world),
      clock,
      onDefect: () => {
        defects += 1;
      },
    });
  let loop = start();
  stack.defer(() => loop?.[Symbol.asyncDispose]());
  stack.defer(() => closing.abort());
  return {
    world,
    pass,
    later,
    offeredAt,
    seconds,
    heal,
    async restartPickups() {
      await loop?.[Symbol.asyncDispose]();
      loop = start();
    },
    /** How often the issue was read for an offer. */
    triesOf: (number: number) =>
      tries.get(issueTarget(PROJECT_ID, String(20_000 + number))) ?? 0,
    defects: () => defects,
    since: (isWanted: (request: JiraRequest) => boolean) =>
      jira.requests.slice(from).filter(isWanted).length,
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

const isSearch = ({ path }: JiraRequest) => path.includes("/search/");

/** What the sick issues must not hold up, over twelve minutes. */
async function expectOthersServed(
  hub: Awaited<ReturnType<typeof openSick>>,
  withinSeconds: number,
) {
  const { world, pass, offeredAt, seconds, since } = hub;
  await pass(10 * SECOND);
  put(world, NEW);
  let seenAt = Infinity;
  while (seconds() < 12 * 60) {
    await pass(5 * SECOND);
    if (itemOf(world, NEW)) seenAt = Math.min(seenAt, seconds());
  }
  for (const number of WELL)
    expect(offeredAt.get(number) ?? Infinity).toBeLessThanOrEqual(
      withinSeconds,
    );
  expect(seenAt).toBeLessThanOrEqual(330);
  // The listing asks every five minutes.
  expect(since(isSearch)).toBeGreaterThanOrEqual(2);
  expect(hub.defects()).toBe(0);
}

for (const [name, answer] of Object.entries(SICK))
  for (const count of [1, 10])
    test(`${count} sick with ${name} do not hold up the others`, async () => {
      const sick = numbersTo(count);
      await using hub = await openSick(sick, answer, (world) => {
        for (const number of sick) put(world, number, URGENT);
      });
      // A 429 without a time holds nobody else back.
      await expectOthersServed(hub, name.includes("without") ? 25 : 120);
      for (const number of sick) {
        expect(hub.offeredAt.has(number)).toBe(false);
        // The next tries come after about 1, 3 and 7 minutes.
        expect(hub.triesOf(number)).toBeLessThanOrEqual(4);
      }
    });

test("a sick issue that comes last holds nothing up either", async () => {
  await using hub = await openSick(
    [1],
    () => refused(500),
    (world) => put(world, 1, LATER),
  );
  await expectOthersServed(hub, 120);
});

test("a sick blocker keeps back only the issue that waits for it", async () => {
  await using hub = await openSick(
    [6],
    () => refused(500),
    (world) =>
      put(world, 1, {
        ...URGENT,
        issuelinks: [blockedBy("20006", "PROJ-6")],
      }),
    [6],
  );
  await expectOthersServed(hub, 120);
  expect(hub.offeredAt.has(1)).toBe(false);
  expect(hub.triesOf(6)).toBeLessThanOrEqual(4);
});

test("the wait doubles, and a healed issue is offered at its next try", async () => {
  await using hub = await openSick(
    [1],
    () => refused(500),
    (world) => put(world, 1, URGENT),
  );
  const { pass, offeredAt, triesOf } = hub;
  const triesBy = async (minutes: number) => {
    await pass(minutes * MINUTE - hub.seconds() * SECOND);
    return triesOf(1);
  };
  expect(await triesBy(0.5)).toBe(1);
  expect(await triesBy(2)).toBe(2);
  expect(await triesBy(4)).toBe(3);
  hub.heal();
  // The fourth try is due seven minutes after the first.
  await pass(4 * MINUTE);
  expect(offeredAt.get(1)).toBeGreaterThan(6.9 * 60);
  expect(offeredAt.get(1)).toBeLessThanOrEqual(7.5 * 60);
});

test("the wait of a sick issue ends at an hour", async () => {
  let nowMs = 0;
  const workId = "issue:site:10001:20001";
  const confirmation = createPickupConfirmation({
    storage: {} as never,
    source: {
      jira: { organizationId: "site", readsBeforeOffer: true },
      refresher: {
        confirm: async () => ({
          kind: "unread",
          reason: "server-fault",
          holdUntilAtMs: null,
          sent: true,
        }),
      },
    } as never,
    clock: { wallMs: () => nowMs },
    retryMs: MINUTE,
  });
  const waits: number[] = [];
  for (let tries = 0; tries < 9; tries += 1) {
    confirmation.begins(new AbortController().signal);
    await confirmation.confirm({ partition: "tracker:site", target: "issue" }, {
      workId,
      item: {},
      watermark: 1,
    } as never);
    const nextMs = confirmation.retryAtMs() ?? 0;
    waits.push((nextMs - nowMs) / MINUTE);
    nowMs = nextMs;
  }
  expect(waits).toEqual([1, 2, 4, 8, 16, 32, 60, 60, 60]);
});

test("a pickup that starts again tries a sick issue at once", async () => {
  await using hub = await openSick(
    [1],
    () => refused(500),
    (world) => put(world, 1, URGENT),
  );
  await hub.pass(4 * MINUTE);
  expect(hub.triesOf(1)).toBe(3);
  await hub.restartPickups();
  await hub.pass(30 * SECOND);
  expect(hub.triesOf(1)).toBe(4);
});

test("many blockers of a slow Jira are read side by side within the limit", async () => {
  const blockers = numbersTo(64).map((number) => 100 + number);
  await using hub = await openSick(
    [1, ...blockers],
    () => refused(500),
    (world) =>
      put(world, 1, {
        ...URGENT,
        issuelinks: blockers.map((number) =>
          blockedBy(String(20_000 + number), `PROJ-${number}`),
        ),
      }),
    blockers,
  );
  const { world, offeredAt } = hub;
  let open = 0;
  let most = 0;
  world.jira.state.override = async ({ item }) => {
    if (!item) return undefined;
    open += 1;
    most = Math.max(most, open);
    await hub.later(SECOND / 2);
    open -= 1;
    return undefined;
  };
  await hub.pass(3 * MINUTE);
  expect(offeredAt.has(1)).toBe(true);
  expect(most).toBeGreaterThan(1);
  expect(most).toBeLessThanOrEqual(8);
});

test("a Jira that fails for every issue is not asked for all of them at once", async () => {
  const sick = numbersTo(40);
  await using hub = await openSick(
    sick,
    () => refused(500),
    (world) => {
      for (const number of sick) put(world, number, URGENT);
    },
  );
  await hub.pass(8 * SECOND);
  // Ten issues, each asked twice, and then a pause.
  expect(hub.since(({ item }) => item !== "")).toBeLessThanOrEqual(20);
  hub.heal();
  await hub.pass(4 * MINUTE);
  expect(hub.offeredAt.size).toBeGreaterThan(0);
});
