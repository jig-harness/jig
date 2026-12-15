/**
 * The line's record of each piece of work (`LineWork`): one for every pull
 * request or item that a session, a need, a Ready card, a drive or the queue
 * names, with its priority, head, change areas, diff size, rounds and what it
 * was doing over time. Each fact comes from a read the tick made anyway; one
 * that no read gave keeps what the line before said of the same head, and
 * else is `null` with a gap.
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
  EvidenceGap,
  LineDiff,
  LinePriority,
  LineWork,
  WorkActivity,
} from "./line-evidence-contract.ts";
import type { RepoEvidence } from "./repo-evidence.ts";
import type { DrivenPr } from "./types.ts";
import { CONVERGED_CI_PHASE } from "../../skills/drive-pr/scripts/lib/state/ledger-values.ts";
import { foldIntervals } from "./work-intervals.ts";
import type { WorkLinks } from "./work-links.ts";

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

/** What a Ready card waits on, by the conditions its board read left unmet; a card that waits on a person is `waiting`. */
function cardWait(ready: LineReady | undefined): WorkActivity | null {
  if (ready === undefined) return null;
  const unmet = ready.conditions.filter((c) => c.met !== true);
  return ready.place === "coming" &&
    unmet.length > 0 &&
    unmet.every((c) => c.name.startsWith("review"))
    ? "review"
    : "waiting";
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

type PullFacts = Pick<LineWork, "head" | "areas" | "diff">;

/** Why each of the pull request's facts is missing, for the ones that are. */
function pullGaps(
  piece: Piece,
  values: PullFacts,
  areasUnread: string,
): EvidenceGap[] {
  const reasons = {
    head: "this tick's listing of open pull requests lacks it",
    areas: areasUnread,
    diff: "the forge's listing did not say how large it is",
  };
  return (["head", "areas", "diff"] as const)
    .filter((field) => values[field] === null)
    .map((field) => ({
      field,
      reason: piece.pr === null ? NO_PR : reasons[field],
    }));
}

/** What the reads of this tick and the line before say of one pull request; nothing for work that has none. */
const pullReads = (pr: number | null, evidence: RepoEvidence) =>
  pr === null
    ? { listed: undefined, files: undefined }
    : { listed: evidence.open.get(pr), files: evidence.files.get(pr) };

/** The areas and the size the line before gave the same head; nothing once the head moved. */
function keptAt(
  head: string | null,
  before: LineWork | undefined,
): Pick<LineWork, "areas" | "diff"> {
  return head !== null && before?.head === head
    ? { areas: before.areas, diff: before.diff }
    : { areas: null, diff: null };
}

/** The pull request's part: its head, its areas and its size. */
function pullFacts(
  piece: Piece,
  { evidence }: WorkFacts,
  before: LineWork | undefined,
): { values: PullFacts; gaps: EvidenceGap[] } {
  const { listed, files } = pullReads(piece.pr, evidence);
  const head = listed?.headRefOid ?? before?.head ?? null;
  const kept = keptAt(head, before);
  const values = {
    head,
    areas:
      files === undefined || evidence.catalog === null
        ? kept.areas
        : areasTouched(files, evidence.catalog),
    diff: diffOf(listed) ?? kept.diff,
  };
  return {
    values,
    gaps: pullGaps(
      piece,
      values,
      files === undefined
        ? "its changed files were not read"
        : evidence.catalogMissing,
    ),
  };
}

/** The item's priority as this tick's tracker read gave it, else as an earlier one did. */
function priorityOf(
  item: string | null,
  evidence: Pick<RepoEvidence, "priorities">,
  at: string,
  before: LinePriority | null | undefined,
): LinePriority | null {
  const value = item === null ? undefined : evidence.priorities.get(item);
  return value === undefined ? (before ?? null) : { value, readAt: at };
}

const roundsFrom = (piece: Piece, before: LineWork | undefined) =>
  lineRounds({
    drive: piece.drive?.rounds,
    samples: piece.sessions.flatMap((s) => s.samples),
    before: before?.rounds ?? [],
  });

function workOf(piece: Piece, facts: WorkFacts): LineWork {
  const { pr, item } = piece;
  // Work that had only its item when the line before saw it keeps that history.
  const before =
    (pr === null ? undefined : facts.before.find((w) => w.pr === pr)) ??
    (item === null
      ? undefined
      : facts.before.find((w) => w.pr === null && w.item === item));
  const priority = priorityOf(item, facts.evidence, facts.at, before?.priority);
  const pull = pullFacts(piece, facts, before);
  return {
    repo: facts.slug,
    pr,
    item,
    observedAt: facts.at,
    priority,
    ...pull.values,
    ...roundsFrom(piece, before),
    ...foldIntervals(before, activityOf(piece), facts.at, facts.boundMs),
    gaps: [
      ...(priority === null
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
