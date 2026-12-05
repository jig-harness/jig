/**
 * What the line says it could not read. A repository whose newest read was
 * refused keeps the part of the line the tick that last read it found
 * (`line-merge.ts`), so the line is incomplete there: `jig ask --waiting` and
 * the dashboard's answer name each such repository, and the tick strip marks
 * a tick that could read none of the repositories it reported on. A
 * repository whose tracker the newest tick could not ask, for want of a
 * credential, keeps its tracker part from an earlier reading
 * (`line-keyless.ts`), and both name that reading too. Pure, with
 * no imports but types, so the dashboard's page uses it as the plugin does.
 */
import type {
  LineNeed,
  LineRepo,
  LineSnapshot,
  LineTick,
} from "./dashboard-contract.ts";
import type { RepoReport } from "./types.ts";

/** Whether the tick that wrote the entry brought nothing of its repository: it found no slug, got no further than opening it, or a defect stopped its turn while it was still reading (`broughtNothing`). */
export function unread(r: Pick<LineRepo, "slug" | "unobserved">): boolean {
  return r.slug === null || r.unobserved === true;
}

/** The phases of a repository's turn that read what the line shows of it, in order (`RepoPhase`). */
const OBSERVING: ReadonlySet<string> = new Set([
  "open",
  "tracker",
  "forge",
  "claims",
  "runtime",
  "observe",
  "board",
]);

/**
 * Whether an identified repository's report brings no part of the line: the
 * tick got no further than opening it, or a defect stopped its turn while it
 * was still reading, so the needs it would show are partial. A defect after
 * the reads (the plan, the log, `--apply`) leaves what was read whole.
 */
export function broughtNothing(
  report: Pick<RepoReport, "slug" | "refused" | "section" | "defect">,
): boolean {
  if (report.slug === null || report.refused === null) return false;
  return (
    report.section === null ||
    (report.defect !== undefined && OBSERVING.has(report.defect.phase))
  );
}

/** The slug the repository's retained part is under: an entry that read nothing names it in `lastSlug`, whatever slug the newest attempt found; else the entry's slug, else its last one. */
export function retainedSlug(
  r: Pick<LineRepo, "slug" | "unobserved" | "lastSlug">,
): string | undefined {
  return unread(r) && r.lastSlug !== undefined
    ? r.lastSlug
    : (r.slug ?? r.lastSlug);
}

/** A repository whose newest read was refused, and the reading its part of the line is from. */
export interface RefusedRepo {
  /** Its slug, else the slug its path last had, else its path when no tick has identified it. */
  repo: string;
  /** Why the newest tick that tried could not read it, verbatim. */
  refused: string;
  /** When the tick its part of the line is from started; `null` when no tick has read it, so the line holds nothing of it. */
  readAt: string | null;
}

/** The line's repositories whose newest read was refused, in the machine file's order. */
export function refusedRepos(line: LineSnapshot): RefusedRepo[] {
  return line.repos.flatMap((r) => {
    if (r.refused === null) return [];
    const known = retainedSlug(r);
    // An entry that read nothing holds the part its path last had, if any, with that reading's time.
    const readAt = !unread(r)
      ? (r.readAt ?? line.startedAt)
      : known === undefined
        ? null
        : (r.readAt ?? null);
    return [{ repo: known ?? r.path, refused: r.refused, readAt }];
  });
}

/** A repository whose tracker part (its item cards and the needs about items) the newest tick kept from an earlier reading, because it had no credential for the tracker. */
export interface KeptTrackerRepo {
  /** Its slug, else the slug its path last had, else its path. */
  repo: string;
  /** When the tick its tracker part is from started; `null` when no tick has read its tracker with a credential, so the line holds none of it. */
  readAt: string | null;
  /** That tick's run id; `null` beside a `null` `readAt`, and on a line that did not record it. */
  runId: string | null;
  /** What was missing, verbatim (`no Linear key configured`). */
  reason: string;
}

/** The line's repositories whose tracker part is kept from an earlier reading (`trackerKept`), in the machine file's order. */
export function keptTrackerRepos(line: LineSnapshot): KeptTrackerRepo[] {
  return line.repos.flatMap((r) => {
    const kept = r.trackerKept;
    if (kept === undefined) return [];
    return [
      {
        repo: retainedSlug(r) ?? r.path,
        readAt: kept.readAt,
        runId: kept.runId ?? null,
        reason: kept.reason,
      },
    ];
  });
}

/** Whether the tick reported on repositories and could read none of them. */
export function readNothing(
  tick: Pick<LineTick, "repos" | "refused">,
): boolean {
  const refused = tick.refused ?? [];
  return refused.length > 0 && refused.length >= tick.repos.length;
}

/** Keep an existing stall visible while a brief outage leaves its carrier unknown. */
export function unreadStallNeeds(
  report: Pick<RepoReport, "slug" | "quiet">,
  previous: readonly LineNeed[],
): LineNeed[] {
  const targets = new Set(
    report.quiet
      .filter((q) => q.class === "claimed-unread")
      .map((q) => q.target),
  );
  return previous.filter(
    (need) =>
      need.repo === report.slug &&
      need.cause === "stalled" &&
      targets.has(need.target),
  );
}
