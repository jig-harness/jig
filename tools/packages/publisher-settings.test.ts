// Scope: what the owner of a host lets its publisher do, from its settings
// file: which repositories, with which owner's token, and what is refused.
import { chmodSync, copyFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import {
  checkTokens,
  parseSettings,
  readSettings,
  tokenFileOf,
} from "../../packages/dispatcher/src/publisher/settings.ts";
import { publisherScratch, REPO } from "./publisher-fixture.ts";

const published = { state: "published", pullRequest: 41 } as const;

test("each owner of the repositories has its own token file", () => {
  const settings = (changed: object) =>
    parseSettings(
      JSON.stringify({
        repositories: [REPO, "other/widgets"],
        committer: { name: "Jig", email: "jig@example.test" },
        ...changed,
      }),
    );
  const tokenFiles = { sample: "/private/sample", other: "/private/other" };
  const read = settings({ tokenFiles });
  expect(read.tokenFiles).toEqual(tokenFiles);
  expect(tokenFileOf(read, "other/widgets")).toBe("/private/other");
  expect(tokenFileOf(read, REPO)).toBe("/private/sample");
  // A repository the settings do not list has no token, whoever its owner.
  expect(() => tokenFileOf(read, "other/gadgets")).toThrow(
    "name no token for other/gadgets",
  );
  for (const [changed, problem] of [
    [{ tokenFile: "/private/token" }, "one file serves one owner"],
    [{ tokenFiles: { sample: "/private/sample" } }, "no file for other"],
    [
      { tokenFiles: { ...tokenFiles, third: "/private/third" } },
      "an owner without a repository",
    ],
    // One file would carry one owner's token to the other's repositories.
    [
      { tokenFiles: { ...tokenFiles, other: "/private/./sample" } },
      "two owners with one file",
    ],
    [
      { tokenFiles, tokenFile: "/private/token" },
      "name tokenFile or tokenFiles",
    ],
  ] as const)
    expect(() => settings(changed)).toThrow(problem);
});

test("each owner has its own merge token file", () => {
  const publish = { sample: "/private/sample", other: "/private/other" };
  const files = { sample: "/private/merge-a", other: "/private/merge-b" };
  const settings = (merge: object, changed: object = {}) =>
    parseSettings(
      JSON.stringify({
        repositories: [REPO, "other/widgets"],
        tokenFiles: publish,
        committer: { name: "Jig", email: "jig@example.test" },
        ...changed,
        merge: {
          dashboardOrigin: "https://dashboard.example",
          browserState: "/private/browser",
          frontSecretFile: "/private/front",
          ...merge,
        },
      }),
    ).merge;
  expect(settings({ tokenFiles: files })).toMatchObject({
    identity: "app",
    tokenFiles: files,
  });
  for (const [merge, problem] of [
    [
      { tokenFile: files.sample },
      "merge.tokenFile: one file serves one owner, name tokenFiles for sample and other",
    ],
    [
      { tokenFiles: { sample: files.sample } },
      "merge.tokenFiles: no file for other",
    ],
    [
      { tokenFiles: { ...files, third: "/private/merge-c" } },
      "merge.tokenFiles: an owner without a repository, third",
    ],
    [
      { tokenFiles: { ...files, other: "/private/./merge-a" } },
      "merge.tokenFiles: two owners with one file, sample and other",
    ],
    // Also another owner's publisher token file.
    [
      { tokenFiles: { ...files, sample: publish.other } },
      "merge.tokenFiles: sample has the token file of a publisher",
    ],
    [
      { identity: "publisher" },
      "merge.identity: publisher serves one owner, not sample and other",
    ],
    [
      { identity: "publisher", tokenFiles: files },
      "required only for the merge App",
    ],
    [{}, "merge.tokenFile: name tokenFile or tokenFiles"],
  ] as const)
    expect(() => settings(merge)).toThrow(problem);
  const one = {
    repositories: [REPO],
    tokenFiles: undefined,
    tokenFile: publish.sample,
  };
  const filesOf = (merge: ReturnType<typeof settings>) =>
    merge?.send ? merge.tokenFiles : undefined;
  expect(filesOf(settings({ tokenFile: files.sample }, one))).toEqual({
    sample: files.sample,
  });
  expect(filesOf(settings({ identity: "publisher" }, one))).toEqual({
    sample: publish.sample,
  });
  expect(() => settings({ tokenFile: publish.sample }, one)).toThrow(
    "merge.tokenFiles: sample has the token file of a publisher",
  );
});

test("two owners with one token are refused, whatever their files are called", async () => {
  await using host = publisherScratch();
  const linked = join(host.root, "linked-token");
  symlinkSync(host.tokenFile, linked);
  const copied = join(host.root, "copied-token");
  copyFileSync(host.tokenFile, copied);
  const own = join(host.root, "own-token");
  writeFileSync(own, "another-token\n", { mode: 0o600 });
  const check = (other: string) => () =>
    checkTokens(
      parseSettings(
        JSON.stringify({
          repositories: [REPO, "other/widgets"],
          committer: { name: "Jig", email: "jig@example.test" },
          tokenFiles: { sample: host.tokenFile, other },
        }),
      ),
    );
  expect(check(copied)).toThrow("Two owners have the same forge token");
  // A link is refused as such or for its token.
  expect(check(linked)).toThrow();
  expect(check(own)).not.toThrow();
});

test("a publication never opens another owner's token file", async () => {
  await using host = publisherScratch();
  const other = join(host.root, "other-owner-token");
  const start = host.start({
    settings: {
      approval: false,
      repositories: [REPO, "other/widgets"],
      tokenFile: undefined,
      tokenFiles: { sample: host.tokenFile, other },
    },
  });
  // The other owner's file does not even exist.
  expect(await start.publish(host.request(host.propose(host.patch())))).toEqual(
    published,
  );
});

test("the owner's settings are read whole or not at all", async () => {
  await using host = publisherScratch();
  const good = {
    repositories: [REPO],
    tokenFile: "/private/token",
    committer: { name: "Jig", email: "jig@example.test" },
  };
  const { tokenFile, ...rest } = good;
  expect(parseSettings(JSON.stringify(good))).toEqual({
    resolveThreads: [],
    ...rest,
    tokenFiles: { sample: tokenFile },
    approval: true,
    forge: { api: "https://api.github.com", git: "https://github.com" },
  });
  for (const [field, changed] of Object.entries({
    field: { aproval: false },
    repositories: { repositories: ["../widgets"] },
    tokenFile: { tokenFile: "token" },
    approval: { approval: "no" },
    committer: { committer: { name: "Jig\n", email: "jig@example.test" } },
  }))
    expect(() =>
      parseSettings(JSON.stringify({ ...good, ...changed })),
    ).toThrow(`invalid ${field}`);
  const forge = (server: string | null) =>
    parseSettings(JSON.stringify({ ...good, server })).forge;
  expect(forge("https://github.example")).toEqual({
    api: "https://github.example/api/v3",
    git: "https://github.example",
  });
  for (const server of [
    null,
    "http://github.example",
    "https://name@github.example",
    "https://github.example/other",
    "file:///srv",
  ])
    expect(() => forge(server)).toThrow("invalid server");
  const file = join(host.root, "publisher.json");
  writeFileSync(file, JSON.stringify(good), { mode: 0o600 });
  expect(readSettings(file)).toMatchObject({ approval: true });
  chmodSync(file, 0o640);
  expect(() => readSettings(file)).toThrow("Only its owner");
});
