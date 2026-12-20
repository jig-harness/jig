// What a harness killed by force leaves, with the real program: the agent, its
// child and the process that left its group are ended by the parent-death
// signal and the attempt's guard, and what outlives both is ended by the next
// start before it takes an order, or that start is refused.
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { isRecord } from "../../../plugin/shared/guards.ts";
import {
  agentEvent,
  agentLog,
  agentPids,
  conflictPlan,
  Dispatcher,
  guardsOf,
  handshake,
  isAlive,
  message,
  newAttempt,
  planAgent,
} from "./session.ts";
import {
  declare,
  type Home,
  installInto,
  startSuite,
  type Suite,
} from "./suite.ts";

const SLOW = 60_000;
/** How soon after its harness nothing of an attempt is left. */
const GONE_MS = 5_000;

/** Waits until `holds`, and says whether it came to hold in time. */
async function soon(holds: () => boolean, ms = GONE_MS): Promise<boolean> {
  const until = performance.now() + ms;
  while (!holds()) {
    if (performance.now() > until) return false;
    await Bun.sleep(10);
  }
  return true;
}

const kill = (pid: number): void => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // It is gone already.
  }
};

describe.skipIf(process.platform !== "linux")("a killed harness", () => {
  let suite: Suite;
  let installed: Home;
  let attempts: string;
  let sessions: Dispatcher[] = [];
  let started: number[] = [];

  beforeAll(async () => {
    suite = await startSuite();
    const home = await installInto(suite, "leftovers");
    expectSpawnExit(home.ran, 0, "jig install");
    installed = home;
    attempts = join(dirname(home.recordFile), "attempts");
  }, SLOW);
  afterAll(() => suite?.stop());
  beforeEach(() => {
    declare(suite.forge, "unmanaged");
    planAgent(suite, conflictPlan());
  });
  afterEach(async () => {
    for (const pid of [...started, ...agentPids(suite), ...leftPids()])
      kill(pid);
    for (const session of sessions) await session.killed();
    sessions = [];
    started = [];
    rmSync(attempts, { recursive: true, force: true });
  });

  /** Every process the agent wrote down: itself, its child and the one that left its group. */
  const leftPids = (): number[] =>
    agentLog(suite).flatMap(({ pid, child }) =>
      [pid, child].filter((value) => typeof value === "number"),
    );
  const jsonIn = (dir: string): Record<string, unknown>[] =>
    existsSync(dir)
      ? readdirSync(dir)
          .filter((name) => name.endsWith(".json"))
          .map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")))
          .filter(isRecord)
      : [];
  const underWay = () => jsonIn(attempts);
  const ended = () => jsonIn(join(attempts, "ended"));
  const isGone = (pids: readonly number[]) => () =>
    pids.every((pid) => !isAlive(pid));

  const open = (name: string) => {
    const attempt = newAttempt(suite, name);
    const session = new Dispatcher(suite, installed, attempt.root);
    sessions.push(session);
    return { attempt, session };
  };
  /** A managed attempt whose agent ignores the polite signal and left a process outside its group. */
  const stubborn = async (name: string, plan: Record<string, unknown> = {}) => {
    planAgent(suite, {
      ...conflictPlan(),
      stays: "until killed",
      leaves: "a marked process",
      ...plan,
    });
    const { attempt, session } = open(name);
    await session.send(handshake(installed, true));
    expect((await session.next())?.kind).toBe("harness.handshake");
    await session.send(attempt.order());
    const staying = await agentEvent(suite, "staying");
    const agent = Number(agentLog(suite)[0]?.pid);
    const left = Number((await agentEvent(suite, "left")).pid);
    const pids = [agent, Number(staying.child), left];
    started.push(...pids);
    expect(pids.map(isAlive)).toEqual([true, true, true]);
    return { session, agent, pids };
  };
  const killGuard = async (session: Dispatcher): Promise<void> => {
    const guards = guardsOf(session.pid);
    expect(guards).toHaveLength(1);
    guards.forEach(kill);
    expect(await soon(isGone(guards))).toBe(true);
  };
  /** Sends an order to a session that shook hands, and takes it to a proposal. */
  const propose = async ({ attempt, session }: ReturnType<typeof open>) => {
    await session.send(attempt.order());
    const asked = await session.next();
    expect(asked?.kind).toBe("worker.evidence.refresh");
    await session.send({
      ...message("worker.evidence.updated", {
        workId: "w7",
        attempt: 3,
        snapshot: attempt.deliver("second.json"),
      }),
      replyTo: asked?.id,
    });
    expect((await session.next())?.kind).toBe("conflict.proposed");
  };

  test(
    "takes the agent, its child and the process that left its group with it",
    async () => {
      const { session, pids } = await stubborn("killed");
      await session.killed();
      expect(await soon(isGone(pids))).toBe(true);
      expect(await soon(() => underWay().length === 0)).toBe(true);
      const [entry, ...more] = ended();
      expect(more).toEqual([]);
      expect(entry).toMatchObject({
        schema: "jig-harness-ended-attempt/v1",
        workId: "w7",
        attempt: 3,
        by: "guard",
        settingsDir: null,
      });
      expect(entry?.pids).toEqual(expect.arrayContaining(pids));
    },
    SLOW,
  );

  test(
    "is stood in for by the guard when the agent has no parent-death signal",
    async () => {
      const { session, pids } = await stubborn("guard-alone", {
        outlivesHarness: true,
      });
      await session.killed();
      expect(await soon(isGone(pids))).toBe(true);
      expect(await soon(() => underWay().length === 0)).toBe(true);
      expect(ended()).toMatchObject([{ by: "guard" }]);
    },
    SLOW,
  );

  test(
    "takes the agent with it when its guard is gone too",
    async () => {
      const { session, agent } = await stubborn("signal-alone");
      await killGuard(session);
      await session.killed();
      expect(await soon(isGone([agent]))).toBe(true);
      expect(underWay()).toHaveLength(1);
    },
    SLOW,
  );

  test(
    "has its leftovers ended and recorded by the next start, which then works",
    async () => {
      const { session, pids } = await stubborn("outlived", {
        outlivesHarness: true,
      });
      await killGuard(session);
      await session.killed();
      expect(pids.map(isAlive)).toEqual([true, true, true]);

      planAgent(suite, conflictPlan());
      const next = open("after-the-outlived");
      await next.session.send(handshake(installed, true));
      const answer = await next.session.next();
      expect(pids.map(isAlive)).toEqual([false, false, false]);
      expect(answer?.payload.ready).toBe(true);
      expect(underWay()).toEqual([]);
      const [entry] = ended();
      expect(entry).toMatchObject({ workId: "w7", by: "next-start" });
      expect(new Set(entry?.pids as number[])).toEqual(new Set(pids));

      await propose(next);
      await next.session.close();
      const ran = await next.session.ended();
      expectSpawnExit(ran, 0, "the start after a killed harness");
      expect(ran.stderr).toContain(
        "ended 3 processes left by attempt 3 of w7\n",
      );
    },
    SLOW,
  );

  test(
    "is told from one that still runs, whose attempt goes on",
    async () => {
      const { pids } = await stubborn("under-way");
      const other = open("beside-it");
      await other.session.send(handshake(installed, true));
      expect((await other.session.next())?.payload.ready).toBe(true);
      await other.session.close();
      expectSpawnExit(await other.session.ended(), 0, "a session beside it");
      expect(pids.map(isAlive)).toEqual([true, true, true]);
      expect([underWay().length, ended().length]).toEqual([1, 0]);
    },
    SLOW,
  );

  test("leaves a record nobody can read, which refuses the next start", async () => {
    mkdirSync(attempts, { recursive: true });
    const file = join(attempts, `${crypto.randomUUID()}.json`);
    writeFileSync(file, "{");
    const { session } = open("unreadable");
    await session.send(handshake(installed, true));
    const answer = await session.next();
    expect(answer).toMatchObject({
      kind: "error",
      payload: { code: "dependency-unavailable" },
    });
    expect(answer?.payload.reason).toContain(`${file} cannot be read`);
    const ran = await session.ended();
    expectSpawnExit(ran, 1, "a start beside an unreadable record");
    expect(session.printed.join("\n")).not.toContain('"ready"');
    expect(ran.stderr).toContain(file);
    expect(existsSync(file)).toBe(true);
    expect(agentLog(suite)).toEqual([]);
  });

  test("leaves nothing to settle after an attempt that ended by itself", async () => {
    const one = open("ordinary");
    await one.session.send(handshake(installed, true));
    await one.session.next();
    await one.session.send(one.attempt.order());
    const asked = await one.session.next();
    expect(asked?.kind).toBe("worker.evidence.refresh");
    // The agent ended, and the harness still runs.
    expect([underWay(), ended()]).toEqual([[], []]);
    expect(await soon(() => guardsOf(one.session.pid).length === 0)).toBe(true);
    await one.session.close();
    await one.session.ended();
    expect([underWay(), ended()]).toEqual([[], []]);
  });
});
