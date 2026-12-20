// The dispatcher's loop against a real Hub and the installed harness: an offer
// becomes a claimed attempt, a worktree, an order and a proposal, and whatever
// ends the dispatcher, the host or the work, one attempt is started once and
// its lease is given back.
import { Database } from "bun:sqlite";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import {
  digestOfText,
  eventually,
  hasUserManager,
  openExecutionHost,
} from "./dispatcher-host-fixture.ts";
import {
  agentEvent,
  agentLog,
  agentPids,
  isAlive,
  planAgent,
  USAGE_LINE,
} from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import { signedBy } from "./hub-enrollment-fixture.ts";
import { hex } from "./hub-offer-fixture.ts";

const SLOW = 60_000;
const PATCH = "diff --git a/x b/x\n";
const PICKUP = {
  files: {
    "a.patch": PATCH,
    "pr.json": JSON.stringify({ title: "Add it", body: "Why.", draft: true }),
    "jig-result.json": JSON.stringify({
      schema: "jig-worker-result/v1",
      summary: "Added it.",
      artifacts: [
        { artifactId: "patch", kind: "patch", relativePath: "a.patch" },
        { artifactId: "pr", kind: "pr-draft", relativePath: "pr.json" },
      ],
      proposedBranch: "jig/item-12",
    }),
  },
  reads: ["README.md"],
  stdout: USAGE_LINE,
};
const STAYS = { ...PICKUP, stays: "until signalled" };

describe.skipIf(
  skipsOnWindows(
    "process-lifecycle",
    "the dispatcher reads processes from /proc and the agent is a shell script",
  ),
)("the dispatcher's loop", () => {
  let suite: Suite;
  beforeAll(async () => {
    suite = await startSuite();
  }, SLOW);
  afterAll(() => suite?.stop());
  beforeEach(() => planAgent(suite, PICKUP));

  const terminalOf = (
    world: Awaited<ReturnType<typeof openExecutionHost>>,
    attempt = 1,
  ) => {
    using db = new Database(world.hub.config.databasePath, { readonly: true });
    return db
      .query("SELECT terminal FROM attempt WHERE attempt_no=?")
      .values(attempt)
      .flat();
  };

  /** What the Hub holds of each attempt's launch. */
  const launchesOf = (world: Awaited<ReturnType<typeof openExecutionHost>>) => {
    using db = new Database(world.hub.config.databasePath, { readonly: true });
    return db
      .query("SELECT attempt_no,status FROM effect ORDER BY attempt_no")
      .values();
  };

  test(
    "an offer runs to a proposal in a worktree at the offered commit",
    async () => {
      await using world = await openExecutionHost(suite, "runs");
      const loop = world.start();
      await loop.event("following");
      await world.offer();
      await loop.event("released");
      expect(world.calls().map(({ call }) => call)).toEqual([
        "recover",
        "perform",
        "handed-over",
        "performed",
        "exited",
        "finish",
        "recover",
      ]);
      const [reserved, finish] = ["perform", "finish"].map((name) =>
        world.calls().find(({ call }) => call === name),
      );
      const { baseSha } = world;
      expect(reserved).toMatchObject({
        lease: { workId: "work", attempt: 1 },
        effect: {
          effectKind: "launch",
          target: {
            workflow: "pickup",
            model: "gpt-6-codex",
            workspaceDigest: digestOfText(
              `{"baseSha":"${baseSha}","dirtyTrackedFileHashes":[],"headSha":"${baseSha}","repo":"acme/app"}`,
            ),
          },
        },
      });
      expect(finish).toMatchObject({
        repo: "acme/app",
        answer: {
          kind: "proposed",
          proposal: {
            proposedBranch: "jig/item-12",
            patchDigest: digestOfText(PATCH),
          },
        },
      });
      // The base commit's content, not the branch's later one.
      expect(
        agentLog(suite).find(({ event }) => event === "read"),
      ).toMatchObject({ file: "README.md", text: "The app.\n" });
      expect(existsSync(world.path("clone.hooked"))).toBe(false);
      expect(readFileSync(world.path("gh.log"), "utf8")).toContain(
        "api --method GET repos/acme/app/issues/12",
      );
      expect(launchesOf(world)).toEqual([[1, "settled"]]);
      expect(terminalOf(world)).toEqual(["released:completed"]);
      expect(world.leftovers()).toEqual([]);
      expect(existsSync(world.slotFile)).toBe(false);
    },
    SLOW,
  );

  test(
    "work the Hub stops is ended at once, and its lease given back",
    async () => {
      planAgent(suite, STAYS);
      await using world = await openExecutionHost(suite, "stop");
      const loop = world.start();
      await loop.event("following");
      await world.offer();
      const { child } = await agentEvent(suite, "staying");
      await world.hub.hub.recordWorkControl({
        requestId: "control",
        target: "work",
        action: "stop",
        actor: "operator",
        revision: 1,
      });
      world.feed.push("work.stopped", {
        scope: "attempt",
        targetId: "work",
        requestRevision: 1,
        reason: "Stopped by a person",
        cancelActiveAttempt: true,
        stoppedAtMs: world.clock.now(),
      });
      expect(await loop.event("stopping")).toMatchObject({
        reason: "work-stopped",
      });
      await loop.event("released");
      expect([...agentPids(suite), child].filter(isAlive)).toEqual([]);
      expect(terminalOf(world)).toEqual(["released:stopped"]);
      expect(world.calls().map(({ call }) => call)).not.toContain("finish");
    },
    SLOW,
  );

  test(
    "after kill -9 the attempt is given back and never started again",
    async () => {
      planAgent(suite, STAYS);
      await using world = await openExecutionHost(suite, "killed");
      const first = world.start();
      await first.event("following");
      await world.offer();
      await agentEvent(suite, "staying");
      first.child.kill("SIGKILL");
      await first.child.exited;
      expect(existsSync(world.slotFile)).toBe(true);
      const second = world.start();
      expect(await second.event("recovered")).toMatchObject({
        workId: "work",
        attempt: 1,
        phase: "launched",
      });
      await second.event("following");
      expect(agentPids(suite).filter(isAlive)).toEqual([]);
      expect(terminalOf(world)).toEqual(["released:host-shutdown"]);
      expect(world.leftovers()).toEqual([]);
      // The work itself goes on, as a new attempt.
      planAgent(suite, PICKUP);
      await world.offer({ offerId: hex("c"), evaluation: 2 });
      await second.event("released");
      const released = () =>
        world.calls().find(({ call }) => call === "finish");
      expect(await eventually("the second attempt", released)).toMatchObject({
        attempt: 2,
      });
      const launched = world
        .calls()
        .filter(({ call }) => call === "handed-over");
      expect(launched.map(({ attempt }) => attempt)).toEqual([1, 2]);
      expect(launchesOf(world)).toEqual([
        [1, "settled"],
        [2, "settled"],
      ]);
    },
    SLOW,
  );

  test(
    "a Hub outage at worker exit keeps the proposal and settles the launch",
    async () => {
      planAgent(suite, STAYS);
      await using world = await openExecutionHost(suite, "outage");
      const loop = world.start();
      await loop.event("following");
      await world.offer();
      await agentEvent(suite, "staying");
      const port = Number(new URL(world.hub.pin.hubUrl).port);
      await world.hub.restart(port, "reconcile", async () => {
        for (const pid of agentPids(suite)) process.kill(pid, "SIGTERM");
        await eventually("the saved proposal", () =>
          world.calls().find(({ call }) => call === "finish"),
        );
      });
      await loop.event("released");
      expect(launchesOf(world)).toEqual([[1, "settled"]]);
      expect(agentPids(suite)).toHaveLength(1);
      expect(
        world.calls().filter(({ call }) => call === "finish"),
      ).toMatchObject([{ answer: { kind: "proposed" } }]);
    },
    SLOW,
  );

  test(
    "a claim whose answer was lost is found again and given back",
    async () => {
      await using world = await openExecutionHost(suite, "lost");
      const offer = await world.offer();
      const claim = {
        idempotencyKey: "claim:lost",
        offerId: offer.offerId,
        workId: "work",
        expectedEvidenceRevision: 1,
        evaluationGeneration: 1,
        grantRevision: 1,
      };
      const granted = await signedBy(
        world.host.state.current(),
        world.hub.pin,
        world.clock,
        "/v1/work/claim",
        { kind: "work.claim", v: 1, id: "lost", payload: claim },
      )();
      expect(granted).toMatchObject({ status: 200 });
      writeFileSync(
        world.slotFile,
        JSON.stringify({ phase: "claiming", offer, claim }),
      );
      const loop = world.start();
      expect(await loop.event("recovered")).toMatchObject({ phase: "granted" });
      await loop.event("following");
      expect(terminalOf(world)).toEqual(["released:refused-before-launch"]);
      expect(agentPids(suite)).toEqual([]);
    },
    SLOW,
  );

  test(
    "a harness that is not the expected one claims nothing and says why",
    async () => {
      await using world = await openExecutionHost(suite, "mismatch");
      world.configure({ manifestDigest: `sha256:${"0".repeat(64)}` });
      const loop = world.start();
      await loop.event("following");
      await world.offer();
      expect(await loop.event("not-claimed")).toMatchObject({
        reason: expect.stringContaining("expects another release manifest"),
      });
      expect(terminalOf(world)).toEqual([]);
    },
    SLOW,
  );

  test(
    "a paused host claims nothing until it is resumed",
    async () => {
      await using world = await openExecutionHost(suite, "paused");
      writeFileSync(world.pauseFile, "");
      const loop = world.start();
      expect(await loop.event("following")).toMatchObject({ paused: true });
      await world.offer();
      // The poll after the one with the offer shows that it was passed over.
      await eventually("two polls", () => world.feed.polls() > 1);
      expect(terminalOf(world)).toEqual([]);
      rmSync(world.pauseFile);
      world.feed.push("repo.default-branch-moved", world.branchMoved());
      await loop.event("released");
      expect(terminalOf(world)).toEqual(["released:completed"]);
    },
    SLOW,
  );

  test(
    "a stopped dispatcher ends its agent and gives the work back",
    async () => {
      planAgent(suite, STAYS);
      await using world = await openExecutionHost(suite, "shutdown");
      const loop = world.start();
      await loop.event("following");
      await world.offer();
      await agentEvent(suite, "staying");
      loop.child.kill("SIGTERM");
      await loop.ended(0);
      expect(agentPids(suite).filter(isAlive)).toEqual([]);
      expect(terminalOf(world)).toEqual(["released:host-shutdown"]);
    },
    SLOW,
  );

  test(
    "a fenced dispatcher ends its agent and leaves the lease to the next one",
    async () => {
      planAgent(suite, STAYS);
      await using world = await openExecutionHost(suite, "fenced");
      const first = world.start();
      await first.event("following");
      await world.offer();
      await agentEvent(suite, "staying");
      const beside = world.start();
      await beside.ended(1);
      // The same files, in the hands of a newer process.
      await world.host.restart();
      world.feed.push("repo.default-branch-moved", world.branchMoved());
      await first.ended(3);
      expect(agentPids(suite).filter(isAlive)).toEqual([]);
      expect(terminalOf(world)).toEqual([null]);
      const next = world.start();
      await next.event("released");
      expect(terminalOf(world)).not.toEqual([null]);
      expect(agentPids(suite)).toHaveLength(1);
    },
    SLOW,
  );

  test.skipIf(!hasUserManager)(
    "a process the harness cannot find ends with the unit before the work goes on",
    async () => {
      planAgent(suite, { ...PICKUP, leaves: "an unmarked process" });
      await using world = await openExecutionHost(suite, "unit");
      const unit = world.startUnit();
      await unit.event("following");
      await world.offer();
      const { pid } = await agentEvent(suite, "left");
      expect(await unit.event("recovered")).toMatchObject({
        attempt: 1,
        phase: "launched",
      });
      expect(isAlive(pid)).toBe(false);
      await unit.event("released");
      expect(world.calls().map(({ call }) => call)).not.toContain("exited");
      expect(terminalOf(world)).toEqual(["released:host-shutdown"]);
    },
    SLOW,
  );

  test(
    "an issue that changed while the work was done is not proposed on",
    async () => {
      planAgent(suite, STAYS);
      await using world = await openExecutionHost(suite, "changed");
      const loop = world.start();
      await loop.event("following");
      await world.offer();
      await agentEvent(suite, "staying");
      world.setIssue({ body: "Something else." });
      for (const pid of agentPids(suite)) process.kill(pid, "SIGTERM");
      await loop.event("released");
      expect(world.calls().find(({ call }) => call === "finish")).toMatchObject(
        { answer: { kind: "refused", code: "stale-revision" } },
      );
    },
    SLOW,
  );
});
