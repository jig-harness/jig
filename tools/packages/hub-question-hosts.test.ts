// Scope: which hosts carry an agent's questions, and what the next attempt is
// told of the answer (docs/adr/ADR-0036).
import { expect, test } from "bun:test";
import { hostChoice } from "../../packages/hub/src/program/host-choice.ts";
import { openHost, request } from "./hub-enrollment-fixture.ts";
import {
  ISSUE,
  openQuestions,
  type Questions,
  questionOf,
  REPO,
  WORK_ID,
} from "./hub-question-fixture.ts";
import { SCOPE } from "./hub-offers-fixture.ts";
import { refused } from "./hub-viewer-requests.ts";

const offered = async (on: Questions, more?: object) =>
  (await on.next(more)).events.map(({ payload }) => payload);

test("a verified host that carries questions is told that its agent may ask", async () => {
  await using on = await openQuestions();
  await on.dispatch(ISSUE);
  expect(await offered(on)).toMatchObject([{ workId: WORK_ID, mayAsk: true }]);
});

test("the verified list alone does not let a host ask", async () => {
  await using on = await openQuestions({}, { agentQuestions: undefined });
  const { offer } = await on.start();
  expect(offer).not.toHaveProperty("mayAsk");
});

test("with questions off, an asked result fails with its words and no question in Inbox", async () => {
  await using on = await openQuestions({}, { agentQuestions: () => false });
  expect(await on.report(await on.start())).toMatchObject({ status: 200 });
  expect(on.work()).toMatchObject({
    attempt: {
      terminal: "failed",
      refusal: expect.stringContaining(questionOf().call.question),
    },
    controls: [],
  });
  expect((await on.inbox()).map(({ category }) => category)).toEqual([
    "budget-exhausted",
  ]);
});

test("a waiting question can be answered after disabling questions at restart", async () => {
  let enabled = true;
  await using on = await openQuestions({}, { agentQuestions: () => enabled });
  expect(await on.report(await on.start())).toMatchObject({ status: 200 });
  const intent = await on.intent({ note: "Typed rows, please." });
  enabled = false;
  await on.hub.restart();
  expect(await on.send(intent)).toMatchObject({ status: 200 });
  await on.next();
  await on.settle();
  const [offer] = await offered(on);
  expect(offer).toMatchObject({
    answers: [{ option: "B", note: "Typed rows, please." }],
  });
  expect(offer).not.toHaveProperty("mayAsk");
});

test("a host that does not carry questions is told nothing of them", async () => {
  await using on = await openQuestions();
  await on.dispatch(ISSUE);
  const [offer] = await offered(on, {});
  expect(offer).toBeDefined();
  expect(offer).not.toHaveProperty("mayAsk");
  expect(offer).not.toHaveProperty("answers");
});

/** Each leaves this host without the proof that Publish needs too. */
const unproven: [string, (on: Questions) => Promise<void> | void][] = [
  ["no proof", ({ verified }) => void verified.splice(0)],
  [
    "the proof of another host",
    ({ verified }) => void verified.splice(0, 1, "another-host"),
  ],
  [
    "a proof that a newer host ended",
    async ({ hub, scratch }) => {
      const newer = openHost(scratch, hub, "newer");
      await newer.join({ ...request, scope: SCOPE });
    },
  ],
];

test.each(unproven)(
  "a host with %s is not told, and its question is a failed attempt with its words",
  async (_, lose) => {
    await using on = await openQuestions();
    await on.dispatch(ISSUE);
    await lose(on);
    const served = await on.next();
    expect(served.events[0]?.payload).not.toHaveProperty("mayAsk");
    const taken = await on.take(served);
    expect(await on.report(taken)).toMatchObject({ status: 200 });
    expect(on.work()).toMatchObject({
      attempt: {
        terminal: "failed",
        refusal: expect.stringContaining(questionOf().call.question),
      },
      order: { remaining: 0 },
      controls: [],
    });
    const items = await on.inbox();
    expect(items.map(({ category }) => category)).toEqual(["budget-exhausted"]);
  },
);

test.each(unproven)(
  "nobody can answer while the host that asked has %s",
  async (_, lose) => {
    await using on = await openQuestions();
    await on.report(await on.start());
    const intent = await on.intent();
    await lose(on);
    expect(await on.send(intent)).toEqual(refused(403, "effect-forbidden"));
    expect(on.work().controls).toEqual(["hold"]);
  },
);

test("a question waits while its host is off the list, and can be answered after", async () => {
  await using on = await openQuestions();
  await on.report(await on.start());
  const intent = await on.intent();
  on.verified.splice(0);
  await on.settle();
  expect(await on.inbox()).toHaveLength(1);
  on.verified.push(on.hostId);
  expect(await on.send(intent)).toMatchObject({ status: 200 });
});

test("the next attempt gets the answer and nothing wider", async () => {
  await using on = await openQuestions();
  const first = await on.start();
  await on.report(first);
  const { questionDigest } = await on.waiting();
  await on.send(await on.intent({ note: "Typed rows, please." }));
  await on.settle();
  const [offer] = await offered(on);
  const { answers, ...rest } = offer as typeof first.offer;
  expect(answers).toEqual([
    {
      question: questionOf(),
      questionDigest,
      decidedBy: "person",
      withinOrder: true,
      option: "B",
      note: "Typed rows, please.",
      answeredAtMs: on.scratch.clock.now(),
    },
  ]);
  const same = ["repo", "workId", "actionKind", "target", "mayAsk"] as const;
  for (const field of same) expect(rest[field]).toEqual(first.offer[field]);
  expect(Object.keys(rest).toSorted()).toEqual(
    Object.keys(first.offer).toSorted(),
  );
});

test("work with an answer goes only to a host that can read it", async () => {
  await using on = await openQuestions();
  await on.report(await on.start());
  await on.send(await on.intent());
  await on.next({});
  const choice = () =>
    hostChoice(on.hub.hub, on.scratch.clock.now()).pick(
      REPO,
      undefined,
      WORK_ID,
    );
  expect(choice()).toEqual({ why: "hosts-outdated" });
  await on.next();
  expect(choice()).toMatchObject({ host: { hostId: on.hostId } });
  await on.settle();
  expect(await offered(on, {})).toEqual([]);
  expect(await offered(on)).toMatchObject([{ answers: [{ option: "B" }] }]);
});
