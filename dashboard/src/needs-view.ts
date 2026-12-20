/**
 * What needs a person, and the answer to whether anything does, as pure functions
 * of the line. Only what a record holds is stated.
 */
import type {
  LineDecision,
  LineLinks,
  LineNeed,
  LineReady,
  NeedCause,
  LineOption,
  LineSession,
  LineSnapshot,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";
import {
  ACT_WORDS,
  type Act,
} from "../../plugin/skills/drive-pr/scripts/lib/merge-ready.ts";
import {
  actOfLineNeed,
  NEED_ACTS,
  type NeedAct,
} from "../../plugin/shared/acts.ts";
import { uniqueLogins } from "../../plugin/shared/forge-logins.ts";
import {
  keptTrackerRepos,
  refusedRepos,
} from "../../plugin/dispatch/lib/line-unread.ts";
import { answerStateWords } from "../../plugin/shared/decision-card.ts";
import { ago, clock, plural } from "./format.ts";
import type { EveryoneAnswerState } from "./icons.ts";
import { type DecisionRow, decisionRows } from "./picking.ts";
import { noLinkText } from "./links.ts";
import { itemWords, trackerOf, type Tracker } from "./tracker-name.ts";
import { type SendTarget, sendTargetOf } from "./send-target.ts";
import {
  questionGroupId,
  questionGroups,
} from "../../plugin/shared/question-group.ts";
import {
  groupedNeedView,
  type QuestionGroupView,
} from "./question-group-view.ts";
import { ROLES, type Role } from "./status.ts";
import {
  type Clock,
  type EvidenceRow,
  isStuck,
  sessionKind,
  type SlotView,
  slotView,
  wallIsUp,
} from "./view.ts";

// ---------- what needs a person ----------

export interface NeedView {
  rowKey: string;
  /** What the person does about it, which the card opens with. */
  act: NeedAct;
  /** The option the record recommends, with what it changes and costs; `null` when the record names none. */
  recommended: LineOption | null;
  /** The record's other options, for the fold. */
  otherOptions: LineOption[];
  /** The steps for a person, as a checklist in the fold. */
  steps: string[];
  /** What the answers that keep a decision waiting say, one line per decision that has any, with the state they leave it in. */
  acted: Array<{
    key: string;
    option: string;
    author: string;
    outcome: "done" | "refused" | "held" | null;
    detail: string | null;
  }>;
  answerNotes: Array<{ state: EveryoneAnswerState; text: string }>;
  /** Who it waits on, as the parks name them; empty when no record names anyone. */
  people: string[];
  target: string;
  /** The target's title as the line holds it; `null` when no read gave one. */
  title: string | null;
  repo: string;
  stage: string;
  age: string;
  role: Role;
  /** The cause the line recorded, which the meta line draws beside its words. */
  cause: NeedCause;
  recorded: string;
  classNote: string;
  question: string | null;
  /** What the run the need is about concluded, from its closing report, beside the question as context; `null` without one. */
  concluded: string | null;
  recommendation: string | null;
  /** The whole decision as Markdown; `null` when the record holds none. */
  decision: string | null;
  url: string | null;
  noLink: string | null;
  /** The work the line links it to; absent when the line does not say. */
  links?: LineLinks;
  /** The host that reported this need (present on hub-sourced views). */
  host?: string;
  /** The decision keys a person answers, each with a line `answer <key>: …`. */
  answerKeys: string[];
  /** One row per decision, oldest first, each picked on its own. */
  rows: DecisionRow[];
  /** Where the card's Send posts its answers, or why it has none (`send-target.ts`). */
  send: { to: SendTarget } | { absent: string };
  /** What Copy key takes when there is no link. */
  keyText: string | null;
  foldLabel: string;
  evidence: EvidenceRow[];
  /** The board placement for the same pull request, when it adds a distinct person action. */
  board?: ReadyNeedView;
  /** For the one card of a question group: every target it covers (`question-group-view.ts`); absent on a need's own card. */
  group?: QuestionGroupView;
}

/** The act a need asks for, as `jig ask` names it. */
const needAct: (n: LineNeed) => NeedAct = actOfLineNeed;

/** Who a need waits on: every person its parks name. */
function needPeople(n: LineNeed): string[] {
  return uniqueLogins(
    n.decisions.flatMap((d) => (d.person === undefined ? [] : [d.person])),
  );
}

function recordedWord(n: LineNeed, tracker: Tracker): string {
  if (n.cause === "stopped-unknown")
    return "repeated no-cause stops (needs a person)";
  if (n.cause === "parked") return "parked for a person";
  if (n.cause === "assigner-cannot-write") return "assigner cannot write";
  if (n.cause === "epic-plan") return "epic plan cannot place its children";
  if (n.cause === "tracker-unreachable")
    return `${itemWords(tracker).name ?? "issues"} unreachable`;
  return causeWords[n.cause] ?? n.cause;
}

const causeWords: Partial<Record<LineNeed["cause"], string>> = {
  "epic-acceptance-needed": "acceptance review needed",
  "epic-acceptance-ready": "epic accepted",
  "epic-acceptance-followups": "epic accepted with follow-ups",
  "epic-acceptance-rejected": "epic acceptance rejected",
  "account-sign-in": "sign-in refused",
  "account-credential-command": "credential command failed",
  "account-startup": "repeated startup failures",
  "account-credit": "credit spent",
  "shared-account-quota": "shared account quota (urgent)",
};

/** What a work item's card with no link says. */
function noLinkOf(n: LineNeed, tracker: Tracker): string | null {
  if (
    n.url !== null ||
    n.repo === "host" ||
    n.cause === "state-storage" ||
    n.cause === "no-allowed-provider" ||
    n.cause === "tracker-unreachable"
  )
    return null;
  return noLinkText(n.repo, n.target, tracker);
}

/** Each decision's waiting answers in words, named by its key when the need has several. */
function answerNotes(decisions: LineDecision[]): NeedView["answerNotes"] {
  return decisions.flatMap((d) => {
    const prefix = decisions.length > 1 ? `${d.key}: ` : "";
    const notes: NeedView["answerNotes"] = [];
    const said = answerStateWords(d.answerState, d.answers ?? []);
    if (said !== null)
      notes.push({
        state: d.answerState ?? "from the line",
        text: `${prefix}${said}`,
      });
    if (d.unread !== undefined)
      notes.push({
        state: "waiting",
        text: `${prefix}Answers not read, so it still waits: ${d.unread}`,
      });
    return notes;
  });
}

function decisionText(decisions: LineDecision[]): string | null {
  const texts = decisions
    .filter((d) => d.lines.length > 0)
    .map((d) => d.lines.join("\n"));
  return texts.length === 0 ? null : texts.join("\n\n");
}

function needEvidence(
  n: LineNeed,
  questionShown: boolean,
  timeZone: string,
): EvidenceRow[] {
  const rows: EvidenceRow[] = [
    ...(n.title === null ? [] : [{ k: "title", v: n.title }]),
    { k: "since", v: clock(Date.parse(n.since), timeZone) },
    ...(n.url === null ? [] : [{ k: "link", v: n.url, copy: n.url }]),
    ...n.decisions.map((d) => ({ k: d.kind, v: d.key, copy: d.key })),
    ...(questionShown ? [{ k: "reason", v: n.reason, copy: n.reason }] : []),
  ];
  if (n.notified !== null) {
    const to =
      n.notified.workspace === null ? "" : `, to ${n.notified.workspace}`;
    rows.push({
      k: "notified",
      v:
        n.notified.at === null
          ? n.notified.detail === undefined
            ? n.notified.outcome
            : `${n.notified.outcome}: ${n.notified.detail}`
          : `${clock(Date.parse(n.notified.at), timeZone)}${to}${n.notified.detail === undefined ? "" : `; now ${n.notified.outcome}: ${n.notified.detail}`}`,
    });
  }
  if (n.stuckRecord != null) {
    const clear = `jig dispatch clear ${n.stuckRecord}`;
    rows.push({
      k: "to release",
      v: "a person checks for a session it started, then runs jig dispatch clear",
    });
    rows.push({ k: "clear", v: clear, copy: clear });
  }
  n.workspaces.forEach((path, i) => {
    rows.push({ k: `workspace ${i + 1}`, v: path, copy: path });
  });
  return rows;
}

/** The card's note on the decision it leads with: its class, when named, and its kind. */
function classNoteOf(first: LineDecision | undefined): string {
  if (first === undefined) return "";
  const named = first.decisionClass ?? null;
  return `${named === null ? "" : `, class ${named}`}, ${first.kind}`;
}

/** The recommendation in words; a record whose recommended option reads in full shows that option instead. */
function recommendationLine(
  first: LineDecision | undefined,
  recommended: NeedView["recommended"],
): string | null {
  const recommendation = first?.recommendation ?? null;
  return recommendation === null || recommended !== null
    ? null
    : `Recommended: ${recommendation}`;
}

/** The destination the station's reader names, checked against its link. */
function sendFor(n: LineNeed, rows: DecisionRow[]): NeedView["send"] {
  if (
    n.repo === "host" &&
    (n.cause === "account-credential-command" ||
      n.cause === "account-sign-in") &&
    n.decisions.length > 0
  )
    return {
      absent:
        "Use the account command shown on this card from the dispatcher host.",
    };
  const answer = n.decisions[0]?.answer;
  return sendTargetOf({
    repo: n.repo,
    pr: n.pr,
    url: n.url,
    target: n.target,
    parked: n.cause === "parked" && rows.length > 0,
    ...(answer === undefined
      ? {}
      : {
          answerOn: answer.on,
          ...(answer.repository === undefined
            ? {}
            : { answerRepository: answer.repository }),
        }),
  });
}

/** One need as its row shows it. */
export function needView(
  n: LineNeed,
  clockNow: Clock,
  tracker?: Tracker,
  board?: ReadyNeedView,
): NeedView {
  const first = n.decisions[0];
  // A park's question is its first decision's; a follow-up's is the line it stopped on.
  const question = first?.question ?? n.question ?? null;
  const decision = decisionText(n.decisions);
  // The card leads with the oldest decision's options; the steps of every open decision go in its fold.
  const options = first?.options ?? [];
  const recommended = options.find((o) => o.recommended) ?? null;
  const rows = n.stage === "epic-accept" ? [] : decisionRows(n.decisions);
  const host = n.hostName ?? n.host;
  return {
    rowKey: host
      ? `${host} ${n.repo} ${n.target} ${n.cause}`
      : `${n.repo} ${n.target} ${n.cause}`,
    act: needAct(n),
    recommended,
    otherOptions: options.filter((o) => o !== recommended),
    steps: [...new Set(n.decisions.flatMap((d) => d.steps ?? []))],
    answerNotes: answerNotes(n.decisions),
    acted: n.decisions.flatMap((d) =>
      d.acted == null ? [] : [{ key: d.key, ...d.acted }],
    ),
    people: needPeople(n),
    target: n.target,
    title: n.title,
    repo: n.repo,
    stage: n.stage,
    age: ago(Date.parse(n.since), clockNow.nowMs),
    role: ROLES.needs,
    cause: n.cause,
    recorded: recordedWord(n, tracker),
    classNote: classNoteOf(first),
    question: question ?? n.reason,
    concluded: n.concluded ?? null,
    recommendation: recommendationLine(first, recommended),
    decision,
    url: n.url,
    noLink: noLinkOf(n, tracker),
    ...(n.links === undefined ? {} : { links: n.links }),
    ...(host === undefined ? {} : { host }),
    answerKeys: [...new Set(n.decisions.map((d) => d.key))],
    rows,
    send: sendFor(n, rows),
    keyText: n.url === null ? n.target : null,
    foldLabel: decision === null ? "Details" : "The whole decision",
    evidence: needEvidence(n, question !== null, clockNow.timeZone),
    ...(board === undefined ? {} : { board }),
  };
}

function byAge(a: LineNeed, b: LineNeed): number {
  return Date.parse(a.since) - Date.parse(b.since);
}

/** The needs in the order the page lists them: by act, in the acts' order, oldest first in each. */
export function orderedNeeds(needs: LineNeed[]): LineNeed[] {
  return NEED_ACTS.flatMap((act) =>
    needs.filter((n) => needAct(n) === act).sort(byAge),
  );
}

/** Everyone the needs wait on, for the filter, in the order first seen. */
export function needPeopleOf(line: LineSnapshot | null): string[] {
  return line === null ? [] : uniqueLogins(line.needs.flatMap(needPeople));
}

/** Whether a need waits on `person` (`null`: on anyone). */
function waitsOn(n: LineNeed, person: string | null): boolean {
  return (
    person === null ||
    needPeople(n).some((p) => p.toLowerCase() === person.toLowerCase())
  );
}

/** The sessions under "Not moving": a stuck launch record already listed as a need is not listed again. */
function notMoving(line: LineSnapshot, nowMs: number): LineSession[] {
  const listed = new Set(
    line.needs.flatMap((n) => (n.stuckRecord == null ? [] : [n.stuckRecord])),
  );
  return line.sessions.filter(
    (s) => isStuck(sessionKind(s, nowMs)) && !listed.has(s.record),
  );
}

export interface ReadyNeedView {
  rowKey: string;
  /** What the person does about it, which groups the card in Needs you. */
  act: NeedAct;
  /** The board's specific person act in words; `null` when absent. */
  boardAct: string | null;
  target: string;
  title: string;
  repo: string;
  url: string;
  age: string;
  role: Role;
  says: string;
  command: string;
  failing: string[];
  failingOmitted: number;
  conditions: LineReady["conditions"];
  unblocks: number[];
  /** The work the line links it to; absent when the line does not say. */
  links?: LineLinks;
  host?: string;
}

/** How each board person-act groups under Needs you's closed acts (design/dispatch-board.md § What each card waits on). */
const READY_ACT_GROUP: Record<Act, NeedAct> = {
  merge: "Merge",
  approve: "Authorize",
  "request-review": "Authorize",
  "update-branch": "Do",
  answer: "Reply",
  "re-arm": "Investigate",
  "re-run-check": "Do",
  "mark-ready": "Do",
  "remove-label": "Do",
  "open-pr": "Do",
};

function readyNeedAct(r: LineReady): NeedAct {
  return r.act === null ? "Investigate" : READY_ACT_GROUP[r.act];
}

function readySince(r: LineReady, fallback: string): string {
  return Number.isFinite(Date.parse(r.since)) ? r.since : fallback;
}

/** Converged pull requests the board read placed in Needs you, skipping any PR that already has a need on the line. */
function readyNeeds(line: LineSnapshot): LineReady[] {
  return (line.ready ?? []).filter(
    (r) =>
      r.place === "needs-you" &&
      r.lane === null &&
      !line.needs.some((n) => n.repo === r.repo && n.pr === r.pr),
  );
}

/** One converged pull request placed in Needs you by the board read, as its card shows it. */
function readyNeedView(
  r: LineReady,
  line: LineSnapshot,
  clockNow: Clock,
): ReadyNeedView {
  const since = readySince(r, line.finishedAt);
  const host = r.hostName ?? r.host;
  return {
    rowKey: host
      ? `${host} ${r.repo} ${r.pr} ${r.head}`
      : `${r.repo} ${r.pr} ${r.head}`,
    act: readyNeedAct(r),
    boardAct: r.act === null ? null : ACT_WORDS[r.act],
    target: `PR #${r.pr}`,
    title: r.title,
    repo: r.repo,
    url: r.url,
    age: ago(Date.parse(since), clockNow.nowMs),
    role: ROLES.needs,
    says: r.says,
    command: `jig ask drive@${r.repo}#${r.pr}`,
    failing: r.failing,
    failingOmitted: r.failingOmitted,
    conditions: r.conditions,
    unblocks: r.unblocks,
    ...(r.links === undefined ? {} : { links: r.links }),
    ...(host === undefined ? {} : { host }),
  };
}

export type NeedRow =
  | { type: "head"; head: string }
  | { type: "need"; need: NeedView; since: string }
  | { type: "ready"; ready: ReadyNeedView; since: string }
  | { type: "stuck"; slot: SlotView; since: string };

/** A need's card, or the one card of a question group of two or more, where its oldest need would be. */
function needCardOf(
  first: LineNeed,
  more: LineNeed[],
  line: LineSnapshot,
  clockNow: Clock,
): NeedView {
  const viewed = (n: LineNeed) => ({
    need: n,
    view: needView(
      n,
      clockNow,
      trackerOf(line, n.repo),
      (() => {
        const ready = (line.ready ?? []).find(
          (r) =>
            r.repo === n.repo &&
            r.pr === n.pr &&
            r.place === "needs-you" &&
            r.lane === null,
        );
        return ready === undefined
          ? undefined
          : readyNeedView(ready, line, clockNow);
      })(),
    ),
  });
  const lead = viewed(first);
  const id = questionGroupId(first);
  return more.length === 0 || id === null
    ? lead.view
    : groupedNeedView(lead, more.map(viewed), id);
}

type CardNeedRow = Extract<NeedRow, { type: "need" | "ready" }>;

/** The cards under one action heading, oldest first across line and board records. */
function actRows(
  act: NeedAct,
  needs: LineNeed[],
  board: LineReady[],
  line: LineSnapshot,
  clockNow: Clock,
): CardNeedRow[] {
  const rows: CardNeedRow[] = [];
  for (const [first, ...more] of questionGroups(
    needs.filter((n) => needAct(n) === act),
  )) {
    if (first !== undefined)
      rows.push({
        type: "need",
        need: needCardOf(first, more, line, clockNow),
        since: first.since,
      });
  }
  for (const ready of board.filter((r) => readyNeedAct(r) === act))
    rows.push({
      type: "ready",
      ready: readyNeedView(ready, line, clockNow),
      since: readySince(ready, line.finishedAt),
    });
  return rows.sort((a, b) => Date.parse(a.since) - Date.parse(b.since));
}

/** The sessions not moving, below all action groups. */
function stuckRows(line: LineSnapshot, clockNow: Clock): NeedRow[] {
  const stuck = notMoving(line, clockNow.nowMs).sort(
    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
  );
  return stuck.length === 0
    ? []
    : [
        { type: "head", head: "Not moving" },
        ...stuck.map((slot) => ({
          type: "stuck" as const,
          slot: slotView(slot, clockNow, line),
          since: slot.createdAt,
        })),
      ];
}

/**
 * The rows of Needs you: one group per act, in the acts' order, then the
 * sessions not moving. Needs whose decisions are identical apart from their
 * own target are one card (`shared/question-group.ts`). Converged pull
 * requests the board read placed in Needs you join their mapped act group,
 * oldest first. Filtered to one person, only the needs that wait on them
 * stay; board cards and sessions not moving name nobody, so they go too.
 */
export function needRows(
  line: LineSnapshot,
  clockNow: Clock,
  person: string | null = null,
): NeedRow[] {
  const rows: NeedRow[] = [];
  const needs = orderedNeeds(line.needs).filter((n) => waitsOn(n, person));
  const board = person === null ? readyNeeds(line) : [];
  for (const act of NEED_ACTS) {
    const cards = actRows(act, needs, board, line, clockNow);
    if (cards.length === 0) continue;
    rows.push({ type: "head", head: act });
    rows.push(...cards);
  }
  return person === null ? [...rows, ...stuckRows(line, clockNow)] : rows;
}

/** Counts records needing a person without formatting evidence that belongs inside a panel. */
export function needCount(line: LineSnapshot | null, nowMs: number): number {
  return line === null
    ? 0
    : line.needs.length +
        readyNeeds(line).length +
        notMoving(line, nowMs).length;
}

/** Whether What needs you exists on this page, which decides the page's shape. */
export function hasNeedRows(line: LineSnapshot | null, nowMs: number): boolean {
  return (
    line !== null &&
    (line.needs.length > 0 ||
      readyNeeds(line).length > 0 ||
      (line.answeredHolds?.length ?? 0) > 0 ||
      (line.settled?.length ?? 0) > 0 ||
      notMoving(line, nowMs).length > 0)
  );
}

// ---------- the answer ----------

export interface AnswerView {
  title: string;
  sub: string;
  loud: boolean;
}

/** The first question, stated: does anything need a person? */
export function answerBand(
  line: LineSnapshot | null,
  clockNow: Clock,
  logHasRows: boolean,
  pastTense: boolean,
): AnswerView {
  if (line === null) return noTickAnswer(logHasRows);
  const { nowMs, timeZone } = clockNow;
  const kinds = line.sessions.map((s) => sessionKind(s, nowMs));
  const moving = kinds.filter(
    (k) => k === "working" || k === "takeover",
  ).length;
  const stuck = notMoving(line, nowMs).length;
  const all = answerEntries(line);
  const first = all[0];
  const tickClock = clock(Date.parse(line.startedAt), timeZone);
  const unread = unreadText(line, timeZone);
  const boardLimit = boardLimitText(line);
  if (first !== undefined)
    return openNeedsAnswer({
      line,
      all,
      first,
      nowMs,
      moving,
      stuck,
      tickClock,
      pastTense,
      unread,
      boardLimit,
    });
  return quietBand(line, nowMs, {
    moving,
    stuck,
    tickClock,
    pastTense,
    unread,
    boardLimit,
  });
}

function noTickAnswer(logHasRows: boolean): AnswerView {
  return {
    title: "No tick has run on this host.",
    sub: logHasRows
      ? "The timer writes the first receipt at its first tick."
      : "No receipts, no log rows. The timer writes the first receipt at its first tick.",
    loud: false,
  };
}

type AnswerEntry =
  | { kind: "need"; need: LineNeed; sinceMs: number }
  | { kind: "ready"; ready: LineReady; sinceMs: number };

/** Person actions from records and board placements, ordered within each act. */
function answerEntries(line: LineSnapshot): AnswerEntry[] {
  const board = readyNeeds(line);
  return NEED_ACTS.flatMap((act) => {
    const entries: AnswerEntry[] = [
      ...line.needs
        .filter((need) => needAct(need) === act)
        .map((need) => ({
          kind: "need" as const,
          need,
          sinceMs: Date.parse(need.since),
        })),
      ...board
        .filter((ready) => readyNeedAct(ready) === act)
        .map((ready) => ({
          kind: "ready" as const,
          ready,
          sinceMs: Date.parse(readySince(ready, line.finishedAt)),
        })),
    ];
    return entries.sort((a, b) => a.sinceMs - b.sinceMs);
  });
}

function openNeedsAnswer({
  line,
  all,
  first,
  nowMs,
  moving,
  stuck,
  tickClock,
  pastTense,
  unread,
  boardLimit,
}: {
  line: LineSnapshot;
  all: AnswerEntry[];
  first: AnswerEntry;
  nowMs: number;
  moving: number;
  stuck: number;
  tickClock: string;
  pastTense: boolean;
  unread: string | null;
  boardLimit: string | null;
}): AnswerView {
  const oldest = Math.min(...all.map((entry) => entry.sinceMs));
  const stuckText = stuck > 0 ? `${plural(stuck, "session")} not moving. ` : "";
  const firstText =
    first.kind === "need"
      ? `${first.need.target}, ${recordedWord(first.need, trackerOf(line, first.need.repo))}`
      : `PR #${first.ready.pr}, ${first.ready.act === null ? "converged, needs a person" : `converged, ${ACT_WORDS[first.ready.act]}`}`;
  return {
    title: pastTense
      ? `${all.length} needed a person at the ${tickClock} tick.`
      : all.length === 1
        ? "1 needs a person."
        : `${all.length} need a person.`,
    sub: `Oldest ${ago(oldest, nowMs)}. ${stuckText}${plural(moving, "session")} working. First: ${firstText}.${unread === null ? "" : ` ${unread}`}${boardLimit === null ? "" : ` ${boardLimit}.`}`,
    loud: true,
  };
}

/**
 * The repositories whose newest read was refused, as `jig ask --waiting`
 * names them, each with the tick its part is from: `1 repository not read:
 * acme/web, as of 15:00.`; `null` when the line read every one.
 */
export function unreadText(
  line: LineSnapshot,
  timeZone: string,
): string | null {
  const unread = refusedRepos(line);
  if (unread.length === 0) return null;
  const full = unread.filter((r) => r.partial !== true);
  const partial = unread.filter((r) => r.partial === true);
  const each = full.map((r) =>
    r.readAt === null
      ? `${r.repo}, never read`
      : `${r.repo}, as of ${clock(Date.parse(r.readAt), timeZone)}`,
  );
  return [
    ...(full.length === 0
      ? []
      : [
          `${plural(full.length, "repository", "repositories")} not read: ${each.join("; ")}.`,
        ]),
    ...partial.map((r) => `${r.repo}: ${r.refused}`),
  ].join(" ");
}

/** Board reads that could hide a person action, in the same words as Merge. */
function boardLimitText(line: LineSnapshot): string | null {
  const limits = line.repos.flatMap((repo) => {
    const slug = repo.slug ?? repo.path;
    return [
      ...(repo.boardUnread == null
        ? []
        : [`${slug} board not read in full: ${repo.boardUnread}`]),
      ...(repo.readyOmitted === undefined || repo.readyOmitted === 0
        ? []
        : [`${slug}: ${repo.readyOmitted} more board cards not shown`]),
    ];
  });
  return limits.length === 0 ? null : limits.join("; ");
}

/** The answer when no need is open: sessions not moving still count, a repository not read is named, and a quiet line says what runs and what waits. */
/** Whether some of the line is unread, limited or kept from an earlier reading, so a quiet answer covers only what was read. */
function partialReading(
  line: LineSnapshot,
  unread: string | null,
  boardLimit: string | null,
): boolean {
  return (
    unread !== null || boardLimit !== null || keptTrackerRepos(line).length > 0
  );
}

function quietBand(
  line: LineSnapshot,
  nowMs: number,
  facts: {
    moving: number;
    stuck: number;
    tickClock: string;
    pastTense: boolean;
    unread: string | null;
    boardLimit: string | null;
  },
): AnswerView {
  const { moving, stuck, tickClock, pastTense, unread, boardLimit } = facts;
  const walled = line.accounts.filter((a) => wallIsUp(a, nowMs)).length;
  const wallText =
    walled > 0 ? `; ${plural(walled, "account")} behind a wall` : "";
  const queueText =
    line.queue.length > 0
      ? `${plural(line.queue.length, "item")} queued`
      : "queue empty";
  const unreadLead = unread === null ? "" : `${unread} `;
  const sub = `${unreadLead}${plural(moving, "session")} working${wallText}; ${queueText}.`;
  if (stuck > 0)
    return {
      title: pastTense
        ? `${plural(stuck, "session")} not moving at the ${tickClock} tick.`
        : `${plural(stuck, "session")} not moving.`,
      sub,
      loud: true,
    };
  // A repository the line could not read, or whose tracker part it kept from an earlier reading, may hold a need it cannot show, so the answer does not say nothing does.
  if (partialReading(line, unread, boardLimit))
    return {
      title: pastTense
        ? `Nothing needed a person in what the ${tickClock} tick read.`
        : "Nothing needs a person in what was read.",
      sub: `${sub}${boardLimit === null ? "" : ` ${boardLimit}.`}`,
      loud: true,
    };
  return {
    title: pastTense
      ? `Nothing needed a person at the ${tickClock} tick.`
      : "Nothing needs a person.",
    sub,
    loud: false,
  };
}
