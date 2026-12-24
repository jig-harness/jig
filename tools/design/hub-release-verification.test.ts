import { isReleaseIndex, isReleaseRecord } from "./hub-parity/baseline.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  captureTags,
  checkReleases,
  movedTagProblems,
} from "./hub-parity/capture.ts";
import {
  cleanupReleaseTemps,
  editInventory,
  editJson,
  fixtureRepo,
  git,
  readJson,
  release,
} from "./__tests__/hub-release-fixture.ts";
import { confinementSuite } from "../procedures/test-confinement.ts";

afterEach(cleanupReleaseTemps);
const { confinedTest } = await confinementSuite("hub release verification");

describe("checking captured releases", () => {
  test("a release source tag moved from the captured commit is reported", () => {
    const captured = [{ tag: "v1.0.0", commit: "a".repeat(40) }];
    expect(
      movedTagProblems([{ name: "v1.0.0", commit: "a".repeat(40) }], captured),
    ).toEqual([]);
    expect(
      movedTagProblems([{ name: "v1.0.0", commit: "b".repeat(40) }], captured),
    ).toEqual([
      `v1.0.0: the release source's tag moved from the captured commit ${"a".repeat(40)} to ${"b".repeat(40)}`,
    ]);
  });

  confinedTest(
    "a changed observation needs an acknowledged change in its parity entry",
    async () => {
      const { repo, parity } = fixtureRepo();
      await captureTags(repo, parity, ["v1.0.0"]);
      const source = readFileSync(join(repo, "plugin", "jig.ts"), "utf8");
      writeFileSync(
        join(repo, "plugin", "jig.ts"),
        source.replace('"Runs "', '"Runs now "'),
      );
      release(repo, "v1.0.1", ["alpha"]);
      await captureTags(repo, parity, ["v1.0.1"]);
      const was = readJson(
        join(parity, "releases", "v1.0.0.json"),
        isReleaseRecord,
      );
      const now = readJson(
        join(parity, "releases", "v1.0.1.json"),
        isReleaseRecord,
      );
      const wasResult = was.workflows.find((w) => w.id === "cli:alpha")?.result
        .digest;
      const nowResult = now.workflows.find((w) => w.id === "cli:alpha")?.result
        .digest;
      expect(await checkReleases(repo, parity)).toContainEqual(
        expect.stringContaining(
          "v1.0.1: cli:alpha's result changed from v1.0.0 without an acknowledged change in its parity entry",
        ),
      );
      editInventory(parity, (list) => {
        const entry = list.find((w) => w.id === "cli:alpha");
        if (entry)
          entry.observedChanges = [
            {
              from: "v1.0.0",
              to: "v1.0.1",
              observation: "result",
              was: wasResult ?? null,
              now: nowResult ?? null,
              reason: "the alpha command's help now says its run time",
            },
          ];
      });
      expect(await checkReleases(repo, parity)).toEqual([]);
    },
    120_000,
  );

  confinedTest(
    "a workflow that disappears from a later release needs an acknowledged change",
    async () => {
      const { repo, parity } = fixtureRepo();
      await captureTags(repo, parity, ["v1.0.0"]);
      git(repo, ["rm", "-q", "plugin/agents/judge.md"]);
      release(repo, "v1.0.1", ["alpha"]);
      await captureTags(repo, parity, ["v1.0.1"]);
      const was = readJson(
        join(parity, "releases", "v1.0.0.json"),
        isReleaseRecord,
      );
      const wasResult = was.workflows.find((w) => w.id === "agent:judge")
        ?.result.digest;
      expect(await checkReleases(repo, parity)).toContainEqual(
        expect.stringContaining(
          "v1.0.1: agent:judge's result changed from v1.0.0 without an acknowledged change in its parity entry",
        ),
      );
      editInventory(parity, (list) => {
        const entry = list.find((w) => w.id === "agent:judge");
        if (entry)
          entry.observedChanges = [
            {
              from: "v1.0.0",
              to: "v1.0.1",
              observation: "result",
              was: wasResult ?? null,
              now: null,
              reason: "the judge agent was removed from the plugin",
            },
          ];
      });
      expect(await checkReleases(repo, parity)).toEqual([]);
    },
    120_000,
  );

  confinedTest(
    "a release source tag moved away from the captured commit fails the check",
    async () => {
      const { repo, parity } = fixtureRepo();
      await captureTags(repo, parity, ["v1.0.0"]);
      const source = readFileSync(join(repo, "plugin", "jig.ts"), "utf8");
      writeFileSync(
        join(repo, "plugin", "jig.ts"),
        source.replace('"Runs "', '"Moved "'),
      );
      git(repo, ["add", "-A"]);
      git(repo, ["commit", "-q", "-m", "move the published tag"]);
      git(repo, ["push", "-q", "--force", "origin", "HEAD:refs/tags/v1.0.0"]);
      expect(await checkReleases(repo, parity)).toContainEqual(
        expect.stringContaining(
          "v1.0.0: the release source's tag moved from the captured commit",
        ),
      );
    },
    120_000,
  );

  confinedTest(
    "a recorded digest that no longer matches the release fails the check",
    async () => {
      const { repo, parity } = fixtureRepo();
      await captureTags(repo, parity, ["v1.0.0"]);
      editJson(
        join(parity, "releases", "v1.0.0.json"),
        isReleaseRecord,
        (r) => {
          r.digest = "0".repeat(64);
        },
      );
      expect(await checkReleases(repo, parity)).toEqual([
        "v1.0.0: its digest changed",
      ]);
    },
    120_000,
  );

  confinedTest(
    "an index that skips a release is refused even when all tags are present",
    async () => {
      const { repo, parity } = fixtureRepo();
      await captureTags(repo, parity, ["v1.0.0"]);
      release(repo, "v1.0.1", ["alpha"]);
      release(repo, "v1.0.2", ["alpha"]);
      await captureTags(repo, parity, ["v1.0.1", "v1.0.2"]);
      editJson(
        join(parity, "release-baseline.json"),
        isReleaseIndex,
        (index) => {
          index.releases = ["v1.0.0", "v1.0.2"];
        },
      );
      expect(await checkReleases(repo, parity)).toContainEqual(
        expect.stringContaining(
          "v1.0.1: a release before v1.0.2 is not captured",
        ),
      );
    },
    120_000,
  );

  confinedTest(
    "a release the checkout has not fetched or merged fails the freshness check",
    async () => {
      const { repo, parity } = fixtureRepo();
      await captureTags(repo, parity, ["v1.0.0"]);
      release(repo, "v1.0.1", ["alpha"]);
      git(repo, ["tag", "-d", "v1.0.1"]);
      expect(await checkReleases(repo, parity)).toContainEqual(
        expect.stringContaining(
          "v1.0.1: a release after the last captured one is not captured",
        ),
      );
    },
    120_000,
  );

  confinedTest(
    "a checkout before a release's commit fails the freshness check",
    async () => {
      const { repo, parity } = fixtureRepo();
      await captureTags(repo, parity, ["v1.0.0"]);
      release(repo, "v1.0.1", ["alpha"]);
      git(repo, ["reset", "-q", "--hard", "v1.0.0"]);
      expect(await checkReleases(repo, parity)).toContainEqual(
        expect.stringContaining(
          "v1.0.1: a release after the last captured one is not captured",
        ),
      );
    },
    120_000,
  );

  confinedTest(
    "a release source that cannot be read fails the freshness check",
    async () => {
      const { repo, parity } = fixtureRepo();
      await captureTags(repo, parity, ["v1.0.0"]);
      git(repo, ["remote", "remove", "origin"]);
      expect(await checkReleases(repo, parity)).toContain(
        "the release source is unknown: an origin remote or one remote is required",
      );
    },
    120_000,
  );
});
