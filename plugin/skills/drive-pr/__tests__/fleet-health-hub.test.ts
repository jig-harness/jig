/**
 * Fleet-health's reads of the hub's copies: when a copy is served, how the
 * batches are asked, and that a pull request the hub misses is still read on
 * GitHub, never dropped.
 */
import { expect, test } from "bun:test";
import type { HubHeld } from "../../../dispatch/lib/hub-tick.ts";
import { runFleetHealth } from "../scripts/fleet-health.ts";
import {
  type HubReader,
  heldFor,
  heldPull,
  readHeldPulls,
} from "../scripts/lib/fleet-health-hub.ts";
import { AT, listing, OPTS, runDeps } from "./fleet-health-run-fixtures.ts";

const NEWER = Date.parse(AT) + 6_000;
const NOW = NEWER + 60_000;
const sha = (c: string) => c.repeat(40);

function copy(
  over: Record<string, unknown> = {},
  confirmedAt = NEWER,
): HubHeld {
  const facts: HubHeld["facts"] = {
    pullReadIncomplete: { value: false, confirmedAt },
    commentsHeld: { value: true, confirmedAt },
    "comment:5": {
      value: {
        body: "hello",
        url: "u",
        author: "someone",
        association: "NONE",
      },
      confirmedAt,
    },
    "review:1": {
      value: { state: "approved", author: "b", commit: sha("a") },
      confirmedAt,
    },
    "review:2": {
      value: { state: "commented", author: "b", commit: sha("a") },
      confirmedAt,
    },
    "review:3": {
      value: { state: "commented", author: "b", commit: null },
      confirmedAt,
    },
  };
  for (const [name, value] of Object.entries(over))
    facts[name] = { value, confirmedAt };
  return { target: "pull:1", open: true, confirmedAt, facts };
}

test("a whole copy confirmed after the last update serves its distinct reviewed commits and comments", () => {
  const held = heldPull(copy(), listing(1), NOW);
  expect(held?.reviewedHeads).toBe(2);
  expect(held?.comments?.map((c) => c.id)).toEqual([5]);
});

test("no review facts is zero reviewed commits", () => {
  const bare = copy();
  for (const name of ["review:1", "review:2", "review:3"])
    delete bare.facts[name];
  expect(heldPull(bare, listing(1), NOW)?.reviewedHeads).toBe(0);
});

test("a copy that is incomplete, unmarked or older than the pull request's last update is not held", () => {
  expect(
    heldPull(copy({ pullReadIncomplete: "comments" }), listing(1), NOW),
  ).toBeNull();
  const unmarked = copy();
  delete unmarked.facts.pullReadIncomplete;
  expect(heldPull(unmarked, listing(1), NOW)).toBeNull();
  expect(heldPull(copy({}, Date.parse(AT) - 1), listing(1), NOW)).toBeNull();
  expect(
    heldPull({ ...copy(), confirmedAt: null }, listing(1), NOW),
  ).toBeNull();
});

test("reviews written before the copy kept the commit are not served, comments still are", () => {
  const old = copy({ "review:1": { state: "approved", author: "b" } });
  const held = heldPull(old, listing(1), NOW);
  expect(held?.reviewedHeads).toBeNull();
  expect(held?.comments).not.toBeNull();
});

test("comments the copy does not hold whole are not served, reviews still are", () => {
  const held = heldPull(copy({ commentsHeld: false }), listing(1), NOW);
  expect(held?.comments).toBeNull();
  expect(held?.reviewedHeads).toBe(2);
});

const READER: HubReader = {
  target: { url: "https://hub.example", fingerprint: "f".repeat(64) },
  credential: "c".repeat(43),
  repository: "o/r",
};

type Slot = HubHeld | null | "deferred" | "oversized";

/** A fake `callHub` answering each target from `slots`, recording the target lists it was asked. */
function fakeHub(slots: (pull: number, ask: number) => Slot) {
  const asked: number[][] = [];
  const call = (async (_t: unknown, _name: string, body: unknown) => {
    const targets = (body as { targets: Array<{ pull: number }> }).targets;
    const pulls = targets.map((t) => t.pull);
    asked.push(pulls);
    const ask = asked.filter((a) => a.some((n) => pulls.includes(n))).length;
    return {
      ok: true,
      value: {
        body: { targets: pulls.map((n) => slots(n, ask)) },
        fingerprint: "f",
      },
    };
  }) as unknown as typeof import("../../../hub/host/client.ts").callHub;
  return { asked, call };
}

test("pull requests are asked in batches of at most 25", async () => {
  const listings = Array.from({ length: 60 }, (_, i) => listing(i + 1));
  const hub = fakeHub(() => copy());
  const { held, unavailable } = await readHeldPulls(
    READER,
    listings,
    undefined,
    hub.call,
    NOW,
  );
  expect(hub.asked.map((a) => a.length)).toEqual([25, 25, 10]);
  expect(held.size).toBe(60);
  expect(unavailable).toBeNull();
});

test("a deferred copy is asked once more; an oversized one, or one still deferred, is not held", async () => {
  const hub = fakeHub((pull, ask) =>
    pull === 1
      ? ask === 1
        ? "deferred"
        : copy()
      : pull === 2
        ? "oversized"
        : pull === 3
          ? "deferred"
          : null,
  );
  const { held } = await readHeldPulls(
    READER,
    [1, 2, 3, 4].map((n) => listing(n)),
    undefined,
    hub.call,
    NOW,
  );
  expect([...held.keys()]).toEqual([1]);
  expect(hub.asked).toEqual([
    [1, 2, 3, 4],
    [1, 3],
  ]);
});

test("a failed call stops further calls and says why", async () => {
  let calls = 0;
  const call = (async () => {
    calls += 1;
    return { ok: false, failure: { code: "unreachable", reason: "no route" } };
  }) as unknown as typeof import("../../../hub/host/client.ts").callHub;
  const listings = Array.from({ length: 60 }, (_, i) => listing(i + 1));
  const { held, unavailable } = await readHeldPulls(
    READER,
    listings,
    undefined,
    call,
  );
  expect(calls).toBe(1);
  expect(held.size).toBe(0);
  expect(unavailable).toBe("unreachable: no route");
});

test("no call starts once the deadline has passed", async () => {
  const hub = fakeHub(() => copy());
  const stop = new AbortController();
  stop.abort();
  const { held } = await readHeldPulls(
    READER,
    [listing(1)],
    stop.signal,
    hub.call,
  );
  expect(hub.asked).toEqual([]);
  expect(held.size).toBe(0);
});

test("a run reads reviews and ledger comments from the hub for the pull requests it holds, and on GitHub for the rest", async () => {
  const heads: number[] = [];
  const ledgers: Array<[number, readonly unknown[] | undefined]> = [];
  const deps = runDeps([listing(1), listing(2)], {
    heldPulls: async () => ({
      held: new Map([[1, { reviewedHeads: 0, comments: [{ id: 5 }] }]]),
      unavailable: null,
    }),
    reviewedHeads: async (pr) => {
      heads.push(pr);
      return 0;
    },
    driveRearms: async (pr, _signal, held) => {
      ledgers.push([pr, held]);
      return [];
    },
  });
  const { report } = await runFleetHealth(OPTS, deps);
  expect(heads).toEqual([2]);
  expect(ledgers).toEqual([
    [1, [{ id: 5 }]],
    [2, undefined],
  ]);
  // The hub answered, so no unreachable-hub caveat — but the figures a copy
  // served are lower bounds, and the report says so beside them.
  const caveats = report.caveats.join(" ");
  expect(caveats).not.toContain("the hub could not be read");
  expect(caveats).toContain("LOWER BOUNDS");
  expect(caveats).toContain("1 pull request(s) the hub's copy served");
});

test("a held part the hub lacks is read on GitHub: reviews held without comments, comments held without reviews", async () => {
  const heads: number[] = [];
  const ledgers: Array<readonly unknown[] | undefined> = [];
  const deps = runDeps([listing(1), listing(2)], {
    heldPulls: async () => ({
      held: new Map([
        [1, { reviewedHeads: 0, comments: null }],
        [2, { reviewedHeads: null, comments: [] }],
      ]),
      unavailable: null,
    }),
    reviewedHeads: async (pr) => {
      heads.push(pr);
      return 0;
    },
    driveRearms: async (_pr, _signal, held) => {
      ledgers.push(held);
      return [];
    },
  });
  await runFleetHealth(OPTS, deps);
  expect(heads).toEqual([2]);
  expect(ledgers).toEqual([undefined, []]);
});

test("an unreachable hub is a caveat: every pull request is still read directly, none is dropped, no gap is added", async () => {
  const heads: number[] = [];
  const baseline = await runFleetHealth(
    OPTS,
    runDeps([listing(1), listing(2)]),
  );
  const deps = runDeps([listing(1), listing(2)], {
    heldPulls: async () => ({
      held: new Map(),
      unavailable: "unreachable: no route",
    }),
    reviewedHeads: async (pr) => {
      heads.push(pr);
      return 0;
    },
  });
  const { report } = await runFleetHealth(OPTS, deps);
  expect(heads).toEqual([1, 2]);
  expect(report.caveats.join(" ")).toContain(
    "the hub could not be read (unreachable: no route), so the pull requests it did not answer were read on GitHub",
  );
  expect(report.gaps).toEqual(baseline.report.gaps);
  expect(report.prs).toEqual(baseline.report.prs);
});

test("a copy confirmed within the same second as the last update is not held; one a margin later is", () => {
  const updated = Date.parse(AT);
  expect(heldPull(copy({}, updated + 500), listing(1), NOW)).toBeNull();
  expect(heldPull(copy({}, updated + 6_000), listing(1), NOW)).not.toBeNull();
});

test("an open pull request's copy confirmed 11 minutes ago is not held; a merged one confirmed long ago is", () => {
  const confirmed = Date.parse(AT) + 6_000;
  const now = confirmed + 11 * 60_000;
  expect(heldPull(copy({}, confirmed), listing(1), now)).toBeNull();
  const merged = { ...listing(1), state: "MERGED" as const };
  expect(
    heldPull(copy({}, confirmed), merged, now + 86_400_000),
  ).not.toBeNull();
});

test("when a later batch fails, earlier answers are served and the caveat says only the unanswered were read on GitHub", async () => {
  const first = Array.from({ length: 25 }, (_, i) => listing(i + 1));
  const listings = [...first, listing(26)];
  let calls = 0;
  const call = (async (_t: unknown, _n: string, body: unknown) => {
    calls += 1;
    if (calls > 1)
      return {
        ok: false,
        failure: { code: "unreachable", reason: "no route" },
      };
    const targets = (body as { targets: unknown[] }).targets;
    return {
      ok: true,
      value: { body: { targets: targets.map(() => copy()) }, fingerprint: "f" },
    };
  }) as unknown as typeof import("../../../hub/host/client.ts").callHub;
  const result = await readHeldPulls(READER, listings, undefined, call, NOW);
  expect(result.held.size).toBe(25);
  const caveats: string[] = [];
  await heldFor(
    { heldPulls: async () => result, reviewedHeads: async () => 0 },
    listings,
    false,
    caveats,
  );
  expect(caveats).toEqual([
    "the hub could not be read (unreachable: no route), so the pull requests it did not answer were read on GitHub",
  ]);
});

test("no hub caveat is added once the run's deadline has passed", async () => {
  const stop = new AbortController();
  stop.abort();
  const caveats: string[] = [];
  await heldFor(
    {
      heldPulls: async () => ({ held: new Map(), unavailable: "x" }),
      reviewedHeads: async () => 0,
      signal: stop.signal,
    },
    [listing(1)],
    false,
    caveats,
  );
  expect(caveats).toEqual([]);
});

test("servedCount counts each pull request a copy served either part of, once", async () => {
  const reads = await heldFor(
    {
      heldPulls: async () => ({
        held: new Map([
          [1, { reviewedHeads: 1, comments: [{ id: 5 }] }],
          [2, { reviewedHeads: null, comments: null }],
          [3, { reviewedHeads: 2, comments: null }],
        ]),
        unavailable: null,
      }),
      reviewedHeads: async () => 0,
    },
    [listing(1), listing(2), listing(3)],
    false,
    [],
  );
  expect(reads.servedCount()).toBe(0);
  expect(await reads.reviewedHeads(1)).toBe(1);
  expect(await reads.reviewedHeads(2)).toBe(0);
  expect(reads.comments(1)).toEqual([{ id: 5 }]);
  expect(reads.comments(2)).toBeUndefined();
  expect(reads.servedCount()).toBe(1);
  expect(await reads.reviewedHeads(3)).toBe(2);
  expect(reads.servedCount()).toBe(2);
});
