// Scope: `renew-tokens` of the installed Hub for a Jira sign-in, against a
// server that replaces refresh tokens as Atlassian does: that the sign-in
// survives a kill at every step, a lost answer, a full disk, a long outage and
// a second renewal beside it, and that its end is noticed once and recorded.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { parseToken } from "../../packages/protocol/src/token-file.ts";
import { buildPackage } from "./build-package.ts";
import { prepareProtocol } from "./hub-server-install.ts";
import {
  type Atlassian,
  atlassian,
  HUB_ACCOUNT,
  type JiraSignIn,
  jiraSignIn,
  LIFE_MS,
  SITE,
} from "./jira-sign-in-fixture.ts";

const ROOT = join(import.meta.dir, "../..");
const MINUTE_MS = 60_000;
const DAY_MS = 24 * LIFE_MS;

let cwd = "";
let server: ReturnType<typeof Bun.serve>;
let jira: Atlassian;
let hub: JiraSignIn;

beforeAll(async () => {
  cwd = mkdtempSync(join(tmpdir(), "jig-jira-renewal-"));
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

beforeEach(async () => {
  jira = atlassian();
  hub = jiraSignIn(cwd, jira, server.url.href);
  expectSpawnExit(await hub.consent(), 0);
  jira.sent.length = 0;
});

/** Nothing secret is printed, or lies where another account may read it. */
const expectNoSecret = (ran: Record<"stdout" | "stderr", string>) =>
  expect(hub.leaked(ran.stdout + ran.stderr)).toEqual([]);

/** The reader's token works, and so does the next renewal of all. */
async function expectSignedIn() {
  expect(jira.isLive(hub.token())).toBe(true);
  hub.pass(LIFE_MS / 2);
  const before = hub.token();
  const ran = await hub.renew();
  expectSpawnExit(ran, 0);
  expectNoSecret(ran);
  expect(hub.token()).not.toBe(before);
  expect(jira.isLive(hub.token())).toBe(true);
}

test("a token is renewed at half of its life, and a run before that sends nothing", async () => {
  const first = hub.token();
  for (const [passed, requests] of [
    [0, 0],
    [LIFE_MS / 2 - MINUTE_MS, 0],
    [MINUTE_MS, 1],
    [MINUTE_MS, 1],
  ] as const) {
    hub.pass(passed);
    const ran = await hub.renew();
    expectSpawnExit(ran, 0);
    expectNoSecret(ran);
    expect(jira.tokenRequests()).toHaveLength(requests);
  }
  expect(hub.token()).not.toBe(first);
  expect(jira.isLive(hub.token())).toBe(true);
  const { endsAt } = parseToken(readFileSync(hub.tokenFile, "utf8")) ?? {};
  // Counted from before the request, so it never says too much.
  const left = (endsAt?.epochMilliseconds ?? 0) - jira.nowMs();
  expect(left).toBeLessThanOrEqual(LIFE_MS - MINUTE_MS);
  expect(left).toBeGreaterThan(LIFE_MS - 3 * MINUTE_MS);
  for (const file of [
    hub.tokenFile,
    hub.statusFile,
    `${hub.signInFile}.lock`,
    hub.signInFile,
  ]) {
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(existsSync(`${file}.next`)).toBe(false);
  }
  expect(hub.status()).toEqual({
    state: "signed-in",
    app: "read",
    cloudId: SITE,
    site: "https://example.atlassian.net",
    accountId: HUB_ACCOUNT,
    accountName: "Jig [31mHub",
    consentedAt: hub.record().consentedAt,
    renewedAt: hub.record().renewedAt,
    endsAt: String(endsAt),
  });
}, 60_000);

test("two renewals at once make one request", async () => {
  hub.pass(LIFE_MS / 2);
  // The first request is answered only when the second program has long begun.
  jira.arrived = () => Bun.sleep(2_000);
  const both = await Promise.all([hub.renew(), hub.renew()]);
  for (const ran of both) expectSpawnExit(ran, 0);
  expect(jira.tokenRequests()).toHaveLength(1);
  expect(
    both.flatMap(({ stdout }) => stdout.split("\n").filter(Boolean)),
  ).toHaveLength(1);
  jira.arrived = () => undefined;
  await expectSignedIn();
}, 60_000);

test("a renewal killed at any step keeps the sign-in when it runs again within 10 minutes", async () => {
  const stepsFile = join(hub.root, "steps");
  hub.pass(LIFE_MS / 2);
  expectSpawnExit(await hub.renew({ JIG_TEST_STEPS_FILE: stepsFile }), 0);
  const steps = readFileSync(stepsFile, "utf8").trim().split("\n");
  // The note, the request, the refresh token, the four checks, the sign-in as
  // checked, the access token, the status.
  expect(steps.filter((step) => step === "send")).toHaveLength(5);
  expect(steps.filter((step) => step === "renameSync")).toHaveLength(5);
  const send = steps.indexOf("send");
  const kept = steps.indexOf("renameSync", steps.indexOf("renameSync") + 1);
  for (const [at, step] of steps.entries()) {
    hub.pass(LIFE_MS / 2);
    const before = hub.token();
    const requests = jira.tokenRequests().length;
    const killed = await hub.renew({ JIG_TEST_KILL_AT: String(at + 1) });
    expect([step, killed.signalCode]).toEqual([step, "SIGKILL"]);
    expect(jira.tokenRequests().length - requests).toBe(at > send ? 1 : 0);
    expectNoSecret(killed);
    // The reader goes on with a whole token whatever was cut short.
    const left = parseToken(readFileSync(hub.tokenFile, "utf8"));
    expect(left?.endsAt).toBeDefined();
    expect(jira.isLive(left?.token ?? "")).toBe(true);
    // Up to the last moment at which Atlassian still takes the used token.
    // Once the new one is on disk, the machine may stay off for days.
    hub.pass(at > kept ? 2 * DAY_MS : 9 * MINUTE_MS);
    const next = await hub.renew();
    expect([step, next.exitCode, next.stderr]).toEqual([step, 0, ""]);
    expect(hub.token()).not.toBe(before);
    expect(jira.isLive(hub.token())).toBe(true);
    expect(hub.record().attempt).toBeUndefined();
  }
  await expectSignedIn();
}, 120_000);

test("a lost answer is asked for once more in the same run, then every minute", async () => {
  hub.pass(LIFE_MS / 2);
  expectSpawnExit(await hub.renew({ JIG_TEST_LOST_ANSWERS: "1" }), 0);
  const [first, second] = jira.tokenRequests();
  expect(jira.tokenRequests()).toHaveLength(2);
  expect(second?.body?.refresh_token).toBe(first?.body?.refresh_token);
  expect(jira.isLive(hub.token())).toBe(true);

  hub.pass(LIFE_MS / 2);
  const before = hub.token();
  const lost = await hub.renew({ JIG_TEST_LOST_ANSWERS: "9" });
  expectSpawnExit(lost, 1);
  expectNoSecret(lost);
  expect(jira.tokenRequests()).toHaveLength(4);
  expect(hub.token()).toBe(before);
  expect(hub.status()).toMatchObject({
    state: "waiting",
    reason: "Atlassian did not answer",
    since: hub.record().attempt.firstAt,
  });
  hub.pass(MINUTE_MS);
  expectSpawnExit(await hub.renew(), 0);
  expect(hub.status().state).toBe("signed-in");
  await expectSignedIn();
}, 60_000);

test("a request that hangs ends at its deadline and frees the file", async () => {
  hub.pass(LIFE_MS / 2);
  const answers = Promise.withResolvers<void>();
  jira.arrived = () => answers.promise;
  const hung = await hub.renew({ JIG_TEST_SHORT_DEADLINES: "1" });
  expectSpawnExit(hung, 1);
  expect(hub.status().reason).toBe("Atlassian did not answer");
  answers.resolve();
  jira.arrived = () => undefined;
  hub.pass(MINUTE_MS);
  expectSpawnExit(await hub.renew(), 0);
  await expectSignedIn();
}, 60_000);

test("a long outage keeps the sign-in, with a try every minute and later every three", async () => {
  hub.pass(LIFE_MS / 2);
  const tries: number[] = [];
  const beganMs = jira.nowMs();
  for (let minute = 0; minute <= 20; minute += 1) {
    const before = readFileSync(hub.signInFile, "utf8");
    const ran = await hub.renew({ JIG_TEST_UNREACHABLE: "1" });
    if (readFileSync(hub.signInFile, "utf8") !== before) {
      tries.push(minute);
      expectSpawnExit(ran, 1);
    } else expectSpawnExit(ran, 0);
    hub.pass(MINUTE_MS);
  }
  expect(tries).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 15, 18]);
  const { since } = hub.status();
  const sinceMs = Temporal.Instant.from(since).epochMilliseconds;
  expect(Math.abs(sinceMs - beganMs)).toBeLessThan(MINUTE_MS);

  // Weeks later nothing was used, so the same refresh token still works.
  hub.pass(60 * DAY_MS);
  expectSpawnExit(await hub.renew({ JIG_TEST_LOST_ANSWERS: "2" }), 1);
  // The outage ends as an answer is lost: the next try still comes in time.
  let ran = await hub.renew();
  for (let minute = 0; minute < 3; minute += 1) {
    hub.pass(MINUTE_MS);
    ran = await hub.renew();
  }
  expectSpawnExit(ran, 0);
  expect(hub.status().state).toBe("signed-in");
  await expectSignedIn();
}, 60_000);

test("a restart of the machine and a missing or foreign token file cost nothing", async () => {
  // Nothing but the files is left, days after the token has ended.
  hub.pass(30 * DAY_MS);
  expect(jira.isLive(hub.token())).toBe(false);
  expectSpawnExit(await hub.renew(), 0);
  expect(jira.isLive(hub.token())).toBe(true);
  for (const spoil of [
    () => rmSync(hub.tokenFile),
    () => writeFileSync(hub.tokenFile, "other\n2999-01-01T00:00:00Z\n"),
    () => writeFileSync(hub.tokenFile, "other\n2999-02-31T00:00:00Z\n"),
    () => writeFileSync(hub.tokenFile, "not one\ntoken\nat all"),
    () => {
      rmSync(hub.tokenFile);
      symlinkSync(hub.signInFile, hub.tokenFile);
    },
  ]) {
    hub.pass(16 * MINUTE_MS);
    spoil();
    const requests = jira.tokenRequests().length;
    const ran = await hub.renew();
    expectSpawnExit(ran, 0);
    expectNoSecret(ran);
    expect(jira.tokenRequests().length - requests).toBe(1);
    expect(jira.isLive(hub.token())).toBe(true);
  }
  // A clock that was set back does not make the token look young for long.
  hub.pass(-DAY_MS);
  const requests = jira.tokenRequests().length;
  expectSpawnExit(await hub.renew(), 0);
  expect(jira.tokenRequests().length - requests).toBe(1);
  expect(hub.record().accountId).toBe(HUB_ACCOUNT);
}, 60_000);

test("a full disk stops the run before it sends, and later costs no more than a kill", async () => {
  // The writes of one run: the note, the refresh token, the sign-in as checked,
  // the access token.
  for (const [write, requests] of [
    [1, 0],
    [2, 1],
    [3, 1],
    [4, 1],
  ] as const) {
    hub.pass(LIFE_MS / 2);
    const before = jira.tokenRequests().length;
    const full = await hub.renew({ JIG_TEST_FULL_FROM_WRITE: String(write) });
    expectSpawnExit(full, 1);
    expect(full.stderr).toContain("ENOSPC");
    expectNoSecret(full);
    expect(jira.tokenRequests().length - before).toBe(requests);
    expect(jira.isLive(hub.token())).toBe(true);
    hub.pass(MINUTE_MS);
    expectSpawnExit(await hub.renew(), 0);
    expect(jira.isLive(hub.token())).toBe(true);
  }
  await expectSignedIn();
}, 60_000);

test("an ended consent stops the attempts and is recorded once", async () => {
  hub.pass(LIFE_MS / 2);
  jira.revoke();
  const ended = await hub.renew();
  expectSpawnExit(ended, 1);
  expectNoSecret(ended);
  expect(ended.stderr).toContain("jira-sign-in-ended");
  expect(jira.tokenRequests()).toHaveLength(1);
  const { endedAt } = hub.record();
  expect(hub.status()).toMatchObject({
    state: "ended",
    since: endedAt,
    site: "https://example.atlassian.net",
    accountId: HUB_ACCOUNT,
    reason: "Atlassian ended the consent",
  });
  rmSync(hub.statusFile);
  for (let run = 0; run < 3; run += 1) {
    hub.pass(DAY_MS);
    const later = await hub.renew();
    expectSpawnExit(later, 0);
    expect(later.stdout + later.stderr).toBe("");
  }
  expect(jira.tokenRequests()).toHaveLength(1);
  // What a crash kept from being written is written by the next run.
  expect(hub.status()).toMatchObject({ state: "ended", since: endedAt });

  // The same account consents again, and the renewals go on.
  expectSpawnExit(await hub.consent(), 0);
  expect(hub.record().endedAt).toBeUndefined();
  expect(hub.status().state).toBe("signed-in");
  await expectSignedIn();
}, 60_000);

/** The disk goes back to an image from before the last renewal. */
async function restoreOlderImage() {
  const image = join(hub.root, "image");
  cpSync(hub.folder, image, { recursive: true, preserveTimestamps: true });
  hub.pass(LIFE_MS / 2);
  expectSpawnExit(await hub.renew(), 0);
  const last = hub.token();
  return {
    last,
    restore() {
      rmSync(hub.folder, { recursive: true });
      cpSync(image, hub.folder, { recursive: true, preserveTimestamps: true });
      expect(hub.token()).not.toBe(last);
    },
  };
}

test("an image that is restored within ten minutes of the renewal goes on", async () => {
  const { restore } = await restoreOlderImage();
  hub.pass(5 * MINUTE_MS);
  restore();
  const ran = await hub.renew();
  expectSpawnExit(ran, 0);
  expectNoSecret(ran);
  expect(jira.isLive(hub.token())).toBe(true);
  await expectSignedIn();
}, 60_000);

test("an older image that is restored later ends the consent, says so, and one new consent mends it", async () => {
  const { restore } = await restoreOlderImage();
  hub.pass(LIFE_MS / 4);
  restore();
  const { accountId } = hub.record();
  const ran = await hub.renew();
  expectSpawnExit(ran, 1);
  expectNoSecret(ran);
  expect(ran.stderr).toContain("jira-sign-in-ended");
  // The used refresh token is sent once, and never again.
  expect(hub.hasToken()).toBe(false);
  expect(hub.status().state).toBe("ended");
  const asked = jira.tokenRequests().length;
  hub.pass(DAY_MS);
  expectSpawnExit(await hub.renew(), 0);
  expect(jira.tokenRequests()).toHaveLength(asked);
  // The image still names the account, so no other one can take its place.
  expect(accountId).toBe(HUB_ACCOUNT);
  expectSpawnExit(await hub.consent(), 0);
  await expectSignedIn();
}, 60_000);

test("only invalid_grant ends the sign-in: every other refusal is tried again", async () => {
  hub.pass(LIFE_MS / 2);
  for (const [refusal, reason, state] of [
    [Response.json({ error: "rate_limited" }, { status: 429 }), 429, "waiting"],
    [new Response("a-private-detail", { status: 502 }), 502, "waiting"],
    [
      Response.json({ error: "access_denied" }, { status: 401 }),
      401,
      "refused",
    ],
    [
      Response.json({ error: "unauthorized_client" }, { status: 403 }),
      403,
      "refused",
    ],
  ] as const) {
    jira.refuses = refusal;
    const requests = jira.tokenRequests().length;
    const ran = await hub.renew();
    expectSpawnExit(ran, 1);
    expect(ran.stderr).not.toContain("a-private-detail");
    expect(jira.tokenRequests().length - requests).toBe(1);
    expect(hub.status()).toMatchObject({
      state,
      reason: `Atlassian answered ${reason}`,
    });
    // Only a refusal says that the reader's token is good no longer.
    expect(hub.hasToken()).toBe(state === "waiting");
    hub.pass(MINUTE_MS);
  }
  jira.refuses = undefined;
  expectSpawnExit(await hub.renew(), 0);
  await expectSignedIn();
}, 60_000);

test("a token whose scopes have changed never reaches its reader", async () => {
  hub.pass(LIFE_MS / 2);
  jira.tokenAnswer = { scope: "read:jira-work read:jira-user write:jira-work" };
  const ran = await hub.renew();
  expectSpawnExit(ran, 1);
  expectNoSecret(ran);
  expect(hub.hasToken()).toBe(false);
  expect(hub.status().reason).toBe("The app's scopes are not the ones set up");
  // The refresh token was kept, so the sign-in goes on once they are right.
  jira.tokenAnswer = {};
  hub.pass(MINUTE_MS);
  expectSpawnExit(await hub.renew(), 0);
  await expectSignedIn();
}, 60_000);

test("the sign-in is used only with a private secret and for its own app", async () => {
  hub.pass(LIFE_MS / 2);
  const secret = join(hub.folder, "client-secret");
  chmodSync(secret, 0o640);
  expectSpawnExit(await hub.renew(), 1);
  chmodSync(secret, 0o600);

  hub.configure({ clientId: "other" });
  const other = await hub.renew();
  expectSpawnExit(other, 1);
  expect(other.stderr).toContain("belongs to another site or app");
  for (const changed of [
    // No setting says where anything is written.
    { tokenFile: join(hub.root, "token") },
    { signInDirectory: hub.folder },
    { reader: undefined },
    { reader: "alice" },
    { reader: -1 },
    { reader: 2 ** 32 - 1 },
    { cloudId: "../../other" },
    { callback: "http://hub.example.com/sources/jira/callback" },
    { callback: "https://hub.example.com/elsewhere" },
    { projects: [] },
    { secret: "x" },
  ]) {
    hub.configure(changed);
    const ran = await hub.renew();
    expectSpawnExit(ran, 1);
    expect(ran.stderr).toBe("invalid-configuration\n");
  }
  expect(jira.sent).toEqual([]);

  hub.configure();
  writeFileSync(hub.signInFile, `{"refreshToken":"${jira.secrets.at(-2)}`);
  const damaged = await hub.renew();
  expectSpawnExit(damaged, 1);
  expect(damaged.stderr).toContain("The sign-in file is damaged");
  expectNoSecret(damaged);
  rmSync(hub.signInFile);
  const none = await hub.renew();
  expectSpawnExit(none, 1);
  expect(none.stderr).toContain("No account has consented yet");
  expect(jira.sent).toEqual([]);
}, 60_000);

test("a new refresh token is kept when the access token beside it cannot be used", async () => {
  for (const odd of [
    { expires_in: "3600" },
    { expires_in: undefined },
    { access_token: "a".repeat(5_000) },
  ]) {
    hub.pass(LIFE_MS / 2);
    const before = hub.token();
    jira.tokenAnswer = odd;
    // Longer than Atlassian takes a used refresh token again.
    for (let run = 0; run < 5; run += 1) {
      expectSpawnExit(await hub.renew(), 1);
      hub.pass(4 * MINUTE_MS);
    }
    expect(hub.token()).toBe(before);
    expect(hub.status().state).toBe("waiting");
    jira.tokenAnswer = {};
    expectSpawnExit(await hub.renew(), 0);
    expect(jira.isLive(hub.token())).toBe(true);
  }
}, 60_000);

test("a long refresh token that was taken is read back", async () => {
  hub.pass(LIFE_MS / 2);
  jira.tokenAnswer = { refresh_token: "r".repeat(8_192) };
  expectSpawnExit(await hub.renew(), 0);
  const again = await hub.renew();
  expectSpawnExit(again, 0);
  expect(again.stderr).toBe("");
}, 60_000);

test("a reader that changes the end in its file does not put the renewal off", async () => {
  writeFileSync(hub.tokenFile, `${hub.token()}\n2999-01-01T00:00:00Z\n`);
  hub.pass(LIFE_MS / 2 + MINUTE_MS);
  expectSpawnExit(await hub.renew(), 0);
  expect(jira.tokenRequests()).toHaveLength(1);
}, 60_000);

test("the status says so when the app's secret is gone", async () => {
  rmSync(join(hub.folder, "client-secret"));
  expectSpawnExit(await hub.renew(), 1);
  expect(hub.status().state).toBe("refused");
  expect(hub.status().reason).toContain("The app's secret is missing");
}, 60_000);

test("an answer without an end is cut off", async () => {
  hub.pass(LIFE_MS / 2);
  jira.refuses = new Response(`${" ".repeat(5 * 1_024 * 1_024)}{}`);
  const ran = await hub.renew();
  expectSpawnExit(ran, 1);
  expect(hub.status().reason).toBe("Atlassian sent too much");
}, 60_000);

test("a run killed after an answer without a usable access token keeps the sign-in", async () => {
  jira.tokenAnswer = { expires_in: "3600" };
  const stepsFile = join(hub.root, "steps");
  hub.pass(LIFE_MS / 2);
  expectSpawnExit(await hub.renew({ JIG_TEST_STEPS_FILE: stepsFile }), 1);
  const steps = readFileSync(stepsFile, "utf8").trim().split("\n");
  // The note, the refresh token and the status, with one request.
  expect(steps.filter((step) => step === "renameSync")).toHaveLength(3);
  for (const [at, step] of steps.entries()) {
    jira.tokenAnswer = {};
    hub.pass(LIFE_MS / 2);
    expectSpawnExit(await hub.renew(), 0);
    hub.pass(LIFE_MS / 2);
    jira.tokenAnswer = { expires_in: "3600" };
    const killed = await hub.renew({ JIG_TEST_KILL_AT: String(at + 1) });
    expect([step, killed.signalCode]).toEqual([step, "SIGKILL"]);
    expectNoSecret(killed);
    hub.pass(9 * MINUTE_MS);
    // Once more without one, now with whichever refresh token is on disk.
    expectSpawnExit(await hub.renew(), 1);
    hub.pass(9 * MINUTE_MS);
    jira.tokenAnswer = {};
    const next = await hub.renew();
    expect([step, next.exitCode, next.stderr]).toEqual([step, 0, ""]);
    expect(jira.isLive(hub.token())).toBe(true);
  }
}, 120_000);

test("a sign-in file that cannot be read is not called damaged", async () => {
  rmSync(hub.signInFile);
  mkdirSync(hub.signInFile);
  const ran = await hub.renew();
  expectSpawnExit(ran, 1);
  expect(ran.stderr).toContain("EISDIR");
  expect(ran.stderr).not.toContain("remove it");
}, 60_000);
