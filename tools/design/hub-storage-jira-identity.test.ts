// Scope: what proves the Jira issue that a listed author's merge names, on both
// stores: Jira's answer for the exact key, or a stored read of that key whose
// issue ID Jira still confirms. Every other merge waits where a person sees it.
import { expect, test } from "bun:test";
import { createInboxItems } from "../../packages/hub/src/adapters/viewer/inbox-items.ts";
import { awaitedIssueText } from "../../packages/hub/src/adapters/viewer/attempt-facts.ts";
import { repositoryScope } from "../../packages/hub/src/adapters/viewer/work-rows.ts";
import type { ViewerAccess } from "../../packages/hub/src/core/viewer/ports.ts";
import { PROJECT_ID } from "../packages/hub-jira-fixture.ts";
import { PULL_WORK, REPO } from "../packages/hub-takeover-fixture.ts";
import {
  jiraIssue,
  newClock,
  openJiraMerges,
  PR_SELF_ISSUE,
  refusedIssue,
  shownIssue,
} from "./hub-storage-jira-merges-fixture.ts";
import { recoveryFixture } from "./hub-storage-recovery-fixture.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const ISSUE = jiraIssue("25001");
const HOLDS = [
  ["held", true],
  ["unheld", false],
] as const;

type Jira = Awaited<ReturnType<typeof openJiraMerges>>;

const project = (key: string) => Response.json({ id: PROJECT_ID, key });

/** Jira after a rename to NEW, with these answers for single issues. */
const renamed =
  (answers: Readonly<Record<string, () => Response>>, refusal = 404) =>
  (path: string) => {
    if (path === `/project/${PROJECT_ID}`) return project("NEW");
    return answers[path.replace("/issue/", "")]?.() ?? refusedIssue(refusal);
  };

/** What Work shows about the merge, and its Inbox cards. */
function shown({ hub, clock, repositories }: Jira) {
  const scope = repositoryScope(repositories);
  const work = hub.workItem(PULL_WORK, scope);
  if (!work) throw new Error("the merge is not in Work");
  const access = {
    repositories: [REPO],
    capabilities: ["work.read"],
    visibleHostIds: [],
    fleetScope: "none",
  } as unknown as ViewerAccess;
  return {
    text: awaitedIssueText(work).join(" "),
    cards: createInboxItems({ storage: hub, repositories })
      .items(access, scope, clock.wallMs())
      .items.map(({ summary }) => summary),
  };
}

function expectWaiting(on: Jira) {
  expect(on.issue()).toBeUndefined();
  expect(on.followups()).toEqual([]);
  expect(on.told).toEqual([`${PULL_WORK} issue-unread`]);
}

for (const [state, held] of HOLDS) {
  const followups = held ? [] : [PULL_WORK];

  test(`Jira's answer for the exact key links the merge, also under another number (${state})`, async () => {
    using f = recoveryFixture();
    const moved = () => shownIssue("25001", "NEW-97", { held });
    using on = await openJiraMerges(f, {
      jira: renamed({ "OLD-42": moved, "25001": moved }),
    });
    await on.merges("OLD-42");
    expect(on.issue()).toBe(ISSUE);
    expect(on.followups()).toEqual(followups);
    expect(on.jiraRequests).not.toContain("/issue/NEW-42");
  });

  for (const refusal of [404, 403])
    for (const row of ["has OLD-42", "already has NEW-42"])
      test(`a stored read of OLD-42 links the merge once Jira confirms its ID, after a rename, a restart and a ${refusal}, when the row ${row} (${state})`, async () => {
        using f = recoveryFixture();
        const clock = newClock();
        let key = "OLD-42";
        {
          using before = await openJiraMerges(f, {
            clock,
            jira: () => shownIssue("25001", key, { held }),
          });
          expect((await before.readIssue("25001")).kind).toBe("refreshed");
          await clock.advance(60_000);
          key = "NEW-42";
          if (row === "already has NEW-42")
            expect((await before.readIssue("25001")).kind).toBe("refreshed");
          await clock.advance(60_000);
        }
        using on = await openJiraMerges(f, {
          clock,
          isFirst: false,
          configuredKey: "NEW",
          jira: renamed(
            { "25001": () => shownIssue("25001", key, { held }) },
            refusal,
          ),
        });
        await on.merges("OLD-42");
        expect(on.issue()).toBe(ISSUE);
        expect(on.followups()).toEqual(followups);
        expect(on.jiraRequests).toContain("/issue/25001");
        expect(on.jiraRequests).not.toContain("/issue/NEW-42");
      });

  for (const refusal of [404, 403])
    for (const configuredKey of ["OLD", "NEW"])
      test(`NEW-42 proves nothing about OLD-42 after a ${refusal}, with ${configuredKey} configured (${state})`, async () => {
        using f = recoveryFixture();
        const other = () => shownIssue("25002", "NEW-42", { held });
        using on = await openJiraMerges(f, {
          configuredKey,
          jira: renamed({ "NEW-42": other, "25002": other }, refusal),
        });
        // The Hub has even read the issue that has the number now.
        expect((await on.readIssue("25002")).kind).toBe("refreshed");
        on.jiraRequests.length = 0;
        await on.merges("OLD-42");
        expectWaiting(on);
        expect(on.jiraRequests).toEqual([
          "/issue/OLD-42",
          `/project/${PROJECT_ID}`,
        ]);
        const { text, cards } = shown(on);
        expect(text).toContain("OLD-42");
        expect(text).toContain("Jira showed no such issue.");
        expect(text).toContain("It asks again after ");
        expect(cards).toEqual([]);
      });
}

test("a stored read links nothing while Jira does not confirm its ID", async () => {
  using f = recoveryFixture();
  let isGone = false;
  using on = await openJiraMerges(f, {
    jira: (path) =>
      isGone
        ? renamed({})(path)
        : shownIssue("25001", "OLD-42", { held: true }),
  });
  expect((await on.readIssue("25001")).kind).toBe("refreshed");
  isGone = true;
  await on.merges("OLD-42");
  expect(on.issue()).toBeUndefined();
  expect(on.followups()).toEqual([]);
});

test("a key that stored reads show on two issues waits, although Jira has both", async () => {
  using f = recoveryFixture();
  const clock = newClock();
  let key = "OLD-42";
  using on = await openJiraMerges(f, {
    clock,
    jira: (path) =>
      path.startsWith("/issue/2500")
        ? shownIssue(path.slice("/issue/".length), key)
        : renamed({})(path),
  });
  for (const id of ["25001", "25003"]) {
    key = "OLD-42";
    expect((await on.readIssue(id)).kind).toBe("refreshed");
    await clock.advance(60_000);
    key = `NEW-${id}`;
    expect((await on.readIssue(id)).kind).toBe("refreshed");
    await clock.advance(60_000);
  }
  await on.merges("OLD-42");
  expectWaiting(on);
  expect(shown(on).text).toContain(
    "Jira did not confirm the issue that once had this key.",
  );
});

test("a merge waits when Jira's answer for the key is not the issue that a stored read shows under it", async () => {
  using f = recoveryFixture();
  const clock = newClock();
  let key = "OLD-42";
  using on = await openJiraMerges(f, {
    clock,
    jira: (path) =>
      path === "/issue/25001"
        ? shownIssue("25001", key, { held: true })
        : renamed({
            "OLD-42": () => shownIssue("25002", "NEW-43"),
            "25002": () => shownIssue("25002", "NEW-43"),
          })(path),
  });
  expect((await on.readIssue("25001")).kind).toBe("refreshed");
  await clock.advance(60_000);
  key = "NEW-42";
  expect((await on.readIssue("25001")).kind).toBe("refreshed");
  await on.merges("OLD-42");
  expectWaiting(on);
});

test("an issue of another project never links the merge", async () => {
  using f = recoveryFixture();
  using on = await openJiraMerges(f, {
    jira: renamed({
      "OLD-42": () => shownIssue("25009", "ELSE-42", { projectId: "10009" }),
    }),
  });
  await on.merges("OLD-42");
  expectWaiting(on);
});

for (const configuredKey of ["OLD", "NEW"])
  test(`after seven days a person has the merge that names OLD-42, with ${configuredKey} configured, also after a restart`, async () => {
    using f = recoveryFixture();
    const clock = newClock();
    const world = {
      clock,
      configuredKey,
      jira: renamed({
        "NEW-42": () => shownIssue("25002", "NEW-42", { held: true }),
      }),
    };
    {
      using on = await openJiraMerges(f, world);
      await on.merges("OLD-42");
      for (let hour = 0; hour < 24; hour += 1) {
        await clock.advance(HOUR_MS);
        await on.look();
      }
      // Ten minutes, doubled each time, and at most a day.
      expect(
        on.jiraRequests.filter((path) => path === "/issue/OLD-42").length,
      ).toBeLessThan(10);
      for (let day = 1; day < 8; day += 1) {
        await clock.advance(DAY_MS);
        await on.look();
      }
      expectWaiting(on);
    }
    using on = await openJiraMerges(f, { ...world, isFirst: false });
    await on.look();
    await on.look();
    expect(on.issue()).toBeUndefined();
    expect(on.followups()).toEqual([]);
    expect(on.jiraRequests).toEqual([]);
    const { text, cards } = shown(on);
    expect(text).toBe(
      "It names OLD-42, and Jig could not tell in seven days which issue that is, so a person follows up. Jira showed no such issue.",
    );
    expect(cards).toEqual([
      expect.stringContaining("Follow-up needs a person, OLD-42 is not known"),
    ]);

    expect(
      await on.hub.recordWorkControl({
        requestId: "followed-up",
        target: PULL_WORK,
        action: "stop",
        actor: "operator",
        revision: 1,
      }),
    ).toMatchObject({ ok: true });
    expect(shown(on).cards).toEqual([]);
  });

test("a merge whose seven days ended while the Hub was off still goes to a person", async () => {
  using f = recoveryFixture();
  const clock = newClock();
  const world = { clock, jira: renamed({}) };
  {
    using on = await openJiraMerges(f, world);
    await on.merges("OLD-42");
  }
  await clock.advance(9 * DAY_MS);
  using on = await openJiraMerges(f, { ...world, isFirst: false });
  await on.look();
  expect(shown(on).cards).toHaveLength(1);
  expect(on.followups()).toEqual([]);
});

for (const text of [
  { title: "Read UTF-8 and SHA-256" },
  { headRefName: "renovate/zod-4.17.2" },
])
  test(`${Object.values(text)[0]} is no issue key of a Jira repository`, async () => {
    using f = recoveryFixture();
    using on = await openJiraMerges(f, { jira: renamed({}) });
    await on.merges("OLD-42", { title: "Tidy", headRefName: "tidy", ...text });
    expect(on.issue()).toBe(PR_SELF_ISSUE);
    expect(on.followups()).toEqual([PULL_WORK]);
  });

test("without Jira a stored, held Jira issue keeps no merge waiting, and Jira is not asked", async () => {
  using f = recoveryFixture();
  const clock = newClock();
  {
    using before = await openJiraMerges(f, {
      clock,
      jira: () => shownIssue("25001", "OLD-42", { held: true }),
    });
    expect((await before.readIssue("25001")).kind).toBe("refreshed");
  }
  using on = await openJiraMerges(f, { clock, isFirst: false });
  await on.merges("OLD-42");
  expect(on.issue()).toBe(PR_SELF_ISSUE);
  expect(on.followups()).toEqual([PULL_WORK]);
  expect(on.jiraRequests).toEqual([]);
  expect(shown(on)).toEqual({ text: "", cards: [] });
});
