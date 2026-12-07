/**
 * The redrive job across scans that stop early: it resumes at the older
 * pages it did not reach, keeps the cap of three over what each scan reads,
 * and reads a waiting delivery's original before it asks.
 */
import { afterEach, expect, test } from "bun:test";
import { ok } from "../../../shared/outcome.ts";
import type { FailureClass } from "../../../shared/outbound/failure.ts";
import type { OutboundRequest } from "../outbound.ts";
import { FIRST_PAGE, REDRIVE_JOB, redriveHandler } from "../redrive.ts";
import type { UnitContext } from "../unit.ts";
import { context, entry, fakeGithub } from "./redrive-fakes.ts";
import { type IntakeHarness, intakeHarness } from "./webhook-harness.ts";

let harness: IntakeHarness;
afterEach(() => harness.close());

/** Runs the redrive job once over `github`, as run `holder`. */
function runRedrive(github: ReturnType<typeof fakeGithub>, holder?: string) {
  return redriveHandler(
    { ...harness.ports, outbound: github },
    { configured: true, ...(holder === undefined ? {} : { holder }) },
  )(context(), { job: REDRIVE_JOB, dueAt: 0 });
}

test("a scan that runs out of time goes on from the older page it did not reach", async () => {
  harness = intakeHarness();
  const start = harness.ports.clock.now();
  const second = "/app/hook/deliveries?per_page=100&cursor=2";
  const third = "/app/hook/deliveries?per_page=100&cursor=3";
  const pages: Parameters<typeof fakeGithub>[0] = {
    [FIRST_PAGE]: {
      entries: [
        entry(5, "g-head", "OK", start - 1000),
        entry(6, "g-below", "OK", start - 1500),
      ],
      next: second,
    },
    [second]: {
      entries: [entry(4, "g-middle", "OK", start - 2000)],
      next: third,
    },
    [third]: {
      entries: [entry(3, "g-old", "Timed out", start - 3000)],
      next: null,
    },
  };
  const github = fakeGithub(pages);
  // Two pages use up the time a run has for its scan.
  const slow = {
    ...github,
    async call(context: UnitContext, request: OutboundRequest) {
      const result = await github.call(context, request);
      if (request.method === "GET") harness.ports.advance(80_000);
      return result;
    },
  };
  expect(await runRedrive(slow)).toEqual(ok(undefined));
  expect(github.posts()).toEqual([]);
  harness.ports.advance(10 * 60_000);
  expect(await runRedrive(slow)).toEqual(ok(undefined));
  expect(github.asked.map((request) => request.path)).toEqual([
    FIRST_PAGE,
    second,
    FIRST_PAGE,
    third,
    "/app/hook/deliveries/3/attempts",
  ]);
});

test("new attempts sharing the earlier scan's newest time are read before it resumes", async () => {
  harness = intakeHarness();
  const at = harness.ports.clock.now() - 1000;
  const second = "/app/hook/deliveries?per_page=100&cursor=2";
  const third = "/app/hook/deliveries?per_page=100&cursor=3";
  const tied = "/app/hook/deliveries?per_page=100&cursor=tied";
  const pages: Parameters<typeof fakeGithub>[0] = {
    [FIRST_PAGE]: { entries: [entry(5, "g-head", "OK", at)], next: second },
    [second]: {
      entries: [entry(4, "g-middle", "OK", at - 1000)],
      next: third,
    },
    [third]: { fails: "server-fault" },
  };
  const github = fakeGithub(pages);
  await runRedrive(github, "run-1");
  const read = github.asked.length;
  // A second page's worth of attempts arrives at the same time as the head.
  pages[FIRST_PAGE] = { entries: [entry(7, "g-new", "OK", at)], next: tied };
  pages[tied] = {
    entries: [
      entry(6, "g-tied", "Timed out", at),
      entry(5, "g-head", "OK", at),
      entry(4, "g-middle", "OK", at - 1000),
    ],
    next: second,
  };
  pages[third] = { entries: [], next: null };
  harness.ports.advance(10 * 60_000);
  await runRedrive(github, "run-2");
  expect(github.asked.slice(read).map((request) => request.path)).toEqual([
    FIRST_PAGE,
    tied,
    third,
    "/app/hook/deliveries/6/attempts",
  ]);
});

test("a failed redelivery sharing the asked attempt's time is asked for too", async () => {
  harness = intakeHarness();
  const at = harness.ports.clock.now() - 1000;
  const pages: Parameters<typeof fakeGithub>[0] = {
    [FIRST_PAGE]: {
      entries: [entry(1, "g-same", "Timed out", at)],
      next: null,
    },
  };
  const github = fakeGithub(pages);
  await runRedrive(github, "run-1");
  pages[FIRST_PAGE] = {
    entries: [
      entry(2, "g-same", "Timed out", at, true),
      entry(1, "g-same", "Timed out", at),
    ],
    next: null,
  };
  harness.ports.advance(10 * 60_000);
  await runRedrive(github, "run-2");
  harness.ports.advance(10 * 60_000);
  await runRedrive(github, "run-3");
  expect(github.posts()).toEqual([
    "/app/hook/deliveries/1/attempts",
    "/app/hook/deliveries/2/attempts",
  ]);
});

test("partial scans keep a delivery's original time and its redelivery cap", async () => {
  harness = intakeHarness();
  const guid = "11111111-2222-4333-8444-555555555555";
  const older = "/app/hook/deliveries?per_page=100&cursor=older";
  const pages: Parameters<typeof fakeGithub>[0] = {
    [FIRST_PAGE]: {
      entries: [entry(1, guid, "Timed out", harness.ports.clock.now() - 1000)],
      next: null,
    },
    [older]: { fails: "server-fault" },
  };
  const github = fakeGithub(pages);
  expect(await runRedrive(github, "run-1")).toEqual(ok(undefined));
  const original = entry(
    1,
    guid,
    "Timed out",
    harness.ports.clock.now() - 1000,
  );
  const retries: ReturnType<typeof entry>[] = [];
  // Each retry is first seen by a scan that stops before the original.
  for (const id of [2, 3, 4]) {
    harness.ports.advance(10 * 60_000);
    const retry = entry(
      id,
      guid,
      "Timed out",
      harness.ports.clock.now() - 1000,
      true,
    );
    retries.unshift(retry);
    pages[FIRST_PAGE] = { entries: [retry], next: older };
    const sent = github.posts().length;
    await runRedrive(github, `run-${id}`);
    expect(github.posts()).toHaveLength(sent);
    pages[FIRST_PAGE] = { entries: [...retries, original], next: null };
    await runRedrive(github, `run-${id}-whole`);
  }
  expect(github.posts()).toEqual(
    [1, 2, 3].map((id) => `/app/hook/deliveries/${id}/attempts`),
  );
  expect(harness.events).toContainEqual(
    expect.objectContaining({
      name: "hub.webhook.redrive-given-up",
      fields: { delivery: guid, redeliveries: 3 },
    }),
  );
});

test("redeliveries the hub did not ask for count toward the cap of one it did ask for", async () => {
  harness = intakeHarness();
  const guid = "11111111-2222-4333-8444-555555555555";
  const older = "/app/hook/deliveries?per_page=100&cursor=older";
  const at = harness.ports.clock.now() - 1000;
  const original = entry(1, guid, "Timed out", at);
  const pages: Parameters<typeof fakeGithub>[0] = {
    [FIRST_PAGE]: { entries: [original], next: null },
    [older]: { fails: "server-fault" },
  };
  const github = fakeGithub(pages);
  await runRedrive(github, "run-1");
  const retry = (id: number) => entry(id, guid, "Timed out", at + id, true);
  // The hub asked once; a scan then reads only two of three retries.
  harness.ports.advance(10 * 60_000);
  pages[FIRST_PAGE] = { entries: [retry(4), retry(3)], next: older };
  await runRedrive(github, "run-2");
  pages[older] = { entries: [retry(2), original], next: null };
  harness.ports.advance(10 * 60_000);
  await runRedrive(github, "run-3");
  expect(github.posts()).toEqual(["/app/hook/deliveries/1/attempts"]);
});

test("an original read by an earlier run does not count the redeliveries made since", async () => {
  harness = intakeHarness();
  const guid = "11111111-2222-4333-8444-555555555555";
  const older = "/app/hook/deliveries?per_page=100&cursor=older";
  const at = harness.ports.clock.now() - 1000;
  const original = entry(1, guid, "Timed out", at);
  const pages: Parameters<typeof fakeGithub>[0] = {
    [FIRST_PAGE]: { entries: [original], next: null },
    [older]: { fails: "server-fault" },
  };
  const failures: Record<string, FailureClass> = { 1: "rate-limited" };
  const github = fakeGithub(pages, async (id) => failures[id]);
  await runRedrive(github, "run-1");
  const retry = (id: number) => entry(id, guid, "Timed out", at + id, true);
  // Three redeliveries followed; the next scan reads only the newest.
  harness.ports.advance(10 * 60_000);
  pages[FIRST_PAGE] = { entries: [retry(4)], next: older };
  await runRedrive(github, "run-2");
  pages[older] = { entries: [retry(3), retry(2), original], next: null };
  harness.ports.advance(10 * 60_000);
  await runRedrive(github, "run-3");
  expect(github.posts()).toEqual(["/app/hook/deliveries/1/attempts"]);
});

test.each([
  { above: [3], below: [2], posts: [] },
  { above: [], below: [2], posts: ["/app/hook/deliveries/4/attempts"] },
])(
  "a retry with no record of a request waits for its original attempt, counting redeliveries $above read before it and $below after",
  async ({ above, below, posts }) => {
    harness = intakeHarness();
    const now = harness.ports.clock.now();
    const original = now - 5 * 60_000;
    const ticks = (BigInt(original) * 10_000n + 122192928000000000n)
      .toString(16)
      .padStart(15, "0");
    const guid = `${ticks.slice(7)}-${ticks.slice(3, 7)}-1${ticks.slice(0, 3)}-8000-000000000000`;
    const retry = (id: number) =>
      entry(id, guid, "Timed out", original + id * 1000, true);
    const middle = "/app/hook/deliveries?per_page=100&cursor=middle";
    const older = "/app/hook/deliveries?per_page=100&cursor=older";
    const pages: Parameters<typeof fakeGithub>[0] = {
      [FIRST_PAGE]: { entries: [retry(4)], next: middle },
      [middle]: { entries: above.map(retry), next: older },
      [older]: { fails: "server-fault" },
    };
    const github = fakeGithub(pages);
    await runRedrive(github, "run-1");
    expect(github.posts()).toEqual([]);
    pages[older] = {
      entries: [...below.map(retry), entry(1, guid, "Timed out", original)],
      next: null,
    };
    harness.ports.advance(10 * 60_000);
    expect(await runRedrive(github, "run-2")).toEqual(ok(undefined));
    expect(github.posts()).toEqual([...posts]);
  },
);

test("a waiting delivery survives a checkpoint longer than the next scan budget", async () => {
  harness = intakeHarness();
  const start = harness.ports.clock.now();
  const middle = "/app/hook/deliveries?per_page=100&cursor=middle";
  const below = "/app/hook/deliveries?per_page=100&cursor=below";
  const older = "/app/hook/deliveries?per_page=100&cursor=older";
  const github = fakeGithub(
    {
      [FIRST_PAGE]: {
        entries: [
          entry(9, "g-head", "OK", start - 1000),
          entry(8, "g-next", "OK", start - 1500),
        ],
        next: middle,
      },
      [middle]: {
        entries: [entry(2, "g-waiting", "Timed out", start - 2000)],
        next: below,
      },
      [below]: {
        entries: [entry(1, "g-below", "OK", start - 3000)],
        next: older,
      },
      [older]: { fails: "server-fault" },
    },
    async () => (refusing ? "rate-limited" : undefined),
  );
  let refusing = true;
  await runRedrive(github, "run-1");
  refusing = false;
  harness.ports.advance(10 * 60_000);
  const from = github.asked.length;
  await runRedrive(
    {
      ...github,
      async call(context, request) {
        const result = await github.call(context, request);
        if (request.method === "GET") harness.ports.advance(80_000);
        return result;
      },
    },
    "run-2",
  );
  expect(github.asked.slice(from).map((request) => request.path)).toEqual([
    FIRST_PAGE,
    older,
    "/app/hook/deliveries/2/attempts",
  ]);
});
