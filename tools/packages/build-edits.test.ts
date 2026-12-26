// Real builds after an edit to the protocol in a scratch copy of the workspace:
// it reaches every consumer, and undoing it brings the first build back.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../plugin/artifact.ts";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import { readSnapshot } from "./boundaries.ts";
import { changesSince, revisionSource, worktreeSource } from "./git-source.ts";
import { checkoutCopies } from "./scratch-workspace.ts";
import { selectEvidence } from "./select.ts";
import {
  artifactDigests,
  buildArtifacts,
  CONSUMERS,
  reconcileDisk,
  runPassing,
} from "./workspace-run.ts";

const SLOW = 240_000;

describe.skipIf(
  skipsOnWindows(
    "file-system",
    "the scratch workspace links its packages as symlinks",
  ),
)("built workspace", () => {
  const copies = checkoutCopies();
  let edits: string;
  let head: string;
  /** What a clean build of the unedited copy made, here as in another folder. */
  let base: Record<string, string>;
  beforeAll(async () => {
    edits = copies.copyOf("build-edits").ws;
    head = git(edits, ["rev-parse", "HEAD"]).trim();
    await runPassing(edits);
    base = artifactDigests(edits);
    const independent = copies.copyOf("build-clean").ws;
    await buildArtifacts(independent);
    expect(base).toEqual(artifactDigests(independent));
  }, SLOW);
  afterAll(copies.remove);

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
      // Back at the base inputs the cache restores the first build.
      await runPassing(edits);
      expect(artifactDigests(edits)).toEqual(base);
    },
    SLOW,
  );
});
