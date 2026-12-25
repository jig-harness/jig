/**
 * process-cwd.ts: a process listing is an answer only when it is complete.
 * Errors that name a process which ended are accepted, and so is one whose
 * working directory its owner cannot read because it holds privileges its
 * owner lacks or runs in a nested PID namespace (a container's) that does
 * not mount the tree (nested-mounts.test.ts has one that does); a process
 * whose working directory path is too long for the kernel to return also
 * makes the listing no answer, naming that process; any other
 * error, an ordinary process of the probe's own PID namespace whose
 * directory cannot be read and that does not prove to be exiting included,
 * makes the listing no answer.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  cwdHolders,
  detachedCarriers,
  holdersIn,
  parseCwdListing,
  scanCwds,
  type AsyncProbeRun,
  type CwdAnswer,
  type ProbeRun,
} from "../../../packages/harness/src/shared/process-cwd.ts";
import type { RunResult } from "../../../packages/harness/src/shared/orca-workspace/runner.ts";

const TOP = "/w/holder";
const result = (status: number, stdout: string, stderr = ""): RunResult => ({
  status,
  stdout,
  stderr,
});
/** A `/proc/<pid>/status` read with `CapPrm` set to `permitted` and, when `nstgid` is given, an `NStgid:` line of those pids. */
const statusFile = (permitted: string, nstgid?: string) =>
  result(
    0,
    `Name:\tx\nTgid:\t42\n${nstgid === undefined ? "" : `NStgid:\t${nstgid}\n`}CapInh:\t0\nCapPrm:\t${permitted}\nCapEff:\t0\n`,
  );
/** The probe's own status in its own PID namespace: one pid on `NStgid:`. */
const SELF = result(0, "Name:\tcat\nTgid:\t9\nNStgid:\t9\n");
const NO_CAPS = "0000000000000000";

/** Format one `/proc/.../status` mock result as a `STATUS_PROBE` section body + `==rc:<n>==`. */
function statusSection(entry: RunResult): string {
  if (entry.status !== 0) {
    const rc = /No such (?:file or directory|process)/.test(entry.stderr)
      ? 1
      : 2;
    return `==rc:${rc}==\n`;
  }
  const kept = entry.stdout
    .split("\n")
    .filter((line) => /^(?:CapPrm|NStgid):/.test(line))
    .join("\n");
  return `${kept ? `${kept}\n` : ""}==rc:0==\n`;
}

/**
 * A runner answering the listing with `listing`, batched status probes from
 * `statuses`, and the probe resolving a tree's symbolic links from `resolved`
 * (each tree resolving to itself when absent there). A process whose mounts
 * are asked for is in a container that mounts none of the host's trees.
 */
function runner(
  listing: RunResult,
  statuses: Record<string, RunResult> = {},
  resolved: Record<string, RunResult> = {},
  /** The mount probe's return code for a pid; one without an entry is read. */
  mounted: Record<string, 1 | 2> = {},
): { run: ProbeRun; calls: string[][] } {
  const calls: string[][] = [];
  const run: ProbeRun = (argv, cwd) => {
    calls.push(argv);
    if (argv[0] === "sh" && argv[3] === "resolve") {
      expect(cwd).toBe("/");
      const tree = argv[4] as string;
      return resolved[tree] ?? result(0, `${tree}\n`);
    }
    if (argv[0] === "sh" && argv.length === 3) {
      expect(cwd).toBe("/");
      return listing;
    }
    if (argv[0] === "sh" && argv[3] === "mounts") {
      expect(cwd).toBe("/");
      const sections = argv
        .slice(4)
        .map((pid) =>
          mounted[pid] === undefined
            ? `==pid:${pid}==\n90 80 0:50 / /\n==rc:0==\n`
            : `==pid:${pid}==\n==rc:${mounted[pid]}==\n`,
        );
      return result(
        0,
        `==self==\n20 1 8:1 / /\n==rc:0==\n${sections.join("")}`,
      );
    }
    if (argv[0] === "sh" && argv[3] === "sh") {
      expect(cwd).toBe("/");
      const pids = argv.slice(4);
      let out = `==self==\n${statusSection(statuses.self ?? SELF)}`;
      for (const pid of pids) {
        const entry =
          statuses[pid] ??
          result(1, "", `cat: /proc/${pid}/status: No such file or directory`);
        out += `==pid:${pid}==\n${statusSection(entry)}`;
      }
      return result(0, out);
    }
    return result(1, "", `unexpected probe: ${argv.join(" ")}`);
  };
  return { run, calls };
}

describe("parseCwdListing", () => {
  test("reads /proc's lines and lsof's fields, matching the tree and what is under it only", () => {
    expect(
      parseCwdListing(
        "/proc/1\t/\n/proc/2\t/w/holder\n/proc/3\t/w/holder/sub\n/proc/4\t/w/holder-2\n/proc/5\t\n",
        TOP,
      ),
    ).toEqual({ pids: ["2", "3"], unread: ["5"], partial: [] });
    expect(
      parseCwdListing("p10\nfcwd\nn/w/holder/x\np11\nfcwd\nn/w/other\n", TOP),
    ).toEqual({ pids: ["10"], unread: [], partial: [] });
  });
});

describe("parseCwdListing lsof escapes", () => {
  test("matches a tree whose name lsof printed with byte escapes", () => {
    expect(
      parseCwdListing(
        "p10\nfcwd\nn/w/caf\\xc3\\xa9/x\np11\nfcwd\nn/w/other\n",
        "/w/café",
      ),
    ).toEqual({ pids: ["10"], unread: [], partial: [] });
  });
});

describe("parseCwdListing lsof control characters", () => {
  test.each([
    ["C escape", "/w/my\\ttree/x", "/w/my\ttree"],
    ["caret notation", "/w/my^Itree/x", "/w/my\ttree"],
    ["literal caret", "/w/my^Itree/x", "/w/my^Itree"],
    ["doubled backslash", "/w/a\\\\b/x", "/w/a\\b"],
  ])("matches a name printed with a %s", (_label, printed, top) => {
    expect(parseCwdListing(`p10\nfcwd\nn${printed}\n`, top)).toEqual({
      pids: ["10"],
      unread: [],
      partial: [],
    });
  });

  test("leaves a different tree alone", () => {
    expect(parseCwdListing("p10\nfcwd\nn/w/my^Itree/x\n", "/w/other")).toEqual({
      pids: [],
      unread: [],
      partial: [],
    });
  });
});

describe("cwdHolders", () => {
  test("answers from a clean listing", () => {
    const { run } = runner(result(0, "/proc/1\t/\n/proc/2\t/w/holder/a\n"));
    expect(cwdHolders(run, TOP, "linux")).toEqual({ pids: ["2"] });
  });

  test("is no answer when lsof gave only part of a name, as `/ -- work/holder`", () => {
    const { run } = runner(result(0, "p7\nfcwd\nn/ -- work/holder\n"));
    expect(cwdHolders(run, TOP, "linux")).toEqual({
      unknown:
        "lsof gave only part of a working directory's name (/ -- work/holder)",
    });
  });

  test("accepts exit 1 when every error names a process that ended", () => {
    const { run } = runner(
      result(
        1,
        "/proc/1\t/\n",
        "find: '/proc/77': No such file or directory\nfind: '/proc/78/cwd': No such file or directory\n",
      ),
    );
    expect(cwdHolders(run, TOP, "linux")).toEqual({ pids: [] });
  });

  test("is no answer when a working directory path is too long to read, naming that process", () => {
    const { run, calls } = runner(
      result(
        1,
        "/proc/1\t/\n/proc/42\t\n",
        "find: '/proc/42/cwd': File name too long\n",
      ),
    );
    expect(cwdHolders(run, TOP, "linux")).toEqual({
      unknown: "process 42's working directory path is too long to read",
    });
    // The refusal comes before any status probe is asked.
    expect(calls).toHaveLength(1);
  });

  test("accepts a process that exits while find visits its task directory", () => {
    const { run } = runner(
      result(1, "/proc/1\t/\n", "find: '/proc/77/task': No such process\n"),
    );
    expect(cwdHolders(run, TOP, "linux")).toEqual({ pids: [] });
    const denied = runner(
      result(1, "/proc/1\t/\n", "find: '/proc/77/cwd': Permission denied\n"),
      {
        "77": result(1, "", "cat: /proc/77/status: No such process"),
      },
    );
    expect(cwdHolders(denied.run, TOP, "linux")).toEqual({ pids: [] });
  });

  test("accepts a denied process that holds privileges its owner lacks, or ended since", () => {
    const { run, calls } = runner(
      result(1, "/proc/1\t/\n", "find: '/proc/42/cwd': Permission denied\n"),
      { "42": statusFile("0000000800000000") },
    );
    expect(cwdHolders(run, TOP, "linux")).toEqual({ pids: [] });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(calls[1]?.slice(4)).toEqual(["42"]);
    expect(calls.some((argv) => argv[0] === "cat")).toBe(false);
    const gone = runner(
      result(1, "/proc/1\t/\n", "find: '/proc/43/cwd': Permission denied\n"),
    );
    expect(cwdHolders(gone.run, TOP, "linux")).toEqual({ pids: [] });
  });

  test("is no answer when an ordinary process's directory cannot be read", () => {
    const denied = runner(
      result(1, "/proc/1\t/\n", "find: '/proc/42/cwd': Permission denied\n"),
      { "42": statusFile("0000000000000000") },
    );
    expect(cwdHolders(denied.run, TOP, "linux")).toEqual({
      unknown: "process 42's working directory cannot be read",
    });
    const blank = runner(result(0, "/proc/1\t/\n/proc/9\t\n"), {
      "9": result(1, "", "cat: /proc/9/status: Permission denied"),
    });
    expect(cwdHolders(blank.run, TOP, "linux")).toEqual({
      unknown: "process 9's working directory and status cannot be read",
    });
  });

  test.each([
    ["tabs", "42\t1"],
    ["spaces, several levels deep", "42 7 1"],
  ])(
    "accepts a denied or unread process in a nested PID namespace, its pids separated by %s",
    (_label, nstgid) => {
      const denied = runner(
        result(1, "/proc/1\t/\n", "find: '/proc/42/cwd': Permission denied\n"),
        { "42": statusFile(NO_CAPS, nstgid) },
      );
      expect(cwdHolders(denied.run, TOP, "linux")).toEqual({ pids: [] });
      const blank = runner(result(0, "/proc/1\t/\n/proc/42\t\n"), {
        "42": statusFile(NO_CAPS, nstgid),
      });
      expect(cwdHolders(blank.run, TOP, "linux")).toEqual({ pids: [] });
    },
  );

  test.each([
    ["a single pid on NStgid", "42"],
    ["no NStgid line", undefined],
  ])(
    "is no answer for a denied or unread process of the probe's own PID namespace: %s",
    (_label, nstgid) => {
      const unknown = {
        unknown: "process 42's working directory cannot be read",
      };
      const denied = runner(
        result(1, "/proc/1\t/\n", "find: '/proc/42/cwd': Permission denied\n"),
        { "42": statusFile(NO_CAPS, nstgid) },
      );
      expect(cwdHolders(denied.run, TOP, "linux")).toEqual(unknown);
      const blank = runner(result(0, "/proc/1\t/\n/proc/42\t\n"), {
        "42": statusFile(NO_CAPS, nstgid),
      });
      expect(cwdHolders(blank.run, TOP, "linux")).toEqual(unknown);
    },
  );

  test("is no answer for any other error, a failed listing or an empty one", () => {
    expect(
      cwdHolders(
        runner(result(1, "/proc/1\t/\n", "find: memory exhausted\n")).run,
        TOP,
      ),
    ).toEqual({ unknown: "find: memory exhausted" });
    expect(
      cwdHolders(runner(result(2, "", "lsof: not found\n")).run, TOP),
    ).toEqual({
      unknown: "the process listing failed (exit 2): lsof: not found",
    });
    expect(cwdHolders(runner(result(0, "")).run, TOP)).toEqual({
      unknown: "the process listing failed (exit 0): no output",
    });
  });
});

describe("lsof's warnings about mounts it cannot stat", () => {
  const warning = (mount: string) =>
    `lsof: WARNING: can't stat() nfs file system ${mount}\n      Output information may be incomplete.\n`;
  const assumed = '      assuming "dev=1000006" from mount table\n';
  const listing = "p1\nfcwd\nn/\np7\nfcwd\nn/w/holder/a\n";
  const unrelated =
    warning("/Volumes/Backups") + assumed + warning("/w/holder-2");
  /** The one listing's answer for `top`, asked both ways; `real` is `top` resolved on the host. */
  const answers = async (stderr: string, top: string, real = top) => {
    const { run } = runner(
      result(1, listing, stderr),
      {},
      { [top]: result(0, `${real}\n`) },
    );
    const scan = await scanCwds(
      async (argv, cwd) => run(argv, cwd),
      {},
      "darwin",
    );
    return [cwdHolders(run, top, "darwin"), holdersIn(scan, top, real)];
  };

  test("a mount that neither holds the tree nor lies inside it is set aside", async () => {
    const held = { pids: ["7"] };
    expect(await answers(unrelated, TOP)).toEqual([held, held]);
    const free = { pids: [] };
    expect(await answers(unrelated, "/w/other")).toEqual([free, free]);
  });

  test.each(["/", "/w", TOP, `${TOP}/cache`])(
    "the tree's own mount, or one inside it, is no answer: %s",
    async (mount) => {
      const unknown = {
        unknown: `lsof could not stat the file system at ${mount}`,
      };
      expect(await answers(unrelated + warning(mount), TOP)).toEqual([
        unknown,
        unknown,
      ]);
    },
  );

  test("a mount holding the tree only as resolved on the host is no answer", async () => {
    const unknown = {
      unknown: "lsof could not stat the file system at /mnt/work",
    };
    expect(
      await answers(warning("/mnt/work"), "/work/tree", "/mnt/work/tree"),
    ).toEqual([unknown, unknown]);
    // The resolved name is compared too, not instead of the given one.
    const free = { pids: [] };
    expect(
      await answers(warning("/mnt/other"), "/work/tree", "/mnt/work/tree"),
    ).toEqual([free, free]);
  });

  test("an unrelated warning still lets both probes find a holder under the resolved tree", async () => {
    const held = { pids: ["7"] };
    expect(await answers(unrelated, "/alias/tree", TOP)).toEqual([held, held]);
  });

  test("OpenBSD's cwd listing ignores a warning only outside the queried tree", async () => {
    // Recorded from lsof 4.99.7 on OpenBSD 7.9 after the device cache was warm.
    const mount = "/tmp/hidden/mount";
    const stderr = `lsof: WARNING: can't stat() mfs file system ${mount}\n      Output information may be incomplete.\n      assuming "dev=0" from mount table\n`;
    const { run } = runner(
      result(0, "p76864\nn/tmp/work\np93583\nn/tmp/work\n", stderr),
    );
    const held = { pids: ["76864", "93583"] };
    const unknown = {
      unknown: `lsof could not stat the file system at ${mount}`,
    };
    const scan = await scanCwds(
      async (argv, cwd) => run(argv, cwd),
      {},
      "openbsd",
    );
    expect(cwdHolders(run, "/tmp/work", "openbsd")).toEqual(held);
    expect(holdersIn(scan, "/tmp/work", "/tmp/work")).toEqual(held);
    expect(cwdHolders(run, mount, "openbsd")).toEqual(unknown);
    expect(holdersIn(scan, mount, mount)).toEqual(unknown);
  });

  test("a tree that cannot be resolved on the host is no answer beside a warning", async () => {
    const { run, calls } = runner(
      result(1, listing, warning("/Volumes/Backups")),
      {},
      { [TOP]: result(1, "", `cd: ${TOP}: No such file or directory`) },
    );
    expect(cwdHolders(run, TOP, "darwin")).toEqual({
      unknown: `lsof could not stat a file system and ${TOP} cannot be resolved to compare with it: cd: ${TOP}: No such file or directory`,
    });
    // Without a warning the tree is not resolved at all.
    const quiet = runner(result(0, listing));
    expect(cwdHolders(quiet.run, TOP, "darwin")).toEqual({ pids: ["7"] });
    expect(quiet.calls).toHaveLength(1);
    expect(calls).toHaveLength(2);
    const scan = await scanCwds(
      async (argv, cwd) => run(argv, cwd),
      {},
      "darwin",
    );
    expect(holdersIn(scan, TOP)).toEqual({
      unknown:
        "lsof could not stat the file system at /Volumes/Backups and the tree's resolved name is unknown",
    });
  });

  test("an escaped mount name, or any other line beside a warning, is no answer", async () => {
    for (const line of [
      "lsof: WARNING: can't stat() nfs file system /Volumes/a\\x01b",
      "lsof: no pwd entry for UID 1001",
    ]) {
      const unknown = { unknown: line };
      expect(await answers(`${unrelated}${line}\n`, TOP)).toEqual([
        unknown,
        unknown,
      ]);
    }
  });
});

describe("detachedCarriers", () => {
  const ENTRY = "JIG_HOOK_WORKTREE=/w/a";
  const LATEST = 4_000_000_000;

  test("passes only numeric pids to one probe, and reads a failed probe as none", async () => {
    const calls: string[][] = [];
    const failing: AsyncProbeRun = async (argv, cwd) => {
      calls.push(argv);
      expect(cwd).toBe("/");
      return result(2, "", "sh: broken");
    };
    expect(
      await detachedCarriers(failing, ["12", "../self", "13"], ENTRY, LATEST),
    ).toEqual(new Set());
    expect(calls).toHaveLength(1);
    expect(calls[0]?.slice(3)).toEqual([
      "sh",
      ENTRY,
      String(LATEST),
      "12",
      "13",
    ]);
    expect(await detachedCarriers(failing, ["x"], ENTRY, LATEST)).toEqual(
      new Set(),
    );
    expect(calls).toHaveLength(1);
  });

  test("keeps only the pids it was asked about", async () => {
    const run: AsyncProbeRun = async () => result(0, "12\n99\n");
    expect(await detachedCarriers(run, ["12", "13"], ENTRY, LATEST)).toEqual(
      new Set(["12"]),
    );
  });

  test.skipIf(process.platform !== "linux")(
    "finds a detached process started with the entry, never one with a terminal or without it",
    async () => {
      const run: AsyncProbeRun = async (argv, cwd) => {
        const r = Bun.spawnSync(argv, {
          cwd: cwd ?? "/",
          stdout: "pipe",
          stderr: "pipe",
        });
        return {
          status: r.exitCode ?? 1,
          stdout: r.stdout.toString(),
          stderr: r.stderr.toString(),
        };
      };
      const env = { ...process.env, JIG_HOOK_WORKTREE: "/w/a" };
      const spawn = (argv: string[], withEntry: boolean) =>
        Bun.spawn(argv, {
          env: withEntry ? env : { ...process.env, JIG_HOOK_WORKTREE: "/w/b" },
          stdio: ["ignore", "ignore", "ignore"],
        });
      const daemon = spawn(["setsid", "sleep", "600"], true);
      const other = spawn(["setsid", "sleep", "600"], false);
      // `script` gives the shell it starts a terminal of its own.
      const typed = spawn(
        ["setsid", "script", "-qec", "exec sleep 600", "/dev/null"],
        true,
      );
      let shell: string | undefined;
      try {
        const until = performance.now() + 10_000;
        while (shell === undefined && performance.now() < until) {
          const children = Bun.spawnSync([
            "ps",
            "-o",
            "pid=",
            "--ppid",
            String(typed.pid),
          ]);
          shell =
            children.stdout.toString().trim().split("\n")[0]?.trim() ||
            undefined;
          if (shell === undefined) await Bun.sleep(20);
        }
        if (shell === undefined) throw new Error("script started no shell");
        const pids = [String(daemon.pid), String(other.pid), shell];
        let found = new Set<string>();
        while (performance.now() < until) {
          found = await detachedCarriers(run, pids, ENTRY, LATEST);
          if (found.has(String(daemon.pid))) break;
          await Bun.sleep(20);
        }
        expect(found).toEqual(new Set([String(daemon.pid)]));
        // Work that started after the bound inherited the entry from elsewhere.
        const early = Date.now() / 1000 - 3600;
        expect(
          await detachedCarriers(run, [String(daemon.pid)], ENTRY, early),
        ).toEqual(new Set());
      } finally {
        for (const child of [daemon, other, typed]) child.kill("SIGKILL");
        // SIGKILL does not reach the child `script` started.
        if (shell !== undefined) Bun.spawnSync(["kill", "-KILL", shell]);
      }
    },
    20_000,
  );
});

describe("scanCwds and holdersIn", () => {
  const trees = ["/w/holder", "/w/other", "/w/holder-2", "/w/caf\u00e9"];
  const cases: [string, RunResult, Record<string, RunResult>][] = [
    [
      "a clean /proc listing",
      result(0, "/proc/1\t/\n/proc/2\t/w/holder/a\n/proc/3\t/w/other\n"),
      {},
    ],
    [
      "an lsof listing with escaped names and a partial one",
      result(0, "p10\nfcwd\nn/w/caf\\xc3\\xa9/x\np11\nfcwd\nn/w/holder\n"),
      {},
    ],
    ["a partial lsof name", result(0, "p7\nfcwd\nn/ -- work/holder\n"), {}],
    [
      "a denied process with privileges its owner lacks",
      result(1, "/proc/1\t/\n", "find: '/proc/42/cwd': Permission denied\n"),
      { "42": statusFile("0000000800000000") },
    ],
    [
      "a denied ordinary process",
      result(1, "/proc/1\t/\n", "find: '/proc/42/cwd': Permission denied\n"),
      { "42": statusFile("0000000000000000") },
    ],
    [
      "a denied process in a nested PID namespace",
      result(1, "/proc/1\t/\n", "find: '/proc/42/cwd': Permission denied\n"),
      { "42": statusFile(NO_CAPS, "42\t1") },
    ],
    [
      "an unread process in a nested PID namespace",
      result(0, "/proc/1\t/\n/proc/42\t\n"),
      { "42": statusFile(NO_CAPS, "42\t1") },
    ],
    [
      "a denied process with a single pid on NStgid",
      result(1, "/proc/1\t/\n", "find: '/proc/42/cwd': Permission denied\n"),
      { "42": statusFile(NO_CAPS, "42") },
    ],
    [
      "an unreadable directory whose status cannot be read",
      result(0, "/proc/1\t/\n/proc/9\t\n"),
      { "9": result(1, "", "cat: /proc/9/status: Permission denied") },
    ],
    [
      "an error that is no answer",
      result(1, "/proc/1\t/\n", "find: boom\n"),
      {},
    ],
    [
      "a working directory path too long to read",
      result(1, "/proc/1\t/\n", "find: '/proc/42/cwd': File name too long\n"),
      {},
    ],
    ["a failed listing", result(2, "", "lsof: not found\n"), {}],
    [
      "a partial lsof name beside a denied ordinary process",
      result(
        1,
        "p7\nfcwd\nn/ -- work/holder\n",
        "find: '/proc/42/cwd': Permission denied\n",
      ),
      { "42": statusFile("0000000000000000") },
    ],
  ];

  test.each(cases)(
    "gives every tree the answer its own probe gave: %s",
    async (_name, listing, statuses) => {
      const { run } = runner(listing, statuses);
      const scan = await scanCwds(
        async (argv, cwd) => run(argv, cwd),
        {},
        "linux",
      );
      for (const tree of trees)
        expect(holdersIn(scan, tree, tree)).toEqual(
          cwdHolders(run, tree, "linux"),
        );
    },
  );

  test.each([
    ["a nested NStgid", "42\t1", { pids: ["2"] }],
    [
      "a single-pid NStgid",
      "42",
      { unknown: "process 42's working directory cannot be read" },
    ],
    [
      "no NStgid line",
      undefined,
      { unknown: "process 42's working directory cannot be read" },
    ],
  ])(
    "judges a denied or unread process without privileges by its PID namespace: %s",
    async (_label, nstgid, answer) => {
      for (const listing of [
        result(
          1,
          "/proc/1\t/\n/proc/2\t/w/holder\n",
          "find: '/proc/42/cwd': Permission denied\n",
        ),
        result(0, "/proc/1\t/\n/proc/2\t/w/holder\n/proc/42\t\n"),
      ]) {
        const { run } = runner(listing, { "42": statusFile(NO_CAPS, nstgid) });
        const scan = await scanCwds(
          async (argv, cwd) => run(argv, cwd),
          {},
          "linux",
        );
        expect(holdersIn(scan, TOP, TOP)).toEqual(answer);
      }
    },
  );

  test("starts no status read once its signal fires, and hands each read the time left", async () => {
    const abort = new AbortController();
    const limits: (number | undefined)[] = [];
    const reads: string[][] = [];
    const probe: AsyncProbeRun = async (argv, _cwd, limit) => {
      limits.push(limit);
      reads.push(argv);
      if (argv[0] === "sh") {
        abort.abort();
        return result(
          1,
          "/proc/1\t/\n",
          "find: '/proc/42/cwd': Permission denied\n",
        );
      }
      return statusFile("0000000000000000");
    };
    const scan = await scanCwds(probe, {
      signal: abort.signal,
      deadlineMs: 5_000,
    });
    expect(scan).toEqual({ unknown: "the process scan was stopped" });
    expect(reads).toHaveLength(1);
    expect(limits[0]).toBeGreaterThanOrEqual(1);
    expect(limits[0]).toBeLessThanOrEqual(5);
  });

  test("is no answer when /proc is an ancestor namespace's, whatever a denied process shows", async () => {
    const listing = result(
      1,
      "/proc/1\t/\n/proc/42\t\n",
      "find: '/proc/42/cwd': Permission denied\n",
    );
    const { run } = runner(listing, {
      "42": statusFile(NO_CAPS, "42\t1"),
      self: result(0, "Name:\tcat\nNStgid:\t90\t9\n"),
    });
    const answer = cwdHolders(run, TOP, "linux");
    expect(answer).toHaveProperty("unknown");
    const scan = await scanCwds(
      async (argv, cwd) => run(argv, cwd),
      {},
      "linux",
    );
    expect(holdersIn(scan, TOP)).toHaveProperty("unknown");
  });

  test("stops waiting for a read in flight when the signal fires", async () => {
    const abort = new AbortController();
    const scan = scanCwds(() => new Promise<never>(() => undefined), {
      signal: abort.signal,
    });
    abort.abort();
    expect(await scan).toEqual({ unknown: "the process scan was stopped" });
  });

  test("a clean listing that finishes past the deadline is no answer", async () => {
    const scan = await scanCwds(
      async () => {
        await Bun.sleep(1_100);
        return result(0, "/proc/1\t/\n");
      },
      { deadlineMs: 1_000 },
    );
    expect(scan).toEqual({ unknown: "the process scan ran past its deadline" });
  });

  test("starts nothing once the deadline is spent", async () => {
    let calls = 0;
    const scan = await scanCwds(
      async () => {
        calls++;
        return result(0, "/proc/1\t/\n");
      },
      { deadlineMs: 0 },
    );
    expect(scan).toEqual({ unknown: "the process scan ran past its deadline" });
    expect(calls).toBe(0);
  });

  test("asks the host once however many trees it is asked about", async () => {
    const { run, calls } = runner(
      result(
        1,
        "/proc/1\t/\n/proc/2\t/w/t5/a\n",
        "find: '/proc/42/cwd': Permission denied\n",
      ),
      { "42": statusFile("0000000800000000") },
    );
    const probe: AsyncProbeRun = async (argv, cwd) => run(argv, cwd);
    const scan = await scanCwds(probe, {}, "linux");
    const answers = Array.from({ length: 50 }, (_, i) =>
      holdersIn(scan, `/w/t${i}`),
    );
    expect(answers[5]).toEqual({ pids: ["2"] });
    expect(
      answers.filter((a) => "pids" in a && a.pids.length > 0),
    ).toHaveLength(1);
    // The listing and one batched status probe for `/proc/self/status` plus denied pids; never per tree or per pid.
    expect(calls).toEqual([
      ["sh", "-c", expect.any(String)],
      ["sh", "-c", expect.any(String), "sh", "42"],
    ]);
  });

  test("batches many denied pids into one status probe without spawning cat", async () => {
    const pids = Array.from({ length: 10 }, (_, i) => String(100 + i));
    const stderr = pids
      .map((pid) => `find: '/proc/${pid}/cwd': Permission denied`)
      .join("\n");
    const statuses: Record<string, RunResult> = {};
    for (const pid of pids) statuses[pid] = statusFile("0000000800000000");
    const { run, calls } = runner(result(1, "/proc/1\t/\n", stderr), statuses);
    expect(cwdHolders(run, TOP, "linux")).toEqual({ pids: [] });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.slice(4)).toEqual(pids);
    expect(calls.some((argv) => argv[0] === "cat")).toBe(false);
  });

  test.skipIf(process.platform !== "linux")(
    "batched status probe runs on real /proc without cat",
    () => {
      const own = String(process.pid);
      const calls: string[][] = [];
      const run: ProbeRun = (argv, cwd) => {
        calls.push(argv);
        if (argv[0] === "sh" && argv.length === 3) {
          return result(
            1,
            "/proc/1\t/\n",
            `find: '/proc/${own}/cwd': Permission denied\nfind: '/proc/999999999/cwd': Permission denied\n`,
          );
        }
        const proc = Bun.spawnSync(argv, {
          ...(cwd === undefined ? {} : { cwd }),
          stdout: "pipe",
          stderr: "pipe",
        });
        return result(
          proc.exitCode ?? 1,
          proc.stdout.toString(),
          proc.stderr.toString(),
        );
      };
      // Own process has no elevated capabilities and is in our PID namespace,
      // while nonexistent pid 999999999 vanished; the live probe must inspect
      // both in one shell run and fail closed on own, which the mount probe
      // then does not find exiting.
      const answer = cwdHolders(run, TOP, "linux");
      expect(calls).toHaveLength(3);
      expect(calls[1]?.slice(4)).toEqual([own, "999999999"]);
      expect(calls[2]?.slice(3)).toEqual(["mounts", own]);
      expect(answer).toEqual({
        unknown: `process ${own}'s working directory cannot be read`,
      });
    },
  );
});

// A process that is exiting loses its working directory before it stops being
// listed, while its status still reads like a live one's.
describe("an ordinary process whose directory went as it exited", () => {
  const listing = result(0, "/proc/1\t/\n/proc/2\t/w/holder\n/proc/42\t\n");
  const statuses = { "42": statusFile(NO_CAPS, "42") };
  const unknown = { unknown: "process 42's working directory cannot be read" };

  test.each<[string, 1 | 2 | undefined, CwdAnswer]>([
    [
      "is passed over once the mount probe proves it exited",
      1,
      { pids: ["2"] },
    ],
    ["blocks when its exit cannot be proved", 2, unknown],
    ["blocks while its mounts still read", undefined, unknown],
  ])("%s", async (_label, rc, answer) => {
    const { run } = runner(
      listing,
      statuses,
      {},
      rc === undefined ? {} : { "42": rc },
    );
    expect(cwdHolders(run, "/w/holder", "linux")).toEqual(answer);
    const scan = await scanCwds(
      async (argv, cwd) => run(argv, cwd),
      {},
      "linux",
    );
    expect(holdersIn(scan, "/w/holder", "/w/holder")).toEqual(answer);
  });

  test("another one that is not exiting still blocks beside it", () => {
    const { run } = runner(
      result(0, "/proc/42\t\n/proc/43\t\n"),
      { ...statuses, "43": statusFile(NO_CAPS, "43") },
      {},
      { "42": 1 },
    );
    expect(cwdHolders(run, TOP, "linux")).toEqual({
      unknown: "process 43's working directory cannot be read",
    });
  });

  test.skipIf(process.platform !== "linux")(
    "a real process that exited and was not reaped is passed over",
    async () => {
      // `sleep` never reaps the child its shell started; the shell might, so
      // the child ends (at the end of its input) only once `sleep` runs.
      const parent = Bun.spawn(
        [
          "sh",
          "-c",
          "exec 3<&0; (read -r x) <&3 >&- & echo $!; exec sleep 30 3<&- >&-",
        ],
        { stdin: "pipe", stdout: "pipe", stderr: "ignore" },
      );
      try {
        const pid = (await new Response(parent.stdout).text()).trim();
        const state = () =>
          /^State:\s+(\S)/m.exec(
            readFileSync(`/proc/${pid}/status`, "utf8"),
          )?.[1];
        const until = performance.now() + 10_000;
        const comm = () =>
          readFileSync(`/proc/${parent.pid}/comm`, "utf8").trim();
        while (comm() === "sh" && performance.now() < until) await Bun.sleep(5);
        parent.stdin.end();
        while (state() !== "Z" && performance.now() < until) await Bun.sleep(5);
        expect(state()).toBe("Z");
        const run: ProbeRun = (argv, cwd) => {
          if (argv.length === 3)
            return result(0, `/proc/1\t/\n/proc/${pid}\t\n`);
          const proc = Bun.spawnSync(argv, {
            ...(cwd === undefined ? {} : { cwd }),
          });
          return result(proc.exitCode ?? 1, proc.stdout.toString());
        };
        expect(cwdHolders(run, TOP, "linux")).toEqual({ pids: [] });
      } finally {
        parent.kill("SIGKILL");
        await parent.exited;
      }
    },
    20_000,
  );
});
