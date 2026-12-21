// What a real killed harness cannot show about settling an earlier attempt: a
// process that cannot be ended, a harness number that was used again, another
// boot or pid namespace, a directory
// that is not the attempt's, and two who settle the same attempt.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { Defect } from "../../../plugin/shared/outcome.ts";
import type { AttemptRecord } from "../../../packages/harness/src/attempts.ts";
import {
  GUARD_COMMAND,
  guardedAttempt,
} from "../../../packages/harness/src/guard.ts";
import { settleLeftovers } from "../../../packages/harness/src/leftovers.ts";
import { markId } from "../../../packages/harness/src/marked.ts";
import {
  dyingWithHarness,
  startFailureOf,
} from "../../../packages/harness/src/parent-death.ts";
import { removeWritten } from "../../../packages/harness/src/paths.ts";
import {
  startOf,
  thisProcess,
  type ProcessIdentity,
} from "../../../packages/harness/src/proc.ts";
import { selfCommand } from "../../../packages/harness/src/self.ts";
import { guardsOf, isAlive } from "./session.ts";

const ROOT = join(import.meta.dir, "..", "..", "..");

describe.skipIf(process.platform !== "linux")("settling an attempt", () => {
  let dir: string;
  let attempts: string;
  let said: string[];
  let children: Bun.Subprocess[] = [];
  let loose: number[] = [];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "jig-attempts-"));
    attempts = join(dir, "attempts");
    mkdirSync(attempts);
    said = [];
  });
  afterEach(async () => {
    for (const child of children) child.kill("SIGKILL");
    await Promise.all(children.map(({ exited }) => exited));
    children = [];
    for (const pid of loose) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // The test settled it.
      }
    }
    loose = [];
    rmSync(dir, { recursive: true, force: true });
  });

  /** A process that carries the mark `id`. */
  const marked = (id: string): number => {
    const child = Bun.spawn(["/bin/sleep", "30"], {
      env: { JIG_WORKER_ATTEMPT: id },
    });
    children.push(child);
    return child.pid;
  };
  /** Records an attempt whose harness is this process, as `edit` changes it; returns its file. */
  const recorded = (
    id: string,
    harness: Partial<AttemptRecord["harness"]>,
    directory = join(dir, `jig-agent-${id}`),
  ): string => {
    const file = join(attempts, `${id}.json`);
    const record: AttemptRecord = {
      schema: "jig-harness-attempt/v1",
      mark: id,
      workId: "w9",
      attempt: 4,
      startedAtMs: 1,
      harness: { ...thisProcess(), ...harness },
      directory,
    };
    writeFileSync(file, JSON.stringify(record));
    return file;
  };
  /** A harness that had this process's number before it. */
  const RECYCLED = { startTicks: 1 };
  const settle = (limitMs?: number) =>
    settleLeftovers(attempts, (line) => said.push(line), limitMs);
  const endedOf = (id: string): unknown =>
    JSON.parse(readFileSync(join(attempts, "ended", `${id}.json`), "utf8"));

  test.each<[string, () => true]>([
    ["does nothing", () => true],
    [
      "is not permitted",
      () => {
        throw Object.assign(new Error("not permitted"), { code: "EPERM" });
      },
    ],
  ])("is refused, by name, when a signal %s", async (_, signal) => {
    const id = randomUUID();
    const pid = marked(id);
    const file = recorded(id, RECYCLED);
    const kill = spyOn(process, "kill").mockImplementation(signal);
    try {
      const refusal = await settle(50);
      expect(refusal).toMatchObject({ code: "dependency-unavailable" });
      expect(refusal?.reason).toBe(
        `process ${pid} left by attempt 4 of w9 could not be ended`,
      );
    } finally {
      kill.mockRestore();
    }
    expect([existsSync(file), isAlive(pid)]).toEqual([true, true]);
    expect(readdirSync(attempts)).toEqual([`${id}.json`]);
    expect(said).toEqual([]);
  });

  test.each([
    ["whose number another process has now", RECYCLED],
    ["of an earlier boot", { bootId: randomUUID() }],
  ])("ends what a harness %s left", async (_, harness) => {
    const id = randomUUID();
    const pid = marked(id);
    const file = recorded(id, harness);
    expect(await settle()).toBeUndefined();
    expect([existsSync(file), isAlive(pid)]).toEqual([false, false]);
    expect(endedOf(id)).toMatchObject({
      workId: "w9",
      attempt: 4,
      by: "next-start",
      pids: [pid],
    });
    expect(said).toEqual(["ended 1 process left by attempt 4 of w9"]);
  });

  test("leaves the attempt of a harness that still runs alone", async () => {
    const id = randomUUID();
    const pid = marked(id);
    const file = recorded(id, {});
    expect(await settle()).toBeUndefined();
    expect([existsSync(file), isAlive(pid), said]).toEqual([true, true, []]);
  });

  test("reclaims a settling lock whose owner is gone", async () => {
    const id = randomUUID();
    const pid = marked(id);
    const file = recorded(id, RECYCLED);
    writeFileSync(
      `${file}.settling`,
      JSON.stringify({ ...thisProcess(), ...RECYCLED }),
    );
    expect(await settle()).toBeUndefined();
    expect([
      existsSync(file),
      existsSync(`${file}.settling`),
      isAlive(pid),
    ]).toEqual([false, false, false]);
  });

  test("respects an earlier harness's reclaimer, and outlives one that was cut off", async () => {
    const id = randomUUID();
    const pid = marked(id);
    const file = recorded(id, RECYCLED);
    const reclaim = `${file}.settling.reclaim`;
    writeFileSync(
      `${file}.settling`,
      JSON.stringify({ ...thisProcess(), ...RECYCLED }),
    );
    mkdirSync(reclaim);
    expect((await settle(500))?.reason).toContain(
      "reclaiming process that did not finish",
    );
    expect([existsSync(file), existsSync(reclaim), isAlive(pid)]).toEqual([
      true,
      true,
      true,
    ]);

    const old = new Date(Date.now() - 60_000);
    utimesSync(reclaim, old, old);
    expect(await settle()).toBeUndefined();
    expect([existsSync(file), existsSync(reclaim), isAlive(pid)]).toEqual([
      false,
      false,
      false,
    ]);
    expect(readdirSync(attempts)).toEqual(["ended"]);
  });

  test("ends a surviving group after its recorded leader is gone", async () => {
    const leader = Bun.spawn(
      ["/bin/sh", "-c", "sleep 30 >/dev/null 2>&1 & printf '%s' $!"],
      { detached: true, stdout: "pipe" },
    );
    const startTicks = startOf(leader.pid);
    expect(startTicks).toBeDefined();
    const child = Number(await new Response(leader.stdout).text());
    loose.push(child);
    await leader.exited;
    expect(isAlive(child)).toBe(true);
    const id = randomUUID();
    const file = recorded(id, RECYCLED);
    const record = JSON.parse(readFileSync(file, "utf8")) as AttemptRecord;
    writeFileSync(
      file,
      JSON.stringify({
        ...record,
        agent: { ...thisProcess(), pid: leader.pid, startTicks },
      }),
    );
    expect(await settle()).toBeUndefined();
    expect(isAlive(child)).toBe(false);
    expect(endedOf(id)).toMatchObject({ pids: [child] });
  });

  test.each<[string, (startTicks: number) => Partial<ProcessIdentity>]>([
    ["was recorded in an earlier boot", () => ({ bootId: randomUUID() })],
    [
      "records a number another leader has now",
      (startTicks) => ({ startTicks: startTicks + 1 }),
    ],
    [
      "was recorded in another pid namespace",
      () => ({ pidNamespace: "pid:[1]" }),
    ],
  ])("leaves an unrelated group alone when the leader %s", async (_, other) => {
    const leader = Bun.spawn(["/bin/sleep", "30"], { detached: true, env: {} });
    loose.push(leader.pid);
    const startTicks = startOf(leader.pid);
    expect(startTicks).toBeDefined();
    const id = randomUUID();
    const file = recorded(id, RECYCLED);
    const record = JSON.parse(readFileSync(file, "utf8")) as AttemptRecord;
    writeFileSync(
      file,
      JSON.stringify({
        ...record,
        agent: {
          ...thisProcess(),
          pid: leader.pid,
          startTicks,
          ...other(startTicks ?? 0),
        },
      }),
    );
    expect(await settle()).toBeUndefined();
    expect([existsSync(file), isAlive(leader.pid)]).toEqual([false, true]);
  });

  test("retains the record when the agent's group cannot be signalled", async () => {
    const leader = Bun.spawn(
      ["/bin/sh", "-c", "sleep 30 >/dev/null 2>&1 & printf '%s' $!"],
      { detached: true, stdout: "pipe", env: {} },
    );
    const startTicks = startOf(leader.pid);
    expect(startTicks).toBeDefined();
    const child = Number(await new Response(leader.stdout).text());
    loose.push(child);
    await leader.exited;
    expect(isAlive(child)).toBe(true);
    const id = randomUUID();
    const file = recorded(id, RECYCLED);
    const record = JSON.parse(readFileSync(file, "utf8")) as AttemptRecord;
    writeFileSync(
      file,
      JSON.stringify({
        ...record,
        agent: { ...thisProcess(), pid: leader.pid, startTicks },
      }),
    );
    const original = process.kill.bind(process);
    const kill = spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (typeof pid === "number" && pid < 0)
        throw Object.assign(new Error("not permitted"), { code: "EPERM" });
      return original(pid, signal);
    });
    try {
      const refusal = await settle(50);
      expect(refusal).toMatchObject({ code: "dependency-unavailable" });
      expect(refusal?.reason).toBe(
        "the process group of attempt 4 of w9 could not be ended (EPERM)",
      );
    } finally {
      kill.mockRestore();
    }
    expect([existsSync(file), isAlive(child)]).toEqual([true, true]);
    expect(said).toEqual([]);
  });

  test("refuses a harness in another pid namespace", async () => {
    const id = randomUUID();
    const pid = marked(id);
    const file = recorded(id, { pidNamespace: "pid:[1]", startTicks: 1 });
    expect(await settle()).toMatchObject({ code: "dependency-unavailable" });
    expect([existsSync(file), isAlive(pid)]).toEqual([true, true]);
    expect(said).toEqual([]);
  });

  test("records together what two who settled it ended", async () => {
    const id = randomUUID();
    const directory = join(dir, `jig-agent-${id}`);
    mkdirSync(directory);
    const first = marked(id);
    recorded(id, RECYCLED, directory);
    expect(await settle()).toBeUndefined();
    const second = marked(id);
    recorded(id, RECYCLED, directory);
    expect(await settle()).toBeUndefined();
    recorded(id, RECYCLED, directory);
    expect(await settle()).toBeUndefined();
    expect(endedOf(id)).toMatchObject({ pids: [first, second], directory });
  });

  test("is refused where no attempt can be recorded", async () => {
    chmodSync(attempts, 0o500);
    try {
      expect((await settle())?.reason).toBe(
        `attempts cannot be recorded and looked up in ${attempts} (EACCES)`,
      );
    } finally {
      chmodSync(attempts, 0o700);
    }
  });

  test("records the processes it ended although the directory stays", async () => {
    const id = randomUUID();
    const pid = marked(id);
    recorded(id, RECYCLED, join(dir, "somebody-elses"));
    // What cannot run any more does not keep new work from starting.
    expect(await settle()).toBeUndefined();
    expect(said.join("\n")).toContain("not the attempt's own");
    expect(endedOf(id)).toMatchObject({ pids: [pid], directory: null });
  });

  test("removes the temporary directory that is the attempt's own", async () => {
    const id = randomUUID();
    const directory = join(dir, `jig-agent-${id}`);
    // An agent can take the right to write from what it made.
    const kept = join(directory, "git", "kept");
    mkdirSync(join(kept, "below"), { recursive: true });
    chmodSync(kept, 0o500);
    recorded(id, RECYCLED, directory);
    expect(await settle()).toBeUndefined();
    expect(existsSync(directory)).toBe(false);
    expect(endedOf(id)).toMatchObject({ pids: [], directory });
  });

  test("removes a directory nested until its path is too long to use", async () => {
    const id = randomUUID();
    const directory = join(dir, `jig-agent-${id}`);
    mkdirSync(directory);
    const nest =
      "for n in $(seq 60); do mkdir $1 && cd $1 || exit 1; done; echo x > f; chmod 500 .";
    const nested = Bun.spawnSync(
      ["/bin/bash", "-c", nest, "nest", "n".repeat(100)],
      { cwd: directory },
    );
    expectSpawnExit(nested, 0, "nesting directories");
    recorded(id, RECYCLED, directory);
    expect(await settle()).toBeUndefined();
    expect(existsSync(directory)).toBe(false);
    expect(endedOf(id)).toMatchObject({ directory });
  });

  test("goes on where an earlier start ran out of time to remove a directory", () => {
    const directory = join(dir, `jig-agent-${randomUUID()}`);
    mkdirSync(join(directory, ".1", "a", "b"), { recursive: true });
    writeFileSync(join(directory, ".1", "a", "b", "file"), "");
    expect(removeWritten(directory, 0)).toBe(false);
    expect(existsSync(directory)).toBe(true);
    expect(removeWritten(directory)).toBe(true);
    expect(existsSync(directory)).toBe(false);
  });

  test("removes one directory from several processes at once", async () => {
    const paths = join(ROOT, "packages/harness/src/paths.ts");
    const directory = join(dir, `jig-agent-${randomUUID()}`);
    for (let n = 0; n < 2_000; n += 1)
      mkdirSync(join(directory, `${n % 40}`, `${n}`, "a"), { recursive: true });
    const remove = () =>
      Bun.spawn(
        [
          process.execPath,
          "-e",
          `const { removeWritten } = await import(${JSON.stringify(paths)});
           process.exit(removeWritten(${JSON.stringify(directory)}) ? 0 : 1);`,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
    for (const child of [remove(), remove(), remove()]) {
      const stderr = await new Response(child.stderr).text();
      expectSpawnExit(
        { exitCode: await child.exited, stdout: "", stderr },
        0,
        "a remover",
      );
    }
    expect(existsSync(directory)).toBe(false);
  });

  test.each([
    ["leaves a later process with the agent's number alone", 1, true],
    ["ends the group of the agent it was told", 0, false],
  ])("a guard %s", async (_, off, survives) => {
    const id = randomUUID();
    const file = recorded(id, RECYCLED);
    const leader = Bun.spawn(["/bin/sleep", "30"], { detached: true, env: {} });
    children.push(leader);
    const [program = "", ...args] = selfCommand([GUARD_COMMAND, file]);
    const guard = Bun.spawn([program, ...args], {
      env: {},
      stdin: new Blob([`${leader.pid} ${Number(startOf(leader.pid)) - off}\n`]),
      stderr: "pipe",
    });
    const stderr = await new Response(guard.stderr).text();
    expectSpawnExit(
      { exitCode: await guard.exited, stdout: "", stderr },
      0,
      "the guard",
    );
    expect(existsSync(file)).toBe(false);
    expect(isAlive(leader.pid)).toBe(survives);
  });

  test("removes a link and leaves what it leads to alone", () => {
    const other = join(dir, "somebody-elses");
    mkdirSync(join(other, "kept"), { recursive: true });
    const directory = join(dir, `jig-agent-${randomUUID()}`);
    mkdirSync(join(directory, "a"), { recursive: true });
    symlinkSync(other, join(directory, "a", "inside"));
    const link = join(dir, "link");
    symlinkSync(other, link);
    expect([removeWritten(directory), removeWritten(link)]).toEqual([
      true,
      true,
    ]);
    expect([existsSync(directory), existsSync(link)]).toEqual([false, false]);
    expect(existsSync(join(other, "kept"))).toBe(true);
  });

  test("removes no directory another name leads to, and says so", async () => {
    const id = randomUUID();
    const other = join(dir, "somebody-elses");
    mkdirSync(other);
    const link = join(dir, `jig-agent-${id}`);
    symlinkSync(other, link);
    for (const [path, why] of [
      [other, "not the attempt's own"],
      [`jig-agent-${id}`, "not the attempt's own"],
      [link, "not a directory"],
    ] as const) {
      const file = recorded(id, RECYCLED, path);
      said = [];
      expect(await settle(), path).toBeUndefined();
      expect(said.join("\n"), path).toContain(why);
      expect([existsSync(other), existsSync(link)]).toEqual([true, true]);
      expect(existsSync(file)).toBe(true);
    }
  });

  test("is done for every other attempt when one record cannot be read", async () => {
    const id = randomUUID();
    const pid = marked(id);
    const file = recorded(id, RECYCLED);
    const stranger = join(attempts, "notes.json");
    writeFileSync(stranger, readFileSync(file));
    expect((await settle())?.reason).toContain(stranger);
    expect([existsSync(file), isAlive(pid)]).toEqual([false, false]);
    // Every record in the way is named, the first one as the refusal.
    const another = join(attempts, "more.json");
    writeFileSync(another, "{");
    const refused = (await settle())?.reason ?? "";
    const named = [refused, ...said.slice(1)].join("\n");
    expect(named).toContain(stranger);
    expect(named).toContain(another);
  });

  test("a guard that ends early is told, and the attempt still ends", async () => {
    const guarded = guardedAttempt(
      attempts,
      { workId: "w9", attempt: 4 },
      (line) => said.push(line),
    );
    if (!guarded.ok) throw new Defect(guarded.reason);
    const id = markId(guarded.value.mark);
    const file = join(attempts, `${id}.json`);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
      workId: "w9",
      attempt: 4,
      harness: thisProcess(),
      directory: guarded.value.directory,
    });
    const [guard] = guardsOf(process.pid);
    expect(guard).toBeDefined();
    process.kill(Number(guard), "SIGKILL");
    const until = performance.now() + 5_000;
    while (said.length === 0 && performance.now() < until) await Bun.sleep(10);
    expect(said.join("\n")).toContain("guard ended early (SIGKILL)");
    guarded.value.end();
    expect(existsSync(file)).toBe(false);
  });

  test("keeps the newest fifty records of what was ended", async () => {
    const ended = join(attempts, "ended");
    mkdirSync(ended);
    for (let n = 0; n < 55; n += 1) writeFileSync(join(ended, `${n}.json`), "");
    const id = randomUUID();
    recorded(id, RECYCLED);
    expect(await settle()).toBeUndefined();
    expect(readdirSync(ended)).toHaveLength(50);
    expect(endedOf(id)).toMatchObject({ pids: [] });
  });
});

test("a program is tied to the harness only where setpriv is", () => {
  expect(dyingWithHarness("/bin/agent", ["-p"], "/nowhere/setpriv")).toEqual({
    program: "/bin/agent",
    args: ["-p"],
    problem: expect.stringContaining("setpriv"),
  });
  expect(dyingWithHarness("/bin/agent", ["-p"], process.execPath)).toEqual({
    program: process.execPath,
    args: ["--pdeathsig", "KILL", "--", "/bin/agent", "-p"],
  });
});

test.skipIf(process.platform !== "linux")(
  "a program setpriv cannot start never started",
  async () => {
    const { program, args } = dyingWithHarness("/nowhere/agent", []);
    const ran = Bun.spawnSync([program, ...args], { env: {}, stderr: "pipe" });
    expectSpawnExit(ran, 127, "setpriv without a program to become");
    const end = {
      code: ran.exitCode,
      signal: null,
      stdout: "",
      stderr: ran.stderr.toString(),
    };
    expect(startFailureOf(end).failure).toContain("/nowhere/agent");
    // A program's own exit code stays what it is.
    expect(startFailureOf({ ...end, stderr: "no" }).failure).toBeUndefined();
    expect(startFailureOf({ ...end, code: 1 }).failure).toBeUndefined();
  },
);
