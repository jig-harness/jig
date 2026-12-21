/**
 * Which `gh` counts as a test double by the folder it lies in. A double keeps
 * the direct client off, so the call goes to that program; any other `gh`
 * means the credential goes to GitHub itself.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import {
  directFetchEnabled,
  isWithinDir,
} from "../outbound/gh-direct-fetch.ts";

describe("a path under the temporary root, by its spelling", () => {
  const ROOT = "C:\\Users\\ci\\Temp";

  test.each([
    ["the root itself", "C:\\Users\\ci\\Temp"],
    ["a child", "C:\\Users\\ci\\Temp\\bin\\gh.exe"],
    ["a child beginning with two dots", "C:\\Users\\ci\\Temp\\..bin\\gh.exe"],
    ["a child of three dots", "C:\\Users\\ci\\Temp\\...\\gh.exe"],
    ["a file beginning with two dots", "C:\\Users\\ci\\Temp\\..gh.exe"],
    ["another case and slash", "c:/users/CI/temp/..bin/gh.exe"],
    ["a way out and back in", "C:\\Users\\ci\\Temp\\..\\Temp\\gh.exe"],
  ])("Windows accepts %s", (_, path) => {
    expect(isWithinDir(path, ROOT, win32)).toBe(true);
  });

  test.each([
    ["the parent", "C:\\Users\\ci\\Temp\\.."],
    ["the parent, by name", "C:\\Users\\ci"],
    ["a sibling through `..\\`", "C:\\Users\\ci\\Temp\\..\\bin\\gh.exe"],
    ["a sibling through `../`", "C:/Users/ci/Temp/../bin/gh.exe"],
    ["a sibling the root's name begins", "C:\\Users\\ci\\Temp2\\gh.exe"],
    ["a dotted sibling", "C:\\Users\\ci\\..Temp\\gh.exe"],
    [
      "a way out through a dotted child",
      "C:\\Users\\ci\\Temp\\..bin\\..\\..\\gh.exe",
    ],
    ["two levels up", "C:\\Users\\ci\\Temp\\..\\..\\gh.exe"],
    ["the same folders on another drive", "D:\\Users\\ci\\Temp\\gh.exe"],
    ["a dotted folder on another drive", "D:\\..bin\\gh.exe"],
    ["a share", "\\\\server\\share\\Temp\\gh.exe"],
    ["a share with a dotted name", "\\\\server\\..share\\gh.exe"],
    ["a device path", "\\\\?\\D:\\Temp\\gh.exe"],
  ])("Windows refuses %s", (_, path) => {
    expect(isWithinDir(path, ROOT, win32)).toBe(false);
  });

  test.each([
    ["/tmp/t/..bin/gh", true],
    ["/tmp/t/.../gh", true],
    // A backslash is part of a name here, not a separator.
    ["/tmp/t/..\\bin/gh", true],
    ["/tmp/t/..", false],
    ["/tmp/t/../bin/gh", false],
    ["/tmp/t/..bin/../../gh", false],
    ["/tmp/..t/gh", false],
    ["/tmp/t2/gh", false],
  ])("POSIX reads %s as inside: %p", (path, inside) => {
    expect(isWithinDir(path, "/tmp/t", posix)).toBe(inside);
  });
});

describe("a gh with no fake's sidecar beside it, on this platform", () => {
  const NAMES = ["TMPDIR", "TEMP", "TMP"] as const;
  const saved = NAMES.map((name) => [name, process.env[name]] as const);
  let dir = "";

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gh-direct-folder-"));
    mkdirSync(join(dir, "tmp"));
    for (const name of NAMES) process.env[name] = join(dir, "tmp");
  });

  afterEach(() => {
    for (const [name, value] of saved)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    rmSync(dir, { recursive: true, force: true });
  });

  /** Whether the direct client is on when the only `gh` lies in `folder`. */
  function enabledFor(folder: string): boolean {
    const at = join(dir, folder);
    mkdirSync(at, { recursive: true });
    const gh = join(at, process.platform === "win32" ? "gh.exe" : "gh");
    writeFileSync(gh, "");
    chmodSync(gh, 0o755);
    return directFetchEnabled({ NODE_ENV: "production", PATH: at });
  }

  test.each(["tmp/bin", "tmp/..bin", "tmp/.../bin"])(
    "%s is a test double's folder",
    (folder) => {
      expect(enabledFor(folder)).toBe(false);
    },
  );

  test.each([".", "bin", "..tmp", "tmp2", "tmp/../bin"])(
    "%s is not",
    (folder) => {
      expect(enabledFor(folder)).toBe(true);
    },
  );
});
