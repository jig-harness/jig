// Scope: how the installed Hub's `renew-tokens` takes a Jira token back: the
// refusal is on disk before the reader's token goes, a run that was cut short is
// finished by the next one without Atlassian, and an answer that decides nothing
// takes nothing away.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { buildPackage } from "./build-package.ts";
import { prepareProtocol } from "./hub-server-install.ts";
import {
  type Atlassian,
  atlassian,
  HUB_ACCOUNT,
  type JiraSignIn,
  jiraSignIn,
  LIFE_MS,
} from "./jira-sign-in-fixture.ts";

const ROOT = join(import.meta.dir, "../..");
const MINUTE_MS = 60_000;

let cwd = "";
let server: ReturnType<typeof Bun.serve>;
let jira: Atlassian;
let hub: JiraSignIn;

beforeAll(async () => {
  cwd = mkdtempSync(join(tmpdir(), "jig-jira-withdrawal-"));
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
}, 60_000);
beforeEach(signIn);

/** A new sign-in whose next renewal is due. */
async function signIn() {
  jira = atlassian();
  hub = jiraSignIn(cwd, jira, server.url.href);
  expectSpawnExit(await hub.consent(), 0);
  hub.pass(LIFE_MS / 2);
}

const accessDenied = () =>
  Response.json({ error: "access_denied" }, { status: 401 });
const invalidGrant = (status: number) =>
  Response.json({ error: "invalid_grant" }, { status });

const causes: readonly (readonly [string, () => Partial<Atlassian>])[] = [
  ["Atlassian refuses", () => ({ refuses: accessDenied() })],
  ["a check refuses", () => ({ isAdministrator: true })],
  ["the consent ends", () => ({ refuses: invalidGrant(400) })],
];
for (const [name, cause] of causes)
  test(`a run that is killed when ${name} is finished by the next one without Atlassian`, async () => {
    const stepsFile = join(hub.root, "steps");
    Object.assign(jira, cause());
    expectSpawnExit(await hub.renew({ JIG_TEST_STEPS_FILE: stepsFile }), 1);
    const steps = readFileSync(stepsFile, "utf8").trim().split("\n");
    const told = steps.lastIndexOf("answered");
    const noted = steps.indexOf("renameSync", told);
    expect(noted).toBeGreaterThan(told);
    for (const [at, step] of steps.entries()) {
      if (at <= told) continue;
      await signIn();
      const usual = { ...jira };
      Object.assign(jira, cause());
      const killed = await hub.renew({ JIG_TEST_KILL_AT: String(at + 1) });
      expect([step, killed.signalCode]).toEqual([step, "SIGKILL"]);
      const { attempt, endedAt } = hub.record();
      const isNoted = Boolean(attempt?.refusal ?? endedAt);
      expect([step, at, isNoted]).toEqual([step, at, at > noted]);
      // Nothing is taken away that is not written down.
      if (!isNoted)
        expect([step, at, hub.hasToken()]).toEqual([step, at, true]);
      else {
        const sent = jira.sent.length;
        await hub.renew({ JIG_TEST_UNREACHABLE: "1" });
        expect(jira.sent).toHaveLength(sent);
        expect([step, hub.hasToken()]).toEqual([step, false]);
        expect(hub.status().state).toBe(endedAt ? "ended" : "refused");
      }
      if (endedAt) continue;
      // The newest refresh token was kept, also for longer than the used one
      // is taken.
      Object.assign(jira, { ...usual, offsetMs: jira.offsetMs });
      hub.pass(isNoted ? 61 * MINUTE_MS : 9 * MINUTE_MS);
      expectSpawnExit(await hub.renew(), 0);
      expect(jira.isLive(hub.token())).toBe(true);
    }
  }, 120_000);

test("another list of projects takes the token away at the next start after a kill", async () => {
  const stepsFile = join(hub.root, "steps");
  hub.configure({ projects: ["XYZ"] });
  expectSpawnExit(await hub.renew({ JIG_TEST_STEPS_FILE: stepsFile }), 1);
  const steps = readFileSync(stepsFile, "utf8").trim().split("\n");
  for (const [at, step] of steps.entries()) {
    await signIn();
    hub.configure({ projects: ["XYZ"] });
    const killed = await hub.renew({ JIG_TEST_KILL_AT: String(at + 1) });
    expect([step, killed.signalCode]).toEqual([step, "SIGKILL"]);
    const sent = jira.sent.length;
    expectSpawnExit(await hub.renew({ JIG_TEST_UNREACHABLE: "1" }), 1);
    expect(jira.sent).toHaveLength(sent);
    expect([step, hub.hasToken()]).toEqual([step, false]);
    expect(hub.status().state).toBe("refused");
  }
}, 120_000);

test("a disk that takes no note does not keep the token", async () => {
  jira.isAdministrator = true;
  // After the note of the attempt and the new refresh token.
  const full = await hub.renew({ JIG_TEST_FULL_FROM_WRITE: "3" });
  expectSpawnExit(full, 1);
  expect(full.stderr).toContain("ENOSPC");
  expect(hub.hasToken()).toBe(false);
}, 60_000);

/** Stands for the administration socket of this machine's Hub, and keeps what
 * the runs say of the sign-ins. */
function listeningHub(root: string) {
  const databasePath = join(root, "hub.sqlite");
  const file = (name: string, text: string | Buffer) => {
    writeFileSync(join(root, name), text, { mode: 0o600 });
    return join(root, name);
  };
  const listener = { hostname: "127.0.0.1", port: 0 };
  const config = file(
    "hub.json",
    JSON.stringify({
      instanceId: "hub",
      generation: 1,
      databasePath,
      expectedManifestDigest: "a".repeat(64),
      expectedPackageDigest: "a".repeat(64),
      compatiblePackageDigests: ["b".repeat(64)],
      expectedRelayDigest: "c".repeat(64),
      relayPath: join(root, "relay"),
      recoveryUrlFile: file("anchor", "postgres://x@127.0.0.1:1/jig_hub_test"),
      recoveryOperatorUrlFile: file(
        "operator",
        "postgres://x@127.0.0.1:1/jig_hub_test",
      ),
      signingKeyFile: file(
        "signer",
        generateKeyPairSync("ed25519").privateKey.export({
          type: "pkcs8",
          format: "pem",
        }),
      ),
      authMode: "hub",
      dashboardOrigin: "http://viewer.test",
      listeners: {
        webhooks: listener,
        host: listener,
        feed: listener,
        auth: listener,
      },
      shutdownMs: 2_000,
    }),
  );
  mkdirSync(`${databasePath}.admin`, { mode: 0o700 });
  const said: unknown[] = [];
  const socket = Bun.serve({
    unix: join(`${databasePath}.admin`, "1"),
    async fetch(request) {
      const { command, needsPerson } = (await request.json()) as {
        command: string;
        needsPerson?: unknown;
      };
      if (command === "jira-sign-in-standing") said.push(needsPerson);
      return Response.json({ ok: true, value: {} });
    },
  });
  return {
    config,
    said,
    [Symbol.asyncDispose]: () => socket.stop(true),
  };
}

/** Two sign-ins of one machine whose runs speak to one Hub. The other one is
 * well, and its clock stands still, so it is never due. */
async function besideAnother() {
  const listening = listeningHub(hub.root);
  const other = jiraSignIn(cwd, jira, server.url.href, "write", hub.root);
  expectSpawnExit(await other.consent({ args: ["--account", HUB_ACCOUNT] }), 0);
  for (const one of [hub, other]) one.configure({ hub: listening.config });
  return {
    /** What the Hub hears from a run of this one and then of the other. */
    async heard(added?: Record<string, string>) {
      listening.said.length = 0;
      const ran = await hub.renew(added);
      expect(ran.stderr).not.toContain("jira-hub-not-asked");
      expectSpawnExit(await other.renew(added), 0);
      return listening.said;
    },
    [Symbol.asyncDispose]: () => listening[Symbol.asyncDispose](),
  };
}

// The write from which the disk is full: 1 is the note of the attempt, 3 the
// note of the refusal, 4 the status after it.
for (const from of ["1", "3", "4"])
  test(`no run gives an all-clear while the disk is full from write ${from} of a refusal`, async () => {
    await using both = await besideAnother();
    expect(await both.heard()).toEqual([false, false]);
    hub.pass(LIFE_MS / 2);
    jira.isAdministrator = true;
    expect(await both.heard({ JIG_TEST_FULL_FROM_WRITE: from })).toEqual([
      true,
      true,
    ]);
    for (let minute = 0; minute < 3; minute += 1) {
      hub.pass(MINUTE_MS);
      expect(await both.heard({ JIG_TEST_FULL_FROM_WRITE: "1" })).toEqual([
        true,
        true,
      ]);
    }
    // The disk has room again, and the cause is gone.
    jira.isAdministrator = false;
    hub.pass(61 * MINUTE_MS);
    expect(await both.heard()).toEqual([false, false]);
    expect(hub.status().state).toBe("signed-in");
  }, 60_000);

test("no run gives an all-clear while a status cannot be read or its folder written", async () => {
  await using both = await besideAnother();
  hub.pass(LIFE_MS / 2);
  expect(await both.heard()).toEqual([false, false]);
  // Nobody writes there, so the status goes on saying that all is well.
  chmodSync(hub.statusFile, 0o400);
  chmodSync(hub.folder, 0o511);
  const heard = await both.heard().finally(() => chmodSync(hub.folder, 0o711));
  expect(hub.status().state).toBe("signed-in");
  chmodSync(hub.statusFile, 0o600);
  expect(heard).toEqual([true, true]);
  expect(await both.heard()).toEqual([false, false]);
  // Without its lock a run writes no status either.
  for (const file of [hub.statusFile, `${hub.signInFile}.lock`]) {
    rmSync(file);
    mkdirSync(file);
    expect(await both.heard()).toEqual([true, true]);
    rmSync(file, { recursive: true });
    expect(await both.heard()).toEqual([false, false]);
  }
}, 60_000);

test("a sign-in that was stopped between its token and its status needs a person", async () => {
  await using both = await besideAnother();
  hub.pass(LIFE_MS / 2);
  rmSync(hub.tokenFile);
  // This one's own run cannot begin, so the other one speaks alone.
  hub.configure({ reader: "nobody" });
  expect(await both.heard()).toEqual([true]);
}, 60_000);

test("a token that comes back after a refusal is taken away again without Atlassian", async () => {
  const before = readFileSync(hub.tokenFile, "utf8");
  jira.refuses = accessDenied();
  expectSpawnExit(await hub.renew(), 1);
  writeFileSync(hub.tokenFile, before);
  const sent = jira.sent.length;
  await hub.renew();
  expect(jira.sent).toHaveLength(sent);
  expect(hub.hasToken()).toBe(false);
}, 60_000);

test("invalid_grant ends the consent only with a status that refuses", async () => {
  const before = hub.token();
  for (const status of [429, 408, 500]) {
    jira.refuses = invalidGrant(status);
    expectSpawnExit(await hub.renew(), 1);
    expect([status, hub.status().state]).toEqual([status, "waiting"]);
    expect(hub.token()).toBe(before);
    hub.pass(MINUTE_MS);
  }
  for (const status of [400, 401, 403]) {
    await signIn();
    jira.refuses = invalidGrant(status);
    expectSpawnExit(await hub.renew(), 1);
    expect([status, hub.status().state]).toEqual([status, "ended"]);
  }
}, 60_000);

test("a page of projects that contradicts itself is not taken for the whole list", async () => {
  for (const page of [
    { startAt: 1 },
    { total: 2 },
    { total: 0 },
    { nextPage: "https://api.atlassian.com/more" },
    { isLast: undefined },
    { isLast: false },
  ]) {
    jira.page = page;
    const ran = await hub.consent();
    expect([page, ran.exitCode]).toEqual([page, 1]);
    expect(ran.stderr).toContain("does not say which projects");
  }
  jira.page = {};
  jira.projects = ["ABC", "XYZ"];
  jira.pageSize = 1;
  hub.configure({ projects: ["ABC", "XYZ"] });
  expectSpawnExit(await hub.consent(), 0);
}, 60_000);
