// Configured authors get repair rounds when needed and follow-up after merge.
import { effectDigest } from "../../packages/protocol/src/effect-journal.ts";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { digestBytes } from "../../packages/hub/src/recovery-log/integrity.ts";
import assert from "node:assert/strict";
import {
  createAdoptions,
  startAdoptions,
  verifiedFollowupThreads,
} from "../../packages/hub/src/program/adoptions.ts";
import { createTakeOver } from "../../packages/hub/src/program/take-over.ts";
import {
  FORGE,
  OWNER_ID,
  REPO_ID,
  REPO_PARTITION,
} from "./hub-intake-fixture.ts";
import {
  forbidden,
  issueAnswer,
  list,
  person,
  PULL,
  pullAnswer,
  pullsAnswer,
  success,
} from "./hub-read-fixture.ts";
import {
  ISSUE_WORK,
  ledger,
  MERGE,
  merged,
  openTakeover,
  PULL_WORK,
  REPO,
  show,
  type Shown,
} from "./hub-takeover-fixture.ts";

const BOT = {
  author: { __typename: "Bot", login: "dependency-bot", databaseId: 77 },
};
const AUTHORS = ["dependency-bot[bot]", "Person-501"];
const never = new AbortController().signal;

async function openAdoption(takeOverAuthors: readonly string[] = AUTHORS) {
  const on = await openTakeover({ takeOverAuthors });
  const told: string[] = [];
  const clock = {
    wallMs: on.scratch.clock.now,
    sleep: () => Promise.resolve("elapsed" as const),
  };
  const { source } = on;
  on.reads.answer("JigMergedPulls", () => pullsAnswer([]));
  function adoptions() {
    const storage = on.store();
    return createAdoptions({
      storage,
      clock,
      source,
      takeOver: createTakeOver({ storage, clock, source }),
      onAnswer: (workId, refused) =>
        told.push(`${workId} ${refused?.code ?? "taken"}`),
    });
  }
  let look = adoptions();
  return Object.assign(on, {
    told,
    look: () => look(never),
    async restart() {
      await on.hub.restart();
      look = adoptions();
    },
    /** The first read shows who opened it, and the next one reads it whole. */
    async sees(shown: Shown) {
      on.reads.answer("JigPull", () => pullAnswer({ ...shown.more }));
      await on.reads.refresher.refresh(PULL);
      await on.read(shown);
      await look(never);
    },
    isTaken: () => on.store().isTakenOver(PULL_WORK),
  });
}

test("a bot's healthy pull request waits for a person, and a red one gets rounds and one follow-up", async () => {
  await using on = await openAdoption();
  await on.sees({ more: BOT });
  expect(on.isTaken()).toBe(false);
  expect(on.told).toEqual([]);
  // It is read again as often as one of the Hub's own.
  const toRead = (authors: readonly string[]) =>
    on
      .store()
      .pullsToRead(PULL.partition, REPO, on.scratch.clock.now(), authors);
  expect(toRead(AUTHORS)).toEqual([PULL]);
  expect(toRead(["octocat"])).toEqual([]);
  await on.sees({ check: "FAILURE", more: BOT });
  expect(on.told).toEqual([`${PULL_WORK} taken`]);
  expect(on.rounds()).toEqual([PULL_WORK]);
  // The same look again, and the command for it, change nothing.
  await on.look();
  expect(await on.takeOver()).toMatchObject({ recorded: false });
  expect(on.told).toHaveLength(1);
  // It stays the Hub's once it is healthy again.
  await on.sees({ head: "7".repeat(40), more: BOT });
  expect(on.isTaken()).toBe(true);
  expect(on.rounds()).toEqual([]);
  await on.read({ head: "7".repeat(40), more: { ...BOT, ...merged } });
  expect(on.followups()).toEqual([PULL_WORK]);
});

function botMerge(mergedAt: string) {
  return {
    ...BOT,
    ...merged,
    mergedAt,
    mergeCommit: {
      ...merged.mergeCommit,
      parents: list([{ oid: "d".repeat(40) }]),
    },
  };
}

test("a healthy pull request gets one follow-up when it merges", async () => {
  await using on = await openAdoption();
  await on.sees({ more: BOT });
  const merge = botMerge(on.at(1));
  await on.read({ more: merge });
  await on.look();
  expect(on.followups()).toEqual([PULL_WORK]);
  expect(on.rounds()).toEqual([]);
  expect(await on.offer("offerFollowup")).toMatchObject({ ok: true });
  await on.look();
  expect(await on.offer("offerFollowup")).toMatchObject({
    code: "already-offered",
  });
  const lease = await on.claim();
  assert(typeof lease === "object", String(lease));
  expect(await on.complete(lease)).toMatchObject({ ok: true });
  await on.look();
  expect(on.followups()).toEqual([]);
});

const closesIssue = list([{ number: 12, repository: { databaseId: REPO_ID } }]);
/** GitHub answers for the repository, but does not show this issue. */
const forbiddenIssue = success(
  {
    repository: {
      databaseId: REPO_ID,
      nameWithOwner: "Example-Owner/Sample",
      owner: { databaseId: OWNER_ID },
      issue: null,
    },
  },
  forbidden("repository", "issue"),
);

test("the merged listing recovers a delivery that was missed while the Hub was down", async () => {
  await using on = await openAdoption();
  await on.look();
  const more = { ...botMerge(on.at(60)), updatedAt: on.at(60) };
  on.scratch.advance(3_600_000);
  await on.restart();
  on.reads.answer("JigMergedPulls", () =>
    success({
      repository: {
        databaseId: REPO_ID,
        owner: { databaseId: OWNER_ID },
        pullRequests: list([{ number: 7, ...more }]),
      },
    }),
  );
  on.reads.answer("JigPull", () => pullAnswer(more));
  show(on.reads, { more });
  expect(on.isTaken()).toBe(false);
  await on.look();
  expect(on.followups()).toEqual([PULL_WORK]);
  expect(await on.offer("offerFollowup")).toMatchObject({ ok: true });
  const lease = await on.claim();
  assert(typeof lease === "object", String(lease));
  expect(await on.complete(lease)).toMatchObject({ ok: true });
  on.scratch.advance(300_000);
  await on.look();
  expect(on.followups()).toEqual([]);
});

/** The merged listing answers with this one merge from now on. */
function listsMerge(
  on: Awaited<ReturnType<typeof openAdoption>>,
  more: Record<string, unknown>,
) {
  on.reads.answer("JigMergedPulls", () =>
    success({
      repository: {
        databaseId: REPO_ID,
        owner: { databaseId: OWNER_ID },
        pullRequests: list([{ number: 7, ...more }]),
      },
    }),
  );
  on.reads.answer("JigPull", () => pullAnswer(more));
  show(on.reads, { more });
}

test.each([
  [
    "its linked issue could not be read",
    { closingIssuesReferences: closesIssue },
    () => forbiddenIssue,
  ],
  [
    "the first read had only some of its closing references",
    {
      closingIssuesReferences: list(
        [{ number: 12, repository: { databaseId: REPO_ID } }],
        "more",
      ),
    },
    () => issueAnswer(),
  ],
] as const)(
  "an unchanged listed merge is still adopted after %s",
  async (_, first, issue) => {
    await using on = await openAdoption();
    await on.look();
    const more = { ...botMerge(on.at(60)), updatedAt: on.at(60) };
    listsMerge(on, { ...more, ...first });
    on.reads.answer("JigIssue", issue);
    on.scratch.advance(300_000);
    await on.look();
    expect(on.isTaken()).toBe(false);
    listsMerge(on, { ...more, closingIssuesReferences: closesIssue });
    on.reads.answer("JigIssue", () => issueAnswer());
    on.scratch.advance(300_000);
    await on.look();
    expect(on.isTaken()).toBe(true);
    expect(on.followups()).toEqual([PULL_WORK]);
  },
);

test("a listed merge that several issues claim is read again only once it changes", async () => {
  await using on = await openAdoption();
  await on.look();
  const closes = (number: number) => ({
    number,
    repository: { databaseId: REPO_ID },
  });
  const more = {
    ...botMerge(on.at(60)),
    updatedAt: on.at(60),
    closingIssuesReferences: list([closes(12), closes(13)]),
  };
  listsMerge(on, more);
  const pullReads = () =>
    on.reads.requests.filter(({ operation }) => operation === "JigPull").length;
  on.scratch.advance(300_000);
  await on.look();
  const once = pullReads();
  expect(once).toBeGreaterThan(0);
  expect(on.isTaken()).toBe(false);
  on.scratch.advance(300_000);
  await on.look();
  expect(pullReads()).toBe(once);
});

test("the merged listing stops at the first pull updated before the window", async () => {
  await using on = await openAdoption();
  const since = on.scratch.clock.now();
  const listed = (number: number, seconds: number) => ({
    number,
    mergedAt: on.at(seconds),
    updatedAt: on.at(seconds),
    author: { __typename: "Bot", login: "dependency-bot" },
  });
  on.reads.answer("JigMergedPulls", () =>
    success({
      repository: {
        databaseId: REPO_ID,
        owner: { databaseId: OWNER_ID },
        pullRequests: list(
          [listed(9, 2), listed(8, -1), listed(7, 1)],
          "page-2",
        ),
      },
    }),
  );
  const page = await on.reads.github.mergedPulls?.(
    String(REPO_ID),
    null,
    since,
    { "dependency-bot[bot]": since - 1 },
    never,
  );
  expect(page).toMatchObject({
    ok: true,
    value: { pulls: [{ number: 9 }], next: null },
  });
});

test("the follow-up of an adopted merge leaves room for repairs", async () => {
  await using on = await openAdoption();
  await on.look();
  await on.sees({ more: botMerge(on.at(1)) });
  expect(await on.offer("offerFollowup")).toMatchObject({ ok: true });
  const lease = await on.claim();
  assert(typeof lease === "object", String(lease));
  expect(on.store().pullsInRepair(FORGE, String(REPO_ID))).toBe(0);
});

test("a quarantined Hub records no eligibility for its authors", async () => {
  await using on = await openAdoption();
  const storage = on.store();
  const quarantined = Object.assign(Object.create(storage), {
    quarantine: () => ({ ...storage.quarantine(), active: true }),
  }) as typeof storage;
  const clock = {
    wallMs: on.scratch.clock.now,
    sleep: () => Promise.resolve("elapsed" as const),
  };
  const { source } = on;
  const look = createAdoptions({
    storage: quarantined,
    clock,
    source,
    takeOver: createTakeOver({ storage, clock, source }),
    onAnswer: () => undefined,
  });
  await look(never);
  expect(storage.mergeAuthors(REPO_PARTITION)).toEqual({});
  await on.look();
  expect(Object.keys(storage.mergeAuthors(REPO_PARTITION))).toEqual([
    "dependency-bot[bot]",
    "person-501",
  ]);
});

test("removing the last author counts once a quarantine at the start is over", async () => {
  await using on = await openAdoption([]);
  const storage = on.store();
  await storage.configureMergeAuthors(new Map([[REPO_PARTITION, ["bot"]]]));
  let active = true;
  let looks = 0;
  const { source } = on;
  const clock = {
    wallMs: on.scratch.clock.now,
    sleep: () => {
      // The quarantine ends after the first look.
      looks += 1;
      active = false;
      on.scratch.advance(60_000);
      return Promise.resolve("elapsed" as const);
    },
  };
  const adoptions = startAdoptions({
    storage: Object.assign(Object.create(storage), {
      quarantine: () => ({ ...storage.quarantine(), active }),
    }) as typeof storage,
    clock,
    source,
    takeOver: createTakeOver({ storage, clock, source }),
    onAnswer: () => undefined,
    onDefect: () => undefined,
  });
  const deadline = performance.now() + 3_000;
  while (
    Object.keys(storage.mergeAuthors(REPO_PARTITION)).length &&
    performance.now() < deadline
  )
    await Bun.sleep(1);
  await adoptions[Symbol.asyncDispose]();
  expect(storage.mergeAuthors(REPO_PARTITION)).toEqual({});
  expect(looks).toBe(1);
});

test("removing an author ends its eligibility and adding it again starts anew", async () => {
  await using on = await openAdoption();
  const partition = REPO_PARTITION;
  const configure = (authors: readonly string[]) =>
    on.store().configureMergeAuthors(new Map([[partition, authors]]));
  expect(await configure(["Bot"])).toMatchObject({ ok: true });
  const first = on.scratch.clock.now();
  on.scratch.advance(60_000);
  expect(await configure(["bot"])).toMatchObject({ ok: true });
  expect(on.store().mergeAuthors(partition)).toEqual({ bot: first });
  expect(await configure([])).toMatchObject({ ok: true });
  expect(on.store().mergeAuthors(partition)).toEqual({});
  on.scratch.advance(60_000);
  expect(await configure(["bot"])).toMatchObject({ ok: true });
  expect(on.store().mergeAuthors(partition)).toEqual({
    bot: on.scratch.clock.now(),
  });
});

test.each([
  ["before the author was enabled", -1],
  ["outside the discovery window", 1],
] as const)("a merge %s is skipped", async (_, seconds) => {
  await using on = await openAdoption();
  await on.look();
  const more = botMerge(on.at(seconds));
  on.scratch.advance(seconds > 0 ? 8 * 86_400_000 : 3_600_000);
  await on.sees({ more });
  expect(on.isTaken()).toBe(false);
  expect(on.followups()).toEqual([]);
});

test.each([
  ["closed without a merge", { ...BOT, state: "CLOSED" }],
  ["a merge by an unlisted author", { author: person(502) }],
  [
    "a merge by a person whose login matches the app",
    { author: person(9, "dependency-bot") },
  ],
] as const)("%s is skipped", async (_, change) => {
  await using on = await openAdoption();
  await on.look();
  await on.sees({ more: { ...botMerge(on.at(1)), ...change } });
  expect(on.isTaken()).toBe(false);
  expect(on.followups()).toEqual([]);
});

const REPORTED = `Settled.\n\n<!-- jig:followup ${"a".repeat(32)} -->`;

test.each(["<!-- jig-dispatch-followup -->", REPORTED])(
  "a recorded follow-up keeps an adopted merge out of offers (%s)",
  async (marker) => {
    await using on = await openAdoption();
    await on.look();
    const more = botMerge(on.at(1));
    await on.sees({ more, comments: [marker] });
    expect(on.isTaken()).toBe(true);
    expect(on.followups()).toEqual([]);
    expect(await on.offer("offerFollowup")).toMatchObject({
      code: "stale-evidence",
    });
  },
);

test("the Hub can retry a follow-up after reconciling its own report on the pull request", async () => {
  await using on = await openAdoption();
  await on.look();
  const more = botMerge(on.at(1));
  await on.sees({ more });
  expect(await on.offer("offerFollowup")).toMatchObject({ ok: true });
  const lease = await on.claim();
  assert(typeof lease === "object", String(lease));
  expect(await on.end(lease)).toMatchObject({ ok: true });
  await on.read({ more, comments: [REPORTED] });
  expect(on.followups()).toEqual([]);

  // Seed the durable evidence a publisher reconciliation would leave.
  using db = new Database(on.hub.config.databasePath);
  const nowMs = on.scratch.clock.now();
  const target = {
    sourceInstanceId: FORGE,
    itemId: "7",
    action: "comment",
    bodyDigest: digestBytes(new TextEncoder().encode(REPORTED)),
    bindingAuthorityGeneration: 1,
  };
  db.run(
    `INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,
        effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
      VALUES ('work',?,?,?,?,'tracker.write',?,?,?,'confirmed-applied','{}',?)`,
    [
      "d".repeat(32),
      lease.workId,
      lease.attempt,
      "e".repeat(32),
      JSON.stringify(target),
      `sha256:${"f".repeat(64)}`,
      nowMs + 1_000,
      nowMs,
    ],
  );
  expect(on.followups()).toEqual([PULL_WORK]);
});

test("a pull request hold label blocks offering and a new label stops its lease", async () => {
  await using on = await openAdoption();
  await on.look();
  const more = botMerge(on.at(1));
  await on.sees({ more, labels: ["jig:hold"] });
  expect(on.followups()).toEqual([]);
  await on.read({ more });
  expect(on.followups()).toEqual([PULL_WORK]);
  expect(await on.offer("offerFollowup")).toMatchObject({ ok: true });
  const lease = await on.claim();
  assert(typeof lease === "object", String(lease));
  // The host's pre-launch read finds the new hold without a delivery.
  show(on.reads, { more, labels: ["jig:hold"] });
  const readThreads = verifiedFollowupThreads(
    on.store(),
    on.source.refresher,
    FORGE,
    async () => undefined,
  );
  assert(readThreads);
  await expect(
    readThreads(String(REPO_ID), 7, MERGE, never),
  ).rejects.toMatchObject({
    failure: { code: "stale-revision" },
  });
  expect(await on.renew(lease)).toMatchObject({
    status: "work-stopped",
    stopReason: "hold",
  });
  const nowMs = on.scratch.clock.now();
  const launch = {
    workId: lease.workId,
    attempt: lease.attempt,
    effectKind: "launch",
    target: {
      workflow: "followup.execute",
      model: "local",
      workspaceDigest: `sha256:${"e".repeat(64)}`,
      bindingAuthorityGeneration: 1,
    },
  } as const;
  expect(
    await on.store().reserveEffect({
      ...on.host(),
      ...launch,
      id: "reserve-followup",
      reservationId: "d".repeat(32),
      leaseId: lease.leaseId,
      authorityGeneration: 1,
      expectedEvidenceRevision: lease.evidenceRevision,
      nowMs,
      evidenceDeadlineAtMs: nowMs + 30_000,
      effectDigest: effectDigest(launch),
    }),
  ).toMatchObject({ code: "stale-evidence" });
});

test.each([
  [
    "was put on hold",
    () => issueAnswer({ labels: list([{ name: "jig:hold" }]) }),
  ],
  ["cannot be read", () => forbiddenIssue],
] as const)(
  "the host's read before launch refuses when the linked issue %s after the claim",
  async (_, issue) => {
    await using on = await openAdoption();
    await on.look();
    const more = {
      ...botMerge(on.at(1)),
      closingIssuesReferences: closesIssue,
    };
    await on.sees({ more });
    expect(await on.offer("offerFollowup")).toMatchObject({ ok: true });
    const lease = await on.claim();
    assert(typeof lease === "object", String(lease));
    let threadReads = 0;
    const readThreads = verifiedFollowupThreads(
      on.store(),
      on.source.refresher,
      FORGE,
      async () => {
        threadReads += 1;
        return undefined;
      },
    );
    assert(readThreads);
    await readThreads(String(REPO_ID), 7, MERGE, never);
    expect(threadReads).toBe(1);
    on.scratch.advance(1_000);
    // No delivery tells the Hub about it.
    on.reads.answer("JigIssue", issue);
    await expect(
      readThreads(String(REPO_ID), 7, MERGE, never),
    ).rejects.toMatchObject({ failure: { code: "stale-revision" } });
    expect(threadReads).toBe(1);
  },
);

test("a hold label of the managed base holds a merge whose own policy lacks it", async () => {
  await using on = await openAdoption();
  await on.look();
  const more = botMerge(on.at(1));
  await on.sees({ more, labels: ["managed:hold"] });
  expect(on.isTaken()).toBe(true);
  expect(on.followups()).toEqual([PULL_WORK]);
  await on
    .store()
    .recordRepoHoldLabels(
      String(REPO_ID),
      ["managed:hold"],
      on.scratch.clock.now() + 1,
    );
  expect(on.followups()).toEqual([]);
  expect(await on.offer("offerFollowup")).toMatchObject({
    code: "stale-evidence",
  });
});

test("the issue's hold label is read before the first offer of an adopted merge", async () => {
  await using on = await openAdoption();
  await on.look();
  on.reads.answer("JigIssue", () =>
    issueAnswer({ labels: list([{ name: "jig:hold" }]) }),
  );
  const more = { ...botMerge(on.at(1)), closingIssuesReferences: closesIssue };
  await on.sees({ more });
  expect(on.isTaken()).toBe(true);
  expect(on.followups()).toEqual([]);
  on.reads.answer("JigIssue", () => issueAnswer());
  await on.seedIssue();
  expect(on.followups()).toEqual([PULL_WORK]);
});

test.each([
  ["hold", PULL_WORK],
  ["stop", PULL_WORK],
  ["hold", ISSUE_WORK],
  ["stop", ISSUE_WORK],
] as const)(
  "a %s on %s keeps a merge out of follow-up offers",
  async (action, target) => {
    await using on = await openAdoption();
    await on.look();
    await on.seedIssue();
    const more = {
      ...botMerge(on.at(1)),
      closingIssuesReferences: closesIssue,
    };
    const record = () =>
      on.store().recordWorkControl({
        requestId: "control-merge",
        target,
        action,
        actor: "operator",
        revision: 1,
      });
    await on.sees({ more });
    expect(on.followups()).toEqual([PULL_WORK]);
    expect(await record()).toMatchObject({ ok: true });
    expect(on.followups()).toEqual([]);
    expect(await on.offer("offerFollowup")).toMatchObject({
      code: "stale-evidence",
    });
  },
);

test.each([
  ["somebody else's", { author: person(502) }, AUTHORS, []],
  [
    "a person with the login of the app",
    { author: person(9, "dependency-bot") },
    AUTHORS,
    [],
  ],
  ["one whose author is no longer listed", BOT, [], []],
  ["a held one", BOT, AUTHORS, ["jig:hold"]],
] as const)("%s stays alone", async (_, more, authors, labels) => {
  await using on = await openAdoption(authors);
  await on.sees({ check: "FAILURE", labels, more });
  await on.look();
  expect(on.isTaken()).toBe(false);
  expect(on.told).toEqual([]);
});

const thread = {
  id: "thread-1",
  isResolved: false,
  comments: {
    totalCount: 1,
    nodes: [{ authorAssociation: "MEMBER", author: { __typename: "User" } }],
  },
};

// A person's login counts in any case.
test.each([
  ["a conflict", { mergeable: "CONFLICTING" }],
  ["an open thread", { reviewThreads: { ...list([thread]), totalCount: 1 } }],
])("%s alone is work", async (_, more) => {
  await using on = await openAdoption();
  await on.sees({ more });
  expect(on.told).toEqual([`${PULL_WORK} taken`]);
  expect(on.rounds()).toEqual([PULL_WORK]);
});

test("what changed at GitHub after the last read decides", async () => {
  await using on = await openAdoption();
  await on.sees({ more: BOT });
  await on.read({ check: "FAILURE", more: BOT });
  // The author holds it, and the Hub has not heard of that yet.
  show(on.reads, { check: "FAILURE", labels: ["jig:hold"], more: BOT });
  await on.look();
  expect(on.isTaken()).toBe(false);
  expect(on.told).toEqual([`${PULL_WORK} no-work`]);
});

test("a pull request whose issue is held stays alone", async () => {
  await using on = await openAdoption();
  await on.seedIssue();
  await on.store().recordWorkControl({
    requestId: "control-hold",
    target: ISSUE_WORK,
    action: "hold",
    actor: "operator",
    revision: 1,
  });
  const closes = { number: 12, repository: { databaseId: REPO_ID } };
  await on.sees({
    check: "FAILURE",
    more: { ...BOT, closingIssuesReferences: list([closes]) },
  });
  expect(on.told).toEqual([`${PULL_WORK} held`]);
  expect(on.isTaken()).toBe(false);
});

test("a refusal is told once and judged again later", async () => {
  await using on = await openAdoption();
  await on.sees({ check: "FAILURE", comments: [ledger(on.at())], more: BOT });
  const driven = `${PULL_WORK} earlier-line-driven`;
  expect(on.told).toEqual([driven]);
  // Its drive ended, and the Hub looks again after ten minutes.
  const idle = {
    check: "FAILURE",
    comments: [ledger(on.at(), { state: "stopped" })],
    more: BOT,
  } as const;
  await on.sees(idle);
  expect(on.isTaken()).toBe(false);
  on.scratch.advance(600_000);
  await on.sees(idle);
  expect(on.told).toEqual([driven, `${PULL_WORK} taken`]);
});

test("a person has to name the issue when there may be several", async () => {
  await using on = await openAdoption();
  const closes = (number: number) => ({
    number,
    repository: { databaseId: REPO_ID },
  });
  await on.sees({
    check: "FAILURE",
    more: { ...BOT, closingIssuesReferences: list([closes(12), closes(13)]) },
  });
  expect(on.told).toEqual([`${PULL_WORK} several-issues`]);
  expect(on.isTaken()).toBe(false);
});

test("of forty that need work at once, three are repaired at a time", async () => {
  await using on = await openAdoption();
  const numbers = Array.from({ length: 40 }, (_, index) => index + 1);
  const green = new Set<number>();
  on.reads.answer("JigPull", ({ variables }) =>
    pullAnswer({ ...BOT, number: Number(variables.number) }),
  );
  on.reads.answer("JigPullReadiness", (request) => {
    const number = Number(request.variables.number);
    type Answer = Parameters<typeof on.reads.answer>[1];
    const answers = new Map<string, Answer>();
    show(
      { answer: (operation, answer) => void answers.set(operation, answer) },
      {
        check: green.has(number) ? "SUCCESS" : "FAILURE",
        more: { ...BOT, number, headRefName: `bot/update-${number}` },
      },
    );
    const answer = answers.get(request.operation);
    if (!answer) throw new Error("no answer to the read of a pull request");
    return answer(request);
  });
  const read = async (number: number) => {
    on.scratch.advance(10);
    const { partition } = PULL;
    const target = `["pull",${number}]`;
    await on.reads.refresher.refresh({ partition, target });
  };
  // The first read shows who opened it, and the next one reads it whole.
  for (const number of [...numbers, ...numbers]) await read(number);
  const taken = () =>
    numbers.filter((number) =>
      on.store().isTakenOver(PULL_WORK.replace(/7$/, String(number))),
    );
  await on.look();
  await on.look();
  expect(taken()).toEqual([1, 2, 3]);
  // One that is repaired makes room for one more.
  green.add(2);
  await read(2);
  await on.look();
  await on.look();
  expect(taken()).toEqual([1, 2, 3, 4]);
  // Those whose last read is too old keep their places.
  on.scratch.advance(200_000);
  for (const number of [5, 6, 7]) await read(number);
  await on.look();
  await on.look();
  expect(taken()).toEqual([1, 2, 3, 4]);
});

test("a pull request keeps its place while its attempt or its checks run", async () => {
  await using on = await openAdoption();
  const places = () => on.store().pullsInRepair(FORGE, String(REPO_ID));
  await on.sees({ check: "FAILURE", more: BOT });
  expect(places()).toBe(1);
  expect(await on.offer("offerRound")).toMatchObject({ ok: true });
  await on.feed.poll(null, { takenOverPulls: true });
  const lease = await on.claim();
  assert(typeof lease === "object", String(lease));
  // A hold leaves the attempt running until its host has stopped it.
  await on.read({ check: "FAILURE", labels: ["jig:hold"], more: BOT });
  expect(places()).toBe(1);
  // So does another base, which ends its rounds.
  await on.read({ check: "FAILURE", more: { ...BOT, baseRefName: "next" } });
  expect(places()).toBe(1);
  await on.read({ check: "FAILURE", labels: ["jig:hold"], more: BOT });
  expect(await on.end(lease)).toMatchObject({ ok: true });
  expect(places()).toBe(0);
  const head = "7".repeat(40);
  await on.read({ head, check: null, more: BOT });
  expect(places()).toBe(1);
  await on.read({ head, more: BOT });
  expect(places()).toBe(0);
});
