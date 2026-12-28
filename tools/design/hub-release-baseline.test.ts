import {
  isReleaseIndex,
  isReleaseRecord,
  readInventory,
  releaseProblems,
} from "./hub-parity/baseline.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { cpSync } from "node:fs";
import { join } from "node:path";
import { verifyHubParity } from "./hub-parity/inventory.ts";
import { sha256 } from "./hub-parity/release.ts";
import {
  cleanupReleaseTemps,
  editInventory,
  editJson,
  readJson,
  REPO_ROOT,
  temp,
} from "./__tests__/hub-release-fixture.ts";

const PARITY = join(REPO_ROOT, "design", "hub-parity");

afterEach(cleanupReleaseTemps);

function copyParity(): string {
  const dir = temp("jig-hub-release-parity-");
  cpSync(PARITY, dir, { recursive: true });
  return dir;
}

const pinnedRecord = (dir: string): string => {
  const index = readJson(join(dir, "release-baseline.json"), isReleaseIndex);
  return join(dir, "releases", `${index.pinned}.json`);
};

describe("the recorded release baseline", () => {
  test("omitting an installed argument from the inventory blocks acceptance", () => {
    const dir = copyParity();
    editInventory(dir, (list) => {
      const entry = list.find((w) => w.id === "cli:dispatch result");
      if (entry?.arguments)
        entry.arguments = entry.arguments.filter((a) => a !== "--until");
    });
    expect(verifyHubParity(REPO_ROOT, dir)).toContainEqual(
      expect.stringContaining(
        'cli:dispatch result installs the argument "--until" its parity entry does not list, which blocks parity acceptance',
      ),
    );
  });

  test("an archived output edited without its digest fails", () => {
    const dir = copyParity();
    editJson(pinnedRecord(dir), isReleaseRecord, (record) => {
      const status = record.workflows.find((w) => w.id === "cli:status");
      if (status) status.result.output += "\nedited";
    });
    expect(verifyHubParity(REPO_ROOT, dir)).toContainEqual(
      expect.stringContaining(
        "cli:status's archived output does not match its digest",
      ),
    );
  });

  test("a command recorded as accepting an unknown argument fails", () => {
    const dir = copyParity();
    editJson(pinnedRecord(dir), isReleaseRecord, (record) => {
      const gc = record.workflows.find((w) => w.id === "cli:gc");
      if (gc?.refusal) gc.refusal.exit = 0;
    });
    expect(verifyHubParity(REPO_ROOT, dir)).toContainEqual(
      expect.stringContaining("cli:gc does not refuse an unknown argument"),
    );
  });

  test("a nonzero exit echoing the probe but not a parse refusal fails", () => {
    const dir = copyParity();
    editJson(pinnedRecord(dir), isReleaseRecord, (record) => {
      const gc = record.workflows.find((w) => w.id === "cli:gc");
      if (gc?.refusal) {
        gc.refusal.exit = 2;
        gc.refusal.output = `accepted ${"--hub-parity-unknown-argument"}\nError: missing configuration`;
        gc.refusal.digest = sha256(gc.refusal.output);
      }
    });
    expect(verifyHubParity(REPO_ROOT, dir)).toContainEqual(
      expect.stringContaining("cli:gc does not refuse an unknown argument"),
    );
  });

  test("a null refusal exit does not count as refusing the unknown argument", () => {
    const dir = copyParity();
    editJson(pinnedRecord(dir), isReleaseRecord, (record) => {
      const gc = record.workflows.find((w) => w.id === "cli:gc");
      if (gc?.refusal) (gc.refusal as { exit: number | null }).exit = null;
    });
    expect(verifyHubParity(REPO_ROOT, dir)).toContainEqual(
      expect.stringContaining("cli:gc does not refuse an unknown argument"),
    );
  });

  test("an argument no captured release installs fails", () => {
    const dir = copyParity();
    editInventory(dir, (list) => {
      const entry = list.find((w) => w.id === "cli:budget");
      entry?.arguments?.push("--invented");
    });
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      'cli:budget: lists the argument "--invented" no captured release installs',
    );
  });

  test("a workflow that disappears from a later release needs an acknowledged change", () => {
    const dir = copyParity();
    const index = readJson(join(dir, "release-baseline.json"), isReleaseIndex);
    // The check compares each release with the one before it.
    const earlier = index.releases.at(-2);
    const later = index.releases.at(-1);
    if (earlier === undefined || later === undefined || earlier === later)
      throw new Error("the fixture needs two captured releases");
    const gone = "agent:review-arbiter";
    const was = readJson(
      join(dir, "releases", `${earlier}.json`),
      isReleaseRecord,
    );
    const wasResult = was.workflows.find((w) => w.id === gone)?.result.digest;
    editJson(join(dir, "releases", `${later}.json`), isReleaseRecord, (r) => {
      r.workflows = r.workflows.filter((w) => w.id !== gone);
    });
    expect(releaseProblems(dir, readInventory(dir))).toContain(
      `${later}: ${gone}'s result changed from ${earlier} without an acknowledged change in its parity entry`,
    );
    editInventory(dir, (list) => {
      const entry = list.find((w) => w.id === gone);
      if (entry)
        entry.observedChanges = [
          {
            from: earlier,
            to: later,
            observation: "result",
            was: wasResult ?? null,
            now: null,
            reason: "the review arbiter agent was removed from the plugin",
          },
        ];
    });
    expect(releaseProblems(dir, readInventory(dir))).toEqual([]);
  });

  test("a prose entry point that contains the installed name in a longer phrase fails", () => {
    const dir = copyParity();
    editInventory(dir, (list) => {
      const entry = list.find((w) => w.id === "cli:dispatch result");
      if (entry) entry.entryPoint = "not jig dispatch result";
    });
    expect(verifyHubParity(REPO_ROOT, dir)).toContainEqual(
      expect.stringContaining(
        'cli:dispatch result\'s entry point does not name the installed "jig dispatch result"',
      ),
    );
  });
});
