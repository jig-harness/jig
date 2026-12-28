// Scope: what a Linear follow-up files for the work a merge left for later,
// links in its comment, and does when filing is refused or the host is killed.
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { marksOf } from "../../packages/dispatcher/src/publisher/marks.ts";
import { publisherDirectory } from "../../packages/dispatcher/src/publisher/publications.ts";
import {
  HOST_PACKAGE,
  openE2eWorld,
  runChildHost,
} from "./hub-linear-e2e-world.ts";
import {
  makeLinearIssue,
  ORG_A,
  REPO,
  REPO_ID,
  seedLinearPickup,
  TEAM_A,
} from "./hub-linear-e2e-fixture.ts";

type World = Awaited<ReturnType<typeof openE2eWorld>>;

async function mergedPull(world: World, draftBody = "Fixes the issue.") {
  const issue = seedLinearPickup(world.linear.issues);
  await world.offerPickup("lin-42");
  const common = {
    configFile: world.hostConfigFile,
    hostPackage: HOST_PACKAGE,
  };
  const pickup = await runChildHost({
    ...common,
    mode: "pickup",
    patchFile: world.patchFile,
    draftBody,
  });
  expectSpawnExit(pickup, 0, "pickup child");
  const [pull] = world.forge.pulls;
  if (!pull) throw new Error("No pull request was opened");
  const mergeSha = world.tracker.merge(pull.number, "squash");
  await world.recordMergedPr(pull.number);
  await world.offerFollowup(pull.number);
  return { issue, pull, mergeSha, common };
}

function followupSummary(world: World, prNumber: number) {
  using db = new Database(world.hub.config.databasePath, { readonly: true });
  const row = db
    .query(
      `SELECT json_extract(proposal,'$.followupSummary') AS summary
        FROM attempt WHERE p='work' AND work_id=?
        ORDER BY attempt_no DESC LIMIT 1`,
    )
    .get(`pull:github.com:${REPO_ID}:${prNumber}`) as {
    summary: string | null;
  };
  return row.summary;
}

/** Run `change` once the follow-up is prepared, right before its first write
 * looks for a filed issue. Preparing reads the filed issues twice. */
function onceAfterPreparation(world: World, change: () => void) {
  let reads = 0;
  world.linear.answerEarly((query) => {
    if (query.includes("JigHostLinearFiled")) {
      reads += 1;
      if (reads === 3) change();
    }
    return undefined;
  });
  return () => reads;
}

test("a Linear follow-up files one related issue without pickup labels and links it in the comment", async () => {
  await using world = await openE2eWorld(false);
  const { issue, pull, common } = await mergedPull(world);
  const followup = await runChildHost({
    ...common,
    mode: "followup",
    followupComment: "Merged retry queue fix.",
  });
  expectSpawnExit(followup, 0, "followup child");
  expect(world.linear.mutations.createIssues).toBe(1);
  expect(world.linear.mutations.relationCreates).toBe(1);
  const filed = [...world.linear.issues.values()].find(
    (one) => one.title === "Deferred item",
  );
  expect(filed).toMatchObject({
    teamId: TEAM_A,
    assignee: null,
    labels: [],
    state: { type: expect.stringMatching(/^(triage|backlog)$/) },
  });
  expect(issue.relations).toContainEqual(
    expect.objectContaining({ type: "related", issueId: filed?.id }),
  );
  expect(issue.state.name).toBe("Done");
  const comment = issue.comments.at(-1)?.body ?? "";
  expect(comment).toContain(
    `${world.forge.server}/${REPO}/pull/${pull.number}`,
  );
  expect(comment).toContain(filed?.url ?? "");
  expect(comment).not.toContain("not filed as an issue");
}, 60_000);

test("a hosted Linear follow-up binds and publishes settlement for a Refs-only pull request while refusing an unrelated transition", async () => {
  await using world = await openE2eWorld(false);
  const unrelated = makeLinearIssue("lin-99", { identifier: "ENG-99" });
  world.linear.issues.set(unrelated.id, unrelated);
  world.tracker.pullText = "Refs ENG-42, ENG-99";
  const { issue, pull, common } = await mergedPull(world);
  expect(issue.state.name).toBe("In Progress");
  const snapshotOut = join(world.dir, "followup-snapshot.json");
  const followup = await runChildHost({
    ...common,
    mode: "followup",
    snapshotOut,
    followupExtraUpdates: [
      {
        sourceInstanceId: ORG_A,
        itemId: unrelated.id,
        action: "state-transition",
        state: "closed",
      },
    ],
  });
  expectSpawnExit(followup, 0, "followup child");
  const evidence = JSON.parse(readFileSync(snapshotOut, "utf8")) as {
    pr?: { body?: string };
    tracker?: { itemId?: string; issueKey?: string };
  };
  expect(evidence.pr?.body).toBe("Refs ENG-42, ENG-99");
  expect(evidence.tracker).toMatchObject({
    itemId: "lin-42",
    issueKey: "ENG-42",
  });
  expect(world.linear.mutations.settleStateUpdates).toBe(1);
  expect(issue.state.name).toBe("Done");
  expect(unrelated.state.name).toBe("Todo");
  expect(followupSummary(world, pull.number)).toContain(
    "only the issue of the merge is written to",
  );
  // Once settled, the Hub offers no second follow-up for the merged pull request.
  expect(world.storage.followupsToOffer("github.com", REPO_ID)).toEqual([]);
}, 60_000);

test("a hosted Linear follow-up binds and publishes settlement for a pull request with no issue link", async () => {
  await using world = await openE2eWorld(false);
  world.tracker.pullText = "Delivered the retry queue fix.";
  const { issue, common } = await mergedPull(world);
  expect(issue.state.name).toBe("In Progress");
  const snapshotOut = join(world.dir, "followup-snapshot.json");
  const followup = await runChildHost({
    ...common,
    mode: "followup",
    snapshotOut,
  });
  expectSpawnExit(followup, 0, "followup child");
  const evidence = JSON.parse(readFileSync(snapshotOut, "utf8")) as {
    pr?: { body?: string };
    tracker?: { itemId?: string; issueKey?: string };
  };
  expect(evidence.pr?.body).toBe("Delivered the retry queue fix.");
  expect(evidence.tracker).toMatchObject({
    itemId: "lin-42",
    issueKey: "ENG-42",
  });
  expect(world.linear.mutations.settleStateUpdates).toBe(1);
  expect(issue.state.name).toBe("Done");
}, 60_000);

test("a hosted Linear follow-up publisher maps closed to the configured settlement state", async () => {
  await using world = await openE2eWorld(false);
  const publisher = join(world.stateDir, "publisher.json");
  const settings = JSON.parse(readFileSync(publisher, "utf8")) as {
    linear: Record<string, { teams: Record<string, { settleState: string }> }>;
  };
  const team = settings.linear[ORG_A]?.teams[TEAM_A];
  if (!team) throw new Error("No Linear team settings");
  team.settleState = "Canceled";
  writeFileSync(publisher, JSON.stringify(settings));
  world.tracker.pullText = "Refs ENG-42";
  const { issue, common } = await mergedPull(world);
  const followup = await runChildHost({ ...common, mode: "followup" });
  expectSpawnExit(followup, 0, "followup child");
  expect(issue.state.name).toBe("Canceled");
}, 60_000);

test("a hosted Linear follow-up publisher keeps the issue open on an explicit Part of link", async () => {
  await using world = await openE2eWorld(false);
  world.tracker.pullText = "Refs ENG-42\n\nPart of ENG-42";
  const { issue, pull, common } = await mergedPull(world);
  const followup = await runChildHost({
    ...common,
    mode: "followup",
    followupComment: "The pull request is only part of this issue.",
  });
  expectSpawnExit(followup, 0, "followup child");
  expect(world.linear.mutations.settleStateUpdates).toBe(0);
  expect(issue.state.name).toBe("In Progress");
  const summary = followupSummary(world, pull.number);
  expect(summary).toContain("only part of ENG-42");
}, 60_000);

test("a hosted Linear follow-up publisher leaves the issue open and records the reason when tracker is skipped", async () => {
  await using world = await openE2eWorld(false);
  world.tracker.pullText = "Refs ENG-42";
  const { issue, pull, common } = await mergedPull(world);
  const reason = "Acceptance criterion 2 is not met: retries still repeat.";
  const followup = await runChildHost({
    ...common,
    mode: "followup",
    followupComment: reason,
    followupSummary: reason,
    followupStatus: "skipped",
    followupTransition: false,
  });
  expectSpawnExit(followup, 0, "followup child");
  expect(world.linear.mutations.settleStateUpdates).toBe(0);
  expect(issue.state.name).toBe("In Progress");
  expect(issue.comments.at(-1)?.body).toContain(reason);
  const summary = followupSummary(world, pull.number);
  expect(summary).toContain('did not settle "tracker": skipped');
}, 60_000);

test("a host killed between the filed issue and its comment files no second issue on recovery", async () => {
  await using world = await openE2eWorld(false);
  const { issue, common } = await mergedPull(world);
  let pid: number | undefined;
  let killed = false;
  world.linear.setOnAfterFollowupFile(() => {
    if (killed || pid === undefined) return;
    killed = true;
    process.kill(pid, "SIGKILL");
  });
  const first = await runChildHost(
    { ...common, mode: "followup", followupComment: "Merged." },
    { onSpawn: (child) => (pid = child.pid) },
  );
  expect(killed).toBe(true);
  expect(first.killed).toBe(true);
  world.linear.setOnAfterFollowupFile(undefined);
  expect(world.linear.mutations.createIssues).toBe(1);
  const resumed = await runChildHost({ ...common, mode: "recover" });
  expectSpawnExit(resumed, 0, "followup recovery");
  expect(world.linear.mutations.createIssues).toBe(1);
  expect(world.linear.mutations.relationCreates).toBe(1);
  expect(world.linear.mutations.commentCreates).toBe(1);
  expect(world.linear.mutations.settleStateUpdates).toBe(1);
  const filed = [...world.linear.issues.values()].find(
    (one) => one.title === "Deferred item",
  );
  expect(filed).toBeDefined();
  expect(issue.comments.at(-1)?.body).toContain(filed?.url ?? "");
  expect(issue.state.name).toBe("Done");
}, 60_000);

test("a refused Linear filing leaves the comment listing what was left and the result says why", async () => {
  await using world = await openE2eWorld(false);
  const { issue, pull, common } = await mergedPull(world);
  world.linear.answerEarly((query) =>
    query.includes("issueCreate")
      ? Response.json({
          data: { issueCreate: { success: false, issue: null } },
        })
      : undefined,
  );
  const followup = await runChildHost({
    ...common,
    mode: "followup",
    followupComment: "Merged retry queue fix.",
  });
  expectSpawnExit(followup, 0, "followup child");
  expect(world.linear.mutations.createIssues).toBe(0);
  expect(world.linear.mutations.commentCreates).toBe(1);
  expect(world.linear.mutations.settleStateUpdates).toBe(1);
  const comment = issue.comments.at(-1)?.body ?? "";
  expect(comment).toContain("Left for later, and not filed as an issue:");
  expect(comment).toContain("### Deferred item");
  expect(comment).not.toContain("filed as [");
  const summary = followupSummary(world, pull.number);
  expect(summary).toContain("Left out: create-followup");
  expect(summary).toContain("was not filed");
  expect(summary).toContain("Linear answered 400");
}, 60_000);

async function waitForEscalated(
  world: World,
  finished: Promise<unknown>,
  timeoutMs = 15_000,
): Promise<string> {
  const deadline = performance.now() + timeoutMs;
  let ended = false;
  void finished.then(() => {
    ended = true;
  });
  while (performance.now() < deadline) {
    const [reservationId] = world.hub.hub.escalatedEffects();
    if (reservationId) return reservationId;
    if (ended)
      throw new Error(
        "Host finished without escalating the incomplete Linear filing",
      );
    await Bun.sleep(25);
  }
  throw new Error("Timed out waiting for escalated Linear filing effect");
}

async function resolveEscalatedAbsent(world: World, reservationId: string) {
  const described = world.hub.hub.describedEffect(reservationId);
  if (!described) throw new Error(`Unknown reservation ${reservationId}`);
  const result = await world.hub.hub.resolveEffect({
    reservationId,
    invocationId: described.invocationId,
    operatorId: "operator",
    externalCheckSummary: "Linear shows the issue without its relation.",
    senderExclusionProof: "The previous host attempt stopped.",
    destinationExclusionProof: "No relation exists on Linear.",
    decision: "absent",
  });
  expect(result.ok).toBe(true);
}

test("a host killed after issueCreate reconciles the missing relation without filing a second issue", async () => {
  await using world = await openE2eWorld(false);
  const { issue, common } = await mergedPull(world);
  let pid: number | undefined;
  let killed = false;
  world.linear.setOnAfterIssueCreate(() => {
    if (killed || pid === undefined) return;
    killed = true;
    process.kill(pid, "SIGKILL");
  });
  const first = await runChildHost(
    { ...common, mode: "followup", followupComment: "Merged." },
    { onSpawn: (child) => (pid = child.pid) },
  );
  expect(killed).toBe(true);
  expect(first.killed).toBe(true);
  world.linear.setOnAfterIssueCreate(undefined);
  expect(world.linear.mutations.createIssues).toBe(1);
  expect(world.linear.mutations.relationCreates).toBe(0);
  expect(issue.relations).toEqual([]);

  let child: Bun.Subprocess | undefined;
  const resumed = runChildHost(
    { ...common, mode: "recover", maxSleepMs: 25 },
    { onSpawn: (proc) => (child = proc) },
  );
  try {
    const reservationId = await waitForEscalated(world, resumed);
    expect(world.linear.mutations.commentCreates).toBe(0);
    expect(issue.relations).toEqual([]);

    await resolveEscalatedAbsent(world, reservationId);
    const outcome = await resumed;
    expectSpawnExit(
      outcome,
      0,
      "followup recovery after relation reconciliation",
    );
  } catch (error) {
    child?.kill("SIGKILL");
    await resumed.catch(() => undefined);
    throw error;
  }
  expect(world.linear.mutations.createIssues).toBe(1);
  expect(world.linear.mutations.relationCreates).toBe(1);
  expect(world.linear.mutations.commentCreates).toBe(1);
  expect(world.linear.mutations.settleStateUpdates).toBe(1);
  const filed = [...world.linear.issues.values()].find(
    (one) => one.title === "Deferred item",
  );
  expect(filed).toBeDefined();
  expect(issue.relations).toContainEqual(
    expect.objectContaining({ type: "related", issueId: filed?.id }),
  );
  expect(issue.comments.at(-1)?.body).toContain(filed?.url ?? "");
  expect(issue.state.name).toBe("Done");
}, 60_000);

test("a refused Linear relation creation is not treated as applied and reconciles on retry", async () => {
  await using world = await openE2eWorld(false);
  const { issue, common } = await mergedPull(world);
  world.linear.answerEarly((query) =>
    query.includes("issueRelationCreate")
      ? Response.json({ data: { issueRelationCreate: { success: false } } })
      : undefined,
  );
  let child: Bun.Subprocess | undefined;
  const running = runChildHost(
    {
      ...common,
      mode: "followup",
      followupComment: "Merged.",
      maxSleepMs: 25,
    },
    { onSpawn: (proc) => (child = proc) },
  );
  try {
    const reservationId = await waitForEscalated(world, running);
    expect(world.linear.mutations.createIssues).toBe(1);
    expect(world.linear.mutations.relationCreates).toBe(0);
    expect(world.linear.mutations.commentCreates).toBe(0);
    expect(issue.relations).toEqual([]);

    world.linear.answerEarly(undefined);
    await resolveEscalatedAbsent(world, reservationId);
    const outcome = await running;
    expectSpawnExit(outcome, 0, "followup after relation retry");
  } catch (error) {
    child?.kill("SIGKILL");
    await running.catch(() => undefined);
    throw error;
  }
  expect(world.linear.mutations.createIssues).toBe(1);
  expect(world.linear.mutations.relationCreates).toBe(1);
  const filed = [...world.linear.issues.values()].find(
    (one) => one.title === "Deferred item",
  );
  expect(issue.relations).toContainEqual(
    expect.objectContaining({ type: "related", issueId: filed?.id }),
  );
  expect(issue.comments.at(-1)?.body).toContain(filed?.url ?? "");
  expect(issue.state.name).toBe("Done");
}, 60_000);

test("a lost response after Linear relation creation still settles and links the filed issue", async () => {
  await using world = await openE2eWorld(false);
  const { issue, common } = await mergedPull(world);
  let dropped = false;
  world.linear.setAfterRelationResponse(() => {
    if (dropped) return undefined;
    dropped = true;
    return Response.json({ errors: [{ message: "lost" }] }, { status: 500 });
  });
  const outcome = await runChildHost({
    ...common,
    mode: "followup",
    followupComment: "Merged.",
  });
  expectSpawnExit(outcome, 0, "followup with lost relation reply");
  expect(dropped).toBe(true);
  expect(world.linear.mutations.createIssues).toBe(1);
  expect(world.linear.mutations.relationCreates).toBe(1);
  const filed = [...world.linear.issues.values()].find(
    (one) => one.title === "Deferred item",
  );
  expect(filed).toBeDefined();
  expect(issue.comments.at(-1)?.body).toContain(filed?.url ?? "");
  expect(issue.comments.at(-1)?.body).not.toContain("not filed as an issue");
  expect(issue.state.name).toBe("Done");
}, 60_000);

test("a Linear follow-up retry preserves newly discovered deferrals when a prior issue already exists", async () => {
  await using world = await openE2eWorld(false);
  const { issue, pull, mergeSha, common } = await mergedPull(world);
  const marks = marksOf(
    publisherDirectory(world.stateDir),
    REPO,
    pull.number,
    mergeSha,
  );
  const prior = makeLinearIssue("lin-900", {
    identifier: "ENG-900",
    title: "Earlier deferral",
    description: `Earlier work.\n\n${marks.filed("Earlier deferral")}`,
    inverseRelations: [
      {
        type: "related",
        issueId: issue.id,
        identifier: issue.identifier,
        title: issue.title,
        url: issue.url,
        teamId: TEAM_A,
      },
    ],
  });
  world.linear.issues.set(prior.id, prior);
  const outcome = await runChildHost({
    ...common,
    mode: "followup",
    followupComment: "Merged retry.",
  });
  expectSpawnExit(outcome, 0, "followup retry with prior Linear filing");
  expect(world.linear.mutations.createIssues).toBe(0);
  expect(world.linear.mutations.commentCreates).toBe(1);
  const comment = issue.comments.at(-1)?.body ?? "";
  expect(comment).toContain("Left for later, and not filed as an issue:");
  expect(comment).toContain("### Deferred item\n\nLeft for later.");
  expect(comment).not.toContain(prior.url);
  expect(issue.state.name).toBe("Done");
}, 60_000);

test("somebody else's Linear issue with the merge's mark keeps nothing from being filed", async () => {
  await using world = await openE2eWorld(false);
  const { issue, pull, mergeSha, common } = await mergedPull(world);
  const marks = marksOf(
    publisherDirectory(world.stateDir),
    REPO,
    pull.number,
    mergeSha,
  );
  const theirs = makeLinearIssue("lin-900", {
    title: "Deferred item",
    description: `Mine.\n\n${marks.filed("Deferred item")}`,
    creatorId: "somebody",
    inverseRelations: [
      {
        type: "related",
        issueId: issue.id,
        identifier: issue.identifier,
        title: issue.title,
        url: issue.url,
        teamId: TEAM_A,
      },
    ],
  });
  world.linear.issues.set(theirs.id, theirs);
  const outcome = await runChildHost({
    ...common,
    mode: "followup",
    followupComment: "Merged.",
  });
  expectSpawnExit(outcome, 0, "followup beside somebody else's marked issue");
  expect(world.linear.mutations.createIssues).toBe(1);
  expect(issue.comments.at(-1)?.body).not.toContain(theirs.url);
}, 60_000);

test("a changed-title follow-up recovers an unrelated earlier filing without creating a second issue", async () => {
  await using world = await openE2eWorld(false);
  const { issue, pull, mergeSha, common } = await mergedPull(world);
  const marks = marksOf(
    publisherDirectory(world.stateDir),
    REPO,
    pull.number,
    mergeSha,
  );
  const prior = makeLinearIssue("lin-900", {
    identifier: "ENG-900",
    title: "Earlier deferral",
    description: `Earlier work.\n\n${marks.filed("Earlier deferral")}`,
    relations: [],
    inverseRelations: [],
  });
  world.linear.issues.set(prior.id, prior);
  const outcome = await runChildHost({
    ...common,
    mode: "followup",
    followupComment: "Merged retry.",
  });
  expectSpawnExit(outcome, 0, "followup retry with unrelated prior filing");
  expect(world.linear.mutations.createIssues).toBe(0);
  expect(world.linear.mutations.relationCreates).toBe(1);
  expect(issue.relations).toContainEqual(
    expect.objectContaining({ type: "related", issueId: prior.id }),
  );
  expect(world.linear.mutations.commentCreates).toBe(1);
  const comment = issue.comments.at(-1)?.body ?? "";
  expect(comment).toContain("Left for later, and not filed as an issue:");
  expect(comment).toContain("### Deferred item\n\nLeft for later.");
  expect(comment).not.toContain(prior.url);
  expect(issue.state.name).toBe("Done");
}, 60_000);

test("a host killed between filing and commenting recovers when Linear strips description HTML", async () => {
  await using world = await openE2eWorld(false);
  world.linear.dropHiddenText();
  const { issue, common } = await mergedPull(world);
  let pid: number | undefined;
  let killed = false;
  world.linear.setOnAfterFollowupFile(() => {
    if (killed || pid === undefined) return;
    killed = true;
    process.kill(pid, "SIGKILL");
  });
  const first = await runChildHost(
    { ...common, mode: "followup", followupComment: "Merged." },
    { onSpawn: (child) => (pid = child.pid) },
  );
  expect(killed).toBe(true);
  expect(first.killed).toBe(true);
  world.linear.setOnAfterFollowupFile(undefined);
  const filed = [...world.linear.issues.values()].find(
    (one) => one.title === "Deferred item",
  );
  expect(filed).toBeDefined();
  expect(filed?.description).not.toContain("<!--");
  const resumed = await runChildHost({ ...common, mode: "recover" });
  expectSpawnExit(resumed, 0, "followup recovery without description HTML");
  expect(world.linear.mutations.createIssues).toBe(1);
  expect(world.linear.mutations.relationCreates).toBe(1);
  expect(world.linear.mutations.commentCreates).toBe(1);
  expect(world.linear.mutations.settleStateUpdates).toBe(1);
  expect(issue.comments.at(-1)?.body).toContain(filed?.url ?? "");
  expect(issue.state.name).toBe("Done");
}, 60_000);

test("a host killed after issueCreate reconciles the missing relation when Linear strips description HTML", async () => {
  await using world = await openE2eWorld(false);
  world.linear.dropHiddenText();
  const { issue, common } = await mergedPull(world);
  let pid: number | undefined;
  let killed = false;
  world.linear.setOnAfterIssueCreate(() => {
    if (killed || pid === undefined) return;
    killed = true;
    process.kill(pid, "SIGKILL");
  });
  const first = await runChildHost(
    { ...common, mode: "followup", followupComment: "Merged." },
    { onSpawn: (child) => (pid = child.pid) },
  );
  expect(killed).toBe(true);
  expect(first.killed).toBe(true);
  world.linear.setOnAfterIssueCreate(undefined);
  const filed = [...world.linear.issues.values()].find(
    (one) => one.title === "Deferred item",
  );
  expect(filed).toBeDefined();
  expect(filed?.description).not.toContain("<!--");

  let child: Bun.Subprocess | undefined;
  const resumed = runChildHost(
    { ...common, mode: "recover", maxSleepMs: 25 },
    { onSpawn: (proc) => (child = proc) },
  );
  try {
    const reservationId = await waitForEscalated(world, resumed);
    expect(world.linear.mutations.commentCreates).toBe(0);
    expect(issue.relations).toEqual([]);

    await resolveEscalatedAbsent(world, reservationId);
    const outcome = await resumed;
    expectSpawnExit(
      outcome,
      0,
      "followup recovery after relation reconciliation without HTML",
    );
  } catch (error) {
    child?.kill("SIGKILL");
    await resumed.catch(() => undefined);
    throw error;
  }
  expect(world.linear.mutations.createIssues).toBe(1);
  expect(world.linear.mutations.relationCreates).toBe(1);
  expect(world.linear.mutations.commentCreates).toBe(1);
  expect(world.linear.mutations.settleStateUpdates).toBe(1);
  expect(issue.relations).toContainEqual(
    expect.objectContaining({ type: "related", issueId: filed?.id }),
  );
  expect(issue.comments.at(-1)?.body).toContain(filed?.url ?? "");
  expect(issue.state.name).toBe("Done");
}, 60_000);

for (const foundBy of ["the look before the write", "a refused issueCreate"]) {
  test(`a filing for other work found by ${foundBy} keeps the deferrals in the comment`, async () => {
    await using world = await openE2eWorld(false);
    const { issue, pull, mergeSha, common } = await mergedPull(world);
    const marks = marksOf(
      publisherDirectory(world.stateDir),
      REPO,
      pull.number,
      mergeSha,
    );
    const isRefused = foundBy === "a refused issueCreate";
    // The title and mark agree. The earlier description can differ only in
    // indentation, which changes how Markdown renders the text.
    const description = isRefused
      ? "Other work."
      : `    Left for later.\n\nLeft over from #${issue.id}, merged in #${pull.number}.`;
    const other = makeLinearIssue("lin-900", {
      identifier: "ENG-900",
      title: "Deferred item",
      description: `${description}\n\n${marks.filed("Deferred item")}`,
      inverseRelations: isRefused
        ? []
        : [
            {
              type: "related",
              issueId: issue.id,
              identifier: issue.identifier,
              title: issue.title,
              url: issue.url,
              teamId: TEAM_A,
            },
          ],
    });
    const appear = () => world.linear.issues.set(other.id, other);
    if (isRefused)
      world.linear.answerEarly((query) => {
        if (!query.includes("issueCreate")) return undefined;
        appear();
        return Response.json({
          data: { issueCreate: { success: false, issue: null } },
        });
      });
    else onceAfterPreparation(world, appear);
    const outcome = await runChildHost({
      ...common,
      mode: "followup",
      followupComment: "Merged.",
    });
    expectSpawnExit(outcome, 0, "followup beside a filing for other work");
    expect(world.linear.issues.has(other.id)).toBe(true);
    expect(world.linear.mutations.createIssues).toBe(0);
    expect(world.linear.mutations.relationCreates).toBe(isRefused ? 1 : 0);
    expect(world.linear.mutations.commentCreates).toBe(1);
    const comment = issue.comments.at(-1)?.body ?? "";
    expect(comment).toContain("Left for later, and not filed as an issue:");
    expect(comment).toContain("### Deferred item\n\nLeft for later.");
    expect(comment).not.toContain(other.url);
    expect(followupSummary(world, pull.number)).toContain(
      `"Deferred item" was not filed: this merge already has a follow-up issue for other work, ${other.url}`,
    );
    expect(issue.state.name).toBe("Done");
  }, 60_000);
}

test("an unrelated earlier filing that disappears before its repair is not filed again", async () => {
  await using world = await openE2eWorld(false);
  const { issue, pull, mergeSha, common } = await mergedPull(world);
  const marks = marksOf(
    publisherDirectory(world.stateDir),
    REPO,
    pull.number,
    mergeSha,
  );
  const prior = makeLinearIssue("lin-900", {
    identifier: "ENG-900",
    title: "Earlier deferral",
    description: `Earlier work.\n\n${marks.filed("Earlier deferral")}`,
  });
  world.linear.issues.set(prior.id, prior);
  const reads = onceAfterPreparation(world, () =>
    world.linear.issues.delete(prior.id),
  );
  const outcome = await runChildHost({
    ...common,
    mode: "followup",
    followupComment: "Merged retry.",
  });
  expectSpawnExit(outcome, 0, "followup after the earlier filing disappeared");
  expect(reads()).toBeGreaterThanOrEqual(3);
  expect(world.linear.mutations.createIssues).toBe(0);
  expect(world.linear.mutations.relationCreates).toBe(0);
  expect(world.linear.mutations.commentCreates).toBe(1);
  const comment = issue.comments.at(-1)?.body ?? "";
  expect(comment).toContain("Left for later, and not filed as an issue:");
  expect(comment).toContain("### Deferred item\n\nLeft for later.");
  const summary = followupSummary(world, pull.number);
  expect(summary).toContain(
    'the earlier issue "Earlier deferral" was not related',
  );
  expect(summary).toContain("Linear answered 404");
  expect(issue.state.name).toBe("Done");
}, 60_000);
