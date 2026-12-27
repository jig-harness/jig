// A retry that a person asked for goes before automatic work. It stays queued
// while no machine has room, a wait of hours is reported once, and Work says
// what overtook it.
import { randomBytes } from "node:crypto";
import { expect, test } from "bun:test";
import { startFollowups } from "../../packages/hub/src/program/followups.ts";
import { hostChoice } from "../../packages/hub/src/program/host-choice.ts";
import {
  createPickups,
  startPickups,
} from "../../packages/hub/src/program/pickups.ts";
import {
  createRetryTurns,
  LONG_RETRY_WAIT_MS,
} from "../../packages/hub/src/program/retry-turns.ts";
import { startRounds } from "../../packages/hub/src/program/rounds.ts";
import { signedBy } from "./hub-enrollment-fixture.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import { FORGE, REPO_ID } from "./hub-intake-fixture.ts";
import {
  issueAnswer,
  list,
  PULL,
  pullAnswer,
  REFRESHED,
} from "./hub-read-fixture.ts";
import {
  ISSUE_WORK,
  merged,
  openTakeover,
  PULL_WORK,
  REPO,
} from "./hub-takeover-fixture.ts";
import { asAlice, ask, browser, frame, terms } from "./hub-viewer-requests.ts";

const LABEL = "pickup";
const MINUTE = 60_000;
/** An issue that ranks before issue 12 in the order of the pickups. */
const URGENT = 11;
/** The pull request names issue 12 as one that it closes. */
const CLOSES = {
  closingIssuesReferences: list([
    { number: 12, repository: { databaseId: REPO_ID } },
  ]),
};
const workIdOf = (number: number) => `issue:${FORGE}:${REPO_ID}:${number}`;

/** A Hub with one machine, issue 12 whose attempt failed, and what else a test
 * lets wait beside it. The fixture runs on one thread of time. */
async function openRetries() {
  const on = await openTakeover();
  const { hub, scratch, reads, source, inTurn } = on;
  const { signal } = new AbortController();
  const fields = new Map<number, object>();
  let changes = 0;
  reads.answer("JigIssue", ({ variables }) => {
    const number = Number(variables.number);
    return issueAnswer({
      number,
      url: `https://forge.example/${REPO}/issues/${number}`,
      labels: list([{ name: LABEL }]),
      ...fields.get(number),
    });
  });
  const change = async (number: number, more: object = {}) => {
    changes += 1;
    fields.set(number, {
      updatedAt: Temporal.Instant.fromEpochMilliseconds(
        scratch.clock.now() + changes,
      ).toString(),
      ...more,
    });
    await on.seedIssue(`["${REPO_ID}","${number}"]`);
  };
  await hub.admin.allowViewer({ ...terms, repositories: [REPO] });
  let samples = 0;
  /** The machine says how many attempts it can take now. */
  const slots = async (
    usableSlots: number,
    more: Record<string, unknown> = {},
  ) => {
    samples += 1;
    const send = signedBy(
      on.hostState.state.current(),
      hub.pin,
      scratch.clock,
      "/v1/status",
      frame("host.status", {
        hostSampleSeq: samples,
        sampledAtMs: scratch.clock.now(),
        availableSlots: usableSlots,
        usableSlots,
        activeAttempts: 0,
        degraded: usableSlots === 0,
        ...more,
      }),
    );
    expect((await send()).status).toBe(200);
  };
  const told: unknown[] = [];
  const turnsOf = () =>
    createRetryTurns({
      storage: hub.hub,
      clock: { wallMs: scratch.clock.now },
      onLongWait: (retry) => told.push(retry),
    });
  let retries = turnsOf();
  let sleeps = 0;
  const options = () => ({
    storage: hub.hub,
    clock: {
      wallMs: scratch.clock.now,
      sleep: async () => {
        sleeps += 1;
        await Bun.sleep(1);
        return "elapsed" as const;
      },
    },
    random: randomBytes,
    source,
    inTurn,
    retries,
    onDefect: () => {
      throw new Error("a defect");
    },
  });
  const item = (workId = ISSUE_WORK) =>
    hub.hub.workItem(workId, [String(REPO_ID)]);
  const fail = async (workId: string) => {
    const lease = await on.claim(workId);
    if (typeof lease === "string") throw new Error(lease);
    expect(await on.end(lease)).toMatchObject({ ok: true });
  };
  return {
    ...on,
    change,
    slots,
    told,
    item,
    fail,
    options,
    /** A person presses Retry in the dashboard. */
    async retry(workId = ISSUE_WORK, key = `retry-${workId}`) {
      const work = item(workId);
      const request = {
        workId,
        idempotencyKey: key,
        ...(work?.attempt ? { attempt: work.attempt.number } : {}),
        ...(work?.order
          ? { expectedEvidenceRevision: work.order.evidenceRevision }
          : {}),
      };
      const reply = await ask(
        hub,
        "feed",
        "/feed/requests/retry",
        await browser(hub),
        frame("work.retry", request),
      );
      expect(reply).toMatchObject({ status: 200 });
    },
    evaluate: () =>
      createPickups({ ...options(), label: LABEL }).evaluate(signal),
    /** The Hub reads a pull request that it does not drive. */
    async pull(more: Record<string, unknown>) {
      scratch.advance(1_000);
      reads.answer("JigPull", () => pullAnswer(more));
      expect(await reads.refresher.refresh(PULL)).toEqual(REFRESHED);
    },
    /** Let a loop look several times, as the running Hub does. */
    async loop(start: typeof startRounds) {
      const loop = start(options());
      const until = sleeps + 3;
      await eventually("the looks", () => sleeps >= until || undefined);
      await loop?.[Symbol.asyncDispose]();
    },
    async offered() {
      const { events } = await on.feed.poll(null, { takenOverPulls: true });
      return events.flatMap((event) =>
        event.kind === "work.offered" ? [event.payload.workId] : [],
      );
    },
    /** Why the work is where it is, as the dashboard shows it. */
    async says(workId = ISSUE_WORK) {
      const { payload } = await ask(
        hub,
        "feed",
        "/feed/work/show",
        asAlice,
        frame("work.show", { workId }),
      );
      return (payload as unknown as { row: { reason: string } }).row.reason;
    },
    async restart() {
      await hub.restart(Number(new URL(hub.pin.hubUrl).port));
      retries = turnsOf();
      await on.feed.poll(null, { takenOverPulls: true });
    },
  };
}

/** Issue 12 had its only attempt. */
async function openEnded() {
  const on = await openRetries();
  await on.change(12);
  await on.dispatch();
  await on.fail(ISSUE_WORK);
  return on;
}

/** The pull request has a failed check, so that a repair round is due. */
async function dueRound(on: Awaited<ReturnType<typeof openRetries>>) {
  await on.takeOver();
  await on.read({ check: "FAILURE" });
  expect(on.rounds()).toEqual([PULL_WORK]);
}

test("the last free slot goes to the retry of a person and not to a more urgent issue", async () => {
  await using on = await openEnded();
  await on.change(URGENT);
  await on.retry();
  await on.slots(1);
  await on.evaluate();
  expect(await on.offered()).toEqual([ISSUE_WORK]);
});

test("a retry of a service keeps its turn among the automatic work", async () => {
  await using on = await openEnded();
  await on.change(URGENT);
  await on.hub.hub.decideViewerWork("service", (rows) => {
    const refused = rows.record({
      action: "retry",
      principalId: "service",
      principalKind: "service",
      key: "service",
      payloadDigest: `sha256:${"1".repeat(64)}`,
      requestId: "service-1",
      requestRevision: 1,
      workId: ISSUE_WORK,
      repoId: REPO,
      attempt: 1,
      arguments: { attempt: 1 },
      reason: null,
      outcome: {},
    });
    expect(refused).toBeUndefined();
    return { value: undefined, keep: true };
  });
  expect(on.item()?.order?.remaining).toBe(1);
  expect(on.hub.hub.askedRetries()).toEqual([]);
  await on.slots(1);
  await on.evaluate();
  expect(await on.offered()).toEqual([workIdOf(URGENT)]);
});

test("a retry waits in the queue without a free slot, and gets the next one before a repair round", async () => {
  await using on = await openEnded();
  await dueRound(on);
  await on.slots(0);
  await on.retry();
  await on.evaluate();
  expect(await on.offered()).toEqual([]);
  expect(on.item()?.order?.remaining).toBe(1);
  expect(await on.says()).toContain(
    "waits for a machine that can take it, ahead of automatic work.",
  );

  await on.slots(1);
  await on.loop(startRounds);
  expect(await on.offered()).toEqual([]);
  await on.evaluate();
  expect(await on.offered()).toEqual([ISSUE_WORK]);
  expect(await on.says()).not.toContain("waits for a machine");
});

test("a second free slot goes to the repair round while the retry still waits for its own", async () => {
  await using on = await openEnded();
  await dueRound(on);
  await on.slots(0);
  await on.retry();
  await on.evaluate();
  await on.slots(2);
  await on.loop(startRounds);
  expect(await on.offered()).toEqual([PULL_WORK]);
  await on.evaluate();
  expect((await on.offered()).toSorted()).toEqual([ISSUE_WORK, PULL_WORK]);
});

test("a repair round takes a slot that the waiting retry could not use", async () => {
  await using on = await openEnded();
  await dueRound(on);
  await on.slots(0);
  await on.retry();
  await on.evaluate();
  await on.slots(1, { stageSlots: { pickup: 0, repair: 1 } });
  await on.loop(startRounds);
  expect(await on.offered()).toEqual([PULL_WORK]);
});

test("a kept slot counts for its own stage and for the whole machine", async () => {
  await using on = await openEnded();
  await on.slots(2, { stageSlots: { pickup: 1, repair: 2 } });
  await on.offered();
  const choices = hostChoice(on.hub.hub, on.scratch.clock.now());
  const hostFor = (stage: "pickup" | "repair") =>
    choices.pick(REPO, undefined, workIdOf(URGENT), false, stage).host;
  expect(hostFor("pickup")).toBeDefined();
  choices.keepSlot({ repo: REPO, workId: ISSUE_WORK });
  expect(hostFor("pickup")).toBeUndefined();
  expect(hostFor("repair")).toBeDefined();
  choices.keepSlot({ repo: REPO, workId: PULL_WORK, stage: "repair" });
  expect(hostFor("repair")).toBeUndefined();
});

test("a retry that is held, or that nobody looked at for minutes, keeps no slot", async () => {
  await using on = await openEnded();
  await dueRound(on);
  await on.slots(0);
  await on.retry();
  await on.evaluate();
  const { retries } = on.options();
  expect(retries.ahead(PULL_WORK)).toHaveLength(1);
  on.scratch.advance(3 * MINUTE);
  expect(retries.ahead(PULL_WORK)).toEqual([]);

  await on.evaluate();
  expect(retries.ahead(PULL_WORK)).toHaveLength(1);
  expect(
    await on.hub.hub.recordWorkControl({
      requestId: "hold-1",
      revision: 1,
      target: ISSUE_WORK,
      action: "hold",
      actor: "operator",
    }),
  ).toMatchObject({ ok: true });
  // Also before the pickups look again.
  expect(retries.ahead(PULL_WORK)).toEqual([]);
  await on.read({ check: "FAILURE" });
  await on.offered();
  await on.slots(1);
  await on.loop(startRounds);
  expect(await on.offered()).toEqual([PULL_WORK]);
});

test("after a restart the repair rounds wait for the first look at the retries, for a minute at most", async () => {
  await using on = await openEnded();
  await dueRound(on);
  await on.slots(0);
  await on.retry();
  await on.evaluate();
  on.scratch.advance(10 * MINUTE);
  await on.restart();
  await on.read({ check: "FAILURE" });
  await on.slots(1);
  await on.loop(startRounds);
  expect(await on.offered()).toEqual([]);
  on.scratch.advance(MINUTE);
  await on.read({ check: "FAILURE" });
  await on.slots(1);
  await on.loop(startRounds);
  expect(await on.offered()).toEqual([PULL_WORK]);
});

/** The loop finds no slot until the other loop has looked at the retry, and
 * then needs only its next looks. The other look finds no work, records
 * nothing and takes no time. */
async function goesOnAfter(
  on: Awaited<ReturnType<typeof openRetries>>,
  start: typeof startRounds,
  other: "pickups" | "followups",
) {
  const options = on.options();
  const { retries, clock } = options;
  let sleeps = 0;
  const looks = async (more: number) => {
    const until = sleeps + more;
    await eventually("the looks", () => sleeps >= until || undefined);
  };
  await using _loop = start({
    ...options,
    source: { ...options.source, pickupLabel: LABEL },
    clock: {
      ...clock,
      sleep: () => {
        sleeps += 1;
        return clock.sleep();
      },
    },
  });
  await looks(4);
  expect(await on.offered()).toEqual([]);
  retries.begins(other);
  await retries.passed(other);
  await looks(4);
}

test("the repair rounds go on in a second once the pickups have looked", async () => {
  await using on = await openEnded();
  await dueRound(on);
  await on.slots(1);
  await on.retry();
  await goesOnAfter(on, startRounds, "pickups");
  expect(await on.offered()).toEqual([PULL_WORK]);
});

test("the pickups go on in a second once the follow-ups have looked", async () => {
  await using on = await openFollowup();
  await on.change(URGENT);
  await on.slots(1);
  await goesOnAfter(on, startPickups, "followups");
  expect(await on.offered()).toEqual([workIdOf(URGENT)]);
});

test("a hold label on the issue frees the kept slot before the next look", async () => {
  await using on = await openEnded();
  await on.slots(0);
  await on.retry();
  await on.evaluate();
  const { retries } = on.options();
  expect(retries.ahead(PULL_WORK)).toHaveLength(1);
  await on.change(12, {
    labels: list([{ name: LABEL }, { name: "jig:hold" }]),
  });
  expect(retries.ahead(PULL_WORK)).toEqual([]);
  await on.change(12);
  expect(retries.ahead(PULL_WORK)).toHaveLength(1);
});

test("a clock that steps back holds no automatic work and keeps no slot", async () => {
  await using on = await openEnded();
  await on.retry();
  let backMs = 0;
  const retries = createRetryTurns({
    storage: on.hub.hub,
    clock: { wallMs: () => on.scratch.clock.now() - backMs },
    onLongWait: (retry) => on.told.push(retry),
  });
  const automatic = { repo: REPO, workId: workIdOf(URGENT) };
  retries.tried({ repo: REPO, workId: ISSUE_WORK }, "hosts-busy");
  expect(retries.letsFirst("rounds")).toBe(true);
  expect(retries.defers(automatic)).toBe(true);
  expect(retries.ahead(PULL_WORK)).toHaveLength(1);
  // The request and the last look now lie an hour ahead of the clock.
  backMs = 60 * MINUTE;
  expect(retries.letsFirst("rounds")).toBe(false);
  expect(retries.defers(automatic)).toBe(false);
  expect(retries.ahead(PULL_WORK)).toEqual([]);
});

test("two retries go by the time they were asked for", async () => {
  await using on = await openEnded();
  await on.change(URGENT);
  await on.dispatch({ repo: REPO, number: String(URGENT) });
  await on.fail(workIdOf(URGENT));
  await on.retry();
  on.scratch.advance(MINUTE);
  await on.retry(workIdOf(URGENT));
  await on.slots(1);
  await on.evaluate();
  expect(await on.offered()).toEqual([ISSUE_WORK]);
});

/** A merged pull request whose follow-up a person asked for once more. */
async function openFollowup() {
  const on = await openRetries();
  await on.takeOver();
  await on.read({ more: merged });
  for (let tries = 0; on.followups().length; tries += 1) {
    if (tries > 5) throw new Error("the follow-up never ran out of tries");
    expect(await on.offer("offerFollowup")).toMatchObject({ ok: true });
    const lease = await on.claim();
    if (typeof lease === "string") throw new Error(lease);
    expect(await on.end(lease, "failed")).toMatchObject({ ok: true });
  }
  await on.retry(PULL_WORK);
  expect(on.followups()).toEqual([PULL_WORK]);
  return on;
}

async function openWaitingFollowup() {
  const on = await openFollowup();
  await on.slots(0);
  expect(await on.says(PULL_WORK)).toMatch(
    /The retry asked for at \S+ is queued\./,
  );
  await on.loop(startFollowups);
  expect(await on.says(PULL_WORK)).toContain("waits for a machine");
  return on;
}

test("the retry of a follow-up goes before an issue", async () => {
  await using on = await openWaitingFollowup();
  await on.change(URGENT);
  await on.slots(1);
  await on.evaluate();
  expect(await on.offered()).toEqual([]);
  await on.loop(startFollowups);
  expect(await on.offered()).toEqual([PULL_WORK]);
});

test("the retry of a follow-up that was done elsewhere says that it was overtaken", async () => {
  await using on = await openWaitingFollowup();
  await on.read({
    more: merged,
    comments: ["<!-- jig-dispatch-followup -->\nIt is followed up."],
  });
  expect(await on.says(PULL_WORK)).toContain(
    "was overtaken: the follow-up is done.",
  );
  await on.loop(startFollowups);
  expect(on.options().retries.ahead(workIdOf(URGENT))).toEqual([]);
});

test("an issue waits for the first look at the retry of a follow-up", async () => {
  await using on = await openFollowup();
  await on.change(URGENT);
  await on.slots(1);
  await on.evaluate();
  expect(await on.offered()).toEqual([]);
  expect(on.options().retries.letsFirst("pickups")).toBe(true);
  await on.loop(startFollowups);
  expect(await on.offered()).toEqual([PULL_WORK]);
  expect(on.options().retries.letsFirst("pickups")).toBe(false);
});

test("a follow-up waits for the first look at the retry of an issue", async () => {
  await using on = await openEnded();
  await on.takeOver();
  await on.read({ more: merged });
  expect(on.followups()).toEqual([PULL_WORK]);
  await on.retry();
  await on.slots(1);
  await on.loop(startFollowups);
  expect(await on.offered()).toEqual([]);
  await on.evaluate();
  expect(await on.offered()).toEqual([ISSUE_WORK]);
});

test("a retry that is asked for while the pickups look goes before the rest of that look", async () => {
  await using on = await openEnded();
  const { retries } = on.options();
  const automatic = { repo: REPO, workId: workIdOf(URGENT) };
  retries.begins("pickups");
  on.scratch.advance(1);
  await on.retry();
  expect(retries.defers(automatic)).toBe(true);
  expect(retries.defers({ repo: REPO, workId: ISSUE_WORK })).toBe(false);
  // The next look has it in its list, ahead of the rest.
  on.scratch.advance(1);
  retries.begins("pickups");
  expect(retries.defers(automatic)).toBe(false);
  expect(retries.defers({ ...automatic, workId: PULL_WORK })).toBe(true);
});

test("a single machine that does not report its room leaves the kept slots free too", async () => {
  await using on = await openEnded();
  await on.offered();
  const choices = hostChoice(on.hub.hub, on.scratch.clock.now());
  const hostFor = () => choices.pick(REPO, undefined, workIdOf(URGENT)).host;
  const total = hostFor()?.totalSlots ?? 0;
  expect(total).toBeGreaterThan(0);
  for (let kept = 0; kept < total; kept += 1) {
    expect(hostFor()).toBeDefined();
    choices.keepSlot({ repo: REPO, workId: ISSUE_WORK });
  }
  expect(hostFor()).toBeUndefined();
});

test("a wait for a machine of hours is reported once, also across a restart", async () => {
  await using on = await openEnded();
  await on.retry();
  expect(await on.says()).toMatch(/The retry asked for at \S+ is queued\./);
  // Only the wait for a machine counts, and it goes on over a restart.
  on.scratch.advance(2 * LONG_RETRY_WAIT_MS);
  await on.offered();
  await on.slots(0);
  await on.evaluate();
  const sinceMs = on.scratch.clock.now();
  await on.restart();
  on.scratch.advance(LONG_RETRY_WAIT_MS - 1);
  await on.slots(0);
  await on.evaluate();
  expect(on.told).toEqual([]);
  on.scratch.advance(1);
  await on.evaluate();
  await on.evaluate();
  const report = expect.objectContaining({
    workId: ISSUE_WORK,
    attempt: 1,
    sinceMs,
  });
  expect(on.told).toEqual([report]);
  await on.restart();
  await on.slots(0);
  await on.evaluate();
  expect(on.told).toEqual([report]);
});

test("the quarantine of the Hub ends no wait and counts as no look", async () => {
  await using on = await openEnded();
  await on.slots(0);
  await on.retry();
  await on.evaluate();
  let active = true;
  const retries = createRetryTurns({
    storage: { ...on.hub.hub, quarantine: () => ({ active, endsAtMs: null }) },
    clock: { wallMs: on.scratch.clock.now },
    onLongWait: (retry) => on.told.push(retry),
  });
  const look = async () => {
    retries.begins("pickups");
    await retries.passed("pickups");
  };
  on.scratch.advance(MINUTE);
  await look();
  expect(retries.letsFirst("rounds")).toBe(true);
  expect(await on.says()).toContain("waits for a machine");
  active = false;
  await look();
  expect(retries.letsFirst("rounds")).toBe(false);
  expect(await on.says()).toContain("is queued.");
});

test("a retry whose issue closed says that it was overtaken, and goes on once the issue is open again", async () => {
  await using on = await openEnded();
  await on.slots(0);
  await on.retry();
  await on.change(12, { state: "CLOSED" });
  expect(on.hub.hub.askedRetries()).toEqual([]);
  await on.evaluate();
  expect(await on.says()).toContain(
    "was overtaken: the issue was closed first.",
  );
  expect(on.options().retries.ahead(PULL_WORK)).toEqual([]);

  await on.change(12);
  await on.evaluate();
  expect(await on.says()).not.toContain("overtaken");
  expect(await on.says()).toContain("waits for a machine");
});

test("a retry says that an open pull request came first, and starts once that is closed", async () => {
  await using on = await openEnded();
  await on.slots(0);
  await on.retry();
  await on.pull(CLOSES);
  expect(on.hub.hub.askedRetries()).toEqual([]);
  expect(await on.says()).toContain(
    "was overtaken: an open pull request already closes the issue.",
  );
  await on.slots(1);
  await on.evaluate();
  expect(await on.offered()).toEqual([]);
  expect(await on.says()).not.toContain("waits for a machine");

  await on.pull({ ...CLOSES, state: "CLOSED" });
  expect(await on.says()).not.toContain("overtaken");
  await on.evaluate();
  expect(await on.offered()).toEqual([ISSUE_WORK]);
});

test("a retry says that a merged pull request for its issue came first", async () => {
  await using on = await openEnded();
  await on.slots(0);
  await on.retry();
  await on.pull(CLOSES);
  await on.takeOver();
  await on.read({ more: { ...CLOSES, ...merged } });
  expect(await on.says()).toContain(
    "was overtaken: a pull request for the issue came first.",
  );
  expect(on.item()?.askedRetry).toMatchObject({
    linked: [],
    covering: [{ repositoryId: String(REPO_ID) }],
  });
  await on.slots(1);
  await on.evaluate();
  expect(await on.offered()).toEqual([]);
});
