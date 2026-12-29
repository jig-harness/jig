// Scope: a person's own dispatch of an issue that a pull request may close,
// while GitHub gives neither list whole that could tell: it starts and says
// what was not read. Everything that starts by itself waits.
import { expect, test } from "bun:test";
import { databaseAt } from "../design/hub-storage-fixture.ts";
import { randomBytes } from "node:crypto";
import {
  createPickups,
  startPickups,
} from "../../packages/hub/src/program/pickups.ts";
import {
  createGithubReader,
  createIssueLister,
  createSourceRefresher,
  issueTarget,
} from "../../packages/hub/src/intake/index.ts";
import { repoPartition } from "../../packages/hub/src/storage/index.ts";
import {
  createHarness,
  TRACKER,
  uniqueRequestId,
} from "../../packages/hub/src/core/__tests__/harness.ts";
import { reofferDispatches } from "../../packages/hub/src/program/dispatch.ts";
import {
  issueWork,
  pickupTerms,
} from "../../packages/hub/src/program/issue-offers.ts";
import {
  BASE,
  FORGE,
  REPO_ID,
  repositorySubject,
} from "./hub-intake-fixture.ts";
import { openHost, request } from "./hub-enrollment-fixture.ts";
import {
  claim,
  feedOf,
  ISSUE,
  openOffers,
  PARTITION,
  REPO,
  SCOPE,
} from "./hub-offers-fixture.ts";
import {
  LABEL,
  openPickups,
  type Pickups,
  signal,
  target,
  workId,
} from "./hub-pickups-fixture.ts";
import {
  baseAnswer,
  issueAnswer,
  issueData,
  list,
  openIssuesAnswer,
  PULL,
  pullAnswer,
  pullData,
  REFRESHED,
  refused,
  REPOSITORY,
  success,
} from "./hub-read-fixture.ts";
import { review } from "./hub-rounds-fixture.ts";

import { INSTANCE_ID } from "./hub-server-data.ts";

const WORK = workId(12);
const refusal = (code: string) => expect.objectContaining({ code });
const PASSED = `The Hub could not read every issue that a pull request closes, and it may close this one: ${REPO}#7.`;
/** The issue's own list with these members, of which GitHub hides one. */
const hidden = (...members: readonly unknown[]) => ({
  closedByPullRequestsReferences: list([...members, null]),
});
const PULL_7 = {
  number: 7,
  state: "OPEN",
  repository: { databaseId: REPO_ID },
};
const closesIssue = review(
  {},
  {
    closingIssuesReferences: list([
      { number: 12, repository: { databaseId: REPO_ID } },
    ]),
  },
);

/** What each read of the pull request answers, also one before a dispatch. */
const onPull = (
  { reads }: Pickups,
  answer: Parameters<typeof reads.answer>[1],
) => {
  for (const operation of ["JigPull", "JigPullReadiness"])
    reads.answer(operation, answer);
};

let deliveries = 0;
const heard = async ({ hub, scratch }: Pickups, target = PULL.target) =>
  expect(
    await hub.hub.recordWebhookDelivery({
      ...PULL,
      target,
      authenticatedIdentity: `delivery-${++deliveries}`,
      bodyDigest: `sha256:${"d".repeat(64)}`,
      receivedAtMs: scratch.clock.now(),
    }),
  ).toMatchObject({ ok: true });

/** GitHub names a pull request that can't be read, and the issue says this of
 * the pull requests that close it. */
async function openUnread(own: Record<string, unknown> = hidden()) {
  const on = await openPickups();
  expect((await on.hub.hub.addPartition(PULL.partition)).ok).toBe(true);
  await heard(on);
  onPull(on, () => refused("access-missing"));
  await on.reads.refresher.refresh(PULL);
  on.scratch.advance(1);
  await on.change(12, own);
  return on;
}

const names = (labels: readonly string[]) =>
  list(labels.map((name) => ({ name })));
const CLOSED_BY = { closedByPullRequestsReferences: list([PULL_7]) };
const repositoryId = String(REPO_ID);
const customHold = "ops:held";

async function seedClosingPull(
  on: Pickups,
  labels: readonly string[] = [LABEL],
) {
  expect((await on.hub.hub.addPartition(PULL.partition)).ok).toBe(true);
  await heard(on);
  onPull(on, () => pullAnswer(closesIssue));
  expect(await on.reads.refresher.refresh(PULL)).toEqual(REFRESHED);
  on.scratch.advance(1);
  await on.change(12, { ...CLOSED_BY, labels: names(labels) });
  await on.evaluate();
  expect(await on.offered()).toEqual([]);
}

function steppedPickups(
  on: Pick<Pickups, "hub" | "options" | "scratch" | "source">,
) {
  const { hub, scratch, source } = on;
  const options = on.options();
  const passes: number[] = [];
  const refusals: string[] = [];
  const defects: number[] = [];
  let sleeping = Promise.withResolvers<() => void>();
  const loop = startPickups({
    ...options,
    clock: {
      wallMs: scratch.clock.now,
      async sleep(ms, signal) {
        expect(ms).toBe(1_000);
        const step = Promise.withResolvers<"elapsed" | "aborted">();
        const abort = () => step.resolve("aborted");
        signal?.addEventListener("abort", abort, { once: true });
        sleeping.resolve(() => step.resolve("elapsed"));
        if (signal?.aborted) abort();
        try {
          return await step.promise;
        } finally {
          signal?.removeEventListener("abort", abort);
        }
      },
    },
    source: { ...source, pickupLabel: LABEL },
    storage: {
      ...hub.hub,
      endQuestions() {
        passes.push(scratch.clock.now());
        return hub.hub.endQuestions();
      },
      async offerWork(...args) {
        const outcome = await hub.hub.offerWork(...args);
        refusals.push(outcome.ok ? "offered" : outcome.code);
        return outcome;
      },
    },
    onDefect: () => defects.push(scratch.clock.now()),
  });
  return {
    passes,
    refusals,
    settled: async () => {
      await sleeping.promise;
    },
    async step() {
      const wake = await sleeping.promise;
      const before = passes.length;
      sleeping = Promise.withResolvers<() => void>();
      scratch.advance(1_000);
      wake();
      await sleeping.promise;
      return passes.length - before;
    },
    async [Symbol.asyncDispose]() {
      await loop?.[Symbol.asyncDispose]();
      expect(defects).toEqual([]);
    },
  };
}

test("a closing pull keeps its issue on the ordinary pickup retry", async () => {
  await using on = await openPickups(true, 2_000);
  const { hub, reads, scratch } = on;
  // Match a Hub with Push inspecting decisions and recording their clock.
  hub.hub.keepPushTransitions(() => []);
  await seedClosingPull(on);
  scratch.advance(1);
  const started = scratch.clock.now();
  const callsAt = reads.requests.length;
  using db = databaseAt(hub.config.databasePath);
  const serial = () =>
    db
      .query<{ serial: number }, []>("SELECT serial FROM recovery_position")
      .get()?.serial ?? 0;
  const decisionsAt = serial();
  let notices = 0;
  const unsubscribe = hub.hub.onDecision(() => {
    notices += 1;
  });
  try {
    await using loop = steppedPickups(on);
    for (let second = 1; second <= 600; second += 1) await loop.step();
    expect({
      decisions: serial() - decisionsAt,
      notices,
      passes: loop.passes.length,
      bases: reads.requests
        .slice(callsAt)
        .filter(({ operation }) => operation === "JigBase").length,
    }).toEqual({ decisions: 11, notices: 0, passes: 11, bases: 11 });
    expect(loop.passes).toEqual(
      Array.from({ length: 11 }, (_, minute) => started + minute * 60_000),
    );
    expect(loop.refusals).toEqual(Array(11).fill("pull-open"));
  } finally {
    unsubscribe();
  }
  expect(await on.offered()).toEqual([]);
});

test.each(
  [[1], [5], [50], [5, 5]].map((counts) => ({
    counts,
    description: counts.join("+"),
  })),
)(
  "unrelated decisions do not read refused issues again before the retry ($description)",
  async ({ counts }) => {
    const groups = counts.map((count, index) => {
      const repository = {
        ...REPOSITORY,
        repositoryId: String(REPO_ID + index * 2),
        name: index === 0 ? REPOSITORY.name : "Side",
      };
      return {
        repository,
        issues: Array.from({ length: count }, (_, issue) => 12 + issue),
      };
    });
    const repositories = groups.map(({ repository }) => repository);
    const configured = repositories.map(({ repositoryId, owner, name }) => ({
      repositoryId,
      repoId: `${owner}/${name}`.toLowerCase(),
    }));
    await using on = await openOffers({
      repositories: configured,
      scope: { ...SCOPE, repositories: configured.map(({ repoId }) => repoId) },
    });
    await on.join();
    const { scratch, hub } = on;
    const storage = hub.hub;
    for (const { repository } of groups.slice(1)) {
      const bound = await on.reads.bindings.activate(
        repositorySubject(Number(repository.repositoryId)),
        {
          instanceId: INSTANCE_ID,
          unresolvedSends: 0,
        },
      );
      expect(bound).not.toHaveProperty("code");
    }
    const asked: { name: string; at: number }[] = [];
    const harness = createHarness({ capacity: 2_000 });
    const scope = on.source.scope;
    const reader = createGithubReader({
      forgeId: FORGE,
      repositories,
      governed: {
        ...harness,
        clock: { ...harness.clock, wallMs: scratch.clock.now },
      },
      scope,
      key: TRACKER,
      requestId: uniqueRequestId,
      async transport({ operation, variables, query }) {
        const group = groups.find(
          ({ repository }) => repository.name === variables.name,
        );
        if (!group) return refused("invalid-reply");
        const { repository, issues } = group;
        const id = Number(repository.repositoryId);
        let fields: object;
        switch (operation) {
          case "JigBase":
            asked.push({ name: repository.name, at: scratch.clock.now() });
            fields = {
              defaultBranchRef: { name: "main", target: { oid: BASE } },
              priorityPolicy: null,
            };
            break;
          case "JigIssue":
            fields = {
              issue: issueData({
                number: Number(variables.number),
                labels: names([LABEL]),
                closedByPullRequestsReferences: list([
                  { ...PULL_7, repository: { databaseId: id } },
                ]),
              }),
            };
            break;
          case "JigPull":
          case "JigPullReadiness":
            fields = {
              pullRequest: pullData({
                closingIssuesReferences: list(
                  issues.map((number) => ({
                    number,
                    repository: { databaseId: id },
                  })),
                ),
              }),
            };
            break;
          default:
            return refused("invalid-reply");
        }
        return success({
          repository: {
            databaseId: id,
            nameWithOwner: `${repository.owner}/${repository.name}`,
            ...(query.includes("owner {")
              ? { owner: { databaseId: Number(repository.ownerId) } }
              : {}),
            ...fields,
          },
        });
      },
    });
    const refresher = createSourceRefresher({
      storage,
      readers: [reader],
      nowMs: scratch.clock.now,
      onDefect: ({ cause }) => {
        throw new Error(String(cause));
      },
    });
    const source = { ...on.source, repositories, reader, refresher };
    for (const { repository, issues } of groups) {
      const id = repository.repositoryId;
      const partition = repoPartition(FORGE, id);
      expect((await storage.addPartition(partition)).ok).toBe(true);
      expect(
        await refresher.refresh({ partition, target: PULL.target }),
      ).toEqual(REFRESHED);
      for (const number of issues) {
        expect(
          await refresher.refresh({
            partition: PARTITION,
            target: issueTarget(id, String(number)),
          }),
        ).toEqual(REFRESHED);
      }
    }
    const options = () => ({
      storage,
      source,
      label: LABEL,
      random: randomBytes,
      inTurn: on.inTurn,
      clock: {
        wallMs: scratch.clock.now,
        sleep: async () => "elapsed" as const,
      },
    });
    await createPickups(options()).evaluate(signal);
    asked.length = 0;
    scratch.advance(1);
    const began = scratch.clock.now();
    const initial = repositories.map(({ name }) => ({ name, at: began }));
    const retry = repositories.map(({ name }) => ({
      name,
      at: began + 60_000,
    }));
    const issueCount = counts.reduce((total, count) => total + count, 0);
    await using loop = steppedPickups({ hub, scratch, source, options });
    await loop.settled();
    expect(loop.refusals).toEqual(Array(issueCount).fill("pull-open"));
    expect(asked).toEqual(initial);
    for (let second = 1; second <= 60; second += 1) {
      expect(
        await storage.recordWorkControl({
          requestId: `unrelated-${second}`,
          revision: 1,
          target: workId(100 + second),
          action: "hold",
          actor: "operator",
        }),
      ).toMatchObject({ ok: true, changed: true });
      expect(await loop.step()).toBe(1);
      expect(asked).toEqual(second === 60 ? [...initial, ...retry] : initial);
    }
    expect(loop.refusals).toEqual(Array(2 * issueCount).fill("pull-open"));
  },
);

test("the issue, its linked pull, and its repository settings each end a pull-open wait", async () => {
  await using on = await openPickups();
  const { reads, scratch, source } = on;
  await seedClosingPull(on);
  await using loop = steppedPickups(on);
  await loop.settled();
  expect(loop.refusals).toEqual(["pull-open"]);
  const bases = () =>
    reads.requests.filter(({ operation }) => operation === "JigBase").length;

  let before = bases();
  await on.change(12, { ...CLOSED_BY, title: "Reworded issue" });
  expect(await loop.step()).toBe(1);
  expect(bases()).toBe(before + 1);

  before = bases();
  await heard(on);
  onPull(on, () =>
    pullAnswer({
      ...closesIssue,
      headRefOid: "d".repeat(40),
      updatedAt: Temporal.Instant.fromEpochMilliseconds(
        scratch.clock.now(),
      ).toString(),
    }),
  );
  expect(await reads.refresher.refresh(PULL)).toEqual(REFRESHED);
  expect(await loop.step()).toBe(1);
  expect(bases()).toBe(before + 1);

  scratch.advance(1);
  reads.answer("JigBase", () =>
    baseAnswer(BASE, {
      text: "dispatch: {allowed_providers: [openai]}",
      isTruncated: false,
    }),
  );
  const [repo] = source.repositories;
  if (!repo) throw new Error("expected a repository");
  expect(await reads.github.base(repo, signal)).toMatchObject({
    ok: true,
    value: { allowedProviders: ["openai"] },
  });
  before = bases();
  expect(await loop.step()).toBe(1);
  expect(bases()).toBe(before + 1);
  expect(await on.offered()).toEqual([]);
});

test.each(["open", "unreadable"])(
  "another decision keeps the waiting pickup record while its pull is %s",
  async (state) => {
    await using on = await openPickups();
    await seedClosingPull(on);
    if (state === "unreadable") {
      on.scratch.advance(1);
      onPull(on, () => refused("access-missing"));
      await heard(on);
      await on.reads.refresher.refresh(PULL);
      on.scratch.advance(1);
      await on.change(12, hidden());
    }
    const storage = on.hub.hub;
    const { target, watermark, evaluation } = on.stored(12);
    await storage.keepPickups(
      [
        {
          workId: WORK,
          target,
          watermark,
          evaluation,
          record: { offerRefused: true },
        },
      ],
      [],
    );
    await using loop = steppedPickups(on);
    await loop.settled();
    expect(loop.refusals).toEqual(["pull-open"]);
    const waiting = on.stored(12).record;
    expect(waiting).toHaveProperty("offerRefused", true);
    expect(
      await storage.recordWorkControl({
        requestId: "unrelated-hold",
        revision: 1,
        target: workId(900),
        action: "hold",
        actor: "operator",
      }),
    ).toMatchObject({ ok: true, changed: true });
    const before = storage.decisions();
    expect(await loop.step()).toBe(1);
    expect(on.stored(12).record).toEqual(waiting);
    expect(storage.decisions()).toBe(before);
  },
);

test("stored hold labels alone end a pull-open wait", async () => {
  await using on = await openPickups();
  const { hub, reads, scratch } = on;
  await seedClosingPull(on);
  await using loop = steppedPickups(on);
  await loop.settled();
  expect(loop.refusals).toEqual(["pull-open"]);
  const before = reads.requests.length;
  scratch.advance(1);
  expect(
    await hub.hub.recordRepoHoldLabels(
      repositoryId,
      ["jig:hold", customHold],
      scratch.clock.now(),
    ),
  ).toEqual({ ok: true, changed: true });
  expect(await loop.step()).toBe(1);
  expect(
    reads.requests.slice(before).map(({ operation }) => operation),
  ).toContain("JigBase");
  expect(loop.refusals).toEqual(["pull-open", "pull-open"]);
});

test("an issue leaving its pull-open wait during a base read waits for the next pass", async () => {
  await using on = await openPickups();
  await seedClosingPull(on);
  await using loop = steppedPickups(on);
  await loop.settled();
  expect(loop.refusals).toEqual(["pull-open"]);

  const started = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<ReturnType<typeof refused>>();
  on.reads.answer("JigBase", () => {
    started.resolve();
    return answer.promise;
  });
  await on.change(13);
  const reading = loop.step();
  try {
    expect(
      await Promise.race([
        started.promise.then(() => true),
        reading.then(() => false),
      ]),
    ).toBe(true);
    await on.change(12, { ...CLOSED_BY, title: "Changed during the read" });
  } finally {
    answer.resolve(refused("access-missing"));
    await reading;
  }
  expect(on.reasons(13)).toContain("missing-base-sha");
  expect(on.reasons(12)).toBeUndefined();
  on.reads.answer("JigBase", () => baseAnswer());
  expect(await loop.step()).toBe(1);
  expect(loop.refusals.filter((reason) => reason === "pull-open")).toHaveLength(
    2,
  );
});

test("a hold received while the base read is waiting still stops the pickup", async () => {
  await using on = await openPickups();
  await on.change(12);
  const started = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<ReturnType<typeof baseAnswer>>();
  on.reads.answer("JigBase", () => {
    started.resolve();
    return answer.promise;
  });
  const evaluating = on.evaluate();
  try {
    await started.promise;
    await on.change(12, { labels: names([LABEL, "jig:hold"]) });
  } finally {
    answer.resolve(baseAnswer());
    await evaluating;
  }
  expect(on.reasons(12)).toEqual(["held"]);
  expect(await on.offered()).toEqual([]);
});

test.each([
  { action: "adding", beforeLabels: [LABEL], afterLabels: [LABEL, "jig:hold"] },
  {
    action: "removing",
    beforeLabels: [LABEL, "jig:hold"],
    afterLabels: [LABEL],
  },
])(
  "$action an issue hold wakes a pickup at the next look",
  async ({ action, beforeLabels, afterLabels }) => {
    await using on = await openPickups();
    await seedClosingPull(on, beforeLabels);
    await using loop = steppedPickups(on);
    expect(await loop.step()).toBe(0);
    const previous = loop.refusals.length;
    await on.change(12, { ...CLOSED_BY, labels: names(afterLabels) });
    expect(await loop.step()).toBe(1);
    if (action === "adding") expect(on.reasons(12)).toEqual(["held"]);
    else expect(loop.refusals.slice(previous)).toEqual(["pull-open"]);
    expect(await on.offered()).toEqual([]);
  },
);

test.each([
  {
    name: "changed",
    text: "ci:\n  hold_label: ops:held\n",
    labels: ["jig:hold", customHold],
  },
  { name: "unreadable", text: "ci: [", labels: null },
])(
  "$name repository hold policy wakes a pickup at the next look",
  async ({ text, labels }) => {
    await using on = await openPickups();
    const { hub, reads, source, scratch } = on;
    await seedClosingPull(on, [LABEL, customHold]);
    await using loop = steppedPickups(on);
    expect(await loop.step()).toBe(0);
    scratch.advance(1);
    reads.answer("JigBase", () =>
      baseAnswer(BASE, { text, isTruncated: false }),
    );
    const [repo] = source.repositories;
    if (!repo) throw new Error("expected a repository");
    const base = await reads.github.base(repo, signal);
    expect(base.ok).toBe(labels !== null);
    const seen = reads.github.holdLabels?.(repositoryId);
    expect(seen).toEqual(labels);
    // Check the policy write itself, even if an unread base also changes the
    // separate provider policy in this fixture.
    const before = hub.hub.decisions();
    expect(
      await hub.hub.recordRepoHoldLabels(
        repositoryId,
        seen ?? null,
        scratch.clock.now(),
      ),
    ).toMatchObject({ ok: true, changed: true });
    expect(hub.hub.decisions()).toBe(before + 1);
    expect(await loop.step()).toBe(1);
    expect(await on.offered()).toEqual([]);
  },
);

test("concurrent host reads keep the offer held after a newer policy confirmation", async () => {
  await using on = await openPickups();
  const { hub, reads, scratch, source } = on;
  const other = openHost(scratch, hub, "second");
  await other.join({ ...request, scope: SCOPE });
  const second = feedOf(other, hub, scratch);
  await Promise.all([on.feed.poll(null), second.poll(null)]);
  await on.change(12, { labels: names([LABEL, customHold]) });
  reads.answer("JigBase", () =>
    baseAnswer(BASE, {
      text: "ci:\n  hold_label: ops:held\n",
      isTruncated: false,
    }),
  );
  const holds = ["jig:hold", customHold];
  const began = scratch.clock.now();
  scratch.advance(3);
  const storage = hub.hub;
  await storage.recordRepoHoldLabels(repositoryId, holds, began + 1);
  const before = storage.decisions();
  const [confirmed, older] = await Promise.all([
    storage.recordRepoHoldLabels(repositoryId, holds, began + 3),
    storage.recordRepoHoldLabels(repositoryId, ["jig:hold"], began + 2),
  ]);
  expect(confirmed).toMatchObject({ ok: true });
  expect(older).toMatchObject({ ok: true, changed: false });
  expect(storage.decisions()).toBe(before);
  expect(storage.repoHoldLabels(repositoryId)).toEqual(holds);
  const [repo] = source.repositories;
  if (!repo) throw new Error("expected a repository");
  expect(await reads.github.base(repo, signal)).toMatchObject({
    ok: true,
    value: { holdLabels: holds },
  });
  await on.evaluate();
  expect(on.reasons(12)).toEqual(["held"]);
  const held = await Promise.all([on.feed.poll(null), second.poll(null)]);
  expect(held.flatMap(({ events }) => events)).toEqual([]);

  scratch.advance(1);
  reads.answer("JigBase", () => baseAnswer());
  await on.evaluate();
  const unheld = await Promise.all([on.feed.poll(null), second.poll(null)]);
  expect(unheld.flatMap(({ events }) => events)).toHaveLength(1);
});

test("a restart keeps the newest policy time and starts a fresh pickup look", async () => {
  await using on = await openPickups();
  const { hub, scratch } = on;
  await seedClosingPull(on);
  const holds = ["jig:hold", customHold];
  const began = scratch.clock.now();
  await hub.hub.recordRepoHoldLabels(repositoryId, holds, began + 1);
  await hub.hub.recordRepoHoldLabels(repositoryId, holds, began + 3);
  await hub.restart();
  expect(
    await hub.hub.recordRepoHoldLabels(repositoryId, null, began + 2),
  ).toMatchObject({ ok: true, changed: false });
  expect(hub.hub.repoHoldLabels(repositoryId)).toEqual(holds);
  scratch.advance(4);
  await using loop = steppedPickups(on);
  await loop.settled();
  expect(loop.passes).toEqual([scratch.clock.now()]);
});

test("a wall clock step back cannot replace a confirmed policy with a stale reading", async () => {
  await using on = await openPickups();
  const { hub, scratch } = on;
  await seedClosingPull(on);
  const holds = ["jig:hold", customHold];
  const storage = hub.hub;
  scratch.advance(2_000);
  await storage.recordRepoHoldLabels(repositoryId, holds, scratch.clock.now());
  scratch.advance(2_000);
  await storage.recordRepoHoldLabels(repositoryId, holds, scratch.clock.now());
  const before = storage.decisions();
  scratch.advance(-1_000);
  expect(
    await storage.recordRepoHoldLabels(repositoryId, [], scratch.clock.now()),
  ).toMatchObject({ ok: true, changed: false });
  expect(storage.decisions()).toBe(before);
  expect(storage.repoHoldLabels(repositoryId)).toEqual(holds);
  scratch.advance(2_000);
  expect(
    await storage.recordRepoHoldLabels(repositoryId, [], scratch.clock.now()),
  ).toMatchObject({ ok: true, changed: true });
  expect(storage.decisions()).toBe(before + 1);
});

test("the issue sweep wakes a pickup as soon as it finds a missed hold label change", async () => {
  await using on = await openPickups();
  const { hub, reads, scratch } = on;
  await seedClosingPull(on);
  await using loop = steppedPickups(on);
  expect(await loop.step()).toBe(0);
  const updatedAt = Temporal.Instant.fromEpochMilliseconds(
    scratch.clock.now() + 1_000,
  ).toString();
  const labels = [LABEL, "jig:hold"];
  reads.answer("JigOpenIssues", () =>
    openIssuesAnswer({ 12: updatedAt }, undefined, { 12: labels }),
  );
  reads.answer("JigIssue", () =>
    issueAnswer({ ...CLOSED_BY, updatedAt, labels: names(labels) }),
  );
  const lister = createIssueLister({
    forgeId: FORGE,
    storage: hub.hub,
    reader: reads.github,
    refresher: reads.refresher,
    nowMs: scratch.clock.now,
    onDefect: ({ cause }) => {
      throw new Error(String(cause));
    },
  });
  expect(await lister.list(repositoryId, signal)).toMatchObject({ read: 1 });
  expect(hub.hub.sourceItem(PARTITION, target(12))?.labels).toEqual(
    labels.toSorted(),
  );
  expect(await loop.step()).toBe(1);
  expect(on.reasons(12)).toEqual(["held"]);
  expect(await on.offered()).toEqual([]);
});

test("a person's dispatch goes past a pull request that can't be read, while a pickup waits", async () => {
  await using on = await openUnread();
  for (let minute = 0; minute < 5; minute++) {
    on.scratch.advance(60_000);
    await on.offered();
    await on.evaluate();
  }
  expect(await on.offered()).toEqual([]);
  expect(await on.dispatch()).toMatchObject({
    workId: WORK,
    unreadPulls: PASSED,
  });
  // Neither a stop, the feed nor the claim refuses it again for that.
  await on.hub.restart();
  const served = await on.feed.poll(null);
  expect(served.events).toMatchObject([{ payload: { workId: WORK } }]);
  expect(await claim(on, served)).toMatchObject({ ok: true });
});

test("a dispatch that no unread pull request concerns says nothing of one", async () => {
  await using on = await openUnread({
    closedByPullRequestsReferences: list([]),
  });
  expect(await on.dispatch()).not.toHaveProperty("unreadPulls");
});

test("a person's dispatch waits for an open pull request that the issue names, also in a cut list", async () => {
  await using on = await openUnread(hidden(PULL_7));
  await expect(on.dispatch()).rejects.toEqual(refusal("pull-open"));
  on.set(12, { closedByPullRequestsReferences: list([PULL_7]) });
  await expect(on.dispatch()).rejects.toEqual(refusal("pull-open"));
  expect(await on.offered()).toEqual([]);
});

test("a dispatch reads the pull request once more, and is refused when it closes the issue", async () => {
  await using on = await openUnread();
  onPull(on, () => pullAnswer(closesIssue));
  await expect(on.dispatch()).rejects.toEqual(refusal("pull-open"));
  expect(await on.offered()).toEqual([]);
});

test("a dispatch is not claimed once the pull request turns out to close the issue", async () => {
  await using on = await openUnread();
  await on.dispatch();
  const served = await on.feed.poll(null);
  expect(served.events).toHaveLength(1);
  on.scratch.advance(1);
  onPull(on, () => pullAnswer(closesIssue));
  expect(await on.reads.refresher.refresh(PULL)).toEqual(REFRESHED);
  expect(await claim(on, served)).toMatchObject({
    ok: false,
    code: "stale-evidence",
  });
  expect(await on.offered()).toEqual([]);
});

test("a pull request that is announced after a dispatch still holds the claim back", async () => {
  await using on = await openPickups();
  expect((await on.hub.hub.addPartition(PULL.partition)).ok).toBe(true);
  await on.change(12, hidden());
  await on.dispatch();
  const served = await on.feed.poll(null);
  // Nobody was told of this one.
  await heard(on);
  expect(await claim(on, served)).toMatchObject({ code: "stale-evidence" });
});

test("a dispatch past one pull request does not go past another that is announced before the claim", async () => {
  await using on = await openUnread();
  await on.dispatch();
  const served = await on.feed.poll(null);
  // More news of the one that the person was told of changes nothing.
  on.scratch.advance(1);
  await heard(on);
  expect(await on.offered()).toEqual([WORK]);
  await heard(on, '["pull",8]');
  expect(await on.offered()).toEqual([]);
  expect(await claim(on, served)).toMatchObject({ code: "stale-evidence" });
});

test("two people who dispatch at once start the issue once", async () => {
  await using on = await openUnread();
  const both = await Promise.allSettled([
    on.dispatch(ISSUE),
    on.dispatch(ISSUE),
  ]);
  expect(both).toMatchObject([
    { status: "fulfilled", value: { unreadPulls: PASSED } },
    { status: "rejected", reason: { code: "already-offered" } },
  ]);
  const served = await on.feed.poll(null);
  expect(served.events).toHaveLength(1);
  const claims = await Promise.all([
    claim(on, served, "first"),
    claim(on, served, "second"),
  ]);
  expect(claims.filter(({ ok }) => ok)).toHaveLength(1);
  await expect(on.dispatch()).rejects.toEqual(refusal("already-claimed"));
});

test("a dispatch that the Hub makes again by itself waits for the pull request", async () => {
  await using on = await openUnread();
  await on.dispatch();
  const [event] = (await on.feed.poll(null)).events;
  const host = on.host.state.read();
  if (event?.kind !== "work.offered" || !host) throw new Error("no offer");
  expect(
    await on.hub.hub.declineOffer({
      id: "decline",
      idempotencyKey: "decline",
      hostId: host.hostId,
      boot: host.incarnation,
      offerId: event.payload.offerId,
      workId: WORK,
      reason: "tool-mismatch",
      toolRetryInMs: 1_000,
      grantRevision: event.payload.grantRevision,
      authorityGeneration: 1,
      nowMs: on.scratch.clock.now(),
    }),
  ).toMatchObject({ ok: true });
  const again = async () => {
    on.scratch.advance(60_000);
    await reofferDispatches(on.options(), on.source, signal);
    return await on.offered();
  };
  expect(on.hub.hub.declinedDispatches()).toHaveLength(1);
  expect(await again()).toEqual([]);
  on.set(12, { closedByPullRequestsReferences: list([]) });
  await again();
  expect(await again()).toEqual([WORK]);
});

test("an agent's dispatch does not go past the pull request", async () => {
  await using on = await openUnread();
  const [host] = on.hub.hub.enrollments();
  if (!host) throw new Error("no host");
  const issue = issueWork(FORGE, String(REPO_ID), "12");
  const { watermark } = on.hub.hub.captureSourceTarget(issue.source);
  const terms = pickupTerms(issue, host, {
    offerId: randomBytes(16).toString("hex"),
    watermark,
    repo: REPO,
    number: "12",
    baseBranch: "main",
    baseSha: BASE,
  });
  // The door for people refuses a service, and what else makes an offer waits.
  expect(
    await on.hub.hub.dispatchViewerWork(terms, {
      message: {
        kind: "work.dispatch",
        v: 1,
        id: "agent",
        payload: {
          workId: WORK,
          expectedEvidenceRevision: 1,
          idempotencyKey: "agent",
        },
      },
      access: {
        instanceId: "hub-test",
        principalId: "service:agent",
        principalKind: "service",
        audience: "browser",
        capabilities: ["work.read", "work.operate"],
        repositories: [REPO],
        teamIds: [],
        fleetScope: "all",
        visibleHostIds: [],
        scopeDigest: `sha256:${"0".repeat(64)}`,
        grantRevision: 1,
        grantExpiresAtMs: on.scratch.clock.now() + 60_000,
      },
      signal,
      verify: () => ({ ok: true, value: undefined }),
    }),
  ).toMatchObject({ ok: false, code: "outside-scope" });
  expect(await on.hub.hub.offerWork(terms)).toMatchObject({
    ok: false,
    code: "pull-open",
  });
  expect(await on.offered()).toEqual([]);
});
