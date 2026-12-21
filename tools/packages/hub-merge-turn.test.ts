// Scope: a press on a busy base branch waits for its turn and is judged again
// on the base that the merges before it left.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import type {
  PublisherMergeReply,
  PublisherMergeRequest,
} from "../../packages/protocol/src/contract/entry.ts";
import {
  sendMergeTick,
  waitTeller,
} from "../../packages/dispatcher/src/publisher/merge-send.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { openWork, PULL } from "./hub-work-fixture.ts";
import {
  EVIDENCE,
  firstControl,
  keep,
  browserPost,
  newWish,
  show,
  wish,
  publisherPoll,
  configuredPublisher,
} from "./hub-merge-fixture.ts";

const pullOf = (prNumber: number) => `pull:github.com:1001:${prNumber}`;

test("each press waits for its turn and is judged again on the new base", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers, signed } = await configuredPublisher(scratch, hub);
  const facts = async (
    prNumber: number,
    patch: Parameters<typeof keep>[2] = {},
  ) => {
    scratch.advance(1);
    await keep(hub, scratch.clock.now(), {
      prNumber,
      paths: ["widget.ts"],
      ...patch,
    });
  };
  const control = async (prNumber: number) => {
    const [item] = (await show(hub, headers, [pullOf(prNumber)])).items;
    assert(item);
    return item;
  };
  const press = async (prNumber: number) => {
    await facts(prNumber);
    const added = await browserPost(
      hub,
      headers,
      "wish",
      wish((await control(prNumber)).evidenceRevision, {
        workId: pullOf(prNumber),
        prNumber,
        idempotencyKey: `press-${prNumber}`,
      }),
    );
    expect(added.status).toBe(200);
    const recorded = (await control(prNumber)).wish;
    assert(recorded);
    return recorded.requestId;
  };
  const reserve = (requestId: string) =>
    signed({ step: "reserve", requestId, evidence: EVIDENCE });
  const merge = async (requestId: string, mergeCommitSha: string) => {
    const held = await reserve(requestId);
    expect(held).toMatchObject({ status: 200, payload: { step: "reserved" } });
    const { reservation } = held.payload as { reservation: string };
    const step = { requestId, reservation };
    expect(
      await signed({ step: "consume", evidence: EVIDENCE, ...step }),
    ).toMatchObject({ payload: { step: "admitted" } });
    expect(
      await signed({
        step: "settle",
        ...step,
        outcome: { kind: "merged", mergeCommitSha },
      }),
    ).toMatchObject({ status: 200 });
  };

  const first = await press(8);
  const second = await press(9);
  const moved = await press(10);
  const held = await press(11);
  expect(await signed(publisherPoll)).toMatchObject({
    payload: { step: "prepare", target: { requestId: first } },
  });
  // Never two in flight for one base.
  const reserved = await reserve(first);
  expect(reserved.status).toBe(200);
  for (const later of [second, moved, held])
    expect((await reserve(later)).status).not.toBe(200);
  const { reservation } = reserved.payload as { reservation: string };
  expect(
    await signed({
      step: "consume",
      requestId: first,
      evidence: EVIDENCE,
      reservation,
    }),
  ).toMatchObject({ payload: { step: "admitted" } });
  const newBase = "d".repeat(40);
  expect(
    await signed({
      step: "settle",
      requestId: first,
      reservation,
      outcome: { kind: "merged", mergeCommitSha: newBase },
    }),
  ).toMatchObject({ status: 200 });

  // On the new base the second one's check failed: it waits, not offered.
  await facts(9, { base: newBase, failed: true });
  // The third got a new commit and the fourth a hold: both presses end.
  await facts(10, { base: newBase, head: "c".repeat(40) });
  await facts(11, { base: newBase, hold: true });
  expect(
    await signed({ ...publisherPoll, afterRequestId: first }),
  ).not.toMatchObject({ payload: { step: "prepare" } });
  expect((await reserve(second)).status).not.toBe(200);
  expect(await control(9)).toMatchObject({
    wish: { stage: "waiting", requestId: second },
    waitsFor: expect.arrayContaining(["check-failed"]),
  });
  expect((await control(10)).wish).toMatchObject({
    stage: "ended",
    endReason: "head-moved",
  });
  expect((await control(11)).wish).toMatchObject({
    stage: "ended",
    endReason: "hold",
  });

  // Once its check passes on the new base, the same press goes on.
  await facts(9, { base: newBase });
  expect(
    await signed({ ...publisherPoll, afterRequestId: first }),
  ).toMatchObject({
    payload: {
      step: "prepare",
      target: { requestId: second, baseSha: newBase },
    },
  });
  await merge(second, "e".repeat(40));
  expect((await control(9)).wish).toMatchObject({ stage: "merged" });
});

test("the host's reason for holding a merge back shows until it goes on", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers, signed } = await configuredPublisher(scratch, hub);
  const control = async () => {
    const [item] = (await show(hub, headers, [pullOf(7)])).items;
    assert(item);
    return item;
  };
  const added = await browserPost(
    hub,
    headers,
    "wish",
    wish((await control()).evidenceRevision, { idempotencyKey: "press-7" }),
  );
  expect(added.status).toBe(200);
  const requestId = (await control()).wish?.requestId;
  assert(requestId);
  expect((await control()).wish?.waitReason).toBeUndefined();
  expect(await signed(publisherPoll)).toMatchObject({
    payload: { step: "prepare", target: { requestId } },
  });
  const said = await signed({
    step: "waiting",
    requestId,
    reason: "rules-blocked",
  });
  expect(said).toMatchObject({ status: 200, payload: { step: "idle" } });
  const { wish: held } = await control();
  expect(held).toMatchObject({
    stage: "waiting",
    waitReason: { reason: "rules-blocked" },
  });
  // A page from before the reason existed refuses a reply that has it.
  const { "x-jig-merge-wait-reason": _, ...older } = headers;
  const [plain] = (await show(hub, older, [pullOf(7)])).items;
  expect(plain?.wish).toMatchObject({ stage: "waiting", requestId });
  expect(plain?.wish).not.toHaveProperty("waitReason");
  expect(held?.waitReason?.host.length).toBeGreaterThan(0);
  // The same reason again changes nothing; a new one replaces it.
  expect(
    await signed({ step: "waiting", requestId, reason: "rules-blocked" }),
  ).toMatchObject({ status: 200 });
  await signed({ step: "waiting", requestId, reason: "threads-open" });
  expect((await control()).wish?.waitReason?.reason).toBe("threads-open");

  expect(
    await signed({ step: "reserve", requestId, evidence: EVIDENCE }),
  ).toMatchObject({ status: 200, payload: { step: "reserved" } });
  expect((await control()).wish).toMatchObject({ stage: "sending" });
  expect((await control()).wish?.waitReason).toBeUndefined();
  // A merge that is on its way takes no reason to wait.
  await signed({ step: "waiting", requestId, reason: "rules-blocked" });
  expect((await control()).wish?.waitReason).toBeUndefined();
});

test("a host whose Hub refuses the reason goes on, and the page says In line", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers, signed } = await configuredPublisher(scratch, hub);
  const [item] = (await show(hub, headers, [pullOf(7)])).items;
  assert(item);
  const pressed = await browserPost(
    hub,
    headers,
    "wish",
    wish(item.evidenceRevision, { idempotencyKey: "press-7" }),
  );
  expect(pressed.status).toBe(200);
  const forge = {
    inspect: async () => ({ kind: "waiting", code: "rules-blocked" }) as const,
  } as unknown as Parameters<typeof sendMergeTick>[0];
  const asked: string[] = [];
  const older = async (payload: PublisherMergeRequest["payload"]) => {
    asked.push(payload.step);
    if (payload.step === "waiting") throw new Error("invalid-request");
    return (await signed(payload)).payload as PublisherMergeReply["payload"];
  };
  const signal = new AbortController().signal;
  const logged: string[] = [];
  await sendMergeTick(forge, older, publisherPoll, signal, (event) =>
    logged.push(event),
  );
  expect(asked).toEqual(["poll", "waiting"]);
  expect(logged).toEqual(["merge-waiting", "merge-wait-untold"]);
  const [after] = (await show(hub, headers, [pullOf(7)])).items;
  expect(after?.wish).toMatchObject({ stage: "waiting" });
  expect(after?.wish?.waitReason).toBeUndefined();
});

test("a host tells each new reason once, and again after a reservation", async () => {
  const asked: string[] = [];
  const tell = waitTeller(new Map(), async (payload) => {
    asked.push(payload.step);
    return { step: "idle" };
  });
  const waiting = { step: "waiting", requestId: "r", reason: "draft" } as const;
  await tell(waiting);
  await tell(waiting);
  await tell({ ...waiting, reason: "conflict" });
  await tell({ step: "reserve", requestId: "r", evidence: EVIDENCE });
  await tell({ ...waiting, reason: "conflict" });
  expect(asked).toEqual(["waiting", "waiting", "reserve", "waiting"]);
});

test("a press withdrawn while its base moved during a reservation stays withdrawn", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers, signed } = await configuredPublisher(scratch, hub);
  const requestId = await newWish(hub, headers, "press-7");
  const reserve = () =>
    signed({ step: "reserve", requestId, evidence: EVIDENCE });
  const held = await reserve();
  const { reservation } = held.payload as { reservation: string };
  scratch.advance(1);
  const moved = { paths: ["widget.ts"], base: "d".repeat(40) };
  await keep(hub, scratch.clock.now(), moved);
  // The reservation was for the old base, so it sends nothing.
  expect(
    await signed({
      step: "consume",
      requestId,
      evidence: EVIDENCE,
      reservation,
    }),
  ).not.toMatchObject({ status: 200 });
  expect((await firstControl(hub, headers)).wish?.stage).toBe("sending");
  const withdrawn = await browserPost(hub, headers, "withdraw", {
    workId: PULL,
    requestId,
    idempotencyKey: "withdraw-7",
  });
  expect(withdrawn.status).toBe(200);
  scratch.advance(31_000);
  await keep(hub, scratch.clock.now(), moved);
  expect(await signed(publisherPoll)).not.toMatchObject({
    payload: { step: "prepare" },
  });
  expect((await reserve()).status).not.toBe(200);
  expect((await firstControl(hub, headers)).wish).toMatchObject({
    stage: "ended",
    endReason: "withdrawn",
  });
});

test("a hold on the new base ends a press for good, also once it is lifted", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers, signed } = await configuredPublisher(scratch, hub);
  const requestId = await newWish(hub, headers, "press-7");
  const facts = async (hold: boolean) => {
    scratch.advance(1);
    const base = "d".repeat(40);
    await keep(hub, scratch.clock.now(), { paths: ["widget.ts"], base, hold });
  };
  await facts(false);
  expect(await signed(publisherPoll)).toMatchObject({
    payload: { step: "prepare", target: { requestId } },
  });
  await facts(true);
  await facts(false);
  expect(await signed(publisherPoll)).not.toMatchObject({
    payload: { step: "prepare" },
  });
  expect((await firstControl(hub, headers)).wish).toMatchObject({
    stage: "ended",
    endReason: "hold",
  });
});

test("a press that its host can't send yet leaves the turn to the next one", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers, signed } = await configuredPublisher(scratch, hub);
  const first = await newWish(hub, headers, "press-7");
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), { prNumber: 8, paths: ["widget.ts"] });
  const [next] = (await show(hub, headers, [pullOf(8)])).items;
  assert(next);
  const added = await browserPost(
    hub,
    headers,
    "wish",
    wish(next.evidenceRevision, {
      workId: pullOf(8),
      prNumber: 8,
      idempotencyKey: "press-8",
    }),
  );
  expect(added.status).toBe(200);
  const second = (await show(hub, headers, [pullOf(8)])).items[0]?.wish
    ?.requestId;
  assert(second);
  expect(await signed(publisherPoll)).toMatchObject({
    payload: { step: "prepare", target: { requestId: first } },
  });
  await signed({ step: "waiting", requestId: first, reason: "threads-open" });
  expect(
    await signed({ ...publisherPoll, afterRequestId: first }),
  ).toMatchObject({
    payload: { step: "prepare", target: { requestId: second } },
  });
  // The first one keeps its place for the next round.
  expect(await signed(publisherPoll)).toMatchObject({
    payload: { step: "prepare", target: { requestId: first } },
  });
});
