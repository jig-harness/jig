// Scope: the installed `renew-tokens` beside the installed Hub of its machine:
// each request to Atlassian is taken from the Hub's budget, a sign-in that
// needs a person shows on Health and raises the alarm that Web Push sends, and
// a Hub that does not answer holds no renewal back.
import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { administrationSocket } from "../../packages/hub/src/program/administration-channel.ts";
import { pushStorePath } from "../../packages/hub/src/push/store.ts";
import { initVapidKeyFile } from "../../packages/hub/src/push/vapid.ts";
import { jiraConfig } from "./hub-jira-fixture.ts";
import { withProgram } from "./hub-program-install.ts";
import { sendRequest } from "./hub-server-wire.ts";
import {
  logIn,
  openSources,
  readHub,
  until,
  withoutRegistry,
} from "./hub-sources-fixture.ts";
import { frame } from "./hub-viewer-requests.ts";
import {
  atlassian,
  closedDatabaseConfig,
  HUB_ACCOUNT,
  jiraSignIn,
  LIFE_MS,
  SITE,
} from "./jira-sign-in-fixture.ts";

const VIEWER = "front:alice@example.com";
const MINUTE_MS = 60_000;
/** Longer than a started Hub admits nothing new. */
const HOLD_MS = 10 * MINUTE_MS;

const granted = (db: Database) =>
  db
    .query<{ units: number }, []>(
      `SELECT json_extract(body,'$.grantedUnits') AS units FROM event_record
        WHERE p='work' AND family='outbound-budget' AND entity='jira-sign-in'
        ORDER BY revision DESC LIMIT 1`,
    )
    .get()?.units ?? 0;

const alarm = (db: Database) =>
  db
    .query<{ incident: number; active: number }, []>(
      "SELECT incident,active FROM push_token_alarm WHERE owner_id='tracker:jira-sign-in'",
    )
    .get() ?? undefined;

test("the renewals use the Hub's budget, and a sign-in that needs a person shows there", async () => {
  await withProgram(async (program) => {
    const { cwd, config, clock, run, serve, enrollment } = program;
    const jira = atlassian();
    await using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => jira.answer(request),
    });
    await using apis = await openSources(config.instanceId);
    const hub = jiraSignIn(cwd, jira, server.url.href);
    const sources = {
      ...withoutRegistry(cwd),
      jira: { ...jiraConfig(hub.tokenFile), cloudId: SITE },
    };
    const overrides = { sources, ...logIn(config) };
    initVapidKeyFile(config.signingKeyFile);
    run("provision", overrides);

    // The renewals are another account's than the Hub's, so the file with its
    // database's connection is closed to them.
    const closed = closedDatabaseConfig(cwd);
    hub.configure({ hub: closed });
    expectSpawnExit(await hub.consent(), 0);
    hub.pass(LIFE_MS / 2);
    const databasePath = config.databasePath;

    writeFileSync(
      join(cwd, "health-reader.json"),
      JSON.stringify({
        capabilities: ["work.read", "health.read"],
        repositories: ["example-owner/sample"],
      }),
    );
    const allow = ["allow", VIEWER, "--scope", "health-reader.json"];
    /** Web Push looks at the alarms after each decision. */
    async function alarmed(
      { administer }: ReturnType<typeof enrollment>,
      wanted: object,
    ) {
      await administer(allow);
      await until(`the alarm ${JSON.stringify(wanted)}`, () =>
        Bun.deepEquals(readHub(pushStorePath(databasePath), alarm), wanted),
      );
    }

    // No Hub runs: the renewal goes on, and says that it did not ask.
    const alone = await hub.renew();
    expectSpawnExit(alone, 0);
    expect(JSON.parse(alone.stderr)).toMatchObject({
      event: "jira-hub-not-asked",
      code: "hub-unreachable",
      problem: "ENOENT",
    });
    expect(jira.isLive(hub.token())).toBe(true);

    clock.set(-HOLD_MS);
    await serve(
      async ({ host, feed }) => {
        clock.set(0);
        const programs = enrollment(host);
        const { administer } = programs;
        await administer(allow);
        const { token } = await administer([
          "token",
          VIEWER,
          "--class",
          "human-cli",
        ]);
        async function cards() {
          const answer = await sendRequest(new URL(feed), {
            path: "/feed/snapshot",
            headers: [
              ["Authorization", `Bearer ${token}`],
              ["X-Jig-Source-Reads", "1"],
            ],
            body: JSON.stringify(
              frame("viewer.snapshot", { views: ["health"] }),
            ),
          });
          expect(answer.status).toBe(200);
          const { sourceReads = [] } = JSON.parse(answer.bytes.toString())
            .payload.health;
          return sourceReads.filter(
            ({ source, name }: Record<"source" | "name", string>) =>
              source === "jira" && name === "sign-in",
          );
        }

        expect(await cards()).toEqual([]);
        expect(readHub(databasePath, granted)).toBe(0);
        hub.pass(LIFE_MS / 2);
        const renewed = await hub.renew();
        expectSpawnExit(renewed, 0);
        expect(renewed.stderr).toBe("");
        expect(readHub(databasePath, granted)).toBeGreaterThan(0);
        expect(await cards()).toEqual([]);

        // A check refuses the account.
        hub.pass(LIFE_MS / 2);
        jira.isAdministrator = true;
        expectSpawnExit(await hub.renew(), 1);
        expect(await cards()).toMatchObject([
          {
            name: "sign-in",
            state: "refused",
            // What it is about stands on that machine only.
            reason:
              "A Jira sign-in needs a person. Its status on the Hub's machine says why.",
          },
        ]);
        await alarmed(programs, { incident: 1, active: 1 });
        // A run that only waits says the same again.
        expectSpawnExit(await hub.renew(), 0);
        expect(await cards()).toHaveLength(1);
        jira.isAdministrator = false;
        hub.pass(MINUTE_MS);
        expectSpawnExit(await hub.renew(), 0);
        expect(await cards()).toEqual([]);
        await alarmed(programs, { incident: 1, active: 0 });

        // Something else has spent the hour: nothing is sent, and the token
        // that passed stays.
        const ask = async () => {
          const answer = await fetch("http://administration/", {
            unix: administrationSocket(databasePath),
            method: "POST",
            body: JSON.stringify({
              command: "jira-sign-in-request",
              actor: "operator",
              instanceId: config.instanceId,
            }),
          });
          return ((await answer.json()) as { code?: string }).code;
        };
        let code = await ask();
        for (let asked = 0; code === undefined && asked < 300; asked += 1)
          code = await ask();
        expect(code).toBe("budget-exhausted");
        hub.pass(LIFE_MS / 2);
        const held = hub.token();
        jira.sent.length = 0;
        const waits = await hub.renew();
        expectSpawnExit(waits, 1);
        expect(waits.stderr).toContain("budget");
        expect(jira.sent).toEqual([]);
        expect(hub.token()).toBe(held);
        expect(await cards()).toEqual([]);
      },
      { ...apis.start, overrides },
    );

    // A configuration that cannot be used is said, and holds nothing back.
    hub.configure({ hub: join(realpathSync(cwd), "none.json") });
    hub.pass(LIFE_MS / 2);
    const lost = await hub.renew();
    expectSpawnExit(lost, 0);
    expect(JSON.parse(lost.stderr)).toMatchObject({
      event: "jira-hub-not-asked",
      code: "invalid-configuration",
      problem: "ENOENT",
    });
    hub.configure({ hub: closed });

    // A second sign-in of this machine is refused while no Hub runs. The next
    // Hub hears of it, whichever of the two runs first.
    const other = jiraSignIn(cwd, jira, server.url.href, "write", hub.root);
    other.configure({ hub: join(realpathSync(cwd), "config.json") });
    expectSpawnExit(
      await other.consent({ args: ["--account", HUB_ACCOUNT] }),
      0,
    );
    hub.pass(4 * MINUTE_MS);
    expectSpawnExit(await hub.renew(), 0);
    other.pass(LIFE_MS / 2);
    jira.permissions = ["DELETE_ISSUES"];
    expectSpawnExit(await other.renew(), 1);
    expect(other.hasToken()).toBe(false);
    await serve(
      async ({ host }) => {
        clock.set(2 * HOLD_MS);
        const programs = enrollment(host);
        expectSpawnExit(await hub.renew(), 0);
        await alarmed(programs, { incident: 2, active: 1 });
      },
      { ...apis.start, overrides },
    );
    // It starts again. The one that is well reports first, and is no all-clear.
    await serve(
      async ({ host }) => {
        // Past the hour whose requests were spent above.
        clock.set(7 * HOLD_MS);
        const programs = enrollment(host);
        for (const one of [hub, other, hub]) {
          expectSpawnExit(await one.renew(), 0);
          await alarmed(programs, { incident: 2, active: 1 });
        }
        jira.permissions = [];
        other.pass(MINUTE_MS);
        expectSpawnExit(await other.renew(), 0);
        await alarmed(programs, { incident: 2, active: 0 });
      },
      { ...apis.start, overrides },
    );
  });
}, 120_000);
