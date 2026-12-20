/**
 * windows-cwd.ts and the Windows branch of process-cwd.ts: the Windows
 * listing is an answer only when it is whole, a process of another user is
 * skipped, one of this user whose directory cannot be read blocks every
 * tree, and paths compare as Windows compares them. The helper itself runs
 * only on Windows (process-runtime-windows.native.test.ts); here a runner
 * stands in for it.
 */
import { describe, expect, test } from "bun:test";
import type { RunResult } from "../../../packages/harness/src/shared/orca-workspace/runner.ts";
import {
  cwdHolders,
  detachedCarriers,
  holdersIn,
  scanCwds,
  type AsyncProbeRun,
  type ProbeRun,
} from "../../../packages/harness/src/shared/process-cwd.ts";
import {
  insideWindows,
  readWindowsCwdListing,
  WINDOWS_CWD_SCRIPT,
  windowsCwdArgv,
  windowsPathKey,
} from "../../../packages/harness/src/shared/windows-cwd.ts";

const SELF = "S-1-5-21-1000-2000-3000-1001";
const ok = (stdout: string, stderr = ""): RunResult => ({
  status: 0,
  stdout,
  stderr,
});
/** A whole listing of `rows`, as the helper prints it. */
const listing = (...rows: string[]): RunResult =>
  ok([`jig-cwd\t${SELF}`, ...rows, `end\t${rows.length}`, ""].join("\r\n"));

/** A runner that answers the Windows probe with `answer` and checks how it was called. */
function windowsRunner(answer: RunResult): {
  run: ProbeRun;
  calls: string[][];
} {
  const calls: string[][] = [];
  const run: ProbeRun = (argv, cwd) => {
    calls.push(argv);
    expect(argv[0]).toMatch(/powershell\.exe$/i);
    expect(cwd).toBeDefined();
    return answer;
  };
  return { run, calls };
}

describe("readWindowsCwdListing", () => {
  test("keeps each directory, skips what ended and other users' processes, and is not blocked", () => {
    expect(
      readWindowsCwdListing(
        listing(
          "4\tother",
          "500\tgone",
          "600\tdir\tC:\\work\\tree",
          "700\tdir\t\\\\?\\C:\\work\\tree\\sub",
        ),
      ),
    ).toEqual({
      entries: [
        { pid: "600", path: "C:\\work\\tree" },
        { pid: "700", path: "\\\\?\\C:\\work\\tree\\sub" },
      ],
      blocked: null,
    });
  });

  test("a process of this user whose directory cannot be read blocks the scan", () => {
    const read = readWindowsCwdListing(
      listing(
        "600\tdir\tC:\\a",
        "800\tunreadable\topen 5",
        "900\tunreadable\tmemory",
      ),
    );
    expect(read).toEqual({
      entries: [{ pid: "600", path: "C:\\a" }],
      blocked: "process 800's working directory cannot be read (open 5)",
    });
  });

  test("a process whose ownership cannot be told blocks the scan", () => {
    const read = readWindowsCwdListing(
      listing("600\tdir\tC:\\a", "810\terror\topen 31"),
    );
    expect(read).toEqual({
      entries: [{ pid: "600", path: "C:\\a" }],
      blocked: "whether process 810 is this user's cannot be told (open 31)",
    });
  });

  test("a helper that failed, printed nothing or was cut short is no answer", () => {
    const answers: [RunResult, RegExp][] = [
      [
        { status: 1, stdout: "", stderr: "Add-Type : Cannot add type.\r\n" },
        /failed \(exit 1\): Add-Type : Cannot add type\./,
      ],
      [{ status: -1, stdout: "", stderr: "" }, /failed \(exit -1\): no output/],
      [ok(""), /has no header/],
      [ok("600\tdir\tC:\\a\nend\t1\n"), /has no header/],
      [ok(`jig-cwd\t${SELF}\n600\tdir\tC:\\a\n`), /cut short/],
      [ok(`jig-cwd\t${SELF}\n600\tdir\tC:\\a\nend\t2\n`), /cut short/],
      [ok(`jig-cwd\t${SELF}\n600\tsomething\nend\t1\n`), /cannot read: 600/],
      [ok(`jig-cwd\t${SELF}\n600\tdir\nend\t1\n`), /no absolute directory/],
      [listing("600\tdir\trelative\\dir"), /no absolute directory/],
      [listing("600\tdir\tC:\\a", "600\tgone"), /names process 600 twice/],
      [listing(), /no directory at all/],
      [listing("4\tother"), /no directory at all/],
    ];
    for (const [answer, reason] of answers) {
      const read = readWindowsCwdListing(answer);
      expect("unknown" in read).toBe(true);
      if ("unknown" in read) expect(read.unknown).toMatch(reason);
    }
  });
});

describe("Windows paths", () => {
  test("compare without case, with either separator, a trailing one and the long-path prefix ignored", () => {
    expect(windowsPathKey("c:/Work/Tree/")).toBe("C:\\WORK\\TREE");
    expect(windowsPathKey("\\\\?\\C:\\work\\tree")).toBe("C:\\WORK\\TREE");
    expect(windowsPathKey("\\\\?\\UNC\\host\\share\\tree")).toBe(
      "\\\\HOST\\SHARE\\TREE",
    );
    expect(windowsPathKey("\\\\host\\share\\\\tree\\")).toBe(
      "\\\\HOST\\SHARE\\TREE",
    );
    expect(insideWindows("C:\\work\\tree", "c:/WORK/tree/")).toBe(true);
    expect(
      insideWindows("\\\\?\\C:\\Work\\Tree\\sub\\deep", "C:\\work\\tree"),
    ).toBe(true);
    expect(insideWindows("C:\\straße", "C:\\strasse")).toBe(false);
    expect(insideWindows("C:\\work\\tree2", "C:\\work\\tree")).toBe(false);
    expect(insideWindows("C:\\work", "C:\\work\\tree")).toBe(false);
    expect(insideWindows("D:\\work\\tree", "C:\\work\\tree")).toBe(false);
  });
});

describe("cwdHolders on Windows", () => {
  const rows = listing(
    "11\tdir\tC:\\Users\\me\\.jig\\worktrees\\repo\\tree\\",
    "12\tdir\t\\\\?\\c:\\users\\me\\.jig\\worktrees\\repo\\tree\\src",
    "13\tdir\tC:\\Users\\me\\.jig\\worktrees\\repo\\tree2",
    "14\tother",
    "15\tgone",
  );

  test("names the processes in the tree or under it, never a sibling sharing its prefix", () => {
    const { run, calls } = windowsRunner(rows);
    expect(
      cwdHolders(run, "C:/Users/me/.jig/worktrees/repo/tree", "win32"),
    ).toEqual({ pids: ["11", "12"] });
    expect(
      cwdHolders(run, "C:\\Users\\me\\.jig\\worktrees\\repo\\tree2", "win32"),
    ).toEqual({ pids: ["13"] });
    expect(cwdHolders(run, "C:\\Users\\me\\elsewhere", "win32")).toEqual({
      pids: [],
    });
    // One listing per question, and never a POSIX command.
    expect(calls).toHaveLength(3);
    expect(calls.every((argv) => argv[0] !== "sh")).toBe(true);
  });

  test("a process of this user it cannot read, or a failed helper, is no answer for any tree", () => {
    const blocked = windowsRunner(
      listing("11\tdir\tC:\\elsewhere", "16\tunreadable\tmemory"),
    );
    expect(cwdHolders(blocked.run, "C:\\work\\tree", "win32")).toEqual({
      unknown: "process 16's working directory cannot be read (memory)",
    });
    const broken = windowsRunner({
      status: 1,
      stdout: "",
      stderr: "powershell.exe is not recognized",
    });
    const answer = cwdHolders(broken.run, "C:\\work\\tree", "win32");
    expect("unknown" in answer).toBe(true);
  });
});

describe("scanCwds on Windows", () => {
  test("lists once with the encoded helper from Windows' own directory, and answers every tree from it", async () => {
    const calls: { argv: string[]; cwd: string | undefined }[] = [];
    const run: AsyncProbeRun = async (argv, cwd) => {
      calls.push({ argv, cwd });
      return listing("21\tdir\tC:\\w\\a", "22\tdir\tC:\\w\\b\\deep");
    };
    const scan = await scanCwds(run, { deadlineMs: 10_000 }, "win32");
    expect(calls).toHaveLength(1);
    const argv = calls[0]?.argv ?? [];
    expect(argv.slice(1, -1)).toEqual([
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-EncodedCommand",
    ]);
    expect(Buffer.from(argv.at(-1) ?? "", "base64").toString("utf16le")).toBe(
      WINDOWS_CWD_SCRIPT,
    );
    expect(calls[0]?.cwd).toMatch(/windows$/i);
    expect(holdersIn(scan, "c:\\W\\A")).toEqual({ pids: ["21"] });
    expect(holdersIn(scan, "C:/w/b")).toEqual({ pids: ["22"] });
    expect(holdersIn(scan, "C:\\w")).toEqual({ pids: ["21", "22"] });
  });

  test("a stopped scan or a failed helper is no answer", async () => {
    const stopped = new AbortController();
    stopped.abort();
    const never: AsyncProbeRun = async () => {
      throw new Error("a stopped scan starts no read");
    };
    expect(await scanCwds(never, { signal: stopped.signal }, "win32")).toEqual({
      unknown: "the process scan was stopped",
    });
    const failing: AsyncProbeRun = async () => ({
      status: 1,
      stdout: "",
      stderr: "boom",
    });
    const scan = await scanCwds(failing, {}, "win32");
    expect(holdersIn(scan, "C:\\w")).toEqual({
      unknown: "the Windows process listing failed (exit 1): boom",
    });
  });
});

describe("the helper's command line", () => {
  test("stays inside Windows' command-line limit and runs Windows PowerShell by its path", () => {
    const argv = windowsCwdArgv({ SystemRoot: "C:\\Windows" });
    expect(argv[0]).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(argv.join(" ").length).toBeLessThan(32_000);
  });
});

test("detachedCarriers asks nothing on Windows, which keeps no environment to read", async () => {
  const run: AsyncProbeRun = async () => {
    throw new Error("no probe runs on Windows");
  };
  expect(
    await detachedCarriers(
      run,
      ["1", "2"],
      "JIG_HOOK_WORKTREE=C:\\w",
      0,
      "win32",
    ),
  ).toEqual(new Set());
});

describe("the helper", () => {
  // A directory string from another process's memory, or a link swapped
  // under it, could name a share: nothing is opened by name.
  test("asks the final name of the process's own handle and opens no path", () => {
    expect(WINDOWS_CWD_SCRIPT).toContain("DuplicateHandle(process");
    expect(WINDOWS_CWD_SCRIPT).not.toContain("CreateFile");
  });

  // The helper runs only on Windows; these hold the order of its reads.
  // A starter Windows denies the probe gives no start time through a handle,
  // and a process that only reuses its id must not pass for it.
  test("compares the starter's creation time, read after the owners, before opening it", () => {
    const owners = WINDOWS_CWD_SCRIPT.indexOf("owners = Listed()");
    expect(WINDOWS_CWD_SCRIPT.indexOf("born = Born()")).toBeGreaterThan(owners);
    const judged = WINDOWS_CWD_SCRIPT.slice(
      WINDOWS_CWD_SCRIPT.indexOf("static bool StartedByAnother"),
    );
    const compared = judged.indexOf("born.TryGetValue(pid, out since)");
    expect(compared).toBeGreaterThan(-1);
    expect(judged.indexOf("IntPtr starter = OpenProcess")).toBeGreaterThan(
      compared,
    );
  });

  test("lists the processes before their owners", () => {
    const processes = WINDOWS_CWD_SCRIPT.indexOf("= Process.GetProcesses()");
    expect(processes).toBeGreaterThan(-1);
    expect(WINDOWS_CWD_SCRIPT.indexOf("owners = Listed()")).toBeGreaterThan(
      processes,
    );
  });
});
