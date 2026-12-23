// Scope: the installed `bind-source check` preview reads recorded Hub stops,
// holds, and running attempts without writing to the Hub store, the binding
// registry, or Linear.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { issueTarget } from "../../packages/hub/src/intake/targets.ts";
import { drainSourceInvalidations } from "../../packages/hub/src/intake/drain.ts";
import {
  pickupTerms,
  trackerIssueWork,
} from "../../packages/hub/src/program/issue-offers.ts";
import { linearIssueNames } from "../../packages/hub/src/program/pickup-input.ts";
import { recordTakeover } from "../../packages/hub/src/storage/pull-takeover.ts";
import {
  type RecoveredHubStorage,
  repoPartition,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import type { PickupWorkState } from "../../packages/hub/src/storage/pickups.ts";
import { canonicalJson } from "../../packages/hub/src/storage/records.ts";
import {
  buildInstalledHub,
  DEFAULT_TEAM_STATES,
  INSTANCE,
  ORG_ID,
  REPO_ID,
  REPO_NAME,
  runBindSourceCli,
  startStandInWorld,
  TEAM_ENG_ID,
  TEAM_ENG_KEY,
  type StandInWorld,
  type TestWorkspaceFiles,
  writeTestWorkspace,
} from "./hub-linear-bind-source-fixture.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
  request,
  type Scratch,
} from "./hub-enrollment-fixture.ts";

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
    await world[Symbol.asyncDispose]();
    world = undefined;
  }
});

const headOf = (w: StandInWorld) =>
  w.registry.repository.refs.get("refs/heads/main");

async function recordIssue(
  storage: RecoveredHubStorage,
  scratch: Scratch,
  partition: string,
  itemId: string,
  issueKey: string,
  overrides: {
    readonly issueLabels?: readonly string[];
    readonly state?: string;
    readonly workflowState?: "queued" | "done";
    readonly closedAtMs?: number | null;
  } = {},
) {
  const captured = await storage.captureSourceTarget({
    partition,
    target: issueTarget(TEAM_ENG_ID, itemId),
  });
  const recorded = await storage.recordTrustedRead({
    captured,
    sourceUpdatedAtMs: scratch.clock.now(),
    coverage: "complete",
    reads: [
      {
        kind: "tracker",
        observation: {
          sourceInstanceId: ORG_ID,
          namespace: TEAM_ENG_ID,
          itemId,
          issueKey,
          title: `Issue ${issueKey}`,
          state: overrides.state ?? "Todo",
          workflowState: overrides.workflowState ?? "queued",
          closedAtMs: overrides.closedAtMs ?? null,
          priority: null,
          assignee: null,
          issueLabels: [...(overrides.issueLabels ?? ["ready-for-hub"])],
          blockedBy: [],
          observedAtMs: scratch.clock.now(),
        },
        verifiedRepositoryId: REPO_ID,
      },
    ],
    links: [],
  });
  expect(recorded).toEqual({ ok: true, changed: true });
}

test("check preview reports recorded stops, holds, and running attempts without writing", async () => {
  world = startStandInWorld();
  files = writeTestWorkspace(world);
  const initialHead = headOf(world);
  const stTodo = DEFAULT_TEAM_STATES[1];
  if (!stTodo) throw new Error("missing default state");
  world.linear.issues = (["iss-stop", "iss-hold", "iss-lease"] as const).map(
    (id, index) => ({
      id,
      teamId: TEAM_ENG_ID,
      identifier: `ENG-${index + 1}`,
      title: `Issue ${index + 1}`,
      state: stTodo,
      assignee: null,
      labels: ["ready-for-hub"],
    }),
  );

  using scratch = enrollmentScratch({ realTime: true });
  await using testHub = await openHub(scratch, INSTANCE, {
    repositories: [{ repositoryId: REPO_ID, repoId: REPO_NAME }],
    pickupLabels: ["ready-for-hub"],
  });
  const storage = testHub.hub as unknown as RecoveredHubStorage;
  const databasePath = join(scratch.directory, `${INSTANCE}.sqlite`);
  const config = JSON.parse(readFileSync(files.hubConfig, "utf8"));
  writeFileSync(files.hubConfig, JSON.stringify({ ...config, databasePath }));

  const partition = trackerPartition(ORG_ID);
  expect(
    await storage.addPartition(repoPartition("github.com", REPO_ID)),
  ).toMatchObject({ ok: true });
  expect(
    await storage.addPartition(trackerPartition("github.com")),
  ).toMatchObject({ ok: true });
  expect(await storage.addPartition(partition)).toMatchObject({ ok: true });

  for (const [id, key] of [
    ["iss-stop", "ENG-1"],
    ["iss-hold", "ENG-2"],
    ["iss-lease", "ENG-3"],
  ] as const)
    await recordIssue(storage, scratch, partition, id, key);
  await drainSourceInvalidations(storage, partition, {
    nowMs: () => scratch.clock.now(),
  });

  const stopped = `issue:${ORG_ID}:${TEAM_ENG_ID}:iss-stop`;
  const held = `issue:${ORG_ID}:${TEAM_ENG_ID}:iss-hold`;
  const leased = `issue:${ORG_ID}:${TEAM_ENG_ID}:iss-lease`;
  expect(
    await storage.recordWorkControl({
      requestId: "stop-1",
      target: stopped,
      action: "stop",
      actor: "operator",
      revision: 1,
    }),
  ).toEqual({ ok: true, changed: true });
  expect(
    await storage.recordWorkControl({
      requestId: "hold-1",
      target: held,
      action: "hold",
      actor: "operator",
      revision: 1,
    }),
  ).toEqual({ ok: true, changed: true });

  const nowMs = scratch.clock.now();
  using db = new Database(databasePath, { readwrite: true, strict: true });
  db.run("PRAGMA busy_timeout=1000");
  const target = canonicalJson([
    partition,
    issueTarget(TEAM_ENG_ID, "iss-lease"),
  ]);
  db.run(
    "INSERT INTO work_order (p,work_id,target,evidence_rev,evaluation,remaining,eligibility) VALUES ('work',?,?,1,1,1,'{}')",
    [leased, target],
  );
  db.run(
    "INSERT INTO attempt (p,work_id,attempt_no,host_id,boot,generation,lease_id,expires_ms,granted_ms) VALUES ('work',?,1,?,?,1,?,?,?)",
    [leased, "host-1", "boot-1", "lease-1", nowMs + 60_000, nowMs],
  );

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
  expect(headOf(world)).toBe(initialHead);
  expect(world.linear.mutations).toBe(0);

  const report = JSON.parse(checked.stdout) as {
    linearMatches: { identifier: string }[];
    linearExclusions: {
      identifier: string;
      reasons: { kind: string; detail: string }[];
    }[];
    hubOfferLimitations: string;
  };
  expect(report.linearMatches).toEqual([]);
  expect(report.hubOfferLimitations).toContain("may offer fewer");
  const byKey = new Map(
    report.linearExclusions.map((item) => [item.identifier, item.reasons]),
  );
  expect(byKey.get("ENG-1")).toEqual([{ kind: "state", detail: "stopped" }]);
  expect(byKey.get("ENG-2")).toEqual([{ kind: "state", detail: "held" }]);
  expect(byKey.get("ENG-3")).toEqual([
    { kind: "state", detail: "active-lease" },
  ]);
  expect(
    db
      .query(
        "SELECT action FROM control_request WHERE p='work' ORDER BY request_id",
      )
      .values()
      .map(([action]) => action),
  ).toEqual(["hold", "stop"]);
  expect(db.query("SELECT COUNT(*) AS n FROM attempt").get()).toEqual({ n: 1 });

  // The poller decides from `pickupWork`; the preview from `pickupWorkStates`.
  // Both read the same stored stop, hold, and running attempt.
  const { workIdOf } = linearIssueNames("github.com", {
    organizationId: ORG_ID,
    teams: [],
  });
  const evidence = (state: Omit<PickupWorkState, "coveredByTakeover">) => ({
    workId: state.workId,
    stopped: state.stopped,
    hold: state.hold,
    evaluation: state.evaluation,
    record: state.record,
    offer: state.offer,
    attempt: state.attempt,
  });
  const polled = storage.pickupWork({
    partition,
    repositoryIds: [TEAM_ENG_ID],
    label: "ready-for-hub",
    workIdOf,
  });
  const previewed = storage.pickupWorkStates({
    partition,
    items: ["iss-hold", "iss-lease", "iss-stop"].map((id) =>
      issueTarget(TEAM_ENG_ID, id),
    ),
    workIdOf,
  });
  expect(previewed.states.map(evidence)).toEqual(polled.issues.map(evidence));
  expect(
    polled.issues.map(({ workId, stopped, hold, attempt }) => [
      workId,
      stopped,
      hold !== undefined,
      attempt !== undefined,
    ]),
  ).toEqual([
    [held, false, true, false],
    [leased, false, false, true],
    [stopped, true, false, false],
  ]);
});

function setDatabasePath(hubConfigPath: string, databasePath: string) {
  const config = JSON.parse(readFileSync(hubConfigPath, "utf8"));
  writeFileSync(hubConfigPath, JSON.stringify({ ...config, databasePath }));
}

test("check preview applies Hub controls, offers, and attempts when live issues are newly labeled, reopened, or unsynced", async () => {
  world = startStandInWorld();
  files = writeTestWorkspace(world);
  const stTodo = DEFAULT_TEAM_STATES[1];
  if (!stTodo) throw new Error("missing default state");
  world.linear.issues = (
    [
      ["iss-newly-labeled", "ENG-10"],
      ["iss-reopened", "ENG-11"],
      ["iss-unsynced-lease", "ENG-12"],
      ["iss-unlabeled-offer", "ENG-14"],
      ["iss-fresh", "ENG-13"],
    ] as const
  ).map(([id, identifier]) => ({
    id,
    teamId: TEAM_ENG_ID,
    identifier,
    title: `Issue ${identifier}`,
    state: stTodo,
    assignee: null,
    labels: ["ready-for-hub"],
  }));

  using scratch = enrollmentScratch({ realTime: true });
  await using testHub = await openHub(scratch, INSTANCE, {
    repositories: [{ repositoryId: REPO_ID, repoId: REPO_NAME }],
    pickupLabels: ["ready-for-hub"],
  });
  const storage = testHub.hub as unknown as RecoveredHubStorage;
  const databasePath = join(scratch.directory, `${INSTANCE}.sqlite`);
  setDatabasePath(files.hubConfig, databasePath);

  const partition = trackerPartition(ORG_ID);
  expect(await storage.addPartition(partition)).toMatchObject({ ok: true });

  // Stored without the pickup label (Linear just added ready-for-hub).
  await recordIssue(
    storage,
    scratch,
    partition,
    "iss-newly-labeled",
    "ENG-10",
    {
      issueLabels: [],
    },
  );
  await recordIssue(
    storage,
    scratch,
    partition,
    "iss-unlabeled-offer",
    "ENG-14",
    { issueLabels: [] },
  );
  // Stored as closed (Linear just reopened it).
  await recordIssue(storage, scratch, partition, "iss-reopened", "ENG-11", {
    state: "Done",
    workflowState: "done",
    closedAtMs: scratch.clock.now(),
  });
  await drainSourceInvalidations(storage, partition, {
    nowMs: () => scratch.clock.now(),
  });

  // Enroll a host and record a claimable pending offer for ENG-14 (which lacks
  // the pickup label in Hub's stored snapshot, so pickupWork excludes it).
  const host = openHost(scratch, testHub);
  await host.join({
    ...request,
    scope: { repositories: [REPO_NAME], queues: ["default"] },
  });
  const enrolledHost = storage.enrollments()[0];
  if (!enrolledHost) throw new Error("missing enrolled host");
  const offeredWork = trackerIssueWork(
    ORG_ID,
    TEAM_ENG_ID,
    "iss-unlabeled-offer",
    { sourceInstanceId: "github.com", repositoryId: REPO_ID },
  );
  expect(
    await storage.offerWork({
      ...pickupTerms(offeredWork, enrolledHost, {
        offerId: "offer-unlabeled-1",
        watermark: 1,
        repo: REPO_NAME,
        number: "iss-unlabeled-offer",
        baseBranch: "main",
        baseSha: "1".repeat(40),
      }),
      lifetimeMs: 600_000,
    }),
  ).toEqual({ ok: true, changed: true });

  const stopped = `issue:${ORG_ID}:${TEAM_ENG_ID}:iss-newly-labeled`;
  const held = `issue:${ORG_ID}:${TEAM_ENG_ID}:iss-reopened`;
  const leased = `issue:${ORG_ID}:${TEAM_ENG_ID}:iss-unsynced-lease`;
  expect(
    await storage.recordWorkControl({
      requestId: "stop-newly-labeled",
      target: stopped,
      action: "stop",
      actor: "operator",
      revision: 1,
    }),
  ).toEqual({ ok: true, changed: true });
  expect(
    await storage.recordWorkControl({
      requestId: "hold-reopened",
      target: held,
      action: "hold",
      actor: "operator",
      revision: 1,
    }),
  ).toEqual({ ok: true, changed: true });

  const nowMs = scratch.clock.now();
  using db = new Database(databasePath, { readwrite: true, strict: true });
  db.run("PRAGMA busy_timeout=1000");
  const target = canonicalJson([
    partition,
    issueTarget(TEAM_ENG_ID, "iss-unsynced-lease"),
  ]);
  db.run(
    "INSERT INTO work_order (p,work_id,target,evidence_rev,evaluation,remaining,eligibility) VALUES ('work',?,?,1,1,1,'{}')",
    [leased, target],
  );
  db.run(
    "INSERT INTO attempt (p,work_id,attempt_no,host_id,boot,generation,lease_id,expires_ms,granted_ms) VALUES ('work',?,1,?,?,1,?,?,?)",
    [leased, "host-1", "boot-1", "lease-2", nowMs + 60_000, nowMs],
  );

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
    linearMatches: { identifier: string }[];
    linearExclusions: {
      identifier: string;
      reasons: { kind: string; detail: string }[];
    }[];
  };
  expect(report.linearMatches.map((m) => m.identifier)).toEqual(["ENG-13"]);
  const byKey = new Map(
    report.linearExclusions.map((item) => [item.identifier, item.reasons]),
  );
  expect(byKey.get("ENG-10")).toEqual([{ kind: "state", detail: "stopped" }]);
  expect(byKey.get("ENG-11")).toEqual([{ kind: "state", detail: "held" }]);
  expect(byKey.get("ENG-12")).toEqual([
    { kind: "state", detail: "active-lease" },
  ]);
  expect(byKey.get("ENG-14")).toEqual([
    { kind: "state", detail: "pending-offer" },
  ]);
});

test("check preview excludes live issues covered by an open pull-request takeover and keeps closed takeovers eligible", async () => {
  world = startStandInWorld();
  files = writeTestWorkspace(world);
  const stTodo = DEFAULT_TEAM_STATES[1];
  if (!stTodo) throw new Error("missing default state");
  world.linear.issues = (
    [
      ["iss-taken-synced", "ENG-20"],
      ["iss-taken-unsynced", "ENG-21"],
      ["iss-taken-closed", "ENG-22"],
    ] as const
  ).map(([id, identifier]) => ({
    id,
    teamId: TEAM_ENG_ID,
    identifier,
    title: `Issue ${identifier}`,
    state: stTodo,
    assignee: null,
    labels: ["ready-for-hub"],
  }));

  using scratch = enrollmentScratch({ realTime: true });
  await using testHub = await openHub(scratch, INSTANCE, {
    repositories: [{ repositoryId: REPO_ID, repoId: REPO_NAME }],
    pickupLabels: ["ready-for-hub"],
  });
  const storage = testHub.hub as unknown as RecoveredHubStorage;
  const databasePath = join(scratch.directory, `${INSTANCE}.sqlite`);
  setDatabasePath(files.hubConfig, databasePath);

  const rPartition = repoPartition("github.com", REPO_ID);
  const tPartition = trackerPartition(ORG_ID);
  expect(await storage.addPartition(rPartition)).toMatchObject({ ok: true });
  expect(await storage.addPartition(tPartition)).toMatchObject({ ok: true });

  await recordIssue(storage, scratch, tPartition, "iss-taken-synced", "ENG-20");
  await recordIssue(storage, scratch, tPartition, "iss-taken-closed", "ENG-22");
  await drainSourceInvalidations(storage, tPartition, {
    nowMs: () => scratch.clock.now(),
  });

  const nowMs = scratch.clock.now();
  using db = new Database(databasePath, { readwrite: true, strict: true });
  db.run("PRAGMA busy_timeout=1000");
  const queries = drizzle(db);
  recordTakeover(
    queries,
    { partition: rPartition, item: canonicalJson(["pull", 101]) },
    {
      repo: REPO_NAME.toLowerCase(),
      branch: "feat/eng-20",
      baseBranch: "main",
      issue: `issue:${ORG_ID}:${TEAM_ENG_ID}:iss-taken-synced`,
      actor: "operator",
    },
    nowMs,
  );
  recordTakeover(
    queries,
    { partition: rPartition, item: canonicalJson(["pull", 102]) },
    {
      repo: REPO_NAME.toLowerCase(),
      branch: "feat/eng-21",
      baseBranch: "main",
      issue: `issue:${ORG_ID}:${TEAM_ENG_ID}:iss-taken-unsynced`,
      actor: "operator",
    },
    nowMs,
  );
  recordTakeover(
    queries,
    { partition: rPartition, item: canonicalJson(["pull", 103]) },
    {
      repo: REPO_NAME.toLowerCase(),
      branch: "feat/eng-22",
      baseBranch: "main",
      issue: `issue:${ORG_ID}:${TEAM_ENG_ID}:iss-taken-closed`,
      actor: "operator",
    },
    nowMs,
  );
  // PR #103 was closed without merging, so ENG-22 is no longer covered.
  db.run(
    "INSERT INTO source_item (p,item,source_kind,source_state,repo,pr_number,family_revision,evidence_rev,presence) VALUES (?,?,?,?,?,103,'{}',1,'{}')",
    [rPartition, canonicalJson(["pull", 103]), "pull", "closed", REPO_ID],
  );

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
    linearMatches: { identifier: string }[];
    linearExclusions: {
      identifier: string;
      reasons: { kind: string; detail: string }[];
    }[];
  };
  expect(report.linearMatches.map((m) => m.identifier)).toEqual(["ENG-22"]);
  const byKey = new Map(
    report.linearExclusions.map((item) => [item.identifier, item.reasons]),
  );
  expect(byKey.get("ENG-20")).toEqual([
    { kind: "state", detail: "covered-by-takeover" },
  ]);
  expect(byKey.get("ENG-21")).toEqual([
    { kind: "state", detail: "covered-by-takeover" },
  ]);
});

test("check preview fails on corrupt or unreadable Hub stores and stays workspace-only when absent or empty", async () => {
  world = startStandInWorld();
  const workspace = writeTestWorkspace(world);
  files = workspace;
  const stTodo = DEFAULT_TEAM_STATES[1];
  if (!stTodo) throw new Error("missing default state");
  world.linear.issues = [
    {
      id: "iss-1",
      teamId: TEAM_ENG_ID,
      identifier: "ENG-1",
      title: "Issue 1",
      state: stTodo,
      assignee: null,
      labels: ["ready-for-hub"],
    },
  ];

  using scratch = enrollmentScratch({ realTime: true });
  const checkArgs = () => [
    workspace.hubConfig,
    "check",
    TEAM_ENG_KEY,
    REPO_NAME,
    "--publisher",
    workspace.publisherConfig,
    "--json",
  ];

  // Empty 0-byte database file is unprovisioned -> workspace-only success.
  const emptyPath = join(scratch.directory, "empty.sqlite");
  writeFileSync(emptyPath, "");
  setDatabasePath(files.hubConfig, emptyPath);
  const emptyRun = await runBindSourceCli(hub.main, world.url, checkArgs());
  expectSpawnExit(emptyRun, 0);
  expect(JSON.parse(emptyRun.stdout).linearMatches).toHaveLength(1);

  // Corrupt database file must fail loudly instead of silently falling back.
  const corruptPath = join(scratch.directory, "corrupt.sqlite");
  writeFileSync(corruptPath, "not a sqlite database");
  setDatabasePath(files.hubConfig, corruptPath);
  const corruptRun = await runBindSourceCli(hub.main, world.url, checkArgs());
  expectSpawnExit(corruptRun, 1);
  expect(corruptRun.stderr).toContain("databasePath:");

  // Unreadable database file (chmod 000) must fail loudly.
  const lockedFile = join(scratch.directory, "locked.sqlite");
  writeFileSync(lockedFile, "placeholder");
  chmodSync(lockedFile, 0o000);
  try {
    setDatabasePath(files.hubConfig, lockedFile);
    const lockedRun = await runBindSourceCli(hub.main, world.url, checkArgs());
    expectSpawnExit(lockedRun, 1);
    expect(lockedRun.stderr).toContain("databasePath:");
  } finally {
    chmodSync(lockedFile, 0o600);
  }

  // Unreadable parent directory (chmod 000) must also fail loudly (existsSync would swallow EACCES).
  const lockedDir = join(scratch.directory, "locked-dir");
  mkdirSync(lockedDir);
  const insideLockedDir = join(lockedDir, "hub.sqlite");
  chmodSync(lockedDir, 0o000);
  try {
    setDatabasePath(files.hubConfig, insideLockedDir);
    const dirRun = await runBindSourceCli(hub.main, world.url, checkArgs());
    expectSpawnExit(dirRun, 1);
    expect(dirRun.stderr).toContain("databasePath:");
  } finally {
    chmodSync(lockedDir, 0o700);
  }
});
