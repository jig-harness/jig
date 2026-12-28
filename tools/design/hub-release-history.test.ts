import { isReleaseIndex } from "./hub-parity/baseline.ts";
import { afterEach, describe, expect } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  captureTags,
  checkReleases,
  uncapturedTags,
} from "./hub-parity/capture.ts";
import type { Workflow } from "./hub-parity/inventory.ts";
import {
  cleanupReleaseTemps,
  editInventory,
  fixtureRepo,
  git,
  mapped,
  readJson,
  release,
} from "./__tests__/hub-release-fixture.ts";
import { confinementSuite } from "../procedures/test-confinement.ts";

afterEach(cleanupReleaseTemps);
const { confinedTest } = await confinementSuite("hub release history");

describe("recording release history", () => {
  confinedTest(
    "an intervening release with an unmapped workflow blocks acceptance until it is mapped",
    async () => {
      const { repo, parity } = fixtureRepo();
      await captureTags(repo, parity, ["v1.0.0"]);
      release(repo, "v1.0.1", ["alpha", "beta"]);

      expect(await checkReleases(repo, parity)).toContainEqual(
        expect.stringContaining(
          "v1.0.1: a release after the last captured one is not captured",
        ),
      );

      await captureTags(repo, parity, uncapturedTags(repo, parity));
      expect(await checkReleases(repo, parity)).toEqual([
        "v1.0.1: cli:beta is installed but has no parity entry, which blocks parity acceptance",
      ]);

      editInventory(parity, (list) =>
        list.push(
          mapped("cli:beta", "jig beta", ["--flag", "NAME"]) as Workflow,
        ),
      );
      expect(await checkReleases(repo, parity)).toEqual([]);
      expect(
        readJson(join(parity, "release-baseline.json"), isReleaseIndex),
      ).toMatchObject({ pinned: "v1.0.0", releases: ["v1.0.0", "v1.0.1"] });
    },
    120_000,
  );

  confinedTest(
    "a tag that is not the next release, or no release tag, is refused",
    async () => {
      const { repo, parity } = fixtureRepo();
      release(repo, "v1.0.1", ["alpha"]);
      release(repo, "v1.0.2", ["alpha"]);
      await captureTags(repo, parity, ["v1.0.1"]);
      await expect(captureTags(repo, parity, ["v1.0.0"])).rejects.toThrow(
        "v1.0.0 is not the release after v1.0.1",
      );
      await expect(captureTags(repo, parity, ["HEAD"])).rejects.toThrow(
        "HEAD is not a release tag HEAD contains",
      );
      release(repo, "v1.0.3", ["alpha"]);
      await expect(captureTags(repo, parity, ["v1.0.3"])).rejects.toThrow(
        "capture v1.0.2 first",
      );
      expect(
        (await captureTags(repo, parity, ["v1.0.1"])).map((r) => r.tag),
      ).toEqual(["v1.0.1"]);
      expect(
        (await captureTags(repo, parity, uncapturedTags(repo, parity))).map(
          (r) => r.tag,
        ),
      ).toEqual(["v1.0.2", "v1.0.3"]);
    },
    120_000,
  );

  confinedTest(
    "a recapture that replaces an already captured release is refused",
    async () => {
      const { repo, parity } = fixtureRepo();
      await captureTags(repo, parity, ["v1.0.0"]);
      const original = readFileSync(
        join(parity, "releases", "v1.0.0.json"),
        "utf8",
      );
      const source = readFileSync(join(repo, "plugin", "jig.ts"), "utf8");
      writeFileSync(
        join(repo, "plugin", "jig.ts"),
        source.replace('"Runs "', '"Moved "'),
      );
      git(repo, ["add", "-A"]);
      git(repo, ["commit", "-q", "-m", "move the tag"]);
      git(repo, ["tag", "-f", "v1.0.0"]);
      await expect(captureTags(repo, parity, ["v1.0.0"])).rejects.toThrow(
        "v1.0.0 is already captured; refusing to replace it",
      );
      expect(
        readFileSync(join(parity, "releases", "v1.0.0.json"), "utf8"),
      ).toBe(original);
    },
    120_000,
  );

  confinedTest(
    "an unreadable index stops the capture instead of being replaced",
    async () => {
      const { repo, parity } = fixtureRepo();
      await captureTags(repo, parity, ["v1.0.0"]);
      writeFileSync(join(parity, "release-baseline.json"), '{"pinned": 1}');
      release(repo, "v1.0.1", ["alpha"]);
      await expect(captureTags(repo, parity, ["v1.0.1"])).rejects.toThrow(
        "release-baseline.json is not a release index",
      );
      expect(readFileSync(join(parity, "release-baseline.json"), "utf8")).toBe(
        '{"pinned": 1}',
      );
    },
    120_000,
  );
});
