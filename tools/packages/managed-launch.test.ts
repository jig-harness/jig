// Scope: that the managed loop starts real agents and only under a Hub that
// answers: a launch counts as managed by its own record and by what the check
// inside its isolation said, and without the Hub nothing starts.
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  eventually,
  hasUserManager,
  openExecutionHost,
} from "./dispatcher-host-fixture.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";
import { agentLog, planAgent, USAGE_LINE } from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import { managedLaunchProblem } from "./managed-launch-evidence.ts";

const SLOW = 60_000;
type World = Awaited<ReturnType<typeof openExecutionHost>>;

const isSkipped = !hasUserManager || skipsIsolation("managed launch");

describe.skipIf(isSkipped)("a managed launch", () => {
  let suite: Suite;
  beforeAll(async () => {
    suite = await startSuite({ managed: true });
  }, SLOW);
  afterAll(() => suite?.stop());
  beforeEach(() =>
    planAgent(suite, {
      files: {
        "a.patch":
          "diff --git a/x b/x\nnew file mode 100644\n--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+x\n",
        "pr.json": JSON.stringify({
          title: "Add it",
          body: "Why.",
          draft: true,
        }),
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
      stdout: USAGE_LINE,
    }),
  );

  const started = () =>
    agentLog(suite).filter(({ event }) => event === "started").length;

  const evidenceOf = (world: World) => {
    const { harness } = JSON.parse(
      readFileSync(world.path("host.json"), "utf8"),
    ) as { harness: { program: string } };
    return {
      journal: world.path("host", "effects.sqlite"),
      stderr: readFileSync(world.path("errors-unit.txt"), "utf8"),
      program: harness.program,
      installed: world.installed,
    };
  };

  /** One attempt in a unit of its own, from the offer to its end. */
  async function runOnce(world: World) {
    const unit = world.startUnit();
    await unit.event("following");
    await world.offer();
    await unit.event("released");
    return evidenceOf(world);
  }

  test(
    "of the installed harness is on record as isolated, and its isolation was verified",
    async () => {
      await using world = await openExecutionHost(suite, "real");
      const evidence = await runOnce(world);
      expect(started()).toBe(1);
      expect(managedLaunchProblem(evidence)).toBeUndefined();
      // Neither half stands for the other.
      expect(managedLaunchProblem({ ...evidence, stderr: "" })).toBe(
        "one launch, and 0 isolations were verified",
      );
      expect(
        managedLaunchProblem({
          ...evidence,
          stderr: "jig: isolation refused: network: a way out\n",
        }),
      ).toBe("one launch, and 0 isolations were verified");
    },
    SLOW,
  );

  test(
    "of a stand-in is told apart, although the loop took its proposal",
    async () => {
      await using world = await openExecutionHost(suite, "stand-in");
      const stand = join(import.meta.dir, "managed-launch-stand-in.ts");
      const harness = world.path("harness");
      writeFileSync(
        harness,
        `#!/bin/sh\nexec '${process.execPath}' --no-env-file '${stand}' "$@"\n`,
      );
      chmodSync(harness, 0o755);
      world.configure();
      const evidence = await runOnce(world);
      expect(started()).toBe(0);
      expect(world.calls().find(({ call }) => call === "finish")).toMatchObject(
        { answer: { kind: "proposed" } },
      );
      expect(managedLaunchProblem(evidence)).toBe(
        `${harness} is not the installed harness`,
      );
      // Its launch record reads like a real one, so the check needs the rest.
      expect(
        managedLaunchProblem({
          ...evidence,
          program: world.installed.path,
        }),
      ).toBe("one launch, and 0 isolations were verified");
    },
    SLOW,
  );

  test(
    "never starts while the Hub is away, and the work is free once it is back",
    async () => {
      await using world = await openExecutionHost(suite, "away");
      const busy = world.path("ledger-busy");
      writeFileSync(busy, "");
      const loop = world.start();
      await loop.event("following");
      await world.offer();
      await eventually("the claimed work", () =>
        world.calls().find(({ call }) => call === "perform"),
      );
      const port = Number(new URL(world.hub.pin.hubUrl).port);
      await world.hub.restart(port, "reconcile", async () => {
        rmSync(busy);
        await eventually("the refused launch", () =>
          world.calls().find(({ call }) => call === "performed"),
        );
        expect(world.calls().map(({ call }) => call)).not.toContain(
          "handed-over",
        );
        // A dispatcher that starts now has the claimed work and no Hub.
        loop.child.kill("SIGKILL");
        await loop.child.exited;
        const alone = world.start();
        await alone.event("hub-unavailable");
        alone.child.kill("SIGKILL");
        await alone.child.exited;
        expect(started()).toBe(0);
      });
      // The claim is given back unstarted, and the next one runs.
      const next = world.startUnit();
      await next.event("following");
      expect(await next.event("released")).toMatchObject({
        attempt: 1,
        reason: "refused-before-launch",
      });
      expect(started()).toBe(0);
      await world.offer({ offerId: "c".repeat(32), evaluation: 2 });
      await eventually("the second attempt ends", () =>
        world.calls().find(({ call }) => call === "finish"),
      );
      expect(started()).toBe(1);
    },
    SLOW,
  );
});
