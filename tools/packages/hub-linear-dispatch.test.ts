// Scope: direct dispatch of a Linear issue, from Work and by the administrator's
// command: its states, a key without write permission, races with the own
// pickup and a restart, and forged identities.
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createHarness,
  TRACKER,
  uniqueRequestId,
} from "../../packages/hub/src/core/__tests__/harness.ts";
import {
  createLinearPickupLabel,
  createLinearStartCheck,
} from "../../packages/hub/src/intake/linear-pickup-label.ts";
import type { SourceRequest } from "../../packages/hub/src/intake/index.ts";
import { hostHub } from "../../packages/dispatcher/src/host/hub.ts";
import {
  administrationSocket,
  openAdministration,
} from "../../packages/hub/src/program/administration-channel.ts";
import { RefusedCommand } from "../../packages/hub/src/program/administration-input.ts";
import {
  createDispatch,
  reofferDispatches,
} from "../../packages/hub/src/program/dispatch.ts";
import { createPickups } from "../../packages/hub/src/program/pickups.ts";
import { RequestRefusal } from "../../packages/hub/src/server/refusal.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import { ORIGIN } from "./hub-enrollment-fixture.ts";
import {
  BASE,
  FORGE,
  OWNER_ID,
  REPO_ID,
  TEAM,
  WORKSPACE,
} from "./hub-intake-fixture.ts";
import { claim, REPO } from "./hub-offers-fixture.ts";
import {
  linearAnswer,
  linearIssue,
  list,
  REPOSITORY,
  success,
} from "./hub-read-fixture.ts";
import { terms } from "./hub-viewer-requests.ts";
import {
  as,
  PICKUP_LABEL,
  DIGEST,
  helloFrame,
  openDirectDispatch,
} from "./hub-dispatch-fixture.ts";

const LINEAR_ITEM = "b00757f0-2480-4491-93dc-902ada43d811";
const OTHER_REPO = {
  repositoryId: String(REPO_ID + 1),
  ownerId: REPOSITORY.ownerId,
  owner: "Example-Owner",
  name: "Other",
};

/** Direct dispatch with a team bound to the repository, and a second team bound
 * to one that nobody here has a grant for. The issue comes from the Hub's own
 * Linear reader. */
async function openLinearDispatch(
  canWrite = true,
  options?: Parameters<typeof openDirectDispatch>[0],
) {
  const env = await openDirectDispatch(options);
  const partition = trackerPartition(WORKSPACE);
  const target = JSON.stringify([TEAM, LINEAR_ITEM]);
  const workId = `issue:${WORKSPACE}:${TEAM}:${LINEAR_ITEM}`;
  const { scope } = env.source;
  const state = {
    type: "backlog",
    assignee: null as { id: string } | null,
    labelWrites: 0,
    boundRepo: String(REPO_ID),
    linearAnswers: true,
  };
  const linearSource = {
    governed: createHarness(),
    key: TRACKER,
    requestId: uniqueRequestId,
    scope: {
      async check() {
        return { kind: "served", authorityGeneration: 1 } as const;
      },
    },
    async transport({ operation }: SourceRequest) {
      if (!state.linearAnswers)
        return { kind: "refused", code: "invalid-reply" } as const;
      const issue = {
        id: LINEAR_ITEM,
        team: { id: TEAM },
        state: { type: state.type },
        assignee: state.assignee,
        trashed: null,
        completedAt: null,
        canceledAt: null,
        labels: {
          nodes: canWrite && state.labelWrites ? [{ id: "team-label" }] : [],
        },
      };
      return success({
        organization: { id: WORKSPACE },
        issue,
        ...(operation === "JigLinearPickupLabel"
          ? {
              issueLabels: list([
                { id: "workspace-label", team: null, isGroup: false },
                { id: "team-label", team: { id: TEAM }, isGroup: false },
              ]),
            }
          : {}),
      });
    },
    async write({ variables }: SourceRequest) {
      expect(variables).toEqual({ issue: LINEAR_ITEM, label: "team-label" });
      state.labelWrites += 1;
      return canWrite
        ? success({ issueAddLabel: { success: true } })
        : ({ kind: "refused", code: "access-missing" } as const);
    },
  };
  Object.assign(env.source, {
    repositories: [REPOSITORY, OTHER_REPO],
    linear: {
      organizationId: WORKSPACE,
      teams: [
        { teamId: TEAM, repository: REPOSITORY },
        { teamId: "team-2", repository: OTHER_REPO },
      ],
      pickupLabel: PICKUP_LABEL,
      startOf: createLinearStartCheck(linearSource, WORKSPACE),
      labelIssue: createLinearPickupLabel(
        linearSource,
        WORKSPACE,
        PICKUP_LABEL,
      ),
    },
    scope: {
      async check(
        subject: Parameters<typeof scope.check>[0],
        priority: boolean,
      ) {
        return subject.kind === "tracker"
          ? {
              kind: "served",
              authorityGeneration: 1,
              trackerBinding: {
                targetRepository: {
                  forgeId: FORGE,
                  ownerId: REPOSITORY.ownerId,
                  repoId: state.boundRepo,
                },
                namespaceKey: "ENG",
                namespaceName: "Engineering",
              },
            }
          : scope.check(subject, priority);
      },
    },
  });
  expect((await env.hub.hub.addPartition(partition)).ok).toBe(true);
  async function queueIssue(type: string, facts: Record<string, unknown> = {}) {
    state.type = type;
    env.scratch.advance(1);
    const issue = linearIssue({
      id: LINEAR_ITEM,
      state: { name: `Our ${type}`, type },
      ...facts,
    });
    env.reads.answer("JigLinearIssue", () => linearAnswer(issue));
    await env.hub.hub.recordWebhookDelivery({
      partition,
      target,
      authenticatedIdentity: `linear-${randomBytes(4).toString("hex")}`,
      bodyDigest: DIGEST,
      receivedAtMs: env.scratch.clock.now(),
    });
  }
  return {
    env,
    state,
    workId,
    queueIssue,
    async seed(type: string, facts: Record<string, unknown> = {}) {
      await queueIssue(type, facts);
      expect(
        await env.reads.refresher.refresh({ partition, target }),
      ).toMatchObject({ kind: "refreshed" });
      const work = env.hub.hub.workItem(workId, [String(REPO_ID)]);
      const revision =
        work?.order?.evidenceRevision ?? work?.item.evidenceRevision;
      if (!revision) throw new Error("Missing Linear evidence");
      return revision;
    },
  };
}

const codeOf = async (response: Response) =>
  ((await response.json()) as { payload: { code?: string } }).payload.code;

test("a claimed Linear pickup cannot replace a fresh read of GitHub provider policy", async () => {
  const { env, workId, seed } = await openLinearDispatch(true, { capacity: 3 });
  await using _env = env;
  const expectedEvidenceRevision = await env.seedIssue(12);
  await seed("unstarted", { labels: list([{ name: PICKUP_LABEL }]) });
  const repository = { ...REPOSITORY, baseBranch: "main" };
  env.reads.answer("JigBase", () =>
    success({
      repository: {
        databaseId: REPO_ID,
        nameWithOwner: "Example-Owner/Sample",
        owner: { databaseId: OWNER_ID },
        ref: { target: { oid: BASE } },
        priorityPolicy: null,
      },
    }),
  );
  Object.assign(env.source, {
    repositories: [repository],
    linear: { ...env.source.linear, teams: [{ teamId: TEAM, repository }] },
  });
  const pickups = createPickups({
    storage: env.storage,
    clock: { wallMs: env.scratch.clock.now, sleep: async () => "elapsed" },
    source: env.source,
    inTurn: env.inTurn,
    label: PICKUP_LABEL,
    random: randomBytes,
  });
  await pickups.evaluate(AbortSignal.timeout(5_000));
  const served = await env.feed.poll(null);
  expect(served.events).toMatchObject([
    { kind: "work.offered", payload: { workId } },
  ]);
  expect(
    await claim(
      { hub: env.hub, host: env.host, scratch: env.scratch } as never,
      served,
    ),
  ).toMatchObject({ ok: true });

  const id = repository.repositoryId;
  expect(
    env.storage.knownRepoBase("other.example", id, "main"),
  ).toBeUndefined();
  expect(
    env.storage.knownRepoBase(FORGE, OTHER_REPO.repositoryId, "main"),
  ).toBeUndefined();
  expect(env.storage.knownRepoBase(FORGE, id, "release")).toBeUndefined();

  expect(await env.reads.github.base(repository)).toMatchObject({
    ok: false,
    failure: { code: "budget-exhausted" },
  });
  // Leave the stored offer as the only prior observation available to dispatch.
  Object.assign(env.source, {
    reader: { base: env.reads.github.base },
  });
  const response = await env.dispatchRequest({ expectedEvidenceRevision });
  expect(response.status).toBe(503);
  expect(await codeOf(response)).toBe("dependency-unavailable");
  expect((await env.feed.poll(served.cursor)).events).toEqual([]);
});

test("a dispatch from Work offers nothing while the tracker refuses the Hub's other reads", async () => {
  const { env, workId, seed } = await openLinearDispatch(true);
  await using _env = env;
  const payload = { workId, expectedEvidenceRevision: await seed("backlog") };
  let isReadable = false;
  Object.assign(env.source.linear ?? {}, { isReadable: () => isReadable });
  // The tracker still says that this one issue may start.
  expect(await codeOf(await env.dispatchRequest(payload))).toBe(
    "dependency-unavailable",
  );
  expect((await env.feed.poll(null)).events).toEqual([]);
  isReadable = true;
  expect((await env.dispatchRequest(payload)).status).toBe(200);
});

type LinearEnv = Awaited<ReturnType<typeof openLinearDispatch>>["env"];

/** The tracker refuses the Hub during its `nth` read of the repository's base,
 * the last read before an offer is written. */
function refuseDuringBase(env: LinearEnv, nth: number) {
  const tracker = { isReadable: true, baseReads: 0 };
  const { base } = env.source.reader;
  Object.assign(env.source.linear ?? {}, {
    isReadable: () => tracker.isReadable,
  });
  Object.assign(env.source, {
    reader: {
      ...env.source.reader,
      async base(...asked: Parameters<typeof base>) {
        const answer = await base(...asked);
        tracker.baseReads += 1;
        if (tracker.baseReads === nth) tracker.isReadable = false;
        return answer;
      },
    },
  });
  return tracker;
}

test("a dispatch from Work writes no offer when the tracker refuses the Hub during its last read", async () => {
  const { env, workId, seed } = await openLinearDispatch(true);
  await using _env = env;
  const payload = { workId, expectedEvidenceRevision: await seed("backlog") };
  const tracker = refuseDuringBase(env, 1);
  expect(await codeOf(await env.dispatchRequest(payload))).toBe(
    "dependency-unavailable",
  );
  expect(tracker.baseReads).toBe(1);
  expect((await env.feed.poll(null)).events).toEqual([]);
  tracker.isReadable = true;
  expect((await env.dispatchRequest(payload)).status).toBe(200);
});

test.each([true, false])(
  "a mapped Linear issue has one claimable offer (write permission: %s)",
  async (canWrite) => {
    const { env, state, workId, seed } = await openLinearDispatch(canWrite);
    await using _env = env;
    const payload = {
      workId,
      expectedEvidenceRevision: await seed("backlog"),
      idempotencyKey: "linear-work",
    };
    state.boundRepo = OTHER_REPO.repositoryId;
    expect((await env.dispatchRequest(payload)).status).toBe(404);
    state.boundRepo = String(REPO_ID);
    const dispatch = command(env);
    for (const [type, facts, code] of [
      ["started", {}, "exclusivity-held"],
      [
        "backlog",
        { assignee: { id: "person-2", displayName: "Another operator" } },
        "exclusivity-held",
      ],
      [
        "completed",
        { completedAt: "2026-12-16T10:00:00.000Z" },
        "attempt-closed",
      ],
      ["unstarted", { labels: list([{ name: "jig:hold" }]) }, "work-stopped"],
      ["triage", {}, "effect-forbidden"],
    ] as const) {
      const expectedEvidenceRevision = await seed(type, facts);
      const answer = await env.dispatchRequest({
        ...payload,
        expectedEvidenceRevision,
      });
      expect([type, await codeOf(answer)]).toEqual([type, code]);
      expect(await refusalOf(dispatch({ key: "ENG-42" })), type).toBe(code);
    }
    payload.expectedEvidenceRevision = await seed("backlog");
    // Linear knows more than the Hub until its webhook arrives.
    for (const [now, code] of [
      [{ type: "started" }, "exclusivity-held"],
      [{ assignee: { id: "person-2" } }, "exclusivity-held"],
      [{ type: "completed" }, "attempt-closed"],
      [{ type: "canceled" }, "attempt-closed"],
      [{ type: "a-new-type" }, "dependency-unavailable"],
    ] as const) {
      Object.assign(state, now);
      expect([now, await codeOf(await env.dispatchRequest(payload))]).toEqual([
        now,
        code,
      ]);
      expect(
        await refusalOf(dispatch({ key: "ENG-42" })),
        JSON.stringify(now),
      ).toBe(code);
      Object.assign(state, { type: "backlog", assignee: null });
    }
    state.linearAnswers = false;
    expect(await codeOf(await env.dispatchRequest(payload))).toBe(
      "dependency-unavailable",
    );
    state.linearAnswers = true;
    expect(state.labelWrites).toBe(0);
    const response = await env.dispatchRequest(payload);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-jig-linear-pickup-label")).toBe(
      canWrite ? "confirmed" : "unconfirmed",
    );
    const replay = await env.dispatchRequest(payload);
    expect(replay.status).toBe(200);
    expect(state.labelWrites).toBe(1);
    expect(
      (await env.dispatchRequest({ ...payload, idempotencyKey: "second" }))
        .status,
    ).toBe(409);
    // The Hub reads its own label before the host claims.
    if (canWrite)
      await seed("backlog", { labels: list([{ name: PICKUP_LABEL }]) });
    const served = await env.feed.poll(null);
    expect(served.events).toMatchObject([
      { kind: "work.offered", payload: { workId } },
    ]);
    expect(
      await claim(
        { hub: env.hub, host: env.host, scratch: env.scratch } as never,
        served,
      ),
    ).toMatchObject({ ok: true });
  },
);

test.each([
  { type: "started", facts: {} },
  { type: "backlog", facts: { assignee: { id: "person-2" } } },
])(
  "a returned Linear dispatch waits while claimed ($type)",
  async ({ type, facts }) => {
    const { env, workId, seed } = await openLinearDispatch(false);
    await using _env = env;
    const expectedEvidenceRevision = await seed("backlog");
    expect(
      (await env.dispatchRequest({ workId, expectedEvidenceRevision })).status,
    ).toBe(200);
    const served = await env.feed.poll(null);
    const claimed = await claim(env, served);
    expect(claimed).toMatchObject({ ok: true });
    const host = env.host.state.read();
    if (!claimed.ok || !host)
      throw new Error("expected an enrolled host and lease");
    expect(
      await env.storage.releaseLease({
        id: "linear-shutdown",
        idempotencyKey: "linear-shutdown",
        hostId: host.hostId,
        authorityGeneration: 1,
        workId,
        attempt: claimed.value.attempt,
        leaseId: claimed.value.leaseId,
        reason: "host-shutdown",
        nowMs: env.scratch.clock.now(),
      }),
    ).toMatchObject({ ok: true });
    await seed(type, facts);
    const pickups = createPickups({
      storage: env.storage,
      clock: { wallMs: env.scratch.clock.now, sleep: async () => "elapsed" },
      source: env.source,
      inTurn: env.inTurn,
      label: PICKUP_LABEL,
      random: randomBytes,
    });
    await pickups.evaluate(AbortSignal.timeout(5_000));
    expect((await env.feed.poll(served.cursor)).events).toEqual([]);

    await seed("unstarted");
    await pickups.evaluate(AbortSignal.timeout(5_000));
    const returned = await env.feed.poll(served.cursor);
    expect(returned.events).toMatchObject([
      { kind: "work.offered", payload: { workId } },
    ]);
    expect(await claim(env, returned, "returned-lease")).toMatchObject({
      ok: true,
      value: { attempt: 2 },
    });
  },
);

test("a Linear issue gets one attempt from two people, the Hub's own pickup and a restart", async () => {
  const { env, workId, seed } = await openLinearDispatch();
  await using _env = env;
  await env.hub.admin.allowViewer({
    ...terms,
    viewer: "front:bob@example.com",
    repositories: [REPO],
    capabilities: ["work.read", "work.operate"],
  });
  const asBob = as("bob@example.com");
  const hello = (await (
    await env.post("/feed/hello", helloFrame, asBob)
  ).json()) as { payload: { csrfToken: string } };
  const bob = {
    ...asBob,
    Origin: ORIGIN,
    "X-Jig-Csrf": hello.payload.csrfToken,
  };
  // It has the label already, so the Hub would offer it by itself as well.
  const expectedEvidenceRevision = await seed("unstarted", {
    labels: list([{ name: PICKUP_LABEL }]),
  });
  const press = { workId, expectedEvidenceRevision, idempotencyKey: "press" };
  const pickups = createPickups({
    storage: env.storage,
    clock: { wallMs: env.scratch.clock.now, sleep: async () => "elapsed" },
    source: env.source,
    inTurn: env.inTurn,
    label: PICKUP_LABEL,
    random: randomBytes,
  });
  const [, ...answers] = await Promise.all([
    pickups.evaluate(AbortSignal.timeout(5_000)),
    env.dispatchRequest(press),
    env.dispatchRequest(press),
    env.dispatchRequest({ ...press, idempotencyKey: "again" }),
    env.dispatchRequest(press, bob),
  ]);
  for (const { status } of answers) expect([200, 409]).toContain(status);
  await env.restart();
  const repeated = await Promise.all([
    env.dispatchRequest(press),
    env.dispatchRequest(press, bob),
  ]);
  for (const { status } of repeated) expect([200, 409]).toContain(status);
  const served = await env.feed.poll(null);
  expect(served.events).toHaveLength(1);
  expect(
    await claim(
      { hub: env.hub, host: env.host, scratch: env.scratch } as never,
      served,
    ),
  ).toMatchObject({ ok: true });
  await pickups.evaluate(AbortSignal.timeout(5_000));
  expect(
    (await env.dispatchRequest({ ...press, idempotencyKey: "late" })).status,
  ).toBe(409);
  expect(
    env.hub.hub.workItem(workId, [String(REPO_ID)])?.attempt,
  ).toMatchObject({ number: 1, terminal: null });
});

test("a Linear dispatch reaches no other repository by a forged team, issue or key", async () => {
  const { env, state, workId, seed } = await openLinearDispatch();
  await using _env = env;
  const expectedEvidenceRevision = await seed("backlog");
  for (const forged of [
    `issue:${WORKSPACE}:team-2:${LINEAR_ITEM}`,
    `issue:${WORKSPACE}:team-3:${LINEAR_ITEM}`,
    `issue:workspace-2:${TEAM}:${LINEAR_ITEM}`,
    `issue:${WORKSPACE}:${TEAM}:ENG-42`,
    `issue:${WORKSPACE}:${TEAM}:${LINEAR_ITEM.toUpperCase()}`,
    `issue:${WORKSPACE}:${TEAM}:${LINEAR_ITEM}:x`,
    `pull:${WORKSPACE}:${TEAM}:${LINEAR_ITEM}`,
  ]) {
    const answer = await env.dispatchRequest({
      workId: forged,
      expectedEvidenceRevision,
      idempotencyKey: "forged",
    });
    expect([forged, answer.status < 400]).toEqual([forged, false]);
  }
  expect((await env.feed.poll(null)).events).toEqual([]);
  expect(state.labelWrites).toBe(0);
  const press = { workId, expectedEvidenceRevision, idempotencyKey: "press" };
  expect((await env.dispatchRequest(press)).status).toBe(200);
  // The same key for another issue, and a grant that ended since.
  expect(
    await codeOf(
      await env.dispatchRequest({
        ...press,
        workId: `issue:${FORGE}:${REPO_ID}:12`,
      }),
    ),
  ).toBe("key-reused");
  await env.hub.admin.allowViewer({
    ...terms,
    repositories: ["example-owner/other"],
    capabilities: ["work.read", "work.operate"],
  });
  expect((await env.dispatchRequest(press)).status).toBeGreaterThanOrEqual(400);
});

test("a repeated dispatch gives its receipt back after a label names another repository", async () => {
  const { env, workId, seed } = await openLinearDispatch();
  await using _env = env;
  const { linear } = env.source;
  const byLabel = {
    sample: REPOSITORY.repositoryId,
    other: OTHER_REPO.repositoryId,
  };
  Object.assign(env.source, {
    linear: {
      ...linear,
      teams: [
        {
          teamId: TEAM,
          repository: REPOSITORY,
          labelled: {
            mapping: { byLabel },
            repositories: [REPOSITORY, OTHER_REPO],
          },
        },
      ],
    },
  });
  const labelled = (name: string) => ({ labels: list([{ name }]) });
  const press = {
    workId,
    expectedEvidenceRevision: await seed("backlog", labelled("sample")),
    idempotencyKey: "press",
  };
  expect((await env.dispatchRequest(press)).status).toBe(200);
  // This viewer may not see the other repository.
  await seed("backlog", labelled("other"));
  expect((await env.dispatchRequest(press)).status).toBe(200);
  expect(
    await codeOf(
      await env.dispatchRequest({ ...press, idempotencyKey: "second" }),
    ),
  ).toBe("not-found");
});

const reofferAll = (env: LinearEnv, signal: AbortSignal) =>
  reofferDispatches(
    {
      storage: env.hub.hub,
      inTurn: env.inTurn,
      random: randomBytes,
      clock: { wallMs: env.scratch.clock.now },
    },
    env.source,
    signal,
  );

test.each([
  ["offered again", 1],
  ["rebuilt after the issue changed", 2],
] as const)(
  "a declined dispatch is not %s when the tracker refuses the Hub during its last read",
  async (_name, nth) => {
    const { env, workId, seed } = await openLinearDispatch();
    await using _env = env;
    const expectedEvidenceRevision = await seed("backlog");
    const answer = await env.dispatchRequest({
      workId,
      expectedEvidenceRevision,
    });
    expect(answer.status).toBe(200);
    const [event] = (await env.feed.poll(null)).events;
    if (event?.kind !== "work.offered") throw new Error("Missing first offer");
    const signal = new AbortController().signal;
    const host = hostHub(env.host.state, env.scratch.clock);
    expect(await host.decline(event.payload, "policy-refused", signal)).toBe(
      true,
    );
    // Either lets the host that declined be offered it again.
    if (nth === 2) await seed("unstarted");
    else await env.host.restart();
    await env.feed.poll(null);
    const tracker = refuseDuringBase(env, nth);
    const offers = async () =>
      (await env.feed.poll(null)).events.map(({ kind }) => kind);
    await reofferAll(env, signal);
    expect(tracker.baseReads).toBe(nth);
    expect(await offers()).not.toContain("work.offered");
    tracker.isReadable = true;
    await reofferAll(env, signal);
    expect(await offers()).toContain("work.offered");
  },
);

test("an explicit Linear dispatch can be rebuilt after a decline and an issue change", async () => {
  const { env, workId, seed } = await openLinearDispatch();
  await using _env = env;
  const answer = await env.dispatchRequest({
    workId,
    expectedEvidenceRevision: await seed("backlog"),
    idempotencyKey: "linear-work-changed",
  });
  expect(answer.status).toBe(200);
  const served = await env.feed.poll(null);
  const event = served.events[0];
  if (event?.kind !== "work.offered") throw new Error("Missing first offer");
  const signal = new AbortController().signal;
  const host = hostHub(env.host.state, env.scratch.clock);
  expect(await host.decline(event.payload, "policy-refused", signal)).toBe(
    true,
  );
  await seed("unstarted");
  await reofferAll(env, signal);
  const next = await env.feed.poll(null);
  expect(next.events[0]?.payload).toMatchObject({
    workId,
    evaluationGeneration: 2,
  });
});

/** The administrator's `dispatch` command on the same Hub. */
function command(env: LinearEnv) {
  return createDispatch({
    storage: env.storage,
    clock: { wallMs: env.scratch.clock.now },
    random: randomBytes,
    source: env.source,
    inTurn: env.inTurn,
  });
}

/** The code that the command refused with. */
async function refusalOf(answer: Promise<unknown>) {
  try {
    await answer;
  } catch (error) {
    if (error instanceof RequestRefusal) return error.failure.code;
    if (error instanceof RefusedCommand) return error.code;
    throw error;
  }
  throw new Error("the command was not refused");
}

test("the dispatch command offers a Linear issue by its key once for two requests", async () => {
  const { env, state, workId, seed } = await openLinearDispatch();
  await using _env = env;
  await seed("backlog");
  const dispatch = command(env);
  const [first, second] = await Promise.allSettled([
    dispatch({ key: "ENG-42" }),
    dispatch({ key: "ENG-42" }),
  ]);
  expect(first).toMatchObject({
    status: "fulfilled",
    value: { workId, title: "Sample issue", linearPickupLabel: "confirmed" },
  });
  expect(second.status).toBe("rejected");
  expect(await refusalOf(dispatch({ key: "ENG-42" }))).toBe("exclusivity-held");
  expect(state.labelWrites).toBe(1);
  const served = await env.feed.poll(null);
  expect(served.events).toMatchObject([
    { kind: "work.offered", payload: { workId } },
  ]);
  expect(
    await claim(
      { hub: env.hub, host: env.host, scratch: env.scratch } as never,
      served,
    ),
  ).toMatchObject({ ok: true });
});

test("the dispatch command refuses a key of an unknown team as Work does", async () => {
  const { env, state, workId, seed } = await openLinearDispatch();
  await using _env = env;
  const expectedEvidenceRevision = await seed("backlog");
  const dispatch = command(env);
  expect(await refusalOf(dispatch({ key: "OPS-7" }))).toBe("not-found");
  // The Hub read the issue, but its team no longer maps to a repository.
  const { linear } = env.source;
  Object.assign(env.source, {
    linear: { ...linear, teams: linear?.teams.slice(1) },
  });
  const work = await env.dispatchRequest({
    workId,
    expectedEvidenceRevision,
    idempotencyKey: "unknown-team",
  });
  expect(await codeOf(work)).toBe("not-found");
  expect(await refusalOf(dispatch({ key: "ENG-42" }))).toBe("not-found");
  // A team bound to another repository than its mapped one.
  Object.assign(env.source, { linear });
  state.boundRepo = OTHER_REPO.repositoryId;
  expect(await refusalOf(dispatch({ key: "ENG-42" }))).toBe("not-found");
  expect((await env.feed.poll(null)).events).toEqual([]);
  expect(state.labelWrites).toBe(0);
});

test("the dispatch command shares its deadline across both Linear binding checks", async () => {
  const { env, workId, seed } = await openLinearDispatch();
  await using _env = env;
  await seed("backlog");
  const { scope } = env.source;
  const checks: [string, AbortSignal | undefined][] = [];
  Object.assign(env.source, {
    scope: {
      async check(...args: Parameters<typeof scope.check>) {
        checks.push([args[0].kind, args[2]]);
        return scope.check(...args);
      },
    },
  });
  expect(await command(env)({ key: "ENG-42" })).toMatchObject({ workId });
  const [repository, tracker] = checks;
  expect(repository?.[0]).toBe("repository");
  expect(repository?.[1]).toBeInstanceOf(AbortSignal);
  expect(tracker?.[0]).toBe("tracker");
  expect(tracker?.[1]).toBe(repository?.[1]);
});

test.each(["dependency-unavailable", "recovery-paused", "quarantine-active"])(
  "the dispatch command refuses %s as Work does",
  async (code) => {
    const { env, workId, seed } = await openLinearDispatch(true, {
      joinHost: code === "recovery-paused",
      quarantine: code === "quarantine-active",
    });
    await using _env = env;
    const expectedEvidenceRevision = await seed("backlog");
    if (code === "recovery-paused")
      Object.assign(env.hub.hub, { ready: async () => false });
    expect(
      await codeOf(
        await env.dispatchRequest({ workId, expectedEvidenceRevision }),
      ),
    ).toBe(code);
    expect(await refusalOf(command(env)({ key: "ENG-42" }))).toBe(code);
  },
);

test("the dispatch command refuses an offer if its deadline passes before storage admits it", async () => {
  const { env, state, seed } = await openLinearDispatch();
  await using _env = env;
  await seed("backlog");
  const offerWork = env.storage.offerWork;
  Object.assign(env.hub.hub, {
    offerWork(terms: Parameters<typeof offerWork>[0], signal?: AbortSignal) {
      return offerWork(terms, signal && AbortSignal.abort());
    },
  });
  expect(await refusalOf(command(env)({ key: "ENG-42" }))).toBe(
    "deadline-passed",
  );
  expect((await env.feed.poll(null)).events).toEqual([]);
  expect(state.labelWrites).toBe(0);
});

test("the dispatch command refuses a Linear key that changed on refresh", async () => {
  const { env, state, workId, seed, queueIssue } = await openLinearDispatch();
  await using _env = env;
  await seed("backlog");
  await queueIssue("backlog", { identifier: "ENG-43", number: 43 });
  const dispatch = command(env);
  expect(await refusalOf(dispatch({ key: "ENG-42" }))).toBe("not-found");
  expect((await env.feed.poll(null)).events).toEqual([]);
  expect(state.labelWrites).toBe(0);
  expect(await dispatch({ key: "ENG-43" })).toMatchObject({ workId });
});

test("the administration channel passes a Linear key or a GitHub issue to the dispatch", async () => {
  const directory = mkdtempSync(join(tmpdir(), "jig-dispatch-name-"));
  const databasePath = join(directory, "hub.db");
  const named: unknown[] = [];
  const channel = await openAdministration(
    { databasePath, instanceId: "hub", fenceToken: 1 },
    {
      quarantine: () => ({ active: false }),
      dispatch: async (name: unknown) => named.push(name),
    } as never,
    console.error,
  );
  try {
    const send = async (issue: string) =>
      (await (
        await fetch("http://localhost/", {
          unix: administrationSocket(databasePath),
          method: "POST",
          body: JSON.stringify({
            command: "dispatch",
            instanceId: "hub",
            issue,
          }),
        })
      ).json()) as { ok: boolean; code?: string };
    expect(await send("eng-42")).toMatchObject({ ok: true });
    expect(await send("Example-Owner/Sample#12")).toMatchObject({ ok: true });
    expect(await send("ENG-0")).toMatchObject({
      code: "invalid-request",
      reason:
        "name the issue as <owner>/<repository>#<number>, or by its Linear key",
    });
    expect(named).toEqual([
      { key: "ENG-42" },
      { repo: "example-owner/sample", number: "12" },
    ]);
  } finally {
    await channel[Symbol.asyncDispose]();
    rmSync(directory, { recursive: true, force: true });
  }
});

async function refusalError(answer: Promise<unknown>) {
  try {
    await answer;
  } catch (error) {
    return error as RefusedCommand;
  }
  throw new Error("Expected RefusedCommand");
}

test("dispatch refusal messages match main when Jira is off and include Jira when Jira is on", async () => {
  const { env, seed } = await openLinearDispatch();
  await using _env = env;
  await seed("backlog");
  const dispatchLinearOnly = command(env);
  const dispatchWithJira = createDispatch({
    storage: env.storage,
    clock: { wallMs: env.scratch.clock.now },
    random: randomBytes,
    inTurn: env.inTurn,
    source: {
      ...env.source,
      jira: { organizationId: "jira.example", teams: [] },
    },
  });

  const linearUnknown = await refusalError(
    dispatchLinearOnly({ key: "PROJ-999" }),
  );
  expect([linearUnknown.code, linearUnknown.message]).toEqual([
    "not-found",
    "no Linear team that maps to a repository of this Hub has an issue with this key",
  ]);
  const jiraUnknown = await refusalError(dispatchWithJira({ key: "PROJ-999" }));
  expect([jiraUnknown.code, jiraUnknown.message]).toEqual([
    "not-found",
    "no Linear team or Jira project that maps to a repository of this Hub has an issue with this key",
  ]);

  // Store a second issue with the same key so dispatch refuses ambiguity.
  const secondItem = "c00757f0-2480-4491-93dc-902ada43d812";
  const secondTarget = JSON.stringify([TEAM, secondItem]);
  const partition = trackerPartition(WORKSPACE);
  env.reads.answer("JigLinearIssue", () =>
    linearAnswer(
      linearIssue({
        id: secondItem,
        identifier: "ENG-42",
        number: 42,
        state: { name: "Our backlog", type: "backlog" },
      }),
    ),
  );
  await env.hub.hub.recordWebhookDelivery({
    partition,
    target: secondTarget,
    authenticatedIdentity: `linear-${randomBytes(4).toString("hex")}`,
    bodyDigest: DIGEST,
    receivedAtMs: env.scratch.clock.now(),
  });
  expect(
    await env.reads.refresher.refresh({ partition, target: secondTarget }),
  ).toMatchObject({ kind: "refreshed" });

  const linearDup = await refusalError(dispatchLinearOnly({ key: "ENG-42" }));
  expect([linearDup.code, linearDup.message]).toEqual([
    "several-issues",
    "the Hub has read several Linear issues with this key; dispatch one from Work",
  ]);
  const jiraDup = await refusalError(dispatchWithJira({ key: "ENG-42" }));
  expect([jiraDup.code, jiraDup.message]).toEqual([
    "several-issues",
    "the Hub has read several issues with this key; dispatch one from Work",
  ]);
});

test("Work advises a dispatch of a Linear issue only where the Hub knows that it is free", async () => {
  const { env, workId, seed } = await openLinearDispatch();
  await using _env = env;
  const { evaluate } = createPickups({
    storage: env.storage,
    clock: { wallMs: env.scratch.clock.now, sleep: async () => "elapsed" },
    source: env.source,
    inTurn: env.inTurn,
    label: PICKUP_LABEL,
    random: randomBytes,
  });
  const isAdvised = async (type: string, facts = {}) => {
    const revision = await seed(type, facts);
    await evaluate(AbortSignal.timeout(5_000));
    const work = env.hub.hub.workItem(workId, [String(REPO_ID)]);
    return { revision, advised: work?.startsByHand ?? false };
  };
  const dispatch = async (expectedEvidenceRevision: number) =>
    env.dispatchRequest({ workId, expectedEvidenceRevision });
  expect((await dispatch(await seed("unstarted"))).status).toBe(200);
  env.scratch.advance(3_600_000);

  const person = { id: "person-1", name: "A person" };
  for (const [type, facts] of [
    ["started", { assignee: person }],
    ["unstarted", { assignee: person }],
    ["started", {}],
  ] as const) {
    const { revision, advised } = await isAdvised(type, facts);
    expect(advised).toBe(false);
    const refused = await dispatch(revision);
    expect(refused.status).toBe(409);
    expect(await codeOf(refused)).toBe("exclusivity-held");
  }
  // The Hub keeps Triage as a backlog, and Dispatch refuses it.
  const triage = await isAdvised("triage");
  expect(triage.advised).toBe(false);
  expect(await codeOf(await dispatch(triage.revision))).toBe(
    "effect-forbidden",
  );
  const free = await isAdvised("unstarted");
  expect(free.advised).toBe(true);
  expect((await dispatch(free.revision)).status).toBe(200);
}, 30_000);
