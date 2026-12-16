/**
 * The rule of `core/feed-scope.ts`, held for every field at once: one private
 * marker is put in each string field of every kind of record a host reports,
 * one field at a time, and no answer of `/feed` may carry it to a viewer
 * granted a list of repositories. `POSTED` names the only exceptions, the
 * texts anyone who reads the repository already reads on its forge or its
 * tracker. The fixture's types require every field of the contract, so one
 * that is added later does not compile until it stands here, and is then held
 * to the same rule.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type {
  LineAnsweredHold,
  LineCarried,
  LineDecision,
  LineNeed,
  LinePark,
  LineQueued,
  LineReady,
  LineRepo,
  LineSession,
  LineSettled,
  LineWork,
  QuestionRecord,
} from "../../../dispatch/lib/dashboard-contract.ts";
import type { EndedRow, EventRow } from "../../../dispatch/lib/log.ts";
import { FOLD_VERSION } from "../../core/feed-fold.ts";
import { type FeedHub, feedHub } from "./feed-fixture.ts";

/** `T` with every field present, at every depth. */
type Full<T> = T extends readonly (infer E)[]
  ? Full<E>[]
  : T extends object
    ? { [K in keyof T]-?: Full<Exclude<T[K], undefined>> }
    : T;

const NOW = 1_800_000_000_000;
const AT = "2026-12-09T10:00:00.000Z";
const HOST = "44444444444444444444444444444444";
const REPO = "acme/alpha";
const PULL = "https://github.com/acme/alpha/pull/7";
const ISSUE = "https://github.com/acme/alpha/issues/3";
/** What each field holds in turn: a path, another repository, an account and a person's address. */
const MARKER =
  "/home/priv-user/tree of acme/secret#9 by priv-account <priv@example.com>";

const links = {
  items: [{ key: "#3", url: ISSUE }],
  prs: [{ number: 8, url: "https://github.com/acme/alpha/pull/8" }],
};

const answers: Full<NonNullable<LineDecision["answers"]>> = [
  {
    author: "mia",
    authenticatedBy: "forge",
    at: AT,
    url: `${PULL}#issuecomment-1`,
    choice: { option: "Keep", recommended: true, form: "approve" },
    note: "only here",
    free: true,
    stale: { digest: "d-0" },
  },
];

const question: Full<QuestionRecord> = {
  id: "q-1",
  version: "d-1",
  receiver: "drive@acme/alpha#7",
  evidence: [
    { kind: "pull-request", label: "PR #7", url: PULL },
    { kind: "comment", label: "mia", url: `${PULL}#issuecomment-1` },
  ],
  sent: {
    actor: "mia",
    authenticatedBy: "forge",
    at: AT,
    option: "Keep",
    url: `${PULL}#issuecomment-1`,
  },
  receipt: { outcome: "refused", at: AT, detail: "no" },
};

const actor = {
  viewerLogin: MARKER,
  forgeLogin: MARKER,
  device: MARKER,
};

const inbox: Full<NonNullable<LineDecision["inbox"]>> = {
  questionId: MARKER,
  optionVersion: MARKER,
  receiver: {
    station: "drive",
    address: MARKER,
    host: MARKER,
    hostName: MARKER,
  },
  actor,
  evidence: [MARKER],
  submission: {
    state: "pending",
    at: AT,
    optionId: MARKER,
    optionName: MARKER,
    optionVersion: MARKER,
    actor,
    reference: MARKER,
    detail: MARKER,
  },
  receipt: {
    state: "awaiting-receipt",
    at: AT,
    outcome: "done",
    actor,
    detail: MARKER,
  },
};

const workEvidence: Full<NonNullable<LineSession["workEvidence"]>> = {
  head: MARKER,
  observedAt: MARKER,
  rounds: [
    {
      round: 1,
      head: MARKER,
      newComments: 2,
      unresolvedThreads: 1,
      observedAt: MARKER,
      buildFailed: false,
      hasConflict: false,
      gaps: [
        { kind: "areas-unread", round: 1, reason: MARKER, observedAt: MARKER },
      ],
    },
  ],
  gaps: [
    { kind: "areas-unread", round: null, reason: MARKER, observedAt: MARKER },
  ],
  changeAreas: [
    {
      area: MARKER,
      highRisk: true,
      flags: [MARKER],
      serialized: false,
    },
  ],
  additions: 2,
  deletions: 3,
  intervals: [
    { kind: "active", from: AT, to: AT, durationMs: 1, detail: MARKER },
  ],
};

const mergeEvidence: Full<NonNullable<LineReady["mergeEvidence"]>> = {
  issuePriority: "high",
  dependencyHoldsReleased: [
    {
      repo: MARKER,
      item: MARKER,
      title: MARKER,
      url: MARKER,
      source: "tracker-blocks",
    },
  ],
  highRiskChangedLines: 4,
  totalChangedLines: 9,
  changeAreas: workEvidence.changeAreas,
  baseBranch: MARKER,
  baseHead: MARKER,
  head: MARKER,
  readySince: MARKER,
  observedAt: MARKER,
  recheckHints: [
    { pr: 8, head: MARKER, sharedFiles: [MARKER], conflictConfirmed: false },
  ],
  gaps: workEvidence.gaps,
};

/** Framed by the pull request's drive, unless `answer` says by whom. */
const decision = (
  framedBy: "session" | "dispatcher",
): Full<Omit<LineDecision, "decision">> & { decision: object } => ({
  digest: "d-1",
  parkedAt: AT,
  decision: { call: { question: "Keep it?" } },
  person: "mia",
  key: "thread-1",
  kind: "thread",
  answer: {
    station: "pickup",
    address: "pickup@acme/alpha#3",
    on: "issue",
    repository: REPO,
    framedBy,
  },
  lines: ["Keep it?"],
  question: "Keep it?",
  recommendation: "Keep it.",
  decisionClass: "scope",
  options: [
    {
      id: "keep",
      details: [{ label: "Tag", text: "quick" }],
      name: "Keep",
      changes: "nothing",
      costs: "nothing",
      recommended: true,
      number: 1,
    },
  ],
  steps: ["merge it"],
  answers,
  answerState: "stale",
  unread: "not read",
  acted: {
    answer: `${PULL}#issuecomment-1 ${AT}`,
    option: "Keep",
    author: "mia",
    authenticatedBy: "forge",
    outcome: "refused",
    detail: "no",
  },
  questionRecord: question,
  inbox,
});

/** What is stamped by the hub, and so never in a report. */
type Reported<T> = Omit<Full<T>, "host" | "hostName">;

const worldState = {
  observedAt: AT,
  confirmedAt: AT,
  state: "open",
  stateType: "started",
  head: "h7",
  draft: false,
  mergeable: true,
  mergeStateStatus: "clean",
  labels: ["jig:ready"],
  held: false,
  failingChecks: ["ci / test"],
  pendingChecks: ["ci / lint"],
  reviews: [{ author: "mia", state: "approved", commit: "h7" }],
  assignees: ["mia"],
};

const need: Reported<LineNeed> = {
  cause: "needs-person",
  category: "anomaly",
  signature: "needs-person",
  incident: {
    signature: "needs-person",
    count: 1,
    members: [
      {
        target: "#3",
        since: AT,
        details: {
          cause: "needs-person",
          category: "anomaly",
          signature: "needs-person",
          urgent: true,
          act: "Decide",
          stage: "pickup",
          repo: REPO,
          target: "#3",
          pr: null,
          item: "#3",
          url: ISSUE,
          title: "Fix the cart",
          links,
          since: AT,
          reason: "it stopped",
          question: "Keep it?",
          concluded: "done",
          decisions: [
            decision("session") as Full<LineDecision>,
            decision("dispatcher") as Full<LineDecision>,
          ],
          notified: {
            at: AT,
            outcome: "sent",
            workspace: "notices",
            detail: "held",
          },
          workspace: "tree",
          workspaces: ["other"],
          stuckRecord: "r-1",
          heldSince: AT,
          host: "host",
          hostName: "host name",
          world: worldState,
        },
      },
    ],
    firstSeen: AT,
    lastSeen: AT,
  },
  urgent: true,
  act: "Decide",
  stage: "pickup",
  repo: REPO,
  target: "#3",
  pr: null,
  item: "#3",
  url: ISSUE,
  title: "Fix the cart",
  links,
  since: AT,
  reason: "it stopped",
  question: "Keep it?",
  concluded: "done",
  decisions: [
    decision("session") as Full<LineDecision>,
    decision("dispatcher") as Full<LineDecision>,
  ],
  notified: { at: AT, outcome: "sent", workspace: "notices", detail: "held" },
  workspace: "tree",
  workspaces: ["other"],
  stuckRecord: "r-1",
  covers: ["#3"],
  heldSince: AT,
  world: worldState,
};

const session: Reported<LineSession> = {
  record: "20261209T100000Z-0a1b2c3d",
  account: "main",
  vendor: "claude",
  repo: REPO,
  stage: "pickup",
  target: "#3",
  pr: null,
  item: "#3",
  url: ISSUE,
  title: "Fix the cart",
  links,
  createdAt: AT,
  launch: "unknown",
  launchReason: "another boot",
  stuck: "no answer",
  agent: { state: "working", since: AT },
  round: 2,
  samples: [{ round: 1, threads: 2, at: AT }],
  heartbeat: AT,
  passTimeoutSec: 60,
  workspace: "tree",
  replaces: "r-0",
  episode: { observedAt: AT, resetAt: AT, evidence: "limit", last: true },
  nudge: { at: AT, delivery: "sent", detail: "go on" },
  drifting: "late",
  waiting: "long",
  workEvidence,
  world: worldState,
};

const queued: Reported<LineQueued> = {
  source: "held",
  group: "held",
  stage: "pickup",
  repo: REPO,
  target: "#3",
  pr: null,
  item: "#3",
  url: ISSUE,
  title: "Fix the cart",
  links,
  why: "it waits",
  stale: false,
  assignedBy: "mia",
  hold: { leader: 6, area: "api", since: AT },
  pickupHold: { by: "mia", at: AT },
  launch: { outcome: "waits", detail: "no slot", waitsOn: "person" },
  overlap: {
    relation: "waits on overlap",
    item: "#3",
    on: [{ kind: "pull request", ref: "#8", state: "open", url: PULL }],
    count: 1,
    text: "waits on #8",
  },
  footprint: "unknown",
  world: worldState,
} as unknown as Reported<LineQueued>;

const priority = { value: "high", readAt: AT } as const;
const areas = [{ key: "api", highRisk: true }];
const gaps = [{ field: "areas", reason: "its files were not read" }];

const ready: Reported<LineReady> = {
  repo: REPO,
  pr: 7,
  url: PULL,
  title: "Fix the cart",
  links,
  head: "h7",
  place: "ready",
  route: "drive",
  held: false,
  lane: "merge-now",
  says: "ready to merge",
  act: "merge",
  waitingFor: "checks",
  command: "gh pr merge 7",
  withheld: "the merge method",
  requested: ["mia"],
  failing: ["ci / test"],
  failingOmitted: 0,
  conditions: [{ name: "checks", met: true, fact: "all passed" }],
  unblocks: [8],
  evidence: {
    priority,
    releases: [{ item: "#3", title: "Next step", url: ISSUE }],
    highRiskLines: 4,
    changedLines: 9,
    changedFiles: 2,
    areas,
    recheck: [{ pr: 8, sharedFiles: 1 }],
    base: { branch: "main", head: "b1" },
    head: "h7",
    readyAt: AT,
    gaps,
  },
  mergeEvidence,
  workEvidence,
  since: AT,
  world: worldState,
};

const work: Reported<LineWork> = {
  repo: REPO,
  pr: null,
  item: "#3",
  observedAt: AT,
  priority,
  head: "h7",
  base: "h7",
  areas,
  diff: { files: 1, additions: 2, deletions: 3 },
  rounds: [
    {
      round: 1,
      head: "h7",
      at: AT,
      newComments: null,
      unresolved: 1,
      buildFailed: false,
      conflict: false,
      gaps: [{ field: "newComments", reason: "not read" }],
    },
  ],
  roundsOmitted: 0,
  intervals: [{ kind: "active", from: AT, to: AT }],
  intervalsOmitted: false,
  gaps,
  world: worldState,
};

const settled: Reported<LineSettled> = {
  repo: REPO,
  targets: ["#3"],
  cause: "parked",
  act: "Decide",
  title: "Fix the cart",
  url: ISSUE,
  question: "Keep it?",
  at: AT,
  outcome: "left",
  by: "person",
  who: "mia",
  via: "a comment",
  option: "Keep",
  recommended: true,
  how: "it was kept",
  answer: `${ISSUE}#issuecomment-1`,
  occurrence: `${ISSUE}#issuecomment-1 ${AT}`,
  questions: [question],
};

const carried: Reported<LineCarried> = {
  repo: REPO,
  target: "#3",
  pr: 7,
  url: PULL,
  drive: "driving",
  why: "its drive is live",
};

const park: Full<LinePark> = {
  repo: REPO,
  pr: 7,
  key: "thread-1",
  kind: "thread",
  digest: "d-1",
  parkedAt: AT,
  class: "scope",
  answers,
};

const hold: Reported<LineAnsweredHold> = {
  repo: REPO,
  target: "#3",
  why: "hidden",
  need: need as Full<LineNeed>,
  heldBy: { author: "mia", at: AT, note: "later" },
};

const repo: Omit<Reported<LineRepo>, "icon"> = {
  slug: REPO,
  workOmitted: 1,
  lastSlug: REPO,
  path: "/repos/alpha",
  stages: ["drive"],
  prioritiesStartPolicy: {
    unallocated: "start",
    holdOtherBugs: false,
    objectiveBugs: false,
    sources: { unallocated: "a", holdOtherBugs: "b", objectiveBugs: "c" },
  },
  tracker: { adapter: "github", repository: REPO },
  refused: "no credential",
  refusal: { step: "open", failure: { class: "auth" } },
  failedReads: [
    {
      record: "runtime",
      source: "orca",
      detail: "exit 1",
      shadow: true,
      pr: 7,
    },
  ],
  waitingUnread: ["PR #7"],
  notes: ["no pickups"],
  shadowMerges: [{ detail: "would merge", pr: 7 }],
  mergeRefusals: [{ detail: "refused", pr: 7 }],
  boardUnread: "not read",
  readyOmitted: 1,
  runId: "run-1",
  readAt: AT,
  unobserved: true,
  triedAt: AT,
  trackerKept: { readAt: AT, runId: "run-0", reason: "no key" },
  worldObservedAt: AT,
} as unknown as Omit<Reported<LineRepo>, "icon">;

const LINE = {
  runId: "run-1",
  startedAt: AT,
  finishedAt: AT,
  plugin: "0.1.0",
  exitStatus: 0,
  repo,
  sessions: [session],
  needs: [need],
  queue: [queued],
  ready: [ready],
  carried: [carried],
  parks: [park],
  settled: [settled],
  answeredHolds: [hold],
  work: [work],
  capacity: { busy: 1, slots: 2 },
};

/** An ended pickup of `#3`. */
const ended: Omit<Reported<EndedRow>, "model" | "by"> &
  Record<string, unknown> = {
  kind: "ended",
  key: "ended 20261209T100000Z-0a1b2c3d",
  at: AT,
  release: "0.1.0",
  repo: REPO,
  stage: "pickup",
  target: "#3",
  record: "20261209T100000Z-0a1b2c3d",
  startedBy: "sweep",
  account: "main",
  model: "opus",
  durationMs: 1200,
  rounds: 1,
  class: "converged",
  reason: "exit 0",
  next: { address: "drive@acme/alpha#7" },
  title: "Fix the cart",
  url: ISSUE,
  transcript: "/t.jsonl",
  diagnostic: "/d.json",
  by: "session",
  cause: "tool-failure",
  concluded: "done",
  question: "Keep it?",
  suggested_next: "merge",
} as never;

const event: Reported<EventRow> = {
  kind: "event",
  key: "park-answered 1",
  at: AT,
  release: "0.1.0",
  repo: REPO,
  stage: "merge",
  target: "#3",
  event: "park-answered",
  account: "main",
  class: null,
  reason: "answered",
  durationMs: 1,
  read: true,
  title: "Fix the cart",
  url: ISSUE,
  mergeAttempt: { pr: 7, head: "h7", app: "app", audit: "a", label: "l" },
  park: {
    key: "thread-1",
    class: "scope",
    digest: "d-1",
    parkedAt: AT,
    outcome: "answered",
    form: "approve",
    recommended: true,
    note: false,
  },
};

const LEDGER = {
  ledgerVersion: 4,
  generation: 1,
  pr: 7,
  round: 2,
  attempts: 1,
  attemptsHead: "h7",
  phase: "review",
  status: "running",
  updatedAt: AT,
  lastCountedHead: "h7",
  verifiedSha: "h7",
  reviewCarriedFrom: "h6",
  readyMarkedRound: 1,
  parked: [
    {
      key: "thread-1",
      kind: "thread",
      reason: "scope",
      round: 1,
      person: "mia",
      at: AT,
      class: "scope",
      record: "Keep it?",
      digest: "d-1",
      decision: { call: { question: "Keep it?" } },
    },
  ],
  resolvedParks: [
    {
      key: "thread-1",
      kind: "thread",
      reason: "scope",
      class: "scope",
      digest: "d-1",
      parkedAt: AT,
      outcome: "answered",
      answers,
      answeredAt: AT,
      resolvedAt: AT,
      repairStartedAt: AT,
    },
  ],
  roundPaths: [{ round: 1, paths: ["src/a.ts"], severe: false }],
  roundRecords: [
    {
      round: 1,
      head: "h7",
      at: AT,
      newComments: null,
      unresolved: 0,
      buildFailed: false,
      conflict: false,
      gaps: { newComments: "unread" },
      seenComment: 1,
    },
  ],
  driver: { actor: "wt-1", clone: "c", heartbeat: AT, state: "running" },
  held: [{ key: "t", kind: "thread", round: 1, actor: "wt-1", reason: "r" }],
  takeovers: [{ at: AT, fromActor: "wt-0", toActor: "wt-1" }],
  claims: [{ id: 1, clone: "c", generation: 1 }],
  decisions: [{ at: AT, what: "w", record: "r", reverse: "v" }],
  events: [{ at: AT, kind: "stop", cause: "1", tree: "/tree" }],
  narrative: ["it went on"],
  cut: ["the narrative"],
};

/** Every kind of record a host reports, with the key it has. */
const RECORDS: ReadonlyArray<{
  name: string;
  kind: string;
  key: string;
  body: object;
}> = [
  { name: "line", kind: "line", key: "latest", body: LINE },
  { name: "ended row", kind: "outcome", key: ended.key as string, body: ended },
  { name: "event row", kind: "outcome", key: event.key, body: event },
  {
    name: "person's handoff",
    kind: "outcome",
    key: "ended handoff",
    body: { ...ended, next: { person: "repository maintainer", act: "Merge" } },
  },
  {
    name: "no handoff",
    kind: "outcome",
    key: "ended none",
    body: { ...ended, next: { none: "complete" } },
  },
  { name: "ledger", kind: "drive-ledger", key: "7", body: LEDGER },
  {
    name: "pickup",
    kind: "pickup-progress",
    key: '["p-1","#3"]',
    body: {
      id: "p-1",
      item: "#3",
      claimedAt: AT,
      endedAt: AT,
      result: "done",
      openedAt: AT,
      workspace: "tree",
    },
  },
  {
    name: "launch",
    kind: "launch",
    key: "l-1",
    body: {
      id: "l-1",
      action: "pickup",
      pr: null,
      item: "#3",
      createdAt: AT,
      claimedAt: AT,
      endedAt: AT,
      result: "done",
      resultAt: AT,
      openedAt: AT,
      account: "main",
      report: { concluded: "done" },
    },
  },
  {
    name: "comment",
    kind: "correspondence",
    key: "[7,1]",
    body: {
      pr: 7,
      id: 1,
      body: "Looks good",
      author: "mia",
      association: "MEMBER",
      createdAt: AT,
      updatedAt: AT,
      url: `${PULL}#issuecomment-1`,
    },
  },
  {
    name: "receipt",
    kind: "receipt",
    key: "run-1",
    body: { runId: "run-1", startedAt: AT, repo: { slug: REPO, path: "/p" } },
  },
];

const ANSWER = [".author", ".choice.option", ".note"];
const DECISION = [
  ".person",
  ".key",
  ".lines[]",
  ".question",
  ".recommendation",
  ".options[].details[].label",
  ".options[].details[].text",
  ".options[].name",
  ".options[].changes",
  ".options[].costs",
  ".steps[]",
  ".acted.option",
  ".questionRecord.sent.option",
];
/** The people of a question's answer, whoever framed it. */
const PEOPLE = [
  ".person",
  ".acted.author",
  ".questionRecord.sent.actor",
  ".questionRecord.evidence[].label",
  ...ANSWER.map((field) => `.answers[]${field}`),
];
const under = (path: string, fields: readonly string[]) =>
  fields.map((field) => path + field);
const WORLD_POSTED = [
  ".world.state",
  ".world.labels[]",
  ".world.failingChecks[]",
  ".world.pendingChecks[]",
  ".world.reviews[].author",
  ".world.assignees[]",
];
const NEED = (path: string) => [
  `${path}.title`,
  ...under(path, WORLD_POSTED),
  ...under(`${path}.decisions[0]`, [...DECISION, ...PEOPLE]),
  ...under(`${path}.decisions[1]`, PEOPLE),
];

/** The fields whose text is on the forge or the tracker already, by record. */
const POSTED: Readonly<Record<string, readonly string[]>> = {
  line: [
    ...NEED(".needs[]"),
    ".sessions[].title",
    ...under(".sessions[]", WORLD_POSTED),
    ".queue[].title",
    ".queue[].assignedBy",
    ".queue[].pickupHold.by",
    ...under(".queue[]", WORLD_POSTED),
    ...under(".ready[]", [
      ".title",
      ".says",
      ".waitingFor",
      ".requested[]",
      ".failing[]",
      ".evidence.releases[].title",
      ".evidence.base.branch",
      ...WORLD_POSTED,
    ]),
    ...under(".work[]", WORLD_POSTED),
    ".parks[].key",
    ...under(".parks[].answers[]", ANSWER),
    ".settled[].title",
    ".settled[].who",
    ".settled[].questions[].sent.actor",
    ".settled[].questions[].evidence[].label",
    ...NEED(".answeredHolds[].need"),
    ".answeredHolds[].heldBy.author",
    ".answeredHolds[].heldBy.note",
  ],
  "ended row": [".title"],
  "event row": [".title", ".park.key"],
  "person's handoff": [".title"],
  "no handoff": [".title"],
  ledger: [
    ...under(".parked[]", [".key", ".reason", ".person", ".record"]),
    ...under(".resolvedParks[]", [
      ".key",
      ".reason",
      ...under(".answers[]", ANSWER),
    ]),
    ".roundPaths[].paths[]",
  ],
  pickup: [],
  launch: [],
  comment: [".body", ".author"],
  receipt: [],
};

type Leaf = ReadonlyArray<string | number>;

/** The path of every string in `value`. */
function leaves(value: unknown, at: Leaf = []): Leaf[] {
  if (typeof value === "string") return [at];
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, held]) =>
    leaves(held, [...at, Array.isArray(value) ? Number(key) : key]),
  );
}

/** `value` with the string at `leaf` replaced by the marker. */
function marked(value: unknown, [step, ...rest]: Leaf): unknown {
  if (step === undefined) return MARKER;
  const copy: Record<string | number, unknown> = Array.isArray(value)
    ? (Object.assign([], value) as never)
    : { ...(value as object) };
  copy[step] = marked(copy[step], rest);
  return copy;
}

/** `value` with a field no release knows in every object it holds. */
function extended(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(extended);
  if (typeof value !== "object" || value === null) return value;
  return {
    ...Object.fromEntries(
      Object.entries(value).map(([key, held]) => [key, extended(held)]),
    ),
    addedLater: MARKER,
  };
}

/** A leaf's name in `POSTED`: an index is named only among a need's decisions, whose two differ. */
const named = (leaf: Leaf): string =>
  leaf
    .map((step, i) =>
      typeof step === "string"
        ? `.${step}`
        : leaf[i - 1] === "decisions"
          ? `[${step}]`
          : "[]",
    )
    .join("");

let hub: FeedHub;
let revision = 0;
beforeAll(async () => {
  hub = await feedHub(NOW, [
    { host: HOST, name: "alpha-host", repositories: [REPO] },
  ]);
});
afterAll(() => hub.close());

/** Every text a guest can ask the feed for once the host has reported `body`, and what the owner reads of it. */
async function answersFor(kind: string, key: string, body: unknown) {
  const before = revision++;
  await hub.report(HOST, [
    {
      repository: REPO,
      kind,
      key,
      generation: 0,
      revision,
      body: body as object,
    },
  ]);
  const since = btoa(
    JSON.stringify({
      v: 1,
      foldVersion: FOLD_VERSION,
      hosts: { [HOST]: { incarnation: "inc-1", revision: before } },
    }),
  ).replaceAll("=", "");
  // `changes` first: it folds the new report into the projection `snapshot` answers from.
  const reads: ReadonlyArray<[string, object]> = [
    ["changes", { since }],
    ["snapshot", {}],
    ["hello", {}],
    ["log.rows", { fromMs: 0, toMs: NOW + 60_000 }],
    ["thread.get", { repo: REPO, pr: 7, item: "#3" }],
    ["receipt.get", { run: "run-1" }],
  ];
  const guest: string[] = [];
  for (const [op, params] of reads)
    guest.push((await hub.feed("guest", op, params)).text);
  return {
    guest: guest.join("\n"),
    owner: (await hub.feed("owner", "changes", { since })).text,
  };
}

const leaks = (text: string): boolean =>
  /priv-|priv@|acme\/secret|\/home\//.test(text);

describe("a private marker in a reported record", () => {
  test.each(RECORDS)(
    "reaches a viewer of the repository from no field of the $name but the posted ones",
    async ({ name, kind, key, body }) => {
      const reached = new Set<string>();
      for (const leaf of leaves(body)) {
        const { guest, owner } = await answersFor(
          kind,
          key,
          marked(body, leaf),
        );
        // The marker is in the record, as the fleet's viewer sees.
        expect(owner).toContain("priv-account");
        if (leaks(guest)) reached.add(named(leaf));
      }
      // Put the record back, for the kinds that follow.
      const { guest } = await answersFor(kind, key, body);
      expect(leaks(guest)).toBe(false);
      expect([...reached].sort()).toEqual([...new Set(POSTED[name])].sort());
    },
    60_000,
  );

  test.each(RECORDS)(
    "reaches nobody from a field of the $name that this release does not know",
    async ({ kind, key, body }) => {
      const { guest, owner } = await answersFor(kind, key, extended(body));
      expect(owner).toContain("priv-account");
      expect(leaks(guest)).toBe(false);
    },
  );

  test("reaches nobody from an outcome's stored key", async () => {
    const { guest } = await answersFor("outcome", MARKER, ended);
    expect(guest).toContain("converged");
    expect(leaks(guest)).toBe(false);
  });
});
