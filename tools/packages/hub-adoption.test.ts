// Scope: the pull requests of the authors that the configuration lists: the Hub
// takes one over only once it needs work, and leaves every other one alone.
import { expect, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import {
  type LogInput,
  projectLogRecord,
} from "../../packages/hub/src/core/log-record.ts";
import {
  ADOPTION_LOG_EVENTS,
  createAdoptions,
  logAdoption,
} from "../../packages/hub/src/program/adoptions.ts";
import { REPAIR_READ_BOUND_MS } from "../../packages/hub/src/drives/round.ts";
import { RefusedCommand } from "../../packages/hub/src/program/administration-input.ts";
import { createTakeOver } from "../../packages/hub/src/program/take-over.ts";
import {
  type RecoveredHubStorage,
  repoPartition,
} from "../../packages/hub/src/storage/index.ts";
import { openHost, request, signedBy } from "./hub-enrollment-fixture.ts";
import {
  BASE,
  FOREIGN_REPO_ID,
  FORGE,
  HEAD,
  REPO_ID,
} from "./hub-intake-fixture.ts";
import {
  baseAnswer,
  list,
  person,
  PULL,
  pullAnswer,
  REPOSITORY,
} from "./hub-read-fixture.ts";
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

import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";

const BOT = {
  author: { __typename: "Bot", login: "dependency-bot", databaseId: 77 },
};
const AUTHORS = ["dependency-bot[bot]", "Person-501"];
const never = new AbortController().signal;
const OTHER = {
  ...REPOSITORY,
  repositoryId: String(FOREIGN_REPO_ID),
  name: "ungranted",
};
const OTHER_REPO = "example-owner/ungranted";
const REPOSITORY_IDS = [String(REPO_ID)];

async function openAdoption(
  takeOverAuthors: readonly string[] = AUTHORS,
  secondRepository = false,
) {
  const on = await openTakeover({
    takeOverAuthors,
    ...(secondRepository
      ? {
          repositories: [
            { repositoryId: String(REPO_ID), repoId: REPO },
            { repositoryId: OTHER.repositoryId, repoId: OTHER_REPO },
          ],
        }
      : {}),
  });
  const told: string[] = [];
  const entries: LogInput[] = [];
  const log = logAdoption({ log: (entry) => void entries.push(entry) });
  const clock = {
    wallMs: on.scratch.clock.now,
    sleep: () => Promise.resolve("elapsed" as const),
  };
  const source = secondRepository
    ? { ...on.source, repositories: [...on.source.repositories, OTHER] }
    : on.source;
  const storage = on.store();
  const look = createAdoptions({
    storage,
    clock,
    source,
    takeOver: createTakeOver({ storage, clock, source }),
    onAnswer: (workId, refused, holders) => {
      log(workId, refused, holders);
      told.push(
        `${workId} ${refused?.code ?? "taken"}${holders?.length ? ` by ${holders.join(" ")}` : ""}`,
      );
    },
  });
  return Object.assign(on, {
    told,
    entries,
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

let statusSeq = 0;

/** Let the host say which providers its runners reach for each stage. */
async function reportRoutes(
  on: Awaited<ReturnType<typeof openAdoption>>,
  routes: readonly {
    repo: string;
    pickup: readonly string[];
    repair: readonly string[];
    review: readonly string[];
    followup: readonly string[];
  }[],
  slots = 3,
) {
  statusSeq += 1;
  const reply = await signedBy(
    on.hostState.state.current(),
    on.hub.pin,
    on.scratch.clock,
    "/v1/status",
    {
      kind: "host.status",
      v: 1,
      id: `status-${statusSeq}`,
      payload: {
        hostSampleSeq: statusSeq,
        sampledAtMs: on.scratch.clock.now(),
        availableSlots: slots,
        activeAttempts: 0,
        degraded: slots === 0,
        accountWalls: [],
        ...(slots === 0 ? { usableSlots: 0 } : {}),
        runnerProviderRoutes: routes,
      },
    },
  )();
  expect(reply).toMatchObject({ status: 200, kind: "host.status.recorded" });
}

/** Read the managed base with this provider allow list. */
async function allowProviders(
  on: Awaited<ReturnType<typeof openAdoption>>,
  providers: readonly string[],
) {
  on.reads.answer("JigBase", () =>
    baseAnswer(
      undefined,
      {
        isTruncated: false,
        text: `dispatch: {allowed_providers: [${providers.join(", ")}]}`,
      },
      { target: { oid: "a".repeat(40) } },
    ),
  );
  await on.reads.github.base(REPOSITORY, never);
}

const routesFor = (repair: readonly string[]) => [
  {
    repo: REPO,
    pickup: ["openai"],
    repair: [...repair],
    review: ["anthropic"],
    followup: [],
  },
];

test("a due round holds no place when no serving host has an allowed provider", async () => {
  await using on = await openAdoption();
  const store: RecoveredHubStorage = on.store();
  const places = () => store.pullsHoldingPlaces(FORGE, String(REPO_ID));
  const workPlace = () =>
    store.readViewer(
      on.scratch.clock.now,
      async (view: unknown) =>
        (
          view as {
            workItem: (
              workId: string,
              repositoryIds: readonly string[],
            ) => { repair?: { place?: string } } | undefined;
          }
        ).workItem(PULL_WORK, REPOSITORY_IDS)?.repair?.place,
    );
  await reportRoutes(on, routesFor(["anthropic"]));
  await allowProviders(on, ["openai"]);
  await on.sees({ check: "FAILURE", more: BOT });
  expect(store.roundStage(PULL_WORK)).toBe("repair");
  expect(places()).toEqual([]);
  expect(await workPlace()).toBeUndefined();
});

test("a compatible route returns the place, and a full host keeps it", async () => {
  await using on = await openAdoption();
  const store: RecoveredHubStorage = on.store();
  const places = () => store.pullsHoldingPlaces(FORGE, String(REPO_ID));
  const workPlace = () =>
    store.readViewer(
      on.scratch.clock.now,
      async (view: unknown) =>
        (
          view as {
            workItem: (
              workId: string,
              repositoryIds: readonly string[],
            ) => { repair?: { place?: string } } | undefined;
          }
        ).workItem(PULL_WORK, REPOSITORY_IDS)?.repair?.place,
    );
  await reportRoutes(on, routesFor(["anthropic"]));
  await allowProviders(on, ["openai"]);
  await on.sees({ check: "FAILURE", more: BOT });
  expect(places()).toEqual([]);
  await reportRoutes(on, routesFor(["openai"]));
  expect(places()).toEqual([{ workId: PULL_WORK, place: "round" }]);
  expect(await workPlace()).toBe("round");
  // A full host can still be offered the round when a slot frees up.
  await reportRoutes(on, routesFor(["openai"]), 0);
  expect(places()).toEqual([{ workId: PULL_WORK, place: "round" }]);
  expect(await workPlace()).toBe("round");
});

test("an unread managed base releases a due repair place and refreshes Work", async () => {
  await using on = await openAdoption();
  const store = on.store();
  const now = on.scratch.clock.now;
  const places = () => store.pullsHoldingPlaces(FORGE, String(REPO_ID));
  await reportRoutes(on, routesFor(["openai"]));
  await allowProviders(on, ["openai"]);
  await on.sees({ check: "FAILURE", more: BOT });
  expect(places()).toEqual([{ workId: PULL_WORK, place: "round" }]);

  const before = store.feedPosition(now());
  const began = now();
  on.scratch.advance(1);
  await allowProviders(on, ["not-a-provider"]);
  expect(store.roundStage(PULL_WORK)).toBe("repair");
  expect(places()).toEqual([]);
  expect(
    await store.readViewer(now, async (view) =>
      view.feedChanges(before, now(), REPOSITORY_IDS)?.work.has(PULL_WORK),
    ),
  ).toBe(true);
  await store.recordRepoProviderPolicy(REPO, ["openai"], began);
  expect(places()).toEqual([]);

  on.scratch.advance(1);
  await allowProviders(on, ["openai"]);
  expect(places()).toEqual([{ workId: PULL_WORK, place: "round" }]);

  on.reads.answer("JigBase", () => ({
    kind: "refused",
    code: "invalid-reply",
  }));
  on.scratch.advance(1);
  expect(await on.reads.github.base(REPOSITORY, never)).toMatchObject({
    ok: false,
  });
  expect(places()).toEqual([]);
});

test("identical provider reads advance the observation fence without a decision", async () => {
  await using on = await openAdoption();
  const store = on.store();
  const now = on.scratch.clock.now;
  await reportRoutes(on, routesFor(["openai"]));
  await allowProviders(on, ["openai", "anthropic"]);
  await on.sees({ check: "FAILURE", more: BOT });
  const began = now();
  const before = store.decisions();
  on.scratch.advance(2);
  await allowProviders(on, ["openai", "anthropic"]);
  expect(store.decisions()).toBe(before);
  on.scratch.advance(1);
  await allowProviders(on, ["anthropic", "openai"]);
  expect(store.decisions()).toBe(before);
  await store.recordRepoProviderPolicy(REPO, ["anthropic"], began + 1);
  expect(store.decisions()).toBe(before);
  expect(store.pullsHoldingPlaces(FORGE, String(REPO_ID))).toEqual([
    { workId: PULL_WORK, place: "round" },
  ]);
});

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
  // Those whose last read is too old keep their places while the host serves.
  on.scratch.advance(200_000);
  await on.feed.poll(null, { takenOverPulls: true });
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

async function takeNumber(
  on: Awaited<ReturnType<typeof openAdoption>>,
  number: number,
  repositoryId = String(REPO_ID),
  repo = REPO,
) {
  const taken = await on.store().takeOverPull({
    forgeId: FORGE,
    repositoryId,
    repo,
    number,
    actor: "operator",
    defaultBranch: "main",
    baseBranch: "main",
  });
  expect(taken).toMatchObject({ ok: true, value: { taken: { repo } } });
}

test("due rounds in a repository that no host grant names do not hold the repair places", async () => {
  await using on = await openAdoption(AUTHORS, true);
  const partition = repoPartition(FORGE, OTHER.repositoryId);
  const store = on.store();
  expect(await store.addPartition(partition)).toMatchObject({ ok: true });
  const conflicts = [1, 2, 3];
  for (const number of conflicts) {
    const at = on.scratch.clock.now();
    const recorded = await store.recordTrustedRead({
      captured: store.captureSourceTarget({
        partition,
        target: JSON.stringify(["pull", number]),
      }),
      coverage: "complete",
      sourceUpdatedAtMs: at,
      reads: [
        {
          kind: "forge",
          repositoryId: OTHER.repositoryId,
          observation: {
            sourceInstanceId: FORGE,
            repo: OTHER_REPO,
            prNumber: number,
            observedAtMs: at,
            headSha: HEAD,
            baseSha: BASE,
            state: "open",
            mergeableState: "dirty",
            unresolvedThreadCount: 0,
            pullLabels: [],
            approvalEvidence: {
              baseRef: "main",
              coverage: "complete",
              events: [],
              forgeDecision: "none",
            },
          },
        },
      ],
      pullReadiness: {
        headBranch: {
          name: `topic/${number}`,
          repositoryId: OTHER.repositoryId,
        },
        managedBase: "main",
        mergeable: "CONFLICTING",
        mergeState: "DIRTY",
        policy: {
          revision: null,
          requiredChecks: [],
          reviewerApp: null,
          reviewerPattern: null,
          reviewWitness: null,
          holdLabels: ["jig:hold"],
        },
        checks: [],
        threadsComplete: true,
        points: [],
        reviewedHead: false,
        earlierLine: {},
      },
    });
    expect(recorded).toMatchObject({ ok: true });
    await takeNumber(on, number, OTHER.repositoryId, OTHER_REPO);
  }
  expect(store.roundsToOffer(FORGE, OTHER.repositoryId)).toEqual(
    conflicts.map((number) => `pull:${FORGE}:${OTHER.repositoryId}:${number}`),
  );
  expect(store.pullsHoldingPlaces(FORGE, OTHER.repositoryId)).toEqual([]);
  const fourth = 4;
  await pullNumbers(on, [fourth], () => ({ check: "FAILURE" }));
  expect(store.pullsToAdopt(FORGE, String(REPO_ID), REPO, AUTHORS)).toEqual([
    fourth,
  ]);
  await on.look();
  expect(store.isTakenOver(workOf(fourth))).toBe(true);
  expect(on.told).toEqual([`${workOf(fourth)} taken`]);
});

test("adoption and Work agree when a machine stops polling, returns, or drops takeover support", async () => {
  await using on = await openAdoption();
  const store = on.store();
  await on.sees({ check: "FAILURE", more: BOT });
  const places = () => store.pullsHoldingPlaces(FORGE, String(REPO_ID));
  const workPlace = () =>
    store.readViewer(
      on.scratch.clock.now,
      async (view) => view.workItem(PULL_WORK, REPOSITORY_IDS)?.repair?.place,
    );
  expect(places()).toEqual([{ workId: PULL_WORK, place: "round" }]);
  expect(await workPlace()).toBe("round");
  const now = on.scratch.clock.now;
  on.scratch.advance(60_000);
  await on.read({ check: "FAILURE", more: BOT });
  const before = store.feedPosition(now());
  const changedRows = (since: typeof before) =>
    store.readViewer(
      now,
      async (view) => view.feedChanges(since, now(), REPOSITORY_IDS)?.work,
    );
  on.scratch.advance(60_000);
  expect((await changedRows(before))?.has(PULL_WORK)).toBe(true);
  expect(store.roundStage(PULL_WORK)).toBe("repair");
  expect(places()).toEqual([]);
  expect(await workPlace()).toBeUndefined();
  const beforeReturn = store.feedPosition(now());
  // A feed request can arrive in the same millisecond as the viewer position.
  await on.feed.poll(null, { takenOverPulls: true });
  on.scratch.advance(1);
  expect((await changedRows(beforeReturn))?.has(PULL_WORK)).toBe(true);
  expect(places()).toEqual([{ workId: PULL_WORK, place: "round" }]);
  expect(await workPlace()).toBe("round");
  const beforeCapabilityChange = store.feedPosition(now());
  on.scratch.advance(1);
  await on.feed.poll(null);
  expect((await changedRows(beforeCapabilityChange))?.has(PULL_WORK)).toBe(
    true,
  );
  expect(places()).toEqual([]);
  expect(await workPlace()).toBeUndefined();
});

test("a changed grant retires the last feed contact and refreshes Work", async () => {
  await using on = await openAdoption(AUTHORS, true);
  const store = on.store();
  await on.sees({ check: "FAILURE", more: BOT });
  const places = () => store.pullsHoldingPlaces(FORGE, String(REPO_ID));
  const now = on.scratch.clock.now;
  const before = store.feedPosition(now());
  const enrollment = store
    .enrollments()
    .find(({ role }) => role === "dispatcher");
  assert(enrollment);
  expect(places()).toHaveLength(1);
  await on.hub.admin.changeGrant({
    hostId: enrollment.hostId,
    scope: enrollment.scope,
    ownerEligible: enrollment.ownerEligible,
    actor: "operator",
  });
  const placesBeforeContact = places();
  const changed = await store.readViewer(now, async (view) =>
    view.feedChanges(before, now(), REPOSITORY_IDS)?.work.has(PULL_WORK),
  );
  expect({ placesBeforeContact, changed }).toEqual({
    placesBeforeContact: [],
    changed: true,
  });
  on.scratch.advance(1);
  await on.feed.poll(null, { takenOverPulls: true });
  expect(places()).toHaveLength(1);
});

test("a host grant only refreshes Work in repositories it named", async () => {
  await using on = await openAdoption(AUTHORS, true);
  const { hub, scratch } = on;
  const store = on.store();
  await on.sees({ check: "FAILURE", more: BOT });
  const now = scratch.clock.now;
  const before = store.feedPosition(now());
  const scope = { ...request.scope, repositories: [OTHER_REPO] };
  await openHost(scratch, hub, "other-host").join({ ...request, scope });
  const changedRows = (since: typeof before) =>
    store.readViewer(now, async (view) =>
      view.feedChanges(since, now(), REPOSITORY_IDS)?.work.has(PULL_WORK),
    );
  expect(await changedRows(before)).toBe(false);

  const changed = store
    .enrollments()
    .find((host) => host.scope.repositories.includes(REPO));
  assert(changed);
  const beforeNarrow = store.feedPosition(now());
  await hub.admin.changeGrant({
    hostId: changed.hostId,
    scope,
    ownerEligible: changed.ownerEligible,
    actor: "operator",
  });
  expect(await changedRows(beforeNarrow)).toBe(true);
});

test("grant expiry refreshes Work while the last feed and pull read are fresh", async () => {
  await using on = await openAdoption();
  const store = on.store();
  await on.sees({ check: "FAILURE", more: BOT });
  const now = on.scratch.clock.now;
  const enrollment = store
    .enrollments()
    .find(({ role }) => role === "dispatcher");
  assert(enrollment);
  on.scratch.advance(enrollment.grantExpiresAtMs - now() - 1_010);
  await on.feed.poll(null, { takenOverPulls: true });
  await on.read({ check: "FAILURE", more: BOT });
  expect(store.pullsHoldingPlaces(FORGE, String(REPO_ID))).toHaveLength(1);
  const before = store.feedPosition(now());
  on.scratch.advance(10);
  const changed = await store.readViewer(now, async (view) =>
    view.feedChanges(before, now(), REPOSITORY_IDS)?.work.has(PULL_WORK),
  );
  expect(store.pullsHoldingPlaces(FORGE, String(REPO_ID))).toEqual([]);
  expect(changed).toBe(true);
});

test("a capability change wakes a held Work poll without a storage decision", async () => {
  await using on = await openAdoption();
  const { hub, scratch, feed } = on;
  const store = on.store();
  await on.sees({ check: "FAILURE", more: BOT });
  await hub.admin.allowViewer({ ...terms, repositories: [REPO] });
  const snapshot = await ask(
    hub,
    "feed",
    "/feed/snapshot",
    asAlice,
    frame("viewer.snapshot", { views: ["work"], limit: 50 }),
  );
  expect(snapshot.status).toBe(200);
  const { cursor } = snapshot.payload as unknown as { cursor: string };
  assert(cursor);
  const request = (cursor: string, waitMs: number) =>
    ask(
      hub,
      "feed",
      "/feed/changes",
      asAlice,
      frame("viewer.changes", { cursor, waitMs }),
    );
  const caughtUp = await request(cursor, 0);
  expect(caughtUp.status).toBe(200);
  const current = (caughtUp.payload as unknown as { cursor: string }).cursor;
  assert(current);
  const read = spyOn(store, "readViewer");
  try {
    const waitMs = 10_000;
    const held = request(current, waitMs);
    const deadline = AbortSignal.timeout(3_000);
    while (!read.mock.results.length && !deadline.aborted) await Bun.sleep(10);
    expect(read.mock.results.length).toBeGreaterThan(0);
    await read.mock.results[0]?.value;
    const started = performance.now();
    const before = store.feedPosition(scratch.clock.now());
    scratch.advance(1);
    await feed.poll(null);
    expect(store.feedPosition(scratch.clock.now()).serial).toBe(before.serial);
    const reply = await held;
    expect(reply.status).toBe(200);
    expect(reply.payload).toMatchObject({
      updates: [expect.objectContaining({ workId: PULL_WORK })],
    });
    expect(performance.now() - started).toBeLessThan(waitMs / 2);
  } finally {
    read.mockRestore();
  }
}, 20_000);

test("a new round wait gets its own hour and a changed comparison does not extend it", async () => {
  await using on = await openAdoption();
  const store = on.store();
  const places = () => store.pullsHoldingPlaces(FORGE, String(REPO_ID));
  const decision = () =>
    store.workItem(PULL_WORK, REPOSITORY_IDS)?.repair?.decision;
  await on.sees({ check: "FAILURE", more: BOT });
  on.scratch.advance(REPAIR_READ_BOUND_MS + 1);
  await on.feed.poll(null, { takenOverPulls: true });
  const wait = (head?: string) =>
    on.read({
      check: "FAILURE",
      comments: [ledger(on.at(), { beatSeconds: 2400 })],
      more: BOT,
      ...(head ? { head } : {}),
    });
  await wait();
  await on.look();
  expect(decision()).toEqual({ kind: "wait", reason: "earlier-line" });
  expect(places()).toHaveLength(1);
  on.scratch.advance(REPAIR_READ_BOUND_MS + 1);
  await on.feed.poll(null, { takenOverPulls: true });
  await wait("9".repeat(40));
  await on.look();
  expect(decision()).toEqual({ kind: "wait", reason: "earlier-line" });
  expect(places()).toEqual([]);
  // The intervening read ends the wait even if adoption sees neither change.
  await on.read({ check: "FAILURE", head: "9".repeat(40), more: BOT });
  await wait("9".repeat(40));
  expect(places()).toHaveLength(1);
  on.scratch.advance(REPAIR_READ_BOUND_MS + 1);
  await on.hub.restart();
  await on.feed.poll(null, { takenOverPulls: true });
  await wait("9".repeat(40));
  expect(on.store().pullsHoldingPlaces(FORGE, String(REPO_ID))).toEqual([]);
});

test("a lapsed read gives up its place after the bound, and a fresh due round takes it back", async () => {
  await using on = await openAdoption();
  const places = () => on.store().pullsInRepair(FORGE, String(REPO_ID));
  await on.sees({ check: "FAILURE", more: BOT });
  expect(places()).toBe(1);
  // Keep the host present so it is only the old read that frees the place.
  on.scratch.advance(REPAIR_READ_BOUND_MS + 1);
  await on.feed.poll(null, { takenOverPulls: true });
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
  for (const number of holders) await takeNumber(on, number);
  expect(await on.offer("offerRound", workOf(1))).toMatchObject({ ok: true });
  const lease = await on.claim(workOf(1));
  assert(typeof lease === "object", String(lease));
  await pullNumbers(on, [3], () => ({ check: null }));
  expect(on.store().pullsHoldingPlaces(FORGE, String(REPO_ID))).toEqual([
    { workId: workOf(1), place: "attempt" },
    { workId: workOf(2), place: "round" },
    { workId: workOf(3), place: "checks" },
  ]);
  expect(
    on.store().workItem(workOf(3), REPOSITORY_IDS)?.pullJudgment?.checks,
  ).toBe("queued");
  await on.look();
  await on.look();
  expect(on.store().isTakenOver(workOf(fourth))).toBe(false);
  expect(on.entries).toEqual([
    {
      level: "warn",
      event: "hub.pull-not-taken-over",
      fields: {
        code: "repair-full",
        workId: workOf(fourth),
        holder1: workOf(1),
        holder2: workOf(2),
        holder3: workOf(3),
      },
    },
  ]);
});

test("every blocked pull is told once per holder set, and a new one again", async () => {
  await using on = await openAdoption();
  const green = new Set<number>();
  const shown = (n: number): Shown => ({
    check: green.has(n) ? "SUCCESS" : "FAILURE",
  });
  const full = (n: number, held: readonly number[]) =>
    `${workOf(n)} repair-full by ${held.map(workOf).join(" ")}`;
  await pullNumbers(on, [1, 2, 3, 4, 5], shown);
  await on.look();
  await on.look();
  const first = [1, 2, 3].map((n) => `${workOf(n)} taken`);
  expect(on.told).toEqual([...first, full(4, [1, 2, 3]), full(5, [1, 2, 3])]);
  // A new due pull is told; the two that waited before are not told again.
  await pullNumbers(on, [6], shown);
  await on.look();
  expect(on.told.slice(5)).toEqual([full(6, [1, 2, 3])]);
  // A holder frees its place: 4 takes it, 5 and 6 are told the new holders.
  green.add(2);
  await pullNumbers(on, [2], shown);
  await on.look();
  await on.look();
  const next = [`${workOf(4)} taken`, full(5, [1, 3, 4]), full(6, [1, 3, 4])];
  expect(on.told.slice(6)).toEqual(next);
  expect(on.store().pullsInRepair(FORGE, String(REPO_ID))).toBe(3);
  expect(on.entries).toHaveLength(on.told.length);
});

test("an open Work feed hears when an earlier-line repair place expires", async () => {
  await using on = await openAdoption();
  const store = on.store();
  await on.sees({ check: "FAILURE", more: BOT });
  const now = on.scratch.clock.now;
  const wait = () =>
    on.read({
      check: "FAILURE",
      comments: [ledger(on.at(), { beatSeconds: 2400 })],
      more: BOT,
    });
  await wait();
  await on.look();
  // Refresh forge evidence just before the wait's hour ends. A recent host and
  // a fresh read still serve this pull when the wait itself ends.
  on.scratch.advance(REPAIR_READ_BOUND_MS - 5_000);
  await on.feed.poll(null, { takenOverPulls: true });
  await wait();
  expect(store.pullsHoldingPlaces(FORGE, String(REPO_ID))).toEqual([
    { workId: PULL_WORK, place: "read" },
  ]);
  const before = store.feedPosition(now());
  on.scratch.advance(6_000);
  const changes = await store.readViewer(now, async (view) =>
    view.feedChanges(before, now(), REPOSITORY_IDS),
  );
  expect(changes?.work.has(PULL_WORK)).toBe(true);
  expect(store.pullsHoldingPlaces(FORGE, String(REPO_ID))).toEqual([]);
});

test("adoption logging preserves long pull IDs and still drops secret-shaped values", () => {
  const workId = `pull:${"forge.".repeat(14)}example:123456789012345:12345678901234`;
  const holder = workId.replace(/4$/, "5");
  const secretShape = `pull:github.com:ghp_${"1".repeat(30)}:7`;
  const entries: LogInput[] = [];
  logAdoption({ log: (entry) => void entries.push(entry) })(
    workId,
    new RefusedCommand("repair-full", "Repair places are full"),
    [holder, secretShape],
  );
  const entry = entries[0];
  assert(entry);
  expect(projectLogRecord(entry, 0, ADOPTION_LOG_EVENTS).entry?.fields).toEqual(
    {
      workId,
      code: "repair-full",
      holder1: holder,
    },
  );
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
  const placeInWork = await on
    .store()
    .readViewer(
      on.scratch.clock.now,
      async (view) => view.workItem(PULL_WORK, REPOSITORY_IDS)?.repair?.place,
    );
  expect(placeInWork).toBe("attempt");
  await on.read({ check: "FAILURE", labels: ["jig:hold"], more: BOT });
  expect(await on.end(lease)).toMatchObject({ ok: true });
  expect(places()).toBe(0);
  const head = "7".repeat(40);
  await on.read({ head, check: null, more: BOT });
  expect(places()).toBe(1);
  await on.read({ head, more: BOT });
  expect(places()).toBe(0);
});
