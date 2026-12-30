// Scope: the export of what one viewer may read, over a whole Hub's listeners.
// Who may export at all, what each kind of person gets beside what their page
// shows them, what is in no export, and what ends one that is under way.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020.js";
import { runExport } from "../../packages/harness/src/hub/export.ts";
import { exportRow } from "../../packages/hub/src/adapters/viewer/export-rows.ts";
import { settingRows } from "../../packages/hub/src/program/setting-rows.ts";
import {
  ACTIVE_WORK_HEADER,
  FOLLOWUP_WRITES_HEADER,
  PAUSED_LANE_HEADER,
  PULL_STANDING_HEADER,
  WORK_PARENT_REF_HEADER,
  WORK_TIMING_ACCEPT,
} from "../../packages/protocol/src/contract/entry.ts";
import {
  EXPORT_COLLECTIONS,
  EXPORT_FIELDS,
  EXPORT_ROUTES,
  type ExportFields,
  MAX_EXPORT_ROWS,
} from "../../packages/protocol/src/hub-export.ts";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import {
  LIVE_ITEMS,
  QUEUED_ISSUE,
  REVIEWED_PULL,
} from "./hub-live-size-fixture.ts";
import {
  CANARY,
  HIDDEN_PULL,
  HOST_LABEL,
  openCompany,
} from "./hub-two-people-fixture.ts";
import { ask, frame, HOUR, refused, terms } from "./hub-viewer-requests.ts";
import {
  client,
  HIDDEN,
  keepIssue,
  openWork,
  SECRETS,
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";
import {
  type Row,
  EVERYTHING,
  tokenOf,
  start,
  page,
  type Header,
  type Rows,
  exported,
  openBusy,
  DAMAGE,
} from "./hub-export-fixture.ts";

/** What the page's own read says in the fields an export lists. */
function shown(value: unknown, fields: true | ExportFields): unknown {
  if (Array.isArray(value)) return value.map((one) => shown(one, fields));
  if (typeof value !== "object" || value === null || fields === true)
    return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([field, held]) => {
      const nested = fields[field];
      return nested ? [[field, shown(held, nested)]] : [];
    }),
  );
}

/** A browser of today, which knows every field that a page can show. */
const today = (headers: Record<string, string>) => ({
  ...headers,
  Accept: WORK_TIMING_ACCEPT,
  ...Object.fromEntries(
    [
      WORK_PARENT_REF_HEADER,
      PAUSED_LANE_HEADER,
      FOLLOWUP_WRITES_HEADER,
      PULL_STANDING_HEADER,
      ACTIVE_WORK_HEADER,
      "x-jig-work-run-facts",
      "x-jig-work-attempt-contact",
      "x-jig-attempt-decline",
      "x-jig-shown-occurrence",
      "x-jig-review-open-comments",
      "x-jig-work-change-areas",
      "x-jig-work-identity",
      "x-jig-work-outside",
      "x-jig-host-capacity-reason",
      "x-jig-partial-machine-metrics",
      "x-jig-token-renewals",
      "x-jig-webhook-refusals",
      "x-jig-reviewer-health",
      "x-jig-source-reads",
      "x-jig-account-reasons",
      "x-jig-account-details",
      "x-jig-account-window-duration",
    ].map((name) => [name, "1"]),
  ),
});

/** The rows that this person's own pages read, one item at a time. */
async function onThePage(hub: TestHub, own: Record<string, string>) {
  const headers = today(own);
  const listed = await ask(
    hub,
    "feed",
    "/feed/work/list",
    headers,
    frame("work.list", { filter: { includeRecentlyDone: true }, limit: 200 }),
  );
  const { items } = listed.payload as unknown as { items: Row[] };
  const rows: Row[] = [];
  for (const { workId } of items) {
    const { status, payload } = await ask(
      hub,
      "feed",
      "/feed/work/show",
      headers,
      frame("work.show", { workId }),
    );
    expect(status).toBe(200);
    rows.push((payload as unknown as { row: Row }).row);
  }
  return rows.toSorted((a, b) =>
    String(a.workId) < String(b.workId) ? -1 : 1,
  );
}

test("each kind of person exports what their own page shows, and learns of nothing else", async () => {
  using scratch = enrollmentScratch();
  await using scene = await openCompany(scratch);
  const { hub, runner } = scene;
  await hub.admin.allowViewer(EVERYTHING);
  const bob = "front:bob@example.com";
  await hub.admin.allowViewer({
    ...terms,
    viewer: bob,
    capabilities: ["work.read", "hub.export"],
  });
  const bot = "service:bot";
  await hub.admin.allowViewer({
    ...terms,
    viewer: bot,
    capabilities: ["work.read", "health.read", "hub.export"],
  });
  const reads = ["work.read", "hub.export"] as const;
  const readers = {
    everything: await tokenOf(hub, terms.viewer, [
      ...reads,
      "health.read",
      "fleet.read",
    ]),
    "one repository": await tokenOf(hub, bob, reads),
    "a token cut to one repository": await tokenOf(hub, terms.viewer, reads, [
      WIDGETS.repoId,
    ]),
    service: await tokenOf(hub, bot, [...reads, "health.read"]),
  };
  const hidden = [
    SECRETS.repoId,
    HIDDEN,
    HIDDEN_PULL,
    CANARY.issue,
    CANARY.pull,
  ];
  for (const [kind, { headers }] of Object.entries(readers)) {
    const { of, text, header } = await exported(hub, headers);
    const rows = await onThePage(hub, headers);
    expect({ kind, rows: of("work") }).toEqual({
      kind,
      rows: rows.map((row) => shown(row, EXPORT_FIELDS.work) as Row),
    });
    const isWhole = kind === "everything";
    expect(rows.length).toBe(isWhole ? 4 : 2);
    expect(hidden.filter((fact) => text.includes(fact))).toEqual(
      isWhole ? hidden : [],
    );
    // Neither is a machine that the page does not show, nor what is refused.
    const sees = kind !== "one repository" && isWhole;
    expect(text.includes(runner.hostId)).toBe(sees);
    expect(text.includes(HOST_LABEL)).toBe(sees);
    expect(header.collections).toEqual(
      kind === "everything" || kind === "service"
        ? ["work", "attempts", "results", "usage", "health"]
        : ["work", "attempts", "results"],
    );
    expect(Object.keys(header).join()).not.toMatch(/total|count|hidden/i);
    if (!header.collections.includes("health")) continue;
    const { payload } = await ask(
      hub,
      "feed",
      "/feed/snapshot",
      today(headers),
      frame("viewer.snapshot", { views: ["health"] }),
    );
    const { health } = payload as unknown as { health: Row };
    expect(of("health")).toEqual([shown(health, EXPORT_FIELDS.health) as Row]);
  }
}, 60_000);

test("an export has attempts, results and use, and says of a machine only what its reader sees", async () => {
  using scratch = enrollmentScratch();
  const { hub, runner } = await openBusy(scratch);
  await using _hub = hub;
  const { headers } = await tokenOf(hub, terms.viewer, [
    "work.read",
    "health.read",
    "fleet.read",
    "hub.export",
  ]);
  const { of, pages } = await exported(hub, headers);
  // Open items, those that ended within 14 days, and the two of the fixture.
  expect(of("work").length).toBeGreaterThan(LIVE_ITEMS);
  expect(new Set(of("work").map(({ workId }) => workId)).size).toBe(
    of("work").length,
  );
  expect(pages.length).toBeGreaterThan(5);
  for (const { rows } of pages) {
    expect(rows.length).toBeLessThanOrEqual(MAX_EXPORT_ROWS);
    expect(JSON.stringify(rows).length).toBeLessThan(1024 * 1024);
  }
  const ofQueued = (rows: readonly Row[]) =>
    rows.filter(({ workId }) => workId === QUEUED_ISSUE);
  const attempts = ofQueued(of("attempts"));
  expect(attempts.map(({ attempt }) => attempt)).toEqual([1, 2, 3, 4]);
  expect(attempts[3]).toMatchObject({
    isOpen: true,
    hostId: runner.hostId,
    stage: "pickup",
    model: "model-a",
  });
  expect(ofQueued(of("results")).map(({ outcome }) => outcome)).toEqual([
    "failed",
    "failed",
    "failed",
  ]);
  expect(ofQueued(of("usage"))[0]).toMatchObject({
    streams: [{ provider: "provider-a", inputTokens: 2_000 }],
  });
  const opened = `issue:github.com:1001:${REVIEWED_PULL}`;
  expect(
    of("results").filter(({ workId }) => workId === opened),
  ).toContainEqual(
    expect.objectContaining({
      pullRepoId: WIDGETS.repoId,
      pullNumber: REVIEWED_PULL,
    }),
  );
  // The newest attempt says what the row of its work says.
  const newest = new Map(
    of("attempts").map((row) => [`${row.workId} ${row.attempt}`, row]),
  );
  const { payload } = await ask(
    hub,
    "feed",
    "/feed/work/show",
    today(headers),
    frame("work.show", { workId: opened }),
  );
  const { row } = payload as unknown as { row: Row };
  expect(newest.get(`${opened} ${row.attempt}`)).toMatchObject({
    hostId: row.hostId,
    model: row.agentModel,
    startedAtMs: row.agentStartedAtMs,
    endedAtMs: row.agentEndedAtMs,
  });

  // A reader of the same repository who sees no machine gets the tokens alone.
  const bob = "front:bob@example.com";
  await hub.admin.allowViewer({
    ...terms,
    viewer: bob,
    capabilities: ["work.read", "health.read", "hub.export"],
  });
  const blind = await exported(
    hub,
    (await tokenOf(hub, bob, ["work.read", "health.read", "hub.export"]))
      .headers,
  );
  expect(blind.text).not.toContain(runner.hostId);
  expect(blind.of("results")).toEqual([]);
  expect(ofQueued(blind.of("attempts"))[0]).toEqual({
    workId: QUEUED_ISSUE,
    repoId: WIDGETS.repoId,
    attempt: 1,
    isOpen: false,
  });
  expect(blind.text).not.toContain("model-a");
  expect(ofQueued(blind.of("usage"))[0]?.streams).toEqual([
    {
      inputTokens: 2_000,
      outputTokens: 1_100,
      cacheReadTokens: 6_000,
      cacheWriteTokens: 201,
      reasoningTokens: null,
    },
  ]);

  // Work that also took something from the other repository shows none of it.
  storeWork(hub, (db) => {
    db.run(
      `UPDATE offer SET payload=json_set(payload,'$.inputs[1]',
        json_object('partition','repo:["github.com","1002"]','target','x')) WHERE work_id=?`,
      [QUEUED_ISSUE],
    );
  });
  const cut = await exported(
    hub,
    (
      await tokenOf(
        hub,
        terms.viewer,
        ["work.read", "health.read", "fleet.read", "hub.export"],
        [WIDGETS.repoId],
      )
    ).headers,
  );
  for (const collection of ["attempts", "results", "usage"] as const) {
    expect(ofQueued(cut.of(collection))).toEqual([]);
    expect(cut.of(collection).length).toBeGreaterThan(0);
  }
  expect(cut.text).not.toMatch(/withheld":|hidden|purged/);
}, 120_000);

const MARK = "marked-never-in-an-export";
test("a row has the listed fields alone, at every depth", () => {
  const issue = { namespace: "1001", issueId: "7", body: MARK };
  expect(
    exportRow("work", {
      workId: "one",
      // Listed as a value, so nothing comes along inside it.
      title: { text: MARK },
      issueLabels: ["bug", { name: MARK }, [MARK]],
      issueRef: issue,
      blockedBy: [issue],
      addedLater: MARK,
    }),
  ).toEqual({
    collection: "work",
    row: {
      workId: "one",
      issueLabels: ["bug"],
      issueRef: { namespace: "1001", issueId: "7" },
      blockedBy: [{ namespace: "1001", issueId: "7" }],
    },
  });
});

test("the described row allows what the Hub's own check allows", () => {
  const { check, schema } = EXPORT_ROUTES["export.page"].replies[0];
  const described = new Ajv2020({ strict: false }).compile(
    schema?.() as object,
  );
  const digest = `sha256:${"0".repeat(64)}`;
  const holds = (row: Record<string, unknown>) => {
    const reply = {
      kind: "export.page",
      v: 1,
      id: "one",
      replyTo: "two",
      payload: {
        exportId: "three",
        grantRevision: 1,
        grantExpiresAtMs: 0,
        scopeDigest: digest,
        serverTimeMs: 0,
        rows: [{ collection: "work", row }],
        leftOut: [],
        nextCursor: null,
      },
    };
    return [described(reply), check(reply)];
  };
  const issue = { namespace: "1001", issueId: "7" };
  for (const row of [
    { workId: "one", issueLabels: ["bug"], issueRef: issue },
    { blockedBy: [issue, issue] },
    { blockedBy: [], issueRef: null },
  ])
    expect({ row, holds: holds(row) }).toEqual({ row, holds: [true, true] });
  for (const row of [
    { blockedBy: [{ ...issue, secret: MARK }] },
    { blockedBy: [[issue]] },
    { issueLabels: [{ name: MARK }] },
    { issueRef: { secret: MARK } },
    { secret: MARK },
  ])
    expect({ row, holds: holds(row) }).toEqual({ row, holds: [false, false] });
});

test("a page that is refused is asked for again when the Hub said", async () => {
  const asked: number[] = [];
  const reply = (payload: object) => ({ ok: true, reply: { payload } });
  const error = await runExport(
    {
      hello: () => Promise.resolve(reply({})),
      call: (operation: string) => {
        if (operation === "export.start")
          return Promise.resolve(reply({ exportId: "one", nextCursor: "a" }));
        asked.push(performance.now());
        return Promise.resolve(
          asked.length > 1
            ? reply({ rows: [], leftOut: [], nextCursor: null })
            : {
                ok: false,
                error: {
                  payload: { code: "hub-busy", reason: "busy" },
                  meta: { retryMs: 700 },
                },
              },
        );
      },
    } as unknown as Parameters<typeof runExport>[0],
    undefined,
    new AbortController().signal,
    () => Promise.resolve(),
  );
  expect(error).toBeUndefined();
  const [first = 0, second = 0] = asked;
  // Without what the Hub said, it would wait 200 ms at most.
  expect(second - first).toBeGreaterThanOrEqual(690);
});

test("the term of a device's notices is told as the Hub uses it", () => {
  const term = (file: Record<string, unknown>) =>
    settingRows(file).find(({ name }) => name === "pushFrontTermDays");
  const told = { name: "pushFrontTermDays", source: "default" } as const;
  for (const authMode of ["front", "both"])
    expect(term({ authMode })).toEqual({ ...told, value: 7 });
  // A Hub that trusts no front gives no device a term.
  expect(term({ authMode: "hub" })).toEqual({ ...told, value: 0 });
});

test("what an export leaves out is in no row, wherever it is stored", async () => {
  using scratch = enrollmentScratch();
  const { hub, runner } = await openBusy(scratch);
  await using _hub = hub;
  const { headers, token, tokenId } = await tokenOf(hub, terms.viewer, [
    "work.read",
    "health.read",
    "fleet.read",
    "hub.export",
    "teams.configure",
  ]);
  await hub.admin.issueToken({
    viewer: terms.viewer,
    tokenClass: "human-cli",
    label: MARK,
    lifetimeMs: HOUR,
  });
  const session = await hub.viewers.openSession("front:alice:40example.com");
  await keepIssue(hub, QUEUED_ISSUE, scratch.clock.now() - 1_000, {
    title: "Issue with a comment",
  });
  expect(
    await hub.admin.setTeam({
      teamId: "north",
      groups: ["north-people"],
      hostIds: [],
      actor: MARK,
    }),
  ).toMatchObject({ team: "north" });
  // Every place that keeps text: prompts, proposals, diffs, errors, accounts.
  storeWork(hub, (db) => {
    // The Hub alone moves its log into the store.
    db.run("PRAGMA wal_autocheckpoint=0");
    const plant = (statement: string) =>
      expect(db.run(statement).changes).toBeGreaterThan(0);
    plant(
      `UPDATE offer SET payload=json_set(payload,'$.prompt','${MARK}','$.order','${MARK}')`,
    );
    plant(
      `UPDATE attempt SET proposal=json_object('version',1,'body','${MARK}','diff','${MARK}')
        WHERE p='work' AND terminal IS NOT NULL`,
    );
    plant(
      `UPDATE effect SET target_body=json_set(target_body,'$.route.account','${MARK}',
        '$.prompt','${MARK}','$.cwd','/home/${MARK}') WHERE effect_kind='launch'`,
    );
    plant(
      `UPDATE effect SET evidence=json_set(evidence,'$.log','${MARK}','$.path','/home/${MARK}')
        WHERE evidence IS NOT NULL`,
    );
    plant(
      `UPDATE observation SET details=json_set(details,'$.summary','${MARK}','$.error','${MARK}') WHERE p='work'`,
    );
  });
  const { of, text, header } = await exported(hub, headers);
  expect(header.collections).toEqual(EXPORT_COLLECTIONS);
  for (const collection of EXPORT_COLLECTIONS)
    expect(of(collection).length).toBeGreaterThan(0);
  const secrets = [
    MARK,
    "marked-",
    token,
    tokenId,
    session.token,
    "/home/",
    "/etc/",
    "/run/",
    "alice",
    ...hub.hub
      .tokensOf("front:alice:40example.com", scratch.clock.now())
      .map(({ secretHash }) => secretHash),
  ];
  expect(secrets.filter((secret) => text.includes(secret))).toEqual([]);
  // Also with a machine shown, its key and its boot are not.
  expect(text).toContain(runner.hostId);

  // The header says so, and a setting with a secret has its name alone.
  expect(header.leftOut).toEqual(
    expect.arrayContaining(["secrets", "tokens", "prompts", "diffs"]),
  );
  const settings = of("settings");
  for (const name of [
    "oidc.clientSecretFile",
    "signingKeyFile",
    "databaseUrlFile",
    "listeners",
  ])
    expect(settings).toContainEqual({ name, source: "file", withheld: true });
  expect(settings).toContainEqual({
    name: "oidc.issuer",
    value: "https://company.example.test",
    source: "file",
  });
  expect(settings).toContainEqual({
    name: "serviceWorker",
    value: true,
    source: "default",
  });
  expect(of("teams")).toEqual([
    {
      team: "north",
      groups: ["north-people"],
      machines: [],
      status: "active",
      revision: 1,
    },
  ]);
}, 120_000);

test("only a token made for exporting exports, and only what it may read", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await hub.admin.allowViewer(EVERYTHING);
  // Its person may, and nobody said that this token may.
  const plain = await tokenOf(hub, terms.viewer);
  expect(await start(hub, plain.headers)).toEqual(
    refused(403, "outside-scope"),
  );
  const configures = await tokenOf(hub, terms.viewer, [
    "fleet.read",
    "teams.configure",
  ]);
  expect(await start(hub, configures.headers)).toEqual(
    refused(403, "outside-scope"),
  );
  const reads = await tokenOf(hub, terms.viewer, ["work.read", "hub.export"]);
  for (const collection of ["health", "settings", "teams"] as const)
    expect(await start(hub, reads.headers, ["work", collection])).toEqual(
      refused(403, "outside-scope"),
    );
  // Settings and teams also need sight of the whole fleet by the same token,
  // so no token sets up teams without it.
  await expect(
    tokenOf(hub, terms.viewer, ["hub.export", "teams.configure"]),
  ).rejects.toMatchObject({ failure: { code: "outside-scope" } });
  const sees = await tokenOf(hub, terms.viewer, ["hub.export", "fleet.read"]);
  for (const collection of ["settings", "teams"] as const)
    expect(await start(hub, sees.headers, [collection])).toEqual(
      refused(403, "outside-scope"),
    );
  const nothing = await tokenOf(hub, terms.viewer, ["hub.export"]);
  expect(await start(hub, nothing.headers)).toEqual(
    refused(403, "outside-scope"),
  );
  // None of that is in the history, and what began is.
  expect(hub.admin.exports()).toEqual([]);
  const { header } = await exported(hub, reads.headers, ["attempts", "work"]);
  expect(hub.admin.exports()).toEqual([
    {
      version: 1,
      exportId: header.exportId,
      principalId: "front:alice:40example.com",
      tokenId: reads.tokenId,
      collections: ["work", "attempts"],
      startedAtMs: scratch.clock.now(),
    },
  ]);
  // The history is kept, so one viewer cannot fill it.
  for (let n = 1; n < 12; n++)
    expect(await start(hub, reads.headers)).toMatchObject({ status: 200 });
  expect(await start(hub, reads.headers)).toMatchObject({
    status: 429,
    payload: { code: "rate-limited" },
    retryMs: HOUR,
  });
}, 60_000);

test("a place in an export serves only its token, its grant and its Hub", async () => {
  using scratch = enrollmentScratch();
  const { hub } = await openBusy(scratch);
  await using _hub = hub;
  const rights = ["work.read", "hub.export"] as const;
  const own = await tokenOf(hub, terms.viewer, rights);
  const other = await tokenOf(hub, terms.viewer, rights);
  const bob = "front:bob@example.com";
  await hub.admin.allowViewer({ ...terms, viewer: bob, capabilities: rights });
  const his = await tokenOf(hub, bob, rights);
  const begun = (await start(hub, own.headers)).payload as unknown as Header;
  const first = await page(hub, own.headers, begun.nextCursor);
  const { nextCursor } = first.payload as unknown as Rows;
  assert(nextCursor);
  for (const { headers } of [other, his])
    expect(await page(hub, headers, nextCursor)).toEqual(
      refused(400, "cursor-invalid"),
    );
  // Nor is a place that another call gave.
  const seen = await ask(
    hub,
    "feed",
    "/feed/snapshot",
    own.headers,
    frame("viewer.snapshot", { views: ["work"] }),
  );
  const { cursor: elsewhere } = seen.payload as unknown as { cursor: string };
  expect(await page(hub, own.headers, elsewhere)).toEqual(
    refused(400, "cursor-invalid"),
  );

  // An hour after the start, no place of it is good any more.
  const late = (await start(hub, other.headers)).payload as unknown as Header;
  scratch.advance(HOUR - 1);
  expect(await page(hub, other.headers, late.nextCursor)).toMatchObject({
    status: 200,
  });
  scratch.advance(1);
  expect(await page(hub, other.headers, late.nextCursor)).toEqual(
    refused(400, "cursor-invalid"),
  );
  const again = (await start(hub, own.headers)).payload as unknown as Header;
  const following = (await page(hub, own.headers, again.nextCursor))
    .payload as unknown as Rows;
  assert(following.nextCursor);

  // Fewer repositories: the next page is refused, whichever page it is.
  await hub.admin.allowViewer({
    ...EVERYTHING,
    repositories: [WIDGETS.repoId],
  });
  for (const cursor of [again.nextCursor, following.nextCursor])
    expect(await page(hub, own.headers, cursor)).toEqual(
      refused(403, "grant-changed"),
    );
  // Given again, the old places stay closed.
  await hub.admin.allowViewer(EVERYTHING);
  expect(await page(hub, own.headers, again.nextCursor)).toEqual(
    refused(403, "grant-changed"),
  );
  await hub.admin.revokeToken({ tokenId: own.tokenId });
  expect((await page(hub, own.headers, nextCursor)).status).toBe(401);
}, 60_000);

test("one page at a time for a viewer and two for the Hub, and none is in the way of a reader", async () => {
  using scratch = enrollmentScratch();
  const { hub } = await openBusy(scratch);
  await using _hub = hub;
  const rights = ["work.read", "hub.export"] as const;
  const asking: { headers: Record<string, string>; cursor: string }[] = [];
  for (const name of ["alice", "bob", "carol"]) {
    const viewer = `front:${name}@example.com`;
    await hub.admin.allowViewer({ ...terms, viewer, capabilities: rights });
    const { headers } = await tokenOf(hub, viewer, rights);
    const { payload } = await start(hub, headers);
    asking.push({ headers, cursor: (payload as unknown as Header).nextCursor });
  }
  const [alice, bob, carol] = asking;
  assert(alice && bob && carol);
  const next = ({ headers, cursor }: typeof alice) =>
    page(hub, headers, cursor);
  // Another reader is under way, so both pages that are let in wait for it.
  const gate = Promise.withResolvers<void>();
  const readingStarted = Promise.withResolvers<void>();
  const reading = hub.hub.readViewer(scratch.clock.now(), () => {
    readingStarted.resolve();
    return gate.promise;
  });
  const { readViewer } = hub.hub;
  const { verifyAccess } = hub.viewers;
  const waiting: ReturnType<typeof next>[] = [];
  await using _open = {
    async [Symbol.asyncDispose]() {
      Object.assign(hub.hub, { readViewer });
      Object.assign(hub.viewers, { verifyAccess });
      gate.resolve();
      await Promise.allSettled([reading, ...waiting]);
    },
  };
  await Promise.race([readingStarted.promise, reading]);
  // Wait for Alice to enter the Hub's reader queue before Bob starts, so the
  // arrival order between the two waiting exports is certain.
  const aliceQueued = Promise.withResolvers<void>();
  Object.assign(hub.hub, {
    readViewer: (...args: Parameters<typeof readViewer>) => {
      const read = readViewer(...args);
      aliceQueued.resolve();
      return read;
    },
  });
  const alicePage = next(alice);
  waiting.push(alicePage);
  try {
    await Promise.race([aliceQueued.promise, alicePage]);
  } finally {
    Object.assign(hub.hub, { readViewer });
  }
  // Wait for Bob to hold the second page slot before checking the limits.
  const bobEntered = Promise.withResolvers<void>();
  Object.assign(hub.viewers, {
    verifyAccess: (...args: Parameters<typeof verifyAccess>) => {
      const checked = verifyAccess(...args);
      if (args[0].principalId === "front:bob:40example.com")
        bobEntered.resolve();
      return checked;
    },
  });
  const bobPage = next(bob);
  waiting.push(bobPage);
  try {
    await Promise.race([bobEntered.promise, bobPage]);
  } finally {
    Object.assign(hub.viewers, { verifyAccess });
  }
  expect(await next(alice)).toMatchObject({
    status: 429,
    payload: { code: "rate-limited" },
    retryMs: 1_000,
  });
  expect(await next(carol)).toMatchObject({
    status: 503,
    payload: { code: "hub-busy" },
    retryMs: 1_000,
  });
  // A person's page comes: the export that would be before it leaves.
  const person = hub.hub.readViewer(scratch.clock.now(), async () => "read");
  expect(await alicePage).toMatchObject({
    status: 503,
    payload: { code: "hub-busy" },
    retryMs: 250,
  });
  gate.resolve();
  await reading;
  expect(await person).toBe("read");
  expect(await bobPage).toMatchObject({ status: 200 });
  // Nothing stays taken.
  for (const one of asking)
    expect(await next(one)).toMatchObject({ status: 200 });
}, 60_000);

test("a page ends at 200 rows and at 1 MiB, also inside one item", async () => {
  using scratch = enrollmentScratch();
  const { hub } = await openBusy(scratch);
  await using _hub = hub;
  // One item with 300 attempts.
  storeWork(hub, (db) => {
    db.transaction(() => {
      for (let n = 5; n <= 300; n++) {
        const at = [n, QUEUED_ISSUE] as const;
        db.run(
          `INSERT INTO attempt(p,work_id,attempt_no,host_id,boot,generation,lease_id,expires_ms,terminal,granted_ms)
            SELECT p,work_id,?1,host_id,boot,generation,lease_id||'-'||?1,expires_ms,'failed',granted_ms
            FROM attempt WHERE p='work' AND work_id=?2 AND attempt_no=1`,
          [...at],
        );
        db.run(
          `INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
            SELECT p,reservation||'-'||?1,work_id,?1,printf('%032x',900000+?1),effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms
            FROM effect WHERE p='work' AND work_id=?2 AND attempt_no=1 AND effect_kind='launch'`,
          [...at],
        );
      }
    })();
  });
  const { headers } = await tokenOf(hub, terms.viewer, [
    "work.read",
    "fleet.read",
    "hub.export",
    "teams.configure",
  ]);
  const { of, pages } = await exported(hub, headers, ["attempts", "results"]);
  const numbers = (collection: "attempts" | "results") =>
    of(collection)
      .filter(({ workId }) => workId === QUEUED_ISSUE)
      .map(({ attempt }) => attempt);
  const all = Array.from({ length: 300 }, (_, index) => index + 1);
  expect(numbers("attempts")).toEqual(all);
  expect(numbers("results")).toEqual(all.filter((n) => n !== 4));
  expect(Math.max(...pages.map(({ rows }) => rows.length))).toBe(200);

  // The second page is full with the last row of an item: what follows is on
  // the third, and nothing is passed over.
  const exact = await exported(hub, headers, ["attempts"]);
  expect(exact.pages[1]?.rows.length).toBe(200);
  const each = Object.values(
    Object.groupBy(exact.of("attempts"), ({ workId }) => String(workId)),
  ).map((rows) => rows?.length);
  expect(each.slice(0, 126)).toEqual([300, ...Array(125).fill(4)]);

  // Teams with long group values reach the limit in bytes first.
  const groups = (team: number) =>
    Array.from({ length: 20 }, (_, n) =>
      `${team}-${n}-`.padEnd(256, "\u754c"),
    ).sort();
  for (let team = 10; team < 90; team++)
    await hub.admin.setTeam({
      teamId: `team-${team}`,
      groups: groups(team),
      hostIds: [],
      actor: "operator",
    });
  const teams = await exported(hub, headers, ["teams"]);
  expect(teams.of("teams").map(({ team }) => team)).toEqual(
    Array.from({ length: 80 }, (_, index) => `team-${index + 10}`),
  );
  expect(teams.pages.length).toBe(2);
  for (const one of teams.pages)
    expect(Buffer.byteLength(JSON.stringify(one))).toBeLessThan(1024 * 1024);
}, 120_000);

test("jig hub export ends with a closing line only when it has everything", async () => {
  using scratch = enrollmentScratch();
  const { hub } = await openBusy(scratch);
  await using _hub = hub;
  const { token } = await tokenOf(hub, terms.viewer, [
    "work.read",
    "health.read",
    "hub.export",
  ]);
  const run = async (
    after: (lines: number) => Promise<unknown> | undefined,
  ): Promise<{
    lines: Record<string, unknown>[];
    error: Awaited<ReturnType<typeof runExport>>;
  }> => {
    const lines: Record<string, unknown>[] = [];
    const error = await runExport(
      client(hub, token),
      ["work", "usage"],
      new AbortController().signal,
      async (text) => {
        lines.push(JSON.parse(text));
        await after(lines.length);
      },
    );
    // A disk that stalls can hold up the start, which the command leaves to
    // its caller to ask again.
    const code = error?.payload.code ?? "";
    if (lines.length || !["deadline-passed", "rate-limited"].includes(code))
      return { lines, error };
    await Bun.sleep(500);
    return await run(after);
  };
  const whole = await run(() => undefined);
  expect(whole.error).toBeUndefined();
  const [header, ...rows] = whole.lines;
  const end = rows.pop();
  expect(header).toMatchObject({
    kind: "export",
    collections: ["work", "usage"],
  });
  expect(header).not.toHaveProperty("nextCursor");
  // Nothing was withheld, so neither line says so.
  expect(header).not.toHaveProperty("withheld");
  expect(end).not.toHaveProperty("withheld");
  expect(rows.every(({ kind }) => kind === "row")).toBe(true);
  expect(end).toMatchObject({
    kind: "end",
    rows: rows.length,
    leftOut: 0,
    complete: true,
    exportId: header?.exportId,
  });

  storeWork(hub, (db) => {
    db.run("PRAGMA wal_autocheckpoint=0");
    db.run(DAMAGE["an offer without its content"][0], [QUEUED_ISSUE]);
  });
  const damaged = await run(() => undefined);
  expect(damaged.error?.payload.code).toBe("internal-defect");
  expect(damaged.lines).toContainEqual({
    kind: "left-out",
    workId: QUEUED_ISSUE,
  });
  expect(damaged.lines.at(-1)).toMatchObject({
    kind: "end",
    leftOut: 1,
    complete: false,
  });

  const broken = await run((lines) =>
    lines === 10
      ? hub.admin.allowViewer({ ...EVERYTHING, repositories: [WIDGETS.repoId] })
      : undefined,
  );
  expect(broken.error?.payload.code).toBe("grant-changed");
  expect(broken.lines.length).toBeGreaterThan(9);
  expect(broken.lines.some(({ kind }) => kind === "end")).toBe(false);
}, 60_000);
