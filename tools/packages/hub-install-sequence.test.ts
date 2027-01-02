// Scope: unit tests for the harness release sequence the hub installer signs.
import { expect, test } from "bun:test";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import {
  nextReleaseSequence,
  releaseSequencePath,
} from "../hub-install/sequence.ts";

const commit = (digit: string): string => digit.repeat(40);

function privateKeys() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jig-hub-sequence-")));
  const keys = join(dir, "keys");
  mkdirSync(keys, { mode: 0o700 });
  return { dir, keyFile: join(keys, "release.key") };
}

const posixModes = skipsOnWindows(
  "file-system",
  "the sequence file carries POSIX modes",
);

test.skipIf(posixModes)(
  "a new key starts above sequence 1, a commit keeps its sequence, and another commit gets a higher one",
  () => {
    const { dir, keyFile } = privateKeys();
    try {
      expect(nextReleaseSequence(keyFile, commit("a"))).toBe(2);
      expect(nextReleaseSequence(keyFile, commit("a"))).toBe(2);
      expect(lstatSync(releaseSequencePath(keyFile)).mode & 0o777).toBe(0o600);
      expect(nextReleaseSequence(keyFile, commit("b"))).toBe(3);
      expect(nextReleaseSequence(keyFile, commit("a"))).toBe(4);
      expect(
        JSON.parse(readFileSync(releaseSequencePath(keyFile), "utf8")),
      ).toEqual({ commit: commit("a"), sequence: 4 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test.skipIf(posixModes)(
  "a run that stops before installing neither reuses its sequence for another commit nor blocks the next build",
  () => {
    const { dir, keyFile } = privateKeys();
    try {
      // Allocated and interrupted before installation.
      expect(nextReleaseSequence(keyFile, commit("1"))).toBe(2);
      // The same content may use its sequence again; another commit may not.
      expect(nextReleaseSequence(keyFile, commit("1"))).toBe(2);
      expect(nextReleaseSequence(keyFile, commit("2"))).toBe(3);
      expect(nextReleaseSequence(keyFile, commit("2"))).toBe(3);
      expect(nextReleaseSequence(keyFile, commit("3"))).toBe(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test.skipIf(posixModes)("a sequence file others could write is refused", () => {
  const { dir, keyFile } = privateKeys();
  try {
    writeFileSync(
      releaseSequencePath(keyFile),
      JSON.stringify({ commit: commit("a"), sequence: 9 }),
      { mode: 0o644 },
    );
    expect(() => nextReleaseSequence(keyFile, commit("b"))).toThrow(
      "mode 0600",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
