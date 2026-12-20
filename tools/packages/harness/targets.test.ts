// Which repositories the arguments of a local run name, and which arguments
// are only words.
import { expect, test } from "bun:test";
import { argumentTargets } from "../../../packages/harness/src/local/targets.ts";

const HOST = "forge.example";
const named = (...args: string[]): string | string[] => {
  const targets = argumentTargets(args, [HOST], [HOST, "github.com"]);
  return targets.ok
    ? [
        ...new Set(
          targets.value.map(
            ({ host, owner, name }) => `${host}/${owner}/${name}`,
          ),
        ),
      ]
    : targets.code;
};

test.each([
  ["https://github.com/other/managed/pull/3", "github.com/other/managed"],
  ["https://GitHub.com/other/managed.git", "github.com/other/managed"],
  [
    "see (https://github.com/other/managed/issues/3).",
    "github.com/other/managed",
  ],
  ["see https://github.com/other/managed.", "github.com/other/managed"],
  ["https://github.com/a/../other/managed?x=1#y", "github.com/other/managed"],
  ["git@github.com:other/managed.git", "github.com/other/managed"],
  ["ssh://git@github.com:22/other/managed", "github.com/other/managed"],
  ["github.com/other/managed/pull/3", "github.com/other/managed"],
  ["other/managed#3", `${HOST}/other/managed`],
  ["fix other/managed#3, then rest", `${HOST}/other/managed`],
  ["other/managed", `${HOST}/other/managed`],
  ["--repo=other/managed", `${HOST}/other/managed`],
  ["other/managed@main", `${HOST}/other/managed`],
  ["github.com:other/managed.git", "github.com/other/managed"],
  ["other/managed/pull/3", `${HOST}/other/managed`],
  [" other/managed/ ", `${HOST}/other/managed`],
  ["other/managed/tree/main", `${HOST}/other/managed`],
  ["other/managed/pulls", `${HOST}/other/managed`],
  ["other/managed/releases/tag/v1", `${HOST}/other/managed`],
  ["other/managed/issues/3#top", `${HOST}/other/managed`],
])("%s names %s", (argument, target) => {
  expect(named("7", argument)).toEqual([target]);
});

test.each([
  "#12",
  "ABC-12",
  "7",
  "fix the and/or case in src/app.ts, see ../notes",
  "../app",
  "mail a@b.example: it is broken",
  "--draft",
  "ratio 3/4#",
])("%s names none", (argument) => {
  expect(named(argument)).toEqual([]);
});

test.each([
  "https://tracker.example/acme/issue/ABC-12",
  "https://github.com/",
  "https://github.com/acme",
  "https://github.com@tracker.example/other/managed",
  "https://github.com/ot%68er/managed",
  "https://[",
  "file:///srv/other/managed",
  "git@tracker.example:other/managed.git",
  "tracker.example/other/managed",
])("%s refuses the run", (argument) => {
  expect(named(argument)).toBe("authority-unverified");
});

test("a whole-argument name and a numbered reference later in it are both named", () => {
  expect(named("acme/app#1 and other/managed#2")).toEqual([
    `${HOST}/acme/app`,
    `${HOST}/other/managed`,
  ]);
  expect(named("acme/app@main see other/managed#2")).toEqual([
    `${HOST}/acme/app`,
    `${HOST}/other/managed`,
  ]);
});

test("a pull request's number is kept, so its head can be asked for", () => {
  const targets = argumentTargets(
    ["https://github.com/other/managed/pull/3"],
    [HOST],
    ["github.com"],
  );
  expect(targets).toMatchObject({
    ok: true,
    value: [{ owner: "other", name: "managed", pull: 3 }],
  });
});
