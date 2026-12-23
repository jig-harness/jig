// What Health says of the sources a Hub reads, over a whole Hub: the calls it
// holds back and the sources with missing facts, within the viewer's grant.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { configuredSource } from "../../packages/hub/src/intake/index.ts";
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

function healthOf(storage: RecoveredHubStorage) {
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
  });
}

async function openHealth(scratch: ReturnType<typeof enrollmentScratch>) {
  const hub = await openWork(scratch, { sourceHealth: healthOf });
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
  return { hub, allow, health, missing, hold };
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
