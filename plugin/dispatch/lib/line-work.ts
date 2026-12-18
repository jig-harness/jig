/**
 * The line's record of each piece of work (`LineWork`): one for every pull
 * request or item that a session, a need, a Ready card, a drive or the queue
 * names, with its priority, head, change areas, diff size, rounds and what it
 * was doing over time. Each fact comes from a read the tick made anyway; one
 * that no read gave keeps what the line before said of the same head, with a
 * gap that says so, and else is `null` with a gap.
 */
import { lineRounds } from "./work-rounds.ts";
import { areasTouched } from "./area-risk.ts";
import type {
  LineNeed,
  LineQueued,
  LineReady,
  LineSession,
  LineSnapshot,
} from "./dashboard-contract.ts";
import type { ListedPr } from "./forge.ts";
import type {
  LineEvidenceGap,
  LineDiff,
  LinePriority,
  LineWork,
  WorkActivity,
} from "./line-evidence-contract.ts";
import type { RepoEvidence } from "./repo-evidence.ts";
import type { DrivenPr } from "./types.ts";
import { CONVERGED_CI_PHASE } from "../../skills/drive-pr/scripts/lib/state/ledger-values.ts";
import { foldIntervals } from "./work-intervals.ts";
import type { WorkLinks } from "../../skills/followup/scripts/lib/work-links.ts";

/** The most pieces of work one repository lists; the ones in motion come first. */
const MAX_WORK = 200;

/** What one repository's work is built from. */
export interface WorkFacts {
  slug: string;
  /** The line this tick built, which names the work. */
  line: Pick<LineSnapshot, "sessions" | "needs" | "queue" | "ready">;
  drives: readonly DrivenPr[];
  links: WorkLinks | null;
  evidence: RepoEvidence;
  /** The repository's work in the line before. */
  before: readonly LineWork[];
  at: string;
  /** How far apart two ticks may be and still count as one observation after another. */
  boundMs: number;
}

/** Everything the line says of one piece of work. */
interface Piece {
  pr: number | null;
  item: string | null;
  sessions: LineSession[];
  needs: LineNeed[];
  queued: LineQueued[];
  ready?: LineReady;
  drive?: DrivenPr;
}

/** What names a piece of work: its pull request, its item, or both. */
type Named = Pick<Piece, "pr" | "item">;

/** `named` with the half it lacks, where a link of the line gives it. */
function linked(named: Named, links: WorkLinks | null): Named {
  const pr =
    named.pr ??
    (named.item === null ? null : links?.prsOf(named.item)?.[0]?.number) ??
    null;
  return {
    pr,
    item: named.item ?? (pr === null ? null : links?.itemsOf(pr)?.[0]) ?? null,
  };
}

/** The pieces of work the line names, the ones in motion first. */
function piecesOf(facts: WorkFacts): Piece[] {
  const { line, links, slug } = facts;
  const pieces = new Map<string, Piece>();
  const at = (named: Named, add: (piece: Piece) => void): void => {
    const { pr, item } = linked(named, links);
    if (pr === null && item === null) return;
    const key = pr === null ? `item ${item}` : `pr ${pr}`;
    const piece = pieces.get(key) ?? {
      pr,
      item,
      sessions: [],
      needs: [],
      queued: [],
    };
    piece.item ??= item;
    add(piece);
    pieces.set(key, piece);
  };
  const here = <T extends { repo: string }>(all: readonly T[] | undefined) =>
    (all ?? []).filter((x) => x.repo === slug);
  for (const s of here(line.sessions)) at(s, (p) => p.sessions.push(s));
  for (const n of here(line.needs)) at(n, (p) => p.needs.push(n));
  for (const r of here(line.ready))
    at({ pr: r.pr, item: null }, (p) => {
      p.ready = r;
    });
  for (const d of facts.drives)
    at({ pr: d.number, item: null }, (p) => {
      p.drive = d;
    });
  for (const q of here(line.queue)) at(q, (p) => p.queued.push(q));
  return [...pieces.values()];
}

/** Whether the line itself calls the work stalled. */
const stalled = ({ needs, drive }: Piece): boolean =>
  needs.some((n) => n.cause === "stalled") ||
  drive?.stale?.mechanicalStop === "stall";

/** What the board says a card waits for when it waits on its checks alone (`merge-ready.ts`). */
const CHECKS_WAITED = new Set(["the checks running", "the required checks"]);

/** What a placed card waits on, as the board read says it: its checks, an approval that was asked for, or anything else. */
function cardWait(ready: LineReady | undefined): WorkActivity | null {
  if (ready === undefined) return null;
  if (CHECKS_WAITED.has(ready.waitingFor ?? "")) return "ci";
  return ready.act === "approve" ? "review" : "waiting";
}

/** What the line's own run on it is doing: `ci` once its drive only waits for checks, `waiting` while it is not started; `null` when the line runs none. */
function runActivity({ sessions, drive }: Piece): WorkActivity | null {
  if (sessions.some((s) => s.launch === "alive") || drive?.running === true)
    return drive?.evidence.phase === CONVERGED_CI_PHASE ? "ci" : "active";
  return sessions.some((s) => s.launch === "pending") ? "waiting" : null;
}

/** What the work is doing, from the records this tick holds: a stall only where the line says one, and `unknown` where nothing says. */
function activityOf(piece: Piece): WorkActivity {
  if (stalled(piece)) return "stalled";
  if (piece.needs.length > 0) return "waiting";
  return (
    runActivity(piece) ??
    cardWait(piece.ready) ??
    (piece.queued.length > 0 ? "waiting" : "unknown")
  );
}

function diffOf(listed: ListedPr | undefined): LineDiff | null {
  const { changedFiles: files, additions, deletions } = listed ?? {};
  return files === undefined ||
    additions === undefined ||
    deletions === undefined
    ? null
    : { files, additions, deletions };
}

const NO_PR = "no pull request is open for it yet";

type PullFacts = Pick<LineWork, "head" | "base" | "areas" | "diff">;

/** Why this tick read no files of the pull request, or no areas for them; `null` when it read both. */
function areasMissing(
  pr: number,
  listed: ListedPr | undefined,
  evidence: RepoEvidence,
): string | null {
  if (evidence.files.has(pr))
    return evidence.catalog === null ? evidence.catalogMissing : null;
  const unread = evidence.filesMissing.get(pr);
  if (unread !== undefined) return `its changed files did not read: ${unread}`;
  return listed === undefined
    ? evidence.openMissing
    : "its changed files were not read";
}

/** Why this tick's reads did not give each of the pull request's facts, for the ones they did not: a fact still held is an earlier tick's. */
function pullGaps(
  pr: number | null,
  values: PullFacts,
  listed: ListedPr | undefined,
  evidence: RepoEvidence,
): LineEvidenceGap[] {
  if (pr === null)
    return ["head", "areas", "diff"].map((field) => ({ field, reason: NO_PR }));
  const unlisted = listed === undefined ? evidence.openMissing : null;
  const missing = {
    head:
      listed !== undefined && listed.headRefOid === undefined
        ? "the forge's listing did not name its head"
        : unlisted,
    areas: areasMissing(pr, listed, evidence),
    diff:
      diffOf(listed) === null
        ? (unlisted ?? "the forge's listing did not say how large it is")
        : null,
  };
  return (["head", "areas", "diff"] as const).flatMap((field) => {
    const why = missing[field];
    if (why === null) return [];
    const reason =
      values[field] === null ? why : `as an earlier tick read it: ${why}`;
    return [{ field, reason }];
  });
}

/** What the reads of this tick and the line before say of one pull request; nothing for work that has none. */
const pullReads = (pr: number | null, evidence: RepoEvidence) =>
  pr === null
    ? { listed: undefined, files: undefined }
    : { listed: evidence.open.get(pr), files: evidence.files.get(pr) };

/** The areas, the size and the base the line before gave the same comparison; nothing once the head or base moved. */
function keptAt(
  head: string | null,
  base: string | null,
  before: LineWork | undefined,
): Pick<LineWork, "areas" | "diff"> {
  return head !== null &&
    before?.head === head &&
    (before.base ?? null) === base
    ? { areas: before.areas, diff: before.diff }
    : { areas: null, diff: null };
}

/** The pull request's part: its head, its base, its areas and its size. */
function pullFacts(
  piece: Piece,
  { evidence }: WorkFacts,
  before: LineWork | undefined,
): { values: PullFacts; gaps: LineEvidenceGap[] } {
  const { listed, files } = pullReads(piece.pr, evidence);
  const head = listed?.headRefOid ?? before?.head ?? null;
  const base = listed?.baseRefOid ?? null;
  const kept = keptAt(head, base, before);
  const values = {
    head,
    base,
    areas:
      files === undefined || evidence.catalog === null
        ? kept.areas
        : areasTouched(files, evidence.catalog),
    diff: diffOf(listed) ?? kept.diff,
  };
  return { values, gaps: pullGaps(piece.pr, values, listed, evidence) };
}

/** The item's priority as this tick's tracker read gave it, else as an earlier tick read the same item. */
function priorityOf(
  item: string | null,
  evidence: Pick<RepoEvidence, "priorities">,
  at: string,
  before: LineWork | undefined,
): { priority: LinePriority | null; gap: LineEvidenceGap | null } {
  const value = item === null ? undefined : evidence.priorities.get(item);
  if (value !== undefined)
    return { priority: { value, readAt: at }, gap: null };
  const same = before !== undefined && before.item === item;
  if (same && before.priority !== null)
    return {
      priority: before.priority,
      gap: {
        field: "priority",
        reason: "as an earlier tick read it: the tracker read did not say",
      },
    };
  return { priority: null, gap: null };
}

const roundsFrom = (piece: Piece, before: LineWork | undefined) => {
  const drive = piece.drive;
  const unread =
    drive !== undefined &&
    drive.rounds === undefined &&
    (drive.readFailed === true || drive.class === "unplaced");
  return lineRounds({
    drive: drive?.rounds,
    ...(unread ? { driveMissing: "the drive's ledger did not read" } : {}),
    samples: piece.sessions.flatMap((s) => s.samples),
    before: before?.rounds ?? [],
  });
};

function workOf(piece: Piece, facts: WorkFacts): LineWork {
  const { pr, item } = piece;
  // Work that had only its item when the line before saw it keeps that history.
  const before =
    (pr === null ? undefined : facts.before.find((w) => w.pr === pr)) ??
    (item === null
      ? undefined
      : facts.before.find((w) => w.pr === null && w.item === item));
  const priority = priorityOf(item, facts.evidence, facts.at, before);
  const pull = pullFacts(piece, facts, before);
  const rounds = roundsFrom(piece, before);
  const { gap: _roundsGap, ...roundFacts } = rounds;
  return {
    repo: facts.slug,
    pr,
    item,
    observedAt: facts.at,
    priority: priority.priority,
    ...pull.values,
    ...roundFacts,
    ...foldIntervals(before, activityOf(piece), facts.at, facts.boundMs),
    gaps: [
      ...(priority.gap === null ? [] : [priority.gap]),
      ...(priority.priority === null
        ? [
            {
              field: "priority",
              reason:
                item === null
                  ? "no tracker item is linked to it"
                  : "the tracker read did not say",
            },
          ]
        : []),
      ...(_roundsGap === undefined ? [] : [_roundsGap]),
      ...pull.gaps,
    ],
  };
}

/** One repository's work, and how many pieces the bound left out. */
export function lineWork(facts: WorkFacts): {
  work: LineWork[];
  omitted: number;
} {
  const pieces = piecesOf(facts);
  return {
    work: pieces.slice(0, MAX_WORK).map((piece) => workOf(piece, facts)),
    omitted: Math.max(0, pieces.length - MAX_WORK),
  };
}
