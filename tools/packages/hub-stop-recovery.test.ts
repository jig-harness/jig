// Scope: "When work stops" in the Hub's README names every way that an attempt
// can end, a repair round can wait and a marked issue can wait. The recovery it
// gives for each ending is what a Hub does, and so are the endings that reach
// nobody. The page has words of its own for every card about stopped rounds.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { roundsStopped } from "../../packages/app/src/round-card.ts";
import { standingWaitOf } from "../../packages/app/src/standing-wait-card.ts";
import {
  ROUND_WAIT_EXPIRED,
  ROUND_WAITS,
} from "../../packages/hub/src/adapters/viewer/attempt-facts.ts";
import {
  HELD_BACK,
  HELD_BACK_LENGTH,
} from "../../packages/hub/src/adapters/viewer/held-back-text.ts";
import {
  createInboxItems,
  ROUND_HANDOFFS,
  roundEntries,
} from "../../packages/hub/src/adapters/viewer/inbox-items.ts";
import type { WaitReason } from "../../packages/hub/src/core/eligibility/index.ts";
import type { ViewerAccess } from "../../packages/hub/src/core/viewer/ports.ts";
import type { RoundDecision } from "../../packages/hub/src/drives/round.ts";
import { reofferDispatches } from "../../packages/hub/src/program/dispatch.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import {
  LAPSE_GRACE_MS,
  LAPSED,
  PUBLISHED,
} from "../../packages/hub/src/storage/lapse.ts";
import { hostPart2 } from "../../packages/protocol/src/contract/definitions/host-2.ts";
import type { Scratch, TestHub } from "./hub-enrollment-fixture.ts";
import { REPO_ID } from "./hub-intake-fixture.ts";
import { claim, REPO, WORK_ID } from "./hub-offers-fixture.ts";
import { openPickups, signal } from "./hub-pickups-fixture.ts";
import { questionOf } from "./hub-question-fixture.ts";
import { list } from "./hub-read-fixture.ts";
import { checked, pullOnHub, readAtHead, ROUND } from "./hub-rounds-fixture.ts";
import { merged, openTakeover, PULL_WORK } from "./hub-takeover-fixture.ts";
import { storeWork } from "./hub-work-fixture.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SLOW = 120_000;
/** More tries than any limit of the Hub allows. */
const MANY = 7;

const readme = readFileSync(
  new URL("../../packages/hub/README.md", import.meta.url),
  "utf8",
);

/** The rows of the table after `lead`, by the code in their first cell. */
function rowsAfter(lead: string): ReadonlyMap<string, readonly string[]> {
  const [, after, ...more] = readme.split(`\n${lead}\n`);
  assert(
    after !== undefined && !more.length,
    `not once in the README: ${lead}`,
  );
  const [table = ""] = after.trimStart().split("\n\n");
  const [heads = [], rule = [], ...rows] = table.split("\n").map((line) =>
    line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim()),
  );
  assert(
    rows.length > 0 &&
      heads.length > 1 &&
      rule.every((cell) => /^-+$/.test(cell)) &&
      [rule, ...rows].every((cells) => cells.length === heads.length),
    `no whole table in the README: ${lead}`,
  );
  const byCode = new Map(
    rows.map(([code = "", ...cells]) => [code.replaceAll("`", ""), cells]),
  );
  expect(byCode.size).toBe(rows.length);
  return byCode;
}

const before = rowsAfter("These endings came before an agent started:");
const after = rowsAfter("These came after its launch was recorded:");
const roundWaits = rowsAfter("### What a repair round can wait for");
const heldBack = rowsAfter("### What else can hold a repair round back");
const pickupWaits = rowsAfter("### What a marked issue can wait for");

/** The reasons with which a host gives back a lease on work. The other form of
 * the request gives back the ownership of a repository. */
function releaseReasons(): readonly string[] {
  const { payload } = hostPart2.leaseReleaseRequest.properties;
  const { oneOf } = payload as unknown as {
    oneOf: { properties: Record<string, { enum?: string[] }> }[];
  };
  const [ofWork, ...more] = oneOf.filter(({ properties }) => properties.workId);
  assert(ofWork?.properties.reason?.enum && !more.length);
  return ofWork.properties.reason.enum;
}

/** What a host reports or gives as its reason once the work is finished. */
const FINISHED = ["completed", "released:completed"];

test("every ending that a host can report and the Hub can record is listed", () => {
  const endings = [
    ...releaseReasons().map((reason) => `released:${reason}`),
    ...hostPart2.workResultTerminalPayload.properties.outcome.enum,
    hostPart2.workResultQuestionPayload.properties.outcome.const,
    LAPSED,
  ].filter((ending) => !FINISHED.includes(ending));
  expect([...new Set([...before.keys(), ...after.keys()])].sort()).toEqual(
    endings.sort(),
  );
});

type PersonReason = Extract<RoundDecision, { kind: "person" }>["reason"];
const PERSON_REASONS: Record<PersonReason, true> = {
  "round-limit": true,
  "no-progress": true,
  "refused-at-source": true,
  "wait-expired": true,
};

test("every reason that a repair round does not start for is listed", () => {
  expect([...roundWaits.keys()].sort()).toEqual(
    [...Object.keys(ROUND_WAITS), "wait-expired"].sort(),
  );
  const withRecovery = (recovery: string) =>
    [...roundWaits].flatMap(([code, cells]) =>
      cells[1] === recovery ? [code] : [],
    );
  expect(withRecovery("a person").sort()).toEqual(
    Object.keys(PERSON_REASONS).sort(),
  );
  expect(withRecovery("an hour, then a person").sort()).toEqual(
    Object.keys(ROUND_WAIT_EXPIRED).sort(),
  );
});

test("everything that can hold a repair round back is listed and has its words", () => {
  const since = "2026-12-27 10:12 UTC";
  const listed = [...roundWaits.keys(), ...heldBack.keys()];
  expect(Object.keys(HELD_BACK).sort()).toEqual(
    listed.filter((reason) => reason !== "wait-expired").sort(),
  );
  const said = Object.values(HELD_BACK).flatMap((words) =>
    [true, false].map((mayAsk) => words(since, mayAsk)),
  );
  for (const sentence of said) {
    expect(sentence.toLowerCase()).toContain(`since ${since}`.toLowerCase());
    expect(sentence).toMatch(/person|whoever|somebody|by itself/);
    // The row has room for it beside what it says of its reads.
    expect(sentence.length).toBeLessThanOrEqual(HELD_BACK_LENGTH);
  }
});

/** Every decision that hands rounds to a person, with each reason that can hold
 * them back beside it. */
function* stoppedRounds() {
  for (const reason of Object.keys(ROUND_HANDOFFS))
    yield { decision: { kind: "person", reason }, heldBack: undefined };
  const check = { name: "gates", app: null, sharedDeadlineAtMs: HOUR };
  for (const waitingFor of Object.keys(ROUND_WAIT_EXPIRED)) {
    // A wait for the base always has its check, and its card names it.
    const isOnChecks = ["base-red", "unrelated-check"].includes(waitingFor);
    const decision = {
      kind: "person",
      reason: "wait-expired",
      waitingFor,
      deadlineAtMs: HOUR,
      baseBranch: "main",
      checks: isOnChecks ? [check] : [],
    };
    const refusals = [
      undefined,
      "Every machine that serves this repository needs an update before it can take this.",
      "No runner allowed by dispatch.allowed_providers serves this work.",
      "The Hub could not read dispatch.allowed_providers from the managed base branch.",
      "The base branch's .config/jig.yaml is invalid. The Hub could not read dispatch.allowed_providers.",
    ];
    for (const waitSinceMs of [undefined, 0])
      for (const reason of [undefined, ...Object.keys(HELD_BACK)])
        for (const baseRefusal of reason === "due" ||
        reason === "machines-outdated"
          ? refusals
          : [undefined])
          yield {
            decision,
            waitSinceMs,
            heldBack: reason && { reason, sinceMs: 0 },
            order: baseRefusal ? { baseRefusal } : undefined,
          };
  }
}

test("the page has words for every card about stopped rounds that the Hub can write", () => {
  const cards = [...stoppedRounds()].flatMap(({ heldBack, order, ...repair }) =>
    roundEntries(
      {
        workId: PULL_WORK,
        open: true,
        item: { kind: "pull", prNumber: 7, title: "Add a sample" },
        changedAtMs: 0,
        repair,
        heldBack,
        order,
      } as unknown as Parameters<typeof roundEntries>[0],
      REPO,
      false,
    ).map(({ item }) => item),
  );
  const [first] = cards;
  assert(first);
  const noReason = roundsStopped({ ...first, summary: "Something newer" });
  expect(noReason).toContain("no reason");
  const wordless = cards.filter(
    (card) => !standingWaitOf(card) && roundsStopped(card) === noReason,
  );
  expect([...new Set(wordless.map(({ summary }) => summary))]).toEqual([]);
  expect(new Set(cards.map(({ summary }) => summary)).size).toBeGreaterThan(
    Object.keys({ ...ROUND_HANDOFFS, ...ROUND_WAIT_EXPIRED }).length,
  );
});

/** Whether the Hub's own input can lead the evaluator to each reason. It names
 * no other writer, footprint, batch, stall or limit, and passes open issues
 * only. */
const PICKUP_WAITS: Record<WaitReason["code"], boolean> = {
  "not-enrolled": true,
  "not-granted": true,
  "hub-down": true,
  "not-ready": true,
  "blocked-by": true,
  held: true,
  stopped: true,
  "not-for-pickup": true,
  "missing-base-sha": true,
  "active-lease": true,
  "pending-offer": true,
  "budget-exhausted": true,
  "lane-paused": true,
  "unallocated-held": true,
  "capacity-limit": true,
  "fleet-stopped": false,
  "target-paused": false,
  "uncertain-effect": false,
  "stale-evaluation": false,
  completed: false,
  "already-applied": false,
  "red-base": false,
  "decision-pending": false,
  "stalled-waiting": false,
  "stalled-notice-pending": false,
  "exclusivity-held": false,
  "serialized-hold": false,
  "serialized-undecided": false,
  "overlap-bound": false,
  "overlap-wait": false,
  "batched-with": false,
};

test("every reason that a marked issue waits for is listed", () => {
  expect([...pickupWaits.keys()].sort()).toEqual(
    Object.entries(PICKUP_WAITS)
      .flatMap(([code, stored]) => (stored ? [code] : []))
      .sort(),
  );
});

interface World {
  readonly hub: TestHub;
  readonly scratch: Scratch;
}
interface Lease {
  readonly workId: string;
  readonly attempt: number;
  readonly leaseId: string;
  readonly evidenceRevision: number;
}

const hostIdOf = ({ hub }: World) => {
  const [host] = hub.hub.enrollments();
  assert(host);
  return host.hostId;
};

const attemptOf = ({ hub }: World, workId: string) =>
  hub.hub.workItem(workId, [String(REPO_ID)])?.attempt;

/** What the Inbox of a person who sees everything says of the work. */
const cardsOf = ({ hub, scratch }: World, workId: string) =>
  createInboxItems({
    storage: hub.hub,
    repositories: [{ repositoryId: String(REPO_ID), repoId: REPO }],
  })
    .items(
      {
        repositories: [REPO],
        visibleHostIds: hub.hub.enrollments().map(({ hostId }) => hostId),
        fleetScope: "all",
      } as unknown as ViewerAccess,
      [String(REPO_ID)],
      scratch.clock.now(),
    )
    .items.filter((item) => item.workId === workId);

const isTold = (on: World, workId: string) => cardsOf(on, workId).length > 0;

/** Record that the harness was started for this attempt and ended. */
const recordLaunch = (
  { hub, scratch }: World,
  { workId, attempt }: Lease,
  workflow: string,
) =>
  storeWork(hub, (db) => {
    const nowMs = scratch.clock.now();
    db.run(
      "INSERT INTO effect VALUES ('work',?,?,?,?,'launch',?,'digest',?,'settled','{}',?)",
      [
        `launch-${attempt}`,
        workId,
        attempt,
        String(attempt).padStart(32, "f"),
        JSON.stringify({ workflow }),
        nowMs + MINUTE,
        nowMs,
      ],
    );
  });

type Result = Parameters<RecoveredHubStorage["recordWorkResult"]>[0];

let results = 0;

async function report(on: World, lease: Lease, result: object) {
  results += 1;
  const id = `result-${results}`;
  const nowMs = on.scratch.clock.now();
  const { workId, attempt, leaseId, evidenceRevision } = lease;
  expect(
    await on.hub.hub.recordWorkResult({
      id,
      hostId: hostIdOf(on),
      authorityGeneration: 1,
      nowMs,
      verifiedHosts: [hostIdOf(on)],
      result: {
        workId,
        attempt,
        leaseId,
        evidenceRevision,
        idempotencyKey: id,
        resultKind: "terminal",
        completedAtMs: nowMs,
        ...result,
      },
    } as unknown as Result),
  ).toMatchObject({ ok: true });
}

const PROPOSED = { resultKind: "proposal", outcome: "proposed" };

async function end(on: World, lease: Lease, ending: string) {
  if (ending === LAPSED) {
    const attempt = attemptOf(on, lease.workId);
    assert(attempt);
    on.scratch.advance(
      attempt.leaseExpiresAtMs + LAPSE_GRACE_MS - on.scratch.clock.now(),
    );
    expect(await on.hub.hub.lapseAttempts()).toMatchObject({
      value: [{ workId: lease.workId }],
    });
    return;
  }
  const [, reason] = ending.split("released:");
  if (!reason)
    return report(on, lease, {
      outcome: ending,
      ...(ending === "asked" ? { question: questionOf() } : {}),
    });
  const { workId, attempt, leaseId } = lease;
  expect(
    await on.hub.hub.releaseLease({
      workId,
      attempt,
      leaseId,
      hostId: hostIdOf(on),
      authorityGeneration: 1,
      reason,
      nowMs: on.scratch.clock.now(),
      id: `release-${leaseId}`,
    }),
  ).toMatchObject({ ok: true });
}

interface Line extends World, AsyncDisposable {
  readonly workId: string;
  readonly workflow: string;
  /** Claim the work when the Hub offers it by itself. */
  readonly next: () => Promise<Lease | undefined>;
}

async function issueLine(labelled = true) {
  const on = await openPickups();
  const fields = labelled ? {} : { labels: list([]) };
  await on.change(12, fields);
  if (!labelled) await on.dispatch();
  let tries = 0;
  const next = async (): Promise<Lease | undefined> => {
    await on.change(12, fields);
    await on.hub.hub.endQuestions();
    await reofferDispatches(on.options(), on.source, signal);
    await on.evaluate();
    const served = await on.feed.poll(null);
    const offered = served.events.find(({ kind }) => kind === "work.offered");
    if (offered?.kind !== "work.offered") return undefined;
    tries += 1;
    const leaseId = String(tries).padStart(32, "0");
    const claimed = await claim(on, { ...served, events: [offered] }, leaseId);
    assert(claimed.ok, JSON.stringify(claimed));
    const { evidenceRevision } = offered.payload;
    const { attempt } = claimed.value;
    return { workId: WORK_ID, attempt, leaseId, evidenceRevision };
  };
  return { ...on, workId: WORK_ID, workflow: "pickup", next };
}

async function pullLine(kind: "offerRound" | "offerFollowup") {
  const on = await openTakeover();
  await on.takeOver();
  const isRound = kind === "offerRound";
  const shown = isRound ? { check: "FAILURE" as const } : { more: merged };
  await on.read(shown);
  const next = async (): Promise<Lease | undefined> => {
    if (isRound) await on.read(shown);
    if (!(isRound ? on.rounds() : on.followups()).length) return undefined;
    expect(await on.offer(kind)).toMatchObject({ ok: true });
    const lease = await on.claim();
    assert(typeof lease === "object", String(lease));
    return lease;
  };
  const workflow = isRound ? "ci.repair" : "followup.execute";
  return { ...on, workId: PULL_WORK, workflow, next };
}

/** End every attempt the same way until the Hub offers no more, and say what
 * became of the work in the README's words. */
async function recoveryOf(on: Line, ending: string, isLaunched: boolean) {
  for (let tries = 0; tries < MANY; tries += 1) {
    const lease = await on.next();
    if (!lease) {
      if (!isTold(on, on.workId)) return "nobody";
      return tries === 1 ? "a person" : `${tries} tries, then a person`;
    }
    expect(isTold(on, on.workId)).toBe(false);
    if (isLaunched) recordLaunch(on, lease, on.workflow);
    await end(on, lease, ending);
    // The agent of a repair round cannot ask, so its question is a failure.
    const isRefused = ending === "asked" && on.workflow === "ci.repair";
    expect(attemptOf(on, on.workId)).toMatchObject({
      number: lease.attempt,
      terminal: isRefused ? "failed" : ending,
    });
    // Longer than a refused item is left alone, and than a request limit
    // without a time.
    on.scratch.advance(6 * MINUTE);
  }
  return "goes on";
}

const cases = [
  ...[...before].map(([ending, cells]) => ({ ending, cells, launched: false })),
  ...[...after].map(([ending, cells]) => ({ ending, cells, launched: true })),
].map((row) => ({
  ...row,
  name: `${row.ending} ${row.launched ? "after" : "before"} its launch`,
}));

test.each(cases)(
  "$name recovers as the README says",
  async ({ ending, cells, launched }) => {
    await using issue = await issueLine();
    await using round = await pullLine("offerRound");
    await using followup = await pullLine("offerFollowup");
    const seen: string[] = [];
    for (const line of [issue, round, followup])
      seen.push(await recoveryOf(line, ending, launched));
    expect(seen).toEqual(cells.slice(1));
  },
  SLOW,
);

test.each(cases)(
  "$name recovers a dispatched issue without the label as the README says",
  async ({ ending, cells: [, recovery = ""], launched }) => {
    await using on = await issueLine(false);
    expect(await recoveryOf(on, ending, launched)).toBe(recovery);
  },
  SLOW,
);

test(
  "a result whose machine stays away reaches a person an hour after its lease ended",
  async () => {
    await using issue = await issueLine();
    await using round = await pullLine("offerRound");
    await using followup = await pullLine("offerFollowup");
    for (const on of [issue, round, followup]) {
      const { workId } = on;
      const lease = await on.next();
      assert(lease);
      recordLaunch(on, lease, on.workflow);
      await report(on, lease, PROPOSED);
      const terminal = () => attemptOf(on, workId)?.terminal;
      const leaseEndsAtMs = attemptOf(on, workId)?.leaseExpiresAtMs;
      assert(leaseEndsAtMs !== undefined);
      on.scratch.advance(leaseEndsAtMs + HOUR - 1 - on.scratch.clock.now());
      expect(isTold(on, workId)).toBe(false);
      on.scratch.advance(1);
      expect(isTold(on, workId)).toBe(true);
      for (let days = 0; days < 3; days += 1) {
        on.scratch.advance(DAY);
        expect(await on.hub.hub.lapseAttempts()).toMatchObject({ value: [] });
        expect(await on.next()).toBeUndefined();
        expect(terminal()).toBeNull();
        expect(isTold(on, workId)).toBe(true);
      }
      expect(
        await on.hub.hub.recordWorkControl({
          requestId: "stop-1",
          revision: 1,
          target: workId,
          action: "stop",
          actor: "operator",
        }),
      ).toMatchObject({ ok: true });
      await on.hub.hub.lapseAttempts();
      expect(terminal()).toBe("released:stopped");
      // Nothing starts while the stop is in force, and nobody is told.
      expect(await on.next()).toBeUndefined();
      expect(isTold(on, workId)).toBe(false);
    }
  },
  SLOW,
);

test(
  "an attempt whose pull request is open ends an hour after its lease, and nobody is told",
  async () => {
    await using on = await issueLine();
    const lease = await on.next();
    assert(lease);
    recordLaunch(on, lease, on.workflow);
    await report(on, lease, PROPOSED);
    storeWork(on.hub, (db) =>
      db.run(
        `INSERT INTO effect VALUES ('work','opened',?,?,?,'forge.write',?,'digest',1,
          'confirmed-applied',?,1)`,
        [
          on.workId,
          lease.attempt,
          "e".repeat(32),
          JSON.stringify({ action: "pr-open", repo: REPO }),
          JSON.stringify({ appliedProof: { forgeRecordId: "7" } }),
        ],
      ),
    );
    const leaseEndsAtMs = attemptOf(on, on.workId)?.leaseExpiresAtMs;
    assert(leaseEndsAtMs !== undefined);
    on.scratch.advance(leaseEndsAtMs + HOUR - 1 - on.scratch.clock.now());
    expect(await on.hub.hub.lapseAttempts()).toMatchObject({ value: [] });
    on.scratch.advance(1);
    expect(await on.hub.hub.lapseAttempts()).toMatchObject({
      value: [{ workId: on.workId }],
    });
    expect(attemptOf(on, on.workId)?.terminal).toBe(PUBLISHED);
    expect(isTold(on, on.workId)).toBe(false);
    expect(await on.next()).toBeUndefined();
    // The README names it as an end of finished work, not as a stop.
    expect(readme).toContain(
      `\`completed\` and \`released:completed\` end finished work, and so does \`${PUBLISHED}\``,
    );
  },
  SLOW,
);

type On = Awaited<ReturnType<typeof pullOnHub>>;
const redHead = checked("FAILURE");
const redBase = {
  baseChecksRef: {
    target: {
      statusCheckRollup: {
        contexts: list([
          {
            __typename: "CheckRun",
            name: "gates",
            startedAt: "2026-12-16T10:00:00Z",
            status: "COMPLETED",
            conclusion: "FAILURE",
            checkSuite: { app: { slug: "github-actions" } },
          },
        ]),
      },
    },
  },
};

/** Run one round, and hand in these results. */
async function runRound(
  on: On,
  results: readonly object[],
  more: Record<string, unknown> = redHead,
) {
  await on.read({}, more);
  expect(await on.offer()).toMatchObject({ ok: true });
  const lease = await on.claim();
  assert(typeof lease === "object", String(lease));
  for (const result of results) await report(on, lease, result);
}

const WAITS: Readonly<
  Record<
    string,
    {
      more: object;
      names: string;
      /** The title of the card in the app. */
      asks: string;
      prepare?: (on: On) => Promise<void>;
    }
  >
> = {
  "base-red": {
    more: { ...redHead, ...redBase },
    names: "gates",
    asks: "Fix “gates” on main?",
  },
  "unrelated-check": {
    more: redHead,
    names: "gates",
    asks: "“gates” failed outside the change on “Add a sample”",
    prepare: (on) =>
      runRound(on, [
        { ...PROPOSED, unrelatedChecks: ["gates"] },
        { outcome: "completed" },
      ]),
  },
  "comparison-refused": {
    more: redHead,
    names: "head and base",
    asks: "Comparison refused on “Add a sample”: a machine reported a move",
    prepare: (on) =>
      runRound(on, [{ outcome: "failed", roundComparisonMoved: true }]),
  },
  "conflict-gone": {
    more: { ...checked("SUCCESS"), mergeable: "CONFLICTING" },
    names: "found none",
    asks: "Conflict not reproduced on “Add a sample”: a machine found none",
    prepare: (on) =>
      runRound(on, [{ outcome: "failed", roundConflictGone: true }], {
        ...checked("SUCCESS"),
        mergeable: "CONFLICTING",
      }),
  },
};

const decisionOf = (on: On) =>
  on.hub.hub.workItem(ROUND, [String(REPO_ID)])?.repair?.decision;

test.each(Object.entries(WAITS))(
  "a repair round that waits an hour for %s reaches a person once",
  async (reason, { more, names, asks, prepare }) => {
    expect(Object.keys(ROUND_WAIT_EXPIRED)).toContain(reason);
    await using on = await pullOnHub();
    await prepare?.(on);
    await on.read({}, { ...more });
    const deadline = on.scratch.clock.now() + HOUR;
    while (on.scratch.clock.now() < deadline - 2 * MINUTE) {
      expect(decisionOf(on)).toEqual({ kind: "wait", reason } as never);
      expect(cardsOf(on, ROUND)).toEqual([]);
      on.scratch.advance(MINUTE);
      await on.read({}, { ...more });
    }
    // The read just before the hour ends still speaks for the pull request.
    on.scratch.advance(deadline - 1_001 - on.scratch.clock.now());
    await on.read({}, { ...more });
    expect(on.scratch.clock.now()).toBe(deadline - 1);
    expect(cardsOf(on, ROUND)).toEqual([]);
    const place = on.hub.hub.feedPosition(deadline - 1);
    on.scratch.advance(1);
    // An open page and the notifications follow the clock, not a read.
    expect(
      on.hub.hub
        .feedChanges(place, deadline, [String(REPO_ID)])
        ?.work.has(ROUND),
    ).toBe(true);
    const cards = cardsOf(on, ROUND);
    expect(cards).toEqual([
      expect.objectContaining({
        category: "budget-exhausted",
        createdAtMs: deadline,
        summary: expect.stringContaining(names),
      }),
    ]);
    const [card] = cards;
    assert(card);
    // The card offers no further round, so its words name none.
    expect(card.occurrenceId).toBe(card.inboxId);
    const words = standingWaitOf(card);
    expect(words?.title).toBe(asks);
    expect(words?.why).toContain("nothing is wrong with the pull request");
    expect(decisionOf(on)).toMatchObject({
      kind: "person",
      reason: "wait-expired",
      waitingFor: reason,
    });
    // The same card stays, and no agent starts only to wait.
    for (let days = 0; days < 3; days += 1) {
      on.scratch.advance(DAY);
      await on.read({}, { ...more });
      expect(cardsOf(on, ROUND)).toEqual(cards);
      expect(on.due()).toEqual([]);
    }
    // A push starts over.
    await on.read({}, readAtHead("d".repeat(40)));
    expect(cardsOf(on, ROUND)).toEqual([]);
    expect(on.due()).toEqual([ROUND]);
  },
  SLOW,
);

test(
  "a repair round that waits an hour for the same checks reaches a person",
  async () => {
    await using on = await openTakeover();
    await on.takeOver();
    await on.read({ check: null });
    const deadline = on.scratch.clock.now() + HOUR;
    while (on.scratch.clock.now() < deadline - 5 * MINUTE) {
      on.scratch.advance(4 * MINUTE);
      await on.read({ check: null });
      expect(isTold(on, PULL_WORK)).toBe(false);
    }
    // The read just before the hour ends still speaks for the pull request.
    on.scratch.advance(deadline - 1_001 - on.scratch.clock.now());
    await on.read({ check: null });
    expect(on.scratch.clock.now()).toBe(deadline - 1);
    expect(isTold(on, PULL_WORK)).toBe(false);
    on.scratch.advance(1);
    expect(isTold(on, PULL_WORK)).toBe(true);
    on.scratch.advance(1);
    expect(isTold(on, PULL_WORK)).toBe(true);
  },
  SLOW,
);

test(
  "the hour of a repair round does not end while nobody reads the pull request",
  async () => {
    await using on = await openTakeover();
    await on.takeOver();
    await on.read({ check: null });
    for (let days = 0; days < 3; days += 1) {
      on.scratch.advance(DAY);
      expect(isTold(on, PULL_WORK)).toBe(false);
    }
    await on.read({ check: null });
    expect(isTold(on, PULL_WORK)).toBe(true);
  },
  SLOW,
);
