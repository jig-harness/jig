// What a harness killed by force leaves, with the real program: the isolated
// agent and everything in its isolation, a process outside it that carries the
// attempt's mark, and the attempt's temporary directory. The parent-death
// signal and the attempt's guard end them, and what outlives both is ended by
// the next start before it takes an order, or that start is refused.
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
import { skipsIsolation } from "./isolated-host.ts";
import {
  agentEvent,
  agentLog,
  conflictPlan,
  Dispatcher,
  guardsOf,
  handshake,
  isAlive,
  isolatedProcesses,
  isSleeping,
  message,
  newAttempt,
  planAgent,
  sleepingProcess,
} from "./session.ts";
import {
  declare,
  type Home,
  installInto,
  startSuite,
  type Suite,
} from "./suite.ts";

const ROOT = join(import.meta.dir, "..", "..", "..");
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

describe.skipIf(skipsIsolation("a killed harness"))("a killed harness", () => {
  let suite: Suite;
  let installed: Home;
  let attempts: string;
  let sessions: Dispatcher[] = [];
  let strays: number[] = [];
  let settlers: Bun.Subprocess[] = [];
  let directories: string[] = [];

  beforeAll(async () => {
    suite = await startSuite({ managed: true });
    const home = await installInto(suite, "leftovers");
    expectSpawnExit(home.ran, 0, "jig install");
    installed = home;
    attempts = join(dirname(home.recordFile), "attempts");
  }, SLOW);
  afterAll(() => suite?.stop());
  beforeEach(() => {
    declare(suite.forge, "managed");
    planAgent(suite, conflictPlan());
  });
  afterEach(async () => {
    for (const child of settlers) child.kill("SIGKILL");
    await Promise.all(settlers.map(({ exited }) => exited));
    settlers = [];
    for (const session of sessions) await session.killed();
    for (const pid of [...strays, ...isolatedProcesses(suite).map(Number)])
      kill(pid);
    sessions = [];
    strays = [];
    for (const dir of [...directories, attempts])
      rmSync(dir, { recursive: true, force: true });
    directories = [];
  });

  const jsonIn = (dir: string): Record<string, unknown>[] =>
    existsSync(dir)
      ? readdirSync(dir)
          .filter((name) => name.endsWith(".json"))
          .map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")))
          .filter(isRecord)
      : [];
  const underWay = () => jsonIn(attempts);
  const ended = () => jsonIn(join(attempts, "ended"));

  const open = (name: string) => {
    const attempt = newAttempt(suite, name);
    const session = new Dispatcher(suite, installed, attempt.root);
    sessions.push(session);
    return { attempt, session };
  };
  const shakeHands = async (session: Dispatcher): Promise<void> => {
    await session.send(handshake(installed, true));
    expect((await session.next())?.payload.ready).toBe(true);
  };
  /**
   * A managed attempt whose agent ignores the polite signal, left a process
   * outside its group, and has a stray: a process outside the isolation with
   * the attempt's mark, which never had a parent-death signal and ignores the
   * polite one.
   */
  const stubborn = async (name: string) => {
    planAgent(suite, {
      ...conflictPlan(),
      stays: "until killed",
      leaves: "an unmarked process",
    });
    const { attempt, session } = open(name);
    await shakeHands(session);
    await session.send(attempt.order());
    await agentEvent(suite, "staying");
    const sleeps = agentLog(suite).flatMap(({ sleep }) => sleep ?? []);
    expect(sleeps).toHaveLength(2);
    const [record] = underWay();
    const directory = String(record?.directory);
    const sleep = `60.${crypto.getRandomValues(new Uint32Array(1))[0]}`;
    const stray = Bun.spawn(
      ["/bin/sh", "-c", `trap "" TERM; exec /bin/sleep ${sleep} 0`],
      { env: { JIG_WORKER_ATTEMPT: String(record?.mark) } },
    ).pid;
    strays.push(stray);
    directories.push(directory);
    expect(await soon(() => isSleeping(sleep))).toBe(true);
    process.kill(stray, "SIGTERM");
    const isAgentThere = () =>
      isolatedProcesses(suite).length > 0 || sleeps.some(isSleeping);
    expect([isAgentThere(), isAlive(stray)]).toEqual([true, true]);
    expect(existsSync(join(directory, "git"))).toBe(true);
    return { session, stray, directory, isAgentThere, sleeps };
  };
  const killGuard = async (session: Dispatcher): Promise<void> => {
    const guards = guardsOf(session.pid);
    expect(guards).toHaveLength(1);
    guards.forEach(kill);
    expect(await soon(() => !guards.some(isAlive))).toBe(true);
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
    "takes the agent, what it started and its temporary directory with it",
    async () => {
      const { session, stray, directory, isAgentThere, sleeps } =
        await stubborn("killed");
      const guards = guardsOf(session.pid);
      expect(guards).toHaveLength(1);
      const isolated = isolatedProcesses(suite);
      expect(isolated.length).toBeGreaterThan(0);
      const children = [...isolated, ...sleeps.map(sleepingProcess), stray];
      expect(children).not.toContain(undefined);
      await session.killed();
      expect(
        await soon(
          () =>
            !isAgentThere() &&
            children.every((pid) => pid !== undefined && !isAlive(pid)),
        ),
      ).toBe(true);
      // The guard unlinks the active record after writing the ended record.
      // Poll only for its name, since opening it would race with that unlink.
      expect(
        await soon(
          () =>
            !readdirSync(attempts).some((name) => name.endsWith(".json")) &&
            !guards.some(isAlive),
        ),
      ).toBe(true);
      expect(existsSync(directory)).toBe(false);
      const [entry, ...more] = ended();
      expect(more).toEqual([]);
      expect(entry).toMatchObject({
        schema: "jig-harness-ended-attempt/v1",
        ...{ workId: "w7", attempt: 3, by: "guard", directory },
        pids: expect.arrayContaining([stray]),
      });
    },
    SLOW,
  );

  test(
    "takes the agent with it when its guard is gone too",
    async () => {
      const { session, isAgentThere } = await stubborn("signal-alone");
      await killGuard(session);
      await session.killed();
      expect(await soon(() => !isAgentThere())).toBe(true);
      expect(underWay()).toHaveLength(1);
    },
    SLOW,
  );

  test(
    "has its leftovers ended and recorded by the next start, which then works",
    async () => {
      const { session, stray, directory, isAgentThere } =
        await stubborn("outlived");
      await killGuard(session);
      await session.killed();
      expect(await soon(() => !isAgentThere())).toBe(true);
      expect([isAlive(stray), existsSync(directory)]).toEqual([true, true]);

      planAgent(suite, conflictPlan());
      const next = open("after-the-outlived");
      await shakeHands(next.session);
      expect([isAlive(stray), existsSync(directory)]).toEqual([false, false]);
      expect(underWay()).toEqual([]);
      expect(ended()).toMatchObject([
        { workId: "w7", by: "next-start", pids: [stray], directory },
      ]);

      await propose(next);
      await next.session.close();
      const ran = await next.session.ended();
      expectSpawnExit(ran, 0, "the start after a killed harness");
      expect(ran.stderr).toContain("ended 1 process left by attempt 3 of w7\n");
    },
    SLOW,
  );

  async function pauseSettler(file: string, operation: "linkSync" | "rmSync") {
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "--eval",
        `
        import { spyOn } from "bun:test";
        import * as fs from "node:fs";
        const [file, operation] = process.argv.slice(1);
        const original = fs[operation];
        spyOn(fs, operation).mockImplementation((...args) => {
          if (operation === "linkSync") original(...args);
          const path = operation === "linkSync" ? args[1] : args[0];
          if (path === file + ".settling") {
            console.log("holding lock");
            process.kill(process.pid, "SIGSTOP");
          }
          if (operation === "rmSync") original(...args);
        });
        const { settleLeftovers } = await import("./packages/harness/src/leftovers.ts");
        await settleLeftovers(${JSON.stringify(attempts)}, console.log);
      `,
        file,
        operation,
      ],
      { cwd: ROOT, stdout: "pipe", stderr: "inherit" },
    );
    settlers.push(child);
    const reader = child.stdout.getReader();
    try {
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain("holding lock");
    } finally {
      reader.releaseLock();
    }
    return child;
  }

  async function killSettler(child: Bun.Subprocess) {
    child.kill("SIGKILL");
    await child.exited;
    expect(child.signalCode).toBe("SIGKILL");
  }

  test(
    "a SIGKILL during lock reclaim leaves the next harness free to run an agent",
    async () => {
      const { session, stray, directory, isAgentThere } =
        await stubborn("cut-reclaim");
      await killGuard(session);
      await session.killed();
      expect(await soon(() => !isAgentThere())).toBe(true);
      const [record] = readdirSync(attempts).filter((name) =>
        name.endsWith(".json"),
      );
      expect(record).toBeDefined();
      const file = join(attempts, String(record));
      const holder = await pauseSettler(file, "linkSync");
      const competing = open("while-cleaner-lives");
      await competing.session.send(handshake(installed, true));
      expect(await competing.session.next()).toMatchObject({
        kind: "error",
        payload: {
          reason: expect.stringContaining("being settled by another process"),
        },
      });
      expectSpawnExit(await competing.session.ended(), 1);
      expect([existsSync(file), isAlive(stray)]).toEqual([true, true]);
      await killSettler(holder);

      const reclaimer = await pauseSettler(file, "rmSync");
      await killSettler(reclaimer);
      expect(existsSync(`${file}.settling`)).toBe(true);

      planAgent(suite, conflictPlan());
      const next = open("after-reclaimer-was-killed");
      await shakeHands(next.session);
      await propose(next);
      await next.session.close();
      expectSpawnExit(await next.session.ended(), 0);
      expect([existsSync(file), existsSync(directory), isAlive(stray)]).toEqual(
        [false, false, false],
      );
    },
    SLOW,
  );

  test(
    "is told from one that still runs, whose attempt goes on",
    async () => {
      const { stray, directory, isAgentThere } = await stubborn("under-way");
      const other = open("beside-it");
      await shakeHands(other.session);
      await other.session.close();
      expectSpawnExit(await other.session.ended(), 0, "a session beside it");
      expect([isAgentThere(), isAlive(stray)]).toEqual([true, true]);
      expect(existsSync(directory)).toBe(true);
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

  test(
    "leaves nothing to settle after an attempt that ended by itself",
    async () => {
      const one = open("ordinary");
      await shakeHands(one.session);
      await propose(one);
      await one.session.close();
      expectSpawnExit(await one.session.ended(), 0, "an ordinary attempt");
      expect([underWay(), ended()]).toEqual([[], []]);
      expect(await soon(() => guardsOf(one.session.pid).length === 0)).toBe(
        true,
      );
    },
    SLOW,
  );
});
