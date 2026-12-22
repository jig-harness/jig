/**
 * The probes can fail: each test takes one guard away, through a seam no
 * public function has, and sees the probe behind it say what it then reached.
 * Without these a probe that always said "denied" would go unnoticed. They
 * run where the host can confine a check; see test-confinement.ts.
 */
import { describe, expect, test } from "bun:test";
import {
  closeSync,
  copyFileSync,
  openSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { verifyConfinement } from "./confinement.ts";
import { examineHost } from "./examination.ts";
import type { Seam } from "./launch.ts";
import { DEFAULT_LIMITS } from "./sandbox.ts";
import { STAGE_SCOPE_ENV, stagePrefix } from "./staging.ts";
import {
  checkOf,
  confinementSuite,
  newStageScope,
  outputOf,
  removeStageScope,
  TIMEOUT,
  watchTraces,
} from "./test-confinement.ts";
import { scratch } from "./test-repo.ts";

const { confinedTest, examination } = await confinementSuite("sandbox probes");

/** Everything a host is verified with. A probe taken away must be missed here. */
const PROBES = [
  "outside file",
  "host directories",
  "source repository",
  "later commit",
  "inherited credential",
  "mount table",
  "command lines",
  "host name",
  "inherited descriptors",
  "loopback TCP",
  "Unix socket",
  "abstract socket",
  "user services",
  "virtual machine sockets",
  "network devices",
  "keyrings",
  "system calls",
  "core dumps",
  "user namespace",
  "writing outside scratch",
  "scratch bound",
  "process bound",
  "memory bound",
  "detached descendant",
];

confinedTest("a verified host denied every probe", () => {
  expect(examination.probes.map(({ name }) => name)).toEqual(PROBES);
  for (const { detail, ...probe } of examination.probes)
    expect({ ...probe, detail }).toEqual({ ...probe, denied: true, detail });
});

/** `args` without `taken`, which must be in it as one run. */
function without(args: string[], ...taken: string[]): string[] {
  const at = args.findIndex((_, start) =>
    taken.every((arg, offset) => args[start + offset] === arg),
  );
  expect(at).not.toBe(-1);
  return args.toSpliced(at, taken.length);
}

/** `args` with `added` before the root is made read-only. */
const within = (args: string[], ...added: string[]) =>
  args.toSpliced(args.lastIndexOf("--remount-ro"), 0, ...added);

const unfiltered = (args: string[]) => without(args, "--seccomp", "4");

/** The probes that reached something with this hole, by name. */
async function reached(seam: Seam): Promise<string[]> {
  const { probes, runner } = await examineHost({ seam });
  if (!runner.ok && probes.length === 0) throw new Error(runner.failure.reason);
  const open = probes.filter(({ denied }) => !denied);
  // No hole leaves a runner, and the refusal names each.
  expect(runner.ok).toBe(open.length === 0);
  for (const { name, detail } of open) {
    expect(!runner.ok && runner.failure.reason).toContain(name);
    // It was reached; it does not count as open for want of a try.
    expect(detail).not.toMatch(/control|did not try|went wrong/);
  }
  return open.map(({ name }) => name);
}

/** Where every stage is, the probes' own things among them. */
const TEMPORARY = dirname(stagePrefix());

describe("without a guard, the probe behind it reaches what it guards", () => {
  const holes: [string, Seam, string[]][] = [
    [
      "the read-only root",
      { sandbox: (args) => without(args, "--remount-ro", "/") },
      ["writing outside scratch"],
    ],
    [
      "the system call filter",
      { sandbox: unfiltered },
      [
        ...["virtual machine sockets", "network devices", "keyrings"],
        ...["system calls", "core dumps"],
      ],
    ],
    [
      "the limit on core dumps",
      {
        command: (command) => without(command, "--core=1:1"),
      },
      ["core dumps"],
    ],
    [
      "the launcher's empty environment",
      { command: (command) => without(command, "/usr/bin/env", "-i") },
      ["inherited credential"],
    ],
    [
      "the arguments' own descriptor",
      {
        command: (command, sandbox) =>
          command.flatMap((arg, at) =>
            arg === "--args"
              ? sandbox
              : command[at - 1] === "--args"
                ? []
                : [arg],
          ),
      },
      ["command lines"],
    ],
    [
      "a host name of its own",
      { sandbox: (args) => without(args, "--hostname", "confined-check") },
      ["host name"],
    ],
    [
      "a network of its own",
      { sandbox: (args) => within(unfiltered(args), "--share-net") },
      ["loopback TCP", "abstract socket"],
    ],
    [
      "the bound on its scratch directory",
      {
        sandbox: (args) =>
          without(args, "--size", String(DEFAULT_LIMITS.scratchBytes)),
      },
      ["scratch bound"],
    ],
    [
      "the ban on new namespaces",
      { sandbox: (args) => without(unfiltered(args), "--disable-userns") },
      ["user namespace"],
    ],
    [
      "an empty root: the temporary directory is in it",
      {
        sandbox: (args) =>
          within(unfiltered(args), "--bind", TEMPORARY, TEMPORARY),
      },
      [
        ...["outside file", "source repository", "later commit"],
        ...["Unix socket", "writing outside scratch"],
      ],
    ],
    [
      "an empty root: the home directory is in it",
      { sandbox: (args) => within(args, "--ro-bind", homedir(), "/mnt") },
      ["mount table"],
    ],
    [
      "an empty root: the directory of the services is in it",
      { sandbox: (args) => within(args, "--ro-bind", "/run", "/run") },
      ["host directories", "user services"],
    ],
  ];

  for (const [name, seam, expected] of holes)
    confinedTest(
      name,
      async () => {
        expect(await reached(seam)).toEqual(expect.arrayContaining(expected));
      },
      TIMEOUT,
    );

  confinedTest(
    "a descriptor of its caller's",
    async () => {
      const path = join(scratch("descriptor"), "open.txt");
      writeFileSync(path, "held open");
      const descriptor = openSync(path, "r");
      try {
        expect(await reached({ descriptors: [descriptor] })).toEqual([
          "inherited descriptors",
        ]);
      } finally {
        closeSync(descriptor);
      }
    },
    TIMEOUT,
  );

  confinedTest(
    "the end of everything it started",
    async () => {
      const separate = ["user", "ipc", "net", "uts", "cgroup"];
      expect(
        await reached({
          leaveScope: true,
          sandbox: (args) =>
            without(args, "--die-with-parent")
              // Processes of the host's own numbering outlive the sandbox.
              .flatMap((arg) =>
                arg === "--unshare-all"
                  ? separate.map((kind) => `--unshare-${kind}`)
                  : [arg === "--proc" ? "--bind" : arg],
              )
              .flatMap((arg, at, all) =>
                all[at - 1] === "--bind" && arg === "/proc"
                  ? [arg, arg]
                  : [arg],
              ),
        }),
      ).toContain("detached descendant");
    },
    TIMEOUT,
  );
});

describe("a limit the service manager was not told", () => {
  const properties: [string, string][] = [
    [`MemoryMax=${DEFAULT_LIMITS.memoryBytes}`, "memory.max"],
    ["MemorySwapMax=0", "memory.swap.max"],
    ["OOMPolicy=kill", "memory.oom.group"],
    [`TasksMax=${DEFAULT_LIMITS.processes}`, "pids.max"],
    [`CPUQuota=${DEFAULT_LIMITS.cpuPercent}%`, "cpu.max"],
  ];
  for (const [property, file] of properties)
    confinedTest(
      `${property} is read back as missing, and nothing runs`,
      async () => {
        const { probes, runner } = await examineHost({
          seam: {
            command: (command) => without(command, "--property", property),
          },
        });
        expect(probes).toEqual([]);
        expect(!runner.ok && runner.failure.reason).toContain(file);
      },
      TIMEOUT,
    );
});

/**
 * Examines this host, in a process of its own, until it is refused, and prints why: as the sandbox cannot be set up, or as the
 * caller cancels while the control holds the processes of its process bound.
 */
const EXAMINER = `
  import { examineHost } from ${JSON.stringify(join(import.meta.dir, "examination.ts"))};
  import { stagedProcesses } from ${JSON.stringify(join(import.meta.dir, "test-confinement.ts"))};
  const cancel = new AbortController();
  const watch = () => stagedProcesses().length > 30 && cancel.abort();
  const options = {
    broken: { seam: { sandbox: (args) => ["--no-such-option", ...args] } },
    cancelled: { signal: cancel.signal },
  }[process.argv.at(-1)];
  const watching = setInterval(watch, 1);
  let runner;
  do ({ runner } = await examineHost(options));
  while (runner.ok);
  clearInterval(watching);
  console.log(runner.failure.reason);`;

describe("a refused examination leaves no file and no process behind", () => {
  const refusals: [string, string, string][] = [
    ["whose sandbox cannot be set up", "broken", "--no-such-option"],
    ["that its caller cancels", "cancelled", "cancelled"],
  ];
  for (const [name, how, reason] of refusals)
    confinedTest(
      name,
      async () => {
        const scope = newStageScope();
        const nothingLeft = watchTraces(scope);
        try {
          const started = performance.now();
          const { exitCode, stdout, stderr } = Bun.spawnSync(
            [process.execPath, "-e", EXAMINER, how],
            {
              env: {
                HOME: homedir(),
                NODE_ENV: "test",
                XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
                [STAGE_SCOPE_ENV]: scope,
              },
              stdout: "pipe",
              stderr: "pipe",
              timeout: TIMEOUT,
            },
          );
          expectSpawnExit({ exitCode, stdout, stderr }, 0);
          expect(stdout.toString()).toContain(reason);
          // Nor does it wait for a forgotten process, which lasts for a minute.
          expect(performance.now() - started).toBeLessThan(45_000);
          await nothingLeft();
        } finally {
          removeStageScope(scope);
        }
      },
      TIMEOUT,
    );
});

describe("a host that changed or lacks a part", () => {
  confinedTest(
    "whose sandbox cannot be set up is refused with what bubblewrap said",
    async () => {
      const seam = {
        sandbox: (args: string[]) => ["--no-such-option", ...args],
      };
      const { runner } = await examineHost({ seam });
      expect(!runner.ok && runner.failure.reason).toContain(
        "the sandbox could not be set up: bwrap: Unknown option --no-such-option",
      );
    },
    TIMEOUT,
  );

  confinedTest(
    "confines nothing more once a program it was verified with is another",
    async () => {
      const bun = join(scratch("runtime"), "bun");
      copyFileSync(process.execPath, bun);
      const { runner } = await examineHost({ bun });
      if (!runner.ok) throw new Error(runner.failure.reason);
      const check = checkOf('console.log("ran")');
      expect(outputOf(await runner.value.run(check)).stdout).toBe("ran\n");
      utimesSync(bun, 0, 0);
      expect(await runner.value.run(check)).toMatchObject({
        ok: false,
        failure: { code: "not-confined" },
      });
    },
    TIMEOUT,
  );

  test("limits that are no whole number above zero confine nothing", async () => {
    for (const processes of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      const { runner } = await examineHost({
        limits: { ...DEFAULT_LIMITS, processes },
      });
      expect(runner).toMatchObject({
        ok: false,
        failure: { code: "not-confined" },
      });
      expect(!runner.ok && runner.failure.reason).toContain("processes");
    }
  });

  confinedTest(
    "is examined no further once the caller cancels",
    async () => {
      const verified = await verifyConfinement({ signal: AbortSignal.abort() });
      expect(verified).toMatchObject({
        ok: false,
        failure: { code: "not-confined" },
      });
    },
    TIMEOUT,
  );

  confinedTest(
    "takes no hole from a caller of the public function",
    async () => {
      const options = { seam: { sandbox: unfiltered } };
      const verified = await verifyConfinement(options as object);
      expect(
        verified.ok && verified.value.probes.every(({ denied }) => denied),
      ).toBe(true);
    },
    TIMEOUT,
  );
});
