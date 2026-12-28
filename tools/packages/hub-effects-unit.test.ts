// Scope: a dispatcher that is killed in its real systemd user service, and what
// the next run of that service proves of the launch. The machine does not
// restart here.
import {
  appendFileSync,
  existsSync,
  readFileSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  eventually,
  hasUserManager,
  unitProperties,
} from "./dispatcher-host-fixture.ts";
import { isAlive } from "./harness/session.ts";
import { attemptOnHub, isolated, launch } from "./hub-effects-fixture.ts";
import {
  fixtureUnitLimits,
  startGuardedUnit,
} from "./package-test-unit-owner.ts";

const SLOW = 60_000;

/** One claimed attempt whose launch runs in a service of this test's own. */
async function launchedInService(effect: object, outside?: string) {
  const on = await attemptOnHub({ realTime: true });
  const unit = `jig-effects-test-${crypto.randomUUID()}.service`;
  const at = (name: string) => join(on.directory, name);
  const control = (...args: string[]) =>
    Bun.spawnSync(["systemctl", "--user", ...args]);
  const told = <T>(key: string): T[] =>
    existsSync(at("told"))
      ? readFileSync(at("told"), "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
          .filter((line) => key in line)
          .map((line) => line[key])
      : [];
  const nth = <T>(key: string, index: number) =>
    eventually(`${key} ${index}`, () => told<T>(key)[index]);
  const program = join(import.meta.dir, "hub-effects-unit.ts");
  let owner: Disposable | undefined;
  let worker: number;
  let reservation: string;
  try {
    owner = startGuardedUnit(
      unit,
      { directory: on.directory, program },
      (dependencies) => {
        const started = Bun.spawnSync([
          "systemd-run",
          "--user",
          "--quiet",
          "--collect",
          `--unit=${unit}`,
          ...[
            ...unitProperties().filter(
              (each) => !each.startsWith("RestartSec="),
            ),
            ...dependencies,
            ...fixtureUnitLimits,
            "RestartSec=100ms",
            `StandardError=append:${at("errors")}`,
          ].flatMap((property) => ["-p", property]),
          process.execPath,
          "--no-env-file",
          program,
          on.directory,
          JSON.stringify(on.lease),
          JSON.stringify(effect),
          ...(outside ? [outside] : []),
        ]);
        expectSpawnExit(started, 0, "systemd-run");
        expect(String(started.stderr)).toBe("");
      },
    );
    worker = await nth<number>("worker", 0);
    reservation = await nth<string>("reservation", 0);
    await nth("run", 0);
  } catch (error) {
    owner?.[Symbol.dispose]();
    await on[Symbol.asyncDispose]();
    throw error;
  }

  return {
    on,
    at,
    worker,
    nth,
    /** Kill the main process alone, and wait for the service's next run. */
    async killed() {
      const before = told("run").length;
      control("kill", "--kill-whom=main", "--signal=KILL", unit);
      const run = await nth("run", before);
      expect(told("run").slice(0, before)).not.toContain(run);
      await on.host.restart();
    },
    /** Let the service look for the end of the launch, and say what it found. */
    async look() {
      const before = told("found").length;
      appendFileSync(at("ask"), ".");
      const found = await nth<string>("found", before);
      const held = on.hub.hub.effectStatus(reservation)?.exclusivityHeld;
      return { found, held };
    },
    async [Symbol.asyncDispose]() {
      owner[Symbol.dispose]();
      control("stop", unit);
      control("reset-failed", unit);
      for (const pid of [worker, ...told<number>("beside")])
        if (isAlive(pid)) process.kill(pid, "SIGKILL");
      for (const group of told<string>("group")) {
        await eventually("the end of the worker", () => !isAlive(worker));
        rmdirSync(group);
      }
      if (existsSync(at("errors")))
        console.error(readFileSync(at("errors"), "utf8"));
      await on[Symbol.asyncDispose]();
    },
  };
}

const HELD = { found: "running", held: true };

test.skipIf(!hasUserManager)(
  "an isolated worker's launch is settled by the service's next run, once nothing else is left in it",
  async () => {
    await using service = await launchedInService(isolated);
    const { on, worker } = service;
    expect(isAlive(worker)).toBe(true);
    // A later incarnation in the same run proves nothing.
    await on.host.restart();
    expect(await service.look()).toEqual(HELD);
    writeFileSync(service.at("crowded"), "");
    await service.killed();
    expect(isAlive(worker)).toBe(false);
    const beside = await service.nth<number>("beside", 0);
    expect(await service.look()).toEqual(HELD);
    process.kill(beside, "SIGKILL");
    await eventually("the end of the other process", () => !isAlive(beside));
    expect(await service.look()).toEqual({ found: "applied", held: false });
    expect(on.destination.sent()).toEqual(["launch"]);
  },
  SLOW,
);

test.skipIf(!hasUserManager)(
  "a worker without isolation that left the service lives on, and its launch stays held",
  async () => {
    const group = `jig-effects-test-${crypto.randomUUID()}`;
    await using service = await launchedInService(launch, group);
    await service.killed();
    expect(isAlive(service.worker)).toBe(true);
    expect(await service.look()).toEqual(HELD);
  },
  SLOW,
);
