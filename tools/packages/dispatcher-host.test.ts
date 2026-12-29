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
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { memoryScratchRoot } from "../design/memory-scratch.ts";
import {
  digestOfText,
  eventually,
  hasUserManager,
  joinUntilAnswered,
  openExecutionHost,
} from "./dispatcher-host-fixture.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";
import {
  agentEvent,
  agentLog,
  isAlive,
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
import { hex } from "./hub-offer-fixture.ts";
import { DAY, releaseKey } from "./rolling-upgrade/files-fixture.ts";

const SLOW = 60_000;
const PATCH =
  "diff --git a/x b/x\nnew file mode 100644\n--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+x\n";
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

  const terminalOf = (
    world: Awaited<ReturnType<typeof openExecutionHost>>,
    attempt = 1,
  ) => {
    using db = new Database(world.hub.config.databasePath, {
      readonly: true,
    });
    return db
      .query("SELECT terminal FROM attempt WHERE attempt_no=?")
      .values(attempt)
      .flat();
  };

  /** What the Hub holds of each attempt's launch. */
  const launchesOf = (world: Awaited<ReturnType<typeof openExecutionHost>>) => {
    using db = new Database(world.hub.config.databasePath, {
      readonly: true,
    });
    return db
      .query("SELECT attempt_no,status FROM effect ORDER BY attempt_no")
      .values();
  };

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
      expect(world.slots()).toHaveLength(1);
      const second = world.start();
      expect(await second.event("recovered")).toMatchObject({
        workId: "work",
        attempt: 1,
        phase: "launched",
      });
      await second.event("following");
      expect(isolatedProcesses(suite)).toEqual([]);
      expect(terminalOf(world)).toEqual(["released:host-shutdown"]);
      expect(world.slots()).toMatchObject([
        { phase: "cleanup", cleanup: { exitObserved: true } },
      ]);
      expect(world.leftovers().length).toBeGreaterThan(0);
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
        signalIsolatedAgent(suite);
        await eventually("the saved proposal", () =>
          world.calls().find(({ call }) => call === "finish"),
        );
      });
      await loop.event("released");
      expect(launchesOf(world)).toEqual([[1, "settled"]]);
      expect(
        agentLog(suite).filter(({ event }) => event === "started"),
      ).toHaveLength(1);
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
      expect(isolatedProcesses(suite)).toEqual([]);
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
      expect(isolatedProcesses(suite)).toEqual([]);
      expect(terminalOf(world)).toEqual([null]);
      const next = world.start();
      await next.event("released");
      expect(terminalOf(world)).not.toEqual([null]);
      expect(
        agentLog(suite).filter(({ event }) => event === "started"),
      ).toHaveLength(1);
    },
    SLOW,
  );

  test.skipIf(!hasUserManager)(
    "a process that the agent leaves behind is ended before the attempt goes on",
    async () => {
      planAgent(suite, { ...PICKUP, leaves: "an unmarked process" });
      await using world = await openExecutionHost(suite, "unit");
      writeFileSync(world.path("unit-leftover"), "");
      const unit = world.startUnit();
      await unit.event("following");
      await world.offer();
      const { sleep } = await agentEvent(suite, "left");
      const { pid } = await eventually("a process in the unit", () =>
        world.calls().find(({ call }) => call === "unit-leftover"),
      );
      await unit.event("ended");
      expect(isAlive(pid)).toBe(false);
      expect(isSleeping(sleep)).toBe(false);
      await unit.event("released");
      expect(launchesOf(world)).toEqual([[1, "settled"]]);
      expect(terminalOf(world)).toEqual(["released:completed"]);
    },
    SLOW,
  );

  /** Prepare one attempt of a real dispatcher that starts with `rate`, after a
   * reload with each of `reloads`, which it refuses. Its Git notes the group it
   * runs in, and a checkout writes 20 MiB more to a disk: the kernel counts no
   * write to memory, where this suite may keep its files. */
  const checkedOut = async (
    name: string,
    rate: number | undefined,
    reloads: readonly (number | undefined)[],
  ) => {
    planAgent(suite, PICKUP);
    await using world = await openExecutionHost(suite, name);
    const disk = mkdtempSync(join(homedir(), ".jig-write-pace-test-"));
    try {
      const git = world.path("noted-git");
      const calls = world.path("git-calls");
      writeFileSync(
        git,
        `#!/bin/sh
began=$(/bin/date +%s%N)
case " $* " in *" worktree add "*)
  i=0; while [ $i -lt 20 ]; do /bin/head -c 1048576 /dev/zero; i=$((i+1)); /bin/sleep 0.01; done > '${disk}/filled';;
esac
echo "$(( ($(/bin/date +%s%N) - began) / 1000000 )) $(/bin/cat /proc/self/cgroup) $*" >> '${calls}'
exec '${suite.git}' "$@"
`,
        { mode: 0o700 },
      );
      const configure = (preparationMiBPerSecond: number | undefined) =>
        world.configure({}, undefined, {
          git,
          ...(preparationMiBPerSecond === undefined
            ? {}
            : { preparationMiBPerSecond }),
        });
      configure(rate);
      const unit = world.startUnit();
      await unit.event("following");
      const refusals = () =>
        unit.journal().split('"runner-settings-refused"').length - 1;
      for (const [index, next] of reloads.entries()) {
        configure(next);
        expect(unit.reload()).toBe(true);
        await eventually("the refusal of the reload", () => refusals() > index);
      }
      await world.offer();
      await unit.event("released");
      expect(terminalOf(world)).toEqual(["released:completed"]);
      const noted = readFileSync(calls, "utf8")
        .trim()
        .split("\n")
        .map((line) => {
          const [ms, group, ...args] = line.split(" ");
          return { ms: Number(ms), group, args: args.join(" ") };
        });
      const checkouts = noted.filter(({ args }) =>
        args.includes("worktree add "),
      );
      expect(checkouts).toHaveLength(1);
      return { checkout: checkouts[0], journal: unit.journal() };
    } finally {
      rmSync(disk, { recursive: true, force: true });
    }
  };

  test.skipIf(!hasUserManager)(
    "a host holds a checkout to the rate its file named at the start",
    async () => {
      const { checkout } = await checkedOut("paced", 10, [60, undefined]);
      expect(checkout?.group).toEndWith("/prepare-1");
      // Two seconds at the rate of 10, and a third of one at 60.
      expect(checkout?.ms).toBeGreaterThan(1_000);
    },
    SLOW,
  );

  test.skipIf(!hasUserManager)(
    "a host whose file names no rate prepares in the dispatcher's own group",
    async () => {
      const { checkout, journal } = await checkedOut(
        "unpaced",
        undefined,
        [10],
      );
      expect(checkout?.group).toEndWith("/dispatcher");
      expect(journal).not.toContain("preparation-pace");
    },
    SLOW,
  );

  test.skipIf(!hasUserManager)(
    "a killed dispatcher's next run settles the launch and frees the issue, on a machine that runs on",
    async () => {
      planAgent(suite, STAYS);
      await using world = await openExecutionHost(suite, "killed-unit");
      const unit = world.startUnit();
      await unit.event("following");
      await world.offer();
      await agentEvent(suite, "staying");
      expect(unit.kill()).toBe(true);
      expect(await unit.event("recovered")).toMatchObject({
        attempt: 1,
        phase: "launched",
      });
      await unit.event("released");
      await eventually("the settled launch", () =>
        launchesOf(world).every(([, status]) => status === "settled"),
      );
      expect(isolatedProcesses(suite)).toEqual([]);
      expect(launchesOf(world)).toHaveLength(1);
      const started = () =>
        agentLog(suite).filter(({ event }) => event === "started");
      expect(started()).toHaveLength(1);
      planAgent(suite, PICKUP);
      await world.offer({ offerId: hex("c"), evaluation: 2 });
      await eventually("the second attempt's end", () =>
        world
          .calls()
          .some(({ call, attempt }) => call === "finish" && attempt === 2),
      );
      // The plan began a new log.
      expect(started()).toHaveLength(1);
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
