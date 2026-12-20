// What a real killed harness cannot show about settling an earlier attempt: a
// process that cannot be ended, a harness number that was used again, another
// boot or pid namespace, and a settings directory that is not the attempt's.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Defect } from "../../../plugin/shared/outcome.ts";
import type { AttemptRecord } from "../../../packages/harness/src/attempts.ts";
import { guardedAttempt } from "../../../packages/harness/src/guard.ts";
import { settleLeftovers } from "../../../packages/harness/src/leftovers.ts";
import { markId } from "../../../packages/harness/src/marked.ts";
import { dyingWithHarness } from "../../../packages/harness/src/parent-death.ts";
import { thisProcess } from "../../../packages/harness/src/proc.ts";
import { guardsOf, isAlive } from "./session.ts";

describe.skipIf(process.platform !== "linux")("settling an attempt", () => {
  let dir: string;
  let attempts: string;
  let said: string[];
  let children: Bun.Subprocess[] = [];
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
    settingsDir: string | null = null,
  ): string => {
    const file = join(attempts, `${id}.json`);
    const record: AttemptRecord = {
      schema: "jig-harness-attempt/v1",
      mark: id,
      workId: "w9",
      attempt: 4,
      startedAtMs: 1,
      harness: { ...thisProcess(), ...harness },
      settingsDir,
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

  test.each([
    ["that still runs", {}],
    ["in another pid namespace", { pidNamespace: "pid:[1]", startTicks: 1 }],
  ])("leaves the attempt of a harness %s alone", async (_, harness) => {
    const id = randomUUID();
    const pid = marked(id);
    const file = recorded(id, harness);
    expect(await settle()).toBeUndefined();
    expect([existsSync(file), isAlive(pid)]).toEqual([true, true]);
    expect(said).toEqual([]);
  });

  test("removes the settings directory that is the attempt's own", async () => {
    const id = randomUUID();
    const settings = join(dir, `jig-agy-settings-${id}`);
    mkdirSync(settings);
    writeFileSync(join(settings, "settings.json"), "{}");
    recorded(id, RECYCLED, settings);
    expect(await settle()).toBeUndefined();
    expect(existsSync(settings)).toBe(false);
    expect(endedOf(id)).toMatchObject({ pids: [], settingsDir: settings });
  });

  test("removes no directory another name leads to, and refuses", async () => {
    const id = randomUUID();
    const other = join(dir, "somebody-elses");
    mkdirSync(other);
    const link = join(dir, `jig-agy-settings-${id}`);
    symlinkSync(other, link);
    for (const [path, why] of [
      [other, "not the attempt's own"],
      [`jig-agy-settings-${id}`, "not the attempt's own"],
      [link, "not a directory"],
    ] as const) {
      const file = recorded(id, RECYCLED, path);
      expect((await settle())?.reason, path).toContain(why);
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
  });

  test("a guard that ends early is told, and the attempt still ends", async () => {
    const guarded = guardedAttempt(
      attempts,
      { workId: "w9", attempt: 4 },
      false,
      (line) => said.push(line),
    );
    if (!guarded.ok) throw new Defect(guarded.reason);
    const id = markId(guarded.value.mark);
    const file = join(attempts, `${id}.json`);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
      workId: "w9",
      attempt: 4,
      harness: thisProcess(),
      settingsDir: null,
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
  expect(dyingWithHarness("/bin/agent", ["-p"], "/nowhere/setpriv")).toBe(
    undefined,
  );
  expect(dyingWithHarness("/bin/agent", ["-p"], process.execPath)).toEqual({
    program: process.execPath,
    args: ["--pdeathsig", "KILL", "--", "/bin/agent", "-p"],
  });
});
