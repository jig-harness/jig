// Scope: taking a Jira issue while others work on it: a change at every
// request of a claim, the Hub's own account used by hand, another server with
// the same account, random orders of all of it, and a whole Hub that keeps the
// issue locked. The clock is the test's own; nothing here waits.
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, spyOn, test } from "bun:test";
import type { Grant } from "../../packages/dispatcher/src/host/hub.ts";
import { mayStartLater } from "../../packages/dispatcher/src/host/lease.ts";
import {
  claimJiraIssue,
  type JiraClaimEnd,
  type JiraClaimRecord,
} from "../../packages/dispatcher/src/host/jira-claim.ts";
import { jiraClaimHub } from "../../packages/dispatcher/src/publisher/jira-claim-hub.ts";
import { createPickups } from "../../packages/hub/src/program/pickups.ts";
import * as F from "./hub-jira-fixture.ts";
import { type JiraActor, status } from "./hub-jira-rules.ts";
import { launch, launched, openLedger } from "./hub-effects-fixture.ts";
import { openJiraHub } from "./hub-jira-fixture.ts";
import { meetClocks, optionsOf, put, started } from "./hub-jira-offers.ts";
import { claim } from "./hub-offers-fixture.ts";
import {
  fetchWithoutConnections,
  ISSUE,
  leaseOf,
  nameOf,
  openClaimer,
  openSite,
  PERSON,
  REPO,
  RULE,
  settingsFor,
  type Site,
  US,
} from "./jira-claim-fixture.ts";

const direct = fetchWithoutConnections(fetch);
const requests = spyOn(globalThis, "fetch").mockImplementation(
  Object.assign(direct, { preconnect: fetch.preconnect }),
);
afterAll(() => requests.mockRestore());

const SLOW_MS = 60_000;
const MOVE = "POST transitions";

/** What a claim that nobody disturbs asks, one name for each request. */
async function undisturbed(): Promise<string[]> {
  await using site = openSite();
  using on = openClaimer(site);
  expect((await on.claim()).kind).toBe("claimed");
  return site.asked();
}

/** Does something right before the nth request is answered. */
function before(site: Site, nth: number, act: () => void) {
  site.at((_, count) => {
    if (count === nth) act();
  });
}
/** The writes from the nth request on. */
const writesFrom = (site: Site, nth: number) =>
  site
    .asked()
    .slice(nth - 1)
    .filter((name) => !name.startsWith("GET"));

const AUTHORS: [string, JiraActor | null][] = [
  ["a person", PERSON],
  ["an automation rule", RULE],
  ["an author without a name", null],
  ["the Hub's own account by hand", US],
];
/** Values that a claim neither finds nor writes. */
const OTHERS = {
  assignee: { assignee: PERSON },
  status: { status: status("done") },
};

for (const [who, author] of AUTHORS)
  test.each(["assignee", "status"] as const)(
    `${who} changes the %s before any request of a claim: no agent, and no further write`,
    async (field) => {
      const plain = await undisturbed();
      const read = plain.indexOf("GET changelog") + 1;
      for (let nth = 1; nth <= plain.length; nth += 1) {
        await using site = openSite();
        using on = openClaimer(site);
        before(site, nth, () => site.jira.change(ISSUE, OTHERS[field], author));
        const end = await on.claim();
        // Jira itself refuses the move of an issue that has left its status.
        const isRefused = field === "status" && plain[nth - 1] === MOVE;
        const isOurs = author === US && nth > read && !isRefused;
        expect({ nth, kind: end.kind }).toEqual({
          nth,
          kind: isOurs ? "project-stopped" : "ended",
        });
        // Only the write that was under way already.
        const underWay = plain[nth - 1]?.startsWith("GET") ? 0 : 1;
        expect(writesFrom(site, nth).length).toBeLessThanOrEqual(underWay);
        expect(on.told.length).toBe(isOurs ? 1 : 0);
        if (isOurs) expect(on.told[0]?.reason).toBe("unexplained-change");
      }
    },
    SLOW_MS,
  );

test("a change after the claim is seen by the last look before the launch", async () => {
  for (const author of [PERSON, RULE, null, US])
    for (const change of Object.values(OTHERS)) {
      await using site = openSite();
      using on = openClaimer(site);
      const end = await on.claim();
      if (end.kind !== "claimed") throw new TypeError(end.reason);
      site.jira.change(ISSUE, change, author);
      expect((await end.lastLook()).kind).toBe(
        author === US ? "project-stopped" : "ended",
      );
    }
});

test("a change that was taken back again still ends the claim, whatever its times say", async () => {
  await using site = openSite();
  using on = openClaimer(site);
  const end = await on.claim();
  if (end.kind !== "claimed") throw new TypeError(end.reason);
  // Dated before the claim's own changes, as by another clock.
  const real = site.jira.state.nowMs;
  site.jira.state.nowMs = () => real() - 3_600_000;
  site.jira.change(ISSUE, { assignee: null }, PERSON);
  site.jira.change(ISSUE, { assignee: US }, PERSON);
  site.jira.state.nowMs = real;
  expect(await end.lastLook()).toMatchObject({ kind: "ended" });
});

test("a change that the history shows late keeps the agent from starting", async () => {
  const plain = await undisturbed();
  for (let nth = 1; nth <= plain.length; nth += 1) {
    await using site = openSite();
    using on = openClaimer(site);
    before(site, nth, () =>
      site.jira.change(ISSUE, { assignee: PERSON }, PERSON, {
        visibleAtMs: site.now() + 40_000,
      }),
    );
    const { kind } = await on.claim();
    expect({ nth, kind }).toEqual({ nth, kind: "ended" });
  }
});

test(
  "an issue that is moved or held during the claim is written to no more",
  async () => {
    const plain = await undisturbed();
    const acts = [
      ({ jira }: Site) => {
        const issue = jira.issues.get(ISSUE);
        if (issue) jira.put({ ...issue, projectId: F.OTHER_PROJECT_ID });
      },
      ({ jira }: Site) => jira.change(ISSUE, { labels: ["jig:hold"] }, PERSON),
    ];
    for (const act of acts)
      for (let nth = 1; nth <= plain.length; nth += 1) {
        await using site = openSite();
        using on = openClaimer(site);
        before(site, nth, () => act(site));
        expect({ nth, kind: (await on.claim()).kind }).toEqual({
          nth,
          kind: "ended",
        });
        const underWay = plain[nth - 1]?.startsWith("GET") ? 0 : 1;
        expect(writesFrom(site, nth).length).toBeLessThanOrEqual(underWay);
      }
  },
  SLOW_MS,
);

/** Numbers that look random and are the same in every run. */
function dice(seed: number) {
  let state = seed * 2_654_435_761;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
  return {
    chance: (part: number) => next() < part,
    of: <T>(some: readonly T[]): T =>
      some[Math.floor(next() * some.length)] as T,
  };
}

/** Lets some writes lose their answer, before or after Jira applied them, and
 * some requests meet a limit. */
function trouble(
  site: Site,
  roll: ReturnType<typeof dice>,
  part: number,
  onLost: () => void = () => undefined,
) {
  const { state } = site.jira;
  state.historyLagMs = roll.of([0, 0, 0, 1_500, 20_000]);
  const isLost = () => {
    const isIt = roll.chance(part);
    if (isIt) onLost();
    return isIt;
  };
  const silence = () => new Response(null, { status: 503 });
  state.beforeWrite = () => (isLost() ? silence() : undefined);
  state.afterWrite = () => (isLost() ? silence() : undefined);
  site.at(() =>
    roll.chance(part / 4) ? new Response(null, { status: 429 }) : undefined,
  );
}

/** Every history entry of the issue, however late Jira shows it. */
async function wholeHistory(site: Site) {
  site.advance(86_400_000);
  const url = `${site.jira.url}ex/jira/${F.CLOUD_ID}/rest/api/3/issue/${ISSUE}/changelog`;
  site.jira.state.override = undefined;
  const headers = { Authorization: `Bearer ${F.JIRA_TOKEN}` };
  const answer = await fetch(url, { headers });
  const { values } = (await answer.json()) as {
    values: {
      id: string;
      created: string;
      author?: { accountId: string };
      items: { fieldId: string }[];
    }[];
  };
  return values;
}

test(
  "random orders: no agent starts when the visible history has another's change",
  async () => {
    const met: Record<string, number> = {};
    let spoiled = 0;
    for (let seed = 1; seed <= 400; seed += 1) {
      const roll = dice(seed);
      await using site = openSite();
      using on = openClaimer(site);
      let lost = 0;
      trouble(site, roll, 0.04, () => {
        lost += 1;
      });
      const events = new Map<string, number>();
      site.at(() => {
        if (!roll.chance(0.05)) return;
        const change = roll.of([
          { assignee: PERSON },
          { assignee: null },
          { assignee: US },
          { status: status("new") },
          { status: status("indeterminate") },
          { summary: `Name ${seed}` },
        ]);
        const visibleAtMs = site.now() + roll.of([0, 0, 3_000, 50_000, 9e6]);
        site.jira.change(ISSUE, change, roll.of([PERSON, RULE, null, US]), {
          visibleAtMs,
        });
        events.set(
          F.jiraTime(site.now(), site.jira.state.timeZone),
          visibleAtMs,
        );
        // No write of the claim has the same time.
        site.advance(1);
      });
      const end = await on.claim();
      met[end.kind] = (met[end.kind] ?? 0) + 1;
      const lastRead = site.jira.requests.findLast(
        (request) => nameOf(request) === "GET changelog",
      );
      const { intent } = on.record;
      // A change by our own account that equals a write without an answer can't be
      // told from it; the marker and the Hub's lease guard against that.
      const isDoubtful = lost > 0;
      const foreign = (await wholeHistory(site)).filter(
        ({ id, created, items, author }) =>
          !(isDoubtful && author?.accountId === US.accountId) &&
          (events.get(created) ?? Infinity) <= (lastRead?.atMs ?? 0) + 10 &&
          !intent?.seenEntryIds.includes(id) &&
          items.some(({ fieldId }) => ["assignee", "status"].includes(fieldId)),
      );
      if (foreign.length > 0) spoiled += 1;
      if (end.kind !== "claimed") continue;
      expect({ seed, foreign }).toEqual({ seed, foreign: [] });
      const issue = site.jira.issues.get(ISSUE);
      expect({ seed, fields: issue?.fields }).toMatchObject({
        seed,
        fields: { assignee: US, status: { id: "3" } },
      });
      const names = site.writes();
      const isOnce = (name: string) =>
        names.filter((one) => one === name).length === 1;
      // A second one follows only a limit, which applied nothing.
      if (!names.every(isOnce)) expect(on.waits.length).toBeGreaterThan(0);
    }
    // Both were met often, so the loop proves something.
    expect(met.claimed).toBeGreaterThan(60);
    expect(spoiled).toBeGreaterThan(60);
  },
  SLOW_MS,
);

/** Runs several claims on one site, one request at a time, in an order that
 * the dice choose. */
async function interleaved(
  site: Site,
  roll: ReturnType<typeof dice>,
  claims: readonly (() => Promise<JiraClaimEnd>)[],
) {
  let active = claims.length;
  const waiting: (() => void)[] = [];
  const release = () => {
    if (waiting.length === 0 || waiting.length < active) return;
    const next = roll.of(waiting);
    waiting.splice(waiting.indexOf(next), 1);
    next();
  };
  site.at(async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    waiting.push(resolve);
    release();
    await promise;
  });
  return await Promise.all(
    claims.map(async (claim) => {
      try {
        return (await claim()).kind;
      } finally {
        active -= 1;
        release();
      }
    }),
  );
}

test(
  "two servers with one account on one issue: never do both start an agent",
  async () => {
    const met = { none: 0, one: 0, both: 0 };
    for (let seed = 1; seed <= 250; seed += 1) {
      const roll = dice(seed);
      await using site = openSite();
      using here = openClaimer(site);
      const [leaseId, hubId] = [leaseOf(2), "hub-2"];
      using there = openClaimer(site, { leaseId, hubId });
      if (seed % 2) trouble(site, roll, 0.05);
      const kinds = await interleaved(site, roll, [here.claim, there.claim]);
      const agents = kinds.filter((kind) => kind === "claimed").length;
      met[agents === 0 ? "none" : agents === 1 ? "one" : "both"] += 1;
    }
    expect(met.both).toBe(0);
    expect(met.none).toBeGreaterThan(5);
    expect(met.one).toBeGreaterThan(20);
  },
  SLOW_MS,
);

/** A dispatcher that holds the lease of an issue, with a whole Hub. */
async function openHolder() {
  await using open = new AsyncDisposableStack();
  const world = open.use(await openJiraHub({ writable: true }));
  put(world, 1);
  open.use(await started(world, [1]));
  const pickups = createPickups(optionsOf(world));
  meetClocks(world);
  await pickups.evaluate(new AbortController().signal);
  const served = await world.feed.poll(null);
  meetClocks(world);
  const claiming = await claim(world, served, leaseOf(1));
  assert(claiming.ok, JSON.stringify(claiming));
  const [event] = served.events;
  assert(event?.kind === "work.offered");
  const { now } = world.scratch.clock;
  const { instanceId } = world.hub.pin;
  const enrollment = world.host.state.read();
  assert(enrollment);
  const { hostId, grantRevision, authorityGeneration } = enrollment;
  const held = { ...event.payload, attempt: 1, leaseId: leaseOf(1) };
  const { workId, attempt, leaseId, evidenceRevision } = held;
  const issue = { workId, attempt, leaseId };
  const ledger = open.use(
    openLedger(join(world.scratch.directory, "host"), instanceId, now),
  );
  const folder = mkdtempSync(join(tmpdir(), "jig-jira-claim-"));
  open.defer(() => rmSync(folder, { recursive: true, force: true }));
  const hub = jiraClaimHub(ledger.client, () => ledger.signer);
  const record: JiraClaimRecord = {};
  const all = open.move();
  return {
    ...{ jira: world.jira, now, ledger, issue },
    /** What a launch and a write name. */
    lease: { ...issue, grantRevision, evidenceRevision },
    /** Another server is found at work in the project. */
    stop: () =>
      hub.tell(issue, { reason: "foreign-marker", id: "77001", atMs: now() }),
    claim: () =>
      claimJiraIssue({
        settings: settingsFor(world.jira.url, folder),
        offer: { repo: REPO },
        grant: {
          ...{ ...issue, endsAtMs: now() + 290_000 },
          ...{ authorityGeneration, grantRevision, evidenceRevision },
        } as Grant,
        ...{ hubId: instanceId, hub, ledger, now, record },
        signal: new AbortController().signal,
        save: () => undefined,
        wait: async (ms) => world.scratch.advance(ms),
      }),
    release: (reason: "refused-before-launch" | "source-ineligible") =>
      world.hub.hub.releaseLease({
        ...{ ...issue, hostId, reason, authorityGeneration, nowMs: now() },
        ...{ id: "release", idempotencyKey: "release" },
      }),
    [Symbol.asyncDispose]: () => all.disposeAsync(),
  };
}

test(
  "a whole Hub admits the claim, answers it, and keeps an open one from everybody else",
  async () => {
    for (const isLost of [false, true]) {
      await using on = await openHolder();
      const { ledger } = on;
      if (isLost)
        on.jira.state.beforeWrite = (request) =>
          nameOf(request) === MOVE ? "kill" : undefined;
      const end = await on.claim();
      expect(end).toMatchObject({ kind: isLost ? "needs-person" : "claimed" });
      const states: string[] = [];
      for (const { reservationId } of ledger.history(on.issue.workId, 1))
        states.push(
          (await ledger.hub.status({ reservationId: reservationId ?? "" }))
            .state,
        );
      expect(states).toEqual([
        "confirmed-applied",
        ...(isLost
          ? ["escalated"]
          : ["confirmed-applied", "confirmed-applied"]),
      ]);
      expect(await on.release("refused-before-launch")).toMatchObject({
        ok: true,
        value: { exclusivityStillHeld: isLost },
      });
    }
  },
  SLOW_MS,
);

test(
  "no agent starts in a project that was stopped during the claim or after it, and the lease comes free",
  async () => {
    for (const at of ["never", "PUT assignee", MOVE, "POST comment", "after"]) {
      await using on = await openHolder();
      let isHeard = at === "never";
      on.jira.state.beforeWrite = async (request) => {
        if (nameOf(request) === at) isHeard = await on.stop();
        return undefined;
      };
      const end = await on.claim();
      if (end.kind !== "claimed") throw new TypeError(end.reason);
      if (at === "after") isHeard = await on.stop();
      expect({ at, isHeard }).toEqual({ at, isHeard: true });
      let agents = 0;
      const start = await on.ledger.perform(on.lease, launch, async () => {
        agents += 1;
        return { applied: launched };
      });
      if (at === "never") {
        expect([start.state, agents]).toEqual(["running", 1]);
        continue;
      }
      expect({ at, agents }).toEqual({ at, agents: 0 });
      expect(start).toMatchObject({
        ...{ state: "not-started", code: "stale-revision", reported: true },
      });
      expect(mayStartLater(start)).toBe(true);
      expect(await on.release("source-ineligible")).toMatchObject({
        ok: true,
        value: { exclusivityStillHeld: false },
      });
    }
  },
  SLOW_MS,
);
