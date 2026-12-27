// Scope: what the installed Hub's `renew-tokens` and `consent-jira` hand to the
// reader of a Jira token, and where they write: every new token passes the
// checks of the consent, one that does not is never handed on and the earlier
// one is taken away, and a path that others can change is not written to.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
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
  ["belongs to another account", { accountId: "another" }, "another account"],
  ["names no scope", { tokenAnswer: { scope: undefined } }, "scopes"],
  [
    "names other scopes beside an access token that cannot be used",
    { tokenAnswer: { scope: "write:jira-work", access_token: undefined } },
    "scopes",
  ],
  [
    "names no scope and has no access token that can be used",
    { tokenAnswer: { scope: undefined, expires_in: undefined } },
    "scopes",
  ],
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

test("a redirect is not followed, so no secret and no token goes elsewhere", async () => {
  const reached: string[] = [];
  await using elsewhere = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      reached.push(request.url);
      return new Response("{}");
    },
  });
  await signIn();
  hub.pass(LIFE_MS / 2);
  for (const status of [302, 307]) {
    const headers = { Location: elsewhere.url.href };
    const away = new Response("", { status, headers });
    for (const place of ["refuses", "readRefuses"] as const) {
      jira[place] = away;
      expectSpawnExit(await hub.renew(), 1);
      jira[place] = undefined;
      hub.pass(MINUTE_MS);
    }
  }
  expect(jira.sent.length).toBeGreaterThan(4);
  expect(reached).toEqual([]);
}, 60_000);

test("the token goes to the account that `reader` names", async () => {
  const reader = 65_533;
  hub.configure({ reader });
  const ran = await hub.consent();
  // Only root may give a file away. Any other account shows that it was tried.
  if (process.getuid?.() === 0) {
    expectSpawnExit(ran, 0);
    expect(statSync(hub.tokenFile).uid).toBe(reader);
  } else {
    expectSpawnExit(ran, 1);
    expect(ran.stderr).toContain("EPERM");
  }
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
    if (minute === 0) expect(renewals).toBe(1);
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

test("a folder that is a link, or that others may change, is refused before anything is sent", async () => {
  await signIn();
  hub.pass(LIFE_MS / 2);
  const before = hub.token();
  async function expectRefused(words: string) {
    const ran = await hub.renew();
    expectSpawnExit(ran, 1);
    expect(ran.stderr).toContain(`${words} must be a directory of root`);
    const asked = await hub.consent();
    expectSpawnExit(asked, 1);
    expect(asked.asked).toBeUndefined();
    expect(jira.sent).toEqual([]);
    expect(hub.token()).toBe(before);
  }
  for (const at of [hub.folder, hub.signIns, hub.root])
    for (const mode of [0o775, 0o757]) {
      chmodSync(at, mode);
      await expectRefused(at);
      chmodSync(at, 0o711);
    }
  // Not even one whose entries only their owners move.
  chmodSync(hub.signIns, 0o1777);
  await expectRefused(hub.signIns);
  chmodSync(hub.signIns, 0o711);
  for (const at of [hub.folder, hub.signIns]) {
    renameSync(at, `${at}-moved`);
    symlinkSync(`${at}-moved`, at);
    await expectRefused(at);
    rmSync(at);
    await expect(hub.renew()).resolves.toMatchObject({ exitCode: 1 });
    renameSync(`${at}-moved`, at);
  }
  expectSpawnExit(await hub.renew(), 0);
}, 60_000);

test("the GitHub renewal writes nothing among the Jira sign-ins", async () => {
  await signIn();
  const link = join(hub.root, "link");
  symlinkSync(hub.folder, link);
  const before = hub.token();
  for (const file of [
    hub.tokenFile,
    join(link, "token"),
    join(hub.signIns, "github"),
  ]) {
    writeFileSync(
      hub.config,
      JSON.stringify({
        appId: "1",
        installationId: "2",
        tokens: [
          { file, repositories: ["sample"], permissions: { contents: "read" } },
        ],
      }),
    );
    const ran = await hub.renew();
    expectSpawnExit(ran, 1);
    expect(ran.stderr).toBe("invalid-configuration\n");
  }
  expect(hub.token()).toBe(before);
}, 60_000);

test("the two apps of one site keep apart on one machine", async () => {
  await signIn();
  const read = hub.token();
  const write = jiraSignIn(cwd, jira, server.url.href, "write", hub.root);
  expectSpawnExit(await write.consent({ args: ["--account", HUB_ACCOUNT] }), 0);
  expect(hub.token()).toBe(read);
  expect(write.token()).not.toBe(read);
  expect([hub.record().app, write.record().app]).toEqual(["read", "write"]);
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
