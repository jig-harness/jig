// A dispatcher goes on with its work after an upgrade of the whole release and
// after the way back: nobody changes its configuration, which still names the
// harness of the first day, and the next order starts the agent.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { pickupPlan, terminalOf } from "./dispatcher-attempts-fixture.ts";
import {
  openExecutionHost,
  releaseWithLoop,
} from "./dispatcher-host-fixture.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";
import { agentLog, planAgent } from "./harness/session.ts";
import {
  homeEnv,
  releaseWith,
  runProgram,
  startSuite,
  type Suite,
} from "./harness/suite.ts";

type World = Awaited<ReturnType<typeof openExecutionHost>>;
type Loop = ReturnType<World["start"]>;

const DONE = "released:completed";

describe.skipIf(skipsIsolation("dispatcher release switch"))(
  "a dispatcher on a machine that switches releases",
  () => {
    let suite: Suite;
    let bin: string;
    beforeAll(async () => {
      suite = await startSuite({ managed: true });
      // A machine without a scheduled job: its schedulers know of none.
      bin = join(suite.scratch, "schedulers");
      mkdirSync(bin);
      const script = (name: string, text: string) =>
        writeFileSync(join(bin, name), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
      script(
        "systemctl",
        "echo LoadState=not-found; echo UnitFileState=; echo ActiveState=inactive",
      );
      script("crontab", 'echo "no crontab for user" >&2; exit 1');
    }, 60_000);
    afterAll(() => suite?.stop());

    /** Run the `jig` that is in force on the machine of `world`. */
    const jig = ({ home }: World, ...args: string[]) =>
      runProgram(home.record().harness.path, args, {
        cwd: suite.checkout,
        env: homeEnv(suite, home.home, { PATH: bin }),
      });
    const upgrade = (world: World, release: string) =>
      jig(world, "upgrade", "--json", "--no-tool-update", "--release", release);

    /** One whole attempt at `item`. */
    async function works(world: World, loop: Loop, item: number) {
      planAgent(suite, {
        ...pickupPlan(`jig/item-${item}`),
        reads: ["README.md"],
      });
      const done = terminalOf(world).length;
      const before = loop.events("released").length;
      await world.offer({ item, offerId: randomBytes(16).toString("hex") });
      await loop.event("released", before);
      // The plan of each round begins with an empty log.
      const begun = agentLog(suite).filter(({ event }) => event === "started");
      expect(begun).toHaveLength(1);
      expect(terminalOf(world)).toHaveLength(done + 1);
    }

    /** Start the dispatcher that is in force, as its unit does. */
    async function begins(world: World) {
      const loop = world.startInstalled();
      // The configuration also holds digests, which say nothing beside the record.
      await loop.event("harness-pins-unused");
      const { installed } = await loop.event("packages-reported");
      const { manifest, dispatcher } = world.home.record();
      expect(installed).toMatchObject({
        harness: manifest.digest,
        dispatcher: dispatcher.digest,
      });
      return loop;
    }

    async function ends({ child }: Loop) {
      child.kill("SIGTERM");
      await child.exited;
    }

    test("takes an order and starts the agent after an upgrade and after the way back, with its configuration unchanged", async () => {
      const later = await releaseWithLoop(suite, "later", 4);
      await using world = await openExecutionHost(
        suite,
        "switches",
        {},
        undefined,
        { laterHostPackages: [later.digest] },
      );
      world.reportPackages();
      const config = readFileSync(world.configFile, "utf8");
      const { record } = world.home;
      const first = record();
      const loop = await begins(world);
      await works(world, loop, 12);

      // While it runs, another dispatcher cannot take over.
      const refused = await upgrade(world, later.release);
      expect(JSON.parse(refused.stdout)).toMatchObject({
        failed: "before-switch",
        waiting: [{ dispatcher: world.path("host", "hub"), kind: "running" }],
      });
      expect(record()).toEqual(first);
      await ends(loop);

      expectSpawnExit(await upgrade(world, later.release), 0, "jig upgrade");
      expect(record()).toMatchObject({
        sequence: 4,
        kept: { sequence: 3 },
        dispatcher: { digest: `sha256:${later.digest}` },
      });
      expect(record().harness.path).not.toBe(first.harness.path);
      const second = await begins(world);
      await works(world, second, 13);
      await ends(second);

      expectSpawnExit(await jig(world, "rollback", "--json"), 0, "rollback");
      expect(record().dispatcher).toEqual(first.dispatcher);
      expect(record().manifest).toEqual(first.manifest);
      await works(world, await begins(world), 14);
      expect(terminalOf(world)).toEqual([DONE, DONE, DONE]);
      expect(readFileSync(world.configFile, "utf8")).toBe(config);
    }, 180_000);

    test("goes on without a restart when the release has the same dispatcher, and starts the agent with the program in force", async () => {
      await using world = await openExecutionHost(suite, "stays");
      world.reportPackages();
      const { record, program } = world.home;
      const first = record();
      const same = releaseWith(
        suite,
        "same-dispatcher",
        (list) => ({ ...list, sequence: 5 }),
        suite.key,
        program,
      );
      const loop = await begins(world);
      await works(world, loop, 12);
      expectSpawnExit(await upgrade(world, same), 0, "jig upgrade");
      expect(record()).toMatchObject({ sequence: 5 });
      await works(world, loop, 13);
      const changed = await loop.event("harness-changed");
      expect(JSON.stringify(changed)).toContain(record().manifest.digest);
      expectSpawnExit(await jig(world, "rollback", "--json"), 0, "rollback");
      expect(record().manifest).toEqual(first.manifest);
      await works(world, loop, 14);
      expect(loop.events("following")).toHaveLength(1);
    }, 180_000);
  },
);
