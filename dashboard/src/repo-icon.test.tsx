/**
 * Repository icons render beside repository names across the dispatch
 * dashboard (links, repository list, repository filter chips, and enrolled hub
 * hosts), each row owning its own icon: an unsafe value is rejected, an
 * absent one stays absent, and a hub host's row resolves that host's entry
 * rather than whichever entry shares the slug.
 */
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  LineHost,
  LineRepo,
  LineSnapshot,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { fixture } from "../fixtures.ts";
import { FacetControls } from "./facet-controls.tsx";
import { HubHealthPanel } from "./hub-health.tsx";
import { RepoRows } from "./line.tsx";
import { RepoLink, StandingSource } from "./pr.tsx";
import { repoIconOf } from "./repo-icon.tsx";
import type { Clock } from "./view.ts";

const svgIcon = (shape: string) =>
  `data:image/svg+xml;base64,${Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">${shape}</svg>`,
  ).toString("base64")}`;

const ALPHA_ICON = svgIcon('<rect width="16" height="16"/>');
const BETA_ICON = svgIcon('<circle cx="8" cy="8" r="6"/>');
const HOST_B_ICON = svgIcon('<rect x="2" y="2" width="12" height="12"/>');
const UNSAFE_ICON = "https://evil.example/icon.png";

const CLOCK: Clock = {
  nowMs: Date.parse("2026-12-09T12:05:00.000Z"),
  timeZone: "UTC",
};

const HOST_A: LineHost = {
  host: "host-a",
  name: "Alpha host",
  incarnation: "inc-1",
  version: "0.1.0",
  repositories: ["acme/alpha", "acme/beta", "acme/gamma"],
  lastReportAt: "2026-12-09T12:04:00.000Z",
  health: "green",
};

/** A hub-shaped line: entries stamped with the host that reported them. */
function hubLine(
  repos: Array<Partial<LineRepo>>,
  hosts: LineHost[],
): LineSnapshot {
  const base = fixture("loud").line;
  if (!base) throw new Error("loud fixture has no line");
  const first = base.repos[0];
  if (!first) throw new Error("loud fixture needs a repo");
  return {
    ...base,
    repos: repos.map((repo) => ({
      ...first,
      path: "unused",
      ...repo,
    })) as LineRepo[],
    hosts,
  };
}

function count(html: string, needle: string): number {
  return html.split(needle).length - 1;
}

describe("dashboard repository icons", () => {
  test("repoIconOf matches case-insensitively, rejects unsafe URIs, and skips malformed keys", () => {
    const line = hubLine(
      [
        { slug: "acme/alpha", icon: ALPHA_ICON, host: "host-a" },
        { slug: 3 as unknown as string, icon: BETA_ICON, host: "host-a" },
        { slug: "acme/beta", icon: UNSAFE_ICON, host: "host-a" },
      ],
      [HOST_A],
    );
    expect(repoIconOf(line, "acme/alpha")).toBe(ALPHA_ICON);
    expect(repoIconOf(line, "ACME/ALPHA")).toBe(ALPHA_ICON);
    // The unsafe entry does not resolve, and the malformed slug between it
    // and the requested repository does not throw.
    expect(repoIconOf(line, "acme/beta")).toBeNull();
    expect(repoIconOf(line, "acme/unknown")).toBeNull();
    expect(repoIconOf(line, null)).toBeNull();
    expect(repoIconOf(line, 3 as unknown as string)).toBeNull();
  });

  test("repoIconOf matches the host the caller names, not the first slug hit", () => {
    const line = hubLine(
      [
        { slug: "acme/alpha", icon: ALPHA_ICON, host: "host-a" },
        { slug: "acme/alpha", icon: HOST_B_ICON, host: "host-b" },
      ],
      [HOST_A],
    );
    expect(repoIconOf(line, "acme/alpha", "host-a")).toBe(ALPHA_ICON);
    expect(repoIconOf(line, "acme/alpha", "host-b")).toBe(HOST_B_ICON);
    expect(repoIconOf(line, "acme/alpha")).toBe(ALPHA_ICON);
    expect(repoIconOf(line, "acme/alpha", "host-c")).toBeNull();
  });

  test("RepoLink renders the icon beside the repository slug", () => {
    const line = hubLine(
      [
        { slug: "acme/alpha", icon: ALPHA_ICON, host: "host-a" },
        { slug: "acme/beta", icon: UNSAFE_ICON, host: "host-a" },
      ],
      [HOST_A],
    );
    const html = renderToStaticMarkup(
      <StandingSource.Provider value={{ line, clock: CLOCK }}>
        <RepoLink
          repo="acme/alpha"
          url="https://github.com/acme/alpha/pull/1"
        />
        <RepoLink repo="acme/beta" url="https://github.com/acme/beta/pull/2" />
      </StandingSource.Provider>,
    );
    expect(count(html, `src="${ALPHA_ICON}"`)).toBe(1);
    expect(html).not.toContain("evil.example");
  });

  test("each row owns its icon in RepoRows and HubHealthPanel", () => {
    const line = hubLine(
      [
        { slug: "acme/alpha", icon: ALPHA_ICON, host: "host-a" },
        { slug: "acme/beta", icon: BETA_ICON, host: "host-a" },
        // No icon value at all: absent, not borrowed.
        { slug: "acme/gamma", host: "host-a" },
      ],
      [{ ...HOST_A, repositories: ["acme/alpha", "acme/gamma"] }],
    );
    const rowsHtml = renderToStaticMarkup(
      <StandingSource.Provider value={{ line, clock: CLOCK }}>
        <RepoRows repos={line.repos} clock={CLOCK} />
      </StandingSource.Provider>,
    );
    // One image per owning entry: alpha and beta, nothing for gamma.
    expect(count(rowsHtml, `src="${ALPHA_ICON}"`)).toBe(1);
    expect(count(rowsHtml, `src="${BETA_ICON}"`)).toBe(1);
    expect(count(rowsHtml, `class="repoIcon"`)).toBe(2);
    expect(rowsHtml).not.toContain("evil.example");

    const hubHtml = renderToStaticMarkup(
      <StandingSource.Provider value={{ line, clock: CLOCK }}>
        <HubHealthPanel line={line} clock={CLOCK} />
      </StandingSource.Provider>,
    );
    expect(count(hubHtml, `src="${ALPHA_ICON}"`)).toBe(1);
    expect(count(hubHtml, "acme/alpha")).toBeGreaterThanOrEqual(1);
  });

  test("a hub host's rows resolve that host's entry and keep absence absent", () => {
    const line = hubLine(
      [
        { slug: "acme/alpha", icon: ALPHA_ICON, host: "host-a" },
        { slug: "acme/beta", icon: BETA_ICON, host: "host-a" },
        // The same slug on a second host, with no icon: the row shows no
        // icon rather than borrowing host-a's.
        { slug: "acme/alpha", host: "host-b" },
      ],
      [
        {
          ...HOST_A,
          repositories: ["acme/alpha", "acme/beta"],
        },
        {
          host: "host-b",
          name: "Beta host",
          incarnation: "inc-1",
          version: "0.1.0",
          repositories: ["acme/alpha"],
          lastReportAt: "2026-12-09T12:04:00.000Z",
          health: "green",
        },
      ],
    );
    const hubHtml = renderToStaticMarkup(
      <StandingSource.Provider value={{ line, clock: CLOCK }}>
        <HubHealthPanel line={line} clock={CLOCK} />
      </StandingSource.Provider>,
    );
    expect(count(hubHtml, `src="${ALPHA_ICON}"`)).toBe(1);
    expect(count(hubHtml, `src="${BETA_ICON}"`)).toBe(1);

    const rowsHtml = renderToStaticMarkup(
      <StandingSource.Provider value={{ line, clock: CLOCK }}>
        <RepoRows repos={line.repos} clock={CLOCK} />
      </StandingSource.Provider>,
    );
    // Three entries, two icons: host-b's alpha keeps its absence.
    expect(count(rowsHtml, `class="repoIcon"`)).toBe(2);
  });

  test("hub hosts with the same slug each show their own icon", () => {
    const line = hubLine(
      [
        { slug: "acme/alpha", icon: ALPHA_ICON, host: "host-a" },
        { slug: "acme/alpha", icon: HOST_B_ICON, host: "host-b" },
      ],
      [
        {
          ...HOST_A,
          repositories: ["acme/alpha"],
        },
        {
          host: "host-b",
          name: "Beta host",
          incarnation: "inc-1",
          version: "0.1.0",
          repositories: ["acme/alpha"],
          lastReportAt: "2026-12-09T12:04:00.000Z",
          health: "green",
        },
      ],
    );
    const hubHtml = renderToStaticMarkup(
      <StandingSource.Provider value={{ line, clock: CLOCK }}>
        <HubHealthPanel line={line} clock={CLOCK} />
      </StandingSource.Provider>,
    );
    expect(count(hubHtml, `src="${ALPHA_ICON}"`)).toBe(1);
    expect(count(hubHtml, `src="${HOST_B_ICON}"`)).toBe(1);
  });

  test("FacetControls shows each repository's chip icon, rejecting unsafe and absent alike", () => {
    const line = hubLine(
      [
        { slug: "acme/alpha", icon: ALPHA_ICON, host: "host-a" },
        { slug: "acme/beta", icon: UNSAFE_ICON, host: "host-a" },
        { slug: "acme/gamma", host: "host-a" },
      ],
      [HOST_A],
    );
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
                { value: "acme/gamma", count: 1 },
              ],
            },
          }}
          replace={() => undefined}
          clear={() => undefined}
        />
      </StandingSource.Provider>,
    );
    // Alpha's chip owns its image; the rejected (unsafe) and the absent
    // (no value) repositories both fall back to the branch glyph.
    expect(count(html, `src="${ALPHA_ICON}"`)).toBe(1);
    expect(count(html, "lucide-git-branch")).toBe(2);
    expect(html).not.toContain("evil.example");
  });
});
