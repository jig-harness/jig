/**
 * fleet-health's ONLY writing path: posting a suspicion comment on its epic.
 * Kept apart from the run so the read-only path (`runFleetHealth`) stays
 * importable without it, and the posting rules live beside their own tests.
 */
import { parseMs } from "../../../../../../plugin/shared/time.ts";
import type { FleetHealthConfig } from "./fleet-health-config.ts";
import type { EpicComments } from "./fleet-health-sources.ts";
import {
  deriveLifecycle,
  type FleetHealthReport,
  presentable,
  suspicionComment,
} from "./fleet-health.ts";

const DAY_MS = 86_400_000;

export interface PostDeps {
  /** `issue` is the tracker id `fetchEpicComments` returned. */
  postComment(issue: string, body: string): Promise<void>;
  fetchEpicComments(epic: string): Promise<EpicComments>;
}

export interface PostOutcome {
  /** `kind→epic` pairs commented on. */
  posted: string[];
  /** Pairs that were due but not commented on, with why. */
  skipped: string[];
  failed: Array<{ target: string; error: string }>;
  /** Why nothing was attempted at all, or `null`. */
  refused: string | null;
}

/**
 * The ONLY writing path: comment once per (signal kind, epic) that has a `new`
 * suspicion.
 *
 * - It REFUSES on a partial report. A comment is a public accusation against an
 *   epic's owner, and every gap that makes the report partial — an unclassified
 *   catalog, an unread tracker page, a failed file listing — narrows the progress
 *   side or the lifecycle it is judged against. Measured in review: with the
 *   catalog unavailable no PR counts as progress, so every epic with five
 *   ceremony units reads "no progress" at maximum severity.
 * - It re-reads each epic's comments immediately before posting, so a comment
 *   that landed since the report was built (an earlier run, a person) is not
 *   talked over or duplicated. The read and the post are two remote operations
 *   and the tracker offers no conditional create, so two `--post` runs racing each
 *   other can both see `new` and both post: the guarantee is once per run and
 *   across sequential runs, not under simultaneous posters. Run `--post` from
 *   one place (the lifecycle tolerates the duplicate — the newest presentation
 *   decides — but the epic would carry two comments).
 * - One failed post does not abort the rest, and every failure is returned.
 */
export async function postSuspicions(
  report: FleetHealthReport,
  known: ReadonlyMap<string, EpicComments>,
  unknownEpics: ReadonlySet<string>,
  cfg: FleetHealthConfig,
  nowMs: number,
  deps: PostDeps,
): Promise<PostOutcome> {
  const out: PostOutcome = {
    posted: [],
    skipped: [],
    failed: [],
    refused: null,
  };
  if (parseMs(report.window.until) < nowMs - DAY_MS) {
    out.refused =
      "the window ended in the past, so PRs that existed during it may be missing and a comment would rest on partial figures; post from a current window";
    return out;
  }
  if (report.gaps.length > 0) {
    out.refused = `the report is partial (${report.gaps.length} gap(s), the first: ${report.gaps[0]}) and a comment on an epic must rest on complete figures`;
    return out;
  }
  const due = presentable(
    report,
    new Map([...known].map(([e, c]) => [e, c.comments])),
    nowMs,
    cfg.lifecycle.cooldownDays,
    unknownEpics,
  );
  for (const t of due) {
    const target = `${t.kind}→${t.epic}`;
    try {
      const fresh = await deps.fetchEpicComments(t.epic);
      const l = deriveLifecycle(
        t.kind,
        fresh.comments,
        nowMs,
        cfg.lifecycle.cooldownDays,
      );
      if (l.state === "unknown") {
        out.skipped.push(`${target} (an unparsed diagnosis comment)`);
        continue;
      }
      if (l.state !== "new") {
        out.skipped.push(`${target} (now ${l.state})`);
        continue;
      }
      await deps.postComment(fresh.uuid, suspicionComment(t, report));
      out.posted.push(target);
    } catch (err) {
      out.failed.push({
        target,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return out;
}
