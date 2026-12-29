// Real builds in scratch copies of the workspace (the checkout is never
// written): a clean, a cached and a second-directory build are byte for byte
// equal, an app-only edit leaves the harness artifact alone and runs only the
// app, and evidence that is missing, stale or skipped fails while every task
// that ran passed.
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
import { inputDigest } from "./evidence.ts";
import { changesSince, revisionSource, worktreeSource } from "./git-source.ts";
import { copyWorkspace } from "./scratch-workspace.ts";
import { selectEvidence } from "./select.ts";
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
/** The commit that `first` holds. */
let head: string;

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
    for (const dir of [first, second]) mkdirSync(dir, { recursive: true });
    head = copyWorkspace(root, first);
    copyWorkspace(root, second);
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
    "an app-only edit leaves the harness artifact digest unchanged",
    async () => {
      // Still the build of the base inputs, as an independent one makes it.
      const edits = first;
      const before = artifactDigests(edits);
      expect(before).toEqual(artifactDigests(second));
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
      const whole = await runPassing(edits);
      const after = artifactDigests(edits);
      expect(after["@jig/harness"]).toBe(before["@jig/harness"]);
      expect(after["@jig/app"]).not.toBe(before["@jig/app"]);
      expect(inputDigest(edits, "@jig/harness")).toBe(harnessInputs);
      expect(restored(whole, "build")).toContain("@jig/harness#build");
      expect(restored(whole, "build")).not.toContain("@jig/app#build");
      // The filtered runner plans and completes only the selected package's
      // tasks (and its generate dependency), not the rest of the workspace.
      const filtered = await runPassing(edits, selection.packages);
      expect(
        Object.keys(filtered.cache)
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
