// Real builds in scratch copies of the workspace (the checkout is never
// written): the protocol reaches every consumer, an app-only edit leaves the
// harness artifact alone, a clean, a cached and a second-directory build are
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
const CONSUMERS = ["harness", "hub", "app", "dispatcher", "integration"].map(
  (n) => `@jig/${n}`,
);

let scratch: string;
let first: string;
let second: string;
let edits: string;
let head: string;

let last: RunResult;
/** Run from clear evidence and remember the cache lines; fails with turbo's output unless it exits 0. */
const run = (dir: string, packages?: string[]): void => {
  last = runFresh(dir, packages);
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
    () => {
      run(first);
      const evidence = evidenceById(first);
      expect(Object.keys(evidence).sort()).toEqual(
        allRequired(first)
          .map((k) => `${k.package}#${k.task}`)
          .sort(),
      );
      expect(reconcileDisk(first)).toEqual([]);
      expect(hits("build")).toEqual([]);
    },
    SLOW,
  );

  test(
    "a cached build restores the same bytes, and a clean build in another directory matches",
    () => {
      const clean = artifactBytes(first);
      expect(Object.keys(clean).sort()).toEqual([...CONSUMERS].sort());
      // Cached: drop the outputs; turbo restores them from its cache.
      run(first);
      expect(hits("build")).toEqual(
        [...CONSUMERS].sort().map((n) => `${n}#build`),
      );
      expect(hits("typecheck").length).toBe(6);
      expect(artifactBytes(first)).toEqual(clean);
      expect(reconcileDisk(first)).toEqual([]);
      // A second directory has its own cache: every cacheable task runs.
      run(second);
      expect(hits("build")).toEqual([]);
      expect(artifactBytes(second)).toEqual(clean);
      expect(artifactDigests(second)).toEqual(artifactDigests(first));
    },
    SLOW,
  );

  test(
    "a protocol edit selects every consumer and changes every artifact",
    () => {
      run(edits);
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
      run(edits, selection.packages);
      expect(reconcileDisk(edits, selection.required)).toEqual([]);
      const after = artifactDigests(edits);
      for (const name of CONSUMERS) expect(after[name]).not.toBe(before[name]);
      git(edits, ["checkout", "-q", "--", "."]);
    },
    SLOW,
  );

  test(
    "an app-only edit leaves the harness artifact digest unchanged",
    () => {
      // Back at the base inputs the cache restores the first build.
      run(edits);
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
      run(edits);
      const after = artifactDigests(edits);
      expect(after["@jig/harness"]).toBe(before["@jig/harness"]);
      expect(after["@jig/app"]).not.toBe(before["@jig/app"]);
      expect(inputDigest(edits, "@jig/harness")).toBe(harnessInputs);
      expect(hits("build")).toContain("@jig/harness#build");
      expect(hits("build")).not.toContain("@jig/app#build");
      git(edits, ["checkout", "-q", "--", "."]);
    },
    SLOW,
  );

  describe("evidence that falls short while every task passed", () => {
    const record = (task: string, dir: string) =>
      join(second, "packages", dir, ".evidence", `${task}.record`);

    test("missing evidence fails", () => {
      const file = record("build", "app");
      const original = readFileSync(file, "utf8");
      rmSync(file);
      expect(reconcileDisk(second).map((f) => f.rule)).toEqual([
        "evidence-missing",
      ]);
      writeFileSync(file, original);
      expect(reconcileDisk(second)).toEqual([]);
    });

    test("stale evidence fails: the sources moved on after the run", () => {
      const display = join(second, "packages", "app", "src", "display.ts");
      const original = readFileSync(display, "utf8");
      writeFileSync(display, `${original}\n// after the run\n`);
      const rules = reconcileDisk(second).map((f) => f.rule);
      expect(rules).toEqual([
        "evidence-stale",
        "evidence-stale",
        "evidence-stale",
      ]);
      writeFileSync(display, original);
      expect(reconcileDisk(second)).toEqual([]);
    });

    test("skipped and zero-case evidence fails", () => {
      const file = record("typecheck", "harness");
      const original = readFileSync(file, "utf8");
      const doc = JSON.parse(original) as { skipped: number; cases: number };
      writeFileSync(file, JSON.stringify({ ...doc, skipped: 1 }));
      expect(reconcileDisk(second).map((f) => f.rule)).toEqual([
        "evidence-empty",
      ]);
      writeFileSync(file, JSON.stringify({ ...doc, cases: 0 }));
      expect(reconcileDisk(second).map((f) => f.rule)).toEqual([
        "evidence-empty",
      ]);
      writeFileSync(file, original);
      expect(reconcileDisk(second)).toEqual([]);
    });
  });
});
