// Scope: the installed `bind-source check` preview reads recorded Hub stops,
// holds, and running attempts without writing to the Hub store, the binding
// registry, or Linear.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { issueTarget } from "../../packages/hub/src/intake/targets.ts";
import { drainSourceInvalidations } from "../../packages/hub/src/intake/drain.ts";
import {
  type RecoveredHubStorage,
  repoPartition,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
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
  openHub,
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
          state: "Todo",
          workflowState: "queued",
          closedAtMs: null,
          priority: null,
          assignee: null,
          issueLabels: ["ready-for-hub"],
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
});
