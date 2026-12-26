// Scope: `consent-jira` of the installed Hub: which address an operator may
// paste, what is checked before anything is kept, and that a refused consent
// changes nothing.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { buildPackage } from "./build-package.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { prepareProtocol } from "./hub-server-install.ts";
import {
  type Atlassian,
  atlassian,
  CALLBACK,
  HUB_ACCOUNT,
  type JiraSignIn,
  jiraSignIn,
  SITE,
} from "./jira-sign-in-fixture.ts";

const ROOT = join(import.meta.dir, "../..");
const OTHER_ACCOUNT = "5b10a2844c20165700ede99z";
const MINUTE_MS = 60_000;

let cwd = "";
let server: ReturnType<typeof Bun.serve>;
let jira: Atlassian;
let hub: JiraSignIn;

beforeAll(async () => {
  cwd = mkdtempSync(join(tmpdir(), "jig-jira-consent-"));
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

type Ran = Awaited<ReturnType<JiraSignIn["consent"]>>;

/** Refused in these words, with no secret in them. */
function expectRefused(ran: Ran, words: string) {
  expectSpawnExit(ran, 1);
  expect(ran.stderr).toContain(words);
  expect(hub.leaked(ran.stdout + ran.stderr)).toEqual([]);
}

function expectNothingKept() {
  expect(existsSync(hub.signInFile)).toBe(false);
  expect(existsSync(hub.tokenFile)).toBe(false);
  for (const name of readdirSync(hub.signInDirectory))
    expect(["client-secret", "sign-in.json.lock"]).toContain(name);
}

test("the pasted address signs the Hub in, and the address asks for no more than it needs", async () => {
  const ran = await hub.consent();
  expectSpawnExit(ran, 0);
  expect(hub.leaked(ran.stdout + ran.stderr)).toEqual([]);
  const { state, code_challenge, ...asked } = Object.fromEntries(
    ran.asked?.searchParams ?? [],
  );
  expect(ran.asked?.origin).toBe("https://auth.atlassian.com");
  expect(ran.asked?.pathname).toBe("/authorize");
  expect(state).toMatch(/^[\w-]{43}$/);
  expect(code_challenge).toMatch(/^[\w-]{43}$/);
  expect(asked).toEqual({
    audience: "api.atlassian.com",
    client_id: "read-client",
    scope: "read:jira-work read:jira-user offline_access",
    redirect_uri: CALLBACK,
    response_type: "code",
    prompt: "consent",
    selectedIds: SITE,
    code_challenge_method: "S256",
  });
  expect(ran.asked?.search).toContain("jira-work%20read");
  // The operator sees whom to confirm, without control characters of a name.
  expect(ran.stdout).toContain(`Jig [31mHub (${HUB_ACCOUNT})`);
  expect(hub.record()).toMatchObject({
    app: "read",
    cloudId: SITE,
    accountId: HUB_ACCOUNT,
  });
  expect(jira.isLive(hub.token())).toBe(true);
  expect(hub.status().state).toBe("signed-in");
  // Only the token request writes, and only it carries the secret.
  expect(jira.tokenRequests()).toHaveLength(1);
}, 60_000);

test("a state that is unknown, used or older than ten minutes is refused, and nothing is sent", async () => {
  let used = "";
  expectSpawnExit(
    await hub.consent({
      paste: (state) => {
        used = `${CALLBACK}?state=${state}&code=${jira.agree("read")}`;
        return used;
      },
    }),
    0,
  );
  const kept = readFileSync(hub.signInFile, "utf8");
  jira.sent.length = 0;
  const code = jira.agree("read");
  const refused = "This address is not the answer to this command";
  for (const paste of [
    () => used,
    () => `${CALLBACK}?state=${"A".repeat(43)}&code=${code}`,
    () => `${CALLBACK}?code=${code}`,
    (state: string) => `${CALLBACK}?state=${state}&state=${state}&code=${code}`,
    (state: string) => `${CALLBACK}?state=${state}&code=${code}&code=x`,
    (state: string) => `${CALLBACK}?state=${state}`,
    (state: string) =>
      `https://other.example.com/sources/jira/callback?state=${state}&code=${code}`,
    (state: string) => `${CALLBACK}/more?state=${state}&code=${code}`,
    (state: string) => `${CALLBACK}?state=${state}&code=${"x".repeat(9_000)}`,
    () => "yes",
  ])
    expectRefused(await hub.consent({ paste }), refused);
  const late = await hub.consent({
    paste: (state) => {
      hub.pass(10 * MINUTE_MS);
      return `${CALLBACK}?state=${state}&code=${code}`;
    },
  });
  expectRefused(late, "ten minutes");
  expectRefused(
    await hub.consent({
      paste: (state) => `${CALLBACK}?state=${state}&error=access_denied`,
    }),
    "Atlassian refused the consent (access_denied)",
  );
  expect(jira.sent).toEqual([]);
  expect(readFileSync(hub.signInFile, "utf8")).toBe(kept);
}, 60_000);

test("setup refuses what the Hub must not have, and keeps nothing", async () => {
  const site = (changed: object = {}) => ({
    id: SITE,
    url: "https://example.atlassian.net",
    scopes: ["read:jira-work", "read:jira-user"],
    ...changed,
  });
  const cases: readonly (readonly [Partial<Atlassian>, string])[] = [
    [{ resources: [] }, "exactly the configured site"],
    [
      { resources: [site({ id: "99999999-2222-4333-8444-555555555555" })] },
      "exactly the configured site",
    ],
    [
      {
        resources: [
          site(),
          site({ id: "99999999-2222-4333-8444-555555555555" }),
        ],
      },
      "exactly the configured site",
    ],
    [{ resources: [site({ scopes: ["read:jira-work"] })] }, "scopes"],
    [
      {
        resources: [
          site({
            scopes: ["read:jira-work", "read:jira-user", "write:jira-work"],
          }),
        ],
      },
      "scopes",
    ],
    [
      { tokenAnswer: { scope: "read:jira-work manage:jira-webhook" } },
      "scopes",
    ],
    [{ tokenAnswer: { refresh_token: undefined } }, "no refresh token"],
    [{ isAdministrator: true }, "administers the site"],
    [{ isAdministrator: undefined }, "administers the site"],
    [{ projects: ["ABC", "SECRET"], pageSize: 1 }, "reaches SECRET"],
    [{ projects: [] }, "does not reach ABC"],
  ];
  for (const [changed, words] of cases) {
    const usual = { ...jira };
    Object.assign(jira, changed);
    expectRefused(await hub.consent(), words);
    expectNothingKept();
    Object.assign(jira, usual);
  }
  expectRefused(await hub.consent({ confirm: "no" }), "not confirmed");
  expectNothingKept();
  // A site that lists `offline_access` as well is the right one.
  jira.resources = [
    site({ scopes: ["read:jira-user", "read:jira-work", "offline_access"] }),
  ];
  expectSpawnExit(await hub.consent(), 0);
}, 60_000);

test("only the account of the first consent may consent again", async () => {
  expectSpawnExit(await hub.consent(), 0);
  const kept = readFileSync(hub.signInFile, "utf8");
  const token = hub.token();
  const other = (state: string) =>
    `${CALLBACK}?state=${state}&code=${jira.agree("read", OTHER_ACCOUNT)}`;
  expectRefused(await hub.consent({ paste: other }), "another account");
  expect(readFileSync(hub.signInFile, "utf8")).toBe(kept);
  expect(hub.token()).toBe(token);
  // Naming the other one does not change it either.
  expectRefused(
    await hub.consent({ args: ["--account", OTHER_ACCOUNT], paste: other }),
    "another account",
  );
  expectSpawnExit(await hub.consent(), 0);
  expect(hub.token()).not.toBe(token);
}, 60_000);

test("a write app is consented to only by the account that the Hub reads as", async () => {
  hub = jiraSignIn(cwd, jira, server.url.href, "write");
  const unnamed = await hub.consent();
  expectRefused(unnamed, "--account");
  expect(unnamed.asked).toBeUndefined();
  const args = ["--account", HUB_ACCOUNT];
  expectRefused(
    await hub.consent({
      args,
      paste: (state) =>
        `${CALLBACK}?state=${state}&code=${jira.agree("write", OTHER_ACCOUNT)}`,
    }),
    "another account",
  );
  expectNothingKept();
  const ran = await hub.consent({ args });
  expectSpawnExit(ran, 0);
  expect(ran.asked?.searchParams.get("scope")).toBe(
    "read:jira-work read:jira-user write:jira-work offline_access",
  );
  expect(hub.record().app).toBe("write");
}, 60_000);

test("an answer that is lost or cannot be kept leaves the earlier sign-in", async () => {
  expectRefused(
    await hub.consent({ env: { JIG_TEST_LOST_ANSWERS: "1" } }),
    "Atlassian did not answer",
  );
  // A code is never sent twice.
  expect(jira.tokenRequests()).toHaveLength(1);
  expectNothingKept();
  expectSpawnExit(await hub.consent(), 0);
  const kept = readFileSync(hub.signInFile, "utf8");
  expectRefused(
    await hub.consent({ env: { JIG_TEST_FULL_FROM_WRITE: "1" } }),
    "ENOSPC",
  );
  expect(readFileSync(hub.signInFile, "utf8")).toBe(kept);
  // Only the access token is missing: the next renewal makes one.
  const before = hub.token();
  expectRefused(
    await hub.consent({ env: { JIG_TEST_FULL_FROM_WRITE: "2" } }),
    "ENOSPC",
  );
  expectSpawnExit(await hub.renew(), 0);
  expect(hub.token()).not.toBe(before);
  expect(jira.isLive(hub.token())).toBe(true);
}, 60_000);

test("a consent killed at any step leaves a sign-in that renews", async () => {
  expectSpawnExit(await hub.consent(), 0);
  const stepsFile = join(hub.root, "steps");
  expectSpawnExit(
    await hub.consent({ env: { JIG_TEST_STEPS_FILE: stepsFile } }),
    0,
  );
  const steps = readFileSync(stepsFile, "utf8").trim().split("\n");
  expect(steps.filter((step) => step === "renameSync")).toHaveLength(3);
  for (const [at, step] of steps.entries()) {
    const killed = await hub.consent({
      env: { JIG_TEST_KILL_AT: String(at + 1) },
    });
    expect([step, killed.signalCode]).toEqual([step, "SIGKILL"]);
    expect(hub.leaked(killed.stdout + killed.stderr)).toEqual([]);
    hub.pass(30 * MINUTE_MS);
    const next = await hub.renew();
    expect([step, next.exitCode, next.stderr]).toEqual([step, 0, ""]);
    expect(jira.isLive(hub.token())).toBe(true);
  }
}, 120_000);

test("a renewal waits while a consent holds the sign-in", async () => {
  expectSpawnExit(await hub.consent(), 0);
  hub.pass(31 * MINUTE_MS);
  jira.sent.length = 0;
  let renewal: ReturnType<JiraSignIn["renew"]> | undefined;
  jira.arrived = async () => {
    jira.arrived = () => undefined;
    renewal = hub.renew();
    await Bun.sleep(1_500);
  };
  expectSpawnExit(await hub.consent(), 0);
  if (!renewal) throw new HubFixtureError("no renewal ran beside the consent");
  expectSpawnExit(await renewal, 0);
  // The renewal found the new sign-in and had nothing to do.
  expect(jira.tokenRequests()).toHaveLength(1);
  expect(jira.isLive(hub.token())).toBe(true);
}, 60_000);

test("a damaged sign-in file names the way out, and that way works", async () => {
  expectSpawnExit(await hub.consent(), 0);
  writeFileSync(hub.signInFile, "{");
  expectRefused(await hub.consent(), "remove it, then run consent-jira");
  rmSync(hub.signInFile);
  expectSpawnExit(await hub.consent({ args: ["--account", HUB_ACCOUNT] }), 0);
  expect(hub.record().accountId).toBe(HUB_ACCOUNT);
}, 60_000);

test("a list of projects that does not end is given up", async () => {
  // Ten pages of one served project each, then the rest of an endless list.
  jira.projects = Array.from({ length: 40 }, () => "ABC");
  jira.pageSize = 1;
  expectRefused(await hub.consent(), "does not say which projects");
  expect(jira.sent.filter(({ body }) => body === undefined)).toHaveLength(13);
  expectNothingKept();
}, 60_000);

test("the consent takes no configuration that the renewal refuses", async () => {
  const inside = join(hub.signInDirectory, "..reader");
  mkdirSync(inside);
  hub.configure({ tokenFile: join(inside, "jira") });
  expectRefused(await hub.consent(), "invalid-configuration");
  // The Hub has to know whose browser comes back.
  hub.configure();
  for (const args of [
    ["--hub", hub.config],
    ["--person", "alice"],
  ])
    expectRefused(await hub.consent({ args }), "expected consent-jira");
  hub.configure();
  const { jira: settings } = JSON.parse(readFileSync(hub.config, "utf8"));
  writeFileSync(hub.config, JSON.stringify({ jira: settings, more: 1 }));
  expectRefused(await hub.consent(), "invalid-configuration");
}, 60_000);
