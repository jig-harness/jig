/**
 * Server-side viewer-grant enforcement tests across `StateAnswer`, `RowsAnswer`,
 * `/capacity`, `/receipt`, and hub-sourced snapshots (`foldHubSnapshot` +
 * `filterHealthForGrant`). Proves ungranted repositories and out-of-scope
 * machine/fleet details are excluded from both individual records and every
 * derived aggregate count before serialization.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { foldHubSnapshot } from "../../hub/core/feed-fold.ts";
import { filterHealthForGrant } from "../../hub/core/feed-wire.ts";
import { evaluateHealth } from "../../hub/core/health.ts";
import { metricWindows } from "../../hub/core/metric-windows.ts";
import { failed, ok } from "../../shared/outcome.ts";
import { parseMs } from "../../shared/time.ts";
import { type Dashboard, serveDashboard } from "../dashboard.ts";
import type {
  Answer,
  LineHealth,
  LineSnapshot,
  LineWork,
  LocalView,
  RowsAnswer,
  StateAnswer,
} from "../lib/dashboard-contract.ts";
import {
  filterLocalViewForViewer,
  type ViewerScope,
} from "../lib/dashboard-viewer-scope.ts";
import type { ScoreboardAnswer } from "../lib/scoreboard.ts";
import { writeLine } from "../lib/line-store.ts";
import { writeLocalView } from "../lib/local-view-store.ts";
import { insertRow } from "../lib/log.ts";
import { closeStateDb, stateDb } from "../lib/state.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-viewer-grants-"));
  cleanups.push(() => {
    closeStateDb(dir);
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

const NOW_ISO = "2026-12-10T12:00:00.000Z";
const NOW_MS = parseMs(NOW_ISO);

function workEntry(repo: string, pr: number): LineWork {
  return {
    repo,
    pr,
    item: null,
    observedAt: NOW_ISO,
    priority: null,
    head: null,
    areas: [],
    diff: null,
    rounds: [],
    roundsOmitted: 0,
    intervals: [],
    intervalsOmitted: false,
    gaps: [],
  };
}

function richLine(): LineSnapshot {
  return {
    version: 1,
    runId: "run-99",
    startedAt: "2026-12-10T11:59:50.000Z",
    finishedAt: NOW_ISO,
    exitStatus: 0,
    apply: true,
    applyWithheld: null,
    localSources: { "load.enforce": "local" },
    localValues: { "load.enforce": true },
    intervalMs: 120_000,
    longestTickMs: 5000,
    recentTicksMs: [4000, 5000],
    plugin: "0.429.0",
    timeZone: "UTC",
    accounts: [
      {
        name: "acct-secret",
        vendor: "claude",
        cap: 4,
        held: 2,
        wall: null,
        wallUnrecorded: false,
        notAdmitted: null,
      },
    ],
    lastAccount: "acct-secret",
    drivers: [
      {
        pr: 10,
        worktree: "/srv/secret-wt",
        account: "acct-secret",
        accountReason: null,
        identity: "bot",
        vendor: "claude",
        startedBy: "dispatcher",
        record: "r-1",
        pid: 1234,
        since: "2026-12-10T11:00:00.000Z",
        log: "/tmp/secret.log",
      },
    ],
    load: {
      enforce: true,
      factor: 0.85,
      binds: "memory",
      gauges: [
        {
          gauge: "memory",
          fill: 0.85,
          reads: "8 GiB free",
          line: "15% free",
        },
      ],
      reservations: [],
      holds: [],
    },
    sessions: [
      {
        record: "s-one",
        account: "acct-secret",
        vendor: "claude",
        repo: "acme/one",
        stage: "rearm",
        target: "PR #11",
        pr: 11,
        item: null,
        url: "https://github.com/acme/one/pull/11",
        title: "One PR",
        createdAt: "2026-12-10T11:00:00.000Z",
        launch: "alive",
        launchReason: null,
        agent: null,
        round: 1,
        samples: [],
        heartbeat: "2026-12-10T11:55:00.000Z",
        passTimeoutSec: 900,
        workspace: "/srv/one-wt",
        replaces: null,
        episode: null,
        nudge: null,
        drifting: null,
        waiting: null,
      },
      {
        record: "s-two",
        account: "acct-secret",
        vendor: "claude",
        repo: "acme/secret",
        stage: "rearm",
        target: "PR #22",
        pr: 22,
        item: null,
        url: "https://github.com/acme/secret/pull/22",
        title: "Secret PR",
        createdAt: "2026-12-10T11:00:00.000Z",
        launch: "alive",
        launchReason: null,
        agent: null,
        round: 2,
        samples: [],
        heartbeat: "2026-12-10T11:55:00.000Z",
        passTimeoutSec: 900,
        workspace: "/srv/secret-wt",
        replaces: null,
        episode: null,
        nudge: null,
        drifting: null,
        waiting: null,
      },
    ],
    needs: [
      {
        cause: "parked",
        stage: "rearm",
        repo: "acme/one",
        target: "PR #11",
        pr: 11,
        item: null,
        url: "https://github.com/acme/one/pull/11",
        title: "One PR",
        since: "2026-12-10T11:30:00.000Z",
        reason: "needs decision",
        decisions: [
          {
            key: "k1",
            kind: "finding",
            lines: ["## Question", "Approve?"],
            question: "Approve?",
            recommendation: null,
            decisionClass: "scope",
          },
        ],
        notified: null,
        workspaces: [],
      },
      {
        cause: "parked",
        stage: "rearm",
        repo: "acme/secret",
        target: "PR #22",
        pr: 22,
        item: null,
        url: "https://github.com/acme/secret/pull/22",
        title: "Secret PR",
        since: "2026-12-10T11:30:00.000Z",
        reason: "secret decision",
        decisions: [
          {
            key: "k2",
            kind: "finding",
            lines: ["## Question", "Secret?"],
            question: "Secret?",
            recommendation: null,
            decisionClass: "scope",
          },
        ],
        notified: null,
        workspaces: [],
      },
      {
        cause: "dispatch-local-settings",
        stage: "steer",
        repo: "host",
        target: "dispatch-local-settings",
        pr: null,
        item: null,
        url: null,
        title: "Host-local settings",
        since: "2026-12-10T11:00:00.000Z",
        reason: "host internal setting error",
        decisions: [],
        notified: null,
        workspaces: [],
      },
    ],
    queue: [
      {
        source: "assigned",
        group: "starts",
        repo: "acme/one",
        target: "ITEM-1",
        pr: null,
        item: "ITEM-1",
        url: null,
        title: "Visible item",
        why: "ready",
        stale: false,
        assignedBy: "alice",
        hold: null,
        launch: null,
      },
      {
        source: "assigned",
        group: "starts",
        repo: "acme/secret",
        target: "ITEM-2",
        pr: null,
        item: "ITEM-2",
        url: null,
        title: "Hidden item",
        why: "ready",
        stale: false,
        assignedBy: "alice",
        hold: null,
        launch: null,
      },
    ],
    ready: [
      {
        repo: "acme/one",
        pr: 15,
        url: "https://github.com/acme/one/pull/15",
        title: "Ready one",
        head: "1111111",
        place: "ready",
        lane: "merge-now",
        says: "ready",
        act: "merge",
        waitingFor: null,
        command: null,
        withheld: null,
        requested: [],
        failing: [],
        failingOmitted: 0,
        conditions: [],
        unblocks: [],
        since: "2026-12-10T11:40:00.000Z",
        mergeEvidence: {
          issuePriority: "urgent",
          dependencyHoldsReleased: [
            {
              repo: "acme/one",
              item: "ITEM-10",
              title: "Visible child",
              url: null,
              source: "tracker-blocks",
            },
            {
              repo: "acme/secret",
              item: "ITEM-99",
              title: "Secret downstream",
              url: null,
              source: "tracker-blocks",
            },
          ],
          highRiskChangedLines: 50,
          totalChangedLines: 100,
          baseBranch: "main",
          baseHead: "aaaaaaa",
          head: "1111111",
          readySince: "2026-12-10T11:40:00.000Z",
          observedAt: NOW_ISO,
          recheckHints: [],
        },
      },
      {
        repo: "acme/secret",
        pr: 25,
        url: "https://github.com/acme/secret/pull/25",
        title: "Ready secret",
        head: "2222222",
        place: "ready",
        lane: "merge-now",
        says: "ready",
        act: "merge",
        waitingFor: null,
        command: null,
        withheld: null,
        requested: [],
        failing: [],
        failingOmitted: 0,
        conditions: [],
        unblocks: [],
        since: "2026-12-10T11:40:00.000Z",
      },
    ],
    work: [workEntry("acme/one", 15), workEntry("acme/secret", 25)],
    hosts: [
      {
        host: "host-elm",
        name: "Elm",
        incarnation: "inc-elm",
        version: "0.429.0",
        repositories: ["acme/one", "acme/secret"],
        lastReportAt: NOW_ISO,
        health: "green",
      },
    ],
    repos: [
      {
        slug: "acme/one",
        path: "/srv/one",
        stages: ["drive"],
        refused: null,
        failedReads: [],
        notes: [],
      },
      {
        slug: "acme/secret",
        path: "/srv/secret",
        stages: ["drive"],
        refused: null,
        failedReads: [],
        notes: [],
      },
    ],
    health: {
      generatedAt: NOW_ISO,
      windowDays: 7,
      capacity: {
        busySlots: 2,
        totalSlots: 4,
        occupancy: 0.5,
        includedHosts: ["host-elm"],
        excludedStaleHosts: [],
        partialCoverage: false,
      },
      merges: { total: 3, medianCycleMs: 1200, cycleSampleCount: 3 },
      stalled: 1,
      occupancyHours: 2,
      series: [],
      hosts: [],
      fleetResourcesVisible: true,
    },
  };
}

describe("Relay step 1: server-side viewer-grant enforcement", () => {
  test("filters StateAnswer, RowsAnswer, /capacity, and /receipt before serialization on local dashboard", async () => {
    const dir = scratch();
    const root = join(dir, "state");
    const socket = join(dir, "dash.sock");

    writeLine(
      richLine(),
      JSON.stringify({ runId: "run-99", secret: true }),
      root,
    );
    const localView: LocalView = {
      version: 1,
      readAt: NOW_ISO,
      intervalMs: 15_000,
      load: { readAt: NOW_ISO, factor: 0.85, binds: "memory", gauges: [] },
      runs: [
        {
          id: "r1",
          repo: "acme/one",
          target: "PR #11",
          action: "rearm",
          processes: "alive",
          why: null,
          readAt: NOW_ISO,
        },
        {
          id: "r2",
          repo: "acme/secret",
          target: "PR #22",
          action: "rearm",
          processes: "alive",
          why: null,
          readAt: NOW_ISO,
        },
      ],
      sessions: [],
      wakes: [],
      woke: {},
    };
    writeLocalView(localView, root);

    const db = stateDb(root);
    insertRow(db, {
      kind: "ended",
      key: "end-one",
      at: "2026-12-10T11:00:00.000Z",
      repo: "acme/one",
      stage: "rearm",
      target: "PR #11",
      record: "rec-1",
      account: "acct-secret",
      model: "sonnet",
      durationMs: 1200,
      rounds: 1,
      class: "merged",
      release: "0.429.0",
      reason: "done",
    });
    insertRow(db, {
      kind: "ended",
      key: "end-secret",
      at: "2026-12-10T11:05:00.000Z",
      repo: "acme/secret",
      stage: "rearm",
      target: "PR #22",
      record: "rec-2",
      account: "acct-secret",
      model: "sonnet",
      durationMs: 2400,
      rounds: 2,
      class: "merged",
      release: "0.429.0",
      reason: "secret done",
    });

    const aliceGrant: ViewerScope = {
      viewer: "alice@example.com",
      repositories: "all",
    };
    const bobGrant: ViewerScope = {
      viewer: "bob@example.com",
      repositories: ["acme/one"],
    };
    const carolGrant: ViewerScope = {
      viewer: "carol@example.com",
      repositories: "all",
      fleetResources: false,
    };
    const grants: ViewerScope[] = [aliceGrant, bobGrant, carolGrant];
    expect(filterLocalViewForViewer(localView, bobGrant)).toBeNull();
    expect(filterLocalViewForViewer(localView, aliceGrant)?.runs).toHaveLength(
      2,
    );

    const dash: Dashboard = serveDashboard({
      listen: { host: "127.0.0.1", port: null },
      port: 0,
      root,
      socket,
      liveWorkers: false,
      now: () => NOW_MS,
      viewerGrants: grants,
    });
    cleanups.push(() => dash.stop());

    // 1. Missing / unknown / conflicting viewer headers are refused.
    expect(
      (await fetch("http://dashboard/state", { unix: socket } as RequestInit))
        .status,
    ).toBe(401);
    expect(
      (
        await fetch("http://dashboard/state", {
          unix: socket,
          headers: { "tailscale-user-login": "mallory@example.com" },
        } as RequestInit)
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch("http://dashboard/state", {
          unix: socket,
          headers: {
            "tailscale-user-login": "alice@example.com",
            "x-jig-viewer": "bob@example.com",
          },
        } as RequestInit)
      ).status,
    ).toBe(403);

    // 2. Scoped viewer Bob sees ONLY acme/one and ZERO machine/fleet internals or ungranted counts.
    const bobStateRes = await fetch("http://dashboard/state", {
      unix: socket,
      headers: { "tailscale-user-login": "bob@example.com" },
    } as RequestInit);
    expect(bobStateRes.status).toBe(200);
    const bobRawText = await bobStateRes.text();
    expect(bobRawText).not.toContain("acme/secret");
    expect(bobRawText).not.toContain("acct-secret");
    expect(bobRawText).not.toContain("dispatch-local-settings");
    expect(bobRawText).not.toContain("0.429.0");
    // A partial grant never receives the unscoped Health summary.
    expect(bobRawText).not.toContain("busySlots");
    const bobState = JSON.parse(bobRawText) as Answer<StateAnswer>;
    expect(bobState.ok).toBe(true);
    if (!bobState.ok) return;
    expect(bobState.value.local).toBeNull();
    expect(bobState.value.line?.plugin).toBeNull();
    expect(bobState.value.line?.exitStatus).toBeNull();
    expect(bobState.value.line?.hosts?.[0]?.version).toBeNull();
    expect(bobState.value.line?.accounts).toEqual([]);
    expect(bobState.value.line?.drivers).toBeUndefined();
    expect(bobState.value.line?.health).toBeUndefined();
    expect(bobState.value.line?.load).toBeUndefined();
    expect(bobState.value.line?.repos.map((r) => r.slug)).toEqual(["acme/one"]);
    expect(bobState.value.line?.sessions.map((s) => s.repo)).toEqual([
      "acme/one",
    ]);
    expect(bobState.value.line?.needs.map((n) => n.repo)).toEqual(["acme/one"]);
    expect(bobState.value.line?.ready?.map((r) => r.repo)).toEqual([
      "acme/one",
    ]);
    expect(
      bobState.value.line?.ready?.[0]?.mergeEvidence?.dependencyHoldsReleased.map(
        (h) => h.repo,
      ),
    ).toEqual(["acme/one"]);
    expect(bobState.value.line?.work?.map((w) => w.repo)).toEqual(["acme/one"]);
    // Derived aggregate counts reflect ONLY Bob's granted records!
    expect(bobState.value.line?.summary).toEqual({
      sessions: 1,
      needs: 1,
      ready: 1,
      mergeNow: 1,
      queue: 1,
      repos: 1,
      hosts: 1,
      openDecisions: 1,
    });

    // 3. RowsAnswer excludes acme/secret from rows, total, counts, options, and omits account options.
    const bobRowsRes = await fetch("http://dashboard/rows?window=today", {
      unix: socket,
      headers: { "tailscale-user-login": "bob@example.com" },
    } as RequestInit);
    expect(bobRowsRes.status).toBe(200);
    const bobRows = (await bobRowsRes.json()) as Answer<RowsAnswer>;
    expect(bobRows.ok).toBe(true);
    if (!bobRows.ok) return;
    expect(bobRows.value.total).toBe(1);
    expect(bobRows.value.counts.merged).toBe(1);
    expect(bobRows.value.rows.map((r) => r.repo)).toEqual(["acme/one"]);
    expect(bobRows.value.rows.every((r) => !("release" in r))).toBe(true);
    expect(bobRows.value.options.repo).toEqual(["acme/one"]);
    expect(bobRows.value.options.account).toEqual([]);

    // Requesting an ungranted repo explicitly yields zero rows and zero totals.
    const bobSecretRows = (await (
      await fetch("http://dashboard/rows?window=today&repo=acme/secret", {
        unix: socket,
        headers: { "tailscale-user-login": "bob@example.com" },
      } as RequestInit)
    ).json()) as Answer<RowsAnswer>;
    expect(bobSecretRows.ok).toBe(true);
    if (bobSecretRows.ok) {
      expect(bobSecretRows.value.total).toBe(0);
      expect(bobSecretRows.value.rows).toEqual([]);
      expect(bobSecretRows.value.logHasRows).toBe(false);
    }

    // 3b. Health rows are scoped to Bob's grant, and host capacity is withheld.
    const bobHealthRes = await fetch("http://dashboard/health?window=today", {
      unix: socket,
      headers: { "tailscale-user-login": "bob@example.com" },
    } as RequestInit);
    expect(bobHealthRes.status).toBe(200);
    const bobHealth = (await bobHealthRes.json()) as Answer<LineHealth>;
    expect(bobHealth.ok).toBe(true);
    if (!bobHealth.ok) return;
    expect(bobHealth.value.outcomes.merged).toBe(1);
    expect(bobHealth.value.busy).toBeNull();
    expect(bobHealth.value.slots).toBeNull();
    expect(bobHealth.value.gaps.map((gap) => gap.reason)).toContain(
      "what a host runs is shown to a viewer of the whole fleet only",
    );

    // 3c. The scoreboard by release requires fleet visibility; an all-repositories grant without it is refused too.
    for (const viewer of ["bob@example.com", "carol@example.com"])
      expect(
        (
          await fetch("http://dashboard/scoreboard", {
            unix: socket,
            headers: { "tailscale-user-login": viewer },
          } as RequestInit)
        ).status,
      ).toBe(403);
    const carolState = (await (
      await fetch("http://dashboard/state", {
        unix: socket,
        headers: { "tailscale-user-login": "carol@example.com" },
      } as RequestInit)
    ).json()) as Answer<StateAnswer>;
    expect(carolState.ok).toBe(true);
    if (!carolState.ok) return;
    expect(carolState.value.line?.plugin).toBeNull();
    expect(carolState.value.line?.exitStatus).toBeNull();
    expect(carolState.value.line?.hosts?.[0]?.version).toBeNull();
    expect(carolState.value.line?.accounts).toEqual([]);
    const carolRows = (await (
      await fetch("http://dashboard/rows?window=today", {
        unix: socket,
        headers: { "tailscale-user-login": "carol@example.com" },
      } as RequestInit)
    ).json()) as Answer<RowsAnswer>;
    expect(carolRows.ok).toBe(true);
    if (!carolRows.ok) return;
    expect(carolRows.value.rows.every((r) => !("release" in r))).toBe(true);

    // Non-owner Bob is refused /capacity and /receipt.
    expect(
      (
        await fetch("http://dashboard/capacity", {
          unix: socket,
          headers: { "tailscale-user-login": "bob@example.com" },
        } as RequestInit)
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch("http://dashboard/receipt", {
          unix: socket,
          headers: { "tailscale-user-login": "bob@example.com" },
        } as RequestInit)
      ).status,
    ).toBe(403);

    // 4. Owner Alice sees both repos, machine load, local view, and full aggregate totals.
    const aliceState = (await (
      await fetch("http://dashboard/state", {
        unix: socket,
        headers: { "tailscale-user-login": "alice@example.com" },
      } as RequestInit)
    ).json()) as Answer<StateAnswer>;
    expect(aliceState.ok).toBe(true);
    if (!aliceState.ok) return;
    expect(aliceState.value.local?.runs).toHaveLength(2);
    expect(aliceState.value.line?.accounts).toHaveLength(1);
    expect(aliceState.value.line?.summary?.repos).toBe(2);
    expect(aliceState.value.line?.summary?.needs).toBe(3);
    expect(aliceState.value.line?.health?.capacity?.totalSlots).toBe(4);
    expect(aliceState.value.line?.work?.map((w) => w.repo)).toEqual([
      "acme/one",
      "acme/secret",
    ]);
    expect(aliceState.value.line?.plugin).toBe("0.429.0");
    expect(aliceState.value.line?.exitStatus).toBe(0);
    expect(aliceState.value.line?.hosts?.[0]?.version).toBe("0.429.0");
    const aliceRows = (await (
      await fetch("http://dashboard/rows?window=today", {
        unix: socket,
        headers: { "tailscale-user-login": "alice@example.com" },
      } as RequestInit)
    ).json()) as Answer<RowsAnswer>;
    expect(aliceRows.ok).toBe(true);
    if (!aliceRows.ok) return;
    expect(
      aliceRows.value.rows.map((r) => ("release" in r ? r.release : null)),
    ).toEqual(["0.429.0", "0.429.0"]);
    const aliceBoardRes = await fetch("http://dashboard/scoreboard", {
      unix: socket,
      headers: { "tailscale-user-login": "alice@example.com" },
    } as RequestInit);
    expect(aliceBoardRes.status).toBe(200);
    const aliceBoard = (await aliceBoardRes.json()) as Answer<{
      rows: Array<{ release: string | null }>;
    }>;
    expect(aliceBoard.ok).toBe(true);
    if (!aliceBoard.ok) return;
    expect(aliceBoard.value.rows.map((r) => r.release)).toEqual(["0.429.0"]);
    const aliceHealth = (await (
      await fetch("http://dashboard/health?window=today", {
        unix: socket,
        headers: { "tailscale-user-login": "alice@example.com" },
      } as RequestInit)
    ).json()) as Answer<LineHealth>;
    expect(aliceHealth.ok).toBe(true);
    if (!aliceHealth.ok) return;
    expect(aliceHealth.value.outcomes.merged).toBe(2);
    expect(aliceHealth.value.busy).toBe(2);
    expect(aliceHealth.value.slots).toBe(4);
  });

  test("refuses a partial grant for a supplied source's health and withholds its capacity", async () => {
    const dir = scratch();
    const socket = join(dir, "dash.sock");
    const health: LineHealth = {
      window: "7d",
      from: "2026-12-03T12:00:00.000Z",
      to: NOW_ISO,
      partial: false,
      staleHosts: [],
      truncated: false,
      busy: 2,
      slots: 4,
      hosts: [
        {
          host: "h1",
          name: "Host 1",
          current: true,
          busy: 2,
          slots: 4,
          lastReportAt: NOW_ISO,
        },
      ],
      outcomes: { ready: 1, merged: 2, waiting: 0, lost: 0 },
      cycle: { medianMs: 1200, samples: 2, missing: 0 },
      agentMs: 3600,
      stalls: 0,
      days: [],
      gaps: [],
    };
    const grants: ViewerScope[] = [
      { viewer: "alice@example.com", repositories: "all" },
      { viewer: "bob@example.com", repositories: ["acme/one"] },
      {
        viewer: "carol@example.com",
        repositories: "all",
        fleetResources: false,
      },
    ];
    const dash = serveDashboard({
      listen: { host: "127.0.0.1", port: null },
      port: 0,
      root: dir,
      socket,
      now: () => NOW_MS,
      viewerGrants: grants,
      source: {
        state: () => failed("viewer-refused", "unused"),
        rows: () => failed("viewer-refused", "unused"),
        scoreboard: () =>
          ok<ScoreboardAnswer>({
            window: "7d",
            from: "2026-12-03T12:00:00.000Z",
            to: NOW_ISO,
            slots: null,
            truncated: false,
            rows: [],
            regressions: [],
          }),
        health: () => ok(health),
        receipt: () => failed("viewer-refused", "unused"),
        readPr: () => Promise.resolve(null),
      },
    });
    cleanups.push(() => dash.stop());
    const ask = (viewer: string) =>
      fetch("http://dashboard/health?window=7d", {
        unix: socket,
        headers: { "tailscale-user-login": viewer },
      } as RequestInit);
    const askBoard = (viewer: string) =>
      fetch("http://dashboard/scoreboard", {
        unix: socket,
        headers: { "tailscale-user-login": viewer },
      } as RequestInit);

    expect((await ask("bob@example.com")).status).toBe(403);
    expect((await askBoard("bob@example.com")).status).toBe(403);
    expect((await askBoard("carol@example.com")).status).toBe(403);
    expect((await askBoard("alice@example.com")).status).toBe(200);
    const carolRes = await ask("carol@example.com");
    expect(carolRes.status).toBe(200);
    const carol = (await carolRes.json()) as Answer<LineHealth>;
    expect(carol.ok).toBe(true);
    if (!carol.ok) return;
    expect(carol.value.busy).toBeNull();
    expect(carol.value.slots).toBeNull();
    expect(carol.value.hosts[0]?.busy).toBeNull();
    expect(carol.value.hosts[0]?.slots).toBeNull();
    expect(carol.value.gaps.map((gap) => gap.reason)).toEqual([
      "what a host runs is shown to a viewer of the whole fleet only",
    ]);
    const aliceRes = await ask("alice@example.com");
    expect(aliceRes.status).toBe(200);
    const alice = (await aliceRes.json()) as Answer<LineHealth>;
    expect(alice.ok && alice.value).toMatchObject({ busy: 2, slots: 4 });
  });

  test("hub foldHubSnapshot and filterHealthForGrant strip ungranted repos and fleet internals for scoped viewers", () => {
    const rawHealth = evaluateHealth({
      now: NOW_MS,
      since: NOW_MS - 60_000,
      jobs: [
        {
          job: {
            id: "world-sweep",
            cadenceMs: 60_000,
            graceMs: 30_000,
            maxRunMs: 30_000,
            redAfter: 3,
          },
          runs: [],
        },
      ],
      hosts: [
        {
          host: "h1",
          lastReportAt: NOW_MS - 5_000,
          cadenceMs: 120_000,
          graceMs: 60_000,
        },
        {
          host: "h2",
          lastReportAt: NOW_MS - 5_000,
          cadenceMs: 120_000,
          graceMs: 60_000,
        },
      ],
      sources: [{ source: "github", lastAt: NOW_MS - 2_000 }],
      sinks: [
        {
          sink: "collector",
          set: true,
          lastAttemptAt: NOW_MS - 1_000,
          lastSuccessAt: NOW_MS - 1_000,
          lastCode: null,
        },
      ],
      windows: metricWindows(() => NOW_MS),
      budgets: [],
      spend: [
        { repository: "acme/one", requests: 10, baseline: 100 },
        { repository: "acme/secret", requests: 90, baseline: 100 },
      ],
      walks: [],
    });

    const bobGrant = {
      viewer: "bob@example.com",
      repositories: ["acme/one"] as const,
    };
    const filteredHealth = filterHealthForGrant(
      rawHealth,
      new Set(["h1"]),
      bobGrant,
    );
    expect(filteredHealth.jobs).toEqual([]);
    expect(filteredHealth.sinks).toEqual([]);
    expect(filteredHealth.feeds.map((f) => f.feed)).toEqual(["host:h1"]);
    expect(
      filteredHealth.thresholds.some((t) => t.signal.includes("acme/secret")),
    ).toBe(false);

    // Even if a host projection's line slice accidentally includes an ungranted repo need,
    // foldHubSnapshot with viewerScope strips it before returning.
    const folded = foldHubSnapshot({
      hosts: [
        {
          host: "h1",
          name: "Cedar",
          incarnation: "inc-1",
          version: "0.429.0",
          repositories: ["acme/one", "acme/secret"],
          lastReportAt: NOW_MS - 5_000,
          health: "green",
        },
        {
          host: "h2",
          name: "Pine",
          incarnation: "inc-2",
          version: "0.429.0",
          repositories: ["acme/secret"],
          lastReportAt: NOW_MS - 3_600_000,
          health: "stale",
        },
      ],
      projections: [
        {
          host: "h1",
          incarnation: "inc-1",
          repository: "acme/one",
          foldVersion: 2,
          revision: 1,
          reportedAt: NOW_MS,
          line: {
            runId: "r1",
            startedAt: NOW_ISO,
            finishedAt: NOW_ISO,
            plugin: "0.429.0",
            exitStatus: 0,
            repo: {
              slug: "acme/one",
              path: "/srv/one",
              stages: ["drive"],
              refused: null,
              failedReads: [],
              notes: [],
            },
            sessions: [],
            needs: [
              {
                cause: "parked",
                stage: "rearm",
                repo: "acme/one",
                target: "PR #1",
                pr: 1,
                item: null,
                url: "https://github.com/acme/one/pull/1",
                title: "Visible",
                since: NOW_ISO,
                reason: "visible",
                decisions: [],
                notified: null,
                workspaces: [],
              },
              {
                cause: "parked",
                stage: "rearm",
                repo: "acme/secret",
                target: "PR #9",
                pr: 9,
                item: null,
                url: "https://github.com/acme/secret/pull/9",
                title: "Leaked",
                since: NOW_ISO,
                reason: "leaked",
                decisions: [],
                notified: null,
                workspaces: [],
              },
            ],
            queue: [],
            ready: [],
            carried: [],
            parks: [],
            settled: [],
            answeredHolds: [],
          },
          ledgers: [],
          pickups: [],
          launches: [],
        },
      ],
      health: rawHealth,
      nowMs: NOW_MS,
      viewerScope: bobGrant,
    });

    expect(folded).not.toBeNull();
    if (folded === null) return;
    expect(folded.needs.map((n) => n.repo)).toEqual(["acme/one"]);
    expect(folded.hosts?.map((h) => h.host)).toEqual(["h1"]);
    expect(folded.hosts?.[0]?.repositories).toEqual(["acme/one"]);
    expect(folded.hubHealth?.jobs).toEqual([]);
    expect(folded.health?.fleetResourcesVisible).toBe(false);
    expect(folded.health?.capacity).toBeNull();
    expect(folded.summary?.needs).toBe(1);
    expect(folded.summary?.hosts).toBe(1);
  });
});
