// Scope: the installed `bind-source` command for a Linear team whose issues go
// to several repositories by label, with its binding in a registry: a person
// confirms each repository with a command of its own, and `list` and `check`
// show which are confirmed.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  buildInstalledHub,
  DEFAULT_TEAM_STATES,
  OTHER_REPO_ID,
  OTHER_REPO_NAME,
  REPO_ID,
  REPO_NAME,
  runBindSourceCli,
  type StandInWorld,
  startStandInWorld,
  TEAM_ENG_ID,
  TEAM_ENG_KEY,
  type TestWorkspaceFiles,
  writeTestWorkspace,
} from "./hub-linear-bind-source-fixture.ts";

const FIRST = "repo:sample";
const SECOND = "repo:other";
const labelled = { byLabel: { [FIRST]: REPO_ID, [SECOND]: OTHER_REPO_ID } };
const published = {
  byLabel: { [FIRST]: REPO_NAME, [SECOND]: OTHER_REPO_NAME },
};

let hub: Awaited<ReturnType<typeof buildInstalledHub>>;
let world: StandInWorld;
let files: TestWorkspaceFiles;

beforeAll(async () => {
  hub = await buildInstalledHub();
}, 60_000);
afterAll(() => hub?.cleanup());
afterEach(async () => {
  files.cleanup();
  expect(world.linear.defects).toEqual([]);
  expect(world.linear.mutations).toBe(0);
  expect(world.registry.fake.defects).toEqual([]);
  await world[Symbol.asyncDispose]();
});

/** One command, and what it printed as JSON. */
async function command(args: readonly string[], code = 0) {
  const ended = await runBindSourceCli(hub.main, world.url, [
    files.hubConfig,
    ...args,
    "--json",
  ]);
  expectSpawnExit(ended, code);
  return code === 0 ? JSON.parse(ended.stdout) : ended.stderr;
}
const bind = (repository: string, ...more: string[]) =>
  command([
    "bind",
    TEAM_ENG_KEY,
    repository,
    "--publisher",
    files.publisherConfig,
    "--registry-token",
    files.registryWriteTokenFile,
    ...more,
  ]);

test("each repository of a team is confirmed by its own command, and only then offered in", async () => {
  world = startStandInWorld({ emptyTracker: true });
  files = writeTestWorkspace(world, {
    teamRepositories: { [TEAM_ENG_ID]: labelled },
    publisherRepos: [REPO_NAME, OTHER_REPO_NAME],
    publisherTeam: { repository: published },
  });
  const [, todo] = DEFAULT_TEAM_STATES;
  if (!todo) throw new Error("missing Todo");
  world.linear.issues = [[FIRST], [SECOND], [], [FIRST, SECOND]].map(
    (labels, at) => ({
      id: `iss-${at + 1}`,
      teamId: TEAM_ENG_ID,
      identifier: `ENG-${at + 1}`,
      title: "Sample issue",
      state: todo,
      assignee: null,
      labels: ["ready-for-hub", ...labels],
    }),
  );
  const check = () =>
    command(["check", TEAM_ENG_KEY, "--publisher", files.publisherConfig]);
  const matches = (report: { linearMatches: { identifier: string }[] }) =>
    report.linearMatches.map(({ identifier }) => identifier).sort();
  const listed = async () => (await command(["list"])).linear[0];
  const row = (name: string, repositoryId: string, confirmed: boolean) => ({
    name,
    repositoryId,
    confirmed,
  });

  expect(await bind(REPO_NAME, "--drained")).toMatchObject({
    action: "activate",
    after: { authorityGeneration: 1 },
  });
  expect(await listed()).toMatchObject({
    drift: null,
    repositories: [
      row(REPO_NAME, REPO_ID, true),
      row(OTHER_REPO_NAME, OTHER_REPO_ID, false),
    ],
  });
  const before = await check();
  expect(matches(before)).toEqual(["ENG-1"]);
  const reasons = Object.fromEntries(
    before.linearExclusions.map(
      (issue: { identifier: string; reasons: { detail: string }[] }) => [
        issue.identifier,
        issue.reasons.map(({ detail }) => detail).join(),
      ],
    ),
  );
  expect(reasons["ENG-2"]).toContain("repository-unconfirmed");
  expect(reasons["ENG-3"]).toContain("repository-unlabelled");
  expect(reasons["ENG-4"]).toContain("several-repositories");

  const head = world.registry.repository.refs.get("refs/heads/main");
  expect(await bind(OTHER_REPO_NAME, "--dry-run")).toMatchObject({
    action: "confirm",
  });
  expect(world.registry.repository.refs.get("refs/heads/main")).toBe(head);

  expect(await bind(OTHER_REPO_NAME, "--drained")).toMatchObject({
    action: "confirm",
    after: { authorityGeneration: 2 },
  });
  expect(await bind(OTHER_REPO_NAME, "--drained")).toMatchObject({
    action: "unchanged",
  });
  expect(await listed()).toMatchObject({
    authorityGeneration: 2,
    drift: null,
    repositories: [
      row(REPO_NAME, REPO_ID, true),
      row(OTHER_REPO_NAME, OTHER_REPO_ID, true),
    ],
  });
  const after = await check();
  expect(matches(after)).toEqual(["ENG-1", "ENG-2"]);
  expect(after.repositories).toMatchObject([
    { name: REPO_NAME, confirmed: true },
    { name: OTHER_REPO_NAME, confirmed: true },
  ]);
});

test("a publisher that does not serve one of the repositories is named", async () => {
  world = startStandInWorld({ emptyTracker: true });
  files = writeTestWorkspace(world, {
    teamRepositories: { [TEAM_ENG_ID]: labelled },
    publisherRepos: [REPO_NAME, OTHER_REPO_NAME],
    publisherTeam: { repository: REPO_NAME },
  });
  const refused = await command(
    ["check", TEAM_ENG_KEY, "--publisher", files.publisherConfig],
    1,
  );
  expect(refused).toContain(`not "${OTHER_REPO_NAME}"`);
});

test.each([
  { default: REPO_NAME, byLabel: {} },
  { ...published, others: REPO_NAME },
  { byLabel: { ...published.byLabel, "": REPO_NAME } },
  { byLabel: { [FIRST]: 7 } },
])(
  "a mapping that the host would not start with is no checked publisher: %j",
  async (repository) => {
    world = startStandInWorld({ emptyTracker: true });
    files = writeTestWorkspace(world, {
      teamRepositories: { [TEAM_ENG_ID]: labelled },
      publisherRepos: [REPO_NAME, OTHER_REPO_NAME],
      publisherTeam: { repository },
    });
    expect(
      await command(
        ["check", TEAM_ENG_KEY, "--publisher", files.publisherConfig],
        1,
      ),
    ).toContain(`teams.${TEAM_ENG_ID}.repository`);
  },
);

test("a label that names a repository the publisher does not list is no checked publisher", async () => {
  world = startStandInWorld({ emptyTracker: true });
  files = writeTestWorkspace(world, {
    teamRepositories: { [TEAM_ENG_ID]: labelled },
    publisherRepos: [REPO_NAME, OTHER_REPO_NAME],
    publisherTeam: {
      repository: {
        byLabel: { ...published.byLabel, "repo:third": "example-owner/third" },
      },
    },
  });
  expect(
    await command(
      ["check", TEAM_ENG_KEY, "--publisher", files.publisherConfig],
      1,
    ),
  ).toContain('Add "example-owner/third" to repositories in publisher.json.');
});
