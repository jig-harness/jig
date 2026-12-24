// Real builds in scratch copies of the workspace (the checkout is never
// written): the protocol reaches every consumer, an app-only edit leaves the
// harness artifact alone, a plugin or harness release leaves every hub-line
// artifact alone, a clean, a cached and a second-directory build are
// byte for byte equal, and evidence that is missing, stale or skipped fails
// while every task that ran passed.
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
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import { readSnapshot } from "./boundaries.ts";
import { inputDigest } from "./evidence.ts";
import { changesSince, revisionSource, worktreeSource } from "./git-source.ts";
import { copyWorkspace } from "./scratch-workspace.ts";
import { selectEvidence } from "./select.ts";
import type { RunResult } from "./turbo.ts";
import {
  allRequired,
  artifactBytes,
  artifactDigests,
  evidenceById,
  reconcileDisk,
  runFresh,
} from "./workspace-run.ts";

const root = join(import.meta.dirname, "..", "..");
const SLOW = 240_000;
const CONSUMERS = [
  "harness",
  "hub",
  "app",
  "dispatcher",
  "front",
  "integration",
].map((n) => `@jig/${n}`);

let scratch: string;
let first: string;
let second: string;
let edits: string;
let head: string;

let last: RunResult;
/** Run from clear evidence and remember the cache lines; fails with turbo's output unless it exits 0. */
const run = async (dir: string, packages?: string[]): Promise<void> => {
  last = await runFresh(dir, packages);
  expectSpawnExit(
    { exitCode: last.status, stdout: last.output, stderr: null },
    0,
    `turbo in ${dir}`,
  );
};
/** The tasks of this name the last run restored from the cache. */
const hits = (task: string) =>
  Object.entries(last.cache)
    .filter(([id, status]) => id.endsWith(`#${task}`) && status === "HIT")
    .map(([id]) => id)
    .sort();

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
    edits = join(scratch, "edits");
    for (const dir of [first, second, edits])
      mkdirSync(dir, { recursive: true });
    copyWorkspace(root, first);
    copyWorkspace(root, second);
    head = copyWorkspace(root, edits);
  });
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  test(
    "a clean build runs every task and reconciles clean",
    async () => {
      await run(first);
      const evidence = evidenceById(first);
      expect(Object.keys(evidence).sort()).toEqual(
        allRequired(first)
          .map((k) => `${k.package}#${k.task}`)
          .sort(),
      );
      expect(await reconcileDisk(first)).toEqual([]);
      expect(hits("build")).toEqual([]);
    },
    SLOW,
  );

  test(
    "a cached build restores the same bytes, and a clean build in another directory matches",
    async () => {
      const clean = artifactBytes(first);
      expect(Object.keys(clean).sort()).toEqual([...CONSUMERS].sort());
      // Cached: drop the outputs; turbo restores them from its cache.
      await run(first);
      expect(hits("build")).toEqual(
        [...CONSUMERS].sort().map((n) => `${n}#build`),
      );
      expect(hits("typecheck").length).toBe(7);
      expect(artifactBytes(first)).toEqual(clean);
      expect(await reconcileDisk(first)).toEqual([]);
      // A second directory has its own cache: every cacheable task runs.
      await run(second);
      expect(hits("build")).toEqual([]);
      expect(artifactBytes(second)).toEqual(clean);
      expect(artifactDigests(second)).toEqual(artifactDigests(first));
    },
    SLOW,
  );

  test(
    "a protocol edit selects every consumer and changes every artifact",
    async () => {
      await run(edits);
      const before = artifactDigests(edits);
      const schema = join(
        edits,
        "packages",
        "protocol",
        "schema",
        "messages.json",
      );
      const doc = JSON.parse(readFileSync(schema, "utf8")) as {
        messages: unknown[];
      };
      doc.messages.push({ name: "Heartbeat", fields: { at: "number" } });
      writeFileSync(schema, `${JSON.stringify(doc, null, 2)}\n`);
      const selection = selectEvidence({
        base: readSnapshot(revisionSource(edits, head)),
        candidate: readSnapshot(worktreeSource(edits)),
        changes: changesSince(edits, head),
      });
      expect(selection.all).toBe(false);
      expect(selection.packages.toSorted()).toEqual(
        ["@jig/protocol", ...CONSUMERS].toSorted(),
      );
      await run(edits, selection.packages);
      expect(
        await reconcileDisk(edits, selection.required, selection.packages),
      ).toEqual([]);
      const after = artifactDigests(edits);
      for (const name of CONSUMERS) expect(after[name]).not.toBe(before[name]);
      git(edits, ["checkout", "-q", "--", "."]);
    },
    SLOW,
  );

  test(
    "an app-only edit leaves the harness artifact digest unchanged",
    async () => {
      // Back at the base inputs the cache restores the first build.
      await run(edits);
      const before = artifactDigests(edits);
      expect(before).toEqual(artifactDigests(first));
      const harnessInputs = inputDigest(edits, "@jig/harness");
      const display = join(edits, "packages", "app", "src", "display.ts");
      writeFileSync(
        display,
        readFileSync(display, "utf8").replace("Dashboard", "Overview"),
      );
      const selection = selectEvidence({
        base: readSnapshot(revisionSource(edits, head)),
        candidate: readSnapshot(worktreeSource(edits)),
        changes: changesSince(edits, head),
      });
      expect(selection.packages).toEqual(["@jig/app"]);
      // The unfiltered run proves the harness build came from the cache.
      await run(edits);
      const after = artifactDigests(edits);
      expect(after["@jig/harness"]).toBe(before["@jig/harness"]);
      expect(after["@jig/app"]).not.toBe(before["@jig/app"]);
      expect(inputDigest(edits, "@jig/harness")).toBe(harnessInputs);
      expect(hits("build")).toContain("@jig/harness#build");
      expect(hits("build")).not.toContain("@jig/app#build");
      // The filtered runner plans and completes only the selected package's
      // tasks (and its generate dependency), not the rest of the workspace.
      await run(edits, selection.packages);
      expect(
        Object.keys(last.cache)
          .filter((id) => id.endsWith("#build"))
          .sort(),
      ).toEqual(["@jig/app#build"]);
      expect(Object.keys(evidenceById(edits)).sort()).toEqual([
        "@jig/app#build",
        "@jig/app#install-test",
        "@jig/app#typecheck",
        "@jig/protocol#generate",
      ]);
      expect(
        await reconcileDisk(edits, selection.required, selection.packages),
      ).toEqual([]);
      git(edits, ["checkout", "-q", "--", "."]);
    },
    SLOW,
  );

  test(
    "a plugin release or a harness release leaves every hub-line artifact digest unchanged",
    async () => {
      await run(edits);
      const base = artifactDigests(edits);
      expect(base).toEqual(artifactDigests(first));
      const map = readSnapshot(worktreeSource(edits)).map;
      const hubLine = Object.values(map.lines)
        .filter((line) => line.packages.includes("@jig/hub"))
        .flatMap((line) => line.packages);
      expect(hubLine.length).toBeGreaterThan(1);
      expect(hubLine).not.toContain("@jig/harness");
      // Every member builds an artifact, so none drops out of the comparison.
      for (const name of hubLine) expect(base[name]).toBeString();
      const cache = join(edits, "node_modules", ".cache", "turbo");
      const releases = [
        ["plugin", ".claude-plugin", "plugin.json"],
        ["packages", "harness", "package.json"],
      ];
      for (const parts of releases) {
        const manifest = join(edits, ...parts);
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
        await run(edits);
        expect(hits("build")).toEqual([]);
        const after = artifactDigests(edits);
        expect(after["@jig/harness"]).not.toBe(base["@jig/harness"]);
        for (const name of hubLine)
          expect({
            release: parts.join("/"),
            name,
            digest: after[name],
          }).toEqual({ release: parts.join("/"), name, digest: base[name] });
        git(edits, ["checkout", "-q", "--", "."]);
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
