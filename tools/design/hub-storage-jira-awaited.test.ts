// Scope: every row of the smaller rule for waiting on unread Jira issues
// (jig#5371), on both SQLite and PostgreSQL: known-prefix scope, exact-key &
// stored-ID identity proof, conflicts, multi-key handling, Linear+Jira, 401/429/
// outage/absent recovery, 7-day Inbox handoff, disabled Jira, and Linear-only parity.
import { expect, test } from "bun:test";
import { createScriptedClock } from "../../packages/hub/src/core/__tests__/scripted-clock.ts";
import { issueTarget } from "../../packages/hub/src/intake/index.ts";
import { FORGE, REPO_ID } from "../packages/hub-intake-fixture.ts";
import {
  JIRA_PARTITION,
  OTHER_PROJECT_ID,
  PROJECT_ID,
} from "../packages/hub-jira-fixture.ts";
import { linearAnswer, linearIssue } from "../packages/hub-read-fixture.ts";
import { PULL_WORK } from "../packages/hub-takeover-fixture.ts";
import {
  NOW_MS,
  HOUR_MS,
  DAY_MS,
  PR_SELF,
  jiraWork,
  LINEAR_WORK,
  projectRes,
  refused,
  shownIssue,
  linearNumbered,
  openMerges,
} from "./hub-storage-jira-awaited-fixture.ts";
import { recoveryFixture } from "./hub-storage-recovery-fixture.ts";

const ORDINARY_CASES = [
  ["Read UTF-8", "fix/utf-8-decoding"],
  ["Billing phase 1", "billing-phase-1"],
  ["Quick fix", "fix-2"],
  ["Small patch", "patch-1"],
  ["Sprint cleanup", "sprint-14"],
  ["Revert prior change", "revert-812-build"],
  ["Bump Node in CI", "ci/node-24"],
  ["Bump checkout action", "actions/checkout-5"],
  ["Update Node minor", "renovate/node-24.x"],
  ["Note GPT-4 model", "docs/gpt-4"],
  ["Archive COVID-19 dataset", "chore/covid-19"],
  ["Verify SHA-256 digest", "fix/sha-256"],
  ["Format ISO-8601 date", "fix/iso-8601"],
  ["Follow RFC-9110 caching", "fix/rfc-9110"],
  ["Upgrade zod-4.17", "deps/zod-4.17"],
  ["Bump v1-2 schema", "chore/v1-2"],
  ["Fix AES-256 padding", "fix/aes-256"],
  ["Address CVE-2026-1234", "sec/cve-2026-1234"],
] as const;

test("Row 1: merge with no key adopts immediately with zero Jira calls", async () => {
  using f = recoveryFixture();
  using on = await openMerges(f, {
    jira: (path) =>
      path === `/project/${PROJECT_ID}` ? projectRes("PROJ") : refused(404),
  });
  await on.mergePull({
    title: "Tidy build scripts",
    headRefName: "chore/tidy",
  });
  expect(on.issue()).toBe(PR_SELF);
  expect(on.followups()).toEqual([PULL_WORK]);
  expect(on.jiraRequests).toEqual([]);
  expect(on.shown().text).toBe("");
  expect(on.shown().cards).toEqual([]);
});

for (const mode of ["healthy", "401", "429", "500"] as const)
  test(`Row 2: UTF-8 and ordinary texts never wait when Jira is ${mode}`, async () => {
    using f = recoveryFixture();
    using on = await openMerges(f, {
      jira: (path) => {
        if (mode === "401") return refused(401);
        if (mode === "429") return refused(429, { "retry-after": "60" });
        if (mode === "500") return refused(500);
        return path === `/project/${PROJECT_ID}`
          ? projectRes("PROJ")
          : refused(404);
      },
    });
    for (const [index, [title, headRefName]] of ORDINARY_CASES.entries()) {
      const number = 100 + index;
      await on.mergePull({ title, headRefName, number });
      expect(on.issue(number)).toBe(`issue:${FORGE}:${REPO_ID}:${number}`);
    }
    expect(on.jiraRequests.filter((p) => p.startsWith("/issue/"))).toEqual([]);
    expect(on.told.filter((t) => t.endsWith("issue-unread"))).toEqual([]);
    await on.clock.advance(7 * DAY_MS + HOUR_MS);
    await on.look();
    expect(on.shown(100).cards).toEqual([]);
  });

// Rows 3 & 4: served project key unread, unheld & held (jig:hold respected)
for (const held of [false, true])
  test(`Row ${held ? 4 : 3}: unread served project key links and ${held ? "respects jig:hold" : "offers follow-up"}`, async () => {
    using f = recoveryFixture();
    let isHeld = held;
    using on = await openMerges(f, {
      jira: (path) =>
        path === "/issue/PROJ-42" || path === "/issue/25042"
          ? shownIssue("25042", "PROJ-42", { held: isHeld })
          : refused(404),
    });
    await on.mergePull({
      title: "Fix PROJ-42",
      headRefName: "feat/proj-42",
    });
    expect(on.issue()).toBe(jiraWork("25042"));
    expect(on.followups()).toEqual(held ? [] : [PULL_WORK]);
    if (held) {
      isHeld = false;
      await on.clock.advance(5_000);
      expect((await on.readJira("25042")).kind).toBe("refreshed");
      expect(on.followups()).toEqual([PULL_WORK]);
    }
  });

test("Row 5: present key NEW-42 links even when config still holds OLD and zero issues were read", async () => {
  using f = recoveryFixture();
  using on = await openMerges(f, {
    configuredKey: "OLD",
    jira: (path) => {
      if (path === `/project/${PROJECT_ID}`) return projectRes("NEW");
      if (path === "/issue/NEW-42" || path === "/issue/25042")
        return shownIssue("25042", "NEW-42", { held: true });
      return refused(404);
    },
  });
  await on.mergePull({ title: "Fix NEW-42", headRefName: "feat/new-42" });
  expect(on.issue()).toBe(jiraWork("25042"));
  expect(on.followups()).toEqual([]);
});

test("Row 6: ordinary or unserved text beside a served key never holds it back", async () => {
  using f = recoveryFixture();
  using on = await openMerges(f, {
    jira: (path) => {
      if (path === `/project/${PROJECT_ID}`) return projectRes("PROJ");
      if (path === "/issue/PROJ-42" || path === "/issue/25042")
        return shownIssue("25042", "PROJ-42");
      return refused(404);
    },
  });
  // Unread PROJ-42 beside unserved OTHER-9 and UTF-8
  await on.mergePull({
    number: 7,
    title: "OTHER-9 Read UTF-8 for PROJ-42",
    headRefName: "feat/proj-42-phase-1",
  });
  expect(on.issue(7)).toBe(jiraWork("25042"));
  expect(on.followups()).toEqual([PULL_WORK]);
  expect(on.jiraRequests).not.toContain("/issue/OTHER-9");
  expect(on.jiraRequests).not.toContain("/issue/PHASE-1");
  expect(on.jiraRequests).not.toContain("/issue/UTF-8");
  // Already-read PROJ-42 beside phase-2 branch
  await on.mergePull({
    number: 8,
    title: "PROJ-42 tidy",
    headRefName: "phase-2",
  });
  expect(on.issue(8)).toBe(jiraWork("25042"));
});

test("Row 7: underscore project key matches MY_PROJ-42 while ordinary fix_PROJ-42 extracts PROJ-42", async () => {
  using f = recoveryFixture();
  using on = await openMerges(f, {
    configuredKey: "MY_PROJ",
    jira: (path) =>
      path === "/issue/MY_PROJ-42" || path === "/issue/25042"
        ? shownIssue("25042", "MY_PROJ-42")
        : refused(404),
  });
  await on.mergePull({
    title: "Implement feature",
    headRefName: "feat_my_proj-42",
  });
  expect(on.issue()).toBe(jiraWork("25042"));
  expect(on.jiraRequests).toContain("/issue/MY_PROJ-42");
  using f2 = recoveryFixture();
  using on2 = await openMerges(f2, {
    configuredKey: "PROJ",
    jira: (path) =>
      path === "/issue/PROJ-42" || path === "/issue/25042"
        ? shownIssue("25042", "PROJ-42")
        : refused(404),
  });
  await on2.mergePull({ title: "Bugfix", headRefName: "fix_proj-42" });
  expect(on2.issue()).toBe(jiraWork("25042"));
  expect(on2.jiraRequests).toContain("/issue/PROJ-42");
});

for (const held of [false, true])
  test(`Row 8: Jira answering OLD-42 with NEW-97 in served project links (${held ? "held" : "unheld"})`, async () => {
    using f = recoveryFixture();
    using on = await openMerges(f, {
      configuredKey: "OLD",
      jira: (path) => {
        if (path === `/project/${PROJECT_ID}`) return projectRes("NEW");
        if (path === "/issue/OLD-42" || path === "/issue/25001")
          return shownIssue("25001", "NEW-97", { held });
        return refused(404);
      },
    });
    await on.mergePull({ title: "Do OLD-42", headRefName: "fix/old-42" });
    expect(on.issue()).toBe(jiraWork("25001"));
    expect(on.followups()).toEqual(held ? [] : [PULL_WORK]);
    expect(on.jiraRequests).not.toContain("/issue/NEW-42");
  });

for (const statusCode of [404, 403])
  test(`Row 9: retired former key (${statusCode}) links via confirmed stored ID after overwrite, config=NEW, and restart`, async () => {
    using f = recoveryFixture();
    const clock = createScriptedClock({ wallMs: NOW_MS });
    let key = "OLD-42";
    {
      using before = await openMerges(f, {
        clock,
        configuredKey: "OLD",
        jira: () => shownIssue("25001", key, { held: true }),
      });
      expect((await before.readJira("25001")).kind).toBe("refreshed");
      await clock.advance(60_000);
      key = "NEW-42";
      expect((await before.readJira("25001")).kind).toBe("refreshed");
      await clock.advance(60_000);
    }
    using after = await openMerges(f, {
      clock,
      isFirst: false,
      configuredKey: "NEW",
      jira: (path) => {
        if (path === `/project/${PROJECT_ID}`) return projectRes("NEW");
        if (path === "/issue/25001")
          return shownIssue("25001", "NEW-42", { held: true });
        if (path === "/issue/NEW-42") return shownIssue("25002", "NEW-42");
        return refused(statusCode);
      },
    });
    await after.mergePull({ title: "Fix OLD-42", headRefName: "fix/old-42" });
    expect(after.issue()).toBe(jiraWork("25001"));
    expect(after.followups()).toEqual([]); // hold on 25001 respected!
    expect(after.jiraRequests).toContain("/issue/25001");
    expect(after.jiraRequests).not.toContain("/issue/NEW-42");
  });

test("Row 10: known former key with no stored read waits instead of guessing NEW-42", async () => {
  using f = recoveryFixture();
  using on = await openMerges(f, {
    configuredKey: "OLD",
    jira: (path) => {
      if (path === `/project/${PROJECT_ID}`) return projectRes("NEW");
      if (path === "/issue/NEW-42" || path === "/issue/25002")
        return shownIssue("25002", "NEW-42");
      return refused(404);
    },
  });
  await on.mergePull({ title: "Fix OLD-42", headRefName: "fix/old-42" });
  expect(on.issue()).toBeUndefined();
  expect(on.followups()).toEqual([]);
  expect(on.jiraRequests).not.toContain("/issue/NEW-42");
  expect(on.shown().text).toContain("Its follow-up waits for OLD-42");
  expect(on.shown().text).toContain("Jira showed no such issue.");
  await on.clock.advance(7 * DAY_MS + HOUR_MS);
  await on.look();
  expect(on.shown().cards).toHaveLength(1);
  expect(on.shown().cards[0]).toContain("OLD-42");
});

for (const [label, conflictProject, conflictKey] of [
  ["same project", PROJECT_ID, "NEW-99"],
  ["another project", OTHER_PROJECT_ID, "OTHER-42"],
] as const)
  test(`Row 11 (${label}): stored OLD-42 -> 25001 conflicts with Jira answering 39001`, async () => {
    using f = recoveryFixture();
    const clock = createScriptedClock({ wallMs: NOW_MS });
    {
      using before = await openMerges(f, {
        clock,
        configuredKey: "OLD",
        jira: () => shownIssue("25001", "OLD-42"),
      });
      expect((await before.readJira("25001")).kind).toBe("refreshed");
      await clock.advance(60_000);
    }
    using after = await openMerges(f, {
      clock,
      isFirst: false,
      configuredKey: "NEW",
      jira: (path) => {
        if (path === `/project/${PROJECT_ID}`) return projectRes("NEW");
        if (path === "/issue/OLD-42")
          return shownIssue("39001", conflictKey, {
            projectId: conflictProject,
          });
        if (path === "/issue/25001") return shownIssue("25001", "NEW-42");
        return refused(404);
      },
    });
    await after.mergePull({ title: "Fix OLD-42", headRefName: "fix/old-42" });
    expect(after.issue()).toBeUndefined();
    expect(after.followups()).toEqual([]);
    expect(after.shown().text).toContain("OLD-42");
    expect(after.shown().text).toContain(
      "Jira did not confirm the issue that once had this key.",
    );
    await after.clock.advance(7 * DAY_MS + HOUR_MS);
    await after.look();
    expect(after.shown().cards).toHaveLength(1);
    expect(after.shown().cards[0]).toContain("OLD-42");
  });

test("Row 11 (deleted): stored OLD-42 deleted in Jira waits visibly with 7d Inbox card", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock({ wallMs: NOW_MS });
  using on = await openMerges(f, {
    clock,
    configuredKey: "OLD",
    jira: (path) =>
      path === "/issue/25001"
        ? shownIssue("25001", "OLD-42")
        : path === `/project/${PROJECT_ID}`
          ? projectRes("OLD")
          : refused(404),
  });
  expect((await on.readJira("25001")).kind).toBe("refreshed");
  // Now 25001 is deleted in Jira
  on.setJira((path) =>
    path === `/project/${PROJECT_ID}` ? projectRes("OLD") : refused(404),
  );
  await on.mergePull({ title: "Fix OLD-42", headRefName: "fix/old-42" });
  expect(on.issue()).toBeUndefined();
  expect(on.shown().text).toContain("OLD-42");
  expect(on.shown().text).toContain(
    "Jira did not confirm the issue that once had this key.",
  );
  await on.clock.advance(7 * DAY_MS + HOUR_MS);
  await on.look();
  expect(on.shown().cards).toHaveLength(1);
  expect(on.shown().cards[0]).toContain("OLD-42");
});

test("Row 12: never-read former key ANCIENT-42 does not wait", async () => {
  using f = recoveryFixture();
  using on = await openMerges(f, {
    configuredKey: "NEW",
    jira: (path) =>
      path === `/project/${PROJECT_ID}` ? projectRes("NEW") : refused(404),
  });
  await on.mergePull({
    title: "Fix ANCIENT-42",
    headRefName: "fix/ancient-42",
  });
  expect(on.issue()).toBe(PR_SELF);
  expect(on.followups()).toEqual([PULL_WORK]);
  expect(on.jiraRequests).not.toContain("/issue/ANCIENT-42");
});

test("Row 13: key of an unserved project OTHER-9 does not wait", async () => {
  using f = recoveryFixture();
  using on = await openMerges(f, {
    configuredKey: "PROJ",
    extraProjects: {
      [OTHER_PROJECT_ID]: { key: "OTHER", repositoryId: "2002" },
    },
    jira: (path) => {
      if (path === `/project/${PROJECT_ID}`) return projectRes("PROJ");
      if (path === "/issue/30001")
        return shownIssue("30001", "OTHER-1", { projectId: OTHER_PROJECT_ID });
      return refused(404);
    },
  });
  expect((await on.readJira("30001", OTHER_PROJECT_ID)).kind).toBe("refreshed");
  await on.mergePull({ title: "See OTHER-9", headRefName: "chore/other-9" });
  expect(on.issue()).toBe(PR_SELF);
  expect(on.followups()).toEqual([PULL_WORK]);
  expect(on.jiraRequests).not.toContain("/issue/OTHER-9");
});

test("Row 14: known key PROJ-42 moved to another project waits with elsewhere result", async () => {
  using f = recoveryFixture();
  using on = await openMerges(f, {
    configuredKey: "PROJ",
    jira: (path) => {
      if (path === `/project/${PROJECT_ID}`) return projectRes("PROJ");
      if (path === "/issue/PROJ-42")
        return shownIssue("39001", "OTHER-9", { projectId: OTHER_PROJECT_ID });
      return refused(404);
    },
  });
  await on.mergePull({ title: "Fix PROJ-42", headRefName: "fix/proj-42" });
  expect(on.issue()).toBeUndefined();
  expect(on.shown().text).toContain("PROJ-42");
  expect(on.shown().text).toContain(
    "Jira has it, but not for this repository.",
  );
  await on.clock.advance(7 * DAY_MS + HOUR_MS);
  await on.look();
  expect(on.shown().cards).toHaveLength(1);
  expect(on.shown().cards[0]).toContain("PROJ-42");
});

test("Row 15: Linear and Jira both serving the repo handle UTF-8, single-tracker, shared prefix, and dual keys", async () => {
  using f = recoveryFixture();
  using on = await openMerges(f, {
    linear: true,
    configuredKey: "PROJ",
    jira: (path) => {
      if (path === `/project/${PROJECT_ID}`) return projectRes("PROJ");
      if (path === "/issue/PROJ-42" || path === "/issue/25042")
        return shownIssue("25042", "PROJ-42", { held: true });
      return refused(404);
    },
  });
  on.reads.answer("JigLinearIssueNumber", ({ variables }) =>
    variables.number === 42
      ? linearNumbered("ENG", "issue-42")
      : linearNumbered("ENG"),
  );
  on.reads.answer("JigLinearIssue", () => linearAnswer(linearIssue()));
  // UTF-8 stops nothing once both name their keys
  await on.mergePull({ number: 10, title: "Read UTF-8", headRefName: "utf-8" });
  expect(on.issue(10)).toBe(`issue:${FORGE}:${REPO_ID}:10`);
  expect(on.jiraRequests).not.toContain("/issue/UTF-8");
  // Unread Jira key links to Jira and respects hold
  await on.mergePull({ number: 11, title: "Fix PROJ-42", headRefName: "p42" });
  expect(on.issue(11)).toBe(jiraWork("25042"));
  expect(on.followups()).not.toContain(`pull:${FORGE}:${REPO_ID}:11`);
  // Unread Linear key links to Linear; Jira never asked for ENG-42
  await on.mergePull({ number: 12, title: "Fix ENG-42", headRefName: "e42" });
  expect(on.issue(12)).toBe(LINEAR_WORK);
  expect(on.jiraRequests).not.toContain("/issue/ENG-42");
  // Dual keys ENG-42 + PROJ-42 both exist -> several-issues, no adoption, no false card
  await on.mergePull({
    number: 13,
    title: "Fix ENG-42 and PROJ-42",
    headRefName: "both",
  });
  expect(on.issue(13)).toBeUndefined();
  expect(on.shown(13).text).toBe("");
});

test("Row 15 (shared prefix): APP-42 in both Linear and Jira refuses auto-adoption with no false card", async () => {
  using f = recoveryFixture();
  using on = await openMerges(f, {
    linear: true,
    configuredKey: "APP",
    jira: (path) => {
      if (path === `/project/${PROJECT_ID}`) return projectRes("APP");
      if (path === "/issue/APP-42" || path === "/issue/25042")
        return shownIssue("25042", "APP-42");
      return refused(404);
    },
  });
  on.reads.answer("JigLinearIssueNumber", () =>
    linearNumbered("APP", "issue-42"),
  );
  on.reads.answer("JigLinearIssue", () =>
    linearAnswer(linearIssue({ identifier: "APP-42" })),
  );
  await on.mergePull({ title: "Fix APP-42", headRefName: "app-42" });
  expect(on.issue()).toBeUndefined();
  await on.clock.advance(7 * DAY_MS + HOUR_MS);
  await on.look();
  expect(on.shown().cards).toEqual([]);
});

test("Row 16: multiple known Jira keys ask all keys and clear wait without false card on several-issues", async () => {
  using f = recoveryFixture();
  let jiraUp = false;
  using on = await openMerges(f, {
    configuredKey: "PROJ",
    jira: (path) => {
      if (!jiraUp) return refused(500);
      if (path === "/issue/PROJ-42" || path === "/issue/25042")
        return shownIssue("25042", "PROJ-42");
      if (path === "/issue/PROJ-43" || path === "/issue/25043")
        return shownIssue("25043", "PROJ-43");
      return refused(404);
    },
  });
  await on.mergePull({
    number: 7,
    title: "Fix PROJ-42 and PROJ-43",
    headRefName: "two-keys",
  });
  expect(on.issue(7)).toBeUndefined();
  expect(on.shown(7).text).toContain("PROJ-42");
  // Jira comes back with BOTH issues -> several-issues; stale awaited-issue cleared!
  jiraUp = true;
  await on.clock.advance(600_000);
  await on.look();
  expect(on.issue(7)).toBeUndefined();
  expect(on.shown(7).text).toBe("");
  await on.clock.advance(7 * DAY_MS + HOUR_MS);
  await on.look();
  expect(on.shown(7).cards).toEqual([]);
  // One absent (PROJ-999) + one unread existing (PROJ-44): reads PROJ-44, waits on PROJ-999
  on.setJira((path) => {
    if (path === `/project/${PROJECT_ID}`) return projectRes("PROJ");
    if (path === "/issue/PROJ-44" || path === "/issue/25044")
      return shownIssue("25044", "PROJ-44");
    return refused(404);
  });
  await on.mergePull({
    number: 8,
    title: "Fix PROJ-999 and PROJ-44",
    headRefName: "mixed",
  });
  expect(on.issue(8)).toBeUndefined();
  expect(
    on.hub.sourceItem(JIRA_PARTITION, issueTarget(PROJECT_ID, "25044"))
      ?.issueKey,
  ).toBe("PROJ-44");
  expect(on.shown(8).text).toContain("PROJ-999");
});

test("Row 17: absent issue backs off, hands off after 7 days across restart, and Stop clears card", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock({ wallMs: NOW_MS });
  {
    using on = await openMerges(f, {
      clock,
      configuredKey: "PROJ",
      jira: (path) =>
        path === `/project/${PROJECT_ID}` ? projectRes("PROJ") : refused(404),
    });
    await on.mergePull({ title: "Fix PROJ-42", headRefName: "fix/proj-42" });
    expect(on.issue()).toBeUndefined();
    expect(on.shown().text).toContain("Jira showed no such issue.");
    expect(on.shown().text).toContain("It asks again after ");

    // 5 hours of polls every 5 minutes -> exponential backoff (10m, 20m, 40m, 80m, 160m => 5 asks total)
    for (let i = 0; i < 60; i += 1) {
      await clock.advance(300_000);
      await on.look();
    }
    expect(on.jiraRequests.filter((p) => p === "/issue/PROJ-42").length).toBe(
      5,
    );

    await clock.advance(7 * DAY_MS);
    await on.look();
    expect(on.shown().cards).toHaveLength(1);
    expect(on.shown().cards[0]).toContain("PROJ-42");
  }
  // Restart preserves Inbox card; Stop clears it
  using after = await openMerges(f, {
    clock,
    isFirst: false,
    configuredKey: "PROJ",
    jira: (path) =>
      path === `/project/${PROJECT_ID}` ? projectRes("PROJ") : refused(404),
  });
  expect(after.shown().cards).toHaveLength(1);
  expect(after.shown().text).toContain("could not tell in seven days");
  expect(
    (
      await after.hub.recordWorkControl({
        requestId: "stop-1",
        revision: 1,
        target: PULL_WORK,
        action: "stop",
        actor: "alice",
      })
    ).ok,
  ).toBe(true);
  expect(after.shown().cards).toEqual([]);
});

// Rows 18, 19, 20: Jira answers 401, 429, and nothing (500, broken JSON, network throw) -> 0 /project calls, waits, recovers
for (const [row, mode, makeResponse] of [
  ["Row 18 (401)", "401", () => refused(401)],
  ["Row 19 (429)", "429", () => refused(429, { "retry-after": "60" })],
  ["Row 20 (500)", "500", () => refused(500)],
  [
    "Row 20 (broken JSON)",
    "broken-json",
    () => new Response("{not json", { status: 200 }),
  ],
  [
    "Row 20 (unreachable)",
    "unreachable",
    () => Promise.reject(new Error("connection refused")),
  ],
] as const)
  test(`${row}: ${mode} never queries /project, waits as unanswered, and recovers`, async () => {
    using f = recoveryFixture();
    let healthy = false;
    using on = await openMerges(f, {
      configuredKey: "PROJ",
      jira: (path) => {
        if (!healthy) return makeResponse();
        if (path === "/issue/PROJ-42" || path === "/issue/25042")
          return shownIssue("25042", "PROJ-42");
        return refused(404);
      },
    });
    await on.mergePull({ title: "Fix PROJ-42", headRefName: "fix/proj-42" });
    expect(on.issue()).toBeUndefined();
    expect(on.jiraRequests).not.toContain(`/project/${PROJECT_ID}`);
    expect(on.shown().text).toContain("PROJ-42");
    expect(on.shown().text).toContain("Jira gave no usable answer.");

    healthy = true;
    await on.clock.advance(600_000);
    await on.look();
    expect(
      on.hub.sourceItem(JIRA_PARTITION, issueTarget(PROJECT_ID, "25042"))
        ?.issueKey,
    ).toBe("PROJ-42");
    expect(on.shown().text).toBe("");
    await on.clock.advance(300_000);
    await on.look();
    expect(on.issue()).toBe(jiraWork("25042"));
    expect(on.followups()).toEqual([PULL_WORK]);
  });

test("Row 21: disabled Jira ignores archived held Jira issue and Linear-only writes zero awaited-issue rows", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock({ wallMs: NOW_MS });
  {
    using before = await openMerges(f, {
      clock,
      configuredKey: "PROJ",
      jira: () => shownIssue("25042", "PROJ-42", { held: true }),
    });
    expect((await before.readJira("25042")).kind).toBe("refreshed");
    await clock.advance(60_000);
  }
  // Restart with Jira OFF and Linear ONLY
  using after = await openMerges(f, {
    clock,
    isFirst: false,
    linear: true,
    jira: undefined,
  });
  after.reads.answer("JigLinearIssueNumber", () => linearNumbered("ENG"));
  await after.mergePull({
    number: 7,
    title: "Fix PROJ-42",
    headRefName: "fix/proj-42",
  });
  expect(after.issue(7)).toBe(PR_SELF);
  expect(after.followups()).toEqual([PULL_WORK]);
  expect(after.jiraRequests).toEqual([]);

  // Unread Linear key waits as on main and writes ZERO awaited-issue rows
  await after.mergePull({
    number: 8,
    title: "Fix ENG-99",
    headRefName: "fix/eng-99",
  });
  expect(after.issue(8)).toBeUndefined();
  expect(after.shown(8).text).toContain("Its follow-up waits for ENG-99");
  expect(after.shown(8).text).not.toContain("Jira");
  const awaitedRows = f.db
    .query<{ c: number }, []>(
      "SELECT count(*) AS c FROM event_record WHERE family='awaited-issue'",
    )
    .get();
  expect(Number(awaitedRows?.c ?? 0)).toBe(0);
});
