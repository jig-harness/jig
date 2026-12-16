import { describe, expect, it } from "bun:test";
import { fixture } from "../fixtures.ts";
import {
  derivedLink,
  forgesOf,
  repoHome,
  resolveItemLink,
  resolvePrLink,
  resolveWorkLink,
  withDerivedLinks,
} from "./links.ts";

describe("a repository's own page", () => {
  const web = "https://forge.example/example-org/web";

  it("comes from its pull request or its own issue", () => {
    expect(repoHome("example-org/web", `${web}/pull/7`)).toBe(web);
    expect(repoHome("example-org/web", `${web}/issues/7`)).toBe(web);
  });

  it("is not taken from an issue kept in another repository", () => {
    expect(
      repoHome(
        "example-org/web",
        "https://forge.example/example-org/tracker/issues/7",
      ),
    ).toBeNull();
  });

  it("is unknown from any other address, or none", () => {
    expect(
      repoHome("example-org/web", "https://issues.example/WEB-1"),
    ).toBeNull();
    expect(repoHome("example-org/web", null)).toBeNull();
  });
});

describe("the links the line tells", () => {
  const line = fixture("partial").line;
  if (line === null) throw new Error("the scenario has a line");
  const forges = forgesOf(line);

  it("work out an item's link from another item link of its repository's tracker", () => {
    expect(derivedLink("example-org/api", "#245", forges)).toBe(
      "https://forge.example/example-org/api/issues/245",
    );
    expect(derivedLink("example-org/api", "API-91", forges)).toBe(
      "https://issues.example/acme/issue/API-91",
    );
  });

  it("work out nothing for a repository whose tracker the line holds no link of", () => {
    expect(derivedLink("example-org/docs", "WEB-3", forges)).toBeNull();
  });

  it("fill a card whose record holds no link, and leave one that does", () => {
    const linked = withDerivedLinks(line);
    const queued = (target: string) =>
      linked.queue.find((q) => q.target === target)?.url;
    expect(queued("API-93")).toBe("https://issues.example/acme/issue/API-93");
    expect(queued("API-80")).toBe(
      "https://issues.example/acme/issue/API-80/backfill-the-ledger",
    );
  });

  it("resolves real forge and tracker URLs and returns null when missing or unsafe", () => {
    expect(resolvePrLink("example-org/api", 42, null, forges)).toBe(
      "https://forge.example/example-org/api/pull/42",
    );
    expect(
      resolvePrLink(
        "example-org/api",
        "PR #42",
        "https://forge.example/example-org/api/pull/42",
        null,
      ),
    ).toBe("https://forge.example/example-org/api/pull/42");
    expect(resolveItemLink("example-org/api", "API-99", null, forges)).toBe(
      "https://issues.example/acme/issue/API-99",
    );
    expect(
      resolveItemLink("example-org/docs", "WEB-7", null, forges),
    ).toBeNull();
    expect(
      resolveWorkLink(
        "example-org/docs",
        "WEB-7",
        "javascript:alert(1)",
        forges,
      ),
    ).toBeNull();
    expect(
      resolveWorkLink("example-org/docs", "PR #9", "data:text/html,x", null),
    ).toBeNull();
  });

  it("harvests tracker bases from linked items and dependency holds", () => {
    const withNested = {
      ...line,
      ready: [
        ...(line.ready ?? []),
        {
          repo: "example-org/mobile",
          pr: 88,
          url: "https://forge.example/example-org/mobile/pull/88",
          title: "Mobile update",
          links: {
            items: [
              {
                key: "MOB-10",
                url: "https://tracker.example/mob/issue/MOB-10",
              },
              { key: "MOB-11", url: null },
            ],
            prs: [],
          },
          head: "a".repeat(40),
          place: "ready" as const,
          lane: "merge-now" as const,
          says: "ready",
          act: null,
          waitingFor: null,
          command: null,
          withheld: null,
          requested: [],
          failing: [],
          failingOmitted: 0,
          conditions: [],
          unblocks: [],
          since: "2026-11-03T16:00:00.000Z",
          mergeEvidence: {
            issuePriority: "high" as const,
            dependencyHoldsReleased: [
              {
                repo: "example-org/mobile",
                item: "MOB-12",
                title: "Blocked item",
                url: null,
                source: "tracker-blocks" as const,
              },
            ],
            highRiskChangedLines: 10,
            totalChangedLines: 20,
            baseBranch: "main",
            baseHead: "b".repeat(40),
            head: "a".repeat(40),
            readySince: "2026-11-03T16:00:00.000Z",
            observedAt: "2026-11-03T16:00:00.000Z",
            recheckHints: [],
          },
        },
      ],
    };
    const derived = withDerivedLinks(withNested);
    const readyCard = derived.ready?.find((r) => r.pr === 88);
    expect(readyCard?.links?.items[1]?.url).toBe(
      "https://tracker.example/mob/issue/MOB-11",
    );
    expect(readyCard?.mergeEvidence?.dependencyHoldsReleased[0]?.url).toBe(
      "https://tracker.example/mob/issue/MOB-12",
    );
  });
});
