import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import { inspectVerifiedFiles } from "../../../../packages/harness/src/gc/kinds/worktree-verified.ts";

const made: string[] = [];
afterAll(() => {
  for (const root of made) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  // Exercise Linux mode-bit trust below /tmp's sticky boundary, rather than
  // beneath a test runner's potentially group-writable sandbox directory.
  const temporaryRoot = process.platform === "linux" ? "/tmp" : tmpdir();
  const root = realpathSync.native(
    mkdtempSync(join(temporaryRoot, "gc-worktree-verified-")),
  );
  made.push(root);
  const worktree = join(root, "worktree");
  mkdirSync(join(worktree, "output"), { recursive: true });
  writeFileSync(join(worktree, "output/generated"), "generated");
  const verifier = join(
    root,
    process.platform === "win32" ? "verify-output.exe" : "verify-output",
  );
  return { root, worktree, verifier };
}

describe("inspectVerifiedFiles platform trust", () => {
  test.skipIf(process.platform !== "linux")(
    "trusts mode-bit protection on Linux and treats verifiers as unavailable on non-Linux platforms",
    async () => {
      const { root, worktree, verifier } = fixture();
      const ran = join(root, "verifier-ran");
      writeFakeProgram(
        verifier,
        `#!/bin/sh\ntouch ${JSON.stringify(ran)}\nexit 0\n`,
      );
      const rules = new Map([["output/generated", verifier]]);
      const roots = { trusted: [root], excluded: [] };

      for (const platform of ["darwin", "win32", "freebsd"] as const) {
        const evidence = await inspectVerifiedFiles(
          worktree,
          ["output/generated"],
          rules,
          roots,
          platform,
        );
        expect(evidence.results).toEqual([
          { path: "output/generated", outcome: "unavailable" },
        ]);
        expect(evidence.files.get("output/generated")).toBe(false);
        expect(existsSync(ran)).toBe(false);
      }

      const linux = await inspectVerifiedFiles(
        worktree,
        ["output/generated"],
        rules,
        roots,
        "linux",
      );
      expect(linux.results).toEqual([
        { path: "output/generated", outcome: "verified" },
      ]);
      expect(linux.files.get("output/generated")).toBe(true);
      expect(existsSync(ran)).toBe(true);
    },
  );

  test("preserves non-regular-file outcome on non-Linux platforms", async () => {
    const { root, worktree, verifier } = fixture();
    const candidate = join(worktree, "output/generated");
    rmSync(candidate);
    mkdirSync(candidate);
    const evidence = await inspectVerifiedFiles(
      worktree,
      ["output/generated"],
      new Map([["output/generated", verifier]]),
      { trusted: [root], excluded: [] },
      "darwin",
    );
    expect(evidence.results).toEqual([
      { path: "output/generated", outcome: "not-a-regular-file" },
    ]);
    expect(evidence.files.get("output/generated")).toBe(false);
  });

  test.skipIf(process.platform === "linux")(
    "treats verifiers as unavailable by default on non-Linux hosts",
    async () => {
      const { root, worktree, verifier } = fixture();
      const ran = join(root, "native-non-linux-ran");
      writeFakeProgram(
        verifier,
        `#!/bin/sh\ntouch ${JSON.stringify(ran)}\nexit 0\n`,
      );
      const evidence = await inspectVerifiedFiles(
        worktree,
        ["output/generated"],
        new Map([["output/generated", verifier]]),
        { trusted: [root], excluded: [] },
      );
      expect(evidence.results).toEqual([
        { path: "output/generated", outcome: "unavailable" },
      ]);
      expect(evidence.files.get("output/generated")).toBe(false);
      expect(existsSync(ran)).toBe(false);
    },
  );
});
