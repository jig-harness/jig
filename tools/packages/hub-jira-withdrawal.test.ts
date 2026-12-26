// Scope: how the installed Hub's `renew-tokens` takes a Jira token back: the
// refusal is on disk before the reader's token goes, a run that was cut short is
// finished by the next one without Atlassian, and an answer that decides nothing
// takes nothing away.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { buildPackage } from "./build-package.ts";
import { prepareProtocol } from "./hub-server-install.ts";
import {
  type Atlassian,
  atlassian,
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
});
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
