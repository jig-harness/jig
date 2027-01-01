// What Health says of the sources a Hub reads, over a whole Hub: the calls it
// holds back and the sources with missing facts, within the viewer's grant.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { configuredSource } from "../../packages/hub/src/intake/index.ts";
import { initialRecord } from "../../packages/hub/src/core/breaker.ts";
import type { ViewerHealthSummary } from "../../packages/protocol/src/contract/entry.ts";
import { createRegistry } from "../../packages/hub/src/core/breaker-registry.ts";
import { sourceHealth } from "../../packages/hub/src/program/source-health.ts";
import {
  createWebhookLedger,
  withWebhookRefusals,
} from "../../packages/hub/src/program/webhook-ledger.ts";
import {
  type RecoveredHubStorage,
  repoPartition,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";
import {
  FORGE,
  MINUTE,
  openWork,
  SECRETS,
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";

const LINEAR = "linear-organization";
const TEAM = "team-widgets";
const GITHUB = "https://github.example/graphql";
const key = (name: string, destination = GITHUB) => ({
  key: name,
  scopeId: name,
  destination,
  safeCheck: true,
  backoff: { baseMs: 1_000, capMs: 8_000 },
  probeLeaseMs: 10_000,
});
const WIDGET_READS = key("github-reads.10");
const SECRET_READS = key("github-reads.20");
const LINEAR_READS = key("linear-reads", "https://linear.example/graphql");

const repository = (
  { repositoryId, repoId }: typeof WIDGETS,
  ownerId: string,
) => {
  const [owner = "", name = ""] = repoId.split("/");
  return { repositoryId, owner, name, ownerId };
};

const SOURCES = [
  configuredSource({
    kind: "repository",
    forgeId: FORGE,
    ownerId: "10",
    repoId: WIDGETS.repositoryId,
  }),
  configuredSource({
    kind: "repository",
    forgeId: FORGE,
    ownerId: "20",
    repoId: SECRETS.repositoryId,
  }),
  configuredSource({
    kind: "tracker",
    trackerInstanceId: LINEAR,
    trackerNamespace: TEAM,
  }),
];

/** Every scope was listed to its end once, unless a test says otherwise. */
const scanned = new Set<string>();
const scanOf = (partition: string, scope: unknown) =>
  JSON.stringify([partition, scope]);

function healthOf(
  storage: RecoveredHubStorage,
  reads?: Parameters<typeof sourceHealth>[0]["reads"],
) {
  const registry = createRegistry([WIDGET_READS, SECRET_READS, LINEAR_READS]);
  assert(registry.ok);
  return sourceHealth({
    config: {
      registryTokenFile: undefined,
      github: {
        repositories: [repository(WIDGETS, "10"), repository(SECRETS, "20")],
      },
      linear: { teamRepositories: { [TEAM]: WIDGETS.repositoryId } },
    } as unknown as Parameters<typeof sourceHealth>[0]["config"],
    registry: registry.value,
    storage: {
      breakerRecord: storage.breakerRecord,
      gappedSources: storage.gappedSources,
      everScanned: (partition, scope) => scanned.has(scanOf(partition, scope)),
    },
    sources: SOURCES,
    short: () => [],
    perOwner: ["github-reads"],
    linear: LINEAR_READS.key,
    ...(reads ? { reads } : {}),
  });
}

async function openHealth(scratch: ReturnType<typeof enrollmentScratch>) {
  const hub = await openWork(scratch, {
    sourceHealth: (storage) => healthOf(storage),
  });
  expect(await hub.hub.addPartition(trackerPartition(LINEAR))).toMatchObject({
    ok: true,
  });
  scanned.clear();
  for (const { scans } of SOURCES)
    for (const { partition, scope } of scans)
      scanned.add(scanOf(partition, scope));
  const allow = (...capabilities: ("health.read" | "fleet.read")[]) =>
    hub.admin.allowViewer({
      ...terms,
      capabilities: ["work.read", ...capabilities],
    });
  async function health() {
    const reply = await ask(
      hub,
      "feed",
      "/feed/snapshot",
      asAlice,
      frame("viewer.snapshot", { views: ["health"] }),
    );
    expect(reply.status).toBe(200);
    return (reply.payload as unknown as { health: Record<string, unknown> })
      .health;
  }
  const missing = async (partition: string, target: unknown[]) =>
    expect(
      await hub.hub.recordCoverageGap({
        partition,
        target: JSON.stringify(target),
        reason: "budget-exhausted",
        holdUntilAtMs: scratch.clock.now() + MINUTE,
        observedAtMs: scratch.clock.now(),
      }),
    ).toMatchObject({ ok: true });
  const hold = async ({ key, destination }: typeof WIDGET_READS) =>
    expect(
      await hub.hub.decideBreaker(
        { key, destination },
        scratch.clock.now,
        () => ({
          next: {
            key,
            revision: 1,
            recoveryEpoch: 0,
            probeGeneration: 1,
            failures: 1,
            state: "open",
            cause: "unreachable",
            heldSinceAtMs: scratch.clock.now(),
            nextProbeAtMs: scratch.clock.now() + MINUTE,
            probe: null,
          },
          answer: true,
        }),
      ),
    ).toMatchObject({ ok: true });
  const end = async ({ key, destination }: typeof WIDGET_READS) =>
    expect(
      await hub.hub.decideBreaker(
        { key, destination },
        scratch.clock.now,
        () => ({
          next: { ...initialRecord(key, 0), revision: 2 },
          answer: true,
        }),
      ),
    ).toMatchObject({ ok: true });
  return { hub, allow, health, missing, hold, end };
}

test("Health says that nothing is held and no source is short, once somebody looked", async () => {
  using scratch = enrollmentScratch();
  const { hub, allow, health } = await openHealth(scratch);
  await using _hub = hub;
  await allow("health.read");
  expect(await health()).toMatchObject({
    hubCircuitBreakers: { complete: true, holds: [] },
    degradedSources: [],
  });
  // A source that nobody ever read to its end leaves no gap of its own. A
  // viewer without its repository is not told of it either.
  scanned.clear();
  expect(await health()).toMatchObject({
    degradedSources: ["linear:sample/widgets", "sample/widgets"],
  });
  // The capability for hosts alone establishes nothing about sources.
  await allow("fleet.read");
  expect(await health()).not.toHaveProperty("hubCircuitBreakers");
});

test("Health names the held calls and the sources short of facts, and none of a hidden repository", async () => {
  using scratch = enrollmentScratch();
  const { hub, allow, health, missing, hold } = await openHealth(scratch);
  await using _hub = hub;
  await allow("health.read");
  const widgets = repoPartition(FORGE, WIDGETS.repositoryId);
  const secrets = repoPartition(FORGE, SECRETS.repositoryId);
  await missing(widgets, ["pull", 7]);
  await missing(secrets, ["pull", 3]);
  // Neither an issue nor a scan that was never read has a stored repository.
  await missing(trackerPartition(LINEAR), [TEAM, "never-read"]);
  await missing(trackerPartition(LINEAR), ["inventory", "issues", TEAM]);
  await missing(trackerPartition(LINEAR), ["team-unknown", "never-read"]);
  await hold(WIDGET_READS);
  await hold(SECRET_READS);

  const heldSinceAtMs = scratch.clock.now();
  const widgetHold = {
    scopeId: WIDGET_READS.scopeId,
    cause: "unreachable",
    heldSinceAtMs,
    recovery: { state: "open", nextProbeAtMs: heldSinceAtMs + MINUTE },
  };
  const told = await health();
  expect(told).toMatchObject({
    degradedSources: ["linear:sample/widgets", "sample/widgets"],
  });
  expect(told.hubCircuitBreakers).toEqual({
    complete: true,
    holds: [widgetHold],
  });

  // A record that nobody can read may hide a hold.
  storeWork(hub, (db) =>
    db.run(
      "UPDATE event_record SET body='{}' WHERE family='breaker' AND entity=?",
      [WIDGET_READS.key],
    ),
  );
  expect((await health()).hubCircuitBreakers).toEqual({
    complete: false,
    holds: [],
  });
});

test("a hold that opens and ends reaches the feed of its own viewers and of nobody else", async () => {
  using scratch = enrollmentScratch();
  const { hub, hold, end } = await openHealth(scratch);
  await using _hub = hub;
  const viewers = [
    [asAlice, WIDGETS.repoId],
    [{ ...asAlice, "x-jig-viewer": "bob@example.com" }, SECRETS.repoId],
  ] as const;
  for (const [headers, repository] of viewers)
    await hub.admin.allowViewer({
      ...terms,
      viewer: `front:${headers["x-jig-viewer"].toLowerCase()}`,
      capabilities: ["work.read", "health.read"],
      repositories: [repository],
    });
  const cursors = new Map<object, string>();
  /** The holds each viewer's next poll tells, or "silent" when it tells nothing
   * at all. No poll here may reset the feed or name a row. */
  async function told(path: "snapshot" | "changes") {
    const answers: unknown[] = [];
    for (const [headers] of viewers) {
      const reply = await ask(
        hub,
        "feed",
        `/feed/${path}`,
        headers,
        path === "snapshot"
          ? frame("viewer.snapshot", { views: ["health"] })
          : frame("viewer.changes", { cursor: cursors.get(headers) }),
      );
      expect(reply.status).toBe(200);
      if (path === "changes") {
        expect(reply.payload).toMatchObject({
          cursor: expect.any(String),
          updates: [],
          removals: [],
        });
        expect(reply.payload).not.toHaveProperty("reset");
      }
      const { cursor, health, healthDelta } = reply.payload as unknown as {
        cursor: string;
        health?: ViewerHealthSummary;
        healthDelta?: ViewerHealthSummary;
      };
      cursors.set(headers, cursor);
      const told = health ?? healthDelta;
      answers.push(
        told
          ? told.hubCircuitBreakers?.holds.map(({ scopeId }) => scopeId)
          : "silent",
      );
    }
    return answers;
  }

  expect(await told("snapshot")).toEqual([[], []]);
  await hold(WIDGET_READS);
  expect(await told("changes")).toEqual([[WIDGET_READS.scopeId], "silent"]);
  await hold(SECRET_READS);
  expect(await told("changes")).toEqual(["silent", [SECRET_READS.scopeId]]);
  // A viewer who connects during the holds reads the same.
  expect(await told("snapshot")).toEqual([
    [WIDGET_READS.scopeId],
    [SECRET_READS.scopeId],
  ]);
  await end(WIDGET_READS);
  expect(await told("changes")).toEqual([[], "silent"]);
});

test("Health shows webhook refusals when the Hub reads no sources", async () => {
  using scratch = enrollmentScratch();
  const atMs = scratch.clock.now();
  const ledger = createWebhookLedger({
    nowMs: scratch.clock.now,
    log: () => undefined,
  });
  const refusal = {
    code: "unauthorized",
    status: 401,
    source: "github",
    event: "pull_request",
    check: "signature",
  } as const;
  ledger.refused(refusal);
  await using hub = await openWork(scratch, {
    sourceHealth: () =>
      withWebhookRefusals(undefined, [WIDGETS, SECRETS], ledger),
  });
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "health.read"],
    repositories: ["sample/widgets", "sample/secrets"],
  });
  await hub.admin.allowViewer({
    ...terms,
    viewer: "front:bob@example.com",
    capabilities: ["work.read", "health.read"],
    repositories: ["sample/widgets"],
  });
  const displayed = async (headers: Record<string, string>, optIn = true) => {
    const reply = await ask(
      hub,
      "feed",
      "/feed/snapshot",
      {
        ...headers,
        ...(optIn ? { "X-Jig-Webhook-Refusals": "1" } : {}),
      },
      frame("viewer.snapshot", { views: ["health"] }),
    );
    expect(reply.status).toBe(200);
    return (reply.payload as unknown as { health: Record<string, unknown> })
      .health;
  };
  const health = await displayed(asAlice);
  expect(health.webhookRefusals).toEqual({
    total: 1,
    groups: [{ ...refusal, count: 1, lastAtMs: atMs }],
  });
  expect(health.hubCircuitBreakers).toBeUndefined();
  // An older dashboard asks for none of the field and still accepts the reply.
  expect(await displayed(asAlice, false)).not.toHaveProperty("webhookRefusals");
  // A viewer who does not see every repository is told of no refusal.
  const narrower = await displayed({
    ...asAlice,
    "x-jig-viewer": "bob@example.com",
  });
  expect(narrower).not.toHaveProperty("webhookRefusals");
});

test("only a dashboard that asks is told of the reads of each source", async () => {
  using scratch = enrollmentScratch();
  const entry = {
    source: "github",
    name: WIDGETS.repoId,
    state: "ok",
    readAtMs: scratch.clock.now(),
    reason: null,
    deliveries: { count: 1, averageMs: 5, slowestMs: 5 },
  } as const;
  await using hub = await openWork(scratch, {
    sourceHealth: (storage) =>
      healthOf(storage, (seen) =>
        seen.has(WIDGETS.repositoryId) ? [entry] : [],
      ),
  });
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "health.read"],
  });
  const displayed = async (headers: Record<string, string>) => {
    const reply = await ask(
      hub,
      "feed",
      "/feed/snapshot",
      { ...asAlice, ...headers },
      frame("viewer.snapshot", { views: ["health"] }),
    );
    expect(reply.status).toBe(200);
    return (reply.payload as unknown as { health: Record<string, unknown> })
      .health;
  };
  expect((await displayed({ "x-jig-source-reads": "1" })).sourceReads).toEqual([
    entry,
  ]);
  // The closed schema of an older dashboard has no such field.
  expect(await displayed({})).not.toHaveProperty("sourceReads");
});

function trackerHealthTools(
  hub: Awaited<ReturnType<typeof openWork>>,
  now: () => number,
) {
  const health = async () => {
    const reply = await ask(
      hub,
      "feed",
      "/feed/snapshot",
      asAlice,
      frame("viewer.snapshot", { views: ["health"] }),
    );
    expect(reply.status).toBe(200);
    return (reply.payload as unknown as { health: ViewerHealthSummary }).health;
  };
  const readIssue = async (
    partition: string,
    sourceInstanceId: string,
    namespace: string,
    itemId: string,
    verifiedRepositoryId: string,
  ) => {
    const target = JSON.stringify([namespace, itemId]);
    const captured = hub.hub.captureSourceTarget({ partition, target });
    expect(
      await hub.hub.recordTrustedRead({
        captured,
        coverage: "complete",
        sourceUpdatedAtMs: now(),
        reads: [
          {
            kind: "tracker",
            verifiedRepositoryId,
            observation: {
              sourceInstanceId,
              namespace,
              itemId,
              observedAtMs: now(),
              state: "Todo",
            },
          },
        ],
      }),
    ).toMatchObject({ ok: true });
    return target;
  };
  const gap = async (partition: string, target: string) =>
    expect(
      await hub.hub.recordCoverageGap({
        partition,
        target,
        reason: "budget-exhausted",
        holdUntilAtMs: now() + MINUTE,
        observedAtMs: now(),
      }),
    ).toMatchObject({ ok: true });
  return { health, readIssue, gap };
}

test("Health names both Jira and Linear when one issue of each in the same repository cannot be read", async () => {
  using scratch = enrollmentScratch();
  const jiraInstance = "jira.site-widgets";
  const jiraProject = "10001";
  const secretTeam = "team-secrets";
  const secretProject = "10002";
  const sharedNamespace = "shared-ns";
  const dualSources = [
    ...SOURCES,
    configuredSource({
      kind: "tracker",
      trackerInstanceId: jiraInstance,
      trackerNamespace: jiraProject,
    }),
  ];
  const jiraReads = key("jira-reads", "https://api.atlassian.com/ex/jira/site");
  const registry = createRegistry([
    WIDGET_READS,
    SECRET_READS,
    LINEAR_READS,
    jiraReads,
  ]);
  assert(registry.ok);
  await using hub = await openWork(scratch, {
    sourceHealth: (storage) =>
      sourceHealth({
        config: {
          registryTokenFile: undefined,
          github: {
            repositories: [
              repository(WIDGETS, "10"),
              repository(SECRETS, "20"),
            ],
          },
          linear: {
            teamRepositories: {
              [TEAM]: WIDGETS.repositoryId,
              [secretTeam]: SECRETS.repositoryId,
              [sharedNamespace]: WIDGETS.repositoryId,
            },
          },
          jira: {
            projects: [
              { projectId: jiraProject, repositoryId: WIDGETS.repositoryId },
              { projectId: secretProject, repositoryId: SECRETS.repositoryId },
              {
                projectId: sharedNamespace,
                repositoryId: WIDGETS.repositoryId,
              },
            ],
          },
        } as unknown as Parameters<typeof sourceHealth>[0]["config"],
        registry: registry.value,
        storage: {
          breakerRecord: storage.breakerRecord,
          gappedSources: storage.gappedSources,
          everScanned: () => true,
        },
        sources: dualSources,
        short: () => [],
        perOwner: ["github-reads"],
        linear: LINEAR_READS.key,
        jira: jiraReads.key,
      }),
  });
  const linearPart = trackerPartition(LINEAR);
  const jiraPart = trackerPartition(jiraInstance);
  expect(await hub.hub.addPartition(linearPart)).toMatchObject({ ok: true });
  expect(await hub.hub.addPartition(jiraPart)).toMatchObject({ ok: true });
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "health.read"],
  });
  const { health, readIssue, gap } = trackerHealthTools(hub, scratch.clock.now);

  // Both issues were already read into the same repository, then fail to refresh.
  const linearTarget = await readIssue(
    linearPart,
    LINEAR,
    TEAM,
    "lin-1",
    WIDGETS.repositoryId,
  );
  const jiraTarget = await readIssue(
    jiraPart,
    jiraInstance,
    jiraProject,
    "20001",
    WIDGETS.repositoryId,
  );
  const hiddenLinear = await readIssue(
    linearPart,
    LINEAR,
    secretTeam,
    "lin-hidden",
    SECRETS.repositoryId,
  );
  const hiddenJira = await readIssue(
    jiraPart,
    jiraInstance,
    secretProject,
    "20002",
    SECRETS.repositoryId,
  );
  expect((await health()).degradedSources).toEqual([]);

  await gap(jiraPart, jiraTarget);
  expect((await health()).degradedSources).toEqual(["jira:sample/widgets"]);
  await gap(linearPart, linearTarget);
  await gap(jiraPart, hiddenJira);
  await gap(linearPart, hiddenLinear);
  expect((await health()).degradedSources).toEqual([
    "jira:sample/widgets",
    "linear:sample/widgets",
  ]);

  // Repairing one tracker leaves only the other in Health.
  await readIssue(
    jiraPart,
    jiraInstance,
    jiraProject,
    "20001",
    WIDGETS.repositoryId,
  );
  expect((await health()).degradedSources).toEqual(["linear:sample/widgets"]);

  await readIssue(linearPart, LINEAR, TEAM, "lin-1", WIDGETS.repositoryId);
  expect((await health()).degradedSources).toEqual([]);

  // Never-read issues in both trackers also stay separate, even with the same namespace ID.
  await gap(jiraPart, JSON.stringify([sharedNamespace, "20099"]));
  await gap(linearPart, JSON.stringify([sharedNamespace, "lin-99"]));
  expect((await health()).degradedSources).toEqual([
    "jira:sample/widgets",
    "linear:sample/widgets",
  ]);
});

test("a gap of a Linear team that is read but goes to no repository any more still shows", async () => {
  using scratch = enrollmentScratch();
  let teamRepositories: object | undefined;
  const registry = createRegistry([WIDGET_READS, LINEAR_READS]);
  assert(registry.ok);
  await using hub = await openWork(scratch, {
    sourceHealth: (storage) => (repositoryIds) =>
      sourceHealth({
        config: {
          registryTokenFile: undefined,
          github: { repositories: [repository(WIDGETS, "10")] },
          linear: { teamRepositories },
        } as unknown as Parameters<typeof sourceHealth>[0]["config"],
        registry: registry.value,
        storage: {
          breakerRecord: storage.breakerRecord,
          gappedSources: storage.gappedSources,
          everScanned: () => true,
        },
        sources: SOURCES,
        short: () => [],
        perOwner: ["github-reads"],
        linear: LINEAR_READS.key,
      })(repositoryIds),
  });
  const partition = trackerPartition(LINEAR);
  expect(await hub.hub.addPartition(partition)).toMatchObject({ ok: true });
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "health.read"],
  });
  const { health, readIssue, gap } = trackerHealthTools(hub, scratch.clock.now);
  await gap(
    partition,
    await readIssue(partition, LINEAR, TEAM, "lin-1", WIDGETS.repositoryId),
  );
  for (const mapping of [
    { [TEAM]: WIDGETS.repositoryId },
    { "team-other": WIDGETS.repositoryId },
    {},
    undefined,
  ]) {
    teamRepositories = mapping;
    expect((await health()).degradedSources).toEqual(["linear:sample/widgets"]);
  }
});

test("degradedSources ignores open gaps from a removed Jira site, an old cloud ID, or an unconfigured project", async () => {
  using scratch = enrollmentScratch();
  const jiraOld = "jira.site-1";
  const jiraNew = "jira.site-2";
  const projActive = "10001";
  const projRemoved = "10002";
  const jiraReads = key(
    "jira-reads.site-2",
    "https://api.atlassian.com/ex/jira/site-2",
  );
  const registry = createRegistry([
    WIDGET_READS,
    SECRET_READS,
    LINEAR_READS,
    jiraReads,
  ]);
  assert(registry.ok);

  let mode: "removed" | "changed-cloud" | "removed-project" = "removed";
  const configFor = () => {
    const base = {
      registryTokenFile: undefined,
      github: {
        repositories: [repository(WIDGETS, "10"), repository(SECRETS, "20")],
      },
      linear: { teamRepositories: { [TEAM]: WIDGETS.repositoryId } },
    };
    if (mode === "removed") return base;
    return {
      ...base,
      jira: {
        projects: [
          { projectId: projActive, repositoryId: WIDGETS.repositoryId },
        ],
      },
    };
  };
  const sourcesFor = () =>
    mode === "removed"
      ? SOURCES
      : [
          ...SOURCES,
          configuredSource({
            kind: "tracker",
            trackerInstanceId: mode === "changed-cloud" ? jiraNew : jiraOld,
            trackerNamespace: projActive,
          }),
        ];

  await using hub = await openWork(scratch, {
    sourceHealth: (storage) => (repositoryIds) =>
      sourceHealth({
        config: configFor() as unknown as Parameters<
          typeof sourceHealth
        >[0]["config"],
        registry: registry.value,
        storage: {
          breakerRecord: storage.breakerRecord,
          gappedSources: storage.gappedSources,
          everScanned: () => true,
        },
        sources: sourcesFor(),
        short: () => [],
        perOwner: ["github-reads"],
        linear: LINEAR_READS.key,
        ...(mode === "removed" ? {} : { jira: jiraReads.key }),
      })(repositoryIds),
  });
  const linearPart = trackerPartition(LINEAR);
  const oldJiraPart = trackerPartition(jiraOld);
  expect(await hub.hub.addPartition(linearPart)).toMatchObject({ ok: true });
  expect(await hub.hub.addPartition(oldJiraPart)).toMatchObject({ ok: true });
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "health.read"],
  });
  const { health, readIssue, gap } = trackerHealthTools(hub, scratch.clock.now);
  const recordRead = async (
    partition: string,
    sourceInstanceId: string,
    namespace: string,
    itemId: string,
  ) => {
    const target = await readIssue(
      partition,
      sourceInstanceId,
      namespace,
      itemId,
      WIDGETS.repositoryId,
    );
    await gap(partition, target);
  };
  const degraded = async () => (await health()).degradedSources;

  await recordRead(oldJiraPart, jiraOld, projRemoved, "20002");
  mode = "removed";
  expect(await degraded()).toEqual([]);

  mode = "changed-cloud";
  expect(await degraded()).toEqual([]);

  mode = "removed-project";
  expect(await degraded()).toEqual([]);

  // A removed project sharing the same repository must not hide an active project gap.
  await recordRead(oldJiraPart, jiraOld, projActive, "20001");
  await recordRead(oldJiraPart, jiraOld, projRemoved, "20003");
  mode = "removed-project";
  expect(await degraded()).toEqual(["jira:sample/widgets"]);
  mode = "removed";
  expect(await degraded()).toEqual([]);
  mode = "changed-cloud";
  expect(await degraded()).toEqual([]);

  // A gap on the still-configured tracker still shows, and removing Jira never drops Linear.
  await recordRead(linearPart, LINEAR, TEAM, "lin-1");
  mode = "removed";
  expect(await degraded()).toEqual(["linear:sample/widgets"]);
  mode = "changed-cloud";
  expect(await degraded()).toEqual(["linear:sample/widgets"]);
});
