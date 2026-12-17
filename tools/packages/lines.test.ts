import { expect, test } from "bun:test";
import { releaseLineProblems } from "./lines.ts";
import { workspace } from "./snapshot-fixture.ts";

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
        packages: ["@jig/hub", "@jig/app", "@jig/dispatcher"],
      };
    }),
  ).toEqual(["line-unassigned"]);
});

test("a package in two lines fails", () => {
  expect(
    rules((s) => {
      s.map.lines.harness = {
        tagPrefix: "harness-v",
        packages: ["@jig/harness", "@jig/app"],
      };
    }),
  ).toEqual(["line-duplicate"]);
});

test("a line naming a package that does not exist fails", () => {
  expect(
    rules((s) => {
      s.map.lines.harness = {
        tagPrefix: "harness-v",
        packages: ["@jig/harness", "@jig/ghost"],
      };
    }),
  ).toEqual(["line-unknown-package"]);
});

test("two lines sharing a tag prefix fail", () => {
  expect(
    rules((s) => {
      s.map.lines.harness = { tagPrefix: "hub-v", packages: ["@jig/harness"] };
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
