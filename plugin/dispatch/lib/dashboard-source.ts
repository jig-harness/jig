/**
 * Source interface for `jig dispatch dashboard` (`dashboard.ts`): either the
 * host's own SQLite state database (`localDashboardSource`) or a hub's
 * `/feed` endpoint (`dashboard-hub-source.ts`).
 *
 * The HTTP views API between the dashboard page and its server stays
 * identical across both sources.
 */
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { isoFromMs } from "../../shared/time.ts";
import { workersDirectory } from "./capacity-workers.ts";
import type { RowsAnswer, StateAnswer } from "./dashboard-contract.ts";
import { queryLog } from "./dashboard-log.ts";
import { type DashboardPr, prReader } from "./dashboard-pr.ts";
import {
  filterStateAnswerForViewer,
  findViewerScope,
  viewerAllowsRepo,
  type ViewerScope,
  viewerSeesFleetResources,
} from "./dashboard-viewer-scope.ts";
import { hostTimeZone } from "./host-time.ts";
import { readLine, readLineReceipt, stateAnswer } from "./line-store.ts";
import {
  readScoreboard,
  type ScoreboardAnswer,
  scoreboardOf,
} from "./scoreboard.ts";

export interface ReceiptRecord {
  readonly runId: string;
  readonly receipt: string;
}

/**
 * `viewer` scopes the answer only in a hub source, by that viewer's grant. A
 * local source ignores it and answers for the whole database.
 */
export interface DashboardSource {
  state(
    nowMs: number,
    viewer: string | null,
  ): Promise<Outcome<StateAnswer, string>> | Outcome<StateAnswer, string>;
  rows(
    params: URLSearchParams,
    nowMs: number,
    viewer: string | null,
  ): Promise<Outcome<RowsAnswer, string>> | Outcome<RowsAnswer, string>;
  scoreboard(
    params: URLSearchParams,
    nowMs: number,
    viewer: string | null,
  ):
    | Promise<Outcome<ScoreboardAnswer, string>>
    | Outcome<ScoreboardAnswer, string>;
  receipt(
    run: string | null,
    host: string | null,
    viewer: string | null,
  ):
    | Promise<Outcome<ReceiptRecord | null, string>>
    | Outcome<ReceiptRecord | null, string>;
  readPr(
    repo: string,
    pr: string,
    viewer: string | null,
  ): Promise<DashboardPr | null>;
}

function shownTimeZone(root: string): string {
  const line = readLine(root);
  return (line.ok ? line.value?.timeZone : undefined) ?? hostTimeZone();
}

function resolveScope(
  grants: readonly ViewerScope[] | undefined,
  viewer: string | null,
): Outcome<ViewerScope | undefined, string> {
  if (grants === undefined) return ok(undefined);
  if (viewer === null)
    return failed(
      "viewer-required",
      "no viewer identity was provided for this dashboard",
    );
  if (viewer === "")
    return failed(
      "viewer-ambiguous",
      "conflicting viewer identity headers were supplied",
    );
  const scope = findViewerScope(grants, viewer);
  if (scope === null)
    return failed(
      "viewer-refused",
      `viewer ${viewer} is not granted access to this dashboard`,
    );
  return ok(scope);
}

/** Local SQLite-backed source for a single host's dashboard, with optional server-side viewer-grant enforcement. */
export function localDashboardSource(
  root: string,
  readPrImpl?: ReturnType<typeof prReader>,
  liveWorkers = true,
  viewerGrants?: readonly ViewerScope[],
): DashboardSource {
  const fetchPr = readPrImpl ?? prReader(root);
  return {
    // A live source reads the workers beside this root; a snapshot source has
    // no live leases to overlay, so it passes none.
    state: (nowMs, viewer) => {
      const scope = resolveScope(viewerGrants, viewer);
      if (!scope.ok) return scope;
      const answer = stateAnswer(
        nowMs,
        root,
        liveWorkers ? workersDirectory(root) : null,
      );
      if (!answer.ok || scope.value === undefined) return answer;
      return ok(filterStateAnswerForViewer(answer.value, scope.value));
    },
    rows: (params, nowMs, viewer) => {
      const scope = resolveScope(viewerGrants, viewer);
      if (!scope.ok) return scope;
      return attempt("log-unreadable", "the outcome log cannot be read", () =>
        queryLog(params, nowMs, root, shownTimeZone(root), scope.value),
      );
    },
    scoreboard: (params, nowMs, viewer) => {
      const scope = resolveScope(viewerGrants, viewer);
      if (!scope.ok) return scope;
      if (scope.value === undefined) {
        const line = readLine(root);
        return attempt("log-unreadable", "the outcome log cannot be read", () =>
          readScoreboard(params, nowMs, root, line.ok ? line.value : null),
        );
      }
      const window = params.get("window") === "30d" ? "30d" : "7d";
      const days = window === "30d" ? 30 : 7;
      const fromMs = nowMs - days * 86_400_000;
      return attempt("log-unreadable", "the outcome log cannot be read", () => {
        const range = new URLSearchParams({
          from: isoFromMs(fromMs - 14 * 86_400_000),
          to: isoFromMs(nowMs),
        });
        const queried = queryLog(
          range,
          nowMs,
          root,
          shownTimeZone(root),
          scope.value,
        );
        const line = readLine(root);
        const activeScope = scope.value;
        const slots =
          line.ok &&
          line.value !== null &&
          activeScope !== undefined &&
          viewerSeesFleetResources(activeScope)
            ? line.value.accounts.reduce((sum, a) => sum + a.cap, 0)
            : null;
        return scoreboardOf(
          queried.rows,
          window,
          fromMs,
          nowMs,
          slots,
          queried.truncated,
        );
      });
    },
    receipt: (_run, _host, viewer) => {
      const scope = resolveScope(viewerGrants, viewer);
      if (!scope.ok) return scope;
      if (scope.value !== undefined && !viewerSeesFleetResources(scope.value))
        return failed(
          "viewer-refused",
          "tick receipts require owner/fleet visibility",
        );
      return readLineReceipt(root);
    },
    readPr: async (repo, pr, viewer) => {
      const scope = resolveScope(viewerGrants, viewer);
      if (!scope.ok) return null;
      if (scope.value !== undefined && !viewerAllowsRepo(scope.value, repo))
        return null;
      return fetchPr(repo, pr);
    },
  };
}
