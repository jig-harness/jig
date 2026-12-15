/**
 * The line's Ready to merge: each repository's board read (`board.ts`) as
 * the dashboard reads it, the pull requests in merge now, approve first and
 * update next first, in the board's order, whatever route finished them,
 * then the ones it placed elsewhere. Bounded as the line is: `MAX_READY` cards a repository and
 * `MAX_FAILING` failing checks a card.
 */
import type { LineReady } from "./dashboard-contract.ts";
import {
  buildMergeRankingEvidence,
  type ReadyPeerForRecheck,
} from "./dashboard-merge-evidence.ts";
import type { DependencyHoldRef } from "./dashboard-relay-contract.ts";
import {
  buildWorkEvidence,
  type AreaRule,
  type FileLineStat,
} from "./dashboard-work-evidence.ts";
import type { LedgerRoundObservation } from "../../skills/drive-pr/scripts/lib/state/ledger-round-evidence.ts";
import type { BoardCard } from "./board.ts";
import type { RepoReport } from "./types.ts";

/** The most cards one repository's board read puts on the line. */
const MAX_READY = 100;

/** The most failing checks one card names. */
const MAX_FAILING = 10;

/** Every repository's placed pull requests, as the line carries them. */
export function readyOf(reports: readonly RepoReport[]): LineReady[] {
  return reports.flatMap((report) => {
    const board = report.board;
    if (board === undefined || report.slug === null) return [];
    const slug = report.slug;
    return board.cards.slice(0, MAX_READY).map(
      (card): LineReady => ({
        repo: slug,
        pr: card.number,
        url: card.url,
        title: card.title,
        head: card.head,
        place: card.place,
        route: card.route,
        held: card.held,
        lane: card.lane,
        says: card.says,
        act: card.waitsOn.kind === "person" ? card.waitsOn.act : null,
        waitingFor: card.waitsOn.kind === "waiting" ? card.waitsOn.for : null,
        command: card.command,
        withheld: card.withheld,
        requested: card.requested,
        failing: card.failing.slice(0, MAX_FAILING),
        failingOmitted: Math.max(0, card.failing.length - MAX_FAILING),
        conditions: card.conditions,
        unblocks: card.unblocks,
        since: card.since,
      }),
    );
  });
}

/** The line's word on a repository's board read: why it did not place its pull requests, `null` when it did; nothing when it did not run. */
export function boardUnread(report: RepoReport): {
  boardUnread?: string | null;
  readyOmitted?: number;
} {
  const board = report.board;
  if (board === undefined) return {};
  return {
    boardUnread: board.ok
      ? board.unread.length === 0
        ? null
        : board.unread.map((u) => `#${u.number}: ${u.reason}`).join("; ")
      : (board.reason ?? "not read"),
    readyOmitted: Math.max(0, board.cards.length - MAX_READY),
  };
}

/** Governed per-repository context used to build `LineReady.mergeEvidence` with zero live calls. */
export interface ReadyEvidenceContext {
  readonly observedAt: string;
  readonly areaRules?: readonly AreaRule[] | null;
  readonly prFiles?: ReadonlyMap<number, readonly FileLineStat[]>;
  readonly issuePriorities?: ReadonlyMap<string, string | number | null>;
  readonly dependencyHolds?: ReadonlyMap<number, readonly DependencyHoldRef[]>;
  readonly prRoundEvidence?: ReadonlyMap<
    number,
    readonly LedgerRoundObservation[]
  >;
  readonly boardCards?: ReadonlyMap<number, BoardCard>;
}

/** The governed per-repository context one tick passes to `withReadyMergeEvidence`. */
export function readyEvidenceContext(
  input:
    | {
        readonly areaRules?: readonly AreaRule[] | null;
        readonly prFiles?: ReadonlyMap<number, readonly FileLineStat[]>;
        readonly issuePriorities?: ReadonlyMap<string, string | number | null>;
        readonly dependencyHolds?: ReadonlyMap<
          number,
          readonly DependencyHoldRef[]
        >;
        readonly prRoundEvidence?: ReadonlyMap<
          number,
          readonly LedgerRoundObservation[]
        >;
      }
    | undefined,
  cards: readonly BoardCard[] | undefined,
  observedAt: string,
): ReadyEvidenceContext {
  return {
    observedAt,
    ...(input?.areaRules === undefined ? {} : { areaRules: input.areaRules }),
    ...(input?.prFiles === undefined ? {} : { prFiles: input.prFiles }),
    ...(input?.issuePriorities === undefined
      ? {}
      : { issuePriorities: input.issuePriorities }),
    ...(input?.dependencyHolds === undefined
      ? {}
      : { dependencyHolds: input.dependencyHolds }),
    ...(input?.prRoundEvidence === undefined
      ? {}
      : { prRoundEvidence: input.prRoundEvidence }),
    boardCards: new Map((cards ?? []).map((card) => [card.number, card])),
  };
}

function readyWorkEvidence(card: LineReady, ctx: ReadyEvidenceContext) {
  return buildWorkEvidence({
    currentRound: null,
    currentHead: card.head,
    ...(ctx.prRoundEvidence === undefined
      ? {}
      : (() => {
          const ledgerRounds = ctx.prRoundEvidence.get(card.pr);
          return ledgerRounds === undefined ? {} : { ledgerRounds };
        })()),
    samples: [],
    observedAt: ctx.observedAt,
    nowIso: ctx.observedAt,
    ...(ctx.prFiles === undefined
      ? {}
      : { files: ctx.prFiles.get(card.pr) ?? null }),
    ...(ctx.areaRules === undefined ? {} : { areaRules: ctx.areaRules }),
  });
}

/** Attach governed `mergeEvidence` and `workEvidence` to each `LineReady` card without issuing live forge/tracker reads. */
export function withReadyMergeEvidence(
  cards: readonly LineReady[],
  contextByRepo: ReadonlyMap<string, ReadyEvidenceContext>,
): LineReady[] {
  const peers: ReadyPeerForRecheck[] = cards.map((card) => {
    const ctx = contextByRepo.get(card.repo);
    const boardCard = ctx?.boardCards?.get(card.pr);
    const files = ctx?.prFiles?.get(card.pr);
    return {
      repo: card.repo,
      pr: card.pr,
      head: card.head,
      baseBranch: boardCard?.baseBranch ?? null,
      files: files === undefined ? null : files.map((f) => f.path),
      conflictConfirmed: boardCard?.mergeable === "CONFLICTING",
    };
  });

  return cards.map((card): LineReady => {
    const ctx = contextByRepo.get(card.repo);
    if (ctx === undefined) return card;
    const boardCard = ctx.boardCards?.get(card.pr);
    const linkedPriorities = (card.links?.items ?? []).map((item) =>
      ctx.issuePriorities?.get(item.key),
    );
    const mergeEvidence = buildMergeRankingEvidence({
      repo: card.repo,
      pr: card.pr,
      head: card.head,
      readySince: card.since,
      observedAt: ctx.observedAt,
      baseBranch: boardCard?.baseBranch ?? null,
      baseHead: boardCard?.baseHead ?? null,
      issuePriorities: linkedPriorities,
      dependencyHoldsReleased: ctx.dependencyHolds?.get(card.pr) ?? [],
      files: ctx.prFiles?.get(card.pr) ?? null,
      areaRules: ctx.areaRules ?? null,
      otherReady: peers,
    });
    return {
      ...card,
      mergeEvidence,
      workEvidence: readyWorkEvidence(card, ctx),
    };
  });
}

/** A version-1 reader's closed list has no `unarmed`: the line stores it as undecided and the reason says it waits to be armed. */
export function storedDrive<D extends string>(
  drive: D,
): Exclude<D, "unarmed"> | "unplaced" {
  return drive === "unarmed" ? "unplaced" : (drive as Exclude<D, "unarmed">);
}
