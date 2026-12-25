/**
 * drive-pr suite: a process group counts as the pass's only while its number
 * can still be the pass's. A stranger that got the pass's pid is never
 * signalled.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  pendingPassStart,
  pendingTasks,
  stopPendingTasks,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/pass-processes.ts";

const linux = process.platform === "linux";

/** A live process that leads its own group, as a pass and as a stranger does. */
function groupLeader(): { pid: number; start: number; ended: () => boolean } {
  const child = Bun.spawn(["sleep", "60"], { detached: true });
  const start = pendingPassStart(child.pid);
  if (start === undefined) throw new Error("the child's start was unreadable");
  leaders.push(child);
  return {
    pid: child.pid,
    start,
    ended: () => child.exitCode !== null || child.signalCode !== null,
  };
}
const leaders: ReturnType<typeof Bun.spawn>[] = [];

afterEach(async () => {
  for (const child of leaders.splice(0)) {
    child.kill("SIGKILL");
    await child.exited;
  }
});

describe.skipIf(!linux)(
  "a stranger at the pid of a pass that has ended",
  () => {
    it("is never signalled, and does not count as the pass's", async () => {
      const stranger = groupLeader();
      // The pass had this pid too, and started earlier.
      const pass = { token: "", pgid: stranger.pid, start: stranger.start - 1 };
      expect(await pendingTasks(pass)).toEqual({ tasks: [] });
      expect(await stopPendingTasks(pass)).toBeNull();
      await Bun.sleep(50);
      expect(stranger.ended()).toBe(false);
    }, 30_000);

    it("withholds the answer when the pass's own start is unknown", async () => {
      const holder = groupLeader();
      const pass = { token: "", pgid: holder.pid, start: undefined };
      expect(await stopPendingTasks(pass)).toEqual({
        unknown: expect.stringContaining(`pid ${holder.pid}`),
      });
      expect(holder.ended()).toBe(false);
    }, 30_000);

    it("is told from the pass's own leader, which is ended", async () => {
      const own = groupLeader();
      const pass = { token: "", pgid: own.pid, start: own.start };
      expect(await stopPendingTasks(pass)).toBeNull();
      await Bun.sleep(50);
      expect(own.ended()).toBe(true);
    }, 30_000);
  },
);

describe.skipIf(!linux)("a pass's process group where no /proc answers", () => {
  it("is never signalled, and withholds the answer while it has a member", async () => {
    // Its leader exits at once and leaves a member, as a stranger's can.
    const leader = Bun.spawn(
      ["sh", "-c", "sleep 30 >/dev/null 2>&1 & echo $!"],
      {
        detached: true,
        stdout: "pipe",
      },
    );
    const member = Number((await new Response(leader.stdout).text()).trim());
    await leader.exited;
    if (!Number.isSafeInteger(member) || member <= 1)
      throw new Error("the member's pid was unreadable");
    const script = [
      `const { stopPendingTasks } = await import(${JSON.stringify(join(import.meta.dir, "../../../packages/harness/src/skills/drive-pr/lib/driver/pass-processes.ts"))});`,
      'Object.defineProperty(process, "platform", { value: "darwin" });',
      "const signalled = [];",
      "process.kill = (pid) => { signalled.push(pid); return true; };",
      `const left = await stopPendingTasks({ token: "", pgid: ${leader.pid}, start: undefined });`,
      "console.log(JSON.stringify({ left, signalled }));",
    ].join("\n");
    const probe = Bun.spawnSync([process.execPath, "-e", script], {
      env: { ...process.env, DRIVE_PR_PROC_ROOT: "/nonexistent" },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 40_000,
    });
    process.kill(member, "SIGKILL");
    const stdout = probe.stdout.toString();
    expectSpawnExit(
      { exitCode: probe.exitCode, stdout, stderr: probe.stderr.toString() },
      0,
    );
    expect(JSON.parse(stdout)).toEqual({
      left: { unknown: expect.stringContaining(`pid ${member} (sleep)`) },
      signalled: [],
    });
  }, 60_000);
});

describe.skipIf(!linux)("a pass's process group once it was seen empty", () => {
  let root = "";
  const before = process.env.DRIVE_PR_PROC_ROOT;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pass-group-"));
    process.env.DRIVE_PR_PROC_ROOT = root;
  });
  afterEach(() => {
    if (before === undefined) delete process.env.DRIVE_PR_PROC_ROOT;
    else process.env.DRIVE_PR_PROC_ROOT = before;
    rmSync(root, { recursive: true, force: true });
  });
  const list = (
    pid: number,
    group: number,
    start: number,
    parent = 1,
  ): void => {
    const dir = join(root, String(pid));
    mkdirSync(dir);
    const rest = [...Array<string>(16).fill("0"), String(start)];
    writeFileSync(
      join(dir, "stat"),
      `${pid} (helper) S ${parent} ${group} ${rest.join(" ")}\n`,
    );
    writeFileSync(join(dir, "environ"), "OTHER=value\0");
  };

  it("no longer claims a process that joins a group of that number", async () => {
    const pass = { token: "fixture", pgid: 77, start: 5 };
    list(80, 77, 6);
    writeFileSync(
      join(root, "80", "environ"),
      "JIG_DRIVE_PASS_TOKEN=fixture\0",
    );
    // The pass's leader has gone; its group still has a member.
    expect(await pendingTasks(pass)).toMatchObject({ tasks: [{ pid: 80 }] });
    rmSync(join(root, "80"), { recursive: true });
    list(81, 81, 6);
    expect(await pendingTasks(pass)).toEqual({ tasks: [] });
    list(82, 77, 9);
    expect(await pendingTasks(pass)).toEqual({ tasks: [] });
    expect(readFileSync(join(root, "82", "stat"), "utf8")).toContain(" 77 ");
  });

  it("is not trusted by its number alone when its leader has gone", async () => {
    const pass = { token: "fixture", pgid: 77, start: 5 };
    list(80, 77, 6);
    // The group may have emptied and its number gone to a stranger's before
    // this first look.
    expect(await pendingTasks(pass)).toEqual({
      unknown: expect.stringContaining("pid 80 (program unreadable)"),
    });
    // A member with the pass's token shows that the group never emptied.
    list(81, 77, 6);
    writeFileSync(
      join(root, "81", "environ"),
      "JIG_DRIVE_PASS_TOKEN=fixture\0",
    );
    expect(await pendingTasks(pass)).toMatchObject({
      tasks: [{ pid: 81 }, { pid: 80 }],
    });
  });

  it("is not the pass's when a stranger gets the leader's pid during the look", async () => {
    // The process listed first holds the look up at a pipe until the pass's
    // pid, which nobody held when the look began, belongs to a stranger.
    for (const pid of [77, 78]) mkdirSync(join(root, String(pid)));
    const [first, leader] = readdirSync(root).map(Number);
    if (first === undefined || leader === undefined) throw new Error("no list");
    rmSync(join(root, String(first)), { recursive: true });
    rmSync(join(root, String(leader)), { recursive: true });
    list(first, first, 6);
    mkdirSync(join(root, String(leader)));
    const stat = join(root, "stranger-stat");
    symlinkSync(stat, join(root, String(leader), "stat"));
    writeFileSync(join(root, String(leader), "environ"), "OTHER=value\0");
    const pipe = join(root, String(first), "environ");
    rmSync(pipe);
    const made = Bun.spawnSync(["mkfifo", pipe]);
    expectSpawnExit(
      { exitCode: made.exitCode, stdout: null, stderr: made.stderr.toString() },
      0,
    );
    expect(
      readdirSync(root)
        .filter((n) => /^\d+$/.test(n))
        .map(Number),
    ).toEqual([first, leader]);
    const rest = [...Array<string>(16).fill("0"), "9"].join(" ");
    const line = `${leader} (stranger) S 1 ${leader} ${rest}`;
    const writer = Bun.spawn([
      "sh",
      "-c",
      'exec 3>"$1"; rm "$1"; : >"$1"; printf "%s\\n" "$2" >"$3"; exec 3>&-',
      "sh",
      pipe,
      line,
      stat,
    ]);
    const pass = { token: "fixture", pgid: leader, start: 5 };
    const scan = await pendingTasks(pass);
    await writer.exited;
    // The next look sees the stranger's start and rules it out.
    expect(scan).toEqual({ tasks: [] });
  }, 30_000);

  it.each([0, 1])(
    "never signals group %i",
    async (pgid) => {
      list(80, pgid, 6);
      writeFileSync(
        join(root, "80", "environ"),
        "JIG_DRIVE_PASS_TOKEN=fixture\0",
      );
      const signalled: number[] = [];
      const kill = spyOn(process, "kill").mockImplementation((pid) => {
        signalled.push(pid);
        rmSync(join(root, "80"), { recursive: true, force: true });
        return true;
      });
      try {
        const pass = { token: "fixture", pgid, start: 5 };
        expect(await stopPendingTasks(pass)).toBeNull();
      } finally {
        kill.mockRestore();
      }
      expect(signalled).toEqual([80]);
    },
    30_000,
  );

  it("still rules out an unreadable process below an unrelated one", async () => {
    const pass = {
      token: "fixture",
      pgid: 77,
      start: 5,
      ancestors: [process.pid],
      cgroup: "/pass",
      cgroupNamespace: readlinkSync("/proc/self/ns/cgroup"),
    };
    expect(await pendingTasks(pass)).toEqual({ tasks: [] });
    // A service that started after the pass, and its helper.
    list(process.pid, 1, 1);
    list(90, 90, 8, process.pid);
    writeFileSync(join(root, "90", "cgroup"), "0::/service\n");
    list(91, 90, 9, 90);
    rmSync(join(root, "91", "environ"));
    mkdirSync(join(root, "91", "environ"));
    expect(await pendingTasks(pass)).toEqual({ tasks: [] });
  });
});
