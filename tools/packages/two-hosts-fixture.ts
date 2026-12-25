// Scope: a first run with two hosts on one Hub, each with its own installed
// dispatcher, state, clone, harness and way to the Hub, so a test can take one
// host's network away and leave the other's.
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { openFirstRun, REPO, type FirstRun } from "./first-run-fixture.ts";
import { openHostUnit } from "./first-run-host.ts";
import { homeEnv, installInto, type Suite } from "./harness/suite.ts";
import {
  openHostForwarder,
  type Program,
  provisionAnchor,
  withProgram,
} from "./hub-program-install.ts";

/** The Hub admits nothing in its first six minutes. */
const HOLD_MS = 360_000;
/** With it the Hub offers an issue by itself, also after a lapsed lease. */
export const PICKUP_LABEL = "jig:pickup";

/** The second host: what the first one's owner set up, on another machine. */
async function openSecondHost(suite: Suite, { cwd }: Program) {
  const at = (name: string) => join(cwd, `second-${name}`);
  const home = await installInto(suite, `second-${crypto.randomUUID()}`);
  expectSpawnExit(home.ran, 0, "jig install");
  const { harness, manifest } = home.record();
  const first = JSON.parse(readFileSync(join(cwd, "host.json"), "utf8"));
  const state = at("state");
  mkdirSync(state, { mode: 0o700 });
  for (const name of ["agent.env", "forge-token"])
    cpSync(join(first.state, name), join(state, name));
  const publisher = readFileSync(join(first.state, "publisher.json"), "utf8");
  writeFileSync(
    join(state, "publisher.json"),
    JSON.stringify({
      ...JSON.parse(publisher),
      tokenFile: join(state, "forge-token"),
    }),
    { mode: 0o600 },
  );
  const clone = at("clone");
  cpSync(first.repositories[REPO], clone, { recursive: true });
  const hostFile = at("host.json");
  writeFileSync(
    hostFile,
    JSON.stringify({
      ...first,
      state,
      harness: {
        program: harness.path,
        manifestDigest: manifest.digest,
        packageDigest: harness.digest,
      },
      repositories: { [REPO]: clone },
    }),
  );
  return openHostUnit({
    cwd,
    state,
    hostFile,
    preload: join(cwd, "renews-sooner.js"),
    output: at("dispatcher.jsonl"),
    errors: at("dispatcher.err"),
    env: homeEnv(suite, home.home),
  });
}

type Unit = Awaited<ReturnType<typeof openSecondHost>>;
export interface Host extends Unit {
  /** Give this host its network, or take it away. The forge stays there. */
  readonly connect: (connected: boolean) => void;
}

export interface TwoHosts {
  readonly world: FirstRun;
  readonly hosts: readonly [Host, Host];
  /** Enroll both hosts and start their dispatchers. */
  readonly start: () => Promise<void>;
  /** Move the clock of every program forward, and with it their long waits. */
  readonly advance: (ms: number) => void;
  readonly now: () => number;
  /** Wait while a few minutes pass, so that what is tried again only after a
   * minute is. They are fewer than a lease has. */
  readonly inMinutes: <T>(awaited: Promise<T>) => Promise<T>;
  /** Run the Hub on its stored data during `walk`, then stop or kill it. */
  readonly serve: (
    walk: () => Promise<void>,
    options?: { readonly crash?: boolean },
  ) => Promise<unknown>;
}

export const withTwoHosts = (
  suite: Suite,
  postgres: string,
  run: (hosts: TwoHosts) => Promise<void>,
) =>
  withProgram(async (program) => {
    const { config, clock } = program;
    clock.movesTimers();
    await using world = await openFirstRun(suite, program);
    using second = await openSecondHost(suite, program);
    await using link = await openHostForwarder();
    const { sources } = world;
    Object.assign(sources.github, { pickupLabel: PICKUP_LABEL });
    await using anchor = await provisionAnchor(postgres);
    writeFileSync(config.recoveryUrlFile, anchor.writer);
    writeFileSync(config.recoveryOperatorUrlFile, anchor.operator);
    program.run("provision", { sources });
    clock.set(-HOLD_MS);
    let offsetMs = 0;
    const hosts: TwoHosts["hosts"] = [
      { ...world, connect: program.hostConnection },
      { ...second, connect: link.connect },
    ];
    const advance = (ms: number) => {
      offsetMs += ms;
      clock.set(offsetMs);
    };
    await run({
      world,
      hosts,
      async start() {
        await world.enroll();
        await program.enrollment(link.origin, REPO, "second-state").join();
        for (const host of hosts) host.startUnit();
        for (const host of hosts) await host.event("following");
      },
      advance,
      now: clock.now,
      async inMinutes(awaited) {
        let isOver = false;
        const over = awaited.finally(() => {
          isOver = true;
        });
        for (let minute = 0; minute < 4; minute += 1) {
          // Time for a host to ask for its feed again: the Hub offers nothing
          // to one that it has not heard for two minutes.
          await Promise.race([over, Bun.sleep(8_000)]);
          if (isOver) break;
          advance(60_000);
        }
        return await over;
      },
      serve: (walk, options) =>
        program.serve(
          async (listeners) => {
            world.hubIsAt(listeners);
            link.forwardTo(listeners.host);
            clock.set(offsetMs);
            try {
              await walk();
            } finally {
              link.forwardTo();
            }
          },
          { ...world.apis.start, overrides: { sources }, ...options },
        ),
    });
  });
