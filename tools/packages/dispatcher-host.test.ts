// The dispatcher's loop against a real Hub and the installed harness: an offer
// becomes a claimed attempt, a worktree, an order and a proposal, and whatever
// refuses or stops the work, its lease is given back.
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { memoryScratchRoot } from "../design/memory-scratch.ts";
import {
  launchesOf,
  PATCH,
  pickupPlan,
  terminalOf,
} from "./dispatcher-attempts-fixture.ts";
import {
  digestOfText,
  eventually,
  joinUntilAnswered,
  openExecutionHost,
} from "./dispatcher-host-fixture.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";
import {
  agentEvent,
  agentLog,
  isolatedProcesses,
  isSleeping,
  planAgent,
  signalIsolatedAgent,
  USAGE_LINE,
} from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
  signedBy,
} from "./hub-enrollment-fixture.ts";
import { DAY, releaseKey } from "./rolling-upgrade/files-fixture.ts";

const SLOW = 60_000;
const PICKUP = { ...pickupPlan("jig/item-12"), reads: ["README.md"] };
const STAYS = { ...PICKUP, stays: "until signalled" };

test(
  "a host of these tests joins although the Hub's disk stalled past the deadline",
  async () => {
    using scratch = enrollmentScratch({
      realTime: true,
      parent: memoryScratchRoot(),
    });
    let stallsNext = false;
    let stalls = 0;
    await using hub = await openHub(scratch, "hub", {
      wrapLog: (log) => ({
        ...log,
        append(...asked) {
          // The Hub gives a join 2 s. A slow sync holds its thread like this.
          if (stallsNext) {
            stallsNext = false;
            stalls += 1;
            Bun.sleepSync(2_100);
          }
          return log.append(...asked);
        },
      }),
    });
    stallsNext = true;
    await joinUntilAnswered(openHost(scratch, hub));
    expect(stalls).toBe(1);
    // Two joins began. The host redeemed the second one, which closed it. The
    // one it never heard of stays open until it expires, and enrolls nobody.
    expect(hub.admin.joins()).toHaveLength(1);
    expect(hub.admin.hosts()).toHaveLength(1);
  },
  SLOW,
);

const noIsolation = skipsIsolation("dispatcher host");

describe.skipIf(noIsolation)("the dispatcher's loop", () => {
  let suite: Suite;
  beforeAll(async () => {
    suite = await startSuite({ managed: true });
  }, SLOW);
  afterAll(() => suite?.stop());
  beforeEach(() => planAgent(suite, PICKUP));

  test(
    "an attempt file being replaced or gone is not read as an attempt",
    async () => {
      await using world = await openExecutionHost(suite, "replacing");
      const attempts = world.path("host", "hub.attempts");
      mkdirSync(attempts, { recursive: true });
      writeFileSync(join(attempts, "half.json.next"), "");
      symlinkSync(join(attempts, "gone"), join(attempts, "gone.json"));
      expect(world.slots()).toEqual([]);
    },
    SLOW,
  );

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
            model: "claude-sonnet-5-5",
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
        measured: {
          usage: {
            inputTokens: 120,
            outputTokens: 30,
            cachedInputTokens: 7,
            tokenBreakdown: [
              { provider: "anthropic", model: "claude-sonnet-5-5" },
            ],
          },
          runEvidence: {
            runId: expect.stringMatching(/^run:./),
            stage: "pickup.execute",
            coverage: "complete",
          },
        },
      });
      // The base commit's content, not the branch's later one.
      expect(
        agentLog(suite).find(({ event }) => event === "read"),
      ).toMatchObject({ file: "README.md", text: "The app.\n" });
      expect(existsSync(world.path("clone.hooked"))).toBe(false);
      expect(readFileSync(world.path("gh.log"), "utf8")).toContain(
        "api --include --method GET repos/acme/app/issues/12",
      );
      expect(launchesOf(world)).toEqual([[1, "settled"]]);
      expect(terminalOf(world)).toEqual(["released:completed"]);
      expect(world.leftovers()).toEqual([]);
      await eventually("no slot on disk", () => world.slots().length === 0);
      expect(world.slots()).toEqual([]);
    },
    SLOW,
  );

  test(
    "work the Hub stops is ended at once, and its lease given back",
    async () => {
      planAgent(suite, { ...STAYS, saysFirst: USAGE_LINE });
      await using world = await openExecutionHost(suite, "stop");
      const loop = world.start();
      await loop.event("following");
      await world.offer();
      const { sleep } = await agentEvent(suite, "staying");
      await eventually("its usage", world.hasUsage);
      writeFileSync(world.path("measure-fails"), "");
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
      expect(isolatedProcesses(suite)).toEqual([]);
      expect(isSleeping(sleep)).toBe(false);
      expect(terminalOf(world)).toEqual(["released:stopped"]);
      expect(world.calls().map(({ call }) => call)).not.toContain("finish");
      // What it used until then is told once its lease is back.
      await eventually("its measure", () =>
        world.calls().some(({ call }) => call === "measure"),
      );
      expect(world.calls().at(-1)).toMatchObject({
        call: "measure",
        attempt: 1,
        measured: {
          usage: { inputTokens: 120, outputTokens: 30 },
          runEvidence: { coverage: "partial" },
        },
      });
      // A Hub that fails on the report each time does not keep the slot.
      expect(await loop.event("usage-refused")).toMatchObject({ attempt: 1 });
    },
    SLOW,
  );

  test(
    "an attempt that ends while the ledger is busy starts no agent",
    async () => {
      await using world = await openExecutionHost(suite, "busy");
      writeFileSync(world.path("ledger-busy"), "");
      const loop = world.start();
      await loop.event("following");
      await world.offer();
      await eventually("the asked launch", () =>
        world.calls().find(({ call }) => call === "perform"),
      );
      loop.child.kill("SIGTERM");
      await loop.event("stopping");
      rmSync(world.path("ledger-busy"));
      await loop.ended(0);
      expect(await loop.event("launch-refused")).toMatchObject({
        state: "not-started",
        code: "deadline-passed",
      });
      expect(agentLog(suite)).toEqual([]);
      expect(launchesOf(world)).toEqual([]);
      expect(terminalOf(world)).toEqual(["released:source-ineligible"]);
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
      expect(await loop.event("recovered")).toMatchObject({
        phase: "granted",
      });
      await loop.event("following");
      expect(terminalOf(world)).toEqual(["released:refused-before-launch"]);
      expect(isolatedProcesses(suite)).toEqual([]);
    },
    SLOW,
  );

  test(
    "an offer whose claim is refused while its source is read again is claimed when it is served again",
    async () => {
      await using world = await openExecutionHost(suite, "withheld");
      const loop = world.start();
      await loop.event("following");
      await world.offer({ evidence: 2 });
      expect(await loop.event("claim-refused")).toMatchObject({
        code: "stale-revision",
      });
      world.feed.amend({ evidenceRevision: 1 });
      await loop.event("released");
      expect(
        agentLog(suite).filter(({ event }) => event === "started"),
      ).toHaveLength(1);
    },
    SLOW,
  );

  test.each<[string, string, Record<string, string>, string]>([
    [
      "dependencies that cannot be installed",
      "dependencies",
      {
        "package.json": '{"dependencies":{"left":"1.0.0"}}',
        "bun.lock": "not a lockfile",
      },
      "The dependencies were not installed",
    ],
    [
      "a setup command that fails",
      "setup",
      {
        ".config/jig.yaml":
          "workspace:\n  setup:\n    - echo no schema; exit 4\n",
      },
      "failed with exit code 4\nno schema",
    ],
  ])(
    "%s refuses the attempt before its agent",
    async (_what, name, files, reason) => {
      await using world = await openExecutionHost(suite, name, files);
      const loop = world.start();
      await loop.event("following");
      await world.offer();
      expect(await loop.event("not-started")).toMatchObject({
        reason: expect.stringContaining(reason),
      });
      await loop.event("released");
      expect(terminalOf(world)).toEqual(["released:refused-before-launch"]);
      expect(world.calls().map(({ call }) => call)).not.toContain("perform");
      expect(world.leftovers()).toEqual([]);
      expect(agentLog(suite)).toEqual([]);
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

  test.each([
    ["with rolling upgrades", true, "reserved no step for this host"],
    ["without them", false, "no rolling upgrade"],
  ] as const)(
    "a host tells a Hub %s what it runs, and works for it",
    async (_which, isOn, answer) => {
      const { root, freshness } = releaseKey();
      const hubDigest = `sha256:${"b".repeat(64)}`;
      const trust = { roots: [root], revocationMaxAgeMs: DAY };
      await using world = await openExecutionHost(
        suite,
        `packages-${isOn}`,
        {},
        isOn
          ? (dispatcher) => ({
              ...{ trust, hubDigest, cleanStop: true },
              compatible: new Set([dispatcher]),
            })
          : undefined,
      );
      if (isOn)
        expect(
          await world.hub.hub.addRolloutFiles({
            ...{ trust, hubDigest, actor: "operator" },
            files: [freshness([], world.clock.now())],
          }),
        ).toMatchObject({ ok: true });
      world.reportPackages();
      const loop = world.start();
      const reported = await loop.event("packages-reported");
      expect(reported).toMatchObject({
        installed: {
          harness: world.manifestDigest,
          plugins: { "claude-code": expect.stringMatching(/^sha256:/) },
        },
        rollout: isOn
          ? { generation: 0, step: null, selection: null, reservation: null }
          : null,
      });
      const known = world.hub.hub.rolloutSnapshot()?.fleet;
      expect(known?.map(({ installed }): unknown => installed)).toEqual(
        isOn ? [reported.installed] : undefined,
      );
      await world.offer();
      await loop.event("released");
      expect(terminalOf(world)).toEqual(["released:completed"]);

      const asked = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          join(import.meta.dir, "../../packages/dispatcher/src/main.ts"),
          "switch",
          "--config",
          world.configFile,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [exitCode, stdout, stderr] = await Promise.all([
        asked.exited,
        asked.stdout.text(),
        asked.stderr.text(),
      ]);
      expectSpawnExit({ exitCode, stdout, stderr }, 1, "dispatcher switch");
      expect(stderr).toContain(answer);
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
    "an issue that changed while the work was done is not proposed on",
    async () => {
      planAgent(suite, STAYS);
      await using world = await openExecutionHost(suite, "changed");
      const loop = world.start();
      await loop.event("following");
      await world.offer();
      await agentEvent(suite, "staying");
      world.setIssue({ body: "Something else." });
      signalIsolatedAgent(suite);
      await loop.event("released");
      expect(world.calls().find(({ call }) => call === "finish")).toMatchObject(
        {
          answer: { kind: "refused", code: "stale-revision" },
        },
      );
    },
    SLOW,
  );
});
