import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { join } from "node:path";
import { signalExitCode } from "../../../packages/harness/src/shared/drive-pass-shim.ts";
import { prepareChildLaunch } from "../../../packages/harness/src/shared/drive-pass-shim-git.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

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
});
