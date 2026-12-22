/**
 * process-cwd.ts: a process listing is an answer only when it is complete.
 * Errors that name a process which ended are accepted, and so is one whose
 * working directory its owner cannot read because it holds privileges its
 * owner lacks or runs in a nested PID namespace (a container's); any other
 * error, an ordinary process of the probe's own PID namespace whose
 * directory cannot be read included, makes the listing no answer.
 */
import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cwdHolders,
  detachedCarriers,
  holdersIn,
  parseCwdListing,
  scanCwds,
  type AsyncProbeRun,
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

/** A runner answering the listing with `listing`, and batched status probes from `statuses`. */
function runner(
  listing: RunResult,
  statuses: Record<string, RunResult> = {},
): { run: ProbeRun; calls: string[][] } {
  const calls: string[][] = [];
  const run: ProbeRun = (argv, cwd) => {
    calls.push(argv);
    if (argv[0] === "sh" && argv.length === 3) {
      expect(cwd).toBe("/");
      return listing;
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

describe("a denied process that ended but is still listed", () => {
  /** The answer when `pid` is denied, its status read by the real probe from under `proc`. */
  function denied(pid: string, proc = "/proc") {
    const run: ProbeRun = (argv) => {
      if (argv.length === 3)
        return result(
          1,
          "/proc/1\t/\n",
          `find: '/proc/${pid}/cwd': Permission denied\n`,
        );
      const read = Bun.spawnSync(
        argv.map((arg) => arg.replace("/proc/$p/", `${proc}/$p/`)),
        { cwd: "/" },
      );
      return result(read.exitCode ?? 1, read.stdout.toString());
    };
    return cwdHolders(run, TOP, "linux");
  }
  const busy = (pid: string) => ({
    unknown: `process ${pid}'s working directory cannot be read`,
  });

  test.skipIf(process.platform !== "linux")(
    "holds no tree while its parent has yet to collect it",
    async () => {
      // The shell's child ends at once, and the `sleep` the shell becomes never collects it.
      const parent = Bun.spawn(["sh", "-c", "true & echo $!; exec sleep 600"], {
        stdio: ["ignore", "pipe", "ignore"],
      });
      try {
        const { value } = await parent.stdout.getReader().read();
        const pid = new TextDecoder().decode(value).trim();
        const state = () => readFileSync(`/proc/${pid}/status`, "utf8");
        const until = performance.now() + 10_000;
        while (!/^State:\tZ/m.test(state()) && performance.now() < until)
          await Bun.sleep(20);
        expect(state()).toMatch(/^State:\tZ/m);
        expect(denied(pid)).toEqual({ pids: [] });
      } finally {
        parent.kill("SIGKILL");
        await parent.exited;
      }
    },
    20_000,
  );

  test.skipIf(process.platform !== "linux").each([
    ["Z (zombie)", "1", { pids: [] }],
    ["X (dead)", "0", { pids: [] }],
    // Its first thread exited, and the others still work in its directory.
    ["Z (zombie)", "2", busy("42")],
    ["Z (zombie)", "10", busy("42")],
    ["S (sleeping)", "1", busy("42")],
  ])("in state %s with %s threads", (state, threads, answer) => {
    const proc = mkdtempSync(join(tmpdir(), "proc-status-"));
    try {
      mkdirSync(join(proc, "42"));
      writeFileSync(
        join(proc, "42", "status"),
        `Name:\tx\nState:\t${state}\nTgid:\t42\nNStgid:\t42\nThreads:\t${threads}\nCapPrm:\t${NO_CAPS}\n`,
      );
      expect(denied("42", proc)).toEqual(answer);
    } finally {
      rmSync(proc, { recursive: true, force: true });
    }
  });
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
        expect(holdersIn(scan, tree)).toEqual(cwdHolders(run, tree, "linux"));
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
        expect(holdersIn(scan, TOP)).toEqual(answer);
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
      // both in one shell run and fail closed on own.
      const answer = cwdHolders(run, TOP, "linux");
      expect(calls).toHaveLength(2);
      expect(answer).toEqual({
        unknown: `process ${own}'s working directory cannot be read`,
      });
    },
  );
});
