import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  MAP_PATH,
  parseBoundaryMap,
  parsePackage,
  readSnapshot,
} from "./boundaries.ts";
import { releaseLineProblems } from "./lines.ts";
import { workspace } from "./snapshot-fixture.ts";

const repoRoot = join(import.meta.dirname, "../..");

const rules = (edit: (snap: ReturnType<typeof workspace>) => void) => {
  const snap = workspace();
  edit(snap);
  return releaseLineProblems(snap).map((f) => f.rule);
};

test("the stand-in workspace's lines agree with its packages", () => {
  expect(rules(() => undefined)).toEqual([]);
});

test("a package in no line fails", () => {
  expect(
    rules((s) => {
      s.map.lines.hub = {
        tagPrefix: "hub-v",
        packages: ["@jig/hub", "@jig/app"],
      };
    }),
  ).toEqual(["line-unassigned"]);
});

test("a package in two lines fails", () => {
  expect(
    rules((s) => {
      s.map.lines.harness = {
        tagPrefix: "harness-v",
        packages: ["@jig/harness", "@jig/dispatcher", "@jig/app"],
      };
    }),
  ).toEqual(["line-duplicate"]);
});

test("a line naming a package that does not exist fails", () => {
  expect(
    rules((s) => {
      s.map.lines.harness = {
        tagPrefix: "harness-v",
        packages: ["@jig/harness", "@jig/dispatcher", "@jig/ghost"],
      };
    }),
  ).toEqual(["line-unknown-package"]);
});

test("two lines sharing a tag prefix fail", () => {
  expect(
    rules((s) => {
      s.map.lines.harness = {
        tagPrefix: "hub-v",
        packages: ["@jig/harness", "@jig/dispatcher"],
      };
    }),
  ).toEqual(["line-prefix-shared"]);
});

test("an internal package that defines build, sign or publish fails", () => {
  expect(
    rules((s) => {
      const protocol = s.packages.find((p) => p.name === "@jig/protocol");
      if (protocol) protocol.scripts = ["generate", "build", "publish"];
    }),
  ).toEqual(["line-internal-release-script", "line-internal-release-script"]);
});

test("the repository boundary map places @jig/dispatcher on harness-v and passes its check", () => {
  const map = parseBoundaryMap(readFileSync(join(repoRoot, MAP_PATH), "utf8"));
  expect(map.lines.harness?.tagPrefix).toBe("harness-v");
  expect(map.lines.harness?.packages).toContain("@jig/dispatcher");
  expect(map.lines.hub?.packages).not.toContain("@jig/dispatcher");
  const pkgFiles = readdirSync(join(repoRoot, "packages"))
    .map((name) => `packages/${name}/package.json`)
    .filter((rel) => existsSync(join(repoRoot, rel)));
  const snap = readSnapshot({
    read: (rel) => {
      const full = join(repoRoot, rel);
      return existsSync(full) ? readFileSync(full, "utf8") : undefined;
    },
    files: () => [MAP_PATH, ".config/change-areas.yaml", ...pkgFiles],
  });
  expect(releaseLineProblems(snap)).toEqual([]);
  // Sanity: parsePackage runs cleanly on dispatcher
  const dispatcherPkg = parsePackage(
    readFileSync(join(repoRoot, "packages/dispatcher/package.json"), "utf8"),
    "packages/dispatcher",
  );
  expect(dispatcherPkg.name).toBe("@jig/dispatcher");
});
