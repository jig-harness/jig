/**
 * drive-pr suite: a process group counts as the pass's only while its number
 * can still be the pass's. A stranger that got the pass's pid is never
 * signalled. A process that cannot be read is a stranger only with proof.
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
import {
  expectSpawnExit,
  expectSpawnExited,
} from "../../../lib/test-helpers/expect-spawn-exit.ts";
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
    mkdirSync(dir, { recursive: true });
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
    // pid, which nobody held when the look began, belongs to a stranger. Both
    // folders are filled in where they stand: a file system may list a folder
    // that is made again in another place.
    for (const pid of [77, 78]) mkdirSync(join(root, String(pid)));
    const [first, leader] = readdirSync(root).map(Number);
    if (first === undefined || leader === undefined) throw new Error("no list");
    list(first, first, 6);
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

describe.skipIf(!linux)("an unreadable process below a shared daemon", () => {
  const OWN = process.getuid?.() ?? 0;
  const OTHER = OWN + 1;
  const [DAEMON, RUNNER, LOGIN, BETWEEN] = [50, 90, 91, 92];
  const pass = {
    token: "fixture",
    pgid: 77,
    start: 5,
    ancestors: [70, 60, DAEMON, 1],
    cgroup: "/user/login-1",
    cgroupNamespace: linux ? readlinkSync("/proc/self/ns/cgroup") : "",
  };
  let root = "";
  const before = process.env.DRIVE_PR_PROC_ROOT;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "shared-daemon-"));
    process.env.DRIVE_PR_PROC_ROOT = root;
  });
  afterEach(() => {
    if (before === undefined) delete process.env.DRIVE_PR_PROC_ROOT;
    else process.env.DRIVE_PR_PROC_ROOT = before;
    rmSync(root, { recursive: true, force: true });
  });

  interface Entry {
    parent: number;
    start: number;
    uid: number;
    cgroup: string;
  }
  const statLine = (pid: number, { parent, start }: Entry): string =>
    `${pid} (login) S ${parent} ${pid} ${[...Array<string>(16).fill("0"), String(start)].join(" ")}\n`;
  function writeEntry(pid: number, entry: Entry): void {
    const dir = join(root, String(pid));
    // A folder in place of the environment fails to read for every user.
    mkdirSync(join(dir, "environ"), { recursive: true });
    writeFileSync(join(dir, "stat"), statLine(pid, entry));
    writeFileSync(join(dir, "cgroup"), `0::${entry.cgroup}\n`);
    const uids = Array<number>(4).fill(entry.uid).join("\t");
    writeFileSync(join(dir, "status"), `Uid:\t${uids}\n`);
  }
  /** The daemon, its own process for one login, and that login's process. */
  function branch(changes: Record<number, Partial<Entry>> = {}): void {
    const entries: Record<number, Entry> = {
      [DAEMON]: { parent: 1, start: 1, uid: OTHER, cgroup: "/system/remote" },
      [RUNNER]: {
        parent: DAEMON,
        start: 8,
        uid: OTHER,
        cgroup: "/system/remote",
      },
      [LOGIN]: { parent: RUNNER, start: 9, uid: OWN, cgroup: "/user/login-2" },
    };
    for (const [key, base] of Object.entries(entries)) {
      const pid = Number(key);
      writeEntry(pid, { ...base, ...changes[pid] });
    }
  }
  const unknown = { unknown: expect.stringContaining(`pid ${LOGIN} `) };

  it("is no process of the pass when the daemon runs it for another login", async () => {
    branch();
    expect(await pendingTasks(pass)).toEqual({ tasks: [] });
  });

  it.each<[string, Record<number, Partial<Entry>>]>([
    ["the daemon is this user's", { [DAEMON]: { uid: OWN } }],
    ["the daemon's child is this user's", { [RUNNER]: { uid: OWN } }],
    [
      "the whole branch is this user's",
      { [DAEMON]: { uid: OWN }, [RUNNER]: { uid: OWN } },
    ],
    ["the daemon began with the pass", { [DAEMON]: { start: 5 } }],
    ["the daemon adopted it", { [LOGIN]: { parent: DAEMON } }],
    ["init adopted it", { [LOGIN]: { parent: 1 } }],
    ["init adopted the daemon's child", { [RUNNER]: { parent: 1 } }],
    ["the driver's own login adopted it", { [LOGIN]: { parent: 60 } }],
    [
      "the daemon's child is in another cgroup",
      { [RUNNER]: { cgroup: "/user/login-2" } },
    ],
    ["it is in the pass's cgroup", { [LOGIN]: { cgroup: "/user/login-1" } }],
    [
      "the daemon is in the pass's cgroup",
      {
        [DAEMON]: { cgroup: "/user/login-1" },
        [RUNNER]: { cgroup: "/user/login-1" },
      },
    ],
    [
      "it is in this user's service manager",
      { [LOGIN]: { cgroup: `/user/user@${OWN}.service/app` } },
    ],
    ["its cgroup cannot be compared", { [LOGIN]: { cgroup: "/../login-2" } }],
  ])("stays unknown when %s", async (_, changes) => {
    branch(changes);
    expect(await pendingTasks(pass)).toEqual(unknown);
  });

  it.each([
    ["the daemon's user", DAEMON, "status"],
    ["the user of the daemon's child", RUNNER, "status"],
    ["its own user", LOGIN, "status"],
    ["the daemon's cgroup", DAEMON, "cgroup"],
    ["its own cgroup", LOGIN, "cgroup"],
    ["the daemon's child", RUNNER, "stat"],
    ["the daemon", DAEMON, "stat"],
  ])("stays unknown when %s cannot be read", async (_, pid, file) => {
    branch();
    rmSync(join(root, String(pid), file));
    expect(await pendingTasks(pass)).toEqual(unknown);
  });

  it.each([
    ["is no process of the pass", "can", { tasks: [] }],
    ["stays unknown", "cannot", unknown],
  ])(
    "%s when the user of a process between it and the daemon's child %s be read",
    async (_, read, expected) => {
      branch({ [LOGIN]: { parent: BETWEEN } });
      const between = { parent: RUNNER, start: 8, uid: OWN };
      writeEntry(BETWEEN, { ...between, cgroup: "/user/login-2" });
      if (read === "cannot") rmSync(join(root, String(BETWEEN), "status"));
      expect(await pendingTasks(pass)).toEqual(expected);
    },
  );

  it("stays unknown when a younger process has the daemon's number", async () => {
    branch({ [DAEMON]: { start: 6 } });
    const environ = join(root, String(DAEMON), "environ");
    rmSync(environ, { recursive: true });
    writeFileSync(environ, "OTHER=value\0");
    expect(await pendingTasks(pass)).toEqual(unknown);
  });

  it("stays unknown when the pass's cgroup is not known", async () => {
    branch();
    const { cgroup: _, ...unplaced } = pass;
    expect(await pendingTasks(unplaced)).toEqual(unknown);
  });

  it.each<[string, string, Partial<Entry>]>([
    ["parent", "stat", { parent: 1 }],
    ["pid, used again,", "stat", { parent: 1, start: 12 }],
    ["cgroup", "cgroup", { cgroup: "/user/login-1" }],
  ])(
    "stays unknown when its %s changes during the look",
    async (_, file, change) => {
      branch();
      // The look waits at the pipe that stands for the login's cgroup, after it
      // has followed the parents; the change is made before the pipe answers.
      const dir = join(root, String(LOGIN));
      const pipe = join(dir, "cgroup");
      const old = readFileSync(pipe, "utf8");
      rmSync(pipe);
      const made = Bun.spawnSync(["mkfifo", pipe]);
      expectSpawnExit(
        {
          exitCode: made.exitCode,
          stdout: null,
          stderr: made.stderr.toString(),
        },
        0,
      );
      const next: Entry = {
        parent: RUNNER,
        start: 9,
        uid: OWN,
        cgroup: "/user/login-2",
        ...change,
      };
      const text =
        file === "stat" ? statLine(LOGIN, next) : `0::${next.cgroup}\n`;
      const writer = Bun.spawn([
        "sh",
        "-c",
        'exec 3>"$1"; rm "$1"; printf "%s" "$2" >"$1"; printf "%s" "$4" >"$3"; printf "%s" "$2" >&3',
        "sh",
        pipe,
        old,
        join(dir, file),
        text,
      ]);
      const scan = await pendingTasks(pass);
      await writer.exited;
      expect(scan).toEqual(unknown);
    },
    30_000,
  );
});

it.skipIf(!linux)(
  "a look finds a helper that began during it, although what started it has ended by its turn",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "jig-begun-during-look-"));
    const before = process.env.DRIVE_PR_PROC_ROOT;
    const stat = (pid: number, state: string) =>
      `${pid} (helper) ${state} 1 ${pid} ${"0 ".repeat(16)}5`;
    // Reading the first process waits until the second one is there: a pipe
    // takes the place of its file, and is open only once the look has begun.
    mkdirSync(join(root, "100"));
    const pipe = join(root, "100", "stat");
    const made = Bun.spawnSync(["mkfifo", pipe]);
    expectSpawnExit(
      { exitCode: made.exitCode, stdout: null, stderr: made.stderr.toString() },
      0,
    );
    const starts = Bun.spawn([
      "sh",
      "-c",
      [
        `exec 3> '${pipe}'`,
        `mkdir '${root}/200'`,
        `printf '%s' '${stat(200, "S")}' > '${root}/200/stat'`,
        `printf 'JIG_DRIVE_PASS_TOKEN=during\\0' > '${root}/200/environ'`,
        `printf '%s' '${stat(100, "Z")}' >&3`,
      ].join("\n"),
    ]);
    try {
      process.env.DRIVE_PR_PROC_ROOT = root;
      const pass = { token: "during", pgid: 300, start: 1 };
      expect(await pendingTasks(pass)).toEqual({
        tasks: [expect.objectContaining({ pid: 200 })],
      });
      await expectSpawnExited(starts, 0);
    } finally {
      if (before === undefined) delete process.env.DRIVE_PR_PROC_ROOT;
      else process.env.DRIVE_PR_PROC_ROOT = before;
      starts.kill("SIGKILL");
      rmSync(root, { recursive: true });
    }
  },
  30_000,
);
