/**
 * The board read: one repository's converged pull requests and readiness
 * candidates placed by the Ready predicate
 * (`skills/drive-pr/scripts/lib/merge-ready.ts`) in a lane of Ready to
 * merge, or wherever its reason says (design/dispatch-board.md § Ready,
 * exactly and § The board read). A readiness candidate is a managed pull
 * request, finished by any route, that the listing the tick holds already
 * shows could be ready (`readiness.ts`): it is placed by the facts route,
 * and its placement is the readiness label's verdict. A candidate's card is
 * kept between ticks under its head and the state of its checks, and reused
 * while both are unchanged, except while it waits on the forge or on a
 * review or update the listing does not show.
 *
 * It runs in the tick's observe phase, through the observe pool, as a query
 * of its own (`merge-facts.ts`), apart from the repository's query
 * (`forge-batch.ts`): planning reads nothing it reads, so a board read that
 * fails, runs past its deadline or is skipped for the forge's budget marks
 * the repository's ready list "not read" with the reason and leaves the
 * listing, the ledgers and every launch as they were. Planning runs under the
 * act lock, so the read is not placed after it, where it would hold that
 * lock across forge calls.
 *
 * Every fact is bound to one head: the head the board read gives must be the
 * head the tick's listing gave, read once more where they differ, and a pull
 * request whose heads still differ is not placed. One whose mergeability is
 * still being computed is read once more after `UNKNOWN_WAIT_MS`, within the
 * deadline, so the tick after a merge does not leave the list unread.
 *
 * A converged pull request by a bot `pull_requests.trusted_automation`
 * lists has its commits and files read at its head as well
 * (`trusted-automation-read.ts`), within the same deadline, and kept between
 * ticks, since a head's commits and files never change.
 *
 * Update next holds one pull request per repository: the first behind its
 * base in Ready order; every other one behind its base is in Coming,
 * updated after it.
 */
import { confirmCarriedReview } from "../../skills/drive-pr/scripts/lib/carried-review.ts";
import {
  type FactsRead,
  readMergeFacts,
} from "../../skills/drive-pr/scripts/lib/merge-facts.ts";
import {
  checkPattern,
  type ForgeFacts,
  type Lane,
  type Readiness,
  type ReadyCondition,
  readiness,
  type ReadyRules,
  readyOrder,
  type WaitsOn,
} from "../../skills/drive-pr/scripts/lib/merge-ready.ts";
import { defaultReviewerCheckFor } from "../../skills/drive-pr/scripts/lib/overlay.ts";
import { trustedAutomationOf } from "../../skills/drive-pr/scripts/lib/trusted-automation.ts";
import type { PullDiff } from "../../skills/drive-pr/scripts/lib/pull-diff.ts";
import { isNeed } from "./line.ts";
import {
  automationFor,
  AUTOMATION_CACHE_PREFIX,
} from "../../skills/drive-pr/scripts/lib/trusted-automation-read.ts";
import { pickupReads } from "./pickup-reads.ts";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { isRecord } from "../../shared/guards.ts";
import type { Contention } from "./contention.ts";
import { attempt, type Outcome } from "../../shared/outcome.ts";
import type { TickBudget } from "./tick-reads.ts";
import { readyNotice } from "./notices.ts";
import type { Action, DrivenPr } from "./types.ts";
import { currentMs, isoFromMs } from "../../shared/time.ts";
import { carriesSet, hasCommand, type LabelConfig } from "./labels.ts";
import {
  type KeptReadiness,
  type ListingFacts,
  readinessCandidate,
  settledOf,
} from "./readiness.ts";

/** How long one repository's board read may take. */
export const BOARD_DEADLINE_MS = 30_000;

/** How long to wait before reading a pull request whose mergeability is `UNKNOWN` once more. */
export const UNKNOWN_WAIT_MS = 15_000;

/** Below this share of its limit left, the forge's budget is kept for the drives and the board read is skipped. */
const BUDGET_FLOOR_SHARE = 0.2;

/** One pull request as the board places it. */
export interface BoardCard {
  number: number;
  url: string;
  title: string;
  /** The head the drive verified, or on the facts route the head the facts were read at. */
  head: string;
  place: Readiness["place"];
  /** How it reached its place: its drive converged, or the facts read on it hold with no drive behind them. */
  route: Readiness["route"];
  /** A person's hold label is on it: a fact, never a blocker. */
  held: boolean;
  lane: Lane | null;
  says: string;
  waitsOn: WaitsOn;
  conditions: ReadyCondition[];
  failing: string[];
  requested: string[];
  command: string | null;
  withheld: string | null;
  /** The pull requests that wait behind it in a serialized area. */
  unblocks: number[];
  /** Its base branch's commit the facts were read against; absent when the forge gave none. */
  base?: string;
  /** Its size and changed files, for the line's merge evidence; a receipt leaves it out. Absent when the read lacked it. */
  pullDiff?: PullDiff;
  /** When its drive converged, as its ledger last wrote; on the facts route, when the facts were read. */
  since: string;
  /** Target base branch name from board facts, when read; `null` when absent. */
  baseBranch?: string | null;
  /** Target base commit SHA from board facts, when read; `null` when absent. */
  baseHead?: string | null;
  /** Fresh forge mergeability state (`MERGEABLE`, `CONFLICTING`, `UNKNOWN`) from board facts. */
  mergeable?: string;
  /** In Coming only because this pull request, also behind its base, is in update next: the predicate places it in Ready to merge. */
  queuedBehind?: number;
}

function carriedBoardReview(
  input: BoardInput,
  drive: DrivenPr,
  facts: ForgeFacts,
  rules: ReadyRules,
): Promise<{ reviewCarriedFrom?: string }> {
  if (input.ended?.() === true) return Promise.resolve({});
  return confirmCarriedReview(
    input.checkout,
    input.slug,
    drive.evidence.reviewCarriedFrom,
    facts.head,
    facts.base,
    rules,
  );
}

/** One repository's board read. */
export interface BoardRead {
  /** Whether the read placed its converged pull requests; `false` with `reason` when it did not. */
  ok: boolean;
  reason: string | null;
  cards: BoardCard[];
  /** The pull requests the read could not place this tick, with why. */
  unread: Array<{ number: number; reason: string }>;
  /** The converged pull requests whose place this tick could not tell (not read, or where they were): a notification about one is not settled by its absence. */
  pending: number[];
  ms: number;
  /** What the forge charged for it, in its points, and what it left. */
  cost: number;
  remaining: number | null;
}

/** What a board read is given. */
export interface BoardInput {
  slug: string;
  checkout?: string;
  /** The repository's configuration on its default branch. */
  values: Record<string, unknown>;
  drives: readonly DrivenPr[];
  /** The readiness candidates the listing gives (`readiness.ts`), each with its drive, if any, and the key its card is kept under; none by default. */
  candidates?: readonly Candidate[];
  /** Each open pull request's head as the tick's listing gave it. */
  heads: ReadonlyMap<number, string>;
  /** The pull requests a person's hold label holds. */
  held: ReadonlySet<number>;
  serialized: Pick<Contention, "held">;
  budget: TickBudget;
  /** Whether the tick's bound has ended: an abandoned read then starts no further query. */
  ended?: () => boolean;
}

/** A readiness candidate: an open pull request the facts route may place. */
export interface Candidate {
  number: number;
  url: string;
  title: string;
  drive: DrivenPr | undefined;
  settled: { met: boolean; fact: string };
  /** What its kept card is reused under: its head and the state of its checks, as the listing gave them. */
  key: string;
}

/** What the board keeps of one candidate between ticks. */
export interface KeptCard {
  key: string;
  head: string;
  atMs: number;
  /** The head a read last placed it in Ready to merge at; absent once a read places it anywhere else than Ready to merge or still being read. */
  granted?: string;
  card: BoardCard;
}

/** The last reading the board kept of one pull request: the head and when, and the head it was last placed in Ready to merge at; `null` when none is kept. */
export function keptReadiness(
  slug: string,
  number: number,
  io: Pick<BoardIo, "kept"> = realIo,
): KeptReadiness | null {
  const kept = io.kept?.get(slug, number) ?? null;
  return kept === null ||
    typeof kept.head !== "string" ||
    typeof kept.atMs !== "number"
    ? null
    : {
        head: kept.head,
        atMs: kept.atMs,
        granted: typeof kept.granted === "string" ? kept.granted : null,
      };
}

/** The head the label holds for after a placement: this head in Ready to merge, the earlier one while still being read, none elsewhere. */
function grantedAfter(
  card: BoardCard,
  head: string,
  earlier: KeptCard | null,
): string | undefined {
  if (card.place === "ready") return head;
  if (card.place === "stay") return earlier?.granted;
  return undefined;
}

/** What the board read reads through, which a test replaces. */
export interface BoardIo {
  /** The candidates' kept cards; none are kept without it. */
  kept?: {
    get: (slug: string, number: number) => KeptCard | null;
    set: (slug: string, number: number, value: KeptCard) => void;
    /** Drop the kept cards of pull requests outside `numbers`. */
    prune: (slug: string, numbers: readonly number[]) => void;
  };
  read: (
    slug: string,
    numbers: readonly number[],
    timeoutSec: number,
  ) => Promise<Outcome<FactsRead, "unreadable">>;
  /** A trusted bot's commits and files at its head; `undefined` when the pull request needs none, or where the reader reads none. */
  automation?: (
    slug: string,
    facts: ForgeFacts,
    rules: ReadyRules,
    timeoutSec: number,
    ended?: () => boolean,
  ) => ReturnType<typeof automationFor>;
  /** Drop the kept reads of pull requests outside `numbers`. */
  keepAutomation?: (slug: string, numbers: readonly number[]) => void;
  wait: (ms: number) => Promise<void>;
  now: () => number;
}

/** The prefix of the kept cards' keys in the tick's kept reads. */
const READY_CACHE_PREFIX = "ready-card:";

const realIo: BoardIo = {
  read: (slug, numbers, sec) => readMergeFacts(slug, numbers, sec, false, true),
  kept: {
    get: (slug, number) =>
      pickupReads.get<KeptCard>(`${READY_CACHE_PREFIX}${slug}:${number}`),
    set: (slug, number, value) =>
      pickupReads.set(`${READY_CACHE_PREFIX}${slug}:${number}`, value),
    prune: (slug, numbers) => {
      const prefix = `${READY_CACHE_PREFIX}${slug}:`;
      pickupReads.prune(
        prefix,
        numbers.map((n) => `${prefix}${n}`),
      );
    },
  },
  automation: (slug, facts, rules, timeoutSec, ended) =>
    automationFor(slug, facts, rules, timeoutSec, pickupReads, ended),
  keepAutomation: (slug, numbers) => {
    const prefix = `${AUTOMATION_CACHE_PREFIX}${slug}:`;
    pickupReads.prune(
      prefix,
      numbers.map((n) => `${prefix}${n}`),
    );
  },
  wait: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => currentMs(),
};

/** A nested string setting of the repository's configuration, `null` when absent or empty. */
function setting(
  values: Record<string, unknown>,
  ...path: string[]
): string | null {
  let v: unknown = values;
  for (const key of path) v = isRecord(v) ? v[key] : undefined;
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

/** The repository's Ready rules, from its configuration on the default branch. */
export function rulesOf(values: Record<string, unknown>): ReadyRules {
  const reviewerApp = setting(values, "review", "reviewer_app");
  const ci = isRecord(values.ci) ? values.ci : {};
  const listed = ci.required_checks;
  return {
    requiredChecks: Array.isArray(listed)
      ? listed.filter((n): n is string => typeof n === "string")
      : null,
    reviewerApp,
    reviewerCheck: checkPattern(
      setting(values, "review", "reviewer_check_pattern") ??
        defaultReviewerCheckFor(reviewerApp),
    ),
    ciHoldLabel: setting(values, "ci", "hold_label"),
    trustedAutomation: trustedAutomationOf(values),
  };
}

/** The drives the board places: stopped converged, at the head they verified. */
function convergedDrives(drives: readonly DrivenPr[]): DrivenPr[] {
  return drives.filter(
    (d) => d.class === "done" && d.evidence.exit === DRIVE_EXIT.CONVERGED,
  );
}

/** Why the forge's budget keeps the board read from running; `null` while it runs. */
function budgetFloor(budget: TickBudget): string | null {
  if (!("remaining" in budget)) return null;
  return budget.remaining < budget.limit * BUDGET_FLOOR_SHARE
    ? `the forge budget is kept for the drives (${budget.remaining} of ${budget.limit} left)`
    : null;
}

/** An empty read, with why nothing was placed. */
function notRead(reason: string, pending: number[], ms = 0): BoardRead {
  return {
    ok: false,
    reason,
    cards: [],
    unread: [],
    pending,
    ms,
    cost: 0,
    remaining: null,
  };
}

/** The board read a tick did not start, with why: its converged pull requests pending. */
export function unstartedBoard(
  drives: BoardInput["drives"],
  reason: string,
): BoardRead {
  return notRead(
    reason,
    convergedDrives(drives).map((d) => d.number),
  );
}

/** The candidates the converged drives do not already cover: those whose drive is not converged at the head listed. */
function factsCandidates(
  input: BoardInput,
  converged: DrivenPr[],
): Candidate[] {
  const placed = new Set(converged.map((d) => d.number));
  return (input.candidates ?? []).filter((c) => !placed.has(c.number));
}

/** A kept card reused under an unchanged key: never one that waits on the forge, or on a review or update the listing does not show. */
function reusable(
  kept: KeptCard | null,
  candidate: Candidate,
): KeptCard | null {
  if (kept === null || kept.key !== candidate.key) return null;
  const lane = kept.card.lane;
  if (
    kept.card.place === "stay" ||
    lane === "approve-first" ||
    lane === "update-next"
  )
    return null;
  // A facts-route placement also depends on review decisions, approvals and
  // rules which the listing does not carry. Re-read it rather than retaining
  // a card that could still say Ready after one of those facts changed.
  return null;
}

/** Whether the wait for an uncomputed mergeability was made: not when too little time is left or the tick's bound has ended, before or during it. */
async function waitedForCompute(
  input: BoardInput,
  io: BoardIo,
  left: () => number,
): Promise<boolean> {
  if (left() <= UNKNOWN_WAIT_MS + 1000 || input.ended?.() === true)
    return false;
  await io.wait(UNKNOWN_WAIT_MS);
  return input.ended?.() !== true;
}

/** Read the board's facts, then once more those whose head moved or whose mergeability is not computed yet, within the deadline. */
async function readFacts(
  input: BoardInput,
  numbers: number[],
  io: BoardIo,
  startedMs: number,
  retryUnread: Map<number, string>,
): Promise<Outcome<FactsRead, "unreadable">> {
  const left = () => BOARD_DEADLINE_MS - (io.now() - startedMs);
  const seconds = () => Math.max(1, Math.floor(left() / 1000));
  const read = await io.read(input.slug, numbers, seconds());
  if (!read.ok) return read;
  const first = read.value;
  const again = (f: ForgeFacts | undefined, n: number) =>
    f !== undefined &&
    (f.head !== input.heads.get(n) || f.mergeable === "UNKNOWN");
  const retry = numbers.filter((n) => again(first.pulls.get(n), n));
  if (retry.length === 0) return read;
  const unknown = retry.some(
    (n) => first.pulls.get(n)?.mergeable === "UNKNOWN",
  );
  if (unknown && !(await waitedForCompute(input, io, left))) return read;
  // A second read that fails leaves the first: its moved heads unplaced, its unknown mergeability where it was.
  if (left() <= 0 || input.ended?.() === true) return read;
  const reread = await io.read(input.slug, retry, left() / 1000);
  if (!reread.ok) {
    for (const n of retry)
      retryUnread.set(n, `the board retry failed: ${reread.failure.reason}`);
    return read;
  }
  const second = reread.value;
  for (const [n, f] of second.pulls) first.pulls.set(n, f);
  first.cost += second.cost;
  first.remaining = second.remaining ?? first.remaining;
  return read;
}

/** Read a trusted bot's commits and files within the board's remaining deadline. */
async function boardAutomation(
  io: BoardIo,
  slug: string,
  facts: ForgeFacts,
  rules: ReadyRules,
  startedMs: number,
  ended?: () => boolean,
): Promise<{
  automation?: NonNullable<Awaited<ReturnType<typeof automationFor>>>;
}> {
  const left = BOARD_DEADLINE_MS - (io.now() - startedMs);
  if (left < 1000 || io.automation === undefined) return {};
  const automation = await io.automation(
    slug,
    facts,
    rules,
    Math.floor(left / 1000),
    ended,
  );
  return automation === undefined ? {} : { automation };
}

/** Why a converged pull request cannot be placed this tick; `null` when it can. */
function unreadReason(
  number: number,
  input: BoardInput,
  read: FactsRead,
  retryUnread: ReadonlyMap<number, string>,
): string | null {
  const retryFailure = retryUnread.get(number);
  if (retryFailure !== undefined) return retryFailure;
  const facts = read.pulls.get(number);
  if (facts === undefined) return "the board read did not give it";
  const listed = input.heads.get(number);
  if (facts.head !== listed)
    return `its head moved between the tick's reads (${String(listed).slice(0, 7)}, then ${facts.head.slice(0, 7)})`;
  if (input.ended?.() === true)
    return "the tick's bound ended before its commits and files were read";
  return null;
}

/** A population read that finds no converged pull request: nothing to place, and every kept read retired. */
function emptyRead(slug: string, io: BoardIo): BoardRead {
  io.keepAutomation?.(slug, []);
  return {
    ok: true,
    reason: null,
    cards: [],
    unread: [],
    pending: [],
    ms: 0,
    cost: 0,
    remaining: null,
  };
}

/** A read whose last request ended past the deadline places nothing. */
function pastDeadline(numbers: number[], ms: number): BoardRead {
  return notRead(
    `the board read ran past its ${BOARD_DEADLINE_MS / 1000} s deadline`,
    numbers,
    ms,
  );
}

/** One repository's board read (see the module comment). */
export async function readBoard(
  input: BoardInput,
  io: BoardIo = realIo,
): Promise<BoardRead> {
  const converged = convergedDrives(input.drives);
  const candidates = factsCandidates(input, converged);
  if (converged.length === 0 && candidates.length === 0)
    return emptyRead(input.slug, io);
  // Below the floor nothing is placed, a kept card included: no answer grants readiness.
  const floor = budgetFloor(input.budget);
  if (floor !== null)
    return notRead(floor, [
      ...converged.map((d) => d.number),
      ...candidates.map((c) => c.number),
    ]);
  const reused = new Map(
    candidates.flatMap((c) => {
      const kept = reusable(io.kept?.get(input.slug, c.number) ?? null, c);
      return kept === null ? [] : [[c.number, kept.card] as const];
    }),
  );
  const fresh = candidates.filter((c) => !reused.has(c.number));
  const numbers = [
    ...converged.map((d) => d.number),
    ...fresh.map((c) => c.number),
  ];
  if (numbers.length === 0) return reusedRead(reused);
  const startedMs = io.now();
  const retryUnread = new Map<number, string>();
  const facts = await readFacts(input, numbers, io, startedMs, retryUnread);
  if (!facts.ok)
    return notRead(
      `the board read failed: ${facts.failure.reason}`,
      numbers,
      io.now() - startedMs,
    );
  const read = facts.value;
  const ms = io.now() - startedMs;
  if (ms > BOARD_DEADLINE_MS) return pastDeadline(numbers, ms);
  const checkedRules = attempt(
    "unreadable",
    "the board review rules are invalid",
    () => rulesOf(input.values),
  );
  if (!checkedRules.ok)
    return notRead(checkedRules.failure.reason, numbers, ms);
  const placing: Placing = {
    input,
    io,
    read,
    rules: checkedRules.value,
    startedMs,
    retryUnread,
  };
  const placed = await placeAll(placing, [
    ...converged.map(drivePlace),
    ...fresh.map(candidatePlace),
  ]);
  const cards = [...placed.cards, ...reused.values()];
  const unread = placed.unread;
  const total = io.now() - startedMs;
  if (total > BOARD_DEADLINE_MS) return pastDeadline(numbers, total);
  io.keepAutomation?.(input.slug, [...numbers, ...reused.keys()]);
  io.kept?.prune(input.slug, [...input.heads.keys()]);
  return {
    ok: true,
    reason: null,
    cards: oneUpdateNext(cards),
    unread,
    pending: [
      ...unread.map((u) => u.number),
      ...cards.filter((c) => c.place === "stay").map((c) => c.number),
    ],
    ms: total,
    cost: read.cost,
    remaining: read.remaining,
  };
}

/** A read whose every candidate reused its kept card: nothing was sent to the forge. */
function reusedRead(reused: ReadonlyMap<number, BoardCard>): BoardRead {
  const cards = [...reused.values()];
  return {
    ok: true,
    reason: null,
    cards: oneUpdateNext(cards),
    unread: [],
    pending: [],
    ms: 0,
    cost: 0,
    remaining: null,
  };
}

/** One pull request the read places: a converged drive, or a readiness candidate by the facts route. */
interface ToPlace {
  number: number;
  url: string;
  title: string;
  /** The key its kept card is reused under; empty for a converged drive, which is read every tick. */
  key: string;
  /** The converged drive; absent for a candidate. */
  drive?: DrivenPr;
  /** A candidate's fact that nothing beside the forge waits. */
  settled?: Candidate["settled"];
}

const drivePlace = (drive: DrivenPr): ToPlace => ({
  number: drive.number,
  url: drive.url,
  title: drive.title,
  key: "",
  drive,
});

const candidatePlace = (c: Candidate): ToPlace => ({
  number: c.number,
  url: c.url,
  title: c.title,
  key: c.key,
  settled: c.settled,
});

/** What placing each pull request of one read shares. */
interface Placing {
  input: BoardInput;
  io: BoardIo;
  read: FactsRead;
  rules: ReadyRules;
  startedMs: number;
  /** The pull requests whose second read failed, with why. */
  retryUnread: ReadonlyMap<number, string>;
}

/** Place each pull request the read gave at the listed head, keeping each card; the rest are unread, with why. */
async function placeAll(
  placing: Placing,
  items: readonly ToPlace[],
): Promise<{ cards: BoardCard[]; unread: BoardRead["unread"] }> {
  const { input, io, read } = placing;
  const cards: BoardCard[] = [];
  const unread: BoardRead["unread"] = [];
  for (const item of items) {
    const why = unreadReason(item.number, input, read, placing.retryUnread);
    if (why !== null) {
      unread.push({ number: item.number, reason: why });
      continue;
    }
    const facts = read.pulls.get(item.number) as ForgeFacts;
    const card = await placeOne(placing, item, facts);
    const granted = grantedAfter(
      card,
      facts.head,
      io.kept?.get(input.slug, item.number) ?? null,
    );
    io.kept?.set(input.slug, item.number, {
      key: item.key,
      head: facts.head,
      atMs: io.now(),
      ...(granted === undefined ? {} : { granted }),
      card,
    });
    cards.push(card);
  }
  return { cards, unread };
}

/** What the board's read says of a merge beyond its conditions, for the line's merge evidence. */
const mergeReads = ({
  baseOid,
  diff,
}: ForgeFacts): Pick<BoardCard, "base" | "pullDiff"> => ({
  ...(baseOid ? { base: baseOid } : {}),
  ...(diff === undefined ? {} : { pullDiff: diff }),
});

/** Place one pull request: by the drive route for a converged drive, by the facts route for a candidate. */
async function placeOne(
  { input, io, rules, startedMs }: Placing,
  item: ToPlace,
  facts: ForgeFacts,
): Promise<BoardCard> {
  const drive = item.drive;
  const verifiedSha =
    drive === undefined ? "" : String(drive.evidence.verifiedSha ?? "");
  const automation = await boardAutomation(
    io,
    input.slug,
    facts,
    rules,
    startedMs,
    input.ended,
  );
  const carried =
    drive === undefined
      ? {}
      : await carriedBoardReview(input, drive, facts, rules);
  const answer = readiness(
    {
      ...facts,
      slug: input.slug,
      converged: drive !== undefined,
      verifiedSha,
      ...carried,
      held: input.held.has(item.number),
      ...(item.settled === undefined ? {} : { settled: item.settled }),
      ...automation,
    },
    rules,
  );
  return {
    number: item.number,
    url: item.url,
    title: item.title,
    head: drive === undefined ? facts.head : verifiedSha,
    place: answer.place,
    route: answer.route,
    held: answer.held,
    lane: answer.lane,
    says: answer.says,
    waitsOn: answer.waitsOn,
    conditions: answer.conditions,
    failing: answer.failing,
    requested: answer.requested,
    command: answer.command,
    withheld: answer.withheld,
    unblocks: [...input.serialized.held]
      .filter(([, hold]) => hold.leader === item.number)
      .map(([n]) => n)
      .sort((a, b) => a - b),
    // A diff read at another head than the card's is no evidence about this card.
    ...(drive === undefined || verifiedSha === facts.head
      ? mergeReads(facts)
      : {}),
    since:
      drive === undefined
        ? isoFromMs(io.now())
        : String(drive.evidence.heartbeat ?? ""),
    baseBranch: facts.delegated?.branch ?? null,
    baseHead: facts.base ?? null,
    mergeable: facts.mergeable,
  };
}

/** Ready to merge in its order, with one pull request in update next and every other one behind its base in Coming. */
export function oneUpdateNext(cards: BoardCard[]): BoardCard[] {
  const ready = readyOrder(
    cards.flatMap((c) => (c.lane === null ? [] : [{ ...c, lane: c.lane }])),
  );
  const first = ready.find((c) => c.lane === "update-next");
  const placed = ready.map(
    (c): BoardCard =>
      c.lane !== "update-next" || c === first
        ? c
        : {
            ...c,
            place: "coming",
            lane: null,
            says: `behind its base, updated after #${first?.number} in update next`,
            waitsOn: { kind: "waiting", for: `#${first?.number}` },
            command: null,
            ...(first === undefined ? {} : { queuedBehind: first.number }),
          },
  );
  return [...placed, ...cards.filter((c) => c.lane === null)];
}

/** An open pull request as the listing gives it to the board read. */
type ListedOpen = ListingFacts & {
  url?: string;
  title?: string;
  labels?: string[];
  checksState?: string;
};

/** The readiness candidates of the listing: managed (a drive ledger, or a label of the set) and showing nothing that withholds readiness (`readiness.ts`). */
function candidatesOf(
  open: readonly ListedOpen[],
  drives: readonly DrivenPr[],
  labels: LabelConfig | null,
): Candidate[] {
  const byNumber = new Map(drives.map((d) => [d.number, d]));
  const managed = (pr: ListedOpen, drive: DrivenPr | undefined) =>
    drive !== undefined ||
    (labels !== null && carriesSet(labels, pr.labels ?? []));
  return open.flatMap((pr): Candidate[] => {
    const drive = byNumber.get(pr.number);
    const held = labels !== null && hasCommand(labels, pr.labels, "hold");
    return readinessCandidate(pr, drive, managed(pr, drive), held)
      ? [candidateOf(pr, drive)]
      : [];
  });
}

/** One candidate, with the key its kept card is reused under. */
function candidateOf(pr: ListedOpen, drive: DrivenPr | undefined): Candidate {
  return {
    number: pr.number,
    url: pr.url ?? drive?.url ?? "",
    title: pr.title ?? drive?.title ?? "",
    drive,
    settled: settledOf(drive, pr),
    key: candidateKey(pr, drive),
  };
}

/** The key a kept card is reused under: the head, the checks, the drive's class and the labels. */
function candidateKey(pr: ListedOpen, drive: DrivenPr | undefined): string {
  return [
    pr.headRefOid,
    pr.checksState ?? "?",
    drive?.class ?? "none",
    (pr.labels ?? [])
      .toSorted((left, right) => left.localeCompare(right))
      .join(","),
  ].join("|");
}

/** The board read in the observe phase: a failure is a value on the report, and touches nothing the tick plans or launches (ADR-0012). */
export async function observeBoard(
  input: Omit<BoardInput, "budget" | "heads" | "candidates"> & {
    open: readonly ListedOpen[];
    /** The repository's dispatch labels; `null` where they are off, and only a pull request with a drive ledger is managed. */
    labels?: LabelConfig | null;
    budget: () => Promise<TickBudget>;
  },
  io: BoardIo = realIo,
): Promise<BoardRead> {
  const heads = new Map(
    input.open.flatMap((p) =>
      p.headRefOid === undefined ? [] : [[p.number, p.headRefOid] as const],
    ),
  );
  const candidates = candidatesOf(
    input.open,
    input.drives,
    input.labels ?? null,
  );
  return await readBoard(
    { ...input, heads, candidates, budget: await input.budget() },
    io,
  );
}

/** The notifications of the pull requests in merge now and approve first: each sent once per pull request and verified head. */
export function readyActions(
  slug: string,
  board: BoardRead | undefined,
  prior: readonly Action[] = [],
): Action[] {
  if (board === undefined) return [];
  return board.cards.flatMap((card): Action[] => {
    const hasPersonNeed = prior.some(
      (action) => action.target === `PR #${card.number}` && isNeed(action),
    );
    if (hasPersonNeed) return [];
    const lane = card.lane;
    if (lane !== "merge-now" && lane !== "approve-first") return [];
    return [
      {
        stage: "notify",
        target: `PR #${card.number}`,
        record: "forge",
        reason: `ready to merge, ${lane}: ${card.says}`,
        evidence: { lane, verifiedSha: card.head },
        cause: "ready",
        notice: readyNotice(slug, { ...card, lane }),
      },
    ];
  });
}
