// Scope: every renamed Jira project key case across SQLite and PostgreSQL —
// (project renamed before or after issue creation x alias works or not x
// configured key OLD or NEW x issue unheld, held, or never seen/absent) x
// (merge names OLD-42 or NEW-42), plus preloaded NEW-42 with OLD-42 merges.
import { expect, test } from "bun:test";
import { PROJECT_ID } from "../packages/hub-jira-fixture.ts";
import { PULL_WORK } from "../packages/hub-takeover-fixture.ts";
import {
  jiraIssue,
  openJiraMerges,
  refusedIssue,
  shownIssue,
} from "./hub-storage-jira-merges-fixture.ts";
import { recoveryFixture } from "./hub-storage-recovery-fixture.ts";

const JIRA_ISSUE_ID = "20042";
const JIRA_ISSUE = jiraIssue(JIRA_ISSUE_ID);

interface RenameRow {
  readonly id: string;
  readonly renamed: "before" | "after";
  readonly aliasWorks: boolean;
  readonly configuredKey: "OLD" | "NEW";
  readonly issueState: "unheld" | "held" | "absent";
  readonly mergeKey: "OLD-42" | "NEW-42";
  readonly preloadJira?: boolean;
  readonly expectFollowup: boolean;
  readonly expectedIssue: string | undefined;
  readonly expectUnread: boolean;
  readonly expectedRequests: readonly string[];
}

async function runRenameRow(row: RenameRow) {
  using f = recoveryFixture();
  const known = [
    JIRA_ISSUE_ID,
    "NEW-42",
    ...(row.aliasWorks ? ["OLD-42"] : []),
  ].map((name) => `/issue/${name}`);
  using on = await openJiraMerges(f, {
    configuredKey: row.configuredKey,
    jira(path) {
      if (path === `/project/${PROJECT_ID}`)
        return Response.json({ id: PROJECT_ID, key: "NEW" });
      return row.issueState !== "absent" && known.includes(path)
        ? shownIssue(JIRA_ISSUE_ID, "NEW-42", {
            held: row.issueState === "held",
          })
        : refusedIssue();
    },
  });
  if (row.preloadJira) {
    expect(await on.readIssue(JIRA_ISSUE_ID)).toEqual({ kind: "refreshed" });
    on.jiraRequests.length = 0;
  }
  await on.merges(row.mergeKey);

  expect(on.issue()).toBe(row.expectedIssue);
  expect(on.followups()).toEqual(row.expectFollowup ? [PULL_WORK] : []);
  expect(on.told).toEqual([
    `${PULL_WORK} ${row.expectUnread ? "issue-unread" : "taken"}`,
  ]);
  expect(on.jiraRequests).toEqual([...row.expectedRequests]);

  // After advancing 30 minutes of retries, settled merges send 0 more Jira calls.
  const afterFirst = on.jiraRequests.length;
  for (let step = 0; step < 3; step += 1) {
    await on.clock.advance(600_000);
    await on.look();
  }
  if (row.expectUnread) {
    expect(on.issue()).toBeUndefined();
    expect(on.followups()).toEqual([]);
  } else expect(on.jiraRequests.length).toBe(afterFirst);
}

const DIRECT_FOUND = (key: string) => [
  `/issue/${key}`,
  `/issue/${JIRA_ISSUE_ID}`,
  `/issue/${JIRA_ISSUE_ID}`,
];
const MISS = (key: string) => [`/issue/${key}`, `/project/${PROJECT_ID}`];

const RENAME_ROWS: readonly RenameRow[] = [
  // Project renamed BEFORE issue was made (no OLD-42 alias exists)
  {
    id: "R1",
    renamed: "before",
    aliasWorks: false,
    configuredKey: "OLD",
    issueState: "unheld",
    mergeKey: "NEW-42",
    expectFollowup: true,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("NEW-42"),
  },
  {
    id: "R2",
    renamed: "before",
    aliasWorks: false,
    configuredKey: "OLD",
    issueState: "held",
    mergeKey: "NEW-42",
    expectFollowup: false,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("NEW-42"),
  },
  {
    id: "R3",
    renamed: "before",
    aliasWorks: false,
    configuredKey: "OLD",
    issueState: "absent",
    mergeKey: "NEW-42",
    expectFollowup: false,
    expectedIssue: undefined,
    expectUnread: true,
    expectedRequests: MISS("NEW-42"),
  },
  {
    id: "R4",
    renamed: "before",
    aliasWorks: false,
    configuredKey: "OLD",
    issueState: "unheld",
    mergeKey: "OLD-42",
    expectFollowup: false,
    expectedIssue: undefined,
    expectUnread: true,
    expectedRequests: MISS("OLD-42"),
  },
  {
    id: "R5",
    renamed: "before",
    aliasWorks: false,
    configuredKey: "OLD",
    issueState: "held",
    mergeKey: "OLD-42",
    expectFollowup: false,
    expectedIssue: undefined,
    expectUnread: true,
    expectedRequests: MISS("OLD-42"),
  },
  {
    id: "R6",
    renamed: "before",
    aliasWorks: false,
    configuredKey: "OLD",
    issueState: "absent",
    mergeKey: "OLD-42",
    expectFollowup: false,
    expectedIssue: undefined,
    expectUnread: true,
    expectedRequests: MISS("OLD-42"),
  },
  {
    id: "R7",
    renamed: "before",
    aliasWorks: false,
    configuredKey: "NEW",
    issueState: "unheld",
    mergeKey: "NEW-42",
    expectFollowup: true,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("NEW-42"),
  },
  {
    id: "R8",
    renamed: "before",
    aliasWorks: false,
    configuredKey: "NEW",
    issueState: "held",
    mergeKey: "NEW-42",
    expectFollowup: false,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("NEW-42"),
  },
  {
    id: "R9",
    renamed: "before",
    aliasWorks: false,
    configuredKey: "NEW",
    issueState: "absent",
    mergeKey: "NEW-42",
    expectFollowup: false,
    expectedIssue: undefined,
    expectUnread: true,
    expectedRequests: MISS("NEW-42"),
  },
  {
    id: "R10",
    renamed: "before",
    aliasWorks: false,
    configuredKey: "NEW",
    issueState: "unheld",
    mergeKey: "OLD-42",
    expectFollowup: false,
    expectedIssue: undefined,
    expectUnread: true,
    expectedRequests: MISS("OLD-42"),
  },
  {
    id: "R11",
    renamed: "before",
    aliasWorks: false,
    configuredKey: "NEW",
    issueState: "held",
    mergeKey: "OLD-42",
    expectFollowup: false,
    expectedIssue: undefined,
    expectUnread: true,
    expectedRequests: MISS("OLD-42"),
  },
  {
    id: "R12",
    renamed: "before",
    aliasWorks: false,
    configuredKey: "NEW",
    issueState: "absent",
    mergeKey: "OLD-42",
    expectFollowup: false,
    expectedIssue: undefined,
    expectUnread: true,
    expectedRequests: MISS("OLD-42"),
  },

  // Project renamed AFTER issue was made, alias WORKS (OLD-42 -> NEW-42)
  {
    id: "R13",
    renamed: "after",
    aliasWorks: true,
    configuredKey: "OLD",
    issueState: "unheld",
    mergeKey: "OLD-42",
    expectFollowup: true,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("OLD-42"),
  },
  {
    id: "R14",
    renamed: "after",
    aliasWorks: true,
    configuredKey: "OLD",
    issueState: "held",
    mergeKey: "OLD-42",
    expectFollowup: false,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("OLD-42"),
  },
  {
    id: "R15",
    renamed: "after",
    aliasWorks: true,
    configuredKey: "OLD",
    issueState: "unheld",
    mergeKey: "NEW-42",
    expectFollowup: true,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("NEW-42"),
  },
  {
    id: "R16",
    renamed: "after",
    aliasWorks: true,
    configuredKey: "OLD",
    issueState: "held",
    mergeKey: "NEW-42",
    expectFollowup: false,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("NEW-42"),
  },
  {
    id: "R17",
    renamed: "after",
    aliasWorks: true,
    configuredKey: "NEW",
    issueState: "unheld",
    mergeKey: "OLD-42",
    expectFollowup: true,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("OLD-42"),
  },
  {
    id: "R18",
    renamed: "after",
    aliasWorks: true,
    configuredKey: "NEW",
    issueState: "held",
    mergeKey: "OLD-42",
    expectFollowup: false,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("OLD-42"),
  },
  {
    id: "R19",
    renamed: "after",
    aliasWorks: true,
    configuredKey: "NEW",
    issueState: "unheld",
    mergeKey: "NEW-42",
    expectFollowup: true,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("NEW-42"),
  },
  {
    id: "R20",
    renamed: "after",
    aliasWorks: true,
    configuredKey: "NEW",
    issueState: "held",
    mergeKey: "NEW-42",
    expectFollowup: false,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("NEW-42"),
  },

  // Project renamed AFTER issue was made, alias BROKEN (OLD-42 -> 404)
  {
    id: "R21",
    renamed: "after",
    aliasWorks: false,
    configuredKey: "OLD",
    issueState: "unheld",
    mergeKey: "OLD-42",
    expectFollowup: false,
    expectedIssue: undefined,
    expectUnread: true,
    expectedRequests: MISS("OLD-42"),
  },
  {
    id: "R22",
    renamed: "after",
    aliasWorks: false,
    configuredKey: "OLD",
    issueState: "held",
    mergeKey: "OLD-42",
    expectFollowup: false,
    expectedIssue: undefined,
    expectUnread: true,
    expectedRequests: MISS("OLD-42"),
  },
  {
    id: "R23",
    renamed: "after",
    aliasWorks: false,
    configuredKey: "OLD",
    issueState: "unheld",
    mergeKey: "NEW-42",
    expectFollowup: true,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("NEW-42"),
  },
  {
    id: "R24",
    renamed: "after",
    aliasWorks: false,
    configuredKey: "OLD",
    issueState: "held",
    mergeKey: "NEW-42",
    expectFollowup: false,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("NEW-42"),
  },
  {
    id: "R25",
    renamed: "after",
    aliasWorks: false,
    configuredKey: "NEW",
    issueState: "unheld",
    mergeKey: "OLD-42",
    expectFollowup: false,
    expectedIssue: undefined,
    expectUnread: true,
    expectedRequests: MISS("OLD-42"),
  },
  {
    id: "R26",
    renamed: "after",
    aliasWorks: false,
    configuredKey: "NEW",
    issueState: "held",
    mergeKey: "OLD-42",
    expectFollowup: false,
    expectedIssue: undefined,
    expectUnread: true,
    expectedRequests: MISS("OLD-42"),
  },
  {
    id: "R27",
    renamed: "after",
    aliasWorks: false,
    configuredKey: "NEW",
    issueState: "unheld",
    mergeKey: "NEW-42",
    expectFollowup: true,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("NEW-42"),
  },
  {
    id: "R28",
    renamed: "after",
    aliasWorks: false,
    configuredKey: "NEW",
    issueState: "held",
    mergeKey: "NEW-42",
    expectFollowup: false,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("NEW-42"),
  },

  // Preloaded NEW-42 already in storage, merge names OLD-42 (working alias)
  {
    id: "R29",
    renamed: "after",
    aliasWorks: true,
    configuredKey: "OLD",
    issueState: "unheld",
    mergeKey: "OLD-42",
    preloadJira: true,
    expectFollowup: true,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("OLD-42"),
  },
  {
    id: "R30",
    renamed: "after",
    aliasWorks: true,
    configuredKey: "OLD",
    issueState: "held",
    mergeKey: "OLD-42",
    preloadJira: true,
    expectFollowup: false,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("OLD-42"),
  },
];

for (const row of RENAME_ROWS) {
  test(`${row.id}: renamed ${row.renamed} issue, alias ${row.aliasWorks ? "works" : "off"}, config ${row.configuredKey}, issue ${row.issueState}${row.preloadJira ? " (preloaded)" : ""}, merge ${row.mergeKey}`, async () => {
    await runRenameRow(row);
  });
}
