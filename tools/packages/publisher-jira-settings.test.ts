// Scope: what the owner of a host says of a Jira site in the publisher's
// settings: every part that is refused, whose token file it may be, and that a
// host without a Jira site is the same as before.
import { expect, test } from "bun:test";
import {
  chmodSync,
  linkSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { HostConfig } from "../../packages/dispatcher/src/host/config.ts";
import type { HostHub } from "../../packages/dispatcher/src/host/hub.ts";
import {
  trackerKind,
  unsupportedSource,
} from "../../packages/dispatcher/src/host/linear-claim.ts";
import { hostEffects } from "../../packages/dispatcher/src/host/publication.ts";
import {
  parseSettings,
  readSettings,
  tokenUse,
} from "../../packages/dispatcher/src/publisher/settings.ts";
import { publisherScratch, REPO } from "./publisher-fixture.ts";

const DOCS = "sample/docs";
const SITE = "jira.11111111-2222-3333-4444-555555555555";
const OTHER_SITE = "jira.aaaaaaaa-2222-3333-4444-555555555555";
const good = {
  repositories: [REPO, DOCS],
  tokenFile: "/private/token",
  committer: { name: "Jig", email: "jig@example.test" },
};
const project = { repository: REPO, inProgressStatus: "In Progress" };
const site = {
  tokenFile: "/private/jira",
  accountId: "5b10:example",
  projects: { "10001": project },
};
const parse = (jira?: unknown, more: object = {}) =>
  parseSettings(JSON.stringify({ ...good, ...more, jira }));

test("a site is read whole, and its address is always the site's own", () => {
  const labels = { default: REPO, byLabel: { docs: DOCS, app: REPO } };
  const jira = {
    [SITE]: {
      ...site,
      projects: {
        "10001": project,
        "10002": { repository: labels, inProgressStatus: " 3 " },
      },
    },
    [OTHER_SITE]: {
      ...site,
      tokenFile: "/private/./other",
      api: "http://127.0.0.1:4010",
    },
  };
  expect(parse(jira).jira).toEqual({
    [SITE]: {
      tokenFile: "/private/jira",
      accountId: "5b10:example",
      base: "https://api.atlassian.com/ex/jira/11111111-2222-3333-4444-555555555555",
      projects: {
        "10001": { repositories: [REPO], inProgressStatus: "In Progress" },
        "10002": { repositories: [REPO, DOCS], inProgressStatus: "3" },
      },
    },
    [OTHER_SITE]: {
      tokenFile: "/private/other",
      accountId: "5b10:example",
      base: "http://127.0.0.1:4010/ex/jira/aaaaaaaa-2222-3333-4444-555555555555",
      projects: {
        "10001": { repositories: [REPO], inProgressStatus: "In Progress" },
      },
    },
  });
});

test.each<[string, unknown, string]>([
  ["no object", [], "jira"],
  ["no site", {}, "jira"],
  ["a bare cloud ID", { [SITE.slice(5)]: site }, "jira.sourceInstanceId"],
  ["a site's name", { "jira.example": site }, "jira.sourceInstanceId"],
  ["a path", { [`${SITE}/../x`]: site }, "jira.sourceInstanceId"],
  ["capitals", { [SITE.replace("1", "A")]: site }, "jira.sourceInstanceId"],
  ["a site that is no object", { [SITE]: "x" }, "jira"],
  ["an unknown field", { [SITE]: { ...site, doneStatus: "x" } }, "jira.done"],
  ...([undefined, "token", 7] as const).map(
    (tokenFile): [string, unknown, string] => [
      `token file ${tokenFile}`,
      { [SITE]: { ...site, tokenFile } },
      "jira.tokenFile",
    ],
  ),
  ...([undefined, "", "-1", "a b", "a/b", 7, "x".repeat(129)] as const).map(
    (accountId): [string, unknown, string] => [
      `account ${accountId}`,
      { [SITE]: { ...site, accountId } },
      "jira.accountId",
    ],
  ),
  ...(
    [
      null,
      "",
      "https://example.atlassian.net",
      "http://api.atlassian.com",
      "https://api.atlassian.com:444",
      "https://api.atlassian.com/ex/jira/other",
      "https://api.atlassian.com.example",
      "https://name@api.atlassian.com",
      "https://api.atlassian.com/?a=b",
      "http://localhost:4010",
      "http://192.0.2.1:4010",
      "https://127.0.0.1:4010",
    ] as const
  ).map((api): [string, unknown, string] => [
    `address ${api}`,
    { [SITE]: { ...site, api } },
    "jira.api",
  ]),
  ["no projects", { [SITE]: { ...site, projects: {} } }, "jira.projects"],
  ...["PROJ", "0", "10001/x", "-1"].map((id): [string, unknown, string] => [
    `project ${id}`,
    { [SITE]: { ...site, projects: { [id]: project } } },
    "jira.projectId",
  ]),
  ...(
    [
      [{ ...project, reviewStatus: "In Review" }, "jira.projects.reviewStatus"],
      [{ repository: REPO }, "jira.projects.inProgressStatus"],
      [{ ...project, inProgressStatus: " " }, "jira.projects.inProgressStatus"],
      [{ ...project, inProgressStatus: 3 }, "jira.projects.inProgressStatus"],
      [{ inProgressStatus: "x" }, "jira.projects.repository"],
      [{ ...project, repository: "sample/none" }, "jira.projects.repository"],
      [
        { ...project, repository: { byLabel: { a: "sample/none" } } },
        "jira.projects.repository",
      ],
      [
        { ...project, repository: { byLabel: {} } },
        "jira.projects.repository.byLabel",
      ],
    ] as const
  ).map(([one, field]): [string, unknown, string] => [
    `project ${JSON.stringify(one)}`,
    { [SITE]: { ...site, projects: { "10001": one } } },
    field,
  ]),
])("%s is refused", (_, jira, field) => {
  expect(() => parse(jira)).toThrow(
    `The publisher settings have an invalid ${field}`,
  );
});

test("a site's token file is no other setting's", () => {
  const another = "another setting names it";
  const at = (tokenFile: string) => ({ [SITE]: { ...site, tokenFile } });
  expect(() => parse({ ...at("/private/jira"), [OTHER_SITE]: site })).toThrow(
    another,
  );
  expect(() => parse(at("/private/../private/token"))).toThrow(another);
  const linear = {
    org: { tokenFile: "/private/linear", teams: { t: { repository: REPO } } },
  };
  expect(() => parse(at("/private/linear"), { linear })).toThrow(another);
  const merge = {
    dashboardOrigin: "https://dashboard.example",
    browserState: "none",
    frontSecretFile: "/private/front",
    tokenFile: "/private/merge",
  };
  for (const file of ["/private/merge", "/private/front"])
    expect(() => parse(at(file), { merge })).toThrow(another);
  expect(parse(at("/private/jira"), { linear, merge }).jira).toBeDefined();
});

/** Settings on disk, with two sites whose token files a test spoils. */
function onDisk() {
  const host = publisherScratch();
  const file = (name: string, text: string) => {
    const path = join(host.root, name);
    writeFileSync(path, text, { mode: 0o600 });
    return path;
  };
  const one = file("jira-1", "example-jira-1\n2026-12-29T15:00:00Z\n");
  const two = file("jira-2", "example-jira-2\n");
  const linear = file("linear", "example-linear\n");
  const merge = file("merge", "example-merge\n");
  const front = file("front", "example-front\n");
  const read = () =>
    readSettings(
      file(
        "publisher.json",
        JSON.stringify({
          ...good,
          tokenFile: host.tokenFile,
          jira: {
            [SITE]: { ...site, tokenFile: one },
            [OTHER_SITE]: { ...site, tokenFile: two },
          },
          linear: {
            org: { tokenFile: linear, teams: { t: { repository: REPO } } },
          },
          merge: {
            dashboardOrigin: "https://dashboard.example",
            browserState: "none",
            frontSecretFile: front,
            tokenFile: merge,
          },
        }),
      ),
    );
  return { host, one, two, linear, merge, front, read };
}

test("a site's token is no other site's, owner's or organization's", async () => {
  const at = onDisk();
  await using host = at.host;
  const distinct = "Each Jira site must use its own";
  expect(at.read).not.toThrow();
  for (const other of [at.two, at.linear, at.merge, at.front, host.tokenFile]) {
    const token = readFileSync(other, "utf8").trim();
    writeFileSync(at.one, `${token}\n2026-12-29T15:00:00Z\n`);
    expect(at.read).toThrow(distinct);
    rmSync(at.one);
    linkSync(other, at.one);
    expect(at.read).toThrow(distinct);
    rmSync(at.one);
    writeFileSync(at.one, "example-jira-1\n", { mode: 0o600 });
  }
  expect(at.read).not.toThrow();
});

test("a site's token file is private, no link, and holds one token", async () => {
  const at = onDisk();
  await using _host = at.host;
  for (const mode of [0o640, 0o604, 0o620]) {
    chmodSync(at.one, mode);
    expect(at.read).toThrow("Only its owner");
  }
  chmodSync(at.one, 0o600);
  expect(at.read).not.toThrow();
  writeFileSync(at.one, "one\ntwo\n");
  expect(at.read).toThrow("does not hold one token");
  rmSync(at.one);
  symlinkSync(at.two, at.one);
  expect(at.read).toThrow("cannot be read");
});

test("a sign-in that took its token away does not stop the host", async () => {
  const at = onDisk();
  await using _host = at.host;
  rmSync(at.one);
  expect(Object.keys(at.read().jira ?? {})).toEqual([SITE, OTHER_SITE]);
  // The remaining site is still compared with everybody else.
  writeFileSync(at.two, readFileSync(at.linear, "utf8"));
  expect(at.read).toThrow("Each Jira site must use its own");
});

test("a token that came after the start is compared before each use", async () => {
  const at = onDisk();
  await using host = at.host;
  rmSync(at.one);
  const settings = at.read();
  const token = tokenUse.ofJira(settings, SITE);
  const write = (text: string) => writeFileSync(at.one, text, { mode: 0o600 });
  expect(token).toThrow("no token file");
  expect(tokenUse.ofJira(settings, OTHER_SITE)()).toBe("example-jira-2");
  for (const other of [at.two, at.linear, at.merge, at.front, host.tokenFile]) {
    write(readFileSync(other, "utf8"));
    expect(token).toThrow("Each Jira site must use its own");
    expect(token.lasts).toThrow("Each Jira site must use its own");
  }
  write("example-renewed\n");
  expect(token()).toBe("example-renewed");
  expect(token.lasts).not.toThrow();
  write(`example-renewed\n${new Date(Date.now() + 5_000).toISOString()}\n`);
  expect(token()).toBe("example-renewed");
  expect(token.lasts).toThrow("ends at");
  write("example-renewed\n2020-01-01T00:00:00Z\n");
  expect(token).toThrow("ends at");
  expect(tokenUse.ofJira(settings, "jira.none")).toThrow("no such Jira site");
});

test("no agent may be shown a site's token file", async () => {
  const at = onDisk();
  await using host = at.host;
  at.read();
  const state = join(host.root, "state");
  const effects = hostEffects(
    {
      state,
      instanceId: "hub",
      publisherFile: join(host.root, "publisher.json"),
      effectsPath: join(host.root, "effects.sqlite"),
      publications: join(host.root, "publications"),
      attempts: join(host.root, "attempts"),
      unpublished: join(host.root, "unpublished"),
      git: "/usr/bin/git",
      gh: "/usr/bin/gh",
      harness: { program: "/usr/bin/true" },
      repositories: {},
      runners: [],
    } as unknown as HostConfig,
    "host",
    { self: () => ({}) } as unknown as HostHub,
    { now: () => 0, sleep: async () => undefined },
    () => undefined,
  );
  expect(effects.mergePrivatePaths).toEqual(
    expect.arrayContaining([at.one, at.two, at.linear]),
  );
});

test("settings without a Jira site are the object they were", () => {
  const read = parseSettings(JSON.stringify(good));
  expect(read).toStrictEqual({
    approval: true,
    repositories: [REPO, DOCS],
    resolveThreads: [],
    tokenFiles: { sample: "/private/token" },
    committer: { name: "Jig", email: "jig@example.test" },
    forge: { api: "https://api.github.com", git: "https://github.com" },
  });
});

test("a Jira issue is refused as before, and one port reaches the claim", () => {
  const work = `issue:${SITE}:10001:20001`;
  const words = "Unsupported source: this host has no tracker of kind jira";
  expect(unsupportedSource(work)).toBe(words);
  expect(() => trackerKind(work)).toThrow(words);
  const root = join(import.meta.dir, "../../packages/dispatcher/src");
  const sources = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .map((name) => [name, readFileSync(join(root, name), "utf8")] as const);
  const usersOf = (file: string) =>
    sources
      .filter(([, text]) => text.includes(`/${file}.ts"`))
      .map(([name]) => name)
      .toSorted();
  // Whatever can ask or write to Jira is used by the claim, its undo and the
  // port that a host has only with settings for a site.
  const claim = ["host/jira-claim-undo.ts", "host/jira-claim.ts"];
  const port = "host/jira-port.ts";
  const look = "publisher/jira-claim-look.ts";
  expect(usersOf("jira-port")).toEqual(["host/publication.ts"]);
  expect(usersOf("jira-claim-undo")).toEqual([port]);
  expect(usersOf("jira-claim-wait")).toEqual(claim);
  expect(usersOf("jira-claim-look")).toEqual([...claim, port]);
  expect(usersOf("jira-claim-history")).toEqual([...claim, port, look]);
  expect(usersOf("jira")).toEqual([
    ...claim,
    port,
    "publisher/description-notice.ts",
    look,
  ]);
  expect(usersOf("jira-rest")).toEqual([...claim, "publisher/jira.ts"]);
});
