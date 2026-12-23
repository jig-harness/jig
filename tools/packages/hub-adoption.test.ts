// Scope: the pull requests of the authors that the configuration lists: the Hub
// takes one over only once it needs work, and leaves every other one alone.
import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { createAdoptions } from "../../packages/hub/src/program/adoptions.ts";
import { REPAIR_READ_BOUND_MS } from "../../packages/hub/src/drives/round.ts";
import { createTakeOver } from "../../packages/hub/src/program/take-over.ts";
import { FORGE, REPO_ID } from "./hub-intake-fixture.ts";
import { list, person, PULL, pullAnswer } from "./hub-read-fixture.ts";
import {
  ISSUE_WORK,
  ledger,
  merged,
  openTakeover,
  PULL_WORK,
  REPO,
  show,
  type Shown,
} from "./hub-takeover-fixture.ts";

const BOT = {
  author: { __typename: "Bot", login: "dependency-bot", databaseId: 77 },
};
const AUTHORS = ["dependency-bot[bot]", "Person-501"];
const never = new AbortController().signal;

async function openAdoption(takeOverAuthors: readonly string[] = AUTHORS) {
  const on = await openTakeover({ takeOverAuthors });
  const told: string[] = [];
  const clock = {
    wallMs: on.scratch.clock.now,
    sleep: () => Promise.resolve("elapsed" as const),
  };
  const { source } = on;
  const storage = on.store();
  const look = createAdoptions({
    storage,
    clock,
    source,
    takeOver: createTakeOver({ storage, clock, source }),
    onAnswer: (workId, refused, holders) =>
      told.push(
        `${workId} ${refused?.code ?? "taken"}${holders?.length ? ` by ${holders.join(" ")}` : ""}`,
      ),
  });
  return Object.assign(on, {
    told,
    look: () => look(never),
    /** The first read shows who opened it, and the next one reads it whole. */
    async sees(shown: Shown) {
      on.reads.answer("JigPull", () => pullAnswer({ ...shown.more }));
      await on.reads.refresher.refresh(PULL);
      await on.read(shown);
      await look(never);
    },
    isTaken: () => on.store().isTakenOver(PULL_WORK),
  });
}

test("a bot's healthy pull request waits for a person, and a red one gets rounds and one follow-up", async () => {
  await using on = await openAdoption();
  await on.sees({ more: BOT });
  expect(on.isTaken()).toBe(false);
  expect(on.told).toEqual([]);
  // It is read again as often as one of the Hub's own.
  const toRead = (authors: readonly string[]) =>
    on
      .store()
      .pullsToRead(PULL.partition, REPO, on.scratch.clock.now(), authors);
  expect(toRead(AUTHORS)).toEqual([PULL]);
  expect(toRead(["octocat"])).toEqual([]);
  await on.sees({ check: "FAILURE", more: BOT });
  expect(on.told).toEqual([`${PULL_WORK} taken`]);
  expect(on.rounds()).toEqual([PULL_WORK]);
  // The same look again, and the command for it, change nothing.
  await on.look();
  expect(await on.takeOver()).toMatchObject({ recorded: false });
  expect(on.told).toHaveLength(1);
  // It stays the Hub's once it is healthy again.
  await on.sees({ head: "7".repeat(40), more: BOT });
  expect(on.isTaken()).toBe(true);
  expect(on.rounds()).toEqual([]);
  await on.read({ head: "7".repeat(40), more: { ...BOT, ...merged } });
  expect(on.followups()).toEqual([PULL_WORK]);
});

test("a healthy pull request that a person merges gets no follow-up", async () => {
  await using on = await openAdoption();
  await on.sees({ more: BOT });
  await on.read({ more: { ...BOT, ...merged } });
  await on.look();
  expect(on.isTaken()).toBe(false);
  expect(on.followups()).toEqual([]);
});

test.each([
  ["somebody else's", { author: person(502) }, AUTHORS, []],
  [
    "a person with the login of the app",
    { author: person(9, "dependency-bot") },
    AUTHORS,
    [],
  ],
  ["one whose author is no longer listed", BOT, [], []],
  ["a held one", BOT, AUTHORS, ["jig:hold"]],
] as const)("%s stays alone", async (_, more, authors, labels) => {
  await using on = await openAdoption(authors);
  await on.sees({ check: "FAILURE", labels, more });
  await on.look();
  expect(on.isTaken()).toBe(false);
  expect(on.told).toEqual([]);
});

const thread = {
  id: "thread-1",
  isResolved: false,
  comments: {
    totalCount: 1,
    nodes: [{ authorAssociation: "MEMBER", author: { __typename: "User" } }],
  },
};

// A person's login counts in any case.
test.each([
  ["a conflict", { mergeable: "CONFLICTING" }],
  ["an open thread", { reviewThreads: { ...list([thread]), totalCount: 1 } }],
])("%s alone is work", async (_, more) => {
  await using on = await openAdoption();
  await on.sees({ more });
  expect(on.told).toEqual([`${PULL_WORK} taken`]);
  expect(on.rounds()).toEqual([PULL_WORK]);
});

test("what changed at GitHub after the last read decides", async () => {
  await using on = await openAdoption();
  await on.sees({ more: BOT });
  await on.read({ check: "FAILURE", more: BOT });
  // The author holds it, and the Hub has not heard of that yet.
  show(on.reads, { check: "FAILURE", labels: ["jig:hold"], more: BOT });
  await on.look();
  expect(on.isTaken()).toBe(false);
  expect(on.told).toEqual([`${PULL_WORK} no-work`]);
});

test("a pull request whose issue is held stays alone", async () => {
  await using on = await openAdoption();
  await on.seedIssue();
  await on.store().recordWorkControl({
    requestId: "control-hold",
    target: ISSUE_WORK,
    action: "hold",
    actor: "operator",
    revision: 1,
  });
  const closes = { number: 12, repository: { databaseId: REPO_ID } };
  await on.sees({
    check: "FAILURE",
    more: { ...BOT, closingIssuesReferences: list([closes]) },
  });
  expect(on.told).toEqual([`${PULL_WORK} held`]);
  expect(on.isTaken()).toBe(false);
});

test("a refusal is told once and judged again later", async () => {
  await using on = await openAdoption();
  await on.sees({ check: "FAILURE", comments: [ledger(on.at())], more: BOT });
  const driven = `${PULL_WORK} earlier-line-driven`;
  expect(on.told).toEqual([driven]);
  // Its drive ended, and the Hub looks again after ten minutes.
  const idle = {
    check: "FAILURE",
    comments: [ledger(on.at(), { state: "stopped" })],
    more: BOT,
  } as const;
  await on.sees(idle);
  expect(on.isTaken()).toBe(false);
  on.scratch.advance(600_000);
  await on.sees(idle);
  expect(on.told).toEqual([driven, `${PULL_WORK} taken`]);
});

test("a person has to name the issue when there may be several", async () => {
  await using on = await openAdoption();
  const closes = (number: number) => ({
    number,
    repository: { databaseId: REPO_ID },
  });
  await on.sees({
    check: "FAILURE",
    more: { ...BOT, closingIssuesReferences: list([closes(12), closes(13)]) },
  });
  expect(on.told).toEqual([`${PULL_WORK} several-issues`]);
  expect(on.isTaken()).toBe(false);
});

test("of forty that need work at once, three are repaired at a time", async () => {
  await using on = await openAdoption();
  const numbers = Array.from({ length: 40 }, (_, index) => index + 1);
  const green = new Set<number>();
  on.reads.answer("JigPull", ({ variables }) =>
    pullAnswer({ ...BOT, number: Number(variables.number) }),
  );
  on.reads.answer("JigPullReadiness", (request) => {
    const number = Number(request.variables.number);
    type Answer = Parameters<typeof on.reads.answer>[1];
    const answers = new Map<string, Answer>();
    show(
      { answer: (operation, answer) => void answers.set(operation, answer) },
      {
        check: green.has(number) ? "SUCCESS" : "FAILURE",
        more: { ...BOT, number, headRefName: `bot/update-${number}` },
      },
    );
    const answer = answers.get(request.operation);
    if (!answer) throw new Error("no answer to the read of a pull request");
    return answer(request);
  });
  const read = async (number: number) => {
    on.scratch.advance(10);
    const { partition } = PULL;
    const target = `["pull",${number}]`;
    await on.reads.refresher.refresh({ partition, target });
  };
  // The first read shows who opened it, and the next one reads it whole.
  for (const number of [...numbers, ...numbers]) await read(number);
  const taken = () =>
    numbers.filter((number) =>
      on.store().isTakenOver(PULL_WORK.replace(/7$/, String(number))),
    );
  await on.look();
  await on.look();
  expect(taken()).toEqual([1, 2, 3]);
  // One that is repaired makes room for one more.
  green.add(2);
  await read(2);
  await on.look();
  await on.look();
  expect(taken()).toEqual([1, 2, 3, 4]);
  // Those whose last read is too old keep their places.
  on.scratch.advance(200_000);
  for (const number of [5, 6, 7]) await read(number);
  await on.look();
  await on.look();
  expect(taken()).toEqual([1, 2, 3, 4]);
});

const workOf = (number: number) => `pull:${FORGE}:${REPO_ID}:${number}`;

/** Script the reads of several pull requests of the repository, each read
 * twice: once for its author, once whole. */
async function pullNumbers(
  on: Awaited<ReturnType<typeof openAdoption>>,
  numbers: readonly number[],
  shownOf: (number: number) => Shown,
) {
  on.reads.answer("JigPull", ({ variables }) => {
    const number = Number(variables.number);
    return pullAnswer({ ...BOT, ...shownOf(number).more, number });
  });
  on.reads.answer("JigPullReadiness", (request) => {
    const number = Number(request.variables.number);
    type Answer = Parameters<typeof on.reads.answer>[1];
    const answers = new Map<string, Answer>();
    show(
      { answer: (operation, answer) => void answers.set(operation, answer) },
      {
        ...shownOf(number),
        more: {
          ...BOT,
          ...shownOf(number).more,
          number,
          headRefName: `bot/update-${number}`,
        },
      },
    );
    const answer = answers.get(request.operation);
    if (!answer) throw new Error("no answer to the read of a pull request");
    return answer(request);
  });
  for (const number of [...numbers, ...numbers]) {
    on.scratch.advance(10);
    await on.reads.refresher.refresh({
      partition: PULL.partition,
      target: `["pull",${number}]`,
    });
  }
}

test("due rounds in a repository that no host grant names do not hold the repair places", async () => {
  await using on = await openAdoption();
  const ungranted = [1, 2, 3];
  const granted = 4;
  await pullNumbers(on, [...ungranted, granted], () => ({ check: "FAILURE" }));
  // Taken over as belonging to a repository that the host's grant does not name.
  for (const number of ungranted) {
    const taken = await on.store().takeOverPull({
      forgeId: FORGE,
      repositoryId: String(REPO_ID),
      number,
      repo: "ungranted/repository",
      actor: "configured-author",
      defaultBranch: "main",
      baseBranch: "main",
      authors: AUTHORS,
    });
    expect(taken).toMatchObject({ ok: true });
  }
  expect(on.store().pullsInRepair(FORGE, String(REPO_ID))).toBe(0);
  await on.look();
  expect(on.store().isTakenOver(workOf(granted))).toBe(true);
  expect(on.told).toEqual([`${workOf(granted)} taken`]);
});

test("a lapsed read gives up its place after the bound, and a fresh due round takes it back", async () => {
  await using on = await openAdoption();
  const places = () => on.store().pullsInRepair(FORGE, String(REPO_ID));
  await on.sees({ check: "FAILURE", more: BOT });
  expect(places()).toBe(1);
  // Its last read expired, and more than the bound ago.
  on.scratch.advance(REPAIR_READ_BOUND_MS + 1);
  expect(places()).toBe(0);
  // A fresh read with a due round counts again.
  await on.sees({ check: "FAILURE", more: BOT });
  expect(places()).toBe(1);
});

test("three holders keep a fourth from being taken over, and the full limit is told once", async () => {
  await using on = await openAdoption();
  const holders = [1, 2, 3];
  const fourth = 4;
  await pullNumbers(on, [...holders, fourth], () => ({ check: "FAILURE" }));
  await on.look();
  expect(
    holders.map((number) => on.store().isTakenOver(workOf(number))),
  ).toEqual([true, true, true]);
  expect(on.store().isTakenOver(workOf(fourth))).toBe(false);
  // Each holds its place for a real reason: an attempt, a due round, pending checks.
  expect(await on.offer("offerRound", workOf(1))).toMatchObject({ ok: true });
  const lease = await on.claim(workOf(1));
  assert(typeof lease === "object", String(lease));
  await pullNumbers(on, [3], () => ({ check: null }));
  await on.look();
  await on.look();
  expect(on.store().isTakenOver(workOf(fourth))).toBe(false);
  const full = on.told.filter((line) => line.includes(" repair-full"));
  expect(full).toHaveLength(1);
  expect(full[0]).toContain(`${workOf(fourth)} repair-full`);
  for (const number of holders) expect(full[0]).toContain(workOf(number));
});

test("a pull request keeps its place while its attempt or its checks run", async () => {
  await using on = await openAdoption();
  const places = () => on.store().pullsInRepair(FORGE, String(REPO_ID));
  await on.sees({ check: "FAILURE", more: BOT });
  expect(places()).toBe(1);
  expect(await on.offer("offerRound")).toMatchObject({ ok: true });
  await on.feed.poll(null, { takenOverPulls: true });
  const lease = await on.claim();
  assert(typeof lease === "object", String(lease));
  // A hold leaves the attempt running until its host has stopped it.
  await on.read({ check: "FAILURE", labels: ["jig:hold"], more: BOT });
  expect(places()).toBe(1);
  // So does another base, which ends its rounds.
  await on.read({ check: "FAILURE", more: { ...BOT, baseRefName: "next" } });
  expect(places()).toBe(1);
  await on.read({ check: "FAILURE", labels: ["jig:hold"], more: BOT });
  expect(await on.end(lease)).toMatchObject({ ok: true });
  expect(places()).toBe(0);
  const head = "7".repeat(40);
  await on.read({ head, check: null, more: BOT });
  expect(places()).toBe(1);
  await on.read({ head, more: BOT });
  expect(places()).toBe(0);
});
