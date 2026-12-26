import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  insecureSecretMode,
  mountIsReadOnly,
  readOnlyMounts,
  readSecretFile,
} from "../secret-file.ts";

const mountinfo = [
  "25 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
  "41 25 0:35 / /run/secrets ro,relatime shared:2 - tmpfs tmpfs ro",
  "42 25 0:36 / /run/secrets/with\\040space ro,relatime - tmpfs tmpfs ro",
  "43 41 0:37 / /run/secrets/writable rw,relatime - tmpfs tmpfs rw",
].join("\n");

test("only the service account may read or write a secret file", () => {
  const me = 1000;
  expect(insecureSecretMode(0o600, me, me, false)).toBe(false);
  expect(insecureSecretMode(0o400, me, me, false)).toBe(false);
  for (const mode of [0o640, 0o604, 0o644, 0o620, 0o602, 0o660, 0o666])
    expect(insecureSecretMode(mode, me, me, false)).toBe(true);
  // The service account must own the file, or root on a read-only mount.
  expect(insecureSecretMode(0o600, 2000, me, false)).toBe(true);
  expect(insecureSecretMode(0o600, 0, me, false)).toBe(true);
  expect(insecureSecretMode(0o400, 2000, me, true)).toBe(true);
  expect(insecureSecretMode(0o400, 0, me, true)).toBe(false);
  // A read-only mount owned by the service account or root may be readable.
  expect(insecureSecretMode(0o444, 0, me, true)).toBe(false);
  expect(insecureSecretMode(0o440, me, me, true)).toBe(false);
  // But not by another owner, and never writable by others.
  expect(insecureSecretMode(0o444, 2000, me, true)).toBe(true);
  expect(insecureSecretMode(0o666, 0, me, true)).toBe(true);
  expect(insecureSecretMode(0o444, 0, me, false)).toBe(true);
});

test("a file is on a read-only mount when its nearest mount is read-only", () => {
  const mounts = readOnlyMounts(mountinfo);
  expect(mountIsReadOnly("/run/secrets/key", mounts)).toBe(true);
  expect(mountIsReadOnly("/run/secrets/with space/key", mounts)).toBe(true);
  expect(mountIsReadOnly("/run/secrets/writable/key", mounts)).toBe(false);
  expect(mountIsReadOnly("/run/secrets-other/key", mounts)).toBe(false);
  expect(mountIsReadOnly("/etc/key", mounts)).toBe(false);
});

test("reading a private secret file owned by this account skips /proc/self/mountinfo", () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "jig-secret-file-"));
  const file = join(dir, "token");
  try {
    fs.writeFileSync(file, "secret-value\n", { mode: 0o600 });
    using reads = spyOn(fs, "readFileSync");
    expect(readSecretFile(file, 0o600)).toBe("secret-value\n");
    const paths = reads.mock.calls.map(([target]) => target);
    expect(paths).not.toContain("/proc/self/mountinfo");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
