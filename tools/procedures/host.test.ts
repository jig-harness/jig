/**
 * How a host is told from itself after a change, and how its service manager
 * is addressed, from files made here: no program of the host is started.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Host, hostIdentity, serviceEnvironment } from "./host.ts";

const scratch = mkdtempSync(join(tmpdir(), "host-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

test("the service manager is addressed by its directory, not by what this process inherited", () => {
  const directory = mkdtempSync(join(scratch, "run-"));
  expect(serviceEnvironment(directory)).toEqual({ XDG_RUNTIME_DIR: directory });
  writeFileSync(join(directory, "bus"), "");
  expect(serviceEnvironment(directory)).toEqual({
    XDG_RUNTIME_DIR: directory,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(directory, "bus")}`,
  });
});

describe("a host's identity", () => {
  const programs = mkdtempSync(join(scratch, "host-"));
  const put = (name: string, text: string) => {
    writeFileSync(join(programs, name), text);
    utimesSync(join(programs, name), 1_700_000_000, 1_700_000_000);
    return join(programs, name);
  };
  const host: Host = {
    architecture: "x64",
    kernel: "7.0.0-example",
    runtimeDirectory: "/run/user/1",
    programs: {
      systemdRun: put("systemd-run", "one"),
      systemctl: put("systemctl", "two"),
      bubblewrap: put("bwrap", "three"),
      env: put("env", "four"),
    },
    runtime: [{ source: put("bun", "five"), target: "/runtime/bun" }],
  };
  const identity = (of: Host = host) => {
    const read = hostIdentity(of);
    if (!read.ok) throw new Error(read.failure.reason);
    return JSON.stringify(read.value);
  };

  test("stays the same while nothing changed", () => {
    expect(identity()).toBe(identity());
  });

  test("changes with a program's bytes, its time, the kernel and the architecture", () => {
    const before = identity();
    expect(identity({ ...host, kernel: "7.0.1-example" })).not.toBe(before);
    expect(identity({ ...host, architecture: "arm64" })).not.toBe(before);
    put("bwrap", "THREE");
    expect(identity()).not.toBe(before);
    put("bwrap", "three");
    expect(identity()).toBe(before);
    utimesSync(join(programs, "bun"), 1_700_000_001, 1_700_000_001);
    expect(identity()).not.toBe(before);
  });

  test("cannot be read once a program is gone", () => {
    rmSync(join(programs, "bwrap"));
    expect(hostIdentity(host)).toMatchObject({
      ok: false,
      failure: { code: "not-confined" },
    });
  });
});
