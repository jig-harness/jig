/**
 * nested-mounts.ts through the probes that ask it: a process of a nested PID
 * namespace whose working directory is hidden leaves a tree without an answer
 * only when its mounts show that tree.
 */
import { describe, expect, test } from "bun:test";
import {
  mountsArgv,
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

  test("is no answer when it cannot be resolved, unless it is gone", () => {
    const failing = (stderr: string) =>
      cwdHolders(
        hostRun({ mounts, resolved: result(1, "", stderr) }),
        "/alias/app",
        "linux",
      );
    expect(failing("ls: /alias/app: Permission denied\n")).toEqual({
      unknown:
        "a process of a nested PID namespace cannot be read and /alias/app cannot be resolved to compare with its mounts: ls: /alias/app: Permission denied",
    });
    expect(failing("ls: /alias/app: No such file or directory\n")).toEqual({
      pids: [],
    });
  });
});

test("only a host with /proc is asked about processes set aside", async () => {
  const never = () => Promise.reject(new Error("no probe expected"));
  expect(await setAsideHolder(never, [TOP], {}, "darwin")).toBeNull();
});

test.skipIf(process.platform !== "linux")(
  "the mount probe reads real mounts, and passes over a process that vanished",
  () => {
    const own = String(process.pid);
    const pids = [own, "999999999"];
    const read = Bun.spawnSync(mountsArgv(pids), { cwd: "/" });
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
