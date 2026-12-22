// Scope: what a Linear follow-up files for the work a merge left for later,
// links in its comment, and does when filing is refused or the host is killed.
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  HOST_PACKAGE,
  openE2eWorld,
  runChildHost,
} from "./hub-linear-e2e-world.ts";
import {
  REPO,
  REPO_ID,
  seedLinearPickup,
  TEAM_A,
} from "./hub-linear-e2e-fixture.ts";

type World = Awaited<ReturnType<typeof openE2eWorld>>;

async function mergedPull(world: World) {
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
  });
  expectSpawnExit(pickup, 0, "pickup child");
  const [pull] = world.forge.pulls;
  if (!pull) throw new Error("No pull request was opened");
  world.tracker.merge(pull.number, "squash");
  await world.recordMergedPr(pull.number);
  await world.offerFollowup(pull.number);
  return { issue, pull, common };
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
  using db = new Database(world.hub.config.databasePath, { readonly: true });
  const row = db
    .query(
      `SELECT json_extract(proposal,'$.followupSummary') AS summary
        FROM attempt WHERE p='work' AND work_id=?
        ORDER BY attempt_no DESC LIMIT 1`,
    )
    .get(`pull:github.com:${REPO_ID}:${pull.number}`) as {
    summary: string | null;
  };
  expect(row.summary).toContain("Left out: create-followup");
  expect(row.summary).toContain("was not filed");
  expect(row.summary).toContain("Linear answered 400");
}, 60_000);
