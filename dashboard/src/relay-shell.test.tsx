import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { fixture } from "../fixtures.ts";
import { ALL_HOSTS, hostsOf } from "./host-filter.ts";
import { forgesOf } from "./links.ts";
import { WorkRecordLink } from "./relay-links.tsx";
import { relayWorkItems } from "./relay-model.ts";
import { RelayShell, WorkSubNav } from "./relay-shell.tsx";
import { readFilter } from "./search.ts";

describe("Relay shell chrome and navigation", () => {
  const filter = readFilter("");

  it("renders Work, Merge, Inbox, Health primary navigation, Jig logo, admin links, and theme control", () => {
    const html = renderToStaticMarkup(
      <RelayShell
        view="work"
        setView={() => undefined}
        counts={{ work: 6, merge: 2, needs: 3, history: 8 }}
        filter={filter}
        theme="system"
        setTheme={() => undefined}
        hosts={[
          { id: "host-cedar", name: "Cedar", health: "green" },
          { id: "host-pine", name: "Pine", health: "stale" },
        ]}
        hostScope={ALL_HOSTS}
        setHostScope={() => undefined}
        fresh={<span className="fresh">Updated 2 min ago</span>}
        alarm={false}
      />,
    );

    // Brand logo retains Jig vector paths with theme-specific ink and accent.
    expect(html).toContain('fill="var(--ink)"');
    expect(html).toContain('fill="var(--accent)"');
    expect(html).toContain('aria-label="Jig home"');

    // Primary Relay navigation tabs.
    expect(html).toContain('data-relay-tab="work"');
    expect(html).toContain('data-relay-tab="merge"');
    expect(html).toContain('data-relay-tab="inbox"');
    expect(html).toContain('data-relay-tab="health"');
    expect(html).toContain(">Work<");
    expect(html).toContain(">Merge<");
    expect(html).toContain(">Inbox<");
    expect(html).toContain(">Health<");

    // Administrative / diagnostic views remain reachable from the shell.
    expect(html).toContain('data-view="history"');
    expect(html).toContain('data-view="help"');

    // Host selector lists All dispatches plus each host with stale marker.
    expect(html).toContain('aria-label="Dispatch scope"');
    expect(html).toContain("All dispatches");
    expect(html).toContain("Cedar");
    expect(html).toContain("Pine · stale");

    // Upper-right theme selector exposes System, Light, Dark.
    expect(html).toContain('aria-label="Theme"');
    expect(html).toContain(">System<");
    expect(html).toContain(">Light<");
    expect(html).toContain(">Dark<");
  });

  it("omits the host selector in standalone single-host mode", () => {
    const standalone = fixture("merge").line;
    expect(hostsOf(standalone)).toEqual([]);
    const html = renderToStaticMarkup(
      <RelayShell
        view="needs"
        setView={() => undefined}
        counts={{ merge: 4, needs: 8 }}
        filter={filter}
        theme="light"
        setTheme={() => undefined}
        hosts={hostsOf(standalone)}
        hostScope={ALL_HOSTS}
        setHostScope={() => undefined}
        fresh={<span className="fresh">Updated 2 min ago</span>}
        alarm={false}
      />,
    );
    expect(html).not.toContain('aria-label="Dispatch scope"');
    expect(html).toContain('data-relay-tab="inbox"');
    expect(html).toContain('aria-current="page"');
  });

  it("renders Work sub-navigation for All work, Running, and Queue", () => {
    const html = renderToStaticMarkup(
      <WorkSubNav
        view="running"
        setView={() => undefined}
        counts={{ work: 8, running: 4, queue: 4 }}
        filter={filter}
        theme="dark"
      />,
    );
    expect(html).toContain('data-view="work"');
    expect(html).toContain('data-view="running"');
    expect(html).toContain('data-view="queue"');
  });
});

describe("shared Relay work model and WorkRecordLink", () => {
  const line = fixture("partial").line;
  if (line === null) throw new Error("partial fixture missing line");
  const forges = forgesOf(line);

  it("renders real forge and tracker URLs as external links", () => {
    const prHtml = renderToStaticMarkup(
      <WorkRecordLink
        repo="example-org/api"
        kind="pr"
        identifier={42}
        forges={forges}
      />,
    );
    expect(prHtml).toContain(
      'href="https://forge.example/example-org/api/pull/42"',
    );
    expect(prHtml).toContain(">PR #42<");

    const itemHtml = renderToStaticMarkup(
      <WorkRecordLink
        repo="example-org/api"
        kind="issue"
        identifier="API-91"
        forges={forges}
      />,
    );
    expect(itemHtml).toContain(
      'href="https://issues.example/acme/issue/API-91"',
    );
    expect(itemHtml).toContain(">API-91<");
  });

  it("falls back to clean plain identifiers when links are missing or unsafe", () => {
    const plainIssue = renderToStaticMarkup(
      <WorkRecordLink
        repo="example-org/docs"
        kind="issue"
        identifier="WEB-7"
        forges={forges}
      />,
    );
    expect(plainIssue).not.toContain("href=");
    expect(plainIssue).toContain("record-id-plain");
    expect(plainIssue).toContain(">WEB-7<");

    const unsafePr = renderToStaticMarkup(
      <WorkRecordLink
        repo="example-org/docs"
        kind="pr"
        identifier={99}
        url="javascript:alert(1)"
        forges={null}
      />,
    );
    expect(unsafePr).not.toContain("href=");
    expect(unsafePr).not.toContain("javascript:");
    expect(unsafePr).toContain(">PR #99<");
  });

  it("projects scoped snapshots into Relay work items using real links only", () => {
    const items = relayWorkItems(line, forges);
    expect(items.length).toBeGreaterThan(0);
    const derived = items.find((i) => i.issueKey === "API-93");
    expect(derived?.issueUrl).toBe("https://issues.example/acme/issue/API-93");
    for (const item of items) {
      if (item.prUrl !== null) expect(item.prUrl).toMatch(/^https?:\/\//);
      if (item.issueUrl !== null) expect(item.issueUrl).toMatch(/^https?:\/\//);
    }
  });

  it("keeps distinct records that share a target", () => {
    const need = line.needs[0];
    if (need === undefined) throw new Error("partial fixture missing need");
    const items = relayWorkItems({
      ...line,
      needs: [...line.needs, { ...need, cause: "account-credit" }],
    });
    expect(items.filter((item) => item.source === "need")).toHaveLength(
      line.needs.length + 1,
    );
    expect(new Set(items.map((item) => item.id)).size).toBe(items.length);
  });

  it("keeps independently selectable needs for the same target, stage and cause", () => {
    const need = line.needs[0];
    if (need === undefined) throw new Error("partial fixture missing need");
    const secondReason = "A separate record also needs attention";
    const items = relayWorkItems({
      ...line,
      needs: [...line.needs, { ...need, reason: secondReason }],
    }).filter((item) => item.source === "need" && item.target === need.target);
    expect(items.map((item) => item.reason)).toEqual([
      need.reason,
      secondReason,
    ]);
    expect(new Set(items.map((item) => item.id)).size).toBe(2);
  });
});
