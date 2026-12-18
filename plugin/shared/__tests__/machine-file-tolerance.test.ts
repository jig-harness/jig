/**
 * The machine file is also read on hosts by a release that writes and reads
 * the dispatcher's keys. The shared reader reads the keys kept code uses and
 * leaves every other key alone: it never refuses one.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  parseMachineFileText,
  readMachineFile,
} from "../machine-file/config.ts";

const FIXTURE = join(
  import.meta.dir,
  "fixtures",
  "machine-file-dispatcher-keys.yaml",
);

test("a machine file with every dispatcher-only key reads through the shared reader", () => {
  const read = parseMachineFileText(readFileSync(FIXTURE, "utf8"), FIXTURE);
  if (!read.ok) throw new Error(read.failure.reason);
  expect(read.value.accounts.map((a) => a.name)).toEqual(["work"]);
  expect(read.value.repositories.map((r) => r.path)).toEqual([
    "/srv/example/web",
  ]);
  expect(read.value.serve?.map((p) => p.name)).toEqual(["example"]);
  expect(read.value.serveDefaults).toEqual({
    "linear:eng": "/srv/example/web",
  });
  expect(read.value.credentials?.credentialCommand).toEqual([
    "op",
    "read",
    "--no-newline",
  ]);
  expect(read.value.credentials?.credentialEnv).toEqual([
    "OP_SERVICE_ACCOUNT_TOKEN",
  ]);
  expect(read.value.process).toEqual({
    path: "/usr/local/bin:/usr/bin:/bin",
    credentialEnv: ["OP_SERVICE_ACCOUNT_TOKEN"],
  });
  expect(read.value.workers).toBeDefined();
});

test("a key no reader knows is not refused here, and a value the reader does read still is", () => {
  const unknown = parseMachineFileText(
    "bogus_dial: 3\nnotify: {channels: [{any: thing}]}\naccounts: []\n",
    "dispatch.yaml",
  );
  expect(unknown.ok).toBe(true);
  const refused = parseMachineFileText(
    "accounts: [{name: work, vendor: claude}]\n",
    "dispatch.yaml",
  );
  expect(refused.ok).toBe(false);
  if (!refused.ok) expect(refused.failure.code).toBe("invalid");
});

test("a file that is not YAML is unreadable, and a missing file is no machine file", () => {
  const broken = parseMachineFileText("accounts: [", "dispatch.yaml");
  expect(broken.ok).toBe(false);
  if (!broken.ok) expect(broken.failure.code).toBe("unreadable");
  const missing = readMachineFile(join(import.meta.dir, "no-such-file.yaml"));
  expect(missing).toEqual({ ok: true, value: null });
});
