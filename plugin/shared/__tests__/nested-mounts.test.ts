/**
 * nested-mounts.ts through the probes that ask it: a process of a nested PID
 * namespace whose working directory is hidden leaves a tree without an answer
 * only when its mounts show that tree.
 */
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExited } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  mountsArgv,
  type NestedMounts,
  nestedAnswer,
  readNestedMounts,
} from "../../../packages/harness/src/shared/nested-mounts.ts";
import {
  cwdHolders,
  holdersIn,
  scanCwds,
  setAsideHolder,
  type ProbeRun,
} from "../../../packages/harness/src/shared/process-cwd.ts";
import type { RunResult } from "../../../packages/harness/src/shared/orca-workspace/runner.ts";

const TOP = "/home/dev/trees/app";
const result = (status: number, stdout: string, stderr = ""): RunResult => ({
  status,
  stdout,
  stderr,
});

/** The host: `/home` on a device of its own, and a file system mounted inside the tree. */
const HOST = [
  "20 1 8:1 / /",
  "21 20 8:2 / /home",
  "22 21 8:3 /caches/app /home/dev/trees/app/cache",
];
/** A container's own root and a file its runtime binds from the host. */
const CONTAINER = [
  "90 80 0:50 / /",
  "91 90 8:1 /var/lib/runtime/1/hosts /etc/hosts",
];
const UNREADABLE = "unreadable";

interface Host {
  /** Each hidden process's mounts, or that they cannot be read. */
  mounts: Record<string, string[] | typeof UNREADABLE>;
  own?: string[];
  capPrm?: string;
  /** What resolving the tree's symbolic links answers; itself when absent. */
  resolved?: RunResult;
}

/** A host where process 2 works elsewhere and every process of `mounts` is a container's with its directory hidden. */
function hostRun(host: Host): ProbeRun {
  const pids = Object.keys(host.mounts);
  const section = (lines: string[] | typeof UNREADABLE) =>
    lines === UNREADABLE
      ? "==rc:2==\n"
      : `${lines.map((line) => `${line}\n`).join("")}==rc:0==\n`;
  return (argv) => {
    if (argv.length === 3)
      return result(
        1,
        "/proc/2\t/srv\n",
        pids
          .map((pid) => `find: '/proc/${pid}/cwd': Permission denied\n`)
          .join(""),
      );
    if (argv[3] === "resolve")
      return host.resolved ?? result(0, `${argv[4]}\n`);
    if (argv[3] === "mounts")
      return result(
        0,
        `==self==\n${section(host.own ?? HOST)}${argv
          .slice(4)
          .map((pid) => `==pid:${pid}==\n${section(host.mounts[pid] ?? [])}`)
          .join("")}`,
      );
    return result(
      0,
      `==self==\nNStgid:\t9\n==rc:0==\n${argv
        .slice(4)
        .map(
          (pid) =>
            `==pid:${pid}==\nNStgid:\t${pid}\t1\nCapPrm:\t${host.capPrm ?? "0000000000000000"}\n==rc:0==\n`,
        )
        .join("")}`,
    );
  };
}

/** What the one-tree probe, the shared scan and gc's question each answer for `top`. */
async function answers(host: Host, top = TOP) {
  const run = hostRun(host);
  const later = async (argv: string[], cwd?: string) => run(argv, cwd);
  const scan = await scanCwds(later, {}, "linux");
  const hidden = await setAsideHolder(later, [top], {}, "linux");
  return [
    cwdHolders(run, top, "linux"),
    holdersIn(scan, top, top),
    hidden === null ? { pids: [] } : { unknown: hidden },
  ];
}
const FREE = Array(3).fill({ pids: [] });
const mayHold = (pid: string, top = TOP) =>
  Array(3).fill({
    unknown: `process ${pid} runs in a nested PID namespace that mounts ${top}, a directory holding it or one inside it, and its working directory cannot be read`,
  });

describe("a hidden process of a nested PID namespace", () => {
  test.each([
    ["the tree at the same path", `92 90 8:2 /dev/trees/app ${TOP}`],
    ["the tree at another path", "92 90 8:2 /dev/trees/app /workspace"],
    ["a directory holding the tree", "92 90 8:2 /dev /mnt"],
    ["the tree's whole file system", "92 90 8:2 / /mnt"],
    ["a directory inside the tree", "92 90 8:2 /dev/trees/app/src /src"],
    ["a file system mounted in the tree", "92 90 8:3 /caches /cache"],
  ])("may hold a tree when it mounts %s", async (_label, mount) => {
    const mounts = { "41": CONTAINER, "42": [...CONTAINER, mount] };
    expect(await answers({ mounts })).toEqual(mayHold("42"));
  });

  test.each([
    ["nothing of the host's trees", []],
    ["another tree", ["92 90 8:2 /dev/trees/app-2 /workspace"]],
    ["the same directory of another device", ["92 90 8:9 /dev/trees/app /w"]],
    ["another tree at this one's path", [`92 90 8:2 /dev/trees/b ${TOP}`]],
  ])("leaves the answer complete when it mounts %s", async (_label, more) => {
    expect(
      await answers({ mounts: { "42": [...CONTAINER, ...more] } }),
    ).toEqual(FREE);
  });

  test("is judged by its mounts even when it holds privileges", async () => {
    const mounts = { "42": ["92 90 8:2 /dev/trees/app /workspace"] };
    expect(await answers({ mounts, capPrm: "0000000000000400" })).toEqual(
      mayHold("42"),
    );
  });

  test("leaves every tree without an answer when its mounts cannot be read", async () => {
    expect(await answers({ mounts: { "42": UNREADABLE } })).toEqual(
      Array(3).fill({
        unknown: "process 42's working directory and mounts cannot be read",
      }),
    );
  });

  test("lists no mount when confined to a directory that is none, and is set aside", async () => {
    expect(await answers({ mounts: { "42": [] } })).toEqual(FREE);
  });

  test("a mount laid over an ancestor directory is the one the tree is on", async () => {
    // `/home/dev` was mounted first and `/home` over it, so only the latter shows.
    const own = ["20 1 8:1 / /", "21 20 8:4 / /home/dev", "22 20 8:2 / /home"];
    const on = (device: string, root: string) => ({
      own,
      mounts: { "42": [`92 90 ${device} ${root} /workspace`] },
    });
    expect(await answers(on("8:2", "/dev/trees/app"))).toEqual(mayHold("42"));
    expect(await answers(on("8:4", "/trees/app"))).toEqual(FREE);
  });

  test("a mounted name with a space is compared unescaped", async () => {
    const mounts = { "42": ["92 90 8:2 /dev/my\\040app /workspace"] };
    const top = "/home/dev/my app";
    expect(await answers({ mounts }, top)).toEqual(mayHold("42", top));
  });
});

describe("a tree reached through a symbolic link", () => {
  const mounts = { "42": ["92 90 8:2 /dev/trees/app /workspace"] };
  test("is compared as resolved on the host", () => {
    const run = hostRun({ mounts, resolved: result(0, `${TOP}\n`) });
    expect(cwdHolders(run, "/alias/app", "linux")).toEqual(mayHold("42")[0]);
  });

  test("is no answer when it cannot be resolved, gone or not", () => {
    const failing = (stderr: string, shown = mounts["42"]) =>
      cwdHolders(
        hostRun({
          mounts: { "42": shown },
          resolved: result(1, "", stderr),
        }),
        "/alias/app",
        "linux",
      );
    for (const why of ["Permission denied", "No such file or directory"]) {
      const stderr = `ls: /alias/app: ${why}`;
      expect(failing(`${stderr}\n`)).toEqual({
        unknown: `a process of a nested PID namespace cannot be read and /alias/app cannot be resolved to compare with its mounts: ${stderr}`,
      });
      // A process that shows no mounts leaves nothing to compare.
      expect(failing(`${stderr}\n`, [])).toEqual({ pids: [] });
    }
  });

  test("is no answer from a shared scan that is not given its resolved name", async () => {
    const run = hostRun({ mounts });
    const scan = await scanCwds(async (argv) => run(argv), {}, "linux");
    expect(holdersIn(scan, "/alias/app")).toEqual({
      unknown:
        "a process of a nested PID namespace cannot be read and the resolved name of /alias/app is unknown",
    });
    expect(holdersIn(scan, "/alias/app", TOP)).toEqual(mayHold("42")[0]);
  });
});

describe("gc's question about a process whose directory is hidden", () => {
  const OWN = "NStgid:\t9\n";
  const NO_CAPS = "CapPrm:\t0000000000000000\n";
  /** The answer when process 42 is listed by `listed` and its status section reads `section`. */
  const asked = (section: string, self = OWN, listed = "/proc/42\t") =>
    setAsideHolder(
      async (argv) =>
        argv.length === 3
          ? result(0, `/proc/2\t/srv\n${listed}\n`)
          : result(0, `==self==\n${self}==rc:0==\n==pid:42==\n${section}`),
      [TOP],
      {},
      "linux",
    );

  test.each(["/proc/42\t", "hidden /proc/42"])(
    "passes over an ordinary process, one with privileges and one that ended: %j",
    async (listed) => {
      for (const section of [
        `NStgid:\t42\n${NO_CAPS}==rc:0==\n`,
        "NStgid:\t42\nCapPrm:\t0000000800000000\n==rc:0==\n",
        "==rc:1==\n",
      ])
        expect(await asked(section, OWN, listed)).toBeNull();
    },
  );

  test.each([
    [
      "its status cannot be read",
      "==rc:2==\n",
      OWN,
      "process 42's working directory and status cannot be read",
    ],
    [
      "its status names no namespace",
      `${NO_CAPS}==rc:0==\n`,
      OWN,
      "process 42's working directory cannot be read",
    ],
    [
      "/proc is an ancestor namespace's",
      `NStgid:\t42\t1\n${NO_CAPS}==rc:0==\n`,
      "NStgid:\t90\t9\n",
      "the /proc mounted here is not the probe's own PID namespace's",
    ],
  ])("has no answer when %s", async (_label, section, self, why) => {
    expect(await asked(section, self)).toBe(why);
    expect(await asked(section, self, "hidden /proc/42")).toBe(why);
  });

  test("is told of an unread status behind an ordinary process", async () => {
    const answer = setAsideHolder(
      async (argv) =>
        argv.length === 3
          ? result(0, "/proc/41\t\n/proc/42\t\n")
          : result(
              0,
              `==self==\n${OWN}==rc:0==\n==pid:41==\nNStgid:\t41\n${NO_CAPS}==rc:0==\n==pid:42==\n==rc:2==\n`,
            ),
      [TOP],
      {},
      "linux",
    );
    expect(await answer).toBe(
      "process 42's working directory and status cannot be read",
    );
  });
});

// Root reads every program, so none it runs is made undumpable this way.
test.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
  "the listing finds this user's process whose links in /proc belong to root",
  async () => {
    const tree = realpathSync(mkdtempSync(join(tmpdir(), "hidden-cwd-")));
    const program = join(tree, "sleep");
    copyFileSync(Bun.which("sleep") as string, program);
    // The kernel makes a process undumpable when its user cannot read its program.
    chmodSync(program, 0o111);
    const child = Bun.spawn([program, "600"], {
      cwd: tree,
      stdio: ["ignore", "ignore", "ignore"],
    });
    const pid = String(child.pid);
    /** The real probes, the listing cut to the child and a process elsewhere; `nested` puts the child in a container. */
    const probe =
      (nested: boolean): ProbeRun =>
      (argv) => {
        const read = Bun.spawnSync(argv, { cwd: "/" });
        const out = read.stdout.toString();
        if (argv.length === 3) {
          const named = out
            .split("\n")
            .filter((line) => new RegExp(`/proc/${pid}(\\t|$)`).test(line));
          return result(0, ["/proc/1\t/", ...named, ""].join("\n"));
        }
        return result(
          read.exitCode ?? 1,
          nested
            ? out.replace(`NStgid:\t${pid}\n`, `NStgid:\t${pid}\t1\n`)
            : out,
        );
      };
    const both = async (nested: boolean) => {
      const run = probe(nested);
      return [
        cwdHolders(run, tree, "linux"),
        await setAsideHolder(async (argv) => run(argv), [tree], {}, "linux"),
      ];
    };
    try {
      const { unknown } = mayHold(pid, tree)[0] as { unknown: string };
      const until = performance.now() + 10_000;
      let answers = await both(true);
      while (answers[1] === null && performance.now() < until) {
        await Bun.sleep(20);
        answers = await both(true);
      }
      expect(answers).toEqual([{ unknown }, unknown]);
      // As the ordinary process it is, it is passed over.
      expect(await both(false)).toEqual([{ pids: [] }, null]);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
      rmSync(tree, { recursive: true, force: true });
    }
  },
  20_000,
);

test("only a host with /proc is asked about processes set aside", async () => {
  const never = () => Promise.reject(new Error("no probe expected"));
  expect(await setAsideHolder(never, [TOP], {}, "darwin")).toBeNull();
});

test
  .skipIf(process.platform !== "linux")
  .each(Bun.which("bash") === null ? ["sh"] : ["sh", "bash"])(
  "the mount probe in %s reads real mounts and passes over a process that vanished",
  (shell) => {
    const own = String(process.pid);
    const pids = [own, "999999999"];
    const [, ...args] = mountsArgv(pids);
    const read = Bun.spawnSync([shell, ...args], { cwd: "/" });
    const nested = readNestedMounts(
      pids,
      result(
        read.exitCode ?? 1,
        read.stdout.toString(),
        read.stderr.toString(),
      ),
    );
    if ("unknown" in nested) throw new Error(nested.unknown);
    expect(nested.processes.map(({ pid }) => pid)).toEqual([own]);
    // This process shares the probe's mounts, so it may be in any tree.
    expect(nestedAnswer([nested], [process.cwd()])).toHaveProperty("unknown");
  },
);

test.skipIf(process.platform !== "linux").each([
  ["before the mount read", 0],
  ["during the first PID check", 1],
  ["during the second PID check", 2],
] as const)(
  "the mount probe passes over a process that exits %s and has not been reaped",
  async (_when, exitAt) => {
    const dir = mkdtempSync(join(tmpdir(), "mount-probe-checks-"));
    const parent = Bun.spawn(
      [
        "sh",
        "-c",
        `sleep 60 >/dev/null &
child=$!
printf '%s\\n' "$child"
exec 1>&-
kill -STOP "$$"
wait "$child" || :
`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const pid = Number((await new Response(parent.stdout).text()).trim());
    const state = (pid: number) =>
      /^State:[ \t]*(.)/m.exec(
        readFileSync(`/proc/${pid}/status`, "utf8"),
      )?.[1];
    const waitForState = async (pid: number, expected: string) => {
      const until = performance.now() + 5_000;
      while (state(pid) !== expected && performance.now() < until)
        await Bun.sleep(10);
      expect(state(pid)).toBe(expected);
    };
    try {
      expect(pid).toBeGreaterThan(0);
      await waitForState(parent.pid, "T");
      const argv = mountsArgv([String(pid)]);
      if (exitAt === 0) {
        process.kill(pid, "SIGKILL");
        await waitForState(pid, "Z");
      } else {
        // Force the mount open to fail while the child is alive. Have the
        // real child become a zombie just as the probe checks its PID.
        const probe = String(argv[2]).replace(
          'read_mounts "/proc/$p/mountinfo"',
          'read_mounts "/proc/$p/missing-mountinfo"',
        );
        argv[2] = `kill() {
  checks=0
  if [ -f "$PID_CHECKS" ]; then read -r checks < "$PID_CHECKS"; fi
  checks=$((checks + 1))
  printf '%s\\n' "$checks" > "$PID_CHECKS"
  if [ "$checks" -ne "$EXIT_AT" ]; then
    command kill "$@"
    return "$?"
  fi
  command kill -KILL "$2" || return 1
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    while read -r field value rest; do
      if [ "$field" = State: ] && [ "$value" = Z ]; then
        command kill "$@"
        return "$?"
      fi
    done < "/proc/$2/status"
    sleep 0.02
  done
  return 1
}
${probe}`;
      }
      const read = Bun.spawnSync(argv, {
        cwd: "/",
        env: {
          ...process.env,
          PID_CHECKS: join(dir, "checks"),
          EXIT_AT: String(exitAt),
        },
      });
      expect(state(pid)).toBe("Z");
      const nested = readNestedMounts(
        [String(pid)],
        result(
          read.exitCode ?? 1,
          read.stdout.toString(),
          read.stderr.toString(),
        ),
      );
      expect(nested).toMatchObject({ processes: [] });
    } finally {
      if (pid > 0) process.kill(pid, "SIGKILL");
      parent.kill("SIGCONT");
      await expectSpawnExited(parent, 0, "the parent reaps its child");
      rmSync(dir, { recursive: true, force: true });
    }
  },
  15_000,
);

/**
 * Runs the mount probe on a snapshot of the target's proc entries: `status`,
 * each thread's `task/<tid>/stat`, and a `task/<tid>/mountinfo` for the
 * threads `tables` names, readable with the given lines or refused to
 * everyone (a link to itself); a thread without one has its table refused
 * as a thread gone (ENOENT). `between` runs between the probe's two listings of the
 * threads. The process's mount table cannot be opened, and the real PID
 * still answers kill -0.
 */
function probeSnapshot(
  status: string,
  threads: Record<string, string> = {},
  tables: Readonly<Record<string, "refused" | readonly string[]>> = {},
  between = "",
) {
  const proc = mkdtempSync(join(tmpdir(), "mount-probe-proc-"));
  const pid = String(process.pid);
  try {
    const entry = join(proc, pid);
    mkdirSync(entry);
    writeFileSync(join(entry, "status"), status);
    for (const [tid, stat] of Object.entries(threads)) {
      mkdirSync(join(entry, "task", tid), { recursive: true });
      writeFileSync(join(entry, "task", tid, "stat"), stat);
      const table = join(entry, "task", tid, "mountinfo");
      const content = tables[tid];
      if (content === "refused") symlinkSync("mountinfo", table);
      else if (content !== undefined)
        writeFileSync(table, content.map((line) => `${line}\n`).join(""));
    }
    const argv = mountsArgv([pid]);
    argv[2] = String(argv[2])
      .replaceAll('"/proc/$', '"$TEST_PROC/$')
      .replace("second=$(", `${between}\n  second=$(`);
    const read = Bun.spawnSync(argv, {
      cwd: "/",
      env: { ...process.env, TEST_PROC: proc },
    });
    return {
      pid,
      nested: readNestedMounts(
        [pid],
        result(
          read.exitCode ?? 1,
          read.stdout.toString(),
          read.stderr.toString(),
        ),
      ),
    };
  } finally {
    rmSync(proc, { recursive: true, force: true });
  }
}

/** A thread's stat line in state `state` with `flags`; the command name holds ") " as a program may name itself. */
const threadStat = (tid: string, state: string, flags: number): string =>
  `${tid} (a) b) ${state} 1 1 1 0 -1 ${flags} 0 0 0 0 0 0 0 0 20 0 1 0 1 1 1\n`;
/** PF_EXITING, set on a thread once it begins to exit. */
const EXITING = 0x4;
const RUNNING_FLAGS = 0x400100;

test.skipIf(process.platform !== "linux")(
  "an unreadable mount table still blocks collection for a zombie leader with live threads",
  () => {
    const { pid, nested } = probeSnapshot("State:\tZ (zombie)\nThreads:\t2\n");
    expect("unknown" in nested && nested.unknown).toBe(
      `process ${pid}'s working directory and mounts cannot be read`,
    );
  },
);

test.skipIf(process.platform !== "linux")(
  "a process whose every thread is exiting after its mount table closed is passed over",
  () => {
    // A sandboxed process ending: its files, working directory and mount
    // table are released while it still runs, before it becomes a zombie.
    const { nested } = probeSnapshot("State:\tD (disk sleep)\nThreads:\t2\n", {
      "100": threadStat("100", "D", RUNNING_FLAGS | EXITING),
      "101": threadStat("101", "R", RUNNING_FLAGS | EXITING),
    });
    expect(nested).toMatchObject({ processes: [] });
  },
);

test.skipIf(process.platform !== "linux")(
  "a process whose leader exited is judged by a live thread's mount table",
  () => {
    // The leader releases its own mount table before the thread group is
    // gone; a thread still running holds the process's mounts.
    const pid0 = String(process.pid);
    const live = "201";
    const mount = "92 90 8:2 /dev/trees/app /workspace";
    const { pid, nested } = probeSnapshot(
      "State:\tZ (zombie)\nThreads:\t2\n",
      {
        [pid0]: threadStat(pid0, "Z", RUNNING_FLAGS | EXITING),
        [live]: threadStat(live, "R", RUNNING_FLAGS),
      },
      { [live]: [mount] },
    );
    expect(nested).toEqual({
      own: expect.any(Array),
      processes: [
        {
          pid,
          mounts: [
            {
              id: "92",
              parent: "90",
              device: "8:2",
              root: "/dev/trees/app",
              point: "/workspace",
            },
          ],
        },
      ],
    });
  },
);

test.skipIf(process.platform !== "linux")(
  "a process whose leader exited is judged by every live thread's mount table",
  () => {
    // A thread may unshare its mount namespace (unshare(2), CLONE_NEWNS), so
    // the first live thread's table need not show what a later one mounts.
    const pid0 = String(process.pid);
    const { pid, nested } = probeSnapshot(
      "State:\tZ (zombie)\nThreads:\t3\n",
      {
        [pid0]: threadStat(pid0, "Z", RUNNING_FLAGS | EXITING),
        "201": threadStat("201", "R", RUNNING_FLAGS),
        "202": threadStat("202", "S", RUNNING_FLAGS),
      },
      {
        "201": ["91 90 8:2 / /"],
        "202": ["91 90 8:2 / /", "92 90 8:3 /dev/trees/app /workspace"],
      },
    );
    expect(nested).toMatchObject({
      processes: [
        {
          pid,
          mounts: expect.arrayContaining([
            expect.objectContaining({ device: "8:2", root: "/" }),
            expect.objectContaining({
              device: "8:3",
              root: "/dev/trees/app",
            }),
          ]),
        },
      ],
    });
    // The tree on 8:3 is held by that later thread.
    const own = [
      { id: "1", parent: "0", device: "8:9", root: "/", point: "/" },
      {
        id: "2",
        parent: "1",
        device: "8:3",
        root: "/dev/trees",
        point: "/srv/trees",
      },
    ];
    expect(
      nestedAnswer(
        [
          {
            own,
            processes: (nested as NestedMounts).processes,
          },
        ],
        ["/srv/trees/app"],
      ),
    ).toEqual({ unknown: expect.stringContaining(`process ${pid} `) });
  },
);

// Linux keeps a zombie leader's task/ listing while another thread runs,
// whatever proc_pid_task(5) says of older kernels: the probe must find the
// live thread's mounts on the real kernel, not only on a snapshot.
test.skipIf(
  process.platform !== "linux" ||
    (process.arch !== "x64" && process.arch !== "arm64"),
)(
  "a real process whose leader thread exited is judged by its live threads' mounts",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "leader-exit-"));
    const script = join(dir, "leader-exit.ts");
    // The leader ends itself with the raw exit system call, which ends only
    // the calling thread; Bun's other threads keep the process alive.
    writeFileSync(
      script,
      `import { dlopen, FFIType } from "bun:ffi";
const libc = dlopen("libc.so.6", { syscall: { args: [FFIType.i64, FFIType.i64], returns: FFIType.i64 } });
console.log(process.pid);
setTimeout(() => libc.symbols.syscall(${process.arch === "arm64" ? 93 : 60}, 0), 50);
`,
    );
    const child = Bun.spawn([process.execPath, script], {
      cwd: dir,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const pid = String(child.pid);
    try {
      const until = performance.now() + 10_000;
      const state = () => {
        try {
          return /^State:\s+(\S)/m.exec(
            readFileSync(`/proc/${pid}/status`, "utf8"),
          )?.[1];
        } catch {
          return undefined;
        }
      };
      while (state() !== "Z" && performance.now() < until) await Bun.sleep(20);
      expect(state()).toBe("Z");
      // The process's own table is gone with its leader; its threads still list.
      expect(() => readFileSync(`/proc/${pid}/mountinfo`)).toThrow();
      expect(readdirSync(`/proc/${pid}/task`).length).toBeGreaterThan(1);
      const read = Bun.spawnSync(mountsArgv([pid]), { cwd: "/" });
      const nested = readNestedMounts(
        [pid],
        result(
          read.exitCode ?? 1,
          read.stdout.toString(),
          read.stderr.toString(),
        ),
      );
      expect("unknown" in nested).toBe(false);
      const { own, processes } = nested as NestedMounts;
      // The child shares this test's mount namespace.
      expect(processes).toEqual([{ pid, mounts: expect.arrayContaining(own) }]);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
      rmSync(dir, { recursive: true, force: true });
    }
  },
  20_000,
);

test.skipIf(process.platform !== "linux")(
  "a live leader's unreadable mount table still blocks collection when a thread's opens",
  () => {
    const pid0 = String(process.pid);
    const { pid, nested } = probeSnapshot(
      "State:\tR (running)\nThreads:\t2\n",
      {
        [pid0]: threadStat(pid0, "R", RUNNING_FLAGS),
        "201": threadStat("201", "R", RUNNING_FLAGS),
      },
      { "201": ["92 90 8:2 /dev/trees/app /workspace"] },
    );
    expect("unknown" in nested && nested.unknown).toBe(
      `process ${pid}'s working directory and mounts cannot be read`,
    );
  },
);

test.skipIf(process.platform !== "linux")(
  "a live thread's unreadable mount table still blocks collection while its leader exits",
  () => {
    const pid0 = String(process.pid);
    const { pid, nested } = probeSnapshot("State:\tZ (zombie)\nThreads:\t2\n", {
      [pid0]: threadStat(pid0, "Z", RUNNING_FLAGS | EXITING),
      "201": threadStat("201", "R", RUNNING_FLAGS),
    });
    expect("unknown" in nested && nested.unknown).toBe(
      `process ${pid}'s working directory and mounts cannot be read`,
    );
  },
);

// A thread left unread may have unshared a mount namespace that holds the
// tree, so one live thread's readable table does not answer for the process.
const UNREAD_THREADS: [
  string,
  Record<string, string>,
  Record<string, "refused">,
][] = [
  [
    "whose mount table is refused but not as released",
    {},
    { "202": "refused" },
  ],
  ["whose stat cannot be read", { "202": "" }, {}],
];

test.skipIf(process.platform !== "linux").each(UNREAD_THREADS)(
  "a live thread %s still blocks collection beside one whose table opens",
  (_, unread, refused) => {
    const pid0 = String(process.pid);
    const { pid, nested } = probeSnapshot(
      "State:\tZ (zombie)\nThreads:\t3\n",
      {
        [pid0]: threadStat(pid0, "Z", RUNNING_FLAGS | EXITING),
        "201": threadStat("201", "R", RUNNING_FLAGS),
        "202": threadStat("202", "R", RUNNING_FLAGS),
        ...unread,
      },
      { "201": ["92 90 8:2 /dev/trees/app /workspace"], ...refused },
    );
    expect("unknown" in nested && nested.unknown).toBe(
      `process ${pid}'s working directory and mounts cannot be read`,
    );
  },
);

// An exiting thread can start no thread and make no mount, so a table of
// its that still opens is a true reading of what it holds.
test.skipIf(process.platform !== "linux")(
  "an exiting thread whose mount table opens is judged by it while its leader exits",
  () => {
    const pid0 = String(process.pid);
    const { pid, nested } = probeSnapshot(
      "State:\tZ (zombie)\nThreads:\t3\n",
      {
        [pid0]: threadStat(pid0, "Z", RUNNING_FLAGS | EXITING),
        "201": threadStat("201", "R", RUNNING_FLAGS),
        "202": threadStat("202", "R", RUNNING_FLAGS | EXITING),
      },
      {
        "201": ["91 90 8:2 / /"],
        "202": ["91 90 8:2 / /", "92 90 8:3 /dev/trees/app /workspace"],
      },
    );
    expect(nested).toMatchObject({
      processes: [
        {
          pid,
          mounts: expect.arrayContaining([
            expect.objectContaining({ device: "8:3", root: "/dev/trees/app" }),
          ]),
        },
      ],
    });
  },
);

// A thread read as live from its stat may exit before its table is opened;
// a table refused as released (the thread gone, or past its working
// directory and namespaces) holds nothing, so the others answer.
test.skipIf(process.platform !== "linux")(
  "a thread whose table is refused as released after its stat read live is passed over",
  () => {
    const pid0 = String(process.pid);
    const { pid, nested } = probeSnapshot(
      "State:\tZ (zombie)\nThreads:\t3\n",
      {
        [pid0]: threadStat(pid0, "Z", RUNNING_FLAGS | EXITING),
        "201": threadStat("201", "R", RUNNING_FLAGS),
        "202": threadStat("202", "R", RUNNING_FLAGS),
      },
      { "201": ["92 90 8:2 /dev/trees/app /workspace"] },
    );
    expect(nested).toEqual({
      own: expect.any(Array),
      processes: [
        {
          pid,
          mounts: [
            {
              id: "92",
              parent: "90",
              device: "8:2",
              root: "/dev/trees/app",
              point: "/workspace",
            },
          ],
        },
      ],
    });
  },
);

const BOTH_EXITING = {
  "100": threadStat("100", "R", RUNNING_FLAGS | EXITING),
  "101": threadStat("101", "R", RUNNING_FLAGS | EXITING),
};

test.skipIf(process.platform !== "linux").each([
  [
    "a leader exiting while another thread runs",
    {
      "100": threadStat("100", "R", RUNNING_FLAGS | EXITING),
      "101": threadStat("101", "S", RUNNING_FLAGS),
    },
    {},
  ],
  [
    "an exiting thread whose own mount table is refused for another reason",
    BOTH_EXITING,
    { "101": "refused" },
  ],
  ["a thread whose stat cannot be read", { ...BOTH_EXITING, "101": "" }, {}],
  ["a live process", { "100": threadStat("100", "R", RUNNING_FLAGS) }, {}],
  ["a process whose threads cannot be listed", {}, {}],
  ["a thread whose stat does not parse", { "100": "100 (a) R\n" }, {}],
] as const)(
  "an unreadable mount table still blocks collection for %s",
  (_name, threads, tables) => {
    const { pid, nested } = probeSnapshot(
      "State:\tR (running)\nThreads:\t2\n",
      threads,
      tables,
    );
    expect("unknown" in nested && nested.unknown).toBe(
      `process ${pid}'s working directory and mounts cannot be read`,
    );
  },
);

test.skipIf(process.platform !== "linux").each([
  [
    "a thread started after the first listing",
    `mkdir -p "$TEST_PROC/$1/task/102" && printf '%s\\n' '${threadStat("102", "R", RUNNING_FLAGS | EXITING).trim()}' > "$TEST_PROC/$1/task/102/stat"`,
  ],
  [
    "a thread that no longer reads as exiting (an exec handing a live thread the leader's id)",
    `printf '%s\\n' '${threadStat("100", "R", RUNNING_FLAGS).trim()}' > "$TEST_PROC/$1/task/100/stat"`,
  ],
  [
    "threads that cannot be listed again while the PID still answers",
    `rm -rf "$TEST_PROC/$1/task"`,
  ],
] as const)(
  "an unreadable mount table still blocks collection for %s",
  (_name, between) => {
    const { pid, nested } = probeSnapshot(
      "State:\tR (running)\nThreads:\t2\n",
      BOTH_EXITING,
      {},
      between,
    );
    expect("unknown" in nested && nested.unknown).toBe(
      `process ${pid}'s working directory and mounts cannot be read`,
    );
  },
);
