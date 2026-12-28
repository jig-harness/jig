// Scope: installed Hub `bind-source` command for Linear teams: binding by key
// or UUID, listing, read-only workspace check, removal, pre-write verification
// with the read key alone, `--dry-run`, idempotency, mid-flight SIGKILL
// atomicity, and safe errors that name settings and never leak credentials.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { isRefusal } from "../../packages/hub/src/core/source-bindings/refusals.ts";
import { createSourceBindings } from "../../packages/hub/src/core/source-bindings/service.ts";
import {
  buildInstalledHub,
  DEFAULT_TEAM_STATES,
  INSTANCE,
  LINEAR_OAUTH_KEY,
  LINEAR_READ_KEY,
  LINEAR_WRITE_KEY,
  ORG_ID,
  OTHER_ORG_ID,
  OTHER_REPO_NAME,
  OTHER_USER,
  REPO_ID,
  REPO_NAME,
  runBindSourceCli,
  type StandInWorld,
  spawnBindSourceCli,
  startStandInWorld,
  TEAM_ENG_ID,
  TEAM_ENG_KEY,
  TEAM_OPS_ID,
  type TestWorkspaceFiles,
  VIEWER,
  writeTestWorkspace,
} from "./hub-linear-bind-source-fixture.ts";
import { attested, LOCATION } from "./source-bindings/github-registry.ts";

const SECRETS = [LINEAR_READ_KEY, LINEAR_OAUTH_KEY, LINEAR_WRITE_KEY];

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

function expectNoSecrets(result: { stdout: string; stderr: string }) {
  const combined = `${result.stdout}\n${result.stderr}`;
  for (const secret of SECRETS) expect(combined).not.toContain(secret);
  expect(combined).not.toMatch(/lin_api_|lin_oauth_/);
}

const headOf = (w: StandInWorld) =>
  w.registry.repository.refs.get("refs/heads/main");

async function readTrackerBinding(w: StandInWorld, teamId: string) {
  const svc = createSourceBindings({
    store: w.registry.store({
      as: "reader",
      attestations: attested(w.registry),
    }),
    location: LOCATION,
    nowMs: w.registry.clock.nowMs,
  });
  const res = await svc.verify({
    kind: "tracker",
    trackerInstanceId: ORG_ID,
    trackerNamespace: teamId,
  });
  if (isRefusal(res)) throw new Error(res.reason);
  return res;
}

test("bind by team key and UUID, dry-run writes nothing, list, idempotent bind and remove", async () => {
  world = startStandInWorld({ emptyTracker: true });
  files = writeTestWorkspace(world);
  const initialHead = headOf(world);

  // 1. --dry-run checks everything with read key alone and writes nothing.
  const dry = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_KEY,
    REPO_NAME,
    "--publisher",
    files.publisherConfig,
    "--registry-token",
    files.registryWriteTokenFile,
    "--dry-run",
    "--json",
  ]);
  expectSpawnExit(dry, 0);
  expectNoSecrets(dry);
  expect(headOf(world)).toBe(initialHead);
  const dryJson = JSON.parse(dry.stdout);
  expect(dryJson.dryRun).toBe(true);
  expect(dryJson.action).toBe("activate");
  expect(dryJson.before.mode).toBe("unrecorded");
  expect(dryJson.team.id).toBe(TEAM_ENG_ID);
  expect(dryJson.team.key).toBe(TEAM_ENG_KEY);
  expect(dryJson.repository.name).toBe(REPO_NAME);
  expect(dryJson.states.claim.name).toBe("In Progress");
  expect(dryJson.states.settle.name).toBe("Done");

  // 2. Real bind by team key activates the tracker subject.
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
  expectNoSecrets(bound);
  const headAfterBind = headOf(world);
  expect(headAfterBind).not.toBe(initialHead);
  const verified = await readTrackerBinding(world, TEAM_ENG_ID);
  expect(verified.mode).toBe("managed");
  if (verified.mode === "managed")
    expect(verified.pinnedInstanceId).toBe(INSTANCE);
  expect(verified.authorityGeneration).toBe(1);

  // 3. Running bind a second time (this time by UUID) changes nothing.
  const again = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_ID,
    REPO_NAME,
    "--publisher",
    files.publisherConfig,
    "--registry-token",
    files.registryWriteTokenFile,
    "--drained",
    "--json",
  ]);
  expectSpawnExit(again, 0);
  expectNoSecrets(again);
  expect(headOf(world)).toBe(headAfterBind);
  expect(JSON.parse(again.stdout).action).toBe("unchanged");

  // 4. list shows the bound Linear team with key, UUID, repo mapping, and mode.
  const listed = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "list",
    "--json",
  ]);
  expectSpawnExit(listed, 0);
  expectNoSecrets(listed);
  const listJson = JSON.parse(listed.stdout);
  expect(listJson.linear).toEqual([
    expect.objectContaining({
      teamId: TEAM_ENG_ID,
      teamKey: TEAM_ENG_KEY,
      repository: REPO_NAME,
      repositoryId: REPO_ID,
      mode: "managed",
      pinnedInstanceId: INSTANCE,
      authorityGeneration: 1,
      boundToThisHub: true,
    }),
  ]);

  // 5. remove --dry-run writes nothing.
  const dryRemove = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "remove",
    TEAM_ENG_KEY,
    "--registry-token",
    files.registryWriteTokenFile,
    "--dry-run",
    "--json",
  ]);
  expectSpawnExit(dryRemove, 0);
  expectNoSecrets(dryRemove);
  expect(headOf(world)).toBe(headAfterBind);
  expect(JSON.parse(dryRemove.stdout).action).toBe("remove");

  // 6. Real remove moves to unmanaged at generation 2; second remove changes nothing.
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
  expectNoSecrets(removed);
  const headAfterRemove = headOf(world);
  expect(headAfterRemove).not.toBe(headAfterBind);
  const afterRemove = await readTrackerBinding(world, TEAM_ENG_ID);
  expect(afterRemove.mode).toBe("unmanaged");
  expect(afterRemove.authorityGeneration).toBe(2);

  const removedAgain = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "remove",
    TEAM_ENG_KEY,
    "--registry-token",
    files.registryWriteTokenFile,
    "--drained",
    "--json",
  ]);
  expectSpawnExit(removedAgain, 0);
  expectNoSecrets(removedAgain);
  expect(headOf(world)).toBe(headAfterRemove);
  expect(JSON.parse(removedAgain.stdout).action).toBe("unchanged");
});

test("SIGKILL before updateRefs leaves old binding; SIGKILL after leaves new binding", async () => {
  world = startStandInWorld();
  files = writeTestWorkspace(world);
  const initialHead = headOf(world);

  // Case A: kill right BEFORE updateRefs runs -> pre-write plan was already emitted and old binding stays intact.
  let child = spawnBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_KEY,
    REPO_NAME,
    "--registry-token",
    files.registryWriteTokenFile,
    "--drained",
    "--json",
  ]);
  world.onBeforeUpdateRefs = () => {
    child.kill("SIGKILL");
    return true;
  };
  const preKillStderr = await new Response(child.stderr).text();
  await child.exited;
  world.onBeforeUpdateRefs = undefined;
  expect(preKillStderr).toContain('"event":"bind-source.plan"');
  expect(headOf(world)).toBe(initialHead);
  expect((await readTrackerBinding(world, TEAM_ENG_ID)).mode).toBe("unmanaged");

  // Case B: kill right AFTER updateRefs lands -> new binding is intact.
  child = spawnBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_KEY,
    REPO_NAME,
    "--registry-token",
    files.registryWriteTokenFile,
    "--drained",
  ]);
  world.onAfterUpdateRefs = () => {
    child.kill("SIGKILL");
  };
  await child.exited;
  world.onAfterUpdateRefs = undefined;
  const headAfterKill = headOf(world);
  expect(headAfterKill).not.toBe(initialHead);
  const bindingAfterKill = await readTrackerBinding(world, TEAM_ENG_ID);
  expect(bindingAfterKill.mode).toBe("managed");
  if (bindingAfterKill.mode === "managed")
    expect(bindingAfterKill.pinnedInstanceId).toBe(INSTANCE);
  expect(bindingAfterKill.authorityGeneration).toBe(1);

  // Re-running after post-CAS kill sees the new binding and makes zero writes.
  const rerun = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_KEY,
    REPO_NAME,
    "--registry-token",
    files.registryWriteTokenFile,
    "--drained",
    "--json",
  ]);
  expectSpawnExit(rerun, 0);
  expect(headOf(world)).toBe(headAfterKill);
  expect(JSON.parse(rerun.stdout).action).toBe("unchanged");
});

test("pre-write errors name the setting to change and never leak keys", async () => {
  world = startStandInWorld();

  // 1. Organization mismatch names sources.linear.organizationId.
  files = writeTestWorkspace(world, { organizationId: OTHER_ORG_ID });
  const badOrg = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_KEY,
    REPO_NAME,
    "--dry-run",
  ]);
  expectSpawnExit(badOrg, 1);
  expect(badOrg.stderr).toContain("sources.linear.organizationId");
  expectNoSecrets(badOrg);
  files.cleanup();

  // 2. Unauthorized Linear read key names sources.linear.tokenFile, never prints the key.
  files = writeTestWorkspace(world, { linearToken: LINEAR_OAUTH_KEY });
  const badKey = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_KEY,
    REPO_NAME,
    "--dry-run",
  ]);
  expectSpawnExit(badKey, 1);
  expect(badKey.stderr).toContain("sources.linear.tokenFile");
  expectNoSecrets(badKey);
  files.cleanup();

  // 3. OAuth token (Bearer) works when Linear expects Bearer.
  world.linear.expectedAuth = `Bearer ${LINEAR_OAUTH_KEY}`;
  files = writeTestWorkspace(world, { linearToken: LINEAR_OAUTH_KEY });
  const oauthOk = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_KEY,
    REPO_NAME,
    "--dry-run",
  ]);
  expectSpawnExit(oauthOk, 0);
  expectNoSecrets(oauthOk);
  world.linear.expectedAuth = LINEAR_READ_KEY;
  files.cleanup();

  // 4. Unknown team names sources.linear.teamIds.
  files = writeTestWorkspace(world);
  const badTeam = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    "NOPE",
    REPO_NAME,
    "--dry-run",
  ]);
  expectSpawnExit(badTeam, 1);
  expect(badTeam.stderr).toContain("sources.linear.teamIds");
  expectNoSecrets(badTeam);

  // 5. Repository mapping mismatch names sources.linear.teamRepositories.
  const wrongRepo = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_KEY,
    OTHER_REPO_NAME,
    "--dry-run",
  ]);
  expectSpawnExit(wrongRepo, 1);
  expect(wrongRepo.stderr).toContain("sources.linear.teamRepositories");
  expectNoSecrets(wrongRepo);
  files.cleanup();

  // 6. Missing or closed claim.state names claim.state.
  files = writeTestWorkspace(world, {
    publisherTeam: {
      repository: REPO_NAME,
      claim: { state: "Done" },
      settleState: "Done",
    },
  });
  const closedClaim = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_KEY,
    REPO_NAME,
    "--publisher",
    files.publisherConfig,
    "--dry-run",
  ]);
  expectSpawnExit(closedClaim, 1);
  expect(closedClaim.stderr).toContain("claim.state");
  expectNoSecrets(closedClaim);
  files.cleanup();

  // 7. Ambiguous completed states without settleState names settleState.
  world.linear.teams[0]?.states.push({
    id: "st-shipped",
    name: "Shipped",
    type: "completed",
  });
  files = writeTestWorkspace(world, {
    publisherTeam: {
      repository: REPO_NAME,
      claim: { state: "In Progress" },
    },
  });
  const missingSettle = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_KEY,
    REPO_NAME,
    "--publisher",
    files.publisherConfig,
    "--dry-run",
  ]);
  expectSpawnExit(missingSettle, 1);
  expect(missingSettle.stderr).toContain("settleState");
  expectNoSecrets(missingSettle);
  const engTeam = world.linear.teams[0];
  if (engTeam) engTeam.states = [...DEFAULT_TEAM_STATES];
  files.cleanup();

  // 8. Unknown claim.assignee user ID names claim.assignee.
  files = writeTestWorkspace(world, {
    publisherTeam: {
      repository: REPO_NAME,
      claim: { state: "In Progress", assignee: "user-does-not-exist" },
      settleState: "Done",
    },
  });
  const badAssignee = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_KEY,
    REPO_NAME,
    "--publisher",
    files.publisherConfig,
    "--dry-run",
  ]);
  expectSpawnExit(badAssignee, 1);
  expect(badAssignee.stderr).toContain("claim.assignee");
  expectNoSecrets(badAssignee);
  files.cleanup();

  // 9. Read-only registry token refused on bind, names --registry-token / sources.registryTokenFile.
  files = writeTestWorkspace(world, { registryWriteToken: "reader" });
  const denied = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_KEY,
    REPO_NAME,
    "--registry-token",
    files.registryWriteTokenFile,
    "--drained",
  ]);
  expectSpawnExit(denied, 1);
  expect(denied.stderr).toMatch(/--registry-token|sources\.registryTokenFile/);
  expectNoSecrets(denied);
  files.cleanup();

  // 10. Missing --drained on write names --drained.
  files = writeTestWorkspace(world);
  const notDrained = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_KEY,
    REPO_NAME,
    "--registry-token",
    files.registryWriteTokenFile,
  ]);
  expectSpawnExit(notDrained, 1);
  expect(notDrained.stderr).toContain("--drained");
  expectNoSecrets(notDrained);
  files.cleanup();

  // 11. Malformed publisher.json claim/settleState values are refused (not silently ignored).
  files = writeTestWorkspace(world, {
    publisherTeam: {
      repository: REPO_NAME,
      claim: { state: 42 },
      settleState: "Done",
    },
  });
  const badClaimType = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_KEY,
    REPO_NAME,
    "--publisher",
    files.publisherConfig,
    "--dry-run",
  ]);
  expectSpawnExit(badClaimType, 1);
  expect(badClaimType.stderr).toContain("claim.state");
  files.cleanup();

  files = writeTestWorkspace(world, {
    publisherTeam: {
      repository: REPO_NAME,
      claim: {},
      settleState: "Done",
    },
  });
  const emptyClaim = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_KEY,
    REPO_NAME,
    "--publisher",
    files.publisherConfig,
    "--dry-run",
  ]);
  expectSpawnExit(emptyClaim, 1);
  expect(emptyClaim.stderr).toContain(".claim");
  files.cleanup();

  // 12. Truncated workspace team listing (> 10 pages) fails closed instead of using partial data.
  const originalTeams = world.linear.teams;
  world.linear.teams = Array.from({ length: 25 }, (_, i) => ({
    id:
      i === 0
        ? TEAM_ENG_ID
        : `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    key: i === 0 ? TEAM_ENG_KEY : `T${i}`,
    name: `Team ${i}`,
    states: [...DEFAULT_TEAM_STATES],
  }));
  files = writeTestWorkspace(world);
  const truncatedTeams = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_KEY,
    REPO_NAME,
    "--dry-run",
  ]);
  expectSpawnExit(truncatedTeams, 1);
  expect(truncatedTeams.stderr).toContain("more than 10 pages");
  world.linear.teams = originalTeams;
});

test("check help describes a live Linear read without opening the Hub configuration", async () => {
  world = startStandInWorld();
  const help = await runBindSourceCli(hub.main, world.url, [
    "missing-hub.json",
    "check",
    "--help",
  ]);
  expectSpawnExit(help, 0);
  expect(help.stdout).toContain("matches in Linear right now");
  expect(help.stdout).toContain("may offer fewer");
  expect(world.linear.requests).toEqual([]);
});

test("read-only check lists Linear matches, exclusions, and possible claim refusals", async () => {
  world = startStandInWorld();
  files = writeTestWorkspace(world);
  const initialHead = headOf(world);

  const [, stTodo, stProgress, stReview, stDone] = DEFAULT_TEAM_STATES;
  if (!stTodo || !stProgress || !stReview || !stDone)
    throw new Error("missing default states");

  world.linear.issues = [
    // Linear match: open, pickup label, unassigned, in ENG.
    {
      id: "iss-1",
      teamId: TEAM_ENG_ID,
      identifier: "ENG-1",
      title: "Ready unassigned issue",
      state: stTodo,
      assignee: null,
      labels: ["ready-for-hub"],
    },
    // Possible claim refusal (assignee): assigned to read-key viewer, but under claim.assignee "viewer" read-only check cannot confirm the write token's user.
    {
      id: "iss-2",
      teamId: TEAM_ENG_ID,
      identifier: "ENG-2",
      title: "Assigned to read viewer",
      state: stProgress,
      assignee: VIEWER,
      labels: ["ready-for-hub"],
    },
    // Excluded (label): missing pickup label.
    {
      id: "iss-3",
      teamId: TEAM_ENG_ID,
      identifier: "ENG-3",
      title: "Unlabeled issue",
      state: stTodo,
      assignee: null,
      labels: ["bug"],
    },
    // Excluded (label): carries jig:hold.
    {
      id: "iss-4",
      teamId: TEAM_ENG_ID,
      identifier: "ENG-4",
      title: "Held issue",
      state: stTodo,
      assignee: null,
      labels: ["ready-for-hub", "jig:hold"],
    },
    // Excluded (state): closed (completed).
    {
      id: "iss-5",
      teamId: TEAM_ENG_ID,
      identifier: "ENG-5",
      title: "Completed issue",
      state: stDone,
      assignee: null,
      labels: ["ready-for-hub"],
    },
    // Possible claim refusal (state): already in another started state (In Review != In Progress).
    {
      id: "iss-6",
      teamId: TEAM_ENG_ID,
      identifier: "ENG-6",
      title: "In review issue",
      state: stReview,
      assignee: null,
      labels: ["ready-for-hub"],
    },
    // Possible claim refusal (assignee): assigned to Alice instead of unassigned or viewer.
    {
      id: "iss-7",
      teamId: TEAM_ENG_ID,
      identifier: "ENG-7",
      title: "Assigned to Alice",
      state: stTodo,
      assignee: OTHER_USER,
      labels: ["ready-for-hub"],
    },
    // Excluded (team): carries pickup label in OPS (not checked/configured team ENG).
    {
      id: "iss-8",
      teamId: TEAM_OPS_ID,
      identifier: "OPS-8",
      title: "Wrong team issue",
      state: stTodo,
      assignee: null,
      labels: ["ready-for-hub"],
    },
    // Excluded (blocked): open blocker.
    {
      id: "iss-9",
      teamId: TEAM_ENG_ID,
      identifier: "ENG-9",
      title: "Blocked issue",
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
  ];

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
  expectNoSecrets(checked);
  // Completely read-only: registry unchanged, zero Linear mutations.
  expect(headOf(world)).toBe(initialHead);
  expect(world.linear.mutations).toBe(0);

  const report = JSON.parse(checked.stdout);
  expect(report.team.id).toBe(TEAM_ENG_ID);
  expect(report.publisherChecked).toBe(true);
  expect(report.binding.team.mode).toBe("unmanaged");
  expect(report).not.toHaveProperty("offered");
  expect(report).not.toHaveProperty("notOffered");
  expect(report.hubOfferLimitations).toContain("may offer fewer");
  expect(
    report.linearMatches
      .map((i: { identifier: string }) => i.identifier)
      .sort(),
  ).toEqual(["ENG-1", "ENG-2", "ENG-6", "ENG-7"]);

  const matchByKey = new Map<
    string,
    { claimRefusals?: { kind: string; detail: string }[] }
  >(
    report.linearMatches.map(
      (i: {
        identifier: string;
        claimRefusals?: { kind: string; detail: string }[];
      }) => [i.identifier, i],
    ),
  );
  expect(matchByKey.get("ENG-1")?.claimRefusals).toEqual([]);
  expect(matchByKey.get("ENG-2")?.claimRefusals?.map((r) => r.kind)).toContain(
    "assignee",
  );
  expect(matchByKey.get("ENG-6")?.claimRefusals?.map((r) => r.kind)).toContain(
    "state",
  );
  expect(matchByKey.get("ENG-7")?.claimRefusals?.map((r) => r.kind)).toContain(
    "assignee",
  );

  const byKey = new Map<
    string,
    { reasons: { kind: string; detail: string }[] }
  >(
    report.linearExclusions.map(
      (i: {
        identifier: string;
        reasons: { kind: string; detail: string }[];
      }) => [i.identifier, i],
    ),
  );
  expect(byKey.get("ENG-3")?.reasons.map((r) => r.kind)).toContain("label");
  expect(byKey.get("ENG-4")?.reasons.map((r) => r.kind)).toContain("label");
  expect(byKey.get("ENG-5")?.reasons.map((r) => r.kind)).toContain("state");
  expect(byKey.get("OPS-8")?.reasons.map((r) => r.kind)).toContain("team");
  expect(byKey.get("ENG-9")?.reasons.map((r) => r.kind)).toContain("blocked");

  // Human-readable output also succeeds and prints Linear matches and exclusions.
  const human = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "check",
    TEAM_ENG_KEY,
    REPO_NAME,
    "--publisher",
    files.publisherConfig,
  ]);
  expectSpawnExit(human, 0);
  expectNoSecrets(human);
  expect(human.stdout).toContain("Matches in Linear (4)");
  expect(human.stdout).toContain("Excluded by Linear checks (5)");
  expect(human.stdout).toContain(
    "stops, holds, running work, limits, and host readiness",
  );
  expect(human.stdout).not.toContain("Would be offered");
  expect(human.stdout).toContain("ENG-1");
  expect(human.stdout).toContain("OPS-8");
  expect(human.stdout).toContain("assignee");
  // Human-readable output also warns when results hit the page cap (> 125 issues) or --publisher is omitted.
  world.linear.issues = Array.from({ length: 130 }, (_, i) => ({
    id: `iss-bulk-${i}`,
    teamId: TEAM_ENG_ID,
    identifier: `ENG-${100 + i}`,
    title: `Bulk issue ${i}`,
    state: stTodo,
    assignee: null,
    labels: ["ready-for-hub"],
  }));
  const truncHuman = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "check",
    TEAM_ENG_KEY,
    REPO_NAME,
  ]);
  expectSpawnExit(truncHuman, 0);
  expect(truncHuman.stdout).toContain("publisher.json was not checked");
  expect(truncHuman.stdout).toContain("hit the page limit");
});

test("another Hub holding the binding, renewed/expired registry tokens, insecure Linear token permissions, and check edge cases", async () => {
  world = startStandInWorld();
  const initialHead = headOf(world);

  // 1. Insecure 0644 mode on sources.linear.tokenFile is refused, naming sources.linear.tokenFile.
  files = writeTestWorkspace(world, { linearTokenMode: 0o644 });
  const insecure = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "check",
    "--json",
  ]);
  expectSpawnExit(insecure, 1);
  expect(insecure.stderr).toContain("sources.linear.tokenFile");
  expectNoSecrets(insecure);
  files.cleanup();

  // 2. Expired two-line registry token is refused; valid renewed two-line registry token succeeds.
  const pastIso = "2020-01-01T00:00:00.000Z";
  const futureIso = Temporal.Now.instant().add({ hours: 1 }).toString();
  files = writeTestWorkspace(world, {
    registryWriteToken: `writer\n${pastIso}`,
  });
  const expired = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_KEY,
    REPO_NAME,
    "--registry-token",
    files.registryWriteTokenFile,
    "--drained",
  ]);
  expectSpawnExit(expired, 1);
  expect(expired.stderr).toContain("--registry-token");
  expect(headOf(world)).toBe(initialHead);
  expectNoSecrets(expired);
  files.cleanup();

  files = writeTestWorkspace(world, {
    registryWriteToken: `writer\n${futureIso}`,
  });
  const renewed = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_KEY,
    REPO_NAME,
    "--registry-token",
    files.registryWriteTokenFile,
    "--drained",
  ]);
  expectSpawnExit(renewed, 0);
  expect(renewed.stdout).toContain("Plan: bind Linear team ENG");
  expect(renewed.stdout).toContain("Confirmed:");
  expectNoSecrets(renewed);
  files.cleanup();

  // 3. Another Hub cannot overwrite or remove this Hub's binding; error names instanceId.
  const headHeld = headOf(world);
  files = writeTestWorkspace(world, { instanceId: "other-hub-instance" });
  const stealBind = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "bind",
    TEAM_ENG_KEY,
    REPO_NAME,
    "--registry-token",
    files.registryWriteTokenFile,
    "--drained",
  ]);
  expectSpawnExit(stealBind, 1);
  expect(stealBind.stderr).toContain("instanceId");
  expect(headOf(world)).toBe(headHeld);

  const stealRemove = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "remove",
    TEAM_ENG_KEY,
    "--registry-token",
    files.registryWriteTokenFile,
    "--drained",
  ]);
  expectSpawnExit(stealRemove, 1);
  expect(stealRemove.stderr).toContain("instanceId");
  expect(headOf(world)).toBe(headHeld);
  files.cleanup();

  // 4. check with no team arg (auto-selects sole team), closed blocker permits a Linear match, trashed is excluded (state), and --claim-assignee user ID works.
  const [, stTodo] = DEFAULT_TEAM_STATES;
  if (!stTodo) throw new Error("missing default state");
  world.linear.issues = [
    {
      id: "iss-closed-blocker",
      teamId: TEAM_ENG_ID,
      identifier: "ENG-10",
      title: "Closed blocker allows pickup",
      state: stTodo,
      assignee: OTHER_USER,
      labels: ["ready-for-hub"],
      inverseRelations: [
        {
          type: "blocks",
          issue: {
            id: "iss-done",
            identifier: "ENG-0",
            state: { type: "completed" },
          },
        },
      ],
    },
    {
      id: "iss-trashed",
      teamId: TEAM_ENG_ID,
      identifier: "ENG-11",
      title: "Trashed issue",
      trashed: true,
      state: stTodo,
      assignee: null,
      labels: ["ready-for-hub"],
    },
  ];
  files = writeTestWorkspace(world);
  const autoChecked = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "check",
    "--claim-assignee",
    OTHER_USER.id,
    "--json",
  ]);
  expectSpawnExit(autoChecked, 0);
  expectNoSecrets(autoChecked);
  const parsed = JSON.parse(autoChecked.stdout);
  expect(parsed.binding.team.boundToThisHub).toBe(true);
  expect(
    parsed.linearMatches.map((i: { identifier: string }) => i.identifier),
  ).toEqual(["ENG-10"]);
  expect(parsed.linearExclusions[0].identifier).toBe("ENG-11");
  expect(
    parsed.linearExclusions[0].reasons.map((r: { kind: string }) => r.kind),
  ).toContain("state");
  files.cleanup();

  // 5. check without pickupLabel configured reports label exclusion on open issues.
  files = writeTestWorkspace(world, { pickupLabel: null });
  const noLabel = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    "check",
    "--json",
  ]);
  expectSpawnExit(noLabel, 0);
  const noLabelJson = JSON.parse(noLabel.stdout);
  expect(noLabelJson.linearMatches).toEqual([]);
  expect(
    noLabelJson.linearExclusions.find(
      (i: { identifier: string }) => i.identifier === "ENG-10",
    )?.reasons,
  ).toEqual([
    expect.objectContaining({
      kind: "label",
    }),
  ]);
});
