// Scope: taking a Jira issue, state by state: what refuses it before anything
// is written, each write's answers, late history, limits, and what the page and
// the Hub hear. The clock is the test's own; nothing here waits.
import { afterAll, expect, spyOn, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EffectLedger } from "../../packages/dispatcher/src/effects/ledger.ts";
import type { JiraClaimEnd } from "../../packages/dispatcher/src/host/jira-claim.ts";
import type { JiraSentWrite } from "../../packages/dispatcher/src/publisher/jira-claim-history.ts";
import {
  markedAtMs,
  markerText,
  writtenAtMs,
} from "../../packages/dispatcher/src/publisher/jira-claim-look.ts";
import type { JiraEvidence } from "../../packages/protocol/src/jira-claim.ts";
import * as F from "./hub-jira-fixture.ts";
import { status } from "./hub-jira-rules.ts";
import {
  type Claimer,
  type ClaimerOptions,
  foreignComment,
  HUB_ID,
  ISSUE,
  leaseOf,
  nameOf,
  openClaimer,
  openSite,
  ownComment,
  PERSON,
  RULE,
  type Site,
  T0,
  US,
} from "./jira-claim-fixture.ts";

const WRITES = ["PUT assignee", "POST transitions", "POST comment"] as const;
const LOOK = ["GET changelog", "GET comment", `GET ${ISSUE}`];
const SENT: JiraSentWrite[] = [
  { field: "assignee", from: null, to: US.accountId },
  { field: "status", from: "1", to: "3" },
];
const claimed = { kind: "claimed" };
const reasons: string[] = [];
/** What the page shows is for people: no code name of ours, one line. */
afterAll(() => {
  expect(reasons.length).toBeGreaterThan(40);
  for (const reason of reasons) {
    expect(reason).toMatch(/^[A-Z][^\n]{15,}$/);
    expect(reason).not.toMatch(/undefined|\[object|Error:/);
    expect(reason).not.toContain(F.JIRA_TOKEN);
  }
});
async function run(on: Claimer): Promise<JiraClaimEnd> {
  const end = await on.claim();
  if ("reason" in end) reasons.push(end.reason);
  return end;
}
const states = (on: Claimer) =>
  on.memory.effects().map(({ action, state }) => `${action} ${state}`);
/** Answers the nth request of this name, counted from one. */
function answering(
  site: Site,
  name: string,
  nth: number,
  answer: () => Response | undefined,
) {
  let count = 0;
  site.at((request) => {
    if (nameOf(request) !== name) return undefined;
    count += 1;
    return count === nth ? answer() : undefined;
  });
}
const no = (code: number, words = "No.") =>
  Response.json({ errorMessages: [words], errors: {} }, { status: code });
const limit = (seconds?: number) =>
  new Response(null, {
    status: 429,
    headers: seconds === undefined ? {} : { "Retry-After": String(seconds) },
  });

test("an open issue is taken in three writes, each after a look and one entry in the ledger", async () => {
  await using site = openSite();
  using on = openClaimer(site);
  const end = await run(on);
  expect(end).toMatchObject(claimed);
  expect(site.asked()).toEqual([
    ...["GET myself", `GET ${ISSUE}`, "GET transitions", "GET changelog"],
    ...[...LOOK, "PUT assignee", "GET changelog"],
    ...["GET transitions", ...LOOK, "POST transitions", "GET changelog"],
    ...[...LOOK, "POST comment"],
    ...LOOK,
  ]);
  expect(on.waits).toEqual([]);
  const [first] = on.saved;
  // The intent is on disk before the first write, and each write before it goes.
  expect(first).toEqual({
    intent: {
      ...{ accountId: US.accountId, hubId: HUB_ID, leaseId: leaseOf(1) },
      ...{ assigneeId: null, statusId: "1", targetStatusId: "3" },
      seenEntryIds: [],
    },
  });
  expect(on.record).toEqual({
    ...first,
    ...{ sent: SENT, marker: { commentId: "10001" } },
  });
  const revisions = on.memory
    .effects()
    .map(({ proof }) => (proof as { appliedProof: object }).appliedProof);
  const times = site.jira.requests
    .filter(({ method }) => method !== "GET")
    .map(({ atMs }) => atMs + 10);
  expect(revisions).toMatchObject(
    times.map((trackerRevision) => ({ trackerRevision })),
  );
  expect(on.memory.effects().map(({ target }) => target)).toMatchObject([
    { action: "assign", itemId: ISSUE, assignee: US.accountId },
    { action: "state-transition", targetState: "In Progress" },
    { action: "comment", sourceInstanceId: F.JIRA_INSTANCE },
  ]);
  // Directly before the launch: the same whole look, and no write.
  const before = site.asked().length;
  expect("lastLook" in end && (await end.lastLook())).toMatchObject(claimed);
  expect(site.asked().slice(before)).toEqual(LOOK);
});

test("each write is on disk before it is sent", async () => {
  await using site = openSite();
  using on = openClaimer(site);
  const seen: unknown[] = [];
  site.at((request) => {
    if (request.method === "GET") return;
    const { sent = [], marker } = on.saved.at(-1) ?? {};
    seen.push([sent.length, marker, on.history().at(-1)?.step]);
  });
  await run(on);
  expect(seen).toEqual([
    [1, undefined, "handed-over"],
    [2, undefined, "handed-over"],
    [2, {}, "handed-over"],
  ]);
});

const move = (id: string, change: object = {}) => ({
  ...{ id, name: `Move ${id}`, to: status("indeterminate"), hasScreen: false },
  ...change,
});
const needs = (hasDefaultValue: boolean) => ({
  reason: {
    ...{ key: "reason", name: "Reason", required: true, hasDefaultValue },
    ...{ operations: ["set"], schema: { type: "string" } },
  },
});
const offers = (...some: object[]) => ({
  before: (site: Site) => {
    site.jira.state.transitions = { "1": some } as never;
  },
});
const facts = (fields: Record<string, unknown>) => ({
  before: (site: Site) => site.jira.put(F.jiraIssue(1, T0, fields)),
});
interface Refused extends ClaimerOptions {
  readonly before?: (site: Site, on: Claimer) => unknown;
  readonly kind?: string;
}
const work = (project: string) =>
  `issue:${F.JIRA_INSTANCE}:${project}:${ISSUE}`;

test.each<[string, Refused, string]>([
  ["closed", facts({ status: status("done") }), "is closed: it is in Done"],
  [
    "somebody's",
    facts({ assignee: PERSON }),
    "The Jira issue is assigned to someone else",
  ],
  [
    "ours already",
    facts({ assignee: US }),
    "already assigned to the Hub's own account",
  ],
  [
    "in progress",
    facts({ status: status("indeterminate") }),
    "already in In Progress",
  ],
  [
    "in the target status, whatever its category",
    {
      ...offers(move("5", { to: status("new") })),
      project: { inProgressStatus: status("new").name },
    },
    `already in "${status("new").name}", the status that Jig would move it to`,
  ],
  ["held", facts({ labels: ["Jig:Hold"] }), "has the label Jig:Hold"],
  [
    "in another project",
    {
      before: ({ jira }) =>
        jira.put({ ...F.jiraIssue(1, T0), projectId: F.OTHER_PROJECT_ID }),
    },
    "does not belong to project 10001",
  ],
  [
    "of a project not served",
    { workId: work("10009") },
    "does not serve Jira project 10009",
  ],
  [
    "of a site without settings",
    { settings: ({ jira: _, ...rest }) => rest },
    "no settings for this Jira site",
  ],
  [
    "of another tracker",
    { workId: "issue:github.com:10001:7" },
    "not the work of a Jira issue",
  ],
  [
    "for another repository",
    { repo: "sample/docs" },
    "maps to sample/widgets, not sample/docs",
  ],
  [
    "without a transition",
    offers(move("1", { name: "Drop", to: status("done") })),
    'no transition to "In Progress". It offers: "Drop" to "Done"',
  ],
  ["with nothing on offer", offers(), "It offers: none"],
  [
    "with two transitions",
    offers(move("1"), move("2")),
    'several transitions to "In Progress": "Move 1" to "In Progress", "Move 2"',
  ],
  [
    "with a field to fill in",
    offers(move("1", { hasScreen: true, fields: needs(false) })),
    'transition "Move 1" requires fields that Jig does not fill in: Reason',
  ],
  [
    "that the target would close",
    {
      ...offers(move("1", { to: status("done") })),
      project: { inProgressStatus: "Done" },
    },
    '"Done" closes an issue',
  ],
  [
    "with the token of another account",
    {
      settings: (settings) => {
        const jira = Object.entries(settings.jira ?? {}).map(([id, one]) => [
          id,
          { ...one, accountId: "somebody" },
        ]);
        return { ...settings, jira: Object.fromEntries(jira) };
      },
    },
    "belongs to another account",
  ],
  [
    "without a token",
    { before: (_, on) => rmSync(join(on.folder, "jira-token")) },
    "no token file for this Jira site",
  ],
  [
    "with a token that has ended",
    { before: ({ jira }) => (jira.state.token = "renewed") },
    "Jira answered 401",
  ],
  [
    "that the account may not see",
    { before: ({ jira }) => (jira.state.permissions = new Set()) },
    "Jira answered 404",
  ],
  [
    "with too short a lease",
    { leaseMs: 20_000, kind: "deferred" },
    "The lease is too short",
  ],
  [
    "whose claim began before",
    {
      kind: "needs-person",
      before: (_, on) => {
        on.record.intent = {} as never;
      },
    },
    "earlier start of this claim is not settled",
  ],
  [
    "with an open earlier try",
    {
      attempt: 3,
      ledger: (ledger) => ({
        ...ledger,
        history: (_, attempt) =>
          attempt === 2
            ? [
                {
                  request: { effectKind: "tracker.write" },
                  ...{ step: "uncertain", code: "crash-after-handoff" },
                  reported: true,
                } as ReturnType<EffectLedger["history"]>[number],
              ]
            : [],
      }),
    },
    "earlier try to take this issue is not settled",
  ],
])(
  "an issue %s is refused in plain words, and nothing is written",
  async (_, { before, kind = "ended", ...options }, words) => {
    await using site = openSite();
    using on = openClaimer(site, options);
    await before?.(site, on);
    const end = await run(on);
    expect(end).toMatchObject({ kind, wrote: false });
    expect("reason" in end && end.reason).toContain(words);
    expect(site.writes()).toEqual([]);
    expect(on.memory.effects()).toEqual([]);
    expect(on.saved).toEqual([]);
  },
);

test("a required field with a default, and a status given by its ID, are fine", async () => {
  await using site = openSite();
  offers(move("8", { hasScreen: true, fields: needs(true) })).before(site);
  // The stand-in does not fill in a default; a real site does.
  site.at((request) => {
    if (nameOf(request) !== "POST transitions") return undefined;
    expect(request.body).toEqual({ transition: { id: "8" } });
    site.jira.change(ISSUE, { status: status("indeterminate") }, US);
    return new Response(null, { status: 204 });
  });
  using on = openClaimer(site, { project: { inProgressStatus: "3" } });
  expect(await run(on)).toMatchObject(claimed);
  expect(on.memory.effects()[1]?.target).toMatchObject({
    targetState: "In Progress",
  });
});

test("tries that ended or that the owner decided do not stand in the way", async () => {
  await using site = openSite();
  const past = (step: string, code: string | null, effectKind: string) =>
    ({ request: { effectKind }, step, code, reported: true }) as ReturnType<
      EffectLedger["history"]
    >[number];
  using on = openClaimer(site, {
    attempt: 2,
    ledger: (ledger) => ({
      ...ledger,
      history: () => [
        past("applied", null, "tracker.write"),
        past("uncertain", "operator-resolved", "tracker.write"),
        past("uncertain", "crash-after-handoff", "launch"),
      ],
    }),
  });
  expect(await run(on)).toMatchObject(claimed);
});

test("the workflow is asked again before the move", async () => {
  await using site = openSite();
  site.at((request) => {
    if (nameOf(request) === "PUT assignee") offers(move("77")).before(site);
  });
  using on = openClaimer(site);
  expect(await run(on)).toMatchObject(claimed);
  const sent = site.jira.requests.find(
    (request) => nameOf(request) === "POST transitions",
  );
  expect(sent?.body).toEqual({ transition: { id: "77" } });

  await using other = openSite();
  other.at((request) => {
    if (nameOf(request) === "PUT assignee") offers().before(other);
  });
  using late = openClaimer(other);
  expect(await run(late)).toMatchObject({ kind: "ended", wrote: true });
  expect(other.writes()).toEqual(["PUT assignee"]);

  // The same name now stands for another status.
  await using renamed = openSite();
  renamed.at((request) => {
    if (nameOf(request) !== "PUT assignee") return;
    const { to, ...rest } = move("77");
    offers({ ...rest, to: { ...to, id: "9" } }).before(renamed);
  });
  using third = openClaimer(renamed);
  const end = await run(third);
  expect(end).toMatchObject({ kind: "ended", wrote: true });
  expect("reason" in end && end.reason).toContain("workflow changed");
  expect(renamed.writes()).toEqual(["PUT assignee"]);
});

const each = WRITES.map((name, at) => [name, at] as const);
const KINDS = ["assign", "state-transition", "comment"];

test.each(each)(
  "a lost answer to %s that Jira applied is settled from what Jira shows",
  async (name) => {
    for (const answer of ["kill", new Response(null, { status: 503 })]) {
      await using site = openSite();
      using on = openClaimer(site);
      site.jira.state.afterWrite = (request) =>
        nameOf(request) === name ? (answer as "kill") : undefined;
      expect(await run(on)).toMatchObject(claimed);
      expect(site.writes()).toEqual([...WRITES]);
      expect(states(on)).toEqual(
        KINDS.map((kind) => `${kind} confirmed-applied`),
      );
      expect(on.record).toMatchObject({
        ...{ sent: SENT, marker: { commentId: "10001" } },
      });
    }
  },
);

test.each(each)(
  "a lost %s that never arrived is not sent again and keeps the issue locked",
  async (name, at) => {
    await using site = openSite();
    using on = openClaimer(site);
    site.jira.state.beforeWrite = (request) =>
      nameOf(request) === name ? "kill" : undefined;
    const end = await run(on);
    expect(end).toMatchObject({ kind: "needs-person", wrote: true });
    expect("reason" in end && end.reason).toContain("does not send it again");
    expect(site.writes()).toEqual(WRITES.slice(0, at + 1));
    expect(states(on)).toEqual([
      ...KINDS.slice(0, at).map((kind) => `${kind} confirmed-applied`),
      `${KINDS[at]} escalated`,
    ]);
    expect(on.record.sent).toEqual(SENT.slice(0, at + 1));
    expect(on.record.marker).toEqual(at === 2 ? {} : undefined);
    // The last pause is as long as the reads before it left of two minutes.
    expect(on.waits.slice(0, -1)).toEqual([
      ...[1_000, 2_000, 4_000, 8_000, 15_000, 30_000],
    ]);
    expect(on.waits.at(-1)).toBe(60_000 - 7 * 10);
  },
);

test.each(each)(
  "Jira's no to %s ends the claim, and the write counts as never sent",
  async (name, at) => {
    for (const code of [400, 401, 403, 404, 409]) {
      await using site = openSite();
      using on = openClaimer(site);
      answering(site, name, 1, () => no(code, "Not allowed here."));
      const end = await run(on);
      expect(end).toMatchObject({ kind: "ended", wrote: at > 0 });
      expect("reason" in end && end.reason).toContain(
        `Jira answered ${code}: Not allowed here.`,
      );
      expect(site.writes()).toEqual(WRITES.slice(0, at + 1));
      expect(on.record.sent).toEqual(SENT.slice(0, at));
      expect(on.record.marker).toBeUndefined();
      expect(states(on).at(-1)).toBe(`${KINDS[at]} definite-refusal`);
    }
  },
);

test.each(each)(
  "a limit on %s waits as Jira asks, reads the issue again, and takes the same step",
  async (name, at) => {
    await using site = openSite();
    using on = openClaimer(site);
    answering(site, name, 1, () => {
      expect(on.record).toMatchObject(
        at === 2 ? { marker: {} } : { sent: SENT.slice(0, at + 1) },
      );
      return limit(45);
    });
    let isLimited = false;
    site.at((request) => {
      if (isLimited || nameOf(request) !== "GET changelog") return;
      if (!site.writes().includes(name)) return;
      isLimited = true;
      // It applied nothing, so it is not among the writes that were sent.
      expect(on.record.sent ?? []).toHaveLength(Math.min(at, 2));
      expect(on.record.marker).toBeUndefined();
    });
    expect(await run(on)).toMatchObject(claimed);
    expect(on.waits).toEqual([45_000]);
    const asked = site.asked();
    const first = asked.indexOf(name);
    expect(asked.slice(first + 1, asked.indexOf(name, first + 1))).toEqual([
      ...(at === 1 ? ["GET transitions"] : []),
      ...LOOK,
    ]);
    expect(on.record.sent).toEqual(SENT);
  },
);

test("a limit at any read only delays the claim, also right after a write", async () => {
  await using plain = openSite();
  using whole = openClaimer(plain);
  await run(whole);
  const total = plain.asked().length;
  for (let nth = 1; nth <= total; nth += 1) {
    if (!plain.asked()[nth - 1]?.startsWith("GET")) continue;
    await using site = openSite();
    using on = openClaimer(site);
    let isDone = false;
    site.at((_, count) => {
      if (count !== nth || isDone) return undefined;
      isDone = true;
      return limit();
    });
    expect(await run(on)).toMatchObject(claimed);
    expect(site.writes()).toEqual([...WRITES]);
    expect(on.waits).toEqual([1_000]);
    expect(on.record.sent).toEqual(SENT);
    expect(states(on)).toEqual(
      KINDS.map((kind) => `${kind} confirmed-applied`),
    );
  }
});

test.each(each)(
  "a limit on %s that outlasts the lease ends the claim without an agent",
  async (name, at) => {
    await using site = openSite();
    using on = openClaimer(site, { leaseMs: 300_000 });
    answering(site, name, 1, () => limit(300));
    expect(await run(on)).toMatchObject({ kind: "deferred", wrote: at > 0 });
    expect(on.waits).toEqual([]);
    expect(site.writes()).toEqual(WRITES.slice(0, at + 1));
  },
);

test("a limit without end stops with the lease", async () => {
  await using site = openSite();
  using on = openClaimer(site, { leaseMs: 300_000 });
  site.at(() => limit(1));
  expect(await run(on)).toMatchObject({ kind: "deferred", wrote: false });
  expect(on.waits).toEqual([
    ...[1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 60_000, 60_000, 60_000],
  ]);
  expect(site.now()).toBeLessThan(on.grant.endsAtMs);
});

test("history that comes a second or a minute late delays the claim", async () => {
  for (const [lag, waits] of [
    [1_000, [1_000]],
    [60_000, [1_000, 2_000, 4_000, 8_000, 15_000, 30_000]],
  ] as const) {
    await using site = openSite();
    site.jira.state.historyLagMs = lag;
    using on = openClaimer(site);
    expect(await run(on)).toMatchObject(claimed);
    // The two changes; the comments show the marker at once.
    expect(on.waits).toEqual([...waits, ...waits]);
    expect(site.writes()).toEqual([...WRITES]);
  }
});

test("history that is more than two minutes late: no agent, nothing taken back, a person", async () => {
  await using site = openSite();
  site.jira.state.historyLagMs = 125_000;
  using on = openClaimer(site);
  const end = await run(on);
  expect(end).toMatchObject({ kind: "needs-person", wrote: true });
  const reads = site.jira.requests.slice(
    site.asked().indexOf("PUT assignee") + 1,
  );
  expect(reads.map(nameOf)).toEqual(Array(8).fill("GET changelog"));
  const [first] = reads;
  expect(
    reads.map(({ atMs }) => Math.round((atMs - (first?.atMs ?? 0)) / 1_000)),
  ).toEqual([0, 1, 3, 7, 15, 30, 60, 120]);
  expect(site.writes()).toEqual(["PUT assignee"]);
  expect(states(on)).toEqual(["assign escalated"]);
  // The ledger does not hand it over a second time either.
  const again = await on.ledger.perform(
    { ...on.grant },
    on.history()[0]?.request as never,
    () => Promise.reject(new Error("sent twice")),
  );
  expect(again.state).toBe("uncertain");
});

test.each(each)(
  "the wait for a lost %s ends after two minutes, also at a limit or in silence",
  async (_, at) => {
    const silence = () => new Response(null, { status: 503 });
    for (const [answer, takesMs, waitsMs] of [
      [() => limit(1), 0, 120_000],
      [() => limit(), 0, 120_000],
      [silence, 20_000, 120_000],
      // Jira wants to be left alone for longer than that.
      [() => limit(121), 0, 0],
    ] as const) {
      await using site = openSite();
      using on = openClaimer(site);
      let sentMs = 0;
      site.jira.state.afterWrite = () => {
        if (site.writes().length <= at) return undefined;
        sentMs = site.now();
        return silence();
      };
      site.at(() => {
        if (sentMs === 0) return undefined;
        site.advance(takesMs);
        return answer();
      });
      expect(await run(on)).toMatchObject({
        kind: "needs-person",
        wrote: true,
      });
      const tookMs = site.now() - sentMs;
      expect(tookMs).toBeGreaterThanOrEqual(waitsMs);
      // One request more, which began before the end.
      expect(tookMs).toBeLessThan(waitsMs + takesMs + 100);
      expect(site.writes()).toEqual(WRITES.slice(0, at + 1));
      expect(states(on).at(-1)).toBe(`${KINDS[at]} escalated`);
    }
  },
);

test.each(each)(
  "a slow reading after %s is cut off as well",
  async (name, at) => {
    await using site = openSite();
    using on = openClaimer(site);
    site.jira.state.afterWrite = (request) =>
      nameOf(request) === name
        ? new Response(null, { status: 503 })
        : undefined;
    const real = AbortSignal.timeout;
    using _spy = spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms === 140_000 && site.writes().length > at
        ? AbortSignal.abort()
        : real(ms),
    );
    expect(await run(on)).toMatchObject({ kind: "needs-person", wrote: true });
    expect(site.writes()).toEqual(WRITES.slice(0, at + 1));
  },
);

test("an entry that leaves out what was there before proves nothing", async () => {
  for (const from of [null, "", undefined]) {
    await using site = openSite();
    using on = openClaimer(site);
    site.at((request) => {
      if (nameOf(request) !== "GET changelog") return undefined;
      const items = [
        { fieldId: "assignee", from, to: US.accountId },
        { fieldId: "status", from: "1", to: "3" },
      ].slice(0, site.writes().length);
      const values = items.map((item, at) => ({
        ...{ id: String(at + 1), created: F.jiraTime(T0), author: US },
        items: [item],
      }));
      const total = values.length;
      return Response.json({ startAt: 0, total, isLast: true, values });
    });
    const end = await run(on);
    if (from !== undefined) {
      expect(end).toMatchObject(claimed);
      continue;
    }
    // Somebody else may have been there, and Jira shows that late.
    expect(end).toMatchObject({ kind: "needs-person", wrote: true });
    expect("reason" in end && end.reason).toContain("cannot be understood");
    expect(site.writes()).toEqual(["PUT assignee"]);
  }
});

test("consent that ends after a write leaves that write open", async () => {
  await using site = openSite();
  using on = openClaimer(site);
  site.jira.state.afterWrite = () => {
    site.jira.state.token = "renewed";
    return undefined;
  };
  const end = await run(on);
  expect(end).toMatchObject({ kind: "needs-person", wrote: true });
  expect("reason" in end && end.reason).toContain("Jira answered 401");
  expect(states(on)).toEqual(["assign escalated"]);
  expect(site.writes()).toEqual(["PUT assignee"]);
});

test("a token that is about to end begins no write", async () => {
  await using site = openSite();
  using on = openClaimer(site);
  site.at((request) => {
    if (nameOf(request) !== "PUT assignee") return;
    const ends = new Date(Date.now() + 5_000).toISOString();
    const file = join(on.folder, "jira-token");
    writeFileSync(file, `${F.JIRA_TOKEN}\n${ends}\n`);
  });
  expect(await run(on)).toMatchObject({ kind: "needs-person", wrote: true });
  expect(site.writes()).toEqual(["PUT assignee"]);
});

test("another server's marker stops the project, and the Hub hears of it", async () => {
  await using site = openSite();
  using on = openClaimer(site);
  foreignComment(site, PERSON, markerText("hub-2", "lease-7"), T0 - 5_000);
  let deaf = 2;
  on.says.hears = () => --deaf < 0;
  const end = await run(on);
  expect(end).toMatchObject({ kind: "project-stopped", wrote: false });
  expect(site.writes()).toEqual([]);
  expect(on.asked).toEqual([["lease-7"]]);
  const evidence: JiraEvidence = {
    ...{ reason: "foreign-marker", id: "9001", atMs: T0 - 5_000 },
  };
  expect(on.told).toEqual([evidence]);
  expect(on.signals).toEqual(new Set([on.stop.signal]));
  expect(on.signals.size).toBe(1);
  expect(on.waits).toEqual([1_000, 2_000]);
  expect(on.record.untold).toBeUndefined();
  expect(on.saved.some(({ untold }) => untold)).toBe(true);
});

test("what the Hub does not hear stays in the record", async () => {
  await using site = openSite();
  using on = openClaimer(site);
  foreignComment(site, RULE, markerText(HUB_ID, "lease-7"));
  on.says.hears = () => false;
  expect(await run(on)).toMatchObject({ kind: "project-stopped" });
  expect(on.saved.at(-1)?.untold).toMatchObject([{ id: "9001" }]);
});

test("a marker that the operator confirmed, or of a lease this Hub knows, is no news", async () => {
  const known = [leaseOf(1), "lease-7"];
  const settled: JiraEvidence = {
    ...{ reason: "foreign-marker", id: "9001", atMs: T0 },
  };
  for (const [says, isNews] of [
    [{ confirmedAtMs: T0 + 1, settled: [] }, false],
    [{ confirmedAtMs: T0, settled: [] }, true],
    [{ confirmedAtMs: 0, settled: [settled] }, false],
    [{ confirmedAtMs: 0, settled: [{ ...settled, id: "9002" }] }, true],
    // It was edited since.
    [{ confirmedAtMs: 0, settled: [{ ...settled, atMs: T0 - 1 }] }, true],
  ] satisfies [Claimer["says"]["facts"], boolean][]) {
    await using site = openSite();
    using on = openClaimer(site, { known });
    on.says.facts = says;
    foreignComment(site, US, markerText("hub-2", "lease-9"));
    const end = await run(on);
    expect(end.kind).toBe(isNews ? "project-stopped" : "needs-person");
  }
  await using site = openSite();
  using on = openClaimer(site, { known });
  await ownComment(site, markerText(HUB_ID, "lease-7"));
  // What an earlier claim of this Hub left is no other server, but a person has
  // to look at it first: an undo without an answer may still arrive.
  const end = await run(on);
  expect(end).toMatchObject({ kind: "needs-person", wrote: false });
  expect("reason" in end && end.reason).toContain("delete the comment");
  expect(on.told).toEqual([]);
  expect(site.writes()).toEqual(["POST comment"]);
});

test("beside a new history entry that cannot be read nothing is written", async () => {
  await using site = openSite();
  using on = openClaimer(site);
  let reads = 0;
  site.at((request) => {
    if (nameOf(request) !== "GET changelog") return undefined;
    reads += 1;
    // The first read is the one that the claim begins from.
    if (reads === 1) return undefined;
    const items = [{ fieldId: "assignee", from: null, to: {} }];
    const values = [{ id: "7", created: F.jiraTime(T0), author: US, items }];
    return Response.json({ startAt: 0, total: 1, isLast: true, values });
  });
  expect(await run(on)).toMatchObject({ kind: "deferred", wrote: false });
  expect(site.writes()).toEqual([]);
});

test("a marker that an edit put into an old comment is news", async () => {
  await using site = openSite();
  using on = openClaimer(site);
  on.says.facts = { confirmedAtMs: T0, settled: [] };
  const text = markerText("hub-2", "lease-9");
  foreignComment(site, PERSON, text, T0 - 5_000, T0 + 1);
  expect(await run(on)).toMatchObject({ kind: "project-stopped" });
  expect(on.told[0]?.atMs).toBe(T0 + 1);
});

test("beside a comment that cannot be read nothing is written, and no agent starts", async () => {
  for (const at of [0, 1, 2, 3]) {
    await using site = openSite();
    using on = openClaimer(site);
    site.at((request) => {
      if (nameOf(request) !== "GET comment" || site.writes().length < at)
        return undefined;
      const time = F.jiraTime(T0);
      const times = { created: time, updated: time };
      // The claim's own marker is there; the other comment has no text.
      const text = markerText(HUB_ID, leaseOf(1));
      const content = [
        { type: "paragraph", content: [{ type: "text", text }] },
      ];
      const own = { type: "doc", content };
      const comments = [
        { id: "9001", author: PERSON, ...times },
        ...(at === 3 ? [{ id: "9002", author: US, ...times, body: own }] : []),
      ];
      return Response.json({ startAt: 0, total: comments.length, comments });
    });
    expect(await run(on)).toMatchObject({
      kind: at > 0 ? "needs-person" : "deferred",
      wrote: at > 0,
    });
    expect(site.writes()).toEqual(WRITES.slice(0, at));
  }
});

test("only a new entry of our own with this very change shows a write", () => {
  const intent = {
    ...{ accountId: US.accountId, hubId: HUB_ID, leaseId: leaseOf(1) },
    ...{ assigneeId: null, statusId: "1", targetStatusId: "3" },
    seenEntryIds: ["5"],
  };
  const move = { field: "status", from: "1", to: "3" } as const;
  const item = { fieldId: "status", from: "1", to: "3" };
  const entry = {
    ...{ id: "6", createdAtMs: T0, items: [item] },
    author: { accountId: US.accountId, accountType: "atlassian" },
  };
  const shown = (...entries: (typeof entry)[]) =>
    writtenAtMs({ entries, complete: true }, intent, move);
  expect(shown(entry)).toBe(T0);
  const other = { ...entry, id: "7", createdAtMs: T0 + 1 };
  const landed = { ...other, items: [{ ...item, from: "2" }] };
  expect(shown(landed)).toBe(T0 + 1);
  expect(shown(landed, entry)).toBe(T0);
  for (const no of [
    { ...entry, id: "5" },
    { ...entry, author: { accountId: "x", accountType: "atlassian" } },
    { ...entry, items: [{ ...item, fieldId: "assignee" }] },
    { ...entry, items: [{ ...item, to: "4" }] },
    { ...entry, createdAtMs: NaN },
  ]) {
    expect(shown(no)).toBeUndefined();
    expect(shown(no, other)).toBe(T0 + 1);
  }

  const comment = {
    ...{ id: "9", author: entry.author, createdAtMs: T0, updatedAtMs: T0 },
    text: markerText(HUB_ID, leaseOf(1)),
  };
  const marked = (one: typeof comment) =>
    markedAtMs({ entries: [one], complete: true }, intent);
  expect(marked(comment)).toEqual({ commentId: "9", atMs: T0 });
  for (const no of [
    { ...comment, author: { accountId: "x", accountType: "atlassian" } },
    { ...comment, text: markerText("hub-2", leaseOf(1)) },
    { ...comment, text: markerText(HUB_ID, leaseOf(2)) },
    { ...comment, text: "Jig is working on this issue." },
    { ...comment, createdAtMs: NaN },
  ])
    expect(marked(no)).toBeUndefined();
});

test("a Hub that knows nothing of the markers starts no agent", async () => {
  await using site = openSite();
  using on = openClaimer(site);
  on.says.facts = undefined;
  expect(await run(on)).toMatchObject({ kind: "deferred", wrote: false });
  expect(site.writes()).toEqual([]);

  // Also when it falls silent between the claim and the launch.
  await using later = openSite();
  using taken = openClaimer(later);
  const end = await run(taken);
  if (end.kind !== "claimed") throw new TypeError(end.reason);
  taken.says.facts = undefined;
  expect(await end.lastLook()).toMatchObject({ kind: "needs-person" });
});

test("a Hub that refuses a write ends the claim, and one that is busy is asked again", async () => {
  await using site = openSite();
  using on = openClaimer(site);
  on.memory.script.refuse = (action) =>
    action === "comment" ? "effect-forbidden" : undefined;
  const end = await run(on);
  expect(end).toMatchObject({ kind: "ended", wrote: true });
  expect("reason" in end && end.reason).toContain("effect-forbidden");
  expect(site.writes()).toEqual(WRITES.slice(0, 2));

  await using other = openSite();
  using busy = openClaimer(other);
  let left = 3;
  busy.memory.script.refuse = () => (left-- > 0 ? "hub-busy" : undefined);
  expect(await run(busy)).toMatchObject(claimed);
  expect(busy.waits).toEqual([2_000, 2_000, 2_000]);

  await using silent = openSite();
  using never = openClaimer(silent, { leaseMs: 60_000 });
  never.memory.script.refuse = () => "hub-unreachable";
  expect(await run(never)).toMatchObject({ kind: "deferred", wrote: false });
  expect(silent.writes()).toEqual([]);
});

test("a list that was not read to its end proves nothing and is read again", async () => {
  const entry = {
    ...{ id: "7", created: F.jiraTime(T0), updated: F.jiraTime(T0) },
    ...{ author: PERSON, items: [], body: { type: "doc", content: [] } },
  };
  // The same entry twice: the list moved while it was read.
  const list = { startAt: 0, total: 2, isLast: true };
  const moved = {
    "GET changelog": { ...list, values: [entry, entry] },
    "GET comment": { ...list, comments: [entry, entry] },
  };
  for (const [name, answer] of Object.entries(moved)) {
    await using plain = openSite();
    using whole = openClaimer(plain);
    await run(whole);
    const total = plain.asked().filter((asked) => asked === name).length;
    expect(total).toBeGreaterThan(3);
    for (let nth = 1; nth <= total; nth += 1) {
      await using site = openSite();
      using on = openClaimer(site);
      let count = 0;
      site.at((request) => {
        if (nameOf(request) !== name) return undefined;
        count += 1;
        return count === nth ? Response.json(answer) : undefined;
      });
      expect(await run(on)).toMatchObject(claimed);
      expect({ name, nth, waits: on.waits }).toEqual({
        ...{ name, nth, waits: [1_000] },
      });
      expect(site.writes()).toEqual([...WRITES]);
    }
  }
});

test("no write begins that the lease might not outlast", async () => {
  for (const at of [0, 1, 2]) {
    await using site = openSite();
    using on = openClaimer(site);
    site.at((request) => {
      // The comments are read in the look before each write.
      if (nameOf(request) === "GET comment" && site.writes().length === at)
        site.advance(Math.max(0, on.grant.endsAtMs - site.now() - 5_000));
    });
    expect(await run(on)).toMatchObject({ kind: "deferred", wrote: at > 0 });
    expect(site.writes()).toEqual(WRITES.slice(0, at));
  }
});

test("a write whose end the Hub did not hear is reported again, never sent again", async () => {
  for (const nth of [1, 2, 3]) {
    await using site = openSite();
    using on = openClaimer(site);
    let count = 0;
    on.memory.script.hears = () => {
      count += 1;
      return count !== nth;
    };
    expect(await run(on)).toMatchObject(claimed);
    expect(on.waits).toEqual([2_000]);
    expect(site.writes()).toEqual([...WRITES]);
    expect(states(on)).toEqual(
      KINDS.map((kind) => `${kind} confirmed-applied`),
    );
  }
});

test("a stop at any request starts no agent and lets no further write begin", async () => {
  await using plain = openSite();
  using whole = openClaimer(plain);
  await run(whole);
  for (let nth = 1; nth <= plain.asked().length; nth += 1) {
    await using site = openSite();
    using on = openClaimer(site);
    site.at((_, count) => {
      if (count === nth) on.stop.abort("host-shutdown");
    });
    expect((await run(on)).kind).not.toBe("claimed");
    // What was sent is still settled, by one more read.
    for (const state of states(on))
      expect(state).toEndWith("confirmed-applied");
    const before = plain.asked().slice(0, nth);
    expect(site.writes()).toEqual(
      before.filter((name) => !name.startsWith("GET")),
    );
  }
});
