/**
 * What a viewer granted a list of repositories receives from `/feed`
 * (`core/feed-scope.ts`): the public facts of those repositories, with no
 * other repository, account, workspace, path or host figure anywhere in the
 * serialized answer, in a record or in a count. Every private value of the
 * fixture starts with `priv-`, so one search of the answer's text holds the
 * rule for every field, a new one included.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  LineNeed,
  LineReady,
  LineSession,
  LineWork,
} from "../../../dispatch/lib/dashboard-contract.ts";
import {
  FOLD_VERSION,
  type FeedRecordEnvelope,
  foldHubSnapshot,
  type HostRepoProjection,
} from "../../core/feed-fold.ts";
import {
  type FeedHub,
  type FeedReport,
  feedHub,
  HOST_VERSION,
} from "./feed-fixture.ts";

const NOW = 1_800_000_000_000;
const AT = "2026-12-09T10:00:00.000Z";
const HOST = "44444444444444444444444444444444";
const OTHER_HOST = "55555555555555555555555555555555";
/** A host's own slots: numbers no public fact of the fixture has. */
const BUSY = 70_707;
const SLOTS = 80_808;

const PULL = "https://github.com/acme/alpha/pull/7";
const FOREIGN = "https://github.com/acme/secret/issues/9";

const links = {
  items: [
    { key: "#3", url: "https://github.com/acme/alpha/issues/3" },
    { key: "acme/secret#9", url: FOREIGN },
  ],
  prs: [{ number: 8, url: "https://github.com/acme/secret/pull/8" }],
};

const need: LineNeed = {
  cause: "parked",
  stage: "rearm",
  repo: "acme/alpha",
  target: "PR #7",
  pr: 7,
  item: "acme/secret#9",
  url: PULL,
  title: "Fix the cart",
  links,
  since: AT,
  reason: "priv-reason in /home/priv-user/tree",
  concluded: "priv-concluded",
  decisions: [
    {
      key: "thread-1",
      kind: "thread",
      lines: ["## Question", "Keep the old name?"],
      question: "Keep the old name?",
      recommendation: "Keep it.",
      decisionClass: "scope",
      unread: "priv-unread",
      acted: {
        option: "Keep it",
        author: "mia",
        outcome: "refused",
        detail: "priv-detail",
      },
      questionRecord: {
        id: "q-1",
        version: "d-1",
        receiver: "drive@acme/secret#9",
        evidence: [
          { kind: "pull-request", label: "PR #7", url: PULL },
          { kind: "item", label: "acme/secret#9", url: FOREIGN },
        ],
        sent: {
          actor: "mia",
          authenticatedBy: "forge",
          at: AT,
          option: "Keep it",
          url: `${PULL}#issuecomment-1`,
        },
        receipt: { outcome: "refused", at: AT, detail: "priv-receipt" },
      },
    },
    {
      key: "checkout",
      kind: "finding",
      answer: {
        station: "drive",
        address: "drive@acme/alpha#7",
        on: "pull-request",
        repository: "acme/secret",
        framedBy: "dispatcher",
      },
      lines: ["priv-path holds the branch"],
      question: "Start in spite of priv-workspace?",
      recommendation: "priv-recommendation",
      decisionClass: null,
    },
  ],
  notified: { at: AT, outcome: "sent", workspace: "priv-notices" },
  workspace: "priv-workspace",
  workspaces: ["priv-other-workspace"],
  stuckRecord: "priv-record",
  covers: ["#3", "acme/secret#9"],
};

const session: LineSession = {
  record: "20261209-1",
  account: "priv-account",
  vendor: "priv-vendor",
  repo: "acme/alpha",
  stage: "rearm",
  target: "PR #7",
  pr: 7,
  item: null,
  url: PULL,
  title: "Fix the cart",
  createdAt: AT,
  launch: "alive",
  launchReason: "priv-launch",
  agent: { state: "working", since: AT },
  round: 2,
  samples: [],
  heartbeat: AT,
  passTimeoutSec: 60,
  workspace: "priv-workspace",
  replaces: "priv-replaced",
  episode: { observedAt: AT, resetAt: null, evidence: "priv-wall", last: true },
  nudge: { at: AT, delivery: "priv-delivery", detail: "priv-nudge" },
  drifting: "priv-drifting",
  waiting: null,
};

const ready: LineReady = {
  repo: "acme/alpha",
  pr: 7,
  url: PULL,
  title: "Fix the cart",
  links,
  head: "h7",
  place: "ready",
  lane: "merge-now",
  says: "ready to merge",
  act: null,
  waitingFor: null,
  command: null,
  withheld: null,
  requested: [],
  failing: [],
  failingOmitted: 0,
  conditions: [],
  unblocks: [],
  evidence: {
    priority: { value: "high", readAt: AT },
    releases: [
      { item: "#3", title: "Next step", url: null },
      { item: "acme/secret#9", title: "priv-title", url: FOREIGN },
    ],
    highRiskLines: 4,
    changedLines: 9,
    changedFiles: 2,
    areas: [{ key: "api", highRisk: true }],
    recheck: [],
    base: { branch: "main", head: "b1" },
    head: "h7",
    readyAt: AT,
    gaps: [],
  },
  since: AT,
};

const work: LineWork = {
  repo: "acme/alpha",
  pr: 7,
  item: "acme/secret#9",
  observedAt: AT,
  priority: null,
  head: "h7",
  areas: null,
  diff: null,
  rounds: [],
  roundsOmitted: 0,
  intervals: [],
  intervalsOmitted: false,
  gaps: [{ field: "areas", reason: "its files were not read" }],
};

/** A repository's line with one of everything private in it. */
function line(repo: string) {
  return {
    runId: "run-1",
    startedAt: AT,
    finishedAt: AT,
    plugin: "0.1.0",
    exitStatus: 0,
    repo: {
      slug: repo,
      path: `/home/priv-user/${repo}`,
      stages: ["drive"],
      refused: null,
      failedReads: [
        { record: "runtime", source: "priv-source", detail: "priv-detail" },
      ],
      notes: ["priv-note"],
      tracker: { adapter: "github", repository: "acme/secret" },
      priv_added_later: "priv-new-field",
    },
    sessions: [session],
    needs: [
      need,
      { ...need, cause: "account-sign-in", target: "priv-account" },
      { ...need, pr: null, target: "acme/secret#9", url: FOREIGN },
      {
        ...need,
        cause: "stalled",
        decisions: [],
        question: "Resume in priv-workspace?",
      },
    ],
    queue: [
      {
        source: "held",
        group: "held",
        repo,
        target: "#3",
        pr: null,
        item: "#3",
        url: null,
        title: "Next step",
        why: "priv-why",
        stale: false,
        assignedBy: null,
        hold: null,
        launch: { outcome: "held", detail: "priv-launch-detail" },
        overlap: {
          relation: "waits on overlap",
          item: "#3",
          on: [
            { kind: "pull request", ref: "#7", state: "open", url: PULL },
            {
              kind: "pull request",
              ref: "#8",
              state: "open",
              url: "https://github.com/acme/secret/pull/8",
            },
          ],
          count: 2,
          text: "priv-overlap",
        },
      },
    ],
    ready: [ready],
    carried: [],
    parks: [],
    settled: [
      {
        repo,
        targets: ["PR #7", "acme/secret#9"],
        cause: "parked",
        title: "Fix the cart",
        url: PULL,
        question: "Keep the old name?",
        at: AT,
        outcome: "left",
        by: "steward",
        who: "priv-steward-record",
        via: null,
        option: null,
        recommended: null,
        how: "priv-how",
        answer: null,
      },
      {
        repo,
        targets: ["#3"],
        cause: "stalled",
        title: "Next step",
        url: null,
        question: "Start in spite of priv-workspace?",
        at: AT,
        outcome: "left",
        by: "facts",
        who: null,
        via: null,
        option: null,
        recommended: null,
        how: "priv-how",
        answer: null,
      },
    ],
    answeredHolds: [],
    work: [work],
    capacity: { busy: BUSY, slots: SLOTS },
  };
}

const outcome = (repo: string, key: string, target: string) => ({
  kind: "ended",
  key,
  at: AT,
  repo,
  stage: "rearm",
  target,
  record: "priv-record",
  account: "priv-account",
  model: "priv-model",
  durationMs: 1200,
  rounds: 1,
  class: "converged",
  reason: "priv-reason",
  next: { address: "followup@acme/secret#9" },
  transcript: "/home/priv-user/transcript.jsonl",
  diagnostic: "/home/priv-user/diagnostic.json",
});

/** The records one repository of the host reports. */
function records(repo: string, from: number): FeedReport[] {
  const bodies: Array<[string, string, object]> = [
    ["line", "latest", line(repo)],
    ["outcome", "ended priv-record", outcome(repo, "ended priv-1", "PR #7")],
    ["outcome", "defect priv", outcome(repo, "defect priv-2", "")],
    [
      "receipt",
      "run-1",
      {
        runId: "run-1",
        startedAt: AT,
        repo: { slug: repo, path: "priv-path" },
      },
    ],
    [
      "drive-ledger",
      "7",
      { pr: 7, round: 2, phase: "", driver: { host: "priv-driver" } },
    ],
    [
      "launch",
      "l-1",
      {
        id: "l-1",
        action: "rearm",
        pr: 7,
        item: null,
        createdAt: AT,
        account: "priv-account",
        report: { concluded: "priv-report" },
      },
    ],
    [
      "correspondence",
      "[7,1]",
      { pr: 7, id: 1, body: "Looks good", author: "mia", createdAt: AT },
    ],
  ];
  return bodies.map(([kind, key, body], i) => ({
    repository: repo,
    kind,
    key,
    generation: 0,
    revision: from + i,
    body,
  }));
}

const open: FeedHub[] = [];
afterEach(() => {
  for (const each of open.splice(0)) each.close();
});

/** A hub with two hosts, and one call of its feed as a viewer. */
async function hub(
  mine: (repo: string, from: number) => FeedReport[] = records,
) {
  const alpha = ["acme/alpha", "acme/secret"];
  const made = await feedHub(NOW, [
    { host: HOST, name: "alpha-host", repositories: alpha },
    { host: OTHER_HOST, name: "priv-host", repositories: ["acme/secret"] },
  ]);
  open.push(made);
  await made.report(
    HOST,
    alpha.flatMap((repo, i) => mine(repo, 1 + i * 100)),
  );
  await made.report(OTHER_HOST, records("acme/secret", 1));
  return made.feed;
}

/** A cursor before any report, so `changes` answers every record. */
const START = btoa(
  JSON.stringify({
    v: 1,
    foldVersion: FOLD_VERSION,
    hosts: {
      [HOST]: { incarnation: "inc-1", revision: 0 },
      [OTHER_HOST]: { incarnation: "inc-1", revision: 0 },
    },
  }),
).replaceAll("=", "");

const READS: ReadonlyArray<[string, object]> = [
  ["hello", {}],
  ["snapshot", {}],
  ["changes", { since: START }],
  ["log.rows", { fromMs: 0, toMs: NOW + 60_000 }],
  ["thread.get", { repo: "acme/alpha", pr: 7 }],
];

describe("a viewer granted a list of repositories", () => {
  test.each(READS)(
    "%s names no other repository and no fact of a machine",
    async (op, params) => {
      const feed = await hub();
      const owner = await feed("owner", op, params);
      const guest = await feed("guest", op, params);
      expect(guest.status).toBe(200);
      // The fixture holds what must stay behind: the fleet's viewer reads it.
      expect(owner.text).toContain(op === "hello" ? HOST_VERSION : "priv-");
      expect(guest.text).toContain("acme/alpha");
      for (const secret of [
        "priv-",
        "priv_",
        "/home/",
        "acme/secret",
        OTHER_HOST,
        String(BUSY),
        String(SLOTS),
        HOST_VERSION,
      ])
        expect(guest.text).not.toContain(secret);
    },
  );

  test("keeps the public facts, and counts only what was left", async () => {
    const feed = await hub();
    const { value } = await feed("guest", "snapshot");
    const { projections, records: sent } = value as {
      projections: HostRepoProjection[];
      records: FeedRecordEnvelope[];
    };
    expect(projections.map((p) => p.repository)).toEqual(["acme/alpha"]);
    const scoped = projections[0]?.line;
    expect(scoped?.needs).toHaveLength(2);
    expect(scoped?.needs[1]?.question).toBe("not shown to this viewer");
    expect(scoped?.needs[0]).toMatchObject({
      target: "PR #7",
      title: "Fix the cart",
      item: null,
      covers: ["#3"],
      links: { items: [{ key: "#3" }], prs: [] },
    });
    expect(scoped?.needs[0]?.decisions[0]).toMatchObject({
      question: "Keep the old name?",
      acted: { author: "mia", outcome: "refused" },
      questionRecord: {
        id: "q-1",
        version: "d-1",
        receiver: null,
        evidence: [{ label: "PR #7" }],
        sent: { actor: "mia" },
        receipt: { outcome: "refused" },
      },
    });
    expect(scoped?.queue[0]?.overlap).toMatchObject({
      on: [{ ref: "#7" }],
      count: 1,
    });
    expect(scoped?.ready[0]?.evidence?.releases).toEqual([
      { item: "#3", title: "Next step", url: null },
    ]);
    expect(scoped?.work?.[0]).toMatchObject({
      pr: 7,
      item: null,
      gaps: [{ field: "areas" }],
    });
    expect(scoped?.settled.map((e) => [e.targets, e.question])).toEqual([
      // The steward's or the tick's words may stand in an entry's question.
      [["PR #7"], "not shown to this viewer"],
      [["#3"], "not shown to this viewer"],
    ]);
    expect(scoped?.capacity).toBeUndefined();
    expect(sent.map((r) => r.kind).sort()).toEqual(["drive-ledger", "line"]);
  });

  test("reads the log's rows and their total of its own repositories only", async () => {
    const feed = await hub();
    const window = { fromMs: 0, toMs: NOW + 60_000 };
    const guest = await feed("guest", "log.rows", window);
    expect(guest.value).toMatchObject({
      rows: [{ target: "PR #7", class: "converged", next: null }],
      total: 1,
      truncated: false,
    });
    const owner = await feed("owner", "log.rows", window);
    expect(owner.value).toMatchObject({ total: 6 });
  });

  test("is refused a receipt, which the fleet's viewer reads", async () => {
    const feed = await hub();
    const guest = await feed("guest", "receipt.get", { run: "run-1" });
    expect(guest.status).toBe(403);
    expect(guest.text).toContain("receipt-refused");
    const owner = await feed("owner", "receipt.get", { run: "run-1" });
    expect(owner.status).toBe(200);
  });

  test("is told that the hub's own health was withheld, not that it is empty", async () => {
    const feed = await hub();
    const guest = await feed("guest", "hello");
    expect(guest.value).toMatchObject({
      health: { withheld: true, jobs: [], sinks: [] },
      viewer: { repositories: ["acme/alpha"] },
    });
    const owner = await feed("owner", "hello");
    expect((owner.value as { health: object }).health).not.toHaveProperty(
      "withheld",
    );
  });
});

/** The records of `acme/alpha` alone: the given ones, from the first revision. */
const only =
  (...bodies: Array<[kind: string, key: string, body: object]>) =>
  (repo: string): FeedReport[] =>
    repo !== "acme/alpha"
      ? []
      : bodies.map(([kind, key, body], i) => ({
          repository: repo,
          kind,
          key,
          generation: 0,
          revision: i + 1,
          body,
        }));

/** `acme/alpha`'s line with `over`, as the guest's snapshot holds it. */
async function guestLine(over: object) {
  const feed = await hub(
    only(["line", "latest", { ...line("acme/alpha"), ...over }]),
  );
  const { value } = await feed("guest", "snapshot");
  const read = (value as { projections: HostRepoProjection[] }).projections[0];
  if (read?.line == null) throw new Error("the line is missing");
  return read.line;
}

const LOG = { fromMs: 0, toMs: NOW + 60_000 };

/** The log's rows and figures as the guest reads them. */
async function guestLog(bodies: readonly object[], params: object = LOG) {
  const feed = await hub(
    only(
      ...bodies.map((body, i): [string, string, object] => [
        "outcome",
        `row ${i}`,
        body,
      ]),
    ),
  );
  return (await feed("guest", "log.rows", params)).value as {
    rows: Array<Record<string, unknown>>;
    total: number;
    truncated: boolean;
  };
}

const happened = (event: string, over: object = {}) => ({
  kind: "event",
  key: `event ${event} priv-key`,
  at: AT,
  repo: "acme/alpha",
  stage: "rearm",
  target: "PR #7",
  event,
  account: null,
  class: null,
  reason: "priv-reason",
  ...over,
});

describe("a row about something else than the repository's work", () => {
  const FOREIGN_TARGETS = [
    "ticks of acme/secret",
    "ticks of /home/priv-user/tree",
    "acme/secret",
    "acme/secret#9",
    "account priv-account (weekly)",
    "delegated merge of acme/secret PR #9",
    "the steward",
  ];

  test.each(FOREIGN_TARGETS)(
    "is left out of the log for %p",
    async (target) => {
      const log = await guestLog([
        happened("need-opened", { target }),
        outcome("acme/alpha", "ended 1", target),
      ]);
      expect(log).toMatchObject({ rows: [], total: 0 });
    },
  );

  test.each(FOREIGN_TARGETS)(
    "is left out of the line for %p",
    async (target) => {
      const about = { target, item: target, pr: null, url: null, links };
      const read = await guestLine({
        needs: [{ ...need, cause: "needs-person", ...about }],
        sessions: [{ ...session, ...about }],
        queue: [{ ...line("acme/alpha").queue[0], ...about }],
        carried: [{ ...about, repo: "acme/alpha", drive: "driving", why: "" }],
        settled: [{ ...line("acme/alpha").settled[0], targets: [target] }],
        answeredHolds: [{ repo: "acme/alpha", target, why: "" }],
        work: [{ ...work, pr: null, item: target }],
      });
      expect(read).toMatchObject({
        needs: [],
        sessions: [],
        queue: [],
        carried: [],
        settled: [],
        answeredHolds: [],
        work: [],
      });
    },
  );

  test.each([
    "repository-failing",
    "ticks-failing",
    "host-failing",
    "action-failing",
    "shared-account-quota",
    "an event of a later release",
  ])("is left out of the log for the event %p", async (event) => {
    expect((await guestLog([happened(event)])).rows).toEqual([]);
  });

  test.each(["shared-account-quota", "a cause of a later release"])(
    "is left out of the needs for the cause %p",
    async (cause) => {
      expect((await guestLine({ needs: [{ ...need, cause }] })).needs).toEqual(
        [],
      );
    },
  );
});

describe("a row that stays", () => {
  test("keeps its link only where it names a granted repository or a tracker's item", async () => {
    const urlOf = async (url: string) =>
      (await guestLine({ needs: [{ ...need, url }] })).needs[0]?.url;
    for (const url of [PULL, "https://linear.app/acme/issue/ENG-4"])
      expect(await urlOf(url)).toBe(url);
    expect(await urlOf("https://example.com/priv")).toBeNull();
    // An allowed page with a disallowed component keeps the row and withholds its link.
    for (const url of [
      "https://github.com/acme/alpha/pull/7?token=priv",
      "https://user:priv@github.com/acme/alpha/pull/7",
      "https://github.com/acme/alpha/pull/7#other",
      // Only the tracker's item route is its own page: nothing may follow the key.
      "https://linear.app/acme/issue/ENG-4/fix",
      "https://linear.app/acme/issue/ENG-1/private-secret",
    ])
      expect(await urlOf(url)).toBeNull();
    // A URL that names another repository (or tracker owner) contradicts the row's envelope.
    for (const url of [
      "https://github.com/acme/secret",
      "https://github.com/acme/secret/releases/tag/v1",
      "https://github.com/acme/secret/milestone/3",
      "https://github.com/acme/alpha/../secret/pull/9",
      "https://linear.app/other/issue/ENG-4",
      "https://linear.app/other/issue/ENG-4/title",
    ])
      expect(
        (await guestLine({ needs: [{ ...need, url }] })).needs[0]?.url,
      ).toBeUndefined();
  });

  test.each([
    "https://linear.app/other/issue/ENG-4/title",
    "https://linear.app/other/settings/private",
  ])(
    "drops a row whose URL names another tracker workspace through %p",
    async (url) => {
      const read = await guestLine({
        needs: [{ ...need, title: "priv-row-title", url }],
      });
      expect(read.needs).toEqual([]);
      expect(JSON.stringify(read)).not.toContain("priv-row-title");
    },
  );

  test("shows no link to another repository in any part of a question or its answer", async () => {
    const foreign = `${FOREIGN}#issuecomment-1`;
    const [shown] = need.decisions;
    const read = await guestLine({
      needs: [
        {
          ...need,
          decisions: [
            {
              ...shown,
              answers: [
                { author: "mia", at: AT, url: foreign },
                { author: "mia", at: AT, url: `${PULL}#issuecomment-1` },
              ],
              acted: { ...shown?.acted, answer: `${foreign} ${AT}` },
              questionRecord: {
                ...shown?.questionRecord,
                sent: { ...shown?.questionRecord?.sent, url: foreign },
              },
            },
          ],
        },
      ],
      settled: [
        {
          ...line("acme/alpha").settled[0],
          answer: foreign,
          occurrence: `${foreign} ${AT}`,
        },
      ],
    });
    expect(JSON.stringify(read)).not.toContain("acme/secret");
    expect(read.needs[0]?.decisions[0]).toMatchObject({
      answers: [{ url: `${PULL}#issuecomment-1` }],
      acted: { answer: null, author: "mia" },
      questionRecord: { sent: { url: null, actor: "mia" } },
    });
    expect(read.settled[0]).toMatchObject({ answer: null, occurrence: null });
  });

  test("keeps a settled entry's questions beside the targets they belong to", async () => {
    const asked = (id: string) => ({
      id,
      version: null,
      receiver: null,
      evidence: [],
      sent: null,
      receipt: null,
    });
    const settledBy = async (targets: string[], ids: string[]) => {
      const entry = {
        ...line("acme/alpha").settled[0],
        targets,
        title: "priv-title",
        questions: ids.map(asked),
      };
      const [read] = (await guestLine({ settled: [entry] })).settled;
      return { ...read, questions: read?.questions?.map((q) => q.id) };
    };
    expect(
      await settledBy(["acme/secret#9", "PR #7", "#3"], ["q-9", "q-7", "q-3"]),
    ).toMatchObject({
      targets: ["PR #7", "#3"],
      questions: undefined,
      title: null,
    });
    // Which question belongs to which of the visible targets is not known.
    expect(
      (await settledBy(["acme/secret#9", "PR #7", "#3"], ["q-9", "q-7"]))
        .questions,
    ).toBeUndefined();
    expect((await settledBy(["PR #7", "#3"], ["q-7"])).questions).toEqual([
      "q-7",
    ]);
  });

  test.each([
    ["Decide (scope): copy /home/priv-user/x from acme/secret#9?", "Decide"],
    ["merge the pull request", "Merge"],
    ["copy priv-x", "not shown to this viewer"],
  ])("gives the act of the handoff %p alone", async (act, word) => {
    const next = { person: "repository maintainer", act };
    const { rows } = await guestLog([
      { ...outcome("acme/alpha", "ended 1", "PR #7"), next },
    ]);
    expect(rows[0]?.next).toEqual({
      person: "repository maintainer",
      act: word,
    });
  });

  test("shows a decision's words only when a framer that posts them framed it", async () => {
    const [, framed] = need.decisions;
    const shown = async (framedBy: string) => {
      const held = {
        ...need,
        cause: "needs-person",
        question: "steward: priv-question?",
        decisions: [{ ...framed, answer: { ...framed?.answer, framedBy } }],
      };
      const feed = await hub(
        only(["line", "latest", { ...line("acme/alpha"), needs: [held] }]),
      );
      const { value } = await feed("guest", "changes", { since: START });
      const { body } = (value as { records: FeedRecordEnvelope[] })
        .records[0] as { body: { needs: LineNeed[] } };
      // The need's own question may be the steward's, whoever framed the decision.
      expect(body.needs[0]?.question).toBe("not shown to this viewer");
      return body.needs[0]?.decisions[0]?.question;
    };
    expect(await shown("session")).toBe("Start in spite of priv-workspace?");
    for (const framer of ["dispatcher", "a framer of a later release"])
      expect(await shown(framer)).toBe("not shown to this viewer");
  });

  test("has a key of its own, the same on every read, without the stored one", async () => {
    const parks = ["a", "b"].map((key) =>
      happened("park-answered", {
        park: { key, outcome: "answered", release: "priv-release" },
      }),
    );
    const run = {
      ...outcome("acme/alpha", "ended 1", "PR #7"),
      record: "20261209T100000Z-0a1b2c3d",
    };
    const feed = await hub(
      only(
        ["outcome", "priv-1", parks[0] as object],
        ["outcome", "priv-2", parks[1] as object],
        ["outcome", "priv-3", run],
      ),
    );
    const { rows } = (await feed("guest", "log.rows", LOG)).value as {
      rows: Array<{ key: string; park?: object }>;
    };
    const keys = rows.map((row) => row.key).sort();
    expect(new Set(keys).size).toBe(3);
    expect(keys.join()).not.toContain("priv-");
    expect(rows.filter((row) => row.park)).toHaveLength(2);
    const { records: sent } = (await feed("guest", "changes", { since: START }))
      .value as { records: FeedRecordEnvelope[] };
    expect(
      sent
        .filter((r) => r.kind === "outcome")
        .map((r) => r.key)
        .sort(),
    ).toEqual(keys);
  });
});

describe("what a list viewer is told about the hosts", () => {
  test("is neither a host's release nor how its whole tick ended", async () => {
    const read = await guestLine({ plugin: HOST_VERSION, exitStatus: 70_071 });
    expect(read).toMatchObject({ plugin: null, exitStatus: null });
    const folded = foldHubSnapshot({
      hosts: [],
      projections: [projected(read)],
      health: null,
      nowMs: NOW,
    });
    expect(folded).toMatchObject({ plugin: null, exitStatus: null });
  });

  test("applies its limit to visible rows, after withheld rows are filtered out", async () => {
    const unseen = ["", "", ""].map((target) =>
      happened("notices_read", { target }),
    );
    const rows = [outcome("acme/alpha", "ended 1", "PR #7"), ...unseen];
    expect(await guestLog(rows, { ...LOG, limit: 2 })).toMatchObject({
      total: 1,
      truncated: false,
    });
    expect(await guestLog(rows, { ...LOG, limit: 4 })).toMatchObject({
      total: 1,
      truncated: false,
    });
  });
});

describe("thread.get", () => {
  const ABOUT = { item: "acme/secret#9", pr: null, createdAt: AT };
  const seeded = () =>
    hub(
      only(
        ["pickup-progress", '["p-1","x"]', { id: "p-1", ...ABOUT }],
        ["launch", "l-1", { id: "l-1", action: "pickup", ...ABOUT }],
        ["outcome", "ended 1", outcome("acme/alpha", "1", "acme/secret#9")],
        ["pickup-progress", '["p-2","x"]', { id: "p-2", item: "#3" }],
        ["outcome", "e", happened("ticks-failing", { target: "#3" })],
      ),
    );

  test("refuses an item the grant does not cover, which the fleet's viewer reads", async () => {
    const feed = await seeded();
    const about = { repo: "acme/alpha", item: "acme/secret#9" };
    const guest = await feed("guest", "thread.get", about);
    expect(guest.status).toBe(403);
    expect(guest.text).toContain("repository-refused");
    const owner = await feed("owner", "thread.get", about);
    expect((owner.value as { entries: object[] }).entries).toHaveLength(3);
  });

  test("holds no entry that the other reads withhold", async () => {
    const feed = await seeded();
    const { value } = await feed("guest", "thread.get", {
      repo: "acme/alpha",
      item: "#3",
    });
    expect(
      (value as { entries: Array<{ kind: string }> }).entries,
    ).toMatchObject([{ kind: "pickup" }]);
  });
});

/** A projection of `acme/alpha` by `host` that holds `held`. */
function projected(
  held: NonNullable<HostRepoProjection["line"]>,
  host = HOST,
): HostRepoProjection {
  return {
    host,
    incarnation: "inc-1",
    repository: "acme/alpha",
    foldVersion: FOLD_VERSION,
    revision: 1,
    reportedAt: NOW,
    line: held,
    ledgers: [],
    pickups: [],
    launches: [],
  };
}

describe("the work of several hosts", () => {
  const hosts = [HOST, OTHER_HOST].map((host, i) => ({
    host,
    name: `host-${i}`,
    incarnation: "inc-1",
    version: null,
    repositories: ["acme/alpha"],
    lastReportAt: NOW,
    health: "green" as const,
  }));
  const folded = async (first: object, second: object) => {
    const lines = [await guestLine(first), await guestLine(second)];
    return foldHubSnapshot({
      hosts,
      projections: lines.map((held, i) => projected(held, hosts[i]?.host)),
      health: null,
      nowMs: NOW,
    });
  };

  test("is absent, not empty, when no host reports it, and each host says why", async () => {
    const silent = await folded({ work: undefined }, { work: undefined });
    expect(silent).not.toHaveProperty("work");
    expect(silent?.hosts?.map((h) => h.gaps?.map((g) => g.field))).toEqual([
      ["work"],
      ["work"],
    ]);
  });

  test("is what the reporting hosts hold, beside the one that reports none", async () => {
    const mixed = await folded({ work: [] }, { work: undefined });
    expect(mixed?.work).toEqual([]);
    expect(mixed?.hosts?.[0]).not.toHaveProperty("gaps");
    expect(mixed?.hosts?.[1]?.gaps).toMatchObject([{ field: "work" }]);
  });
});
