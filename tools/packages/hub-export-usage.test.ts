// Scope: who gets the tokens and the cost of an attempt in an export: only
// whoever may also read health, as on the dashboard. Everybody else is told that
// they were withheld, so that no reader takes a missing count for zero.
import type { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { runExport } from "../../packages/harness/src/hub/export.ts";
import type { ExportCollection } from "../../packages/protocol/src/hub-export.ts";
import { sourceItemOf } from "../../packages/hub/src/storage/index.ts";
import { onPostgres } from "../design/hub-storage-fixture.ts";
import {
  enrollmentScratch,
  type Scratch,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import { nameOf, signedIn } from "./hub-oidc-fixture.ts";
import { openTeams, teamGroup } from "./hub-teams-fixture.ts";
import {
  ask,
  bearer,
  HOUR,
  issue,
  refused,
  terms,
} from "./hub-viewer-requests.ts";
import {
  client,
  HIDDEN,
  ISSUE,
  openWork,
  SECRETS,
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";
import {
  BOTH,
  type Capabilities,
  EVERYTHING,
  exported,
  type Header,
  page,
  type Rows,
  start,
  tokenOf,
} from "./hub-export-fixture.ts";

const COST = 1_234_567;
const MACHINE = "d".repeat(32);

/** One item's only attempt, with what its agent used and what that cost. */
function keepAttempt(db: Database, workId: string, n: number, now: number) {
  const { partition, item } = sourceItemOf(workId) ?? {};
  const body = (value: unknown) => JSON.stringify(value);
  const source = body(["host", MACHINE]);
  const event = body(["result", workId, 1, "terminal"]);
  db.run(
    `INSERT INTO work_order(p,work_id,target,evidence_rev,evaluation,remaining,eligibility)
      VALUES('work',?,?,1,1,1,'{}')`,
    [workId, body([partition, item])],
  );
  db.run(
    `INSERT INTO offer(p,offer_id,host_id,boot,work_id,grant_rev,evaluation,status,expires_ms,payload)
      VALUES('work',?,?,'boot',?,1,1,'claimed',?,?)`,
    [
      `offer-${n}`,
      MACHINE,
      workId,
      now,
      body({ inputs: [{ partition, target: item }], targets: [] }),
    ],
  );
  db.run(
    `INSERT INTO attempt(p,work_id,attempt_no,host_id,boot,generation,lease_id,expires_ms,terminal,granted_ms)
      VALUES('work',?,1,?,'boot',1,?,?,'failed',?)`,
    [workId, MACHINE, `lease-${n}`, now, now - HOUR],
  );
  db.run(
    `INSERT INTO attempt_recovery(p,work_id,attempt_no,offer_id,grant_rev)
      VALUES('work',?,1,?,1)`,
    [workId, `offer-${n}`],
  );
  db.run(
    `INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
      VALUES('work',?,?,1,?,'launch',?,'digest',1,'settled',?,1)`,
    [
      `launch-${n}`,
      workId,
      String(n).padStart(32, "0"),
      body({
        workflow: "pickup",
        model: "model-a",
        route: { account: "main" },
      }),
      body({
        startedAtMs: now - HOUR,
        appliedProof: { exitedAtMs: now - HOUR / 2 },
      }),
    ],
  );
  db.run(
    `INSERT INTO observation(p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,
        work_id,attempt_no,generation,host_id,run_id,details)
      VALUES('work',?,?,1,?,?,?,'complete',?,1,1,?,?,?)`,
    [
      source,
      event,
      workId,
      now - HOUR / 2,
      now - HOUR / 2,
      workId,
      MACHINE,
      `run-${n}`,
      body({ resultKind: "terminal", outcome: "failed" }),
    ],
  );
  db.run(
    `INSERT INTO token_line(p,source,event_id,revision,ordinal,provider,model,started_ms,ended_ms,
        input_tokens,output_tokens,cache_read,cache_write)
      VALUES('work',?,?,1,0,'provider-a','model-a',?,?,2000,1100,6000,201)`,
    [source, event, now - HOUR, now - HOUR / 2],
  );
  db.run(
    `INSERT INTO charge(p,provider,account_id,charge_id,revision,binding,work_id,occurred_ms,amount_micro,currency)
      VALUES('work','provider-a','acct',?,1,?,?,?,?,'USD')`,
    [`charge-${n}`, workId, workId, now - HOUR / 2, COST],
  );
}

/** The same on SQLite and on PostgreSQL. */
function keepAttempts(hub: TestHub, now: number) {
  storeWork(hub, (db) => {
    // The Hub alone moves its log into the store.
    if (!onPostgres) db.run("PRAGMA wal_autocheckpoint=0");
    for (const [n, workId] of [ISSUE, HIDDEN].entries())
      keepAttempt(db, workId, n + 1, now);
  });
}

async function openUsed(scratch: Scratch) {
  const hub = await openWork(scratch);
  keepAttempts(hub, scratch.clock.now());
  await hub.admin.allowViewer(EVERYTHING);
  return hub;
}

/** Every field that holds a count of tokens or an amount. */
const COUNTS = /Tokens"|confirmedCost|amountMicros|currency|coverage/;
const WITHHELD = [
  {
    collection: "usage",
    needs: "health.read",
    repositories: [WIDGETS.repoId],
  },
] as const;

const RIGHTS = [
  "work.read",
  "health.read",
  "fleet.read",
  "hub.export",
  "teams.configure",
] as const;
type Right = (typeof RIGHTS)[number];

test("each right alone and each pair of them exports what it shows on the dashboard, and no count without health", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openUsed(scratch);
  const setsOf = RIGHTS.flatMap((one, n): Right[][] => [
    [one],
    ...RIGHTS.slice(n + 1).map((other) => [one, other]),
  ]);
  expect(setsOf.length).toBe(15);
  const found: Record<string, readonly string[]> = {};
  for (const [n, rights] of setsOf.entries()) {
    const name = rights.join(" ");
    // Each set has a person of its own, so none runs out of starts.
    const viewer = `front:person${n}@example.com`;
    const made = await hub.admin
      .allowViewer({
        ...EVERYTHING,
        viewer,
        capabilities: rights,
        repositories: [WIDGETS.repoId],
        fleetScope: rights.some((one) => /^(health|fleet)\.read$/.test(one))
          ? "all"
          : "none",
      })
      .then(
        () => tokenOf(hub, viewer, rights),
        (error: unknown) => {
          // Nobody sets up teams without seeing the machines.
          expect(rights).toContain("teams.configure");
          expect(error).toMatchObject({ failure: { code: "outside-scope" } });
        },
      );
    if (!made) continue;
    expect({
      name,
      usage: await start(hub, made.headers, ["usage"]),
    }).toEqual({ name, usage: refused(403, "outside-scope") });
    const begun = await start(hub, made.headers);
    if (begun.status !== 200) {
      expect(begun).toEqual(refused(403, "outside-scope"));
      continue;
    }
    const { header, of, text } = await exported(hub, made.headers);
    found[name] = header.collections;
    expect(of("usage")).toEqual([]);
    expect(text).not.toMatch(COUNTS);
    // Said only to whoever gets the work that the counts are of.
    expect(header.withheld).toEqual(
      header.collections.includes("work") ? WITHHELD : undefined,
    );
  }
  expect(found).toEqual({
    "work.read hub.export": ["work", "attempts", "results"],
    "health.read hub.export": ["health"],
  });

  // The three together.
  const three: Capabilities = ["work.read", "health.read", "hub.export"];
  await hub.admin.allowViewer({ ...terms, capabilities: three });
  const all = await tokenOf(hub, terms.viewer, three);
  const { header, of } = await exported(hub, all.headers);
  expect(header.collections).toEqual([
    "work",
    "attempts",
    "results",
    "usage",
    "health",
  ]);
  expect(header).not.toHaveProperty("withheld");
  expect(of("usage")).toEqual([
    {
      workId: ISSUE,
      repoId: WIDGETS.repoId,
      attempt: 1,
      coverage: "complete",
      streams: [
        {
          inputTokens: 2_000,
          outputTokens: 1_100,
          cacheReadTokens: 6_000,
          cacheWriteTokens: 201,
          reasoningTokens: null,
        },
      ],
      confirmedCost: [{ amountMicros: COST, currency: "USD" }],
    },
  ]);
  // Seeing the machines is not enough, with every other right beside it.
  await hub.admin.allowViewer(EVERYTHING);
  const machines = await tokenOf(hub, terms.viewer, [
    "work.read",
    "fleet.read",
    "hub.export",
    "teams.configure",
  ]);
  const seen = await exported(hub, machines.headers);
  expect(seen.header.collections).toEqual([
    "work",
    "attempts",
    "results",
    "settings",
    "teams",
  ]);
  expect(seen.of("attempts").length).toBe(2);
  expect(JSON.stringify(seen.pages)).not.toMatch(COUNTS);
}, 120_000);

test("a token reads health only if that was named, and the closing line says what it lacks", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openUsed(scratch);
  // Its person may read health, and nobody said that this token may.
  const { token, headers } = await tokenOf(hub, terms.viewer, [
    "work.read",
    "hub.export",
  ]);
  const copy = async (collections?: readonly ExportCollection[]) => {
    const lines: Record<string, unknown>[] = [];
    const error = await runExport(
      client(hub, token),
      collections,
      new AbortController().signal,
      async (text) => {
        lines.push(JSON.parse(text));
      },
    );
    return { lines, error };
  };
  const { lines, error } = await copy();
  expect(error).toBeUndefined();
  expect(lines[0]).toMatchObject({
    kind: "export",
    collections: ["work", "attempts", "results"],
    withheld: [{ ...WITHHELD[0], repositories: BOTH.toSorted() }],
  });
  expect(lines.at(-1)).toMatchObject({
    kind: "end",
    leftOut: 0,
    complete: true,
    withheld: [{ ...WITHHELD[0], repositories: BOTH.toSorted() }],
  });
  expect(JSON.stringify(lines)).not.toMatch(COUNTS);
  // Asked for by name it is refused, and what nobody asked for is not told.
  expect((await copy(["work", "usage"])).error?.payload.code).toBe(
    "outside-scope",
  );
  expect((await start(hub, headers, ["work"])).payload).not.toHaveProperty(
    "withheld",
  );
}, 60_000);

test("the right to read health that ends during an export ends the export", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openUsed(scratch);
  const { token, headers } = await tokenOf(hub, terms.viewer, [
    "work.read",
    "health.read",
    "hub.export",
  ]);
  const narrow = () =>
    hub.admin.allowViewer({
      ...EVERYTHING,
      capabilities: ["work.read", "fleet.read", "hub.export"],
    });
  // Health has a page of its own, after the one of the work.
  const begun = (await start(hub, headers, ["usage", "health"]))
    .payload as unknown as Header;
  const first = (await page(hub, headers, begun.nextCursor))
    .payload as unknown as Rows;
  expect(first.rows.length).toBe(2);
  assert(first.nextCursor);

  // Once the rows of a page were read, and before they are sent.
  const { readViewer } = hub.hub;
  Object.assign(hub.hub, {
    readViewer: async (...args: Parameters<typeof readViewer>) => {
      const read = await readViewer(...args);
      await narrow();
      return read;
    },
  });
  expect(await page(hub, headers, begun.nextCursor)).toEqual(
    refused(403, "grant-changed"),
  );
  Object.assign(hub.hub, { readViewer });
  // Between two pages, and after it was given again.
  for (const cursor of [begun.nextCursor, first.nextCursor])
    expect(await page(hub, headers, cursor)).toEqual(
      refused(403, "grant-changed"),
    );
  expect(await start(hub, headers, ["usage"])).toEqual(
    refused(403, "outside-scope"),
  );
  await hub.admin.allowViewer(EVERYTHING);
  expect(await page(hub, headers, first.nextCursor)).toEqual(
    refused(403, "grant-changed"),
  );

  // The copy that was under way has no closing line.
  const lines: { readonly kind?: string }[] = [];
  const error = await runExport(
    client(hub, token),
    ["usage", "health"],
    new AbortController().signal,
    async (text) => {
      lines.push(JSON.parse(text));
      if (lines.length === 2) await narrow();
    },
  );
  expect(error?.payload.code).toBe("grant-changed");
  expect(lines.map(({ kind }) => kind)).toEqual(["export", "row", "row"]);
}, 60_000);

test("a group's right to read the health of one repository gives no counts of another", async () => {
  const healthOf = (group: string, repoId: string) =>
    teamGroup(group, {
      repositories: [repoId],
      capabilities: ["health.read"],
      fleetScope: "none",
    });
  const widgets = healthOf("widgets-health", WIDGETS.repoId);
  const secrets = healthOf("secrets-health", SECRETS.repoId);
  using scratch = enrollmentScratch();
  await using scene = await openTeams(scratch, { grants: [widgets, secrets] });
  const { hub } = scene;
  keepAttempts(hub, scratch.clock.now());
  const exportAs = async (sub: string, group: string) => {
    const viewer = nameOf(sub);
    const capabilities: Capabilities = [
      "work.read",
      "health.read",
      "hub.export",
    ];
    const allow = (held: Capabilities) =>
      hub.admin.allowViewer({
        ...terms,
        viewer,
        capabilities: held,
        repositories: BOTH,
      });
    await signedIn(hub, sub, [group]);
    await allow(capabilities);
    const { write } = await signedIn(hub, sub, [group]);
    const issued = await ask(
      hub,
      "auth",
      "/feed/tokens/issue",
      write,
      issue("exporter", { capabilities, repositories: BOTH }),
    );
    expect(issued.status).toBe(200);
    // Their own grant keeps the work of both, and no health.
    await allow(["work.read", "hub.export"]);
    return exported(hub, bearer(issued.payload.token), [
      "work",
      "attempts",
      "usage",
    ]);
  };
  const lacks = (repoId: string) => [
    { ...WITHHELD[0], repositories: [repoId] },
  ];
  const one = await exportAs("eve", widgets.group);
  expect(one.header.withheld).toEqual(lacks(SECRETS.repoId));
  expect(new Set(one.of("work").map(({ repoId }) => repoId))).toEqual(
    new Set(BOTH),
  );
  expect(new Set(one.of("usage").map(({ repoId }) => repoId))).toEqual(
    new Set([WIDGETS.repoId]),
  );
  const other = await exportAs("mia", secrets.group);
  expect(other.header.withheld).toEqual(lacks(WIDGETS.repoId));
  expect(other.of("attempts").length).toBe(2);
  expect(other.of("usage").map(({ workId }) => workId)).toEqual([HIDDEN]);
}, 60_000);
