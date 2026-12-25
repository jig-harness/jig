/**
 * drive-pr suite: a process group counts as the pass's only while its number
 * can still be the pass's. A stranger that got the pass's pid is never
 * signalled.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    // The pass's leader has gone; its group still has a member.
    expect(await pendingTasks(pass)).toMatchObject({ tasks: [{ pid: 80 }] });
    rmSync(join(root, "80"), { recursive: true });
    list(81, 81, 6);
    expect(await pendingTasks(pass)).toEqual({ tasks: [] });
    list(82, 77, 9);
    expect(await pendingTasks(pass)).toEqual({ tasks: [] });
    expect(readFileSync(join(root, "82", "stat"), "utf8")).toContain(" 77 ");
  });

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
