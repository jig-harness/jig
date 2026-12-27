// Scope: a first run with two hosts on one Hub, each with its own installed
// dispatcher, state, clone, harness and way to the Hub, so a test can take one
// host's network away and leave the other's.
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { openFirstRun, REPO, type FirstRun } from "./first-run-fixture.ts";
import { openHostUnit, type Item, workIdOf } from "./first-run-host.ts";
import { homeEnv, installInto, type Suite } from "./harness/suite.ts";
import {
  openHostForwarder,
  type Program,
  provisionAnchor,
  withProgram,
} from "./hub-program-install.ts";
import { readHub } from "./hub-sources-fixture.ts";

/** The Hub admits nothing in its first six minutes. */
const HOLD_MS = 360_000;
/** One step of `inMinutes`: shorter than a 60 s reservation and offer TTL,
 * at the same overall pace as 60 s per 8 s. */
const STEP_MS = 15_000;
const STEP_WAIT_MS = 2_000;
/** Total time `inMinutes` may pass (fewer than a 5-minute lease). */
const MAX_WAIT_MS = 4 * 60_000;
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

/** An attempt of this host that it claimed, and whose result is not there. */
const isAtWork = (host: Host) => {
  const working = new Set<unknown>();
  for (const { event, workId } of host.events()) {
    if (event === "claimed") working.add(workId);
    if (event === "waiting" || event === "released") working.delete(workId);
  }
  return working.size > 0;
};

interface ClockEffect {
  readonly reservation: string;
  readonly workId: string;
  readonly status: "reserved" | "possibly-sent";
}

const clockEffects = (databasePath: string, nowMs: number): ClockEffect[] =>
  existsSync(databasePath)
    ? readHub(databasePath, (db) =>
        db
          .query<ClockEffect, [number]>(
            `SELECT reservation, work_id AS workId, status
               FROM effect WHERE p='work'
                 AND (status='possibly-sent' OR (status='reserved' AND expires_ms > ?))`,
          )
          .all(nowMs),
      )
    : [];

/** A consumed admission can still expire before the dispatcher sends its write. */
export const hasEffectInFlight = (
  databasePath: string,
  nowMs: number,
  reconciling?: ReadonlySet<string>,
): boolean =>
  clockEffects(databasePath, nowMs).some(
    ({ reservation, status }) =>
      status === "reserved" || !reconciling?.has(reservation),
  );

export interface StepWhileIdleOptions {
  readonly isBusy: () => boolean;
  readonly advance: (ms: number) => void;
  readonly stepMs?: number;
  readonly waitMs?: number;
  readonly maxWaitMs?: number;
}

/** Advance a test clock in bounded steps while `awaited` is pending and no
 * work is under way. */
export async function stepWhileIdle<T>(
  awaited: Promise<T>,
  {
    isBusy,
    advance,
    stepMs = STEP_MS,
    waitMs = STEP_WAIT_MS,
    maxWaitMs = MAX_WAIT_MS,
  }: StepWhileIdleOptions,
): Promise<T> {
  let isOver = false;
  const over = awaited.finally(() => {
    isOver = true;
  });
  for (let advanced = 0; advanced < maxWaitMs; ) {
    // Step in 15 s increments (shorter than a 60 s reservation or offer TTL),
    // and wait for live work to finish.
    await Promise.race([over, Bun.sleep(waitMs)]);
    if (isOver) break;
    if (isBusy()) continue;
    advance(stepMs);
    advanced += stepMs;
  }
  return await over;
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
   * minute is. Each step stays below a reservation and offer TTL. Use
   * `reconciling` when the forge accepted a write before the host lost its
   * connection to the Hub and needs time to retry reporting it. */
  readonly inMinutes: <T>(
    awaited: Promise<T>,
    options?: { readonly reconciling: Item },
  ) => Promise<T>;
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
      inMinutes: (awaited, options) => {
        // Exempt only the already-sent writes of the named issue. A later
        // admission, including one for the same issue, still holds the clock.
        const reconciling = options && workIdOf(options.reconciling);
        const existing =
          reconciling === undefined
            ? undefined
            : new Set(
                clockEffects(config.databasePath, clock.now())
                  .filter(
                    ({ workId, status }) =>
                      workId === reconciling && status === "possibly-sent",
                  )
                  .map(({ reservation }) => reservation),
              );
        return stepWhileIdle(awaited, {
          isBusy: () =>
            hosts.some(isAtWork) ||
            hasEffectInFlight(config.databasePath, clock.now(), existing),
          advance,
        });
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
