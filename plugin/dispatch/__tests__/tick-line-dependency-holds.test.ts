/**
 * Dependency hold references carried from a PR's linked items keep the target
 * repository the item belongs to and copy the target's title and URL only when
 * the tracker proves readers of both share visibility.
 */
import { describe, expect, it } from "bun:test";
import { teamKeys } from "../../skills/do-item/scripts/lib/tracker/keys.ts";
import { lineInputOf } from "../lib/tick-line.ts";
import type { WantedItem } from "../lib/types.ts";
import type { PrLinkText } from "../../skills/followup/scripts/lib/work-links.ts";

const SESSIONS = { ok: true, source: "fake", workspaces: [] } as const;
const REPO = "acme/core";

function pickup(
  key: string,
  relations: ReadonlyArray<{ type: "blocks"; issue: string }>,
): WantedItem {
  return {
    key,
    title: `Title ${key}`,
    url: `https://tracker.example/${key}`,
    state: "Todo",
    assignee: "factory",
    assignedBy: "maintainer",
    queueIssue: {
      identifier: key,
      relations,
    } as unknown as NonNullable<WantedItem["queueIssue"]>,
  };
}

const LINK: PrLinkText = {
  number: 5,
  url: `https://forge.example/${REPO}/pull/5`,
  headRefName: "web-412-fix",
  body: "",
  closing: [],
};

describe("dependency hold references", () => {
  it("uses the target repository and withholds metadata when visibility is unproven", () => {
    const input = lineInputOf(
      [],
      {
        open: [
          {
            number: 5,
            url: LINK.url,
            title: "Fix the thing",
          },
        ],
        merged: [],
        linkTexts: [LINK],
      },
      {
        pickups: [
          pickup("WEB-412", [
            { type: "blocks", issue: "WEB-900" },
            { type: "blocks", issue: "acme/other#3" },
          ]),
          pickup("WEB-900", []),
          pickup("acme/other#3", []),
        ],
        claimed: [],
        keys: teamKeys("WEB"),
        adapter: "linear",
        issueRepository: null,
        tracker: {
          sharesVisibility: (_issue, other) => !other.includes("/"),
        },
      },
      { ...SESSIONS, workspaces: [] },
      { slug: REPO, branchPattern: "{key_lower}-{slug}" },
    );

    expect(input.dependencyHolds?.get(5)).toEqual([
      {
        repo: "acme/core",
        item: "WEB-900",
        title: "Title WEB-900",
        url: "https://tracker.example/WEB-900",
        source: "tracker-blocks",
      },
      {
        repo: "acme/other",
        item: "acme/other#3",
        title: null,
        url: null,
        source: "tracker-blocks",
      },
    ]);
  });
});
