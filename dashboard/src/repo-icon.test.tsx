/**
 * Repository icons render beside repository names across the dispatch
 * dashboard (links, repository list, repository filter chips, and enrolled hub
 * hosts) and ignore unsafe or absent icon values.
 */
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { LineSnapshot } from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { fixture } from "../fixtures.ts";
import { FacetControls } from "./facet-controls.tsx";
import { HubHealthPanel } from "./hub-health.tsx";
import { RepoRows } from "./line.tsx";
import { RepoLink, StandingSource } from "./pr.tsx";
import { repoIconOf } from "./repo-icon.tsx";
import type { Clock } from "./view.ts";

const SVG_ICON = `data:image/svg+xml;base64,${Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16"/></svg>',
).toString("base64")}`;

const CLOCK: Clock = {
  nowMs: Date.parse("2026-12-09T12:05:00.000Z"),
  timeZone: "UTC",
};

function lineWithIcons(): LineSnapshot {
  const base = fixture("loud").line;
  if (!base) throw new Error("loud fixture has no line");
  const [first, second] = base.repos;
  if (!first || !second) throw new Error("loud fixture needs two repos");
  return {
    ...base,
    repos: [
      { ...first, slug: "acme/alpha", icon: SVG_ICON },
      { ...second, slug: "acme/beta", icon: "https://evil.example/icon.png" },
    ],
    hosts: [
      {
        host: "host-a",
        name: "Alpha host",
        incarnation: "inc-1",
        version: "0.1.0",
        repositories: ["acme/alpha", "acme/beta"],
        lastReportAt: "2026-12-09T12:04:00.000Z",
        health: "green",
      },
    ],
  };
}

describe("dashboard repository icons", () => {
  test("repoIconOf matches case-insensitively and rejects unsafe URIs", () => {
    const line = lineWithIcons();
    expect(repoIconOf(line, "acme/alpha")).toBe(SVG_ICON);
    expect(repoIconOf(line, "ACME/ALPHA")).toBe(SVG_ICON);
    expect(repoIconOf(line, "acme/beta")).toBeNull();
    expect(repoIconOf(line, "acme/unknown")).toBeNull();
  });

  test("RepoLink renders the icon beside the repository slug", () => {
    const line = lineWithIcons();
    const html = renderToStaticMarkup(
      <StandingSource.Provider value={{ line, clock: CLOCK }}>
        <RepoLink
          repo="acme/alpha"
          url="https://github.com/acme/alpha/pull/1"
        />
        <RepoLink repo="acme/beta" url="https://github.com/acme/beta/pull/2" />
      </StandingSource.Provider>,
    );
    expect(html).toContain(`<img class="repoIcon" src="${SVG_ICON}"`);
    expect(html).not.toContain("evil.example");
  });

  test("RepoRows and HubHealthPanel display icons beside repositories", () => {
    const line = lineWithIcons();
    const rowsHtml = renderToStaticMarkup(
      <StandingSource.Provider value={{ line, clock: CLOCK }}>
        <RepoRows repos={line.repos} clock={CLOCK} />
      </StandingSource.Provider>,
    );
    expect(rowsHtml).toContain(`<img class="repoIcon" src="${SVG_ICON}"`);
    expect(rowsHtml).not.toContain("evil.example");

    const hubHtml = renderToStaticMarkup(
      <StandingSource.Provider value={{ line, clock: CLOCK }}>
        <HubHealthPanel line={line} clock={CLOCK} />
      </StandingSource.Provider>,
    );
    expect(hubHtml).toContain(`<img class="repoIcon" src="${SVG_ICON}"`);
    expect(hubHtml).toContain("acme/alpha");
    expect(hubHtml).toContain("acme/beta");
  });

  test("FacetControls uses the repo icon on repository filter chips and falls back when absent", () => {
    const line = lineWithIcons();
    const html = renderToStaticMarkup(
      <StandingSource.Provider value={{ line, clock: CLOCK }}>
        <FacetControls
          view="needs"
          filter={{ query: "", values: {} }}
          results={{
            shown: 3,
            total: 3,
            oldest: null,
            active: false,
            counts: {
              repo: [
                { value: "acme/alpha", count: 2 },
                { value: "acme/beta", count: 1 },
              ],
            },
          }}
          replace={() => undefined}
          clear={() => undefined}
        />
      </StandingSource.Provider>,
    );
    expect(html).toContain(`<img class="repoIcon" src="${SVG_ICON}"`);
    // acme/beta falls back to the lucide GitBranch SVG icon.
    expect(html).toContain("lucide-git-branch");
  });
});
