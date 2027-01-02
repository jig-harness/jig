// Attacks on the two readers of the release list: a case where they disagree on
// the same bytes, or accept what the format forbids, fails here.
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isBeforeReleases as harnessIsBeforeReleases,
  readManifest,
  trustedKey,
} from "../../../packages/harness/src/manifest.ts";
import { isBeforeReleases as launcherIsBeforeReleases } from "../../../plugin/runtime/standalone-harness-list.ts";
import { verifyRelease } from "../../../plugin/runtime/standalone-harness-release.ts";
import { sampleList } from "./list-fixture.ts";

import {
  harnessKey,
  keyPem,
  keyText,
  readBoth,
  signBytes,
  signRaw,
  usedValues,
  validText,
} from "./list-attack-readers.ts";
import { SAID_CASES } from "./list-attack-said.ts";
import { WRITTEN_CASES } from "./list-attack-written.ts";

describe("plain differential cases (manifest.ts vs standalone-harness-list.ts)", () => {
  test.each([...WRITTEN_CASES, ...SAID_CASES])(
    "$name",
    ({ bytes, expected }) => {
      const { harness, launcher } = readBoth(bytes);
      // Primary security invariant: both readers must always agree on accept vs refuse.
      expect({
        harnessOk: harness.ok,
        launcherOk: launcher.ok,
      }).toEqual({
        harnessOk: expected === "accept",
        launcherOk: expected === "accept",
      });
      if (harness.ok && launcher.ok) {
        expect(usedValues(harness.value)).toEqual(usedValues(launcher.value));
      }
    },
  );

  test("manifest larger than 1 MiB (1,048,577 bytes): harness readManifest vs launcher verifyRelease", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-list-size-"));
    const cwd = mkdtempSync(join(tmpdir(), "jig-list-cwd-"));
    try {
      chmodSync(dir, 0o700);
      const baseLen = Buffer.byteLength(
        signRaw({ ...sampleList(), pad: "" }),
        "utf8",
      );
      const padLen = 1024 * 1024 + 1 - baseLen;
      const bigBytes = signBytes({ ...sampleList(), pad: "a".repeat(padLen) });
      expect(bigBytes.length).toBe(1024 * 1024 + 1);

      const mPath = join(dir, "manifest.json");
      const kPath = join(dir, "release.pub");
      const bPath = join(dir, "jig-linux-x64");
      writeFileSync(mPath, bigBytes, { mode: 0o600 });
      writeFileSync(kPath, `${keyText}\n`, { mode: 0o600 });
      writeFileSync(bPath, "a harness", { mode: 0o700 });

      const harness = readManifest(bigBytes, harnessKey);
      const launcher = verifyRelease({ folder: dir, keyFile: kPath }, cwd);
      expect({ harnessOk: harness.ok, launcherOk: launcher.ok }).toEqual({
        harnessOk: false,
        launcherOk: false,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("PEM-encoded trusted key: harness trustedKey vs launcher verifyRelease/readKey", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-list-pem-"));
    const cwd = mkdtempSync(join(tmpdir(), "jig-list-cwd-"));
    try {
      chmodSync(dir, 0o700);
      const mPath = join(dir, "manifest.json");
      const kPath = join(dir, "release.pub");
      const bPath = join(dir, "jig-linux-x64");
      writeFileSync(mPath, validText, { mode: 0o600 });
      writeFileSync(kPath, keyPem, { mode: 0o600 });
      writeFileSync(bPath, "a harness", { mode: 0o700 });

      const hk = trustedKey(keyPem);
      const harness = hk.ok
        ? readManifest(Buffer.from(validText, "utf8"), hk.value)
        : hk;
      const launcher = verifyRelease({ folder: dir, keyFile: kPath }, cwd);
      expect(harness.ok).toBe(launcher.ok);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("isBeforeReleases on v1 manifest containing invalid UTF-8 byte", () => {
    const badV1 = Buffer.concat([
      Buffer.from('{"schema":"jig-release-manifest/v1","x":"', "ascii"),
      Buffer.from([0xff]),
      Buffer.from('"}', "ascii"),
    ]);
    const h = harnessIsBeforeReleases(badV1);
    let l = false;
    try {
      const decoded = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(badV1);
      l = launcherIsBeforeReleases(decoded);
    } catch {
      l = false;
    }
    expect({ harness: h, launcher: l }).toEqual({
      harness: false,
      launcher: false,
    });
  });
});
