// Scope: the check for damaged rows about viewers that a Hub makes once it has
// started: what it finds on either engine, what it logs and what it leaves out
// of the log, and that a stop does not wait for it.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { startViewerRowCheck } from "../../packages/hub/src/program/viewer-row-check.ts";
import type { LogInput } from "../../packages/hub/src/core/log-record.ts";
import {
  openPostgresStorage,
  provisionPostgres,
} from "../../packages/hub/src/storage/postgres/connection.ts";
import { viewerRowReads } from "../../packages/hub/src/storage/viewer-rows.ts";
import { instance } from "../design/hub-storage-fixture.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { withProgram } from "./hub-program-install.ts";
import {
  browser,
  issue,
  refreshOf,
  signIn,
  terms,
  tokens,
} from "./hub-viewer-requests.ts";
import { openWork, storeWork } from "./hub-work-fixture.ts";
import { disposableDatabase } from "./postgres-test-database.ts";

const address = process.env.JIG_HUB_POSTGRES_TEST_URL;
const PRIVATE = "private-person@example.com";
const turn = () => Promise.resolve();

const event = (
  family: string,
  entity: string,
  revision: number,
  body: string,
) =>
  `INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
   VALUES ('directory','${family}','${entity}',${revision},'${PRIVATE}',1,'${body}')`;
const credential = (id: string, kind: string, body: string, endsAtMs = 9) =>
  `INSERT INTO credential(p,credential_id,subject,secret_hash,kind,scope_body,expires_ms)
   VALUES ('directory','${id}','${PRIVATE}','hash-${id}','${kind}','${body}',${endsAtMs})`;
const request = (id: string, actor: string, body: string) =>
  `INSERT INTO control_request(p,request_id,target,action,actor,revision,arguments)
   VALUES ('work','${id}','topic','hold','${actor}',1,'${body}')`;

const grant = (accounts: string) =>
  `{"version":1,"status":"active","principalId":"p","principalKind":"human","repositories":[],"capabilities":[],"fleetScope":"none","expiresAtMs":1,"grantRevision":1,${accounts}}`;
const mapping = (group: string) =>
  `{"version":1,"digest":"d","grants":[${group}]}`;
const GRANT =
  '{"group":"ops","repositories":"all","capabilities":["work.read"],"fleetScope":"none"}';
const team = (teamId: string, hostIds: string) =>
  `{"version":1,"status":"active","revision":1,"actor":"operator","teamId":"${teamId}","groups":["ops"],"hostIds":${hostIds}}`;
const token = (rotation: string, more = "") =>
  `{"tokenClass":"cli","label":"laptop","repositories":[],"capabilities":[],"createdAtMs":1,"renewedUntilMs":2,"grantRevision":1,"requestKey":"key","rotation":${rotation}${more}}`;
const forAgent = (more: string) =>
  `,"forAgent":{"createTopics":true,"topics":["topic"]${more}}`;
const ROTATION = '{"successorId":"next","grantRevision":1,"graceEndsAtMs":2}';

/** Rows that a reader can't read, or would misread, and some that it can. */
const ROWS = [
  // Cut in the middle, of a release to come, and without its repositories.
  event("viewer", "cut", 1, `{"version":1,"email":"${PRIVATE}`),
  event("viewer", "later", 1, '{"version":2}'),
  event("viewer", "short", 1, '{"version":1,"status":"active"}'),
  // Whole but for the accounts of the person.
  event("viewer", "accounts", 1, grant('"workIdentities":42')),
  event("viewer", "logins", 1, grant('"forgeLogins":{"sample":7}')),
  event("viewer", "since", 1, grant('"unchangedSince":-1')),
  event("viewer", "known", 1, grant('"forgeLogins":{"sample":"alice"}')),
  // Only the newest record of a person counts.
  event("viewer-profile", "mended", 1, PRIVATE),
  event("viewer-profile", "mended", 2, '{"version":1}'),
  event("viewer-profile", "broken", 1, '{"version":1}'),
  event("viewer-profile", "broken", 2, `{"version":1,"email":["${PRIVATE}"]}`),
  // A list of grants that holds none, and one without its repositories.
  event("group-grants", "empty", 1, mapping("null")),
  event("group-grants", "partial", 1, mapping('{"group":"ops"}')),
  event("group-grants", "whole", 1, mapping(GRANT)),
  event("team", "whole", 1, team("whole", '["host"]')),
  event("team", "machine", 1, team("machine", '"host"')),
  event("team", "later", 1, '{"version":2}'),
  credential("token", "viewer-token", '{"label":"laptop"}'),
  credential("turned", "viewer-token", token('{"successorId":"next"}')),
  credential("rotated", "viewer-token", token(ROTATION)),
  // Of an agent: whole, without its topics, and with a term of a later release.
  credential("agent", "viewer-token", token(ROTATION, forAgent(""))),
  credential(
    "topicless",
    "viewer-token",
    token(ROTATION, ',"forAgent":{"createTopics":true}'),
  ),
  credential(
    "limited",
    "viewer-token",
    token(ROTATION, forAgent(',"operations":[]')),
  ),
  credential("session", "viewer-session", "null"),
  // Its end is no time.
  credential("endless", "viewer-session", '{"signedInAtMs":1}', -1),
  credential("open", "viewer-session", '{"signedInAtMs":1}'),
  // A host's credential is no viewer's.
  credential("host", "host", PRIVATE),
  request("damaged", PRIVATE, `{"${PRIVATE}`),
  // An administrator's hold has an empty body, and the Hub's own is no request.
  request("administrator", "operator", "{}"),
  request("own", "hub", '{"attempt":1}'),
];
const FOUND = {
  grant: 6,
  profile: 1,
  "group-mapping": 2,
  team: 2,
  session: 2,
  token: 4,
  request: 1,
};
const MAPPING = event("group-grants", "oidc", 1, `["${PRIVATE}"]`);

test("a store that the Hub wrote has no damaged row, and each damaged one counts under its kind", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "work.operate", "work.merge"],
    forgeLogin: "alice",
  });
  const alice = await browser(hub);
  const { payload } = await tokens(hub, alice, "issue", issue("cli"));
  // The token that a refresh replaced keeps a record of that.
  const refreshed = await tokens(
    hub,
    alice,
    "refresh",
    refreshOf(payload.tokenId, "refresh"),
  );
  expect(refreshed.status).toBe(200);
  await signIn(hub);
  await hub.hub.adoptGroupGrants(
    [
      {
        group: "ops",
        repositories: "all",
        capabilities: ["work.read"],
        fleetScope: "none",
      },
    ],
    { issuer: "https://issuer.example", groupClaim: "groups" },
  );
  expect(await hub.hub.damagedViewerRows(turn)).toEqual(new Map());
  storeWork(hub, (db) => {
    const stored = JSON.stringify(
      db.query("SELECT scope_body FROM credential").all(),
    );
    expect(stored).toContain("graceEndsAtMs");
    for (const row of ROWS) db.run(row);
  });
  expect(Object.fromEntries(await hub.hub.damagedViewerRows(turn))).toEqual(
    FOUND,
  );
});

test.skipIf(!address)(
  "PostgreSQL gives the same count",
  async () => {
    await using database = await disposableDatabase(
      address ?? "",
      "storage",
      [],
      "C",
    );
    const config = { url: database.url.href, instance, timeoutMs: 5_000 };
    await provisionPostgres(config);
    using store = await openPostgresStorage(config);
    const { damagedViewerRows } = viewerRowReads(store.db);
    expect(await damagedViewerRows(turn)).toEqual(new Map());
    for (const row of [...ROWS, MAPPING]) await database.owner.unsafe(row);
    expect(Object.fromEntries(await damagedViewerRows(turn))).toEqual({
      ...FOUND,
      "group-mapping": 3,
    });
  },
  60_000,
);

test("every row of a store larger than one read is checked once", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  storeWork(hub, (db) =>
    db.transaction(() => {
      for (let n = 0; n < 1_001; n++) {
        const id = String(n).padStart(4, "0");
        db.run(event("viewer-profile", id, 1, n % 2 ? "{}" : '{"version":1}'));
        db.run(credential(`bulk-${id}`, "viewer-session", "{}"));
      }
    })(),
  );
  let turns = 0;
  const damaged = await hub.hub.damagedViewerRows(async () => {
    turns += 1;
  });
  expect(Object.fromEntries(damaged)).toEqual({ profile: 500, session: 1_001 });
  expect(turns).toBe(1 + 3 + 1 + 1 + 3 + 1);
});

test("a check that cannot read logs why, and a stop ends one that goes on", async () => {
  const lines: LogInput[] = [];
  const log = (line: LogInput) => lines.push(line);
  const refused = startViewerRowCheck(
    {
      damagedViewerRows: () => Promise.reject(new Error(PRIVATE)),
    },
    { log },
  );
  await refused[Symbol.asyncDispose]();
  expect(lines.splice(0)).toEqual([
    {
      level: "error",
      event: "hub.viewer-rows-damaged",
      fields: { code: "storage-error" },
    },
  ]);
  const endless = startViewerRowCheck(
    {
      async damagedViewerRows(turn) {
        for (;;) await turn();
      },
    },
    { log },
  );
  await endless[Symbol.asyncDispose]();
  expect(lines).toEqual([]);
});

test("the installed Hub logs damaged viewer rows after its start, and serves", async () => {
  await withProgram(async ({ cwd, config, run, serve }) => {
    const overrides = {
      recoveryLogPath: join(cwd, "recovery.sqlite"),
      recoveryUrlFile: undefined,
      recoveryOperatorUrlFile: undefined,
    };
    run("provision", overrides);
    const ready = async ({ feed }: { readonly feed: string }) =>
      expect((await fetch(new URL("/ready", feed))).status).toBe(200);
    const found = (logs: Awaited<ReturnType<typeof serve>>) => {
      expect(JSON.stringify(logs)).not.toContain("private-person");
      return logs
        .filter((line) => line.event === "hub.viewer-rows-damaged")
        .map((line) => line.fields);
    };
    expect(found(await serve(ready, { overrides }))).toEqual([]);
    {
      using db = new Database(config.databasePath, { readwrite: true });
      for (const row of ROWS) db.run(row);
    }
    const logs = await serve(ready, { overrides });
    expect(found(logs)).toEqual(
      Object.entries(FOUND).map(([kind, rows]) => ({
        code: "invalid-database",
        kind,
        rows,
      })),
    );
    // The start is over before the check begins.
    const order = logs.map(({ event }) => event);
    expect(order.indexOf("hub.started")).toBeLessThan(
      order.indexOf("hub.viewer-rows-damaged"),
    );

    // The start itself reads the group mapping, and refuses a damaged one.
    {
      using db = new Database(config.databasePath, { readwrite: true });
      db.run(MAPPING);
    }
    const output = run("start", overrides, "internal-defect");
    expect(output).not.toContain("private-person");
    expect(output).toContain(
      '"fields":{"code":"invalid-database","kind":"group-mapping","rows":3}',
    );
  });
}, 60_000);
