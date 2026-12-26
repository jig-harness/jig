import { afterEach, describe, expect, it } from "bun:test";
import {
  accessSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import {
  installPassGuardShims,
  PASS_GUARD_SHIM_DIR_ENV,
  type PathProbeFs,
  realBinaryForAuthorizedCall,
  signalExitCode,
} from "../../../packages/harness/src/shared/drive-pass-shim.ts";
import { prepareChildLaunch } from "../../../packages/harness/src/shared/drive-pass-shim-git.ts";
import { realGhForAuthorizedCall } from "../../../packages/harness/src/shared/review-threads/gh.ts";
import { PASS_GUARD_ENV } from "../drive-pass-guard.ts";
import { spawnSync, withoutLeakyGitEnv } from "../guarded-git-spawn.ts";

const roots: string[] = [];
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function writeExecutable(path: string, body: string): void {
  writeFileSync(path, body, "utf8");
  chmodSync(path, 0o755);
}

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

describe("drive-pass-shim platform helpers", () => {
  it("maps signal exits using the host signal table rather than Linux-only numbers", () => {
    expect(signalExitCode("SIGUSR1")).toBe(128 + osConstants.signals.SIGUSR1);
    expect(signalExitCode("SIGBUS")).toBe(128 + osConstants.signals.SIGBUS);
    // Simulated macOS signal numbers (SIGBUS=10, SIGUSR1=30, SIGUSR2=31).
    const darwinSignals = { SIGBUS: 10, SIGUSR1: 30, SIGUSR2: 31 };
    expect(signalExitCode("SIGBUS", darwinSignals)).toBe(138);
    expect(signalExitCode("SIGUSR1", darwinSignals)).toBe(158);
    expect(signalExitCode("SIGUSR2", darwinSignals)).toBe(159);
    expect(signalExitCode("UNKNOWN_SIGNAL", darwinSignals)).toBe(128);
  });

  it("wraps Windows .cmd/.bat launchers through cmd.exe while keeping native binaries direct", () => {
    const root = scratch("pass-shim-win-launch-");
    const batchGit = join(root, "git.cmd");
    writeFileSync(batchGit, "@echo off\r\necho ok\r\n", "utf8");
    const wrapped = prepareChildLaunch(
      batchGit,
      ["rev-parse", "--git-common-dir"],
      root,
      { COMSPEC: "C:\\Windows\\System32\\cmd.exe" },
      "win32",
    );
    expect(wrapped.command).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(wrapped.windowsVerbatimArguments).toBe(true);
    expect(wrapped.args.slice(0, 4)).toEqual(["/d", "/s", "/v:off", "/c"]);
    expect(wrapped.args[4]).toContain("rev-parse");

    const nativeGit = join(root, "git.exe");
    writeFileSync(nativeGit, "", "utf8");
    const direct = prepareChildLaunch(
      nativeGit,
      ["rev-parse", "--git-common-dir"],
      root,
      {},
      "win32",
    );
    expect(direct.command).toBe(nativeGit);
    expect(direct.args).toEqual(["rev-parse", "--git-common-dir"]);
    expect(direct.windowsVerbatimArguments).toBeUndefined();
  });

  it("refuses an unsupported Windows batch forwarding wrapper instead of passing it directly", () => {
    const root = scratch("pass-shim-win-unsupported-");
    const badBatch = join(root, "git.bat");
    writeFileSync(badBatch, "@echo off\r\ngit.exe %*\r\n", "utf8");
    expect(() =>
      prepareChildLaunch(
        badBatch,
        ["rev-parse", "--git-common-dir"],
        root,
        {},
        "win32",
      ),
    ).toThrow(/Windows batch argument forwarding/);
  });

  it.skipIf(
    skipsOnWindows(
      "file-system",
      "POSIX directory mode 0o000, symlink loops, and executable mode bits differ on Windows",
    ),
  )(
    "skips inaccessible, non-directory, symlink-loop, and non-executable PATH entries to find a later real gh",
    () => {
      const root = scratch("pass-shim-unreadable-path-");
      const shimDir = join(root, "shim");
      const noAccessDir = join(root, "no-access");
      const nonDirFile = join(root, "not-a-dir");
      const loopA = join(root, "loop-a");
      const loopB = join(root, "loop-b");
      const nonExecDir = join(root, "non-exec");
      const otherExecOnlyDir = join(root, "other-exec-only");
      const binDir = join(root, "real-bin");
      mkdirSync(shimDir);
      mkdirSync(noAccessDir);
      chmodSync(noAccessDir, 0o000);
      cleanups.push(() => chmodSync(noAccessDir, 0o700));
      writeFileSync(nonDirFile, "not a directory\n", "utf8");
      symlinkSync(loopB, loopA);
      symlinkSync(loopA, loopB);
      mkdirSync(nonExecDir);
      writeFileSync(join(nonExecDir, "gh"), "#!/bin/sh\nexit 0\n", "utf8");
      chmodSync(join(nonExecDir, "gh"), 0o644);
      mkdirSync(otherExecOnlyDir);
      writeFileSync(
        join(otherExecOnlyDir, "gh"),
        "#!/bin/sh\nexit 0\n",
        "utf8",
      );
      chmodSync(join(otherExecOnlyDir, "gh"), 0o001);
      cleanups.push(() => chmodSync(join(otherExecOnlyDir, "gh"), 0o644));
      mkdirSync(binDir);
      const realGh = join(binDir, "gh");
      writeExecutable(realGh, "#!/bin/sh\nexit 0\n");

      const badEntries = [
        noAccessDir,
        nonDirFile,
        join(nonDirFile, "nested"),
        loopA,
        nonExecDir,
        ...(typeof process.getuid === "function" && process.getuid() !== 0
          ? [otherExecOnlyDir]
          : []),
      ];
      for (const badEntry of badEntries) {
        const env = {
          PATH: [shimDir, badEntry, binDir].join(delimiter),
          [PASS_GUARD_SHIM_DIR_ENV]: shimDir,
        };
        expect(realBinaryForAuthorizedCall("gh", env)).toBe(realGh);
        expect(realGhForAuthorizedCall(env)).toBe(realGh);
      }

      const onlyBadEnv = {
        PATH: [shimDir, noAccessDir, nonDirFile, loopA, nonExecDir].join(
          delimiter,
        ),
        [PASS_GUARD_SHIM_DIR_ENV]: shimDir,
      };
      expect(realBinaryForAuthorizedCall("gh", onlyBadEnv)).toBeNull();
      expect(realGhForAuthorizedCall(onlyBadEnv)).toBe("gh");
    },
  );

  it.skipIf(
    skipsOnWindows(
      "powershell",
      "process-boundary PATH shims use POSIX shell wrappers",
    ),
  )(
    "installs shims and forwards guarded calls past inaccessible and non-directory PATH entries",
    () => {
      const root = scratch("pass-shim-install-unreadable-");
      const tree = join(root, "repo");
      mkdirSync(tree);
      const init = spawnSync("git", ["init", "-q"], {
        cwd: tree,
        env: withoutLeakyGitEnv(process.env),
        encoding: "utf8",
      });
      expectSpawnExit({ ...init, exitCode: init.status }, 0, "git init");
      const noAccessDir = join(root, "no-access");
      const nonDirFile = join(root, "not-a-dir");
      mkdirSync(noAccessDir);
      chmodSync(noAccessDir, 0o000);
      cleanups.push(() => chmodSync(noAccessDir, 0o700));
      writeFileSync(nonDirFile, "not a directory\n", "utf8");

      const baseEnv = withoutLeakyGitEnv(process.env);
      const basePath = baseEnv.PATH ?? "/usr/bin:/bin";
      const installed = installPassGuardShims(
        {
          ...baseEnv,
          [PASS_GUARD_ENV]: "1",
          PATH: [noAccessDir, nonDirFile, basePath].join(delimiter),
        },
        tree,
      );
      expect(installed.ok).toBe(true);
      if (!installed.ok) throw new Error(installed.reason);
      cleanups.push(installed.cleanup);

      const r = spawnSync("git", ["--version"], {
        cwd: tree,
        env: {
          ...installed.env,
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
        encoding: "utf8",
      });
      expectSpawnExit(
        { ...r, exitCode: r.status },
        0,
        "git --version past unreadable and non-directory PATH entries",
      );
      expect(r.stdout).toStartWith("git version");
    },
  );

  const makeErrno = (code: string, msg: string): NodeJS.ErrnoException => {
    const err = new Error(msg) as NodeJS.ErrnoException;
    err.code = code;
    return err;
  };
  // The file a lookup of `gh` probes: Windows appends each PATHEXT suffix.
  const ghFile = process.platform === "win32" ? "gh.EXE" : "gh";
  const defaultProbeFs: PathProbeFs = {
    statSync: (candidate) => statSync(candidate, { throwIfNoEntry: false }),
    accessSync,
  };

  it("continues past every expected PATH miss code and non-executable access error", () => {
    const root = scratch("pass-shim-expected-misses-");
    const shimDir = join(root, "shim");
    const badDir = join(root, "bad");
    const goodDir = join(root, "good");
    const tree = join(root, "repo");
    for (const d of [shimDir, badDir, goodDir, tree]) mkdirSync(d);
    const badGh = join(badDir, ghFile);
    const goodGh = join(goodDir, ghFile);
    writeExecutable(goodGh, "#!/bin/sh\nexit 0\n");
    writeExecutable(join(goodDir, "git"), "#!/bin/sh\nexit 0\n");

    for (const code of ["ENOENT", "EACCES", "EPERM", "ENOTDIR", "ELOOP"]) {
      const probeFs: PathProbeFs = {
        statSync: (c) => {
          if (c === badGh) throw makeErrno(code, `${code}: ${c}`);
          return defaultProbeFs.statSync(c);
        },
        accessSync: defaultProbeFs.accessSync,
      };
      const env = {
        PATH: [shimDir, badDir, goodDir].join(delimiter),
        [PASS_GUARD_SHIM_DIR_ENV]: shimDir,
      };
      expect(realBinaryForAuthorizedCall("gh", env, probeFs)).toBe(goodGh);

      const installed = installPassGuardShims(
        { [PASS_GUARD_ENV]: "1", PATH: [badDir, goodDir].join(delimiter) },
        tree,
        probeFs,
      );
      expect(installed.ok).toBe(true);
      if (!installed.ok) throw new Error(installed.reason);
      cleanups.push(installed.cleanup);
      if (process.platform !== "win32" && installed.shimDir !== null) {
        expect(existsSync(join(installed.shimDir, "gh"))).toBe(true);
      }
    }

    if (process.platform !== "win32") {
      const nonExecProbe: PathProbeFs = {
        statSync: (c) =>
          c === badGh
            ? { isFile: () => true, mode: 0o755 }
            : defaultProbeFs.statSync(c),
        accessSync: (c, mode) => {
          if (c === badGh) throw makeErrno("EACCES", `EACCES: ${c}`);
          defaultProbeFs.accessSync(c, mode);
        },
      };
      const env = {
        PATH: [shimDir, badDir, goodDir].join(delimiter),
        [PASS_GUARD_SHIM_DIR_ENV]: shimDir,
      };
      expect(realBinaryForAuthorizedCall("gh", env, nonExecProbe)).toBe(goodGh);
    }
  });

  it("fails shim installation closed with tool and path named on unexpected filesystem errors", () => {
    const root = scratch("pass-shim-unexpected-errors-");
    const shimDir = join(root, "shim");
    const badDir = join(root, "bad");
    const goodDir = join(root, "good");
    const onlyGitDir = join(root, "only-git");
    const tree = join(root, "repo");
    for (const d of [shimDir, badDir, goodDir, onlyGitDir, tree]) mkdirSync(d);
    const badGh = join(badDir, ghFile);
    writeExecutable(join(goodDir, ghFile), "#!/bin/sh\nexit 0\n");
    writeExecutable(join(goodDir, "git"), "#!/bin/sh\nexit 0\n");
    writeExecutable(join(onlyGitDir, "git"), "#!/bin/sh\nexit 0\n");

    const cases: ReadonlyArray<readonly [string, "stat" | "access"]> =
      process.platform === "win32"
        ? [
            ["EIO", "stat"],
            ["ESTALE", "stat"],
          ]
        : [
            ["EIO", "stat"],
            ["ESTALE", "stat"],
            ["EIO", "access"],
          ];
    for (const [code, phase] of cases) {
      const failingFs: PathProbeFs = {
        statSync: (c) => {
          if (c === badGh) {
            if (phase === "stat")
              throw makeErrno(code, `${code}: i/o failure at ${c}`);
            return { isFile: () => true, mode: 0o755 };
          }
          return defaultProbeFs.statSync(c);
        },
        accessSync: (c, mode) => {
          if (c === badGh && phase === "access")
            throw makeErrno(code, `${code}: access failure at ${c}`);
          defaultProbeFs.accessSync(c, mode);
        },
      };
      const lookupEnv = {
        PATH: [shimDir, badDir].join(delimiter),
        [PASS_GUARD_SHIM_DIR_ENV]: shimDir,
      };
      expect(() =>
        realBinaryForAuthorizedCall("gh", lookupEnv, failingFs),
      ).toThrow(
        new RegExp(
          `cannot inspect gh at ${badGh.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
        ),
      );

      if (process.platform !== "win32") {
        for (const fallbackDir of [goodDir, onlyGitDir]) {
          const installed = installPassGuardShims(
            {
              [PASS_GUARD_ENV]: "1",
              PATH: [badDir, fallbackDir].join(delimiter),
            },
            tree,
            failingFs,
          );
          expect(installed.ok).toBe(false);
          if (installed.ok) {
            installed.cleanup();
            throw new Error(`expected ${code} (${phase}) to fail installation`);
          }
          expect(installed.reason).toContain("gh");
          expect(installed.reason).toContain(badGh);
          expect(installed.reason).toContain(code);
        }
      }
    }
  });

  it.skipIf(
    skipsOnWindows(
      "file-system",
      "ENAMETOOLONG path-component limit differs on Windows",
    ),
  )(
    "fails shim installation closed with tool and path named on real ENAMETOOLONG",
    () => {
      const root = scratch("pass-shim-enametoolong-");
      const tree = join(root, "repo");
      mkdirSync(tree);
      const tooLongDir = join(root, "a".repeat(300));
      const baseEnv = withoutLeakyGitEnv(process.env);
      const basePath = baseEnv.PATH ?? "/usr/bin:/bin";
      const installed = installPassGuardShims(
        {
          ...baseEnv,
          [PASS_GUARD_ENV]: "1",
          PATH: [tooLongDir, basePath].join(delimiter),
        },
        tree,
      );
      expect(installed.ok).toBe(false);
      if (installed.ok) {
        installed.cleanup();
        throw new Error("expected ENAMETOOLONG to fail shim installation");
      }
      expect(installed.reason).toContain("git");
      expect(installed.reason).toContain(join(tooLongDir, "git"));
    },
  );
});
