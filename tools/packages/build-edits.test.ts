// Real builds after an edit in a scratch copy of the workspace: the protocol
// reaches every consumer, an app-only edit leaves the harness artifact alone,
// and only the selected packages run.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../plugin/artifact.ts";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import { readSnapshot } from "./boundaries.ts";
import { inputDigest } from "./evidence.ts";
import { changesSince, revisionSource, worktreeSource } from "./git-source.ts";
import { type ScratchCopy, scratchWorkspace } from "./scratch-workspace.ts";
import { selectEvidence } from "./select.ts";
import {
  artifactDigests,
  CONSUMERS,
  evidenceById,
  reconcileDisk,
  restored,
  runPassing,
} from "./workspace-run.ts";

const SLOW = 240_000;

describe.skipIf(
  skipsOnWindows(
    "file-system",
    "the scratch workspace links its packages as symlinks",
  ),
)("built workspace", () => {
  let copy: ScratchCopy;
  let edits: string;
  let head: string;
  /** What the first build of the unedited copy made. */
  let base: Record<string, string>;
  beforeAll(async () => {
    copy = scratchWorkspace(
      join(import.meta.dirname, "..", ".."),
      "jig-build-edits-",
    );
    edits = copy.ws;
    head = git(edits, ["rev-parse", "HEAD"]).trim();
    await runPassing(edits);
    base = artifactDigests(edits);
  }, SLOW);
  afterAll(() => {
    if (copy) rmSync(copy.scratch, { recursive: true, force: true });
  });

  test(
    "a protocol edit selects every consumer and changes every artifact",
    async () => {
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
      await runPassing(edits, selection.packages);
      expect(
        await reconcileDisk(edits, selection.required, selection.packages),
      ).toEqual([]);
      const after = artifactDigests(edits);
      for (const name of CONSUMERS) expect(after[name]).not.toBe(base[name]);
      git(edits, ["checkout", "-q", "--", "."]);
    },
    SLOW,
  );

  test(
    "an app-only edit leaves the harness artifact digest unchanged",
    async () => {
      // Back at the base inputs the cache restores the first build.
      await runPassing(edits);
      const before = artifactDigests(edits);
      expect(before).toEqual(base);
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
});
