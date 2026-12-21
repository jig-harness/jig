// Scope: regression tests for PR #4167 hold findings:
// 1. `check` calls the poller's own decision and distinguishes claim refusals.
// 2. Active bindings refuse changed repository mappings, renamed team UUIDs,
//    and archived teams (distinct from missing access) with reason + repair
//    command; the poller and restore-bindings also enforce the bound target
//    repository by stable ID.
// 3. Multi-owner (#4135 `sources.github.owners`, no `registryTokenFile`) works
//    with per-owner registry tokens alongside legacy single-owner configs.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { createScriptedClock } from "../../packages/hub/src/core/__tests__/scripted-clock.ts";
import { createSourceBindings } from "../../packages/hub/src/core/source-bindings/service.ts";
import { isRefusal } from "../../packages/hub/src/core/source-bindings/refusals.ts";
import { drainSourceInvalidations } from "../../packages/hub/src/intake/drain.ts";
import {
  issueTarget,
  parseTarget,
} from "../../packages/hub/src/intake/targets.ts";
import { createPickups } from "../../packages/hub/src/program/pickups.ts";
import { readConfig } from "../../packages/hub/src/program/config.ts";
import { verifyBindings } from "../../packages/hub/src/program/restore-bindings.ts";
import { connectSources } from "../../packages/hub/src/program/sources.ts";
import { readSourceSecrets } from "../../packages/hub/src/program/sources-config.ts";
import {
  type RecoveredHubStorage,
  repoPartition,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
  request as joinRequest,
} from "./hub-enrollment-fixture.ts";
import {
  buildInstalledHub,
  DEFAULT_TEAM_STATES,
  type FakeLinearIssue,
  INSTANCE,
  LINEAR_READ_KEY,
  ORG_ID,
  OTHER_REPO_ID,
  OTHER_REPO_NAME,
  OTHER_USER,
  REPO_ID,
  REPO_NAME,
  runBindSourceCli,
  SECOND_OWNER,
  SECOND_OWNER_REPO_ID,
  SECOND_OWNER_REPO_NAME,
  type StandInWorld,
  startStandInWorld,
  TEAM_ENG_ID,
  TEAM_ENG_KEY,
  TEAM_OPS_ID,
  type TestWorkspaceFiles,
  VIEWER,
  writeTestWorkspace,
} from "./hub-linear-bind-source-fixture.ts";
import { attested, LOCATION } from "./source-bindings/github-registry.ts";

let hub: Awaited<ReturnType<typeof buildInstalledHub>>;
let world: StandInWorld | undefined;
let files: TestWorkspaceFiles | undefined;

beforeAll(async () => {
  hub = await buildInstalledHub();
}, 60_000);

afterAll(() => {
  hub?.cleanup();
});

afterEach(async () => {
  files?.cleanup();
  files = undefined;
  if (world) {
    expect(world.linear.defects).toEqual([]);
    expect(world.linear.mutations).toBe(0);
    expect(world.registry.fake.defects).toEqual([]);
    expect(world.secondRegistry.fake.defects).toEqual([]);
    await world[Symbol.asyncDispose]();
    world = undefined;
  }
});

const headOf = (w: StandInWorld) =>
  w.registry.repository.refs.get("refs/heads/main");

function makeRoutedFetch(worldUrl: string) {
  return (url: string, init?: RequestInit) => {
    const { host, pathname, search } = new URL(url);
    return fetch(new URL(`/${host}${pathname}${search}`, worldUrl), init);
  };
}

async function bindRepo(w: StandInWorld, repoId: string) {
  const svc = createSourceBindings({
    store: w.registry.store({
      as: "admin",
      attestations: attested(w.registry),
    }),
    location: LOCATION,
    nowMs: w.registry.clock.nowMs,
  });
  const res = await svc.activate(
    {
      kind: "repository",
      forgeId: LOCATION.forgeId,
      ownerId: LOCATION.ownerId,
      repoId,
    },
    { instanceId: INSTANCE, unresolvedSends: 0 },
  );
  if (isRefusal(res)) throw new Error(res.reason);
}

/** Run the real production `createPickups` against recorded observations of `issues` and return offered issue IDs. */
async function runPollerOnIssues(options: {
  readonly world: StandInWorld;
  readonly hubConfigFile: string;
  readonly repoId: string;
  readonly repoName: string;
  readonly issues: readonly FakeLinearIssue[];
}): Promise<{
  readonly offeredIds: readonly string[];
  readonly waitingReasonsById: ReadonlyMap<string, readonly string[]>;
}> {
  const { world: w, hubConfigFile, repoId, repoName, issues } = options;
  const parsed = readConfig(hubConfigFile, "provision");
  const sources = parsed.sources;
  if (!sources) throw new Error("expected sources");
  const secrets = readSourceSecrets(sources);
  using scratch = enrollmentScratch({ realTime: false });
  await using testHub = await openHub(scratch, INSTANCE, {
    repositories: [{ repositoryId: repoId, repoId: repoName }],
  });
  const storage = testHub.hub as unknown as RecoveredHubStorage;
  const clock = createScriptedClock({ wallMs: scratch.clock.now() });
  const intake = connectSources({
    config: sources,
    secrets,
    instanceId: INSTANCE,
    storage,
    clock,
    fetch: makeRoutedFetch(w.url),
    onDefect: () => undefined,
  });
  const enrolled = openHost(scratch, testHub);
  await enrolled.join({
    ...joinRequest,
    totalSlots: 20,
    scope: {
      repositories: [repoName.toLowerCase()],
      queues: ["default"],
    },
  });
  const linearPartition = trackerPartition(ORG_ID);
  await storage.addPartition(repoPartition("github.com", repoId));
  await storage.addPartition(trackerPartition("github.com"));
  await storage.addPartition(linearPartition);

  const workflowOf = (type: string) => {
    if (type === "triage" || type === "backlog") return "backlogged" as const;
    if (type === "unstarted") return "queued" as const;
    if (type === "started") return "in-progress" as const;
    if (type === "completed") return "done" as const;
    return "cancelled" as const;
  };
  async function recordIssue(
    teamId: string,
    itemId: string,
    observation: Parameters<
      typeof storage.recordTrustedRead
    >[0]["reads"][number] & {
      kind: "tracker";
    },
  ) {
    const captured = await storage.captureSourceTarget({
      partition: linearPartition,
      target: issueTarget(teamId, itemId),
    });
    await storage.recordTrustedRead({
      captured,
      sourceUpdatedAtMs: clock.wallMs(),
      coverage: "complete",
      reads: [observation],
      links: [],
    });
  }

  for (const issue of issues) {
    if (issue.trashed) continue;
    const workflowState = workflowOf(issue.state.type);
    const closed = workflowState === "done" || workflowState === "cancelled";
    await recordIssue(issue.teamId, issue.id, {
      kind: "tracker",
      observation: {
        sourceInstanceId: ORG_ID,
        namespace: issue.teamId,
        itemId: issue.id,
        issueKey: issue.identifier,
        title: issue.title,
        state: issue.state.name,
        workflowState,
        closedAtMs: closed ? clock.wallMs() - 1_000 : null,
        priority: null,
        assignee: issue.assignee?.displayName ?? null,
        assigneeId: issue.assignee?.id ?? null,
        issueLabels: [...issue.labels],
        blockedBy: (issue.inverseRelations ?? [])
          .filter((r) => r.type === "blocks")
          .map((r) => ({
            trackerInstanceId: ORG_ID,
            namespace: r.issue.teamId ?? issue.teamId,
            issueId: r.issue.id,
            issueKey: r.issue.identifier,
          })),
        observedAtMs: clock.wallMs(),
      },
      verifiedRepositoryId: repoId,
    });
    for (const rel of issue.inverseRelations ?? []) {
      if (rel.type !== "blocks") continue;
      const bWf = workflowOf(rel.issue.state.type);
      const bClosed =
        rel.issue.trashed === true || bWf === "done" || bWf === "cancelled";
      const bTeam = rel.issue.teamId ?? issue.teamId;
      await recordIssue(bTeam, rel.issue.id, {
        kind: "tracker",
        observation: {
          sourceInstanceId: ORG_ID,
          namespace: bTeam,
          itemId: rel.issue.id,
          issueKey: rel.issue.identifier,
          title: rel.issue.identifier,
          state: bClosed ? "Done" : "Todo",
          workflowState: bClosed ? "done" : "queued",
          closedAtMs: bClosed ? clock.wallMs() - 1_000 : null,
          priority: null,
          issueLabels: [],
          blockedBy: [],
          observedAtMs: clock.wallMs(),
        },
      });
    }
  }

  await drainSourceInvalidations(storage, linearPartition, {
    nowMs: clock.wallMs,
  });

  const issueSource = intake.issues;
  if (!issueSource) throw new Error("expected intake.issues");
  const pickups = createPickups({
    storage,
    clock: { wallMs: clock.wallMs, sleep: async () => "elapsed" as const },
    random: randomBytes,
    source: {
      ...issueSource,
      reader: {
        base: async () => ({
          ok: true as const,
          value: { baseSha: "a".repeat(40), baseBranch: "main" },
        }),
      },
    },
    inTurn: (run) => run(),
  });
  await pickups.evaluate(new AbortController().signal);

  const work = storage.pickupWork({
    partition: linearPartition,
    repositoryIds: [TEAM_ENG_ID],
    label: "ready-for-hub",
    workIdOf: (item) => {
      const parsedTarget = parseTarget({
        partition: linearPartition,
        target: item,
      });
      if (parsedTarget?.kind !== "issue" || parsedTarget.namespace === null)
        throw new Error(`unexpected target: ${item}`);
      return `issue:${ORG_ID}:${parsedTarget.namespace}:${parsedTarget.itemId}`;
    },
  });
  const offeredIds: string[] = [];
  const waitingReasonsById = new Map<string, readonly string[]>();
  for (const item of work.issues) {
    const parsedTarget = parseTarget({
      partition: linearPartition,
      target: item.item.item,
    });
    const id = parsedTarget?.kind === "issue" ? parsedTarget.itemId : "";
    if (item.offer) offeredIds.push(id);
    if (item.record.waiting)
      waitingReasonsById.set(
        id,
        item.record.waiting.reasons.map((r) => r.code),
      );
  }
  return { offeredIds: offeredIds.sort(), waitingReasonsById };
}

test("check calls the poller's own decision so offered issues match createPickups exactly and claim refusals are distinct", async () => {
  world = startStandInWorld();
  files = writeTestWorkspace(world);
  await bindRepo(world, REPO_ID);

  // Bind ENG -> sample first so the poller can evaluate offers on it.
  const bound = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_KEY,
    REPO_NAME,
    "--publisher",
    files.publisherConfig,
    "--registry-token",
    files.registryWriteTokenFile,
    "--drained",
    "--json",
  ]);
  expectSpawnExit(bound, 0);

  const [, stTodo, stProgress, stReview, stDone] = DEFAULT_TEAM_STATES;
  if (!stTodo || !stProgress || !stReview || !stDone)
    throw new Error("missing states");

  const issues: FakeLinearIssue[] = [
    {
      id: "iss-1",
      teamId: TEAM_ENG_ID,
      identifier: "ENG-1",
      title: "Ready unassigned",
      state: stTodo,
      assignee: null,
      labels: ["ready-for-hub"],
    },
    {
      id: "iss-2",
      teamId: TEAM_ENG_ID,
      identifier: "ENG-2",
      title: "Assigned to viewer",
      state: stProgress,
      assignee: VIEWER,
      labels: ["ready-for-hub"],
    },
    {
      id: "iss-3",
      teamId: TEAM_ENG_ID,
      identifier: "ENG-3",
      title: "Unlabeled",
      state: stTodo,
      assignee: null,
      labels: ["bug"],
    },
    {
      id: "iss-4",
      teamId: TEAM_ENG_ID,
      identifier: "ENG-4",
      title: "Held issue",
      state: stTodo,
      assignee: null,
      labels: ["ready-for-hub", "jig:hold"],
    },
    {
      id: "iss-5",
      teamId: TEAM_ENG_ID,
      identifier: "ENG-5",
      title: "Closed issue",
      state: stDone,
      assignee: null,
      labels: ["ready-for-hub"],
    },
    {
      id: "iss-6",
      teamId: TEAM_ENG_ID,
      identifier: "ENG-6",
      title: "Started in another state",
      state: stReview,
      assignee: null,
      labels: ["ready-for-hub"],
    },
    {
      id: "iss-7",
      teamId: TEAM_ENG_ID,
      identifier: "ENG-7",
      title: "Assigned to Alice",
      state: stTodo,
      assignee: OTHER_USER,
      labels: ["ready-for-hub"],
    },
    {
      id: "iss-8",
      teamId: TEAM_OPS_ID,
      identifier: "OPS-8",
      title: "Other team",
      state: stTodo,
      assignee: null,
      labels: ["ready-for-hub"],
    },
    {
      id: "iss-9",
      teamId: TEAM_ENG_ID,
      identifier: "ENG-9",
      title: "Blocked by open issue",
      state: stTodo,
      assignee: null,
      labels: ["ready-for-hub"],
      inverseRelations: [
        {
          type: "blocks",
          issue: {
            id: "iss-3",
            identifier: "ENG-3",
            state: { type: "unstarted" },
          },
        },
      ],
    },
    {
      id: "iss-10",
      teamId: TEAM_ENG_ID,
      identifier: "ENG-10",
      title: "Blocked by closed issue",
      state: stTodo,
      assignee: OTHER_USER,
      labels: ["ready-for-hub"],
      inverseRelations: [
        {
          type: "blocks",
          issue: {
            id: "iss-0",
            identifier: "ENG-0",
            state: { type: "completed" },
          },
        },
      ],
    },
    {
      id: "iss-11",
      teamId: TEAM_ENG_ID,
      identifier: "ENG-11",
      title: "Trashed issue",
      trashed: true,
      state: stTodo,
      assignee: null,
      labels: ["ready-for-hub"],
    },
  ];
  world.linear.issues = issues;

  const poller = await runPollerOnIssues({
    world,
    hubConfigFile: files.hubConfig,
    repoId: REPO_ID,
    repoName: REPO_NAME,
    issues,
  });

  const checked = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "check",
    TEAM_ENG_KEY,
    REPO_NAME,
    "--publisher",
    files.publisherConfig,
    "--json",
  ]);
  expectSpawnExit(checked, 0);
  const report = JSON.parse(checked.stdout) as {
    offered: {
      id: string;
      identifier: string;
      claimRefusals?: { kind: string; detail: string }[];
    }[];
    notOffered: {
      id: string;
      identifier: string;
      reasons: { kind: string; detail: string }[];
    }[];
  };

  const checkOfferedIds = report.offered.map((i) => i.id).sort();
  expect(checkOfferedIds).toEqual([...poller.offeredIds]);
  expect(checkOfferedIds).toEqual([
    "iss-1",
    "iss-10",
    "iss-2",
    "iss-6",
    "iss-7",
  ]);

  // Later claim refusals are distinguished on offered items without removing them from offered.
  const offeredById = new Map(report.offered.map((i) => [i.id, i]));
  expect(offeredById.get("iss-1")?.claimRefusals).toEqual([]);
  expect(offeredById.get("iss-2")?.claimRefusals?.map((r) => r.kind)).toContain(
    "assignee",
  );
  expect(offeredById.get("iss-6")?.claimRefusals?.map((r) => r.kind)).toContain(
    "state",
  );
  expect(offeredById.get("iss-7")?.claimRefusals?.map((r) => r.kind)).toContain(
    "assignee",
  );
});

test("changed repository mapping on an active binding is refused by bind, check, poller, and restore-bindings until repaired", async () => {
  world = startStandInWorld();
  files = writeTestWorkspace(world);
  await bindRepo(world, REPO_ID);
  await bindRepo(world, OTHER_REPO_ID);

  // 1. Bind ENG -> sample.
  const firstBind = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_KEY,
    REPO_NAME,
    "--publisher",
    files.publisherConfig,
    "--registry-token",
    files.registryWriteTokenFile,
    "--drained",
    "--json",
  ]);
  expectSpawnExit(firstBind, 0);
  const headAfterSampleBind = headOf(world);
  files.cleanup();

  // 2. Point both hub config and publisher config to `other`.
  files = writeTestWorkspace(world, {
    teamRepositories: { [TEAM_ENG_ID]: OTHER_REPO_ID },
    publisherRepos: [OTHER_REPO_NAME],
    publisherTeam: {
      repository: OTHER_REPO_NAME,
      claim: { state: "In Progress", assignee: "viewer" },
      settleState: "Done",
    },
  });

  // `bind` refuses (not `unchanged`), leaves registry untouched, names reason + repair command.
  const driftedBind = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_KEY,
    OTHER_REPO_NAME,
    "--publisher",
    files.publisherConfig,
    "--registry-token",
    files.registryWriteTokenFile,
    "--drained",
  ]);
  expectSpawnExit(driftedBind, 1);
  expect(headOf(world)).toBe(headAfterSampleBind);
  expect(driftedBind.stderr).toContain(REPO_ID);
  expect(driftedBind.stderr).toContain(OTHER_REPO_ID);
  expect(driftedBind.stderr).toContain(`remove ${TEAM_ENG_ID}`);
  expect(driftedBind.stderr).toContain(
    `bind ${TEAM_ENG_ID} ${OTHER_REPO_NAME}`,
  );

  // `check` also refuses the drifted active binding with reason + repair command.
  const driftedCheck = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "check",
    TEAM_ENG_KEY,
    OTHER_REPO_NAME,
    "--publisher",
    files.publisherConfig,
  ]);
  expectSpawnExit(driftedCheck, 1);
  expect(driftedCheck.stderr).toContain(REPO_ID);
  expect(driftedCheck.stderr).toContain(`remove ${TEAM_ENG_ID}`);

  // Production poller refuses to offer issues into `other` while binding still pins `sample`.
  const [, stTodo] = DEFAULT_TEAM_STATES;
  if (!stTodo) throw new Error("missing Todo");
  const sampleIssues: FakeLinearIssue[] = [
    {
      id: "iss-remap-1",
      teamId: TEAM_ENG_ID,
      identifier: "ENG-50",
      title: "Must not cross repositories",
      state: stTodo,
      assignee: null,
      labels: ["ready-for-hub"],
    },
  ];
  const pollerBeforeRepair = await runPollerOnIssues({
    world,
    hubConfigFile: files.hubConfig,
    repoId: OTHER_REPO_ID,
    repoName: OTHER_REPO_NAME,
    issues: sampleIssues,
  });
  expect(pollerBeforeRepair.offeredIds).toEqual([]);
  expect(pollerBeforeRepair.waitingReasonsById.get("iss-remap-1")).toContain(
    "not-enrolled",
  );

  // `restore-bindings` (`verifyBindings`) also refuses the mismatched tracker binding.
  const parsed = readConfig(files.hubConfig, "provision");
  if (!parsed.sources) throw new Error("expected sources");
  const logs: string[] = [];
  const refused = await verifyBindings({
    config: parsed.sources,
    instanceId: INSTANCE,
    clock: createScriptedClock({ wallMs: world.registry.clock.nowMs() }),
    fetch: makeRoutedFetch(world.url),
    log: (entry) => logs.push(JSON.stringify(entry)),
  });
  expect(refused).toContain(TEAM_ENG_ID);

  // 3. Execute the repair sequence: remove --drained, then bind --drained.
  const removed = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "remove",
    TEAM_ENG_ID,
    "--registry-token",
    files.registryWriteTokenFile,
    "--drained",
    "--json",
  ]);
  expectSpawnExit(removed, 0);

  const rebound = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_ID,
    OTHER_REPO_NAME,
    "--publisher",
    files.publisherConfig,
    "--registry-token",
    files.registryWriteTokenFile,
    "--drained",
    "--json",
  ]);
  expectSpawnExit(rebound, 0);
  expect(JSON.parse(rebound.stdout).after.authorityGeneration).toBe(3);

  // After repair, both `check` and the poller succeed for `other`.
  const checkAfter = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "check",
    TEAM_ENG_KEY,
    OTHER_REPO_NAME,
    "--publisher",
    files.publisherConfig,
    "--json",
  ]);
  expectSpawnExit(checkAfter, 0);

  const pollerAfterRepair = await runPollerOnIssues({
    world,
    hubConfigFile: files.hubConfig,
    repoId: OTHER_REPO_ID,
    repoName: OTHER_REPO_NAME,
    issues: sampleIssues,
  });
  expect(pollerAfterRepair.offeredIds).toEqual(["iss-remap-1"]);
});

test("renamed team UUID is refused with old/new identity and repair command; archived team is distinct from missing access and removable", async () => {
  world = startStandInWorld();
  files = writeTestWorkspace(world);

  // 1. Bind ENG ("Engineering") -> sample.
  const bound = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_KEY,
    REPO_NAME,
    "--registry-token",
    files.registryWriteTokenFile,
    "--drained",
    "--json",
  ]);
  expectSpawnExit(bound, 0);
  const headAfterBind = headOf(world);

  // 2. Rename the team in Linear (same UUID, new key and name).
  const eng = world.linear.teams[0];
  if (!eng) throw new Error("missing ENG team");
  eng.key = "CORE";
  eng.name = "Core Platform";

  // Binding by UUID is refused with reason (old vs new identity) and repair command.
  const bindByUuid = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_ID,
    REPO_NAME,
    "--registry-token",
    files.registryWriteTokenFile,
    "--drained",
  ]);
  expectSpawnExit(bindByUuid, 1);
  expect(headOf(world)).toBe(headAfterBind);
  expect(bindByUuid.stderr).toContain("ENG");
  expect(bindByUuid.stderr).toContain("Engineering");
  expect(bindByUuid.stderr).toContain("CORE");
  expect(bindByUuid.stderr).toContain("Core Platform");
  expect(bindByUuid.stderr).toContain(`remove ${TEAM_ENG_ID}`);
  expect(bindByUuid.stderr).toContain(`bind ${TEAM_ENG_ID} ${REPO_NAME}`);

  // Binding by new key and checking by UUID are also refused.
  const bindByNewKey = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    "CORE",
    REPO_NAME,
    "--dry-run",
  ]);
  expectSpawnExit(bindByNewKey, 1);
  expect(bindByNewKey.stderr).toContain(`remove ${TEAM_ENG_ID}`);

  const checkRenamed = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "check",
    TEAM_ENG_ID,
  ]);
  expectSpawnExit(checkRenamed, 1);
  expect(checkRenamed.stderr).toContain("CORE");
  expect(checkRenamed.stderr).toContain(`remove ${TEAM_ENG_ID}`);

  // 3. Archive the team in Linear: bind and check give an archived-specific error (not generic "not found").
  eng.archivedAt = "2026-12-20T00:00:00.000Z";
  const bindArchived = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_ID,
    REPO_NAME,
    "--dry-run",
  ]);
  expectSpawnExit(bindArchived, 1);
  expect(bindArchived.stderr.toLowerCase()).toContain("archived");
  expect(bindArchived.stderr).toContain("2026-12-20T00:00:00.000Z");
  expect(bindArchived.stderr).toContain(`remove ${TEAM_ENG_ID}`);

  const checkArchived = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "check",
    TEAM_ENG_ID,
  ]);
  expectSpawnExit(checkArchived, 1);
  expect(checkArchived.stderr.toLowerCase()).toContain("archived");

  // Operator can still remove the archived team's binding by UUID.
  const removeArchived = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "remove",
    TEAM_ENG_ID,
    "--registry-token",
    files.registryWriteTokenFile,
    "--drained",
    "--json",
  ]);
  expectSpawnExit(removeArchived, 0);
  expect(JSON.parse(removeArchived.stdout).after.mode).toBe("unmanaged");

  // 4. Completely absent/inaccessible team gives a missing/access error, NOT archived.
  world.linear.teams = world.linear.teams.filter((t) => t.id !== TEAM_ENG_ID);
  const missingTeam = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "check",
    TEAM_ENG_ID,
  ]);
  expectSpawnExit(missingTeam, 1);
  expect(missingTeam.stderr.toLowerCase()).not.toContain("is archived");
  expect(missingTeam.stderr).toContain("sources.linear.tokenFile");
});

test("multi-owner configuration (#4135 sources.github.owners without registryTokenFile) isolates per-owner tokens across bind, list, check, and remove", async () => {
  const OWNER_A_TOKEN = "ghs_owner_a_write_secret_001";
  const OWNER_B_TOKEN = "ghs_owner_b_read_secret_002";
  world = startStandInWorld({
    ownerTokens: {
      [LOCATION.owner]: [OWNER_A_TOKEN],
      [SECOND_OWNER]: [OWNER_B_TOKEN],
    },
  });
  files = writeTestWorkspace(world, {
    multiOwner: {
      ownerAToken: OWNER_A_TOKEN,
      ownerBToken: OWNER_B_TOKEN,
    },
    teamRepositories: { [TEAM_ENG_ID]: SECOND_OWNER_REPO_ID },
    publisherRepos: [SECOND_OWNER_REPO_NAME],
    publisherTeam: {
      repository: SECOND_OWNER_REPO_NAME,
      claim: { state: "In Progress", assignee: "viewer" },
      settleState: "Done",
    },
  });

  // Bind without --registry-token uses owner A's token for owner A's Linear registry and owner B's token for owner B's repo registry.
  const bound = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_KEY,
    SECOND_OWNER_REPO_NAME,
    "--publisher",
    files.publisherConfig,
    "--drained",
    "--json",
  ]);
  expectSpawnExit(bound, 0);
  expect(bound.stdout + bound.stderr).not.toContain(OWNER_A_TOKEN);
  expect(bound.stdout + bound.stderr).not.toContain(OWNER_B_TOKEN);
  expect(bound.stdout + bound.stderr).not.toContain(LINEAR_READ_KEY);

  const listed = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "list",
    "--json",
  ]);
  expectSpawnExit(listed, 0);
  const listJson = JSON.parse(listed.stdout);
  expect(listJson.linear[0].boundToThisHub).toBe(true);
  expect(listJson.github).toHaveLength(3);

  const checked = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "check",
    TEAM_ENG_KEY,
    SECOND_OWNER_REPO_NAME,
    "--publisher",
    files.publisherConfig,
    "--json",
  ]);
  expectSpawnExit(checked, 0);

  const removed = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "remove",
    TEAM_ENG_KEY,
    "--drained",
    "--json",
  ]);
  expectSpawnExit(removed, 0);

  // Every request to owner A carried ONLY owner A's token; every request to owner B carried ONLY owner B's token.
  const ownerARequests = world.githubAuthLog.filter(
    (e) => e.owner === LOCATION.owner,
  );
  const ownerBRequests = world.githubAuthLog.filter(
    (e) => e.owner === SECOND_OWNER,
  );
  expect(ownerARequests.length).toBeGreaterThan(0);
  expect(ownerBRequests.length).toBeGreaterThan(0);
  expect(
    ownerARequests.every((e) => e.auth === `Bearer ${OWNER_A_TOKEN}`),
  ).toBe(true);
  expect(
    ownerBRequests.every((e) => e.auth === `Bearer ${OWNER_B_TOKEN}`),
  ).toBe(true);
});

test("legacy tracker binding without trackerBinding is refused with repair command, and malformed Linear pagination fails closed", async () => {
  world = startStandInWorld();
  files = writeTestWorkspace(world);
  await bindRepo(world, REPO_ID);

  // 1. Seed a legacy managed tracker record (without trackerBinding).
  const svc = createSourceBindings({
    store: world.registry.store({
      as: "admin",
      attestations: attested(world.registry),
    }),
    location: LOCATION,
    nowMs: world.registry.clock.nowMs,
  });
  const legacy = await svc.activate(
    {
      kind: "tracker",
      trackerInstanceId: ORG_ID,
      trackerNamespace: TEAM_ENG_ID,
    },
    { instanceId: INSTANCE, unresolvedSends: 0 },
  );
  if (isRefusal(legacy)) throw new Error(legacy.reason);

  const legacyBind = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_KEY,
    REPO_NAME,
    "--registry-token",
    files.registryWriteTokenFile,
    "--dry-run",
  ]);
  expectSpawnExit(legacyBind, 1);
  expect(legacyBind.stderr).toContain(`remove ${TEAM_ENG_ID}`);
  expect(legacyBind.stderr).toContain(`bind ${TEAM_ENG_ID} ${REPO_NAME}`);

  // 2. Malformed pagination (hasNextPage: true with null endCursor) on team states fails closed.
  world.onLinearOperation = (op) => {
    if (op !== "JigLinearTeamStates") return undefined;
    return Response.json({
      data: {
        organization: { id: ORG_ID },
        team: {
          id: TEAM_ENG_ID,
          key: TEAM_ENG_KEY,
          name: "Engineering",
          states: {
            nodes: [{ id: "st-done", name: "Done", type: "completed" }],
            pageInfo: { hasNextPage: true, endCursor: null },
          },
        },
      },
    });
  };
  const badPage = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_KEY,
    REPO_NAME,
    "--publisher",
    files.publisherConfig,
    "--dry-run",
  ]);
  expectSpawnExit(badPage, 1);
  expect(badPage.stderr).toContain("sources.linear");

  // 3. Malformed state node fails closed rather than being silently skipped.
  world.onLinearOperation = (op) => {
    if (op !== "JigLinearTeamStates") return undefined;
    return Response.json({
      data: {
        organization: { id: ORG_ID },
        team: {
          id: TEAM_ENG_ID,
          key: TEAM_ENG_KEY,
          name: "Engineering",
          states: {
            nodes: [
              { id: "st-progress", name: "In Progress", type: "started" },
              { id: "st-done", name: "Done", type: "completed" },
              { id: "", name: "Broken", type: "completed" },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    });
  };
  const badNode = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_KEY,
    REPO_NAME,
    "--publisher",
    files.publisherConfig,
    "--dry-run",
  ]);
  expectSpawnExit(badNode, 1);
  expect(badNode.stderr).toContain("sources.linear");
  world.onLinearOperation = undefined;
});
