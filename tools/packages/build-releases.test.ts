// Real builds after a release in a scratch copy of the workspace: a new plugin
// or harness version leaves every hub-line artifact alone.
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../plugin/artifact.ts";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import { readSnapshot } from "./boundaries.ts";
import { worktreeSource } from "./git-source.ts";
import { type ScratchCopy, scratchWorkspace } from "./scratch-workspace.ts";
import { artifactDigests, restored, runPassing } from "./workspace-run.ts";

const SLOW = 240_000;

describe.skipIf(
  skipsOnWindows(
    "file-system",
    "the scratch workspace links its packages as symlinks",
  ),
)("built workspace", () => {
  const copies: ScratchCopy[] = [];
  const copyOf = (name: string) => {
    const copy = scratchWorkspace(
      join(import.meta.dirname, "..", ".."),
      `jig-build-${name}-`,
    );
    copies.push(copy);
    return copy.ws;
  };
  afterAll(() => {
    for (const { scratch } of copies)
      rmSync(scratch, { recursive: true, force: true });
  });

  test(
    "a plugin release or a harness release leaves every hub-line artifact digest unchanged",
    async () => {
      const ws = copyOf("releases");
      await runPassing(ws);
      const base = artifactDigests(ws);
      const independent = copyOf("clean");
      await runPassing(independent);
      expect(base).toEqual(artifactDigests(independent));
      const map = readSnapshot(worktreeSource(ws)).map;
      const hubLine = Object.values(map.lines)
        .filter((line) => line.packages.includes("@jig/hub"))
        .flatMap((line) => line.packages);
      expect(hubLine.length).toBeGreaterThan(1);
      expect(hubLine).not.toContain("@jig/harness");
      // Every member builds an artifact, so none drops out of the comparison.
      for (const name of hubLine) expect(base[name]).toBeString();
      const cache = join(ws, "node_modules", ".cache", "turbo");
      const releases = [
        ["plugin", ".claude-plugin", "plugin.json"],
        ["packages", "harness", "package.json"],
      ];
      for (const parts of releases) {
        const manifest = join(ws, ...parts);
        // Written in the copy only: the folder is copied, never a link.
        expect(realpathSync.native(manifest)).toBe(manifest);
        const text = readFileSync(manifest, "utf8");
        const bumped = text.replace(
          /"version": "([^"]+)"/,
          '"version": "$1-next"',
        );
        expect(bumped).not.toBe(text);
        writeFileSync(manifest, bumped);
        // Built from the bumped inputs, never restored from the cache.
        expect(realpathSync.native(cache)).toBe(cache);
        rmSync(cache, { recursive: true, force: true });
        expect(restored(await runPassing(ws), "build")).toEqual([]);
        const after = artifactDigests(ws);
        expect(after["@jig/harness"]).not.toBe(base["@jig/harness"]);
        for (const name of hubLine)
          expect({
            release: parts.join("/"),
            name,
            digest: after[name],
          }).toEqual({ release: parts.join("/"), name, digest: base[name] });
        git(ws, ["checkout", "-q", "--", "."]);
      }
    },
    SLOW * 2,
  );
});
