/**
 * Multi-host rendering, hub health beside enrolled hosts, and untrusted
 * reported-comment markup safety checks for the dispatch dashboard UI.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { LineSnapshot } from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { safeHref } from "./host-stamp.tsx";
import { hubBanners, HubHealthPanel } from "./hub-health.tsx";
import { cardAttrs, hintsFor } from "./keys.ts";
import { LinePanel } from "./line.tsx";
import { forgesOf } from "./links.ts";
import { NeedsPanel } from "./needs.tsx";
import { DecisionText } from "./decision-text.tsx";
import type { Clock } from "./view.ts";

const CLOCK: Clock = {
  nowMs: Date.parse("2026-12-09T12:05:00.000Z"),
  timeZone: "UTC",
};

function multiHostLine(): LineSnapshot {
  return {
    version: 1,
    runId: "hub-1",
    startedAt: "2026-12-09T12:04:00.000Z",
    finishedAt: "2026-12-09T12:04:10.000Z",
    exitStatus: 0,
    apply: true,
    applyWithheld: null,
    intervalMs: 120_000,
    longestTickMs: 10_000,
    plugin: "0.397.1",
    accounts: [],
    lastAccount: null,
    sessions: [
      {
        record: "rec-east",
        account: "acct-a",
        vendor: "anthropic",
        repo: "acme/alpha",
        stage: "rearm",
        target: "PR #12",
        pr: 12,
        item: null,
        url: "https://github.com/acme/alpha/pull/12",
        title: "Alpha feature",
        createdAt: "2026-12-09T12:00:00.000Z",
        launch: "alive",
        launchReason: null,
        agent: null,
        round: 2,
        samples: [],
        heartbeat: "2026-12-09T12:04:00.000Z",
        passTimeoutSec: 900,
        workspace: null,
        replaces: null,
        episode: null,
        nudge: null,
        drifting: null,
        waiting: null,
        host: "host-east",
        hostName: "worker-east",
      },
    ],
    needs: [
      {
        cause: "parked",
        stage: "rearm",
        repo: "acme/alpha",
        target: "PR #1",
        pr: 1,
        item: null,
        url: "https://github.com/acme/alpha/pull/1",
        title: "East <script>alert(1)</script> PR",
        since: "2026-12-09T11:50:00.000Z",
        reason: "parked <img src=x onerror=alert(1)>",
        question: "Pick <svg onload=alert(1)> an option",
        decisions: [
          {
            key: "d1",
            kind: "finding",
            lines: [
              "## Question",
              'Reported comment: <script>alert("xss")</script> and <img src=x onerror=alert(1)> and [click](javascript:alert(1))',
            ],
            question: "Should we proceed?",
            recommendation: null,
            decisionClass: "scope",
          },
        ],
        notified: null,
        workspaces: [],
        host: "host-east",
        hostName: "worker-east",
      },
      {
        cause: "parked",
        stage: "rearm",
        repo: "acme/beta",
        target: "PR #2",
        pr: 2,
        item: null,
        url: "javascript:alert(1)",
        title: "West PR",
        since: "2026-12-09T11:55:00.000Z",
        reason: "needs review",
        decisions: [],
        notified: null,
        workspaces: [],
        host: "host-west",
        hostName: "worker-west",
      },
    ],
    queue: [],
    ready: [],
    repos: [
      {
        slug: "acme/alpha",
        path: "/repos/alpha",
        stages: ["drive"],
        refused: null,
        failedReads: [],
        notes: [],
        host: "host-east",
        hostName: "worker-east",
      },
      {
        slug: "acme/beta",
        path: "/repos/beta",
        stages: ["drive"],
        refused: null,
        failedReads: [],
        notes: [],
        host: "host-west",
        hostName: "worker-west",
      },
    ],
    hosts: [
      {
        host: "host-east",
        name: "worker-east",
        incarnation: "inc-1",
        version: "0.397.1",
        repositories: ["acme/alpha"],
        lastReportAt: "2026-12-09T12:04:00.000Z",
        health: "green",
      },
      {
        host: "host-west",
        name: "worker-west",
        incarnation: "inc-2",
        version: "0.397.1",
        repositories: ["acme/beta"],
        lastReportAt: "2026-12-09T11:00:00.000Z",
        health: "stale",
      },
    ],
    hubHealth: {
      at: "2026-12-09T12:04:50.000Z",
      class: "degraded",
      jobs: [
        {
          job: "world:sweep",
          class: "degraded",
          lastRunAt: "2026-12-09T12:00:00.000Z",
          consecutiveFailures: 1,
        },
      ],
      feeds: [
        { feed: "webhook:github", ageMs: 3000, class: "green" },
        { feed: "host:host-east", ageMs: 60000, class: "green" },
        { feed: "host:host-west", ageMs: 3900000, class: "stale" },
      ],
      thresholds: [
        {
          signal: "apply-lag",
          class: "green",
          value: 120,
          detail: "ms (above 60000/300000)",
        },
      ],
      sinks: [],
      changes: { held: { host: 2 }, wakeups: 14, cursorsExpired: 0 },
    },
  };
}

function renderInProvider(ui: ReactNode): string {
  const prevWindow = globalThis.window;
  const dom = new Window({ url: "https://hub.tailnet.ts.net/" });
  (globalThis as unknown as { window: unknown }).window = dom;
  try {
    const client = new QueryClient({
      defaultOptions: { queries: { enabled: false } },
    });
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>{ui}</QueryClientProvider>,
    );
  } finally {
    (globalThis as unknown as { window: unknown }).window = prevWindow;
    void dom.close();
  }
}

// Any case and quoting; the page's own icons are `<svg>`, so only a handler
// on one counts.
const ACTIVE_ELEMENT = /<(?:script|img|iframe)[\s/>]|<svg[^>]*\son[a-z]+=/i;
const ACTIVE_LINK = /(?:href|src)\s*=\s*["']?\s*(?:javascript|data):/i;

describe("multi-host hub dashboard UI", () => {
  test("renders Needs you across two hosts with host stamps and renders reported markup as inert text", () => {
    const line = multiHostLine();
    const html = renderInProvider(
      <NeedsPanel
        line={line}
        clock={CLOCK}
        filterActive={false}
        filterKey=""
      />,
    );
    expect(html).toContain("worker-east");
    expect(html).toContain("worker-west");
    expect(html).toContain('data-host="worker-east"');
    expect(html).toContain('data-host="worker-west"');
    // Reported HTML markup must be escaped as inert text, never raw elements or javascript: hrefs.
    expect(html).not.toMatch(ACTIVE_ELEMENT);
    expect(html).not.toMatch(ACTIVE_LINK);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");

    // DecisionText also neutralizes markup in reported comments.
    const decisionHtml = renderToStaticMarkup(
      <DecisionText
        source={
          "Comment: <script>alert(1)</script> <img src=x onerror=alert(1)> [bad](JavaScript:alert(1)) [worse](data:text/html,<b>x</b>)"
        }
      />,
    );
    expect(decisionHtml).not.toMatch(ACTIVE_ELEMENT);
    expect(decisionHtml).not.toMatch(ACTIVE_LINK);
    expect(decisionHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  test("renders hub health beside its enrolled hosts and active multi-host sessions on Running", () => {
    const line = multiHostLine();
    const html = renderInProvider(<LinePanel line={line} clock={CLOCK} />);
    expect(html).toContain("Hub health");
    expect(html).toContain("degraded");
    expect(html).toContain("Hosts · 2");
    expect(html).toContain("worker-east");
    expect(html).toContain("worker-west");
    expect(html).toContain("world:sweep");
    expect(html).toContain("Sessions · 1");
    expect(html).toContain("PR #12");

    const banners = hubBanners(line, CLOCK);
    expect(banners.map((b) => b.title)).toEqual([
      "Hub health is degraded",
      "Host worker-west is stale",
    ]);

    const panelOnly = renderToStaticMarkup(
      <HubHealthPanel line={line} clock={CLOCK} />,
    );
    expect(panelOnly).toContain("acme/alpha");
    expect(panelOnly).toContain("acme/beta");
  });

  test("safeHref, cardAttrs, hintsFor and forgesFor neutralize javascript: and data: URLs", () => {
    expect(safeHref("https://github.com/acme/alpha/pull/1")).toBe(
      "https://github.com/acme/alpha/pull/1",
    );
    expect(safeHref("http://127.0.0.1:8765/")).toBe("http://127.0.0.1:8765/");
    expect(safeHref("javascript:alert(1)")).toBeNull();
    expect(safeHref("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(safeHref(null)).toBeNull();

    const badAttrs = cardAttrs({
      key: "k1",
      target: "PR #1",
      url: "javascript:alert(1)",
      command: null,
    });
    expect(badAttrs["data-pr"]).toBeUndefined();
    expect(badAttrs["data-issue"]).toBeUndefined();
    expect(
      hintsFor({
        url: "data:text/html,<script>alert(1)</script>",
        command: null,
        commandLabel: "cmd",
        details: false,
      }),
    ).toEqual([]);

    const poisonedLine = multiHostLine();
    poisonedLine.sessions = [];
    const firstNeed = poisonedLine.needs[0];
    expect(firstNeed).toBeDefined();
    if (firstNeed !== undefined) {
      firstNeed.url = "javascript:alert(1)//acme/alpha/pull/42";
    }
    const forges = forgesOf(poisonedLine);
    expect(forges.pulls.get("acme/alpha")).toBeUndefined();
  });
});
