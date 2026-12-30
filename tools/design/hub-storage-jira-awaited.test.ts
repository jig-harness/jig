// Unread Jira issues: scope, identity, conflicts and former keys.
import { expect, test } from "bun:test";
import { createScriptedClock } from "../../packages/hub/src/core/__tests__/scripted-clock.ts";
import { FORGE, REPO_ID } from "../packages/hub-intake-fixture.ts";
import { OTHER_PROJECT_ID, PROJECT_ID } from "../packages/hub-jira-fixture.ts";
import { PULL_WORK } from "../packages/hub-takeover-fixture.ts";
import {
  NOW_MS,
  HOUR_MS,
  DAY_MS,
  PR_SELF,
  jiraWork,
  projectRes,
  refused,
  shownIssue,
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
  {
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
  }
  {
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
  }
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
