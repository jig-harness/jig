// Real builds in scratch copies of the workspace (the checkout is never
// written): a clean, a cached and a second-directory build are byte for byte
// equal, a plugin or harness release leaves every hub-line artifact alone, and
// evidence that is missing, stale or skipped fails while every task that ran
// passed.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../plugin/artifact.ts";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import { readSnapshot } from "./boundaries.ts";
import { worktreeSource } from "./git-source.ts";
import { copyWorkspace } from "./scratch-workspace.ts";
import {
  allRequired,
  artifactBytes,
  artifactDigests,
  CONSUMERS,
  evidenceById,
  reconcileDisk,
  restored,
  runPassing,
} from "./workspace-run.ts";

const root = join(import.meta.dirname, "..", "..");
const SLOW = 240_000;

let scratch: string;
let first: string;
let second: string;

describe.skipIf(
  skipsOnWindows(
    "file-system",
    "the scratch workspace links its packages as symlinks",
  ),
)("built workspace", () => {
  beforeAll(() => {
    scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-build-")));
    first = join(scratch, "first");
    second = join(scratch, "nested", "deeper", "second");
    for (const dir of [first, second]) {
      mkdirSync(dir, { recursive: true });
      copyWorkspace(root, dir);
    }
  });
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  test(
    "a clean build runs every task and reconciles clean",
    async () => {
      const ran = await runPassing(first);
      const evidence = evidenceById(first);
      expect(Object.keys(evidence).sort()).toEqual(
        allRequired(first)
          .map((k) => `${k.package}#${k.task}`)
          .sort(),
      );
      expect(await reconcileDisk(first)).toEqual([]);
      expect(restored(ran, "build")).toEqual([]);
    },
    SLOW,
  );

  test(
    "a cached build restores the same bytes, and a clean build in another directory matches",
    async () => {
      const clean = artifactBytes(first);
      expect(Object.keys(clean).sort()).toEqual([...CONSUMERS].sort());
      // Cached: drop the outputs; turbo restores them from its cache.
      const cached = await runPassing(first);
      expect(restored(cached, "build")).toEqual(
        [...CONSUMERS].sort().map((n) => `${n}#build`),
      );
      expect(restored(cached, "typecheck").length).toBe(7);
      expect(artifactBytes(first)).toEqual(clean);
      expect(await reconcileDisk(first)).toEqual([]);
      // A second directory has its own cache: every cacheable task runs.
      expect(restored(await runPassing(second), "build")).toEqual([]);
      expect(artifactBytes(second)).toEqual(clean);
      expect(artifactDigests(second)).toEqual(artifactDigests(first));
    },
    SLOW,
  );

  test(
    "a plugin release or a harness release leaves every hub-line artifact digest unchanged",
    async () => {
      // Both copies still hold the build of the base inputs.
      const base = artifactDigests(first);
      expect(base).toEqual(artifactDigests(second));
      const map = readSnapshot(worktreeSource(first)).map;
      const hubLine = Object.values(map.lines)
        .filter((line) => line.packages.includes("@jig/hub"))
        .flatMap((line) => line.packages);
      expect(hubLine.length).toBeGreaterThan(1);
      expect(hubLine).not.toContain("@jig/harness");
      // Every member builds an artifact, so none drops out of the comparison.
      for (const name of hubLine) expect(base[name]).toBeString();
      const cache = join(first, "node_modules", ".cache", "turbo");
      const releases = [
        ["plugin", ".claude-plugin", "plugin.json"],
        ["packages", "harness", "package.json"],
      ];
      for (const parts of releases) {
        const manifest = join(first, ...parts);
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
        expect(restored(await runPassing(first), "build")).toEqual([]);
        const after = artifactDigests(first);
        expect(after["@jig/harness"]).not.toBe(base["@jig/harness"]);
        for (const name of hubLine)
          expect({
            release: parts.join("/"),
            name,
            digest: after[name],
          }).toEqual({ release: parts.join("/"), name, digest: base[name] });
        git(first, ["checkout", "-q", "--", "."]);
      }
    },
    SLOW * 2,
  );

  describe("evidence that falls short while every task passed", () => {
    const record = (task: string, dir: string) =>
      join(second, "packages", dir, ".evidence", `${task}.record`);

    test("missing evidence fails", async () => {
      const file = record("build", "app");
      const original = readFileSync(file, "utf8");
      rmSync(file);
      expect((await reconcileDisk(second)).map((f) => f.rule)).toEqual([
        "evidence-missing",
      ]);
      writeFileSync(file, original);
      expect(await reconcileDisk(second)).toEqual([]);
    }, 30_000);

    test("stale evidence fails: the sources moved on after the run", async () => {
      const display = join(second, "packages", "app", "src", "display.ts");
      const original = readFileSync(display, "utf8");
      writeFileSync(display, `${original}\n// after the run\n`);
      const rules = (await reconcileDisk(second)).map((f) => f.rule);
      expect(rules).toEqual([
        "evidence-stale",
        "evidence-stale",
        "evidence-stale",
      ]);
      writeFileSync(display, original);
      expect(await reconcileDisk(second)).toEqual([]);
    }, 30_000);

    test("skipped and zero-case evidence fails", async () => {
      const file = record("typecheck", "harness");
      const original = readFileSync(file, "utf8");
      const doc = JSON.parse(original) as { skipped: number; cases: number };
      writeFileSync(file, JSON.stringify({ ...doc, skipped: 1 }));
      expect((await reconcileDisk(second)).map((f) => f.rule)).toEqual([
        "evidence-empty",
      ]);
      writeFileSync(file, JSON.stringify({ ...doc, cases: 0 }));
      expect((await reconcileDisk(second)).map((f) => f.rule)).toEqual([
        "evidence-empty",
      ]);
      writeFileSync(file, original);
      expect(await reconcileDisk(second)).toEqual([]);
    }, 30_000);
  });
});
