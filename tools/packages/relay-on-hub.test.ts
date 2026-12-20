// Scope: Relay's own client before a whole Hub, through the trusted front: what
// the page asks for is what this Hub answers, changes arrive by themselves, and
// the page gets over a restart, a restored Hub and a narrower grant.
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { expect, test } from "bun:test";
import {
  type LiveState,
  LiveViewer,
} from "../../packages/app/src/live-viewer.ts";
import { ViewerProtocol } from "../../packages/app/src/protocol.ts";
import { createFront } from "../../packages/front/src/front.ts";
import { browser } from "../../packages/app/src/__tests__/binding.ts";
import { sortFields } from "../../packages/app/src/query.ts";
import type { WorkListRequest } from "../../packages/protocol/src/contract/entry.ts";
import { viewerPart1 } from "../../packages/protocol/src/contract/definitions/viewer-1.ts";
import {
  enrollmentScratch,
  FRONT_SECRET,
  openHub,
  ORIGIN,
} from "./hub-enrollment-fixture.ts";
import { terms } from "./hub-viewer-requests.ts";
import { claimedWork, repositories, WORK } from "./hub-work-result-fixture.ts";
import { PATCH } from "./hub-effects-fixture.ts";

const APPROVAL = "0123456789abcdef01234567";
const full = {
  ...terms,
  capabilities: ["work.read", "work.operate", "fleet.read"],
  fleetScope: "all",
} as const;
type WorkQuery = WorkListRequest["payload"];
const { signal } = new AbortController();

/** A page of Alice's, as Tailscale Serve and the front carry its calls. */
async function openPage() {
  const scratch = enrollmentScratch();
  const hub = await openHub(scratch, "hub", { repositories });
  const host = await claimedWork(hub, scratch);
  await hub.admin.allowViewer(full);
  const unix = join(scratch.directory, "front.sock");
  const asked: string[] = [];
  let front = await listen();
  async function listen() {
    const server = createFront({
      hubUrl: hub.listeners.feed.origin,
      dashboardOrigin: ORIGIN,
      secret: FRONT_SECRET,
    });
    await new Promise<void>((resolve) => server.listen(unix, resolve));
    return server;
  }
  const hangUp = async () => {
    front.closeAllConnections();
    await new Promise((resolve) => front.close(resolve));
  };
  const viewer = new LiveViewer(
    new ViewerProtocol(browser, (wire, headers, aborted) => {
      asked.push(wire.path);
      headers.set("Origin", ORIGIN);
      headers.set("X-Forwarded-Host", new URL(ORIGIN).host);
      headers.set("Tailscale-User-Login", "alice@example.com");
      return fetch(`http://localhost${wire.path}`, {
        unix,
        method: wire.method,
        headers,
        signal: aborted,
        ...(wire.body === undefined ? {} : { body: wire.body }),
      });
    }),
  );
  const seen: LiveState[] = [];
  viewer.subscribe((state) => seen.push(state));
  viewer.setActive(true);
  return {
    hub,
    host,
    viewer,
    asked,
    seen,
    row: () => viewer.state.view?.rows.get(WORK),
    /** The Hub ends and starts again, with the page still open. */
    async restart(reason?: "restore") {
      const port = Number(new URL(hub.listeners.host.origin).port);
      await hub.restart(port, reason);
      // Its feed listener has a new port, so the front has to learn it.
      await hangUp();
      front = await listen();
    },
    async [Symbol.asyncDispose]() {
      viewer.dispose();
      await hangUp();
      await hub[Symbol.asyncDispose]();
      scratch[Symbol.dispose]();
    },
  };
}

type Page = Awaited<ReturnType<typeof openPage>>;

async function until(
  { viewer }: Page,
  what: string,
  done: (state: LiveState) => boolean,
): Promise<LiveState> {
  const end = performance.now() + 10_000;
  while (!done(viewer.state)) {
    if (performance.now() > end) throw new Error(`Timed out: ${what}`);
    await Bun.sleep(5);
  }
  return viewer.state;
}

const isLive = (state: LiveState) => state.phase === "live" && state.current;

test("Relay follows a whole Hub and asks it only for what it answers", async () => {
  await using page = await openPage();
  const { viewer, host, asked } = page;
  await until(page, "the first rows", isLive);
  expect(page.row()).toMatchObject({ state: "running" });

  await host.report({
    idempotencyKey: "proposal",
    resultKind: "proposal",
    outcome: "proposed",
    patchDigest: PATCH,
    approvalId: APPROVAL,
  });
  await until(page, "a change", () => page.row()?.state === "waiting");
  expect(page.row()?.reason).toContain(`approve ${APPROVAL}`);
  expect(asked.filter((path) => path === "/feed/snapshot")).toHaveLength(1);

  expect((await viewer.tokens(undefined, signal)).items).toEqual([]);
  expect(viewer.state.phase).toBe("live");

  const { evidenceRevision } = page.row() ?? {};
  assert(evidenceRevision);
  await viewer.change(
    "work.stop",
    { scope: "attempt", workId: WORK, idempotencyKey: "stop", reason: "Test" },
    signal,
  );
  await until(
    page,
    "the stop",
    () => page.row()?.blockerKinds?.includes("stopped") === true,
  );
  expect(page.row()?.state).toBe("running");
});

test("the Hub answers every filter and every order that Relay can send", async () => {
  // By its path, because only the app's own type check knows a browser.
  const asked: { relayQueries(): Promise<readonly WorkQuery[]> } = await import(
    join(import.meta.dir, "../../packages/app/src/__tests__/relay-queries.ts")
  );
  const queries = await asked.relayQueries();
  await using page = await openPage();
  await until(page, "the first rows", isLive);
  const refused: object[] = [];
  for (const query of queries)
    await page.viewer.list(query, signal).catch((error: unknown) => {
      refused.push({ query, error: String(error) });
    });
  expect(refused).toEqual([]);

  // Relay can ask for all that the contract has. It names no pull request
  // itself, because a typed number may be an issue as well.
  const { properties: fields } = viewerPart1.workListFilter;
  const sent = new Set(
    queries.flatMap(({ filter }) => Object.keys(filter ?? {})),
  );
  expect(Object.keys(fields).filter((field) => !sent.has(field))).toEqual([
    "pullRefs",
  ]);
  const terms = new Set(
    queries.flatMap(({ sort = [] }) =>
      sort.map(({ field, direction }) => `${field} ${direction}`),
    ),
  );
  for (const [field] of sortFields)
    for (const direction of ["asc", "desc"])
      expect(terms).toContain(`${field} ${direction}`);
});

test("Relay gets over a restart and a restored Hub, and never calls old rows current", async () => {
  await using page = await openPage();
  const { asked, seen } = page;
  await until(page, "the first rows", isLive);
  for (const [reason, snapshots] of [
    [undefined, 0],
    ["restore", 1],
  ] as const) {
    // Between two polls a quick restart goes unnoticed, so wait for a held one.
    asked.length = 0;
    await until(page, "a held poll", () => asked.includes("/feed/changes"));
    asked.length = 0;
    seen.length = 0;
    await page.restart(reason);
    await until(page, "the lost connection", () => seen.length > 0);
    await until(page, "the new Hub", isLive);
    expect([
      reason,
      asked.filter((path) => path === "/feed/snapshot").length,
    ]).toEqual([reason, snapshots]);
    const between = seen.filter(({ current }) => !current);
    expect(between.length).toBeGreaterThan(0);
    // The rows stay to be read, with the moment they were last known true.
    for (const { view, confirmedAtMs } of between)
      expect([view?.rows.size, typeof confirmedAtMs]).toEqual([1, "number"]);
  }
});

test("a narrower grant takes what it no longer covers off the page", async () => {
  await using page = await openPage();
  const { hub, seen } = page;
  await until(page, "the first rows", isLive);
  expect(page.row()).toHaveProperty("hostId");
  seen.length = 0;
  await hub.admin.allowViewer(terms);
  await until(
    page,
    "the narrower view",
    (state) => isLive(state) && state.authority?.fleetScope === "none",
  );
  expect(page.row()).not.toHaveProperty("hostId");
  expect(seen.some(({ view }) => view === undefined)).toBe(true);
});
