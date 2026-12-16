/**
 * `GET /health` (`lib/dashboard-source.ts`): its windows on the host's clock,
 * the figures over this host's own log and line, and the same figures over a
 * hub's rows and hosts, with the slots withheld from a viewer who may read
 * only some repositories.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isoFromMs } from "../../shared/time.ts";
import { serveDashboard } from "../dashboard.ts";
import type { LineHealth } from "../lib/dashboard-contract.ts";
import { healthQuery } from "../lib/dashboard-source.ts";
import { hubDashboardSource } from "../lib/dashboard-hub-source.ts";
import { type LogRow, writeRow } from "../lib/log.ts";
import { localDashboardSource } from "../lib/dashboard-source.ts";
import { closeStateDb, stateDb } from "../lib/state.ts";

const NOW = Date.parse("2026-11-27T12:00:00.000Z");
const HOUR = 3_600_000;

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  closeStateDb();
});

/** An ended run of `acme/web`, `hours` before now. */
const row = (
  hours: number,
  stage: string,
  target: string,
  cls: string,
  over: object = {},
) =>
  ({
    kind: "ended",
    key: `ended ${stage} ${target} ${hours}`,
    at: isoFromMs(NOW - hours * HOUR),
    repo: "acme/web",
    stage,
    target,
    record: `r-${hours}`,
    account: "a",
    model: null,
    durationMs: HOUR,
    rounds: null,
    class: cls,
    reason: cls,
    ...over,
  }) as LogRow;

/** A pull request picked up 30 hours ago and merged 25 hours ago, and one that converged 2 hours ago. */
const ROWS = [
  row(29, "pickup", "#1", "converged", {
    next: { address: "drive@acme/web#7" },
  }),
  row(25, "rearm", "PR #7", "merged"),
  row(2, "rearm", "PR #8", "converged"),
];

describe("the windows", () => {
  const spans = (window: string) =>
    healthQuery(new URLSearchParams({ window }), NOW, "UTC");

  it("ends 7 and 14 days with today up to now, and takes yesterday whole", () => {
    expect(spans("7d").days.map((d) => d.day)).toEqual([
      "2026-11-21",
      "2026-11-22",
      "2026-11-23",
      "2026-11-24",
      "2026-11-25",
      "2026-11-26",
      "2026-11-27",
    ]);
    expect(spans("7d").days.at(-1)?.toMs).toBe(NOW);
    expect(spans("14d").days).toHaveLength(14);
    expect(spans("yesterday").days).toEqual([
      {
        day: "2026-11-26",
        fromMs: Date.parse("2026-11-26T00:00:00.000Z"),
        toMs: Date.parse("2026-11-27T00:00:00.000Z"),
      },
    ]);
  });

  it("reads 7 days for a window it does not know", () => {
    expect(spans("90d").window).toBe("7d");
  });
});

describe("GET /health on a host", () => {
  it("answers the log's figures, with the slots unknown while no tick has written a line", async () => {
    const root = mkdtempSync(join(tmpdir(), "dashboard-health-"));
    cleanups.push(() => rmSync(root, { recursive: true }));
    for (const entry of ROWS) writeRow(entry, root);
    const dashboard = serveDashboard({
      listen: { host: "127.0.0.1", port: null },
      port: 0,
      root,
      token: "fixture-token",
      now: () => NOW,
    });
    cleanups.push(dashboard.stop);
    const url = new URL("/health?window=7d", dashboard.url);
    const refused = await fetch(url);
    expect(refused.status).toBe(403);
    url.searchParams.set("token", "fixture-token");
    const answer = await fetch(url);
    expect(answer.status).toBe(200);
    const { value } = (await answer.json()) as { value: LineHealth };
    expect(value).toMatchObject({
      window: "7d",
      outcomes: { ready: 1, merged: 1, waiting: 1, lost: 0 },
      cycle: { medianMs: 5 * HOUR, samples: 1, missing: 0 },
      agentMs: 3 * HOUR,
      busy: null,
      slots: null,
      partial: true,
    });
    expect(value.gaps.map((gap) => gap.reason)).toEqual([
      "no host has reported",
    ]);
  });

  it("says that the newest line could not be read, not that no host reported", async () => {
    const root = mkdtempSync(join(tmpdir(), "dashboard-health-"));
    cleanups.push(() => rmSync(root, { recursive: true }));
    for (const entry of ROWS) writeRow(entry, root);
    stateDb(root).run(
      "INSERT INTO tick_line (id, run_id, line, receipt) VALUES (1, 'r', 'not JSON', '{}')",
    );
    const logged = spyOn(console, "error").mockImplementation(() => undefined);
    cleanups.push(() => logged.mockRestore());
    const answer = await localDashboardSource(root).health(
      new URLSearchParams(),
      NOW,
      null,
    );
    expect(answer.ok && answer.value).toMatchObject({
      outcomes: { merged: 1 },
      slots: null,
      partial: true,
    });
    expect(answer.ok && answer.value.gaps[0]?.reason).toStartWith(
      "this host's newest line could not be read: ",
    );
    expect(logged.mock.calls.join()).toContain("line-unreadable");
  });

  it("filters the log rows to a repository-list grant and withholds capacity without fleet visibility", async () => {
    const root = mkdtempSync(join(tmpdir(), "dashboard-health-"));
    cleanups.push(() => rmSync(root, { recursive: true }));
    for (const entry of ROWS) writeRow(entry, root);
    writeRow(
      row(27, "rearm", "PR #9", "merged", { repo: "acme/secret" }),
      root,
    );
    const grants = [
      { viewer: "alice@example.com", repositories: "all" as const },
      { viewer: "bob@example.com", repositories: ["acme/web"] },
      {
        viewer: "carol@example.com",
        repositories: "all" as const,
        fleetResources: false,
      },
    ];
    const source = localDashboardSource(root, undefined, false, grants);
    for (const [viewer, merged] of [
      ["bob@example.com", 1],
      ["alice@example.com", 2],
    ] as const) {
      const answer = await source.health(
        new URLSearchParams({ window: "7d" }),
        NOW,
        viewer,
      );
      expect(answer.ok && answer.value).toMatchObject({
        outcomes: { merged },
        busy: null,
        slots: null,
      });
    }
    const carol = await source.health(
      new URLSearchParams({ window: "7d" }),
      NOW,
      "carol@example.com",
    );
    expect(carol.ok).toBe(true);
    if (!carol.ok) return;
    expect(carol.value.outcomes.merged).toBe(2);
    expect(carol.value.busy).toBeNull();
    expect(carol.value.slots).toBeNull();
    expect(carol.value.gaps).toContainEqual({
      field: "slots",
      reason: "what a host runs is shown to a viewer of the whole fleet only",
    });
    expect(carol.value.gaps.map((gap) => gap.reason)).not.toContain(
      "no host has reported",
    );
  });
});

/** A feed that answers `snapshot` and `log.rows` as a hub does, for a viewer of `repositories`. */
function feed(repositories: "all" | string[], capacity: boolean) {
  const hosts = ["east", "west"].map((name, i) => ({
    host: name,
    name,
    incarnation: "inc-1",
    version: null,
    repositories: ["acme/web"],
    lastReportAt: NOW,
    health: i === 0 ? "green" : "stale",
  }));
  const answers: Record<string, object> = {
    "host.capacity": {
      viewer: { id: "a@example.com", repositories },
      hosts: hosts.map((entry) => ({
        ...entry,
        ...(capacity ? { capacity: { busy: 2, slots: 4 } } : {}),
      })),
    },
    "log.rows": { rows: [...ROWS, ...ROWS], total: 6, truncated: false },
  };
  const asked: Array<{ op: string; params: Record<string, unknown> }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as (typeof asked)[number];
      asked.push(body);
      return Response.json({ ok: true, value: answers[body.op] });
    },
  });
  cleanups.push(() => void server.stop(true));
  return {
    asked,
    source: hubDashboardSource({ url: `http://127.0.0.1:${server.port}` }),
  };
}

describe("GET /health over a hub", () => {
  it("counts a merge two hosts reported once, and leaves the stale host's slots out", async () => {
    const { source, asked } = feed("all", true);
    const answer = await source.health(new URLSearchParams(), NOW, "a");
    expect(answer.ok && answer.value).toMatchObject({
      outcomes: { merged: 1 },
      cycle: { samples: 1 },
      busy: 2,
      slots: 4,
      partial: true,
      staleHosts: ["west"],
    });
    // Two reads of the feed, whatever the number of rows.
    expect(asked.map((a) => a.op)).toEqual(["host.capacity", "log.rows"]);
  });

  it("narrows to one host, and asks the hub for that host's rows", async () => {
    const { source, asked } = feed("all", true);
    const answer = await source.health(
      new URLSearchParams({ host: "west" }),
      NOW,
      "a",
    );
    expect(answer.ok && answer.value).toMatchObject({
      hosts: [{ host: "west", busy: null }],
      slots: null,
    });
    expect(asked[1]?.params.host).toBe("west");
  });

  it("says the slots are withheld from a viewer of some repositories", async () => {
    const { source } = feed(["acme/web"], false);
    const answer = await source.health(new URLSearchParams(), NOW, "a");
    expect(answer.ok && answer.value).toMatchObject({
      outcomes: { merged: 1 },
      busy: null,
      slots: null,
      gaps: [
        {
          field: "slots",
          reason:
            "what a host runs is shown to a viewer of the whole fleet only",
        },
      ],
    });
  });
});
