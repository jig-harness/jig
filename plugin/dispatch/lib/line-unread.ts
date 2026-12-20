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
import type { RepoLineInput } from "./line.ts";
import type { RepoReport } from "./types.ts";

/** Whether the tick that wrote the entry brought nothing of its repository: it found no slug, got no further than opening it, or a defect stopped its turn before its needs were planned (`broughtNothing`). */
export function unread(r: Pick<LineRepo, "slug" | "unobserved">): boolean {
  return r.slug === null || r.unobserved === true;
}

/**
 * Whether an identified repository's report brings no part of the line: the
 * tick got no further than opening it, or a defect stopped its turn before
 * the plan had built its needs and queue from what it read (`planned`), so
 * what it would show is partial. A defect after that (the outcome log,
 * `--apply`'s stages, the labels) leaves what was read and planned whole.
 */
export function broughtNothing(
  report: Pick<
    RepoReport,
    "slug" | "refused" | "section" | "defect" | "planned"
  >,
): boolean {
  if (report.slug === null || report.refused === null) return false;
  return (
    report.section === null ||
    (report.defect !== undefined && report.planned !== true)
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
  /** The tick read the repository but missed inputs to its waiting list. */
  partial?: true;
}

/** The line's repositories whose newest read was refused, in the machine file's order. */
export function refusedRepos(line: LineSnapshot): RefusedRepo[] {
  return line.repos.flatMap((r) => {
    if (r.refused === null) {
      if (!r.waitingUnread?.length) return [];
      return [
        {
          repo: r.slug ?? r.path,
          refused: r.waitingUnread.join("; "),
          readAt: r.readAt ?? line.startedAt,
          partial: true,
        },
      ];
    }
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

/** Whether this tick left unread the epic a need is about, or the queue that names it. */
function epicUnread(
  need: LineNeed,
  report: Pick<RepoReport, "unplaced">,
  input: RepoLineInput | undefined,
): boolean {
  return (
    input?.claimsUnread === true ||
    input?.unreadEpics?.all === true ||
    input?.unreadEpics?.keys.has(need.target) === true ||
    report.unplaced.some(
      (row) =>
        row.target === need.target &&
        row.record === "tracker" &&
        row.readFailed === true,
    )
  );
}

/** Keep a waiting card when the tick could not reread the facts that produced it. */
export function unreadNeeds(
  report: Pick<RepoReport, "slug" | "quiet" | "unplaced">,
  input: RepoLineInput | undefined,
  previous: readonly LineNeed[],
  current: readonly LineNeed[],
): LineNeed[] {
  // An incident card carries several independently readable targets. Expand a
  // retained card before comparing it with this tick, so a failed read of one
  // member neither drops that member nor preserves a duplicate of a fresh one.
  const previousMembers: LineNeed[] = previous.flatMap<LineNeed>((need) => {
    if (need.incident === undefined) return [need];
    const { incident: _, covers: __, ...member } = need;
    return need.incident.members.map(({ target, since, details }) =>
      details === undefined ? { ...member, target, since } : details,
    );
  });
  const unreadStalls = new Set(
    report.quiet
      .filter((q) => q.class === "claimed-unread")
      .map((q) => q.target),
  );
  const openBeforeFailure = input?.openBeforeForgeFailure;
  const openDrives =
    openBeforeFailure === undefined ? null : new Set(openBeforeFailure);
  const unreadDrives = new Set(
    input?.drives
      .filter((d) => d.readFailed || d.forgeUndecided)
      .map((d) => d.number),
  );
  const freshTargets = new Set(
    current.map((need) => `${need.stage}:${need.target}`),
  );
  return previousMembers.filter((need) => {
    if (
      need.repo !== report.slug ||
      freshTargets.has(`${need.stage}:${need.target}`)
    )
      return false;
    if (need.stage === "epic-accept") return epicUnread(need, report, input);
    if (need.cause === "stalled")
      return input?.claimsUnread === true || unreadStalls.has(need.target);
    if (need.cause === "double-claim") return input?.claimsUnread === true;
    if (need.cause === "pickup-question") return input?.claimsUnread === true;
    return (
      need.stage === "rearm" &&
      (need.cause === "parked" || need.cause === "needs-person") &&
      need.pr !== null &&
      ((input?.open === null &&
        (openDrives === null || openDrives.has(need.pr))) ||
        unreadDrives.has(need.pr) ||
        input?.disputedDrives?.has(need.pr) === true)
    );
  });
}

/** Reasons the repository was read but some waiting cards could not be recomputed. */
export function waitingReadFailures(
  report: Pick<RepoReport, "records" | "unplaced">,
  input: RepoLineInput | undefined,
): Pick<LineRepo, "waitingUnread"> {
  const disputed = new Set(
    Array.from(input?.disputedDrives ?? [], (pr) => `PR #${pr}`),
  );
  const waitingUnread = report.unplaced.flatMap((u) =>
    u.servedClaimsUnread !== undefined
      ? [u.reason]
      : u.record === "forge" &&
          (u.readFailed === true || disputed.has(u.target))
        ? [`${u.target}: ${u.reason}`]
        : [],
  );
  if (input?.open === null) {
    waitingUnread.push(
      ...report.records
        .filter((r) => r.record === "forge" && !r.ok)
        .map((r) => r.detail),
    );
  }
  return waitingUnread.length === 0 ? {} : { waitingUnread };
}
