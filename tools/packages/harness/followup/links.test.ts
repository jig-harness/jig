import { describe, expect, test } from "bun:test";
import { referencingKeys } from "../../../../packages/harness/src/skills/followup/lib/work-links.ts";
import { trackerConfigFrom } from "../../../../plugin/shared/tracker/config.ts";
import { issueKeysOf } from "../../../../plugin/shared/tracker/keys.ts";
import * as facts from "../../../../packages/harness/src/skills/followup/lib/facts.ts";
import * as itemStatus from "../../../../packages/harness/src/skills/followup/lib/item-status.ts";
import {
  recordVerdict,
  type RunFile,
} from "../../../../packages/harness/src/skills/followup/lib/run.ts";
import { settle } from "../../../../packages/harness/src/skills/followup/lib/settle.ts";
import { factsOf } from "./helpers.ts";

const BRANCH = "feature/ABC-123-add-export";
const MERGE = "d".repeat(40);

const linear = (issueLink = "closes") => ({
  issue_tracker: { adapter: "linear", team: "ABC" },
  pull_requests: { issue_link: issueLink, branch_name: "feature/{key}-{slug}" },
});

const github = {
  issue_tracker: {
    adapter: "github",
    github: { repository: "code-org/application" },
  },
  pull_requests: { branch_name: "feature/{key_lower}-{slug}" },
};

/** The merged pull request's facts as `gatherFacts` builds them from `read`. */
function mergeFacts(read: ReturnType<typeof facts.itemOf>) {
  return factsOf({
    headRefName: BRANCH,
    mergeSha: MERGE,
    item: read.item,
    items: read.items,
    links: read.links,
    epics: read.epics,
  });
}

/** The plans `item` writes for the merge's items, each read with no label. */
function plansOf(
  read: ReturnType<typeof facts.itemOf>,
  state: "done" | "in_review" = "done",
) {
  const merged = mergeFacts(read);
  const run: RunFile = {
    schema: 1,
    pr: merged.pr,
    startedAt: "2026-12-09T00:00:00.000Z",
    facts: merged,
    arms: { apply: [], skipped: [] },
    verdicts: {},
    marker: 1,
  };
  return itemStatus.withItemPlans(
    run,
    read.items.map((i) => ({ key: i.key, labels: [] })),
    "manual-ops",
    { state, closer: null },
  );
}

const kinds = (read: ReturnType<typeof facts.itemOf>) =>
  (read.links ?? []).map((l) => [l.key, l.kind]);

describe("only a closing link moves an item the merge names", () => {
  test("a branch named after an item the description only references plans no move", () => {
    const read = facts.itemOf(linear(), "References ABC-123", BRANCH);
    expect(read.items).toEqual([]);
    expect(plansOf(read).ok).toBe(false);
    expect(kinds(read)).toEqual([["ABC-123", "contributes"]]);
    const [referenced] = itemStatus.referencedItems(mergeFacts(read));
    expect(referenced).toMatchObject({
      key: "ABC-123",
      kind: "contributes",
      namedBy: ["description", "branch"],
    });
    expect(referenced?.comment).toContain(MERGE);
    expect(referenced?.comment).toContain("#7");
  });

  test("an archived Linear reference settles with evidence and no comment", async () => {
    const read = facts.itemOf(
      linear(),
      "References ABC-123 and ABC-124",
      BRANCH,
    );
    const merged = mergeFacts(read);
    const archived = await itemStatus.archivedReferences(
      merged,
      async (key) => ({
        archivedAt: key === "ABC-123" ? "2026-01-15T00:00:00Z" : null,
      }),
    );
    expect(archived).toEqual({
      archived: ["ABC-123"],
      closedAtMerge: [],
      failures: [],
    });
    const refs = itemStatus.referencedItems(
      merged,
      archived.archived,
      archived.failures,
    );
    expect(refs[0]).toMatchObject({
      key: "ABC-123",
      comment: null,
      marker: null,
    });
    expect(refs[1]?.comment).toContain(MERGE);
    const recorded = recordVerdict(
      {
        schema: 1,
        pr: merged.pr,
        startedAt: "2026-12-09T00:00:00.000Z",
        facts: merged,
        arms: { apply: ["tracker"], skipped: [] },
        verdicts: {},
        marker: 1,
        archivedReferences: archived.archived,
      },
      "tracker",
      "owed",
      "Commented on ABC-124",
      ["ABC-124"],
    );
    expect(recorded.ok).toBe(true);
    if (!recorded.ok) return;
    const settled = settle(recorded.value);
    expect(settled.ok && settled.value.ending).toBe("done");
    expect(settled.ok && settled.value.referenced).toEqual(refs);
    expect(settled.ok && settled.value.rows[0]?.evidence).toContain(
      "ABC-123 is archived",
    );
    expect(settled.ok && settled.value.rows[0]?.items).toContain("ABC-123");
  });

  test("reads every key the branch carries, wherever it stands", () => {
    const read = facts.itemOf(
      linear(),
      "Closes ABC-123",
      "feature/ABC-123-fix-abc-9",
    );
    expect(kinds(read)).toEqual([
      ["ABC-123", "closes"],
      ["ABC-9", "contributes"],
    ]);
  });

  const MERGED_AT = "2026-12-09T10:00:00Z";
  const AFTER = "2026-12-09T10:00:03Z";
  const closures: Array<[string, string, string | null, string]> = [
    ["the branch names, completed at the merge", "", AFTER, "ambiguous"],
    [
      "the branch and the description name, completed at the merge",
      "References ABC-123",
      AFTER,
      "ambiguous",
    ],
    ["completed before the merge", "", "2026-12-08T10:00:00Z", "contributes"],
    ["still open", "", null, "contributes"],
  ];
  test.each(closures)(
    "a contribution %s: body %j, completed %p, reads as %s",
    async (_name, body, completedAt, kind) => {
      const merged = {
        ...mergeFacts(facts.itemOf(linear(), body, BRANCH)),
        mergedAt: MERGED_AT,
      };
      const read = await itemStatus.archivedReferences(merged, async () => ({
        archivedAt: null,
        completedAt,
      }));
      const [referenced] = itemStatus.referencedItems(
        merged,
        read.archived,
        read.failures,
        read.closedAtMerge,
      );
      expect(referenced?.kind).toBe(kind as "ambiguous");
      expect(referenced?.comment === null).toBe(kind === "ambiguous");
      const settled = settle({
        schema: 1,
        pr: merged.pr,
        startedAt: MERGED_AT,
        facts: merged,
        arms: { apply: [], skipped: [] },
        verdicts: {},
        marker: 1,
        closedAtMergeReferences: read.closedAtMerge,
      });
      expect(settled.ok && settled.value.ending).toBe(
        kind === "ambiguous" ? "failed" : "done",
      );
    },
  );

  const leftForPerson: Array<[string, string, string | null, string]> = [
    [
      "archived as well as completed at the merge",
      MERGED_AT,
      AFTER,
      "it was completed at or after the merge and",
    ],
    [
      "merged at a time that does not read",
      "not-a-date",
      null,
      "it was completed, the merge time is unknown, and",
    ],
  ];
  test.each(leftForPerson)(
    "a branch-named contribution %s is left for a person",
    async (_name, mergedAt, archivedAt, reason) => {
      const merged = {
        ...mergeFacts(facts.itemOf(linear(), "", BRANCH)),
        mergedAt,
      };
      const read = await itemStatus.archivedReferences(merged, async () => ({
        archivedAt,
        completedAt: AFTER,
      }));
      expect(read.closedAtMerge).toEqual(["ABC-123"]);
      expect(read.archived).toEqual([]);
      const [referenced] = itemStatus.referencedItems(
        merged,
        read.archived,
        read.failures,
        read.closedAtMerge,
      );
      expect(referenced?.kind).toBe("ambiguous");
      expect(referenced?.comment).toBeNull();
      expect(referenced?.reason).toContain(reason);
    },
  );

  test("an archived item completed before the merge stays archived", async () => {
    const merged = {
      ...mergeFacts(facts.itemOf(linear(), "", BRANCH)),
      mergedAt: MERGED_AT,
    };
    const read = await itemStatus.archivedReferences(merged, async () => ({
      archivedAt: AFTER,
      completedAt: "2026-12-08T10:00:00Z",
    }));
    expect(read).toEqual({
      archived: ["ABC-123"],
      closedAtMerge: [],
      failures: [],
    });
  });

  test("an item only the description names is not the branch's to close", async () => {
    const merged = {
      ...mergeFacts(facts.itemOf(linear(), "References ABC-5", "topic")),
      mergedAt: MERGED_AT,
    };
    const read = await itemStatus.archivedReferences(merged, async () => ({
      archivedAt: null,
      completedAt: AFTER,
    }));
    expect(read.closedAtMerge).toEqual([]);
  });

  test("checks every merged contribution and preserves each unread status", async () => {
    const merged = mergeFacts(
      facts.itemOf(
        linear(),
        "Closes ABC-123. References ABC-124 and ABC-125",
        BRANCH,
      ),
    );
    const calls: string[] = [];
    const lookup = async (key: string) => {
      calls.push(key);
      return key === "ABC-124" ? null : { archivedAt: "2026-01-15" };
    };
    await itemStatus.archivedReferences({ ...merged, mode: "preview" }, lookup);
    await expect(
      itemStatus.archivedReferences(merged, lookup),
    ).rejects.toMatchObject({
      code: "not-found",
      check: {
        archived: ["ABC-125"],
        failures: [
          {
            key: "ABC-124",
            code: "not-found",
            reason: "Issue ABC-124 not found",
          },
        ],
      },
    });
    expect(calls).toEqual(["ABC-124", "ABC-125"]);
  });

  test("records an unclassified lookup throw and continues the scan", async () => {
    const merged = mergeFacts(
      facts.itemOf(
        linear(),
        "Closes ABC-123. References ABC-124 and ABC-125",
        BRANCH,
      ),
    );
    const calls: string[] = [];
    const lookup = async (key: string) => {
      calls.push(key);
      if (key === "ABC-124") {
        const error = new Error("lookup timed out");
        error.name = "TimeoutError";
        throw error;
      }
      return { archivedAt: "2026-01-15" };
    };
    await expect(
      itemStatus.archivedReferences(merged, lookup),
    ).rejects.toMatchObject({
      code: "unreachable",
      check: {
        archived: ["ABC-125"],
        failures: [
          {
            key: "ABC-124",
            code: "unreachable",
            reason: "lookup timed out",
          },
        ],
      },
    });
    expect(calls).toEqual(["ABC-124", "ABC-125"]);
  });

  test("the same branch with a closing keyword still plans the post-merge state", () => {
    const read = facts.itemOf(linear(), "Closes ABC-123", BRANCH);
    expect(read.items).toEqual([{ key: "ABC-123", source: "description" }]);
    expect(kinds(read)).toEqual([["ABC-123", "closes"]]);
    const planned = plansOf(read);
    expect(
      planned.ok && planned.value.plans.map((p) => [p.key, p.state]),
    ).toEqual([["ABC-123", "done"]]);
    expect(itemStatus.referencedItems(mergeFacts(read))).toEqual([]);
  });

  test("a description that names no key plans no move and reports the branch as the only source", () => {
    const read = facts.itemOf(linear(), "Adds the export button.", BRANCH);
    expect(read.items).toEqual([]);
    expect(read.links?.[0]).toMatchObject({
      key: "ABC-123",
      kind: "contributes",
      closedBy: [],
      namedBy: ["branch"],
    });
    expect(read.links?.[0]?.reason).toContain("named only by the branch");
  });

  test("a closing title beside a referencing description is ambiguous: no move, the disagreement reported", () => {
    const read = facts.itemOf(
      linear(),
      "References ABC-123",
      BRANCH,
      undefined,
      {
        title: "Fixes ABC-123: add the export",
      },
    );
    expect(read.items).toEqual([]);
    expect(read.links?.[0]).toMatchObject({
      key: "ABC-123",
      kind: "ambiguous",
      closedBy: ["title"],
      namedBy: ["description", "title", "branch"],
    });
    expect(read.links?.[0]?.reason).toContain("only references it");
    const [referenced] = itemStatus.referencedItems(mergeFacts(read));
    expect(referenced).toMatchObject({ kind: "ambiguous", comment: null });
  });

  test("the forge's closing link beside a referencing description is ambiguous", () => {
    const read = facts.itemOf(
      github,
      "Refs #12",
      "feature/12-add-export",
      "code-org/application",
      { forgeClosing: [{ number: 12, repository: "code-org/application" }] },
    );
    expect(read.items).toEqual([]);
    expect(kinds(read)).toEqual([["#12", "ambiguous"]]);
  });

  test("forge closing links that cannot be read leave a referenced item ambiguous", () => {
    const read = facts.itemOf(
      github,
      "Refs #12",
      "feature/12-add-export",
      "code-org/application",
      { forgeClosing: null },
    );
    expect(read.items).toEqual([]);
    expect(kinds(read)).toEqual([["#12", "ambiguous"]]);
  });

  test("the forge's closing link alone closes the item", () => {
    const read = facts.itemOf(
      github,
      "Adds the export button.",
      "feature/12-add-export",
      "code-org/application",
      { forgeClosing: [{ number: 12, repository: "code-org/application" }] },
    );
    expect(read.items).toEqual([{ key: "#12", source: "forge" }]);
    expect(kinds(read)).toEqual([["#12", "closes"]]);
  });

  test("a refs-policy repository still moves the item its Refs line names to the post-merge state", () => {
    const read = facts.itemOf(linear("refs"), "Refs ABC-123", BRANCH);
    expect(read.items).toEqual([{ key: "ABC-123", source: "description" }]);
    expect(kinds(read)).toEqual([["ABC-123", "closes"]]);
    const planned = plansOf(read, "in_review");
    expect(
      planned.ok && planned.value.plans.map((p) => [p.key, p.state]),
    ).toEqual([["ABC-123", "in_review"]]);
  });

  test("a Conventional Commits type in the title is no closing keyword", () => {
    const read = facts.itemOf(
      linear(),
      "References ABC-123",
      BRANCH,
      undefined,
      {
        title: "fix: ABC-123 handle a missing column",
      },
    );
    expect(read.items).toEqual([]);
    expect(kinds(read)).toEqual([["ABC-123", "contributes"]]);
  });

  test("a title closes nothing on a tracker that reads no closing keyword there", () => {
    const jira = {
      issue_tracker: {
        adapter: "jira",
        team: "ABC",
        jira: { site: "https://example.atlassian.net" },
      },
      pull_requests: { branch_name: "feature/{key}-{slug}" },
    };
    const read = facts.itemOf(jira, "", BRANCH, undefined, {
      title: "Fixes ABC-123 crash",
    });
    expect(read.items).toEqual([]);
    expect(kinds(read)).toEqual([["ABC-123", "contributes"]]);
  });

  test("on GitHub Issues a bare or see-also number is no item: it may be a pull request", () => {
    const read = facts.itemOf(
      github,
      "Closes #12\n\nSee #13 for the earlier attempt; follows #14.",
      "feature/12-add-export",
      "code-org/application",
      { forgeClosing: [{ number: 12, repository: "code-org/application" }] },
    );
    expect(kinds(read)).toEqual([["#12", "closes"]]);
  });

  test("the merge comment ends with a marker naming the pull request and its merge", () => {
    const read = facts.itemOf(linear(), "References ABC-123", BRANCH);
    const [referenced] = itemStatus.referencedItems(mergeFacts(read));
    expect(referenced?.marker).toBe(
      `<!-- jig:followup-reference pr=7 merge=${MERGE} -->`,
    );
    expect(referenced?.comment?.endsWith(referenced?.marker ?? "-")).toBe(true);
  });

  test("a merge with an ambiguous item ends failed for a person, and the report names it", () => {
    const read = facts.itemOf(
      linear(),
      "References ABC-123",
      BRANCH,
      undefined,
      {
        title: "Fixes ABC-123: add the export",
      },
    );
    const run: RunFile = {
      schema: 1,
      pr: 7,
      startedAt: "2026-12-09T00:00:00.000Z",
      facts: mergeFacts(read),
      arms: { apply: [], skipped: [] },
      verdicts: {},
      marker: 1,
    };
    const settled = settle(run);
    expect(settled.ok && settled.value.ending).toBe("failed");
    expect(settled.ok && settled.value.because).toEqual(["tracker"]);
    expect(settled.ok && settled.value.referenced.map((r) => r.key)).toEqual([
      "ABC-123",
    ]);
  });
  test("a closing item beside an ambiguous one is still planned when the tracker arm is unread", () => {
    const read = facts.itemOf(
      linear(),
      "Closes ABC-123\nReferences ABC-124",
      BRANCH,
      undefined,
      { title: "Fixes ABC-124: add the export" },
    );
    const run: RunFile = {
      schema: 1,
      pr: 7,
      startedAt: "2026-12-09T00:00:00.000Z",
      facts: mergeFacts(read),
      arms: { apply: ["tracker"], skipped: [] },
      verdicts: {
        tracker: {
          verdict: "unread",
          check: "answered",
          items: [],
          evidence: "ABC-124 is ambiguous",
        },
      } as unknown as RunFile["verdicts"],
      marker: 1,
    };
    const settled = settle(run);
    expect(settled.ok).toBe(false);
    if (settled.ok) return;
    expect(settled.failure.code).toBe("unsettled");
    expect(settled.failure.reason).toContain("no item plan for");
    expect(settled.failure.reason).toContain("ABC-123");
    expect(settled.failure.reason).not.toContain("ABC-124");
  });

  test("an unread tracker verdict with no ambiguous item gives no missing-plan refusal", () => {
    const read = facts.itemOf(
      linear(),
      "Closes ABC-123\nReferences ABC-124",
      BRANCH,
      undefined,
      { title: "Add the export" },
    );
    const run: RunFile = {
      schema: 1,
      pr: 7,
      startedAt: "2026-12-09T00:00:00.000Z",
      facts: mergeFacts(read),
      arms: { apply: ["tracker"], skipped: [] },
      verdicts: {
        tracker: {
          verdict: "unread",
          check: "answered",
          items: [],
          evidence: "the tracker could not be read",
        },
      } as unknown as RunFile["verdicts"],
      marker: 1,
    };
    const settled = settle(run);
    expect(settled.ok).toBe(true);
  });

  test("a key only the branch carries is commented on as a branch name, not a reference", () => {
    const read = facts.itemOf(linear(), "Adds the export button.", BRANCH);
    const [referenced] = itemStatus.referencedItems(mergeFacts(read));
    expect(referenced?.comment).toContain("in its branch name");
    expect(referenced?.comment).not.toContain("references ABC-123");
  });
});

describe("referencingKeys", () => {
  test("names the keys after a referencing phrase and not a bare mention", () => {
    const keys = issueKeysOf(trackerConfigFrom(linear()));
    expect(keys).not.toBeNull();
    if (keys === null) return;
    expect(referencingKeys("Related to ABC-5, see also ABC-6", keys)).toEqual([
      "ABC-5",
    ]);
  });
});
