// Scope: the installed Hub while a dispatcher's evidence keeps one Jira project
// stopped: what `bind-source list`, `bind`, `doctor` and Health say of it,
// through a restart, until the operator confirms.
import { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { jiraClaimHub } from "../../packages/dispatcher/src/publisher/jira-claim-hub.ts";
import type { Enrollment } from "../../packages/protocol/src/enrollment-file.ts";
import { createHubClient } from "../../packages/protocol/src/hub-client.ts";
import { signerOf } from "./hub-effects-fixture.ts";
import {
  jiraConfig,
  JIRA_INSTANCE,
  OTHER_PROJECT_ID,
  PROJECT_ID,
} from "./hub-jira-fixture.ts";
import { withProgram } from "./hub-program-install.ts";
import { sendRequest } from "./hub-server-wire.ts";
import { logIn, openSources, withoutRegistry } from "./hub-sources-fixture.ts";
import { frame } from "./hub-viewer-requests.ts";

const VIEWER = "front:alice@example.com";
/** The quarantine of a first start. */
const HOLD_MS = 360_000;
const COMMAND = `main.js bind-source <configuration> confirm ${JIRA_INSTANCE}`;
const issue = {
  workId: `issue:${JIRA_INSTANCE}:${PROJECT_ID}:20001`,
  attempt: 1,
  leaseId: "1".repeat(32),
};

/** The lease of an issue, as a claim of this host leaves it. */
function lease(databasePath: string, { hostId, incarnation }: Enrollment) {
  using db = new Database(databasePath, { readwrite: true });
  // A checkpoint from here would change the main file under the running Hub.
  db.run("PRAGMA wal_autocheckpoint=0");
  db.run("PRAGMA busy_timeout=5000");
  db.run("INSERT INTO work_order VALUES ('work',?,?,1,1,NULL,1,'{}')", [
    issue.workId,
    issue.workId,
  ]);
  db.run("INSERT INTO attempt VALUES ('work',?,1,?,?,1,?,?,NULL,NULL,NULL,1)", [
    issue.workId,
    hostId,
    incarnation,
    issue.leaseId,
    Temporal.Now.instant().epochMilliseconds + 3_600_000,
  ]);
}

test("the list, doctor and Health name a stopped project until the operator confirms", async () => {
  await withProgram(async (program) => {
    const { cwd, config, clock, run, runBeside, serve, enrollment } = program;
    await using apis = await openSources(config.instanceId);
    const tokenFile = join(cwd, "jira-token");
    writeFileSync(tokenFile, "example-jira-access-token\n", { mode: 0o600 });
    const sources = {
      ...withoutRegistry(cwd),
      jira: jiraConfig(tokenFile, { hasTwoProjects: true }),
    };
    const overrides = { sources, ...logIn(config) };
    const start = { ...apis.start, overrides };
    run("provision", overrides);
    writeFileSync(
      join(cwd, "health-reader.json"),
      JSON.stringify({
        capabilities: ["work.read", "health.read"],
        repositories: ["example-owner/sample"],
      }),
    );
    const doctor = async () =>
      (await runBeside("doctor", { overrides })).stdout
        .split("\n")
        .filter((line) => line.includes("jira"));

    let token = "";
    const looks = (host: string, feed: string) => {
      const { administer } = enrollment(host);
      return {
        administer,
        async list() {
          const rows: Record<string, unknown>[] = await administer([
            "bind-source",
            "list",
          ]);
          return rows.filter(({ source }) => /^\d+$/.test(String(source)));
        },
        async cards() {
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
          return sourceReads.filter(({ name }: { name: string }) =>
            name.startsWith("stopped-project"),
          );
        },
      };
    };
    const stopped = [
      {
        source: PROJECT_ID,
        state: "another-hub",
        bindings: "hub",
        project: "PROJ",
        evidence: [
          {
            reason: "unexplained-change",
            id: "88001",
            issue: "the issue with the ID 20001",
            atMs: expect.any(Number),
          },
          {
            reason: "foreign-marker",
            id: "88002",
            issue: "the issue with the ID 20001",
            atMs: expect.any(Number),
          },
        ],
        hint: expect.stringContaining(COMMAND),
      },
      { source: OTHER_PROJECT_ID, state: "served", bindings: "hub" },
    ];
    const card = {
      source: "jira",
      name: "stopped-project PROJ",
      state: "refused",
      readAtMs: null,
      reason: expect.stringContaining(COMMAND),
    };

    const now = () => Temporal.Now.instant().epochMilliseconds;
    const claimHub = (host: Enrollment) =>
      jiraClaimHub(createHubClient(host, { now }, host.recoveryEpoch), () =>
        signerOf(host),
      );
    let enrolled: Enrollment | undefined;

    clock.set(-HOLD_MS);
    await serve(async ({ host, feed }) => {
      clock.set(0);
      const { administer, list, cards } = looks(host, feed);
      for (const project of [PROJECT_ID, OTHER_PROJECT_ID])
        await administer(["bind-source", "bind", project]);
      await administer(["allow", VIEWER, "--scope", "health-reader.json"]);
      const made = ["token", VIEWER, "--class", "human-cli"];
      ({ token } = await administer(made));
      expect(await cards()).toEqual([]);
      expect(await doctor()).toEqual([]);

      const programs = enrollment(host);
      await programs.join();
      const joined: Enrollment = await Bun.file(programs.enrollmentFile).json();
      enrolled = joined;
      lease(config.databasePath, joined);
      const hub = claimHub(joined);
      expect(await hub.facts(issue, [issue.leaseId, "other"])).toMatchObject({
        settled: [],
        knownLeaseIds: [issue.leaseId],
      });
      const evidence = {
        reason: "unexplained-change",
        id: "88001",
        atMs: now(),
      } as const;
      expect(await hub.tell(issue, evidence)).toBe("taken");
      const second = { ...evidence, reason: "foreign-marker", id: "88002" };
      expect(await hub.tell(issue, second as never)).toBe("taken");
      expect(await list()).toEqual(stopped);
      expect(await cards()).toEqual([card]);
      const said = await doctor();
      expect(said).toHaveLength(1);
      for (const part of ["PROJ", "20001", "88001", "88002", COMMAND])
        expect(said[0]).toContain(part);
      expect(
        await administer(["bind-source", "bind", PROJECT_ID], 1),
      ).toStartWith("another-hub: The Jira project PROJ is stopped: ");
    }, start);

    // No Hub runs, so nobody can say it, which is no fault of Jira's.
    expect((await doctor()).join()).toContain("does not say whether");

    await serve(async ({ host, feed }) => {
      const { administer, list, cards } = looks(host, feed);
      expect(await list()).toEqual(stopped);
      expect(await cards()).toEqual([card]);
      // More comes than the Hub keeps, which `doctor` says before the word.
      assert(enrolled);
      const hub = claimHub(enrolled);
      const notListed = expect.stringContaining("The rest is not listed");
      expect((await doctor()).join()).not.toContain("not listed");
      for (let n = 1; n <= 49; n += 1)
        await hub.tell(issue, {
          reason: "foreign-marker",
          id: String(99_000 + n),
          atMs: now(),
        });
      expect(await doctor()).toEqual([notListed]);
      expect(
        await administer(["bind-source", "confirm", JIRA_INSTANCE]),
      ).toMatchObject({
        settled: [{ project: "PROJ", evidence: { length: 50 }, notListed }],
      });
      expect(await list()).toEqual([
        { source: PROJECT_ID, state: "served", bindings: "hub" },
        { source: OTHER_PROJECT_ID, state: "served", bindings: "hub" },
      ]);
      expect(await cards()).toEqual([]);
      expect(await doctor()).toEqual([]);
    }, start);
  });
}, 120_000);
