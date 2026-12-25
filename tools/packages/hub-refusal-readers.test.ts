// Scope: a refused start or retry says no more than its reader may see. Two
// people ask the same whole Hub the same way, over its real listener.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { drainSourceInvalidations } from "../../packages/hub/src/intake/drain.ts";
import type { SourceTarget } from "../../packages/hub/src/storage/index.ts";
import {
  repoPartition,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import {
  forViewer,
  type PullReader,
  pullOpenReason,
} from "../../packages/hub/src/viewer/linked-pulls.ts";
import { ORIGIN } from "./hub-enrollment-fixture.ts";
import {
  BASE,
  FOREIGN_REPO_ID,
  FORGE,
  HEAD,
  REPO_ID,
  TEAM,
  WORKSPACE,
} from "./hub-intake-fixture.ts";
import { as, helloFrame, openDirectDispatch } from "./hub-dispatch-fixture.ts";
import { claim, REPO, TARGET, WORK_ID } from "./hub-offers-fixture.ts";
import { baseAnswer, REPOSITORY } from "./hub-read-fixture.ts";
import { frame, terms } from "./hub-viewer-requests.ts";

const OTHER = {
  ...REPOSITORY,
  repositoryId: String(FOREIGN_REPO_ID),
  name: "Elsewhere",
};
const OTHER_REPO = "example-owner/elsewhere";
const NUMBER = 7315;
const HOME_NUMBER = 41;
const NAMED = `${OTHER_REPO}#${NUMBER}`;
const LINEAR_ITEM = "b00757f0-2480-4491-93dc-902ada43d811";
const LINEAR_TARGET = JSON.stringify([TEAM, LINEAR_ITEM]);
const LINEAR_WORK = `issue:${WORKSPACE}:${TEAM}:${LINEAR_ITEM}`;
const GITHUB = { partition: trackerPartition(FORGE), item: TARGET };
const LINEAR = { partition: trackerPartition(WORKSPACE), item: LINEAR_TARGET };

type Env = Awaited<ReturnType<typeof openDirectDispatch>>;
type State = "open" | "closed";
type Ask = (payload?: object) => Promise<string>;

const pullTarget = (repositoryId: string, number: number): SourceTarget => ({
  partition: repoPartition(FORGE, repositoryId),
  target: JSON.stringify(["pull", number]),
});
const ELSEWHERE = pullTarget(OTHER.repositoryId, NUMBER);

/** The Hub reads this pull request, which says it closes the issue. */
async function readsPull(
  env: Env,
  {
    state = "open" as State,
    repositoryId = OTHER.repositoryId,
    repo = OTHER_REPO,
    number = NUMBER,
    closes = GITHUB,
  } = {},
) {
  const pull = pullTarget(repositoryId, number);
  await changed(env, pull);
  const atMs = env.scratch.clock.now();
  const read = await env.hub.hub.recordTrustedRead({
    captured: env.hub.hub.captureSourceTarget(pull),
    coverage: "complete",
    sourceUpdatedAtMs: atMs,
    reads: [
      {
        kind: "forge",
        repositoryId,
        observation: {
          sourceInstanceId: FORGE,
          repo,
          prNumber: number,
          observedAtMs: atMs,
          headSha: HEAD,
          baseSha: BASE,
          mergeableState: "clean",
          unresolvedThreadCount: 0,
          state,
        },
      },
    ],
    links: [
      {
        producer: FORGE,
        scope: repositoryId,
        factFamily: "closing-references",
        relation: "closes",
        peers: [closes],
      },
    ],
  });
  expect(read).toMatchObject({ ok: true });
  const nowMs = env.scratch.clock.now;
  expect(
    await drainSourceInvalidations(env.hub.hub, pull.partition, { nowMs }),
  ).toMatchObject({ end: "drained" });
}

/** A webhook says the pull request changed; the Hub has not read it since. */
async function changed({ hub, scratch }: Env, target = ELSEWHERE) {
  scratch.advance(1_000);
  const receivedAtMs = scratch.clock.now();
  const delivery = await hub.hub.recordWebhookDelivery({
    ...target,
    authenticatedIdentity: `delivery-${receivedAtMs}`,
    bodyDigest: `sha256:${"d".repeat(64)}`,
    receivedAtMs,
  });
  expect(delivery.ok).toBe(true);
}

/** What the next read of the pull request elsewhere does. */
function nextRead(env: Env, read: () => Promise<"refreshed" | "unread">) {
  const { refresher } = env.source;
  Object.assign(env.source, {
    refresher: {
      ...refresher,
      async refresh(...asked: Parameters<typeof refresher.refresh>) {
        if (asked[0].partition !== ELSEWHERE.partition)
          return refresher.refresh(...asked);
        return (await read()) === "refreshed"
          ? { kind: "refreshed" }
          : { kind: "unread", reason: "unreachable", holdUntilAtMs: null };
      },
    },
  });
}

/** One Hub with two repositories, and people who may see one or both. */
async function openReaders() {
  const env = await openDirectDispatch();
  const { hub } = env;
  Object.assign(env.source, { repositories: [REPOSITORY, OTHER] });
  for (const { repositoryId } of [REPOSITORY, OTHER])
    await hub.hub.addPartition(repoPartition(FORGE, repositoryId));
  await env.seedIssue(12);
  const person = async (name: string, repositories: readonly string[]) => {
    const viewer = `${name}@example.com`;
    const grant = {
      ...terms,
      viewer: `front:${viewer}`,
      repositories: [...repositories],
    };
    await hub.admin.allowViewer(grant);
    const hello = await env.post("/feed/hello", helloFrame, as(viewer));
    const { payload } = (await hello.json()) as {
      payload: { csrfToken?: string };
    };
    const headers = {
      ...as(viewer),
      Origin: ORIGIN,
      "X-Jig-Csrf": payload.csrfToken ?? "",
    };
    const key = (kind: string) => `${kind}-${name}-${crypto.randomUUID()}`;
    const revision = (workId: string) => {
      const work = hub.hub.workItem(workId, [String(REPO_ID)]);
      return work?.order?.evidenceRevision ?? work?.item.evidenceRevision ?? 1;
    };
    /** The whole reply, as the browser gets it. */
    const dispatch: Ask = async (payload = {}) => {
      const reply = await env.dispatchRequest(
        {
          expectedEvidenceRevision: revision(WORK_ID),
          idempotencyKey: key("dispatch"),
          ...payload,
        },
        headers,
      );
      return await reply.text();
    };
    const retry: Ask = async () => {
      const reply = await env.post(
        "/feed/requests/retry",
        frame("work.retry", {
          workId: WORK_ID,
          expectedEvidenceRevision: revision(WORK_ID),
          idempotencyKey: key("retry"),
          attempt: 1,
        }),
        headers,
      );
      return await reply.text();
    };
    return {
      dispatch,
      retry,
      revoke: () =>
        hub.admin.revokeViewer({ viewer: grant.viewer, actor: "operator" }),
    };
  };
  const one = await person("bob", [REPO]);
  const both = await person("dora", [REPO, OTHER_REPO]);
  return {
    env,
    one,
    both,
    /** The issue's first attempt fails, so a person may retry it. */
    async failOnce() {
      expect(await both.dispatch()).toContain("request.recorded");
      const served = await env.feed.poll(null);
      const lease = await claim(env, served, "1".repeat(32));
      assert(lease.ok, JSON.stringify(lease));
      const [offered] = served.events;
      assert(offered?.kind === "work.offered");
      const ended = await hub.hub.recordWorkResult({
        id: "result-1",
        hostId: env.host.state.current().hostId,
        authorityGeneration: 1,
        nowMs: env.scratch.clock.now(),
        result: {
          workId: WORK_ID,
          attempt: 1,
          leaseId: "1".repeat(32),
          evidenceRevision: offered.payload.evidenceRevision,
          idempotencyKey: "result-1",
          resultKind: "terminal",
          outcome: "failed",
          completedAtMs: env.scratch.clock.now(),
        },
      });
      expect(ended).toMatchObject({ ok: true });
    },
    [Symbol.asyncDispose]: () => env[Symbol.asyncDispose](),
  };
}

type Readers = Awaited<ReturnType<typeof openReaders>>;

const GENERAL = "one or more that you may not see";

/** Nothing of the pull request elsewhere is in the reply. */
function saysNothingOfElsewhere(reply: string) {
  expect(reply).toContain("may still land");
  expect(reply).toContain(GENERAL);
  const told = reply.toLowerCase();
  for (const word of ["elsewhere", OTHER.repositoryId, String(NUMBER)])
    expect(told).not.toContain(word);
  expect(told).not.toMatch(/is open|changed/);
}

/** Linear as the Hub's source, with a team whose labels may choose. */
async function withLinear({ env }: Readers, isRouted: boolean) {
  const { scope } = env.source;
  const labelled = {
    mapping: { byLabel: { "repo:sample": String(REPO_ID) } },
    repositories: [REPOSITORY],
  };
  Object.assign(env.source, {
    linear: {
      organizationId: WORKSPACE,
      teams: [
        {
          teamId: TEAM,
          repository: REPOSITORY,
          ...(isRouted ? { labelled } : {}),
        },
      ],
      startOf: async () => "ready",
      labelIssue: async () => true,
    },
    scope: {
      check: async (...asked: Parameters<typeof scope.check>) =>
        asked[0].kind === "tracker"
          ? {
              kind: "served",
              authorityGeneration: 1,
              trackerBinding: {
                targetRepository: {
                  forgeId: FORGE,
                  ownerId: REPOSITORY.ownerId,
                  repoId: String(REPO_ID),
                },
                namespaceKey: "ENG",
                namespaceName: "Engineering",
              },
            }
          : scope.check(...asked),
    },
  });
  const { hub } = env.hub;
  expect((await hub.addPartition(LINEAR.partition)).ok).toBe(true);
  const atMs = env.scratch.clock.now();
  const read = await hub.recordTrustedRead({
    captured: hub.captureSourceTarget({
      partition: LINEAR.partition,
      target: LINEAR_TARGET,
    }),
    coverage: "complete",
    sourceUpdatedAtMs: atMs,
    reads: [
      {
        kind: "tracker",
        verifiedRepositoryId: String(REPO_ID),
        observation: {
          sourceInstanceId: WORKSPACE,
          namespace: TEAM,
          itemId: LINEAR_ITEM,
          issueKey: "ENG-42",
          state: "open",
          title: "Sample issue",
          observedAtMs: atMs,
          issueLabels: ["repo:sample"],
        },
      },
    ],
  });
  expect(read).toMatchObject({ ok: true });
}

test("a refused dispatch says no more than its reader may see", async () => {
  await using on = await openReaders();
  await readsPull(on.env);
  saysNothingOfElsewhere(await on.one.dispatch());
  expect(await on.both.dispatch()).toContain(
    `A pull request that says it closes this issue may still land: ${NAMED} is open.`,
  );
});

test.each([false, true])(
  "a refused dispatch of a Linear issue says no more than its reader may see (chosen by label: %s)",
  async (isRouted) => {
    await using on = await openReaders();
    await withLinear(on, isRouted);
    await readsPull(on.env, { closes: LINEAR });
    const asked = { workId: LINEAR_WORK };
    saysNothingOfElsewhere(await on.one.dispatch(asked));
    expect(await on.both.dispatch(asked)).toContain(`${NAMED} is open.`);
  },
);

test("what the reader may see is still named beside the rest", async () => {
  await using on = await openReaders();
  await readsPull(on.env);
  const { repositoryId } = REPOSITORY;
  await readsPull(on.env, { repositoryId, repo: REPO, number: HOME_NUMBER });
  const home = `${REPO}#${HOME_NUMBER} is open`;
  const reply = await on.one.dispatch();
  expect(reply).toContain(`${home}; and ${GENERAL}.`);
  expect(reply.toLowerCase()).not.toContain("elsewhere");
  expect(reply).not.toContain(String(NUMBER));
  const whole = await on.both.dispatch();
  expect(whole).toContain(home);
  expect(whole).toContain(`${NAMED} is open`);
  expect(whole).not.toContain(GENERAL);
});

test.each(["refreshed", "unread"] as const)(
  "a dispatch refused after another read (%s) says no more than its reader may see",
  async (outcome) => {
    await using on = await openReaders();
    await readsPull(on.env);
    nextRead(on.env, async () => {
      if (outcome === "refreshed") await readsPull(on.env);
      return outcome;
    });
    await changed(on.env);
    saysNothingOfElsewhere(await on.one.dispatch());
    if (outcome === "refreshed") await changed(on.env);
    expect(await on.both.dispatch()).toContain(
      outcome === "refreshed"
        ? `${NAMED} is open.`
        : `${NAMED} changed and could not be read again.`,
    );
  },
);

test("a dispatch refused at its last step says no more than its reader may see", async () => {
  await using on = await openReaders();
  // It opens only once the issue was found free.
  on.env.reads.answer("JigBase", async () => {
    await readsPull(on.env);
    return baseAnswer();
  });
  saysNothingOfElsewhere(await on.one.dispatch());
  await readsPull(on.env, { state: "closed" });
  expect(await on.both.dispatch()).toContain(`${NAMED} is open.`);
});

test("a refused retry says no more than its reader may see", async () => {
  await using on = await openReaders();
  await on.failOnce();
  await readsPull(on.env);
  saysNothingOfElsewhere(await on.one.retry());
  expect(await on.both.retry()).toContain(`${NAMED} is open.`);
  // Read again, and still open.
  nextRead(on.env, async () => {
    await readsPull(on.env);
    return "refreshed";
  });
  await changed(on.env);
  saysNothingOfElsewhere(await on.one.retry());
  await changed(on.env);
  expect(await on.both.retry()).toContain(`${NAMED} is open.`);
});

test("a retry refused a second time says no more than its reader may see", async () => {
  await using on = await openReaders();
  await on.failOnce();
  const { hub } = on.env.hub;
  const decide = hub.decideViewerWork.bind(hub);
  let opensBeforeSecond = false;
  nextRead(on.env, async () => {
    await readsPull(on.env, { state: "closed" });
    opensBeforeSecond = true;
    return "refreshed";
  });
  Object.assign(hub, {
    async decideViewerWork(...asked: Parameters<typeof decide>) {
      if (opensBeforeSecond) {
        opensBeforeSecond = false;
        await readsPull(on.env);
      }
      return await decide(...asked);
    },
  });
  await readsPull(on.env);
  await changed(on.env);
  saysNothingOfElsewhere(await on.one.retry());
  await changed(on.env);
  expect(await on.both.retry()).toContain(`${NAMED} is open.`);
});

test.each(["dispatch", "retry"] as const)(
  "a %s whose reader's access ends during the read says no more than anyone may see",
  async (kind) => {
    await using on = await openReaders();
    if (kind === "retry") await on.failOnce();
    await readsPull(on.env);
    await changed(on.env);
    nextRead(on.env, async () => {
      await readsPull(on.env);
      await on.both.revoke();
      return "refreshed";
    });
    const reply = await on.both[kind]();
    expect(reply).toContain('"kind":"error"');
    expect(reply.toLowerCase()).not.toContain("elsewhere");
    expect(reply).not.toContain(String(NUMBER));
  },
);

const PULLS = [
  {
    ...ELSEWHERE,
    repositoryId: OTHER.repositoryId,
    number: NUMBER,
    current: true,
  },
];
const names: PullReader = {
  nameOf: (id) => (id === OTHER.repositoryId ? OTHER_REPO : undefined),
};
const live = () => ({ ok: true, value: undefined }) as const;

test("two parts of an access do not add up to what neither shows", () => {
  const part = { fleetScope: "none", visibleHostIds: [] } as const;
  const access = {
    ...part,
    repositories: [REPO, OTHER_REPO],
    capabilities: ["work.read", "health.read"],
    parts: [
      { ...part, repositories: [REPO], capabilities: ["work.read"] },
      { ...part, repositories: [OTHER_REPO], capabilities: ["health.read"] },
    ],
  } as unknown as Parameters<typeof forViewer>[1];
  const inTheWay = { pulls: PULLS, unread: [] };
  const reason = pullOpenReason(inTheWay, forViewer(names, access, live));
  expect(reason).toEndWith(`may still land: ${GENERAL}`);
});

test("what the Hub has no name for is said to a viewer in general words", () => {
  const access = {
    repositories: [REPO, OTHER_REPO],
    capabilities: ["work.read"],
  } as unknown as Parameters<typeof forViewer>[1];
  const nameless: PullReader = { nameOf: () => undefined };
  const inTheWay = { pulls: PULLS, unread: [] };
  const reason = pullOpenReason(inTheWay, forViewer(nameless, access, live));
  expect(reason).toEndWith(`may still land: ${GENERAL}`);
});
