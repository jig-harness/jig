// Scope: a Hub that reads a Jira site with the token that a sign-in on its
// machine keeps. The site's refusal of the token and a sign-in that needs a
// person are two things: neither one's good news ends the other's alarm.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { JIRA_SIGN_IN_PER_HOUR } from "../../packages/hub/src/program/jira-standing.ts";
import { trackerCredentials } from "../../packages/hub/src/program/tracker-credentials.ts";
import { ingestTokenAlarms } from "../../packages/hub/src/push/token-alarms.ts";
import { buildPackage } from "./build-package.ts";
import {
  JIRA_PARTITION,
  JIRA_TOKEN,
  jiraIssue,
  openJiraHub,
  PROJECT_ID,
} from "./hub-jira-fixture.ts";
import { openLinearHub, REPO, REPO_ID } from "./hub-linear-fixture.ts";
import { prepareProtocol } from "./hub-server-install.ts";
import { atlassian, jiraSignIn, LIFE_MS } from "./jira-sign-in-fixture.ts";

setDefaultTimeout(60_000);

const ROOT = join(import.meta.dir, "../..");
const MINUTE_MS = 60_000;
type World = Awaited<ReturnType<typeof openJiraHub>>;

let cwd = "";
beforeAll(async () => {
  cwd = mkdtempSync(join(tmpdir(), "jig-jira-sign-in-source-"));
  await prepareProtocol();
  await buildPackage(ROOT, "packages/hub", join(cwd, "hub"));
}, 60_000);
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

const jiraCards = ({ intake }: World) =>
  (intake.sourceHealth([REPO_ID]).sourceReads ?? [])
    .filter(({ source }) => source === "jira")
    .map(({ name, state }) => [name, state]);

/** The alarms that Web Push would keep now, by the credential they are for. */
function alarms({ intake, parsed, clock }: World) {
  let raised: readonly (readonly [string, boolean])[] = [];
  ingestTokenAlarms({
    sources: parsed,
    refusals: intake.credentialRefusals,
    commit(states) {
      raised = states.map(({ ownerId, alarmed }) => [ownerId, alarmed]);
    },
    subs: [],
    viewerOf: () => undefined,
    ownerRepos: new Map(),
    nowMs: clock.wallMs(),
  });
  return Object.fromEntries(
    raised.filter(([ownerId]) => ownerId.startsWith("tracker:jira")),
  );
}

const readOne = ({ intake }: World) =>
  intake.issues?.jira?.startOf?.(
    PROJECT_ID,
    "20001",
    AbortSignal.timeout(5_000),
  );

test("a sign-in that is well does not end the alarm for a token that Jira refuses", async () => {
  await using world = await openJiraHub();
  const { jira, clock, intake } = world;
  jira.put(jiraIssue(1, clock.wallMs() - MINUTE_MS));
  jira.state.token = "another-token";
  await readOne(world);
  expect(jiraCards(world)).toEqual([[REPO, "refused"]]);
  // The renewal says so once a minute.
  intake.jiraStanding.tell({ needsPerson: false });
  expect(jiraCards(world)).toEqual([[REPO, "refused"]]);
  expect(alarms(world)).toMatchObject({ "tracker:jira": true });
  jira.state.token = JIRA_TOKEN;
  await readOne(world);
  expect(alarms(world)).toMatchObject({ "tracker:jira": false });
});

test("a token that Jira still takes does not end the alarm for a sign-in that needs a person", async () => {
  await using world = await openJiraHub();
  const { jira, clock, intake } = world;
  jira.put(jiraIssue(1, clock.wallMs() - MINUTE_MS));
  intake.jiraStanding.tell({ needsPerson: true });
  await readOne(world);
  expect(jiraCards(world)).toContainEqual(["sign-in", "refused"]);
  // Whoever sees no repository hears of no sign-in either.
  expect(intake.sourceHealth([]).sourceReads).toBeUndefined();
  // The reads themselves work: nobody is told to replace their key.
  expect(jiraCards(world)).not.toContainEqual([REPO, "refused"]);
  expect(alarms(world)).toEqual({
    "tracker:jira": false,
    "tracker:jira-sign-in": true,
  });
  intake.jiraStanding.tell({ needsPerson: false });
  expect(alarms(world)).toEqual({
    "tracker:jira": false,
    "tracker:jira-sign-in": false,
  });
});

test("a Hub that reads no Jira site counts no request of a sign-in, and still tells of one", async () => {
  const env = await openLinearHub();
  try {
    const { intake } = env;
    // More than the hour of a Hub with a site grants.
    for (let asked = 0; asked <= JIRA_SIGN_IN_PER_HOUR; asked += 1)
      expect(await intake.jiraStanding.request()).toEqual({});
    expect(env.defects).toEqual([]);
    intake.jiraStanding.tell({ needsPerson: true });
    expect(intake.sourceHealth([REPO_ID]).sourceReads).toContainEqual(
      expect.objectContaining({ name: "sign-in", state: "refused" }),
    );
  } finally {
    await env.close();
  }
});

test("each alarm has a name of its own", async () => {
  await using world = await openJiraHub();
  const ids = trackerCredentials(world.parsed).map(({ alarmId }) => alarmId);
  expect(new Set(ids).size).toBe(ids.length);
});

test("the Hub reads Jira with the token of the sign-in, and with the next one after a renewal", async () => {
  const site = atlassian();
  await using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => site.answer(request),
  });
  const signIn = jiraSignIn(cwd, site, server.url.href);
  expectSpawnExit(await signIn.consent(), 0);
  await using world = await openJiraHub({ tokenFile: signIn.tokenFile });
  const { jira, clock, hub, intake } = world;
  jira.put(jiraIssue(1, clock.wallMs() - MINUTE_MS));
  jira.state.token = signIn.token();
  await using _running = intake.start();
  await world.pass(
    () =>
      hub.hub.linearListingProgress(JIRA_PARTITION, PROJECT_ID).changes
        ?.cursor === null,
    6 * MINUTE_MS,
  );
  expect(intake.issues?.jira?.isReadable?.()).toBe(true);

  const before = signIn.token();
  signIn.pass(LIFE_MS / 2);
  expectSpawnExit(await signIn.renew(), 0);
  expect(signIn.token()).not.toBe(before);
  jira.state.token = signIn.token();
  const asked = jira.requests.length;
  // The site counts as readable again once a search was answered.
  await world.pass(
    () => intake.issues?.jira?.isReadable?.() === true,
    6 * MINUTE_MS,
  );
  const sent = jira.requests.slice(asked).map((one) => one.authorization);
  expect(new Set(sent)).toEqual(new Set([`Bearer ${signIn.token()}`]));

  // Neither the Hub's databases nor what it says holds any of it.
  expect(jira.faults).toEqual([]);
  expect(JSON.stringify(intake.sourceHealth([REPO_ID]))).not.toContain(
    "planted-",
  );
  const { directory } = world.scratch;
  const stored = readdirSync(directory, {
    recursive: true,
    withFileTypes: true,
  })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
  expect(stored.length).toBeGreaterThan(0);
  expect(
    stored.filter((file) => readFileSync(file).includes("planted-")),
  ).toEqual([]);

  // The sign-in is refused: the token goes, and the Hub sends nothing more.
  signIn.pass(LIFE_MS / 2);
  site.isAdministrator = true;
  expectSpawnExit(await signIn.renew(), 1);
  const last = jira.requests.length;
  await readOne(world);
  expect(jira.requests.length).toBe(last);
  expect(intake.issues?.jira?.isReadable?.()).toBe(false);
});
