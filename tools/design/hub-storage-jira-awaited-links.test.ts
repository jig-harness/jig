// Scope: what keeps a merge from being linked to a wrong Jira issue, or lost,
// while it waits (jig#5371), on both SQLite and PostgreSQL: stored reads that
// disagree, issues that moved, a key behind a Linear key, trackers that were
// switched off, and what a long read history costs.
import { expect, test } from "bun:test";
import { createScriptedClock } from "../../packages/hub/src/core/__tests__/scripted-clock.ts";
import { issueTarget } from "../../packages/hub/src/intake/index.ts";
import type { KeyPlace } from "../../packages/hub/src/storage/source-items.ts";
import { FORGE, REPO_ID } from "../packages/hub-intake-fixture.ts";
import {
  JIRA_PARTITION,
  OTHER_PROJECT_ID,
  PROJECT_ID,
} from "../packages/hub-jira-fixture.ts";
import { linearAnswer, linearIssue } from "../packages/hub-read-fixture.ts";
import { PULL_WORK } from "../packages/hub-takeover-fixture.ts";
import {
  DAY_MS,
  HOUR_MS,
  jiraWork,
  linearNumbered,
  NOW_MS,
  openMerges,
  PR_SELF,
  projectRes,
  refused,
  shownIssue,
} from "./hub-storage-jira-awaited-fixture.ts";
import { onPostgres } from "./hub-storage-fixture.ts";
import { recoveryFixture } from "./hub-storage-recovery-fixture.ts";

const PROJECT = `/project/${PROJECT_ID}`;
const OTHER_PROJECT = `/project/${OTHER_PROJECT_ID}`;
const UNCONFIRMED = "Jira did not confirm the issue that once had this key.";
const bothServe = (key: string) => ({
  [OTHER_PROJECT_ID]: { key, repositoryId: String(REPO_ID) },
});

test("two stored issues that once had the key prove neither of them", async () => {
  using f = recoveryFixture();
  const keys = new Map([["25001", "OLD-42"]]);
  using on = await openMerges(f, {
    configuredKey: "OLD",
    jira: (path) => {
      const id = path.replace("/issue/", "");
      const key = keys.get(id);
      if (key) return shownIssue(id, key);
      return path === PROJECT ? projectRes("NEW") : refused(404);
    },
  });
  const read = async (id: string, key: string) => {
    keys.set(id, key);
    await on.clock.advance(60_000);
    expect((await on.readJira(id)).kind).toBe("refreshed");
  };
  await read("25001", "OLD-42");
  await read("25001", "NEW-1");
  await read("25002", "OLD-42");
  await read("25002", "NEW-2");
  await on.mergePull({ title: "Fix OLD-42", headRefName: "fix/old-42" });
  expect(on.issue()).toBeUndefined();
  expect(on.shown().text).toContain(UNCONFIRMED);
});

test("the answer for one project links nothing while another project's stored read disagrees", async () => {
  using f = recoveryFixture();
  let key = "OLD-42";
  using on = await openMerges(f, {
    configuredKey: "NEW",
    extraProjects: bothServe("OLD"),
    jira: (path) => {
      if (path === PROJECT) return projectRes("NEW");
      if (path === OTHER_PROJECT) return projectRes("LATER", OTHER_PROJECT_ID);
      if (path === "/issue/25001") return shownIssue("25001", key);
      if (path === "/issue/OLD-42" || path === "/issue/39001")
        return shownIssue("39001", "LATER-9", { projectId: OTHER_PROJECT_ID });
      return refused(404);
    },
  });
  expect((await on.readJira("25001")).kind).toBe("refreshed");
  key = "NEW-42";
  await on.clock.advance(60_000);
  expect((await on.readJira("25001")).kind).toBe("refreshed");
  await on.mergePull({ title: "Fix OLD-42", headRefName: "fix/old-42" });
  expect(on.issue()).toBeUndefined();
  expect(on.shown().text).toContain(UNCONFIRMED);
});

test("a stored issue whose key went to another issue links nothing", async () => {
  using f = recoveryFixture();
  let key = "PROJ-42";
  using on = await openMerges(f, {
    jira: (path) => {
      if (path === PROJECT) return projectRes("PROJ");
      if (path === "/issue/25001") return shownIssue("25001", key);
      if (path === "/issue/PROJ-42" || path === "/issue/39001")
        return shownIssue("39001", "PROJ-42");
      return refused(404);
    },
  });
  expect((await on.readJira("25001")).kind).toBe("refreshed");
  key = "PROJ-99";
  await on.mergePull({ title: "Fix PROJ-42", headRefName: "fix/proj-42" });
  expect(on.issue()).toBeUndefined();
  expect(on.shown().text).toContain(UNCONFIRMED);
});

test("the present key of a second project is learned before a merge goes on with the first one's issue", async () => {
  using f = recoveryFixture();
  using on = await openMerges(f, {
    extraProjects: bothServe("CONFIGURED"),
    jira: (path) => {
      if (path === PROJECT) return projectRes("PROJ");
      if (path === OTHER_PROJECT) return projectRes("NEW", OTHER_PROJECT_ID);
      if (path === "/issue/PROJ-42" || path === "/issue/25042")
        return shownIssue("25042", "PROJ-42");
      if (path === "/issue/NEW-7" || path === "/issue/37007")
        return shownIssue("37007", "NEW-7", { projectId: OTHER_PROJECT_ID });
      return refused(404);
    },
  });
  await on.mergePull({ title: "Fix PROJ-42 NEW-7", headRefName: "fix/both" });
  expect(on.jiraRequests).toContain("/issue/NEW-7");
  // Two issues, so nobody but a person says which one it follows up.
  expect(on.issue()).toBeUndefined();
});

test("an issue proven for a key links no merge of another repository", async () => {
  using f = recoveryFixture();
  using on = await openMerges(f, {
    extraProjects: {
      [OTHER_PROJECT_ID]: { key: "OTHER", repositoryId: "2002" },
    },
    jira: (path) =>
      path === "/issue/30001"
        ? shownIssue("30001", "OTHER-1", { projectId: OTHER_PROJECT_ID })
        : path === PROJECT
          ? projectRes("PROJ")
          : refused(404),
  });
  expect((await on.readJira("30001", OTHER_PROJECT_ID)).kind).toBe("refreshed");
  await on.mergePull({ title: "Fix PROJ-42", headRefName: "fix/proj-42" });
  const settle = (item: string) =>
    on.hub.mergesToSettle(FORGE, String(REPO_ID), "main", {
      prefixes: ["PROJ"],
      saidAtMs: Infinity,
      jiraSites: [JIRA_PARTITION],
      aliases: { "PROJ-42": [{ partition: JIRA_PARTITION, item }] },
    });
  const waits = { awaiting: [{ number: 7, keys: ["PROJ-42"] }], toAdopt: [] };
  expect(settle(issueTarget(OTHER_PROJECT_ID, "30001"))).toMatchObject(waits);
});

for (const hasStored of [false, true])
  test(`an issue that moved between two projects of the repository is linked where it is now (${hasStored ? "read before" : "never read"})`, async () => {
    using f = recoveryFixture();
    let isMoved = !hasStored;
    const moved = () =>
      shownIssue("25042", "OTHER-9", {
        held: true,
        projectId: OTHER_PROJECT_ID,
      });
    using on = await openMerges(f, {
      extraProjects: bothServe("OTHER"),
      jira: (path) => {
        if (path === PROJECT) return projectRes("PROJ");
        if (path === OTHER_PROJECT)
          return projectRes("OTHER", OTHER_PROJECT_ID);
        if (path === "/issue/PROJ-42" || path === "/issue/25042")
          return isMoved ? moved() : shownIssue("25042", "PROJ-42");
        return refused(404);
      },
    });
    if (hasStored) expect((await on.readJira("25042")).kind).toBe("refreshed");
    isMoved = true;
    await on.mergePull({ title: "Fix PROJ-42", headRefName: "fix/proj-42" });
    await on.clock.advance(HOUR_MS);
    await on.look();
    await on.look();
    expect(on.issue()).toBe(jiraWork("25042", OTHER_PROJECT_ID));
    expect(on.followups()).toEqual([]); // its hold is respected
  });

for (const title of ["Fix ENG-999 and PROJ-999", "Fix PROJ-999 and ENG-999"])
  test(`a person hears of the Jira key after seven days: ${title}`, async () => {
    using f = recoveryFixture();
    using on = await openMerges(f, {
      linear: true,
      jira: (path) => (path === PROJECT ? projectRes("PROJ") : refused(404)),
    });
    on.reads.answer("JigLinearIssueNumber", () => linearNumbered("ENG"));
    const { serial } = on.hub.feedPosition(on.clock.wallMs());
    await on.mergePull({ title, headRefName: "both" });
    expect(on.issue()).toBeUndefined();
    expect([
      ...(on.hub.changedWorkSince(serial, 10)?.work.keys() ?? []),
    ]).toContain(PULL_WORK);
    // Linear has no result to show, so its key must not hide what Jira said.
    expect(on.shown().text).toContain("waits for PROJ-999");
    expect(on.shown().text).toContain("Jira showed no such issue.");
    await on.clock.advance(7 * DAY_MS + HOUR_MS);
    await on.look();
    expect(on.shown().cards).toHaveLength(1);
    expect(on.shown().cards[0]).toContain(
      "PROJ-999 is not known (Jira showed no such issue)",
    );
  });

const MINUTE_MS = 60_000;
const jiraWith = (site: { shown: boolean }) => (path: string) => {
  if (path === PROJECT) return projectRes("PROJ");
  const id = /^\/issue\/(?:PROJ-|250)42$/.test(path) && site.shown;
  return id ? shownIssue("25042", "PROJ-42") : refused(404);
};
const records = (f: ReturnType<typeof recoveryFixture>) =>
  f.db.query("SELECT 1 FROM event_record WHERE family='awaited-issue'").all()
    .length;
const waiting = { title: "Fix PROJ-42", headRefName: "fix/proj-42" };

for (const hasReadsAgain of [true, false])
  test(`a merge that changed and can't be read keeps its seven days, across a restart (${hasReadsAgain ? "read again after them" : "never read again"})`, async () => {
    using f = recoveryFixture();
    const clock = createScriptedClock({ wallMs: NOW_MS });
    const options = { clock, jira: jiraWith({ shown: false }) };
    let merged: Record<string, unknown>;
    {
      using on = await openMerges(f, options);
      merged = await on.mergePull(waiting);
      await clock.advance(7 * DAY_MS - 60 * MINUTE_MS);
      await on.look();
      expect(on.shown().text).toContain("waits for PROJ-42");
      await on.changePull(merged, false);
      expect(on.shown().cards).toEqual([]);
    }
    using on = await openMerges(f, { ...options, isFirst: false });
    await on.changePull(merged, false);
    expect(on.shown().cards).toEqual([]);
    await clock.advance(60 * MINUTE_MS);
    for (let day = 0; day < 3; day += 1) {
      await on.look();
      expect(on.shown().cards).toEqual([
        expect.stringContaining(
          "PROJ-42 is not known (Jira showed no such issue)",
        ),
      ]);
      expect(on.shown().text).toContain("could not tell in seven days");
      if (hasReadsAgain) await on.changePull(merged, true);
      await clock.advance(DAY_MS);
    }
    expect(on.issue()).toBeUndefined();
  });

for (const [then, more, waits] of [
  ["still names the issue", {}, 1],
  ["names an issue that Jira shows by now", {}, 0],
  ["names no issue", { title: "Tidy", headRefName: "chore/tidy" }, 0],
  ["went to another branch", { baseRefName: "release" }, 0],
] as const)
  test(`a merge that can be read again decides by that read: it ${then}`, async () => {
    using f = recoveryFixture();
    const site = { shown: false };
    using on = await openMerges(f, { jira: jiraWith(site) });
    const merged = await on.mergePull(waiting);
    await on.clock.advance(DAY_MS);
    await on.changePull(merged, false);
    expect(records(f)).toBe(1);
    site.shown = then === "names an issue that Jira shows by now";
    await on.clock.advance(HOUR_MS);
    await on.changePull({ ...merged, ...more }, true);
    expect(records(f)).toBe(waits);
    expect(on.issue()).toBe(
      site.shown
        ? jiraWork("25042")
        : then === "names no issue"
          ? PR_SELF
          : undefined,
    );
    await on.clock.advance(7 * DAY_MS);
    await on.look();
    expect(on.shown().cards).toHaveLength(waits);
  });

test("a new wait record alone changes the row of its merge", async () => {
  using f = recoveryFixture();
  using on = await openMerges(f, {
    jira: (path) => (path === PROJECT ? projectRes("PROJ") : refused(404)),
  });
  await on.mergePull({ title: "Fix PROJ-42", headRefName: "fix/proj-42" });
  const { serial } = on.hub.feedPosition(on.clock.wallMs());
  expect(on.hub.changedWorkSince(serial, 10)?.work.size).toBe(0);
  await on.clock.advance(HOUR_MS);
  await on.look();
  expect([...(on.hub.changedWorkSince(serial, 10)?.work.keys() ?? [])]).toEqual(
    [PULL_WORK],
  );
});

test("a merge that names two keys asks Linear for the first one only, as without Jira", async () => {
  using f = recoveryFixture();
  using on = await openMerges(f, { linear: true });
  const asked: unknown[] = [];
  on.reads.answer("JigLinearIssueNumber", ({ variables }) => {
    asked.push(variables.number);
    return linearNumbered("ENG");
  });
  await on.mergePull({ title: "Fix ENG-998 and ENG-999", headRefName: "x" });
  expect(on.issue()).toBeUndefined();
  expect(asked).toEqual([998]);
});

test("issues of a Linear workspace that was switched off still count, as without Jira", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock({ wallMs: NOW_MS });
  {
    using before = await openMerges(f, { clock, linear: true });
    before.reads.answer("JigLinearIssue", () => linearAnswer(linearIssue()));
    expect((await before.readLinear()).kind).toBe("refreshed");
    await clock.advance(60_000);
  }
  using on = await openMerges(f, { clock, isFirst: false });
  await on.mergePull({ title: "Fix ENG-43", headRefName: "fix/eng-43" });
  expect(on.issue()).toBeUndefined();
  expect(on.shown().text).toContain("ENG-43");
  await on.mergePull({ number: 8, title: "Tidy", headRefName: "chore/tidy" });
  expect(on.issue(8)).toBe(PR_SELF.replace(/7$/, "8"));
});

test("a former key deep in a long history is known after a restart, and is read in short steps", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock({ wallMs: NOW_MS });
  let key = "OLD-42";
  const jira = (path: string) => {
    if (path === PROJECT) return projectRes("NEW");
    return path === "/issue/25001" ? shownIssue("25001", key) : refused(404);
  };
  {
    using before = await openMerges(f, { clock, configuredKey: "NEW", jira });
    expect((await before.readJira("25001")).kind).toBe("refreshed");
    key = "NEW-42";
    await clock.advance(60_000);
    expect((await before.readJira("25001")).kind).toBe("refreshed");
    await clock.advance(60_000);
  }
  // Older reads of other issues, all in one moment, come first in the history.
  f.db.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2500)
    INSERT INTO observation(p,source,event_id,revision,binding,observed_ms,coverage,details)
    SELECT o.p,o.source,replace(o.event_id,'25001',CAST(90000+n.i AS TEXT)),o.revision,
      replace(o.binding,'25001',CAST(90000+n.i AS TEXT)),1000,o.coverage,
      replace(replace(o.details,'25001',CAST(90000+n.i AS TEXT)),'OLD-42','NEW-'||CAST(1000+n.i AS TEXT))
    FROM observation AS o CROSS JOIN n WHERE o.details LIKE '%OLD-42%'`);
  // What a connector said of an issue is no trusted read.
  f.db.run(`INSERT INTO observation(p,source,event_id,revision,binding,observed_ms,coverage,details)
    SELECT p,source,replace(event_id,'trusted:','connector:'),revision,binding,observed_ms,coverage,details
    FROM observation WHERE details LIKE '%OLD-42%'`);
  using on = await openMerges(f, {
    clock,
    isFirst: false,
    configuredKey: "NEW",
    jira,
  });
  const sizes: number[] = [];
  let after: KeyPlace = { eventId: "", revision: 0 };
  for (;;) {
    const step = on.hub.issueKeysRead(JIRA_PARTITION, after);
    sizes.push(step.keys.length);
    if (!step.next) break;
    after = step.next;
  }
  expect(sizes).toEqual([1_000, 1_000, 502]);
  await on.mergePull({ title: "Fix OLD-42", headRefName: "fix/old-42" });
  expect(on.issue()).toBe(jiraWork("25001"));
});

test("many other events of one moment do not hold up the steps through the keys", async () => {
  using f = recoveryFixture();
  using on = await openMerges(f, {
    jira: (path) =>
      path === "/issue/25042" ? shownIssue("25042", "OLD-42") : refused(404),
  });
  expect((await on.readJira("25042")).kind).toBe("refreshed");
  f.db.run(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1500)
     INSERT INTO observation(p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,details)
     SELECT o.p,'tracker-history','["other",' || i || ']',1,o.binding,1,o.observed_ms,o.coverage,'{}'
     FROM observation AS o CROSS JOIN n WHERE o.p=? AND o.source='tracker'`,
    [JIRA_PARTITION],
  );
  const start: KeyPlace = { eventId: "", revision: 0 };
  const step = on.hub.issueKeysRead(JIRA_PARTITION, start);
  expect(step.keys).toEqual([
    { item: issueTarget(PROJECT_ID, "25042"), key: "OLD-42" },
  ]);
  expect(step.next).toBeUndefined();
});

type AwaitedRun = Awaited<ReturnType<typeof openMerges>>;
type AwaitedFixture = ReturnType<typeof recoveryFixture>;

/** 2,500 newer reads of other issues, so a full pass spans three steps. */
function seedReads(f: AwaitedFixture, atMs: number) {
  f.db.run(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2500)
     INSERT INTO observation(p,source,event_id,revision,binding,observed_ms,coverage,details)
     SELECT o.p,o.source,replace(o.event_id,'25001',CAST(90000+n.i AS TEXT)),o.revision,
       replace(o.binding,'25001',CAST(90000+n.i AS TEXT)),${atMs},o.coverage,
       replace(replace(o.details,'25001',CAST(90000+n.i AS TEXT)),'NEW-1"','NEW-'||CAST(1000+n.i AS TEXT)||'"')
     FROM observation AS o CROSS JOIN n WHERE o.details LIKE '%"NEW-1"%'`,
  );
}

/** Remove one matching observation and return a helper to re-insert it late. */
function takeOutRead(f: AwaitedFixture, text: string) {
  const rows = f.db
    .query<Record<string, string | number | bigint>, []>(
      `SELECT p,source,event_id,revision,binding,observed_ms,coverage,details
       FROM observation WHERE details LIKE '%${text}%'`,
    )
    .all();
  expect(rows.length).toBe(1);
  const [row] = rows;
  if (!row) throw new Error(`missing observation matching ${text}`);
  f.db.run("DELETE FROM observation WHERE event_id=? AND revision=?", [
    row.event_id,
    row.revision,
  ] as never);
  return (atMs: number) =>
    f.db.run(
      `INSERT INTO observation(p,source,event_id,revision,binding,observed_ms,coverage,details)
       VALUES(?,?,?,?,?,?,?,?)`,
      [
        row.p,
        row.source,
        row.event_id,
        row.revision,
        row.binding,
        atMs,
        row.coverage,
        row.details,
      ] as never,
    );
}

/** Run `insert` right after step 1 of the first full key scan that pages. */
function duringFirstFullPass(on: AwaitedRun, insert: () => void) {
  const hub = on.hub as { issueKeysRead: AwaitedRun["hub"]["issueKeysRead"] };
  const real = hub.issueKeysRead.bind(on.hub);
  let hit = false;
  hub.issueKeysRead = (partition, place) => {
    const step = real(partition, place);
    const isFullStart =
      "eventId" in place &&
      place.eventId === "" &&
      (!("atMs" in place) || place.atMs === 0);
    if (!hit && isFullStart && step.next) {
      hit = true;
      insert();
    }
    return step;
  };
  return () => hit;
}

/** Scripted Jira site with project NEW, issue 25001 (NEW-1) and mutable issue 25042. */
async function seedProjectHistory(
  f: AwaitedFixture,
  clock: ReturnType<typeof createScriptedClock>,
  initialKey: string,
  options: { readonly renameTo?: string; readonly advanceMs?: number } = {},
) {
  let key = initialKey;
  const jira = (p: string) =>
    p === PROJECT
      ? projectRes("NEW")
      : p === "/issue/25001"
        ? shownIssue("25001", "NEW-1")
        : p === "/issue/25042"
          ? shownIssue("25042", key)
          : refused(404);
  {
    using before = await openMerges(f, { clock, configuredKey: "NEW", jira });
    expect((await before.readJira("25001")).kind).toBe("refreshed");
    if (options.renameTo) {
      expect((await before.readJira("25042")).kind).toBe("refreshed");
      await clock.advance(1_000);
      key = options.renameTo;
      expect((await before.readJira("25042")).kind).toBe("refreshed");
    }
    await clock.advance(options.advanceMs ?? 600_000);
  }
  return {
    jira,
    setKey: (next: string) => {
      key = next;
    },
  };
}

for (const lateMs of [9_000, 119_000, 180_000]) {
  test(`late former-key read stored behind a running pass is found (${lateMs} ms late)`, async () => {
    using f = recoveryFixture();
    const clock = createScriptedClock({ wallMs: NOW_MS });
    const { jira } = await seedProjectHistory(f, clock, "LATE-42", {
      renameTo: "NEW-42",
    });
    seedReads(f, clock.wallMs() - 1);
    const put = takeOutRead(f, '"LATE-42"');
    using on = await openMerges(f, {
      clock,
      isFirst: false,
      configuredKey: "NEW",
      jira,
    });
    const hit = duringFirstFullPass(on, () => put(clock.wallMs() - lateMs));
    await on.look();
    await on.mergePull({ title: "Fix LATE-42", headRefName: "fix/late-42" });
    expect(hit()).toBe(true);
    expect(on.issue()).toBe(jiraWork("25042"));
  });

  test(`late former-holder read stored behind holder scan is found (${lateMs} ms late)`, async () => {
    using f = recoveryFixture();
    const clock = createScriptedClock({ wallMs: NOW_MS });
    let other = "NEW-42";
    let shows = false;
    const jira = (p: string) =>
      p === PROJECT
        ? projectRes("NEW")
        : p === "/issue/25001"
          ? shownIssue("25001", "NEW-1")
          : p === "/issue/25099"
            ? shownIssue("25099", other)
            : shows && (p === "/issue/NEW-42" || p === "/issue/25042")
              ? shownIssue("25042", "NEW-42")
              : refused(404);
    {
      using before = await openMerges(f, { clock, configuredKey: "NEW", jira });
      for (const id of ["25001", "25099"])
        expect((await before.readJira(id)).kind).toBe("refreshed");
      await clock.advance(1_000);
      other = "NEW-77";
      expect((await before.readJira("25099")).kind).toBe("refreshed");
      await clock.advance(600_000);
    }
    const put = takeOutRead(f, '"NEW-42"');
    using on = await openMerges(f, {
      clock,
      isFirst: false,
      configuredKey: "NEW",
      jira,
    });
    await on.look();
    await clock.advance(600_000);
    seedReads(f, clock.wallMs() + 290_000);
    shows = true;
    const hit = duringFirstFullPass(on, () => put(clock.wallMs() - lateMs));
    await on.mergePull({ title: "Fix NEW-42", headRefName: "fix/new-42" });
    expect(hit()).toBe(true);
    expect(on.issue()).toBeUndefined();
    expect(on.shown().text).toContain(UNCONFIRMED);
  });
}

for (const jumpMs of [0, 180_000]) {
  test(`real read held 9 s while clock jumps ${jumpMs} ms is not passed over`, async () => {
    using f = recoveryFixture();
    const clock = createScriptedClock({ wallMs: NOW_MS });
    const { jira, setKey } = await seedProjectHistory(f, clock, "NEW-7");
    using on = await openMerges(f, {
      clock,
      isFirst: false,
      configuredKey: "NEW",
      jira,
    });
    setKey("LATE-42");
    const hub = on.hub as unknown as {
      recordTrustedRead: (x: unknown) => Promise<unknown>;
    };
    const real = hub.recordTrustedRead.bind(on.hub);
    const asked = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    hub.recordTrustedRead = async (x) => {
      asked.resolve();
      await go.promise;
      return real(x);
    };
    const reading = on.readJira("25042");
    await asked.promise;
    clock.stepWall(9_000 + jumpMs);
    seedReads(f, clock.wallMs() - 1);
    await on.look();
    go.resolve();
    expect((await reading).kind).toBe("refreshed");
    hub.recordTrustedRead = real;
    setKey("NEW-42");
    await clock.advance(1_000);
    expect((await on.readJira("25042")).kind).toBe("refreshed");
    await on.mergePull({ title: "Fix LATE-42", headRefName: "fix/late-42" });
    expect(on.issue()).toBe(jiraWork("25042"));
  });
}

test("a read stored while the clock jumped back is found without losing a former key", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock({ wallMs: NOW_MS });
  const { jira, setKey } = await seedProjectHistory(f, clock, "BACK-42", {
    advanceMs: 1_000_000,
  });
  using on = await openMerges(f, {
    clock,
    isFirst: false,
    configuredKey: "NEW",
    jira,
  });
  await on.look();
  clock.stepWall(-500_000);
  expect((await on.readJira("25042")).kind).toBe("refreshed");
  setKey("NEW-42");
  await clock.advance(1_000);
  expect((await on.readJira("25042")).kind).toBe("refreshed");
  await on.look();
  await clock.advance(600_000);
  await on.mergePull({ title: "Fix BACK-42", headRefName: "fix/back-42" });
  expect(on.issue()).toBe(jiraWork("25042"));
});

test("a read that takes a removed top rowid is still found on the next look", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock({ wallMs: NOW_MS });
  const { jira } = await seedProjectHistory(f, clock, "REUSE-42", {
    renameTo: "NEW-42",
  });
  const put = takeOutRead(f, '"REUSE-42"');
  // Put a removable row on top so the scan anchors on it.
  f.db.run(
    `INSERT INTO observation(p,source,event_id,revision,binding,observed_ms,coverage,details)
     VALUES('work','run-out-reading','disk',1,'disk',?,'complete','{}')`,
    [clock.wallMs()],
  );
  const topRowid = () =>
    Number(
      f.db
        .query<{ top: bigint }, []>("SELECT max(rowid) AS top FROM observation")
        .get()?.top ?? 0n,
    );
  const beforeTop = topRowid();
  using on = await openMerges(f, {
    clock,
    isFirst: false,
    configuredKey: "NEW",
    jira,
  });
  await on.look();
  f.db.run(
    "DELETE FROM observation WHERE p='work' AND source='run-out-reading'",
  );
  put(clock.wallMs() - 180_000);
  if (!onPostgres) expect(topRowid()).toBe(beforeTop);
  await on.mergePull({ title: "Fix REUSE-42", headRefName: "fix/reuse-42" });
  expect(on.issue()).toBe(jiraWork("25042"));
});

test("incremental scan pages across more than 1,000 newly added observations", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock({ wallMs: NOW_MS });
  const { jira } = await seedProjectHistory(f, clock, "BURST-42", {
    renameTo: "NEW-42",
  });
  const put = takeOutRead(f, '"BURST-42"');
  using on = await openMerges(f, {
    clock,
    isFirst: false,
    configuredKey: "NEW",
    jira,
  });
  await on.look();
  seedReads(f, clock.wallMs() - 1);
  put(clock.wallMs() - 180_000);
  await on.mergePull({ title: "Fix BURST-42", headRefName: "fix/burst-42" });
  expect(on.issue()).toBe(jiraWork("25042"));
});

for (const { title, before, now } of [
  // The Hub read the old issue with this key itself, so Jira's answer is not
  // enough and the merge waits.
  {
    title: "that had it at the first merge",
    before: "PROJ-42",
    now: undefined,
  },
  { title: "that had left it by then", before: "PROJ-97", now: "39001" },
])
  test(`a key that Jira gave to another issue links no later merge to the issue ${title}`, async () => {
    using f = recoveryFixture();
    let isReused = false;
    using on = await openMerges(f, {
      jira: (path) => {
        if (path === `/project/${PROJECT_ID}`) return projectRes("PROJ");
        if (path === "/issue/25042")
          return shownIssue("25042", isReused ? "PROJ-97" : before);
        if (path === "/issue/39001" || (isReused && path === "/issue/PROJ-42"))
          return shownIssue("39001", "PROJ-42", { held: true });
        return path === "/issue/PROJ-42"
          ? shownIssue("25042", before)
          : refused(404);
      },
    });
    const merge = (number: number) =>
      on.mergePull({
        title: "Fix PROJ-42",
        headRefName: `fix/proj-42-${number}`,
        number,
      });
    await merge(7);
    expect(on.issue(7)).toBe(jiraWork("25042"));
    isReused = true;
    await on.clock.advance(DAY_MS);
    const asked = on.jiraRequests.length;
    await merge(8);
    await on.clock.advance(HOUR_MS);
    await on.look();
    expect(on.jiraRequests.slice(asked)).toContain("/issue/PROJ-42");
    expect(on.issue(8)).toBe(now && jiraWork(now));
    expect(on.followups()).not.toContain(`pull:${FORGE}:${REPO_ID}:8`);
    if (!now) expect(on.shown(8).text).toContain("PROJ-42");
    expect(on.issue(7)).toBe(jiraWork("25042"));
  });

test("each merge that names a moved key asks Jira for it once, and no look asks again", async () => {
  using f = recoveryFixture();
  using on = await openMerges(f, {
    jira: (path) => {
      if (path === `/project/${PROJECT_ID}`) return projectRes("PROJ");
      return ["/issue/PROJ-42", "/issue/25042"].includes(path)
        ? shownIssue("25042", "PROJ-97")
        : refused(404);
    },
  });
  const numbers = [7, 8, 9];
  for (const number of numbers) {
    await on.mergePull({
      title: "Fix PROJ-42",
      headRefName: `fix/proj-42-${number}`,
      number,
    });
    expect(on.issue(number)).toBe(jiraWork("25042"));
  }
  for (let i = 0; i < 5; i += 1) {
    await on.clock.advance(HOUR_MS);
    await on.look();
  }
  expect(on.jiraRequests.filter((p) => p === "/issue/PROJ-42")).toHaveLength(
    numbers.length,
  );
});
