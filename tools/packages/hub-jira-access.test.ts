// Scope: what the installed Hub's `renew-tokens` and `consent-jira` hand to the
// reader of a Jira token, and where they write: every new token passes the
// checks of the consent, one that does not is never handed on and the earlier
// one is taken away, and a path that others can change is not written to.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { buildPackage } from "./build-package.ts";
import { prepareProtocol } from "./hub-server-install.ts";
import {
  type App,
  type Atlassian,
  atlassian,
  CALLBACK,
  HUB_ACCOUNT,
  type JiraSignIn,
  jiraSignIn,
  LIFE_MS,
  SITE,
} from "./jira-sign-in-fixture.ts";

const ROOT = join(import.meta.dir, "../..");
const MINUTE_MS = 60_000;

let cwd = "";
let server: ReturnType<typeof Bun.serve>;
let jira: Atlassian;
let hub: JiraSignIn;

beforeAll(async () => {
  cwd = mkdtempSync(join(tmpdir(), "jig-jira-access-"));
  await prepareProtocol();
  await buildPackage(ROOT, "packages/hub", join(cwd, "hub"));
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => jira.answer(request),
  });
}, 60_000);
afterAll(async () => {
  await server?.stop(true);
  rmSync(cwd, { recursive: true, force: true });
});
beforeEach(() => {
  jira = atlassian();
  hub = jiraSignIn(cwd, jira, server.url.href);
});

async function signIn(app: App = "read") {
  hub = jiraSignIn(cwd, jira, server.url.href, app);
  const args = app === "write" ? ["--account", HUB_ACCOUNT] : [];
  expectSpawnExit(await hub.consent({ args }), 0);
  jira.sent.length = 0;
}

/** The next renewal is due, and hands the reader a new token that works. */
async function expectRenews() {
  hub.pass(61 * MINUTE_MS);
  const ran = await hub.renew();
  expectSpawnExit(ran, 0);
  expect(jira.isLive(hub.token())).toBe(true);
  expect(hub.status().state).toBe("signed-in");
}

/** This run handed nothing on, took the reader's token away and says why. */
async function expectTakenAway(words: string) {
  const ran = await hub.renew();
  expect([words, ran.exitCode, hub.hasToken()]).toEqual([words, 1, false]);
  expect(ran.stderr).toContain(words);
  expect(hub.leaked(ran.stdout + ran.stderr)).toEqual([]);
  expect(hub.status()).toMatchObject({
    state: "refused",
    reason: expect.stringContaining(words),
  });
}

const site = (changed: object = {}) => ({
  id: SITE,
  url: "https://example.atlassian.net",
  scopes: ["read:jira-work", "read:jira-user"],
  ...changed,
});

for (const [name, change, words] of [
  ["reaches another project", { projects: ["ABC", "SECRET"] }, "SECRET"],
  ["does not reach a served project", { projects: [] }, "ABC"],
  ["administers the site", { isAdministrator: true }, "administers"],
  [
    "reaches a second site",
    { resources: [site(), site({ id: SITE.replace("1", "9") })] },
    "exactly the configured site",
  ],
  [
    "may do more on the site",
    { resources: [site({ scopes: ["read:jira-work", "write:jira-work"] })] },
    "scopes",
  ],
  ["names no scope", { tokenAnswer: { scope: undefined } }, "scopes"],
] satisfies [string, Partial<Atlassian>, string][])
  test(`a renewed token that ${name} is not handed on`, async () => {
    await signIn();
    const usual = { ...jira };
    Object.assign(jira, change);
    hub.pass(LIFE_MS / 2);
    await expectTakenAway(words);
    // The sign-in was kept, and goes on once the account is right again.
    Object.assign(jira, { ...usual, offsetMs: jira.offsetMs });
    await expectRenews();
  }, 60_000);

test("a consent whose answer names no scope is refused", async () => {
  jira.tokenAnswer = { scope: undefined };
  const ran = await hub.consent();
  expectSpawnExit(ran, 1);
  expect(ran.stderr).toContain("scopes");
  expect(hub.hasToken()).toBe(false);
}, 60_000);

test("a write account that may delete or administer is refused, at the consent and later", async () => {
  const rights = [
    "ADMINISTER_PROJECTS",
    "DELETE_ISSUES",
    "DELETE_ALL_COMMENTS",
    "DELETE_ALL_ATTACHMENTS",
    "DELETE_ALL_WORKLOGS",
  ];
  hub = jiraSignIn(cwd, jira, server.url.href, "write");
  for (const right of rights) {
    jira.permissions = [right];
    const ran = await hub.consent({ args: ["--account", HUB_ACCOUNT] });
    expect([right, ran.exitCode, hub.hasToken()]).toEqual([right, 1, false]);
    expect(ran.stderr).toContain(right);
  }
  jira.permissions = [];
  await signIn("write");
  hub.pass(LIFE_MS / 2);
  jira.permissions = ["DELETE_ISSUES"];
  await expectTakenAway("DELETE_ISSUES");
  jira.permissions = [];
  await expectRenews();
}, 60_000);

test("another list of served projects needs a new consent", async () => {
  await signIn();
  const words = "served projects have changed";
  hub.configure({ projects: ["ABC", "XYZ"] });
  await expectTakenAway(words);
  await expectTakenAway(words);
  expect(jira.sent).toEqual([]);
  // The same list in another order is the same list.
  jira.projects = ["ABC", "XYZ"];
  expectSpawnExit(await hub.consent(), 0);
  hub.configure({ projects: ["XYZ", "ABC"] });
  await expectRenews();
}, 60_000);

test("a check that Jira does not answer leaves the token that passed", async () => {
  await signIn();
  hub.pass(LIFE_MS / 2);
  const before = hub.token();
  for (const status of [429, 503]) {
    jira.readRefuses = new Response("a-private-detail", { status });
    const ran = await hub.renew();
    expectSpawnExit(ran, 1);
    expect(ran.stderr).not.toContain("a-private-detail");
    expect(hub.token()).toBe(before);
    expect(hub.status().state).toBe("waiting");
    hub.pass(4 * MINUTE_MS);
  }
  jira.readRefuses = undefined;
  expectSpawnExit(await hub.renew(), 0);
  expect(hub.token()).not.toBe(before);
  expect(jira.isLive(hub.token())).toBe(true);
}, 60_000);

test("a refused consent takes the token away and is asked less and less often", async () => {
  await signIn();
  hub.pass(LIFE_MS / 2);
  jira.refuses = Response.json({ error: "access_denied" }, { status: 401 });
  await expectTakenAway("Atlassian answered 401");
  const tries: number[] = [0];
  for (let minute = 1; minute <= 130; minute += 1) {
    hub.pass(MINUTE_MS);
    // Only the minutes around a try are run: the rest differ in nothing.
    if (![1, 2, 3, 6, 7, 14, 15, 30, 31, 62, 63, 122, 123].includes(minute))
      continue;
    const before = jira.sent.length;
    await hub.renew();
    if (jira.sent.length > before) tries.push(minute);
  }
  expect(tries).toEqual([0, 1, 3, 7, 15, 31, 63, 123]);
  jira.refuses = undefined;
  await expectRenews();
}, 60_000);

test("an outage after a refusal does not end the refusal", async () => {
  await signIn();
  hub.pass(LIFE_MS / 2);
  jira.isAdministrator = true;
  await expectTakenAway("administers");
  jira.isAdministrator = false;
  hub.pass(MINUTE_MS);
  jira.refuses = new Response("", { status: 503 });
  const ran = await hub.renew();
  expectSpawnExit(ran, 1);
  expect(ran.stderr).toContain("503");
  expect(hub.status()).toMatchObject({
    state: "refused",
    reason: expect.stringContaining("administers"),
  });
  jira.refuses = undefined;
  await expectRenews();
}, 60_000);

test("a lost answer is still repeated in time after refusals", async () => {
  await signIn();
  hub.pass(LIFE_MS / 2);
  jira.refuses = Response.json({ error: "access_denied" }, { status: 401 });
  for (const minutes of [1, 2, 4, 8, 16]) {
    await hub.renew();
    hub.pass(minutes * MINUTE_MS);
  }
  jira.refuses = undefined;
  expectSpawnExit(await hub.renew({ JIG_TEST_LOST_ANSWERS: "2" }), 1);
  // Atlassian takes the used refresh token for ten minutes.
  hub.pass(MINUTE_MS);
  jira.refuses = Response.json({ error: "access_denied" }, { status: 401 });
  await hub.renew();
  jira.refuses = undefined;
  hub.pass(3 * MINUTE_MS);
  expectSpawnExit(await hub.renew(), 0);
  expect(jira.isLive(hub.token())).toBe(true);
}, 60_000);

test("a reader that loses its token again and again waits longer each time", async () => {
  await signIn();
  let renewals = 0;
  for (let minute = 0; minute < 29; minute += 1) {
    rmSync(hub.tokenFile, { force: true });
    const before = jira.tokenRequests().length;
    await hub.renew();
    renewals += jira.tokenRequests().length - before;
    hub.pass(MINUTE_MS);
  }
  // At once, then after 1, 2, 4 and 8 minutes. The next one is regular.
  expect(renewals).toBe(5);
  await expectRenews();
}, 60_000);

test("an ended consent takes the token away at once", async () => {
  await signIn();
  hub.pass(LIFE_MS / 2);
  jira.revoke();
  expectSpawnExit(await hub.renew(), 1);
  expect(hub.hasToken()).toBe(false);
  expect(hub.status().state).toBe("ended");
  // Whatever puts the old token back, the next run takes it away again.
  writeFileSync(hub.tokenFile, "old\n2999-01-01T00:00:00Z\n");
  expectSpawnExit(await hub.renew(), 0);
  expect(hub.hasToken()).toBe(false);
}, 60_000);

/** The token's directory lies below one that others may write. */
function belowShared() {
  const outer = join(hub.root, "outer");
  mkdirSync(join(outer, "reader"), { recursive: true, mode: 0o700 });
  hub.configure({ tokenFile: join(outer, "reader", "jira") });
  return outer;
}

test("a token file below a directory that others may change is refused before anything is sent", async () => {
  await signIn();
  const outer = belowShared();
  chmodSync(outer, 0o777);
  hub.pass(LIFE_MS / 2);
  const ran = await hub.renew();
  expectSpawnExit(ran, 1);
  expect(ran.stderr).toContain("may change the way to");
  const asked = await hub.consent();
  expectSpawnExit(asked, 1);
  expect(asked.asked).toBeUndefined();
  expect(jira.sent).toEqual([]);

  // Neither is one that a link leads to, wherever the link lies.
  chmodSync(outer, 0o755);
  const link = join(hub.root, "link");
  symlinkSync(outer, link);
  hub.configure({ tokenFile: join(link, "reader", "jira") });
  const linked = await hub.renew();
  expectSpawnExit(linked, 1);
  expect(linked.stderr).toContain("without links");
  expect(jira.sent).toEqual([]);
}, 60_000);

test("a directory that is exchanged during a renewal leads no write elsewhere", async () => {
  await signIn();
  const outer = belowShared();
  chmodSync(outer, 0o755);
  // Somebody else's file, under the same name.
  const other = join(hub.root, "other");
  mkdirSync(join(other, "reader"), { recursive: true });
  const target = join(other, "reader", "jira");
  writeFileSync(target, "precious");
  hub.pass(LIFE_MS / 2);
  jira.arrived = async () => {
    renameSync(outer, `${outer}-gone`);
    symlinkSync(other, outer);
  };
  expectSpawnExit(await hub.renew(), 1);
  expect(readFileSync(target, "utf8")).toBe("precious");
}, 60_000);

test("two sign-ins never share a token file", async () => {
  await signIn();
  const { tokenFile } = hub;
  const first = readFileSync(tokenFile, "utf8");
  const write = jiraSignIn(cwd, jira, server.url.href, "write");
  write.configure({ tokenFile });
  const ran = await write.consent({ args: ["--account", HUB_ACCOUNT] });
  expectSpawnExit(ran, 1);
  expect(ran.stderr).toContain("another sign-in");
  expect(jira.sent).toEqual([]);
  // One that had its own file, and was then given the other's.
  write.configure();
  expectSpawnExit(await write.consent({ args: ["--account", HUB_ACCOUNT] }), 0);
  jira.sent.length = 0;
  write.configure({ tokenFile });
  const renewed = await write.renew();
  expectSpawnExit(renewed, 1);
  expect(renewed.stderr).toContain("another sign-in");
  expect(jira.sent).toEqual([]);
  expect(readFileSync(tokenFile, "utf8")).toBe(first);
  await expectRenews();
}, 60_000);

test("a code that another address asked for is worth nothing to this command", async () => {
  const ran = await hub.consent({
    paste: (state) =>
      `${CALLBACK}?state=${state}&code=${jira.agree("read", HUB_ACCOUNT, "x".repeat(43))}`,
  });
  expectSpawnExit(ran, 1);
  expect(ran.asked?.searchParams.get("code_challenge")).toMatch(/^[\w-]{43}$/);
  expect(ran.asked?.searchParams.get("code_challenge_method")).toBe("S256");
  expect(hub.hasToken()).toBe(false);
  // The proof is in neither the address nor the output.
  const verifier = String(jira.tokenRequests()[0]?.body?.code_verifier);
  expect(verifier).toMatch(/^[\w-]{43}$/);
  expect(ran.stdout + ran.stderr).not.toContain(verifier);
}, 60_000);
