// Scope: a refused start or retry says no more than its reader may see. Two
// people ask the same whole Hub the same way, over its real listener.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { drainSourceInvalidations } from "../../packages/hub/src/intake/drain.ts";
import { askedRetryText } from "../../packages/hub/src/adapters/viewer/retry-text.ts";
import type {
  SourceTarget,
  WorkItem,
} from "../../packages/hub/src/storage/index.ts";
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
import { askWhileCarryHangs } from "./hub-slow-carry.ts";
import { storeWork } from "./hub-work-fixture.ts";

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
const HOME_LABEL = "repo:sample";
const OTHER_LABEL = "repo:elsewhere";
const GITHUB = { partition: trackerPartition(FORGE), item: TARGET };
const LINEAR = { partition: trackerPartition(WORKSPACE), item: LINEAR_TARGET };

type Env = Awaited<ReturnType<typeof openDirectDispatch>>;
type State = "open" | "closed" | "merged";
type Ask = (payload?: object) => Promise<string>;

const pullTarget = (repositoryId: string, number: number): SourceTarget => ({
  partition: repoPartition(FORGE, repositoryId),
  target: JSON.stringify(["pull", number]),
});
const ELSEWHERE = pullTarget(OTHER.repositoryId, NUMBER);
const AT_HOME = pullTarget(REPOSITORY.repositoryId, HOME_NUMBER);

/** The Hub reads this pull request, which says it closes the issue. */
async function readsPull(
  env: Env,
  {
    state = "open" as State,
    repositoryId = OTHER.repositoryId,
    repo = OTHER_REPO,
    number = NUMBER,
    closes = GITHUB,
    isCarried = true,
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
  if (!isCarried) return;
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

/** What the next read of a pull request does: of the one elsewhere, or of
 * those in these partitions. */
function nextRead(
  env: Env,
  read: () => Promise<"refreshed" | "unread">,
  partitions: readonly string[] = [ELSEWHERE.partition],
) {
  const { refresher } = env.source;
  Object.assign(env.source, {
    refresher: {
      ...refresher,
      async refresh(...asked: Parameters<typeof refresher.refresh>) {
        if (!partitions.includes(asked[0].partition))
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
  const env = await openDirectDispatch({
    repositories: [
      { repositoryId: String(REPO_ID), repoId: REPO },
      { repositoryId: OTHER.repositoryId, repoId: OTHER_REPO },
    ],
  });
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
    /** Why the issue is where it is, as Work shows it. */
    const reason = async () => {
      const reply = await env.post(
        "/feed/work/show",
        frame("work.show", { workId: WORK_ID }),
        as(viewer),
      );
      const { payload } = (await reply.json()) as {
        payload: { row: { reason: string } };
      };
      return payload.row.reason;
    };
    return {
      dispatch,
      retry,
      reason,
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

/** All that a reply tells its reader, in lower case. Its two random IDs tell
 * nothing, and can contain any number by chance. */
function toldIn(reply: string): string {
  const { id, meta, ...rest } = JSON.parse(reply);
  const { traceId, ...others } = meta;
  expect(id).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  expect(traceId).toMatch(/^[0-9a-f]{32}$/);
  return JSON.stringify({ ...rest, meta: others }).toLowerCase();
}

/** Nothing of the pull request elsewhere is in the reply. */
function saysNothingOfElsewhere(reply: string) {
  expect(reply).toContain("may still land");
  expect(reply).toContain(GENERAL);
  const told = toldIn(reply);
  for (const word of ["elsewhere", OTHER.repositoryId, String(NUMBER)])
    expect(told).not.toContain(word);
  expect(told).not.toMatch(/is open|changed/);
}

/** The Hub reads the Linear issue, with these labels. */
async function readsLinear({ hub, scratch }: Env, labels: readonly string[]) {
  const atMs = scratch.clock.now();
  const read = await hub.hub.recordTrustedRead({
    captured: hub.hub.captureSourceTarget({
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
          issueLabels: [...labels],
        },
      },
    ],
  });
  expect(read).toMatchObject({ ok: true });
}

/** Linear as the Hub's source, with a team whose labels may choose. An issue
 * that they place nowhere is shown in the first repository, the one elsewhere. */
async function withLinear({ env }: Readers, isRouted: boolean) {
  const { scope } = env.source;
  const labelled = {
    mapping: {
      byLabel: {
        [OTHER_LABEL]: OTHER.repositoryId,
        [HOME_LABEL]: String(REPO_ID),
      },
    },
    repositories: [REPOSITORY, OTHER],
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
  expect((await env.hub.hub.addPartition(LINEAR.partition)).ok).toBe(true);
  await readsLinear(env, [HOME_LABEL]);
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
  const told = toldIn(reply);
  expect(told).not.toContain("elsewhere");
  expect(told).not.toContain(String(NUMBER));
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

test.each(["dispatch", "retry"] as const)(
  "a %s right after a pull request elsewhere closed is accepted, and one that waits too long tells nobody of it",
  async (verb) => {
    await using on = await openReaders();
    if (verb === "retry") await on.failOnce();
    await readsPull(on.env);
    await readsPull(on.env, { state: "closed", isCarried: false });
    nextRead(on.env, async () => {
      throw new Error("GitHub was asked");
    });
    const reply = await askWhileCarryHangs(on.env.hub.hub, on.one[verb]);
    expect(JSON.parse(reply)).toMatchObject({
      payload: {
        code: "hub-busy",
        reason:
          "The Hub is still recording the last change to this work; try again in a moment.",
      },
    });
    expect(await on.one[verb]()).toContain("request.recorded");
  },
);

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
    const told = toldIn(reply);
    expect(told).not.toContain("elsewhere");
    expect(told).not.toContain(String(NUMBER));
  },
);

test("what is said of a pull request does not depend on those the reader may not see", async () => {
  await using on = await openReaders();
  const { repositoryId } = REPOSITORY;
  await readsPull(on.env, { repositoryId, repo: REPO, number: HOME_NUMBER });
  for (let index = 0; index < 8; index += 1) {
    await readsPull(on.env, { number: NUMBER + index });
    await changed(on.env, pullTarget(OTHER.repositoryId, NUMBER + index));
  }
  await changed(on.env, AT_HOME);
  nextRead(on.env, async () => "unread", [
    AT_HOME.partition,
    ELSEWHERE.partition,
  ]);
  const home = `${REPO}#${HOME_NUMBER} changed and could not be read again`;
  for (let round = 0; round < 12; round += 1)
    expect(await on.one.dispatch()).toContain(`${home}; and ${GENERAL}.`);
});

test.each([
  { labels: [], says: "none of its labels names a repository" },
  {
    labels: [HOME_LABEL, OTHER_LABEL],
    says: "its labels name more than one repository",
  },
])(
  "an issue that leaves the reader's repositories during the request is not found: $says",
  async ({ labels, says }) => {
    await using on = await openReaders();
    await withLinear(on, true);
    nextRead(on.env, async () => {
      await readsLinear(on.env, labels);
      return "refreshed";
    }, [LINEAR.partition]);
    const leaves = async (person: Readers["one"]) => {
      await readsLinear(on.env, [HOME_LABEL]);
      await changed(on.env, {
        partition: LINEAR.partition,
        target: LINEAR_TARGET,
      });
      return await person.dispatch({ workId: LINEAR_WORK });
    };
    const reply = await leaves(on.one);
    expect(reply).toContain('"code":"not-found"');
    expect(reply).not.toContain("labels");
    expect(await leaves(on.both)).toContain(says);
  },
);

test("the row of an asked retry says no more than its reader may see", async () => {
  await using on = await openReaders();
  await on.failOnce();
  expect(await on.one.retry()).toContain("request.recorded");
  const queued = await on.one.reason();
  expect(queued).toContain("is queued.");
  expect(await on.both.reason()).toBe(queued);

  await readsPull(on.env);
  const waits = await on.one.reason();
  expect(waits).toContain("waits: something else may finish the issue first.");
  expect(await on.both.reason()).toContain(
    "was overtaken: an open pull request already closes the issue.",
  );
  // Whether it is open or changed is only for who may see it.
  await changed(on.env);
  expect(await on.one.reason()).toBe(waits);
  expect(await on.both.reason()).toBe(queued);

  // Beside one that the reader may see, that one is what the row tells of.
  const { repositoryId } = REPOSITORY;
  await readsPull(on.env, { repositoryId, repo: REPO, number: HOME_NUMBER });
  expect(await on.one.reason()).toContain("an open pull request already");
  await readsPull(on.env, {
    repositoryId,
    repo: REPO,
    number: HOME_NUMBER,
    state: "closed",
  });
  expect(await on.one.reason()).toBe(waits);

  await readsPull(on.env, { state: "closed" });
  expect(await on.one.reason()).toBe(queued);
});

/** The first attempt worked elsewhere, and opened this pull request there. */
function openedElsewhere({ env }: Readers) {
  storeWork(env.hub, (db) => {
    const offer = db
      .query<{ payload: string }, [string]>(
        "SELECT payload FROM offer WHERE work_id=?",
      )
      .get(WORK_ID);
    assert(offer);
    const payload = JSON.parse(offer.payload) as {
      targets: { kind: string; id: string }[];
    };
    const branch = payload.targets.find(({ kind }) => kind === "branch");
    assert(branch);
    branch.id = JSON.stringify([
      FORGE,
      OTHER.repositoryId,
      ...(JSON.parse(branch.id) as string[]).slice(2),
    ]);
    db.run("UPDATE offer SET payload=? WHERE work_id=?", [
      JSON.stringify(payload),
      WORK_ID,
    ]);
    db.run(
      `INSERT INTO effect VALUES ('work','opening',?,1,?,'forge.write',?,
        'digest',1,'confirmed-applied',?,1)`,
      [
        WORK_ID,
        "1".repeat(32),
        JSON.stringify({ action: "pr-open", repo: OTHER_REPO }),
        JSON.stringify({ appliedProof: { forgeRecordId: String(NUMBER) } }),
      ],
    );
  });
}

test("the row of a retry that an attempt's own pull request overtook says no more than its reader may see", async () => {
  await using on = await openReaders();
  await on.failOnce();
  expect(await on.one.retry()).toContain("request.recorded");
  openedElsewhere(on);
  await readsPull(on.env);
  const waits = await on.one.reason();
  expect(waits).toContain("waits: something else may finish the issue first.");
  await readsPull(on.env, { state: "merged" });
  expect(await on.both.reason()).toContain(
    "was overtaken: a pull request for the issue came first.",
  );
  expect(await on.one.reason()).toBe(waits);

  // A merge that no trusted read confirms overtakes nothing.
  const covering = () =>
    on.env.hub.hub.workItem(WORK_ID, [String(REPO_ID)])?.askedRetry?.covering;
  expect(covering()).toHaveLength(1);
  storeWork(on.env.hub, (db) =>
    db.run(
      `UPDATE source_item SET
        family_revision=json_set(family_revision,'$.state.trust','connector')
        WHERE p=?`,
      [ELSEWHERE.partition],
    ),
  );
  expect(covering()).toEqual([]);
});

test("the row of a retry that a taken-over pull request overtook says no more than its reader may see", () => {
  const place = (repositoryId: string) => ({ partition: "repo", repositoryId });
  const said = (
    covering: readonly string[],
    more: Partial<NonNullable<WorkItem["askedRetry"]>> = {},
  ) =>
    askedRetryText(
      {
        item: { kind: "issue" },
        controls: [],
        askedRetry: {
          askedAtMs: 0,
          overtaken: "published",
          linked: [],
          covering: covering.map(place),
          ...more,
        },
      } as unknown as WorkItem,
      ({ repositoryId }) => repositoryId === REPOSITORY.repositoryId,
    ).join(" ");
  const elsewhere = [OTHER.repositoryId];
  const waits = said(elsewhere);
  expect(waits).toEndWith("something else may finish the issue first.");
  const linked = { ...place(OTHER.repositoryId), current: true };
  expect(said(elsewhere, { linked: [linked], overtaken: "pull-open" })).toBe(
    waits,
  );
  expect(said(elsewhere, { linked: [{ ...linked, current: false }] })).toBe(
    waits,
  );
  const came = "a pull request for the issue came first.";
  expect(said([])).toEndWith(came);
  expect(said([...elsewhere, REPOSITORY.repositoryId])).toEndWith(came);
  expect(said(elsewhere, { linked: [linked], overtaken: "closed" })).toEndWith(
    "the issue was closed first.",
  );
});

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
