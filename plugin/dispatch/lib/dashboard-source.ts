/**
 * Source interface for `jig dispatch dashboard` (`dashboard.ts`): either the
 * host's own SQLite state database (`localDashboardSource`) or a hub's
 * `/feed` endpoint (`dashboard-hub-source.ts`).
 *
 * The HTTP views API between the dashboard page and its server stays
 * identical across both sources.
 */
import { attempt, type Outcome } from "../../shared/outcome.ts";
import { workersDirectory } from "./capacity-workers.ts";
import type {
  LineHealth,
  RowsAnswer,
  StateAnswer,
} from "./dashboard-contract.ts";
import { localHealth } from "./dashboard-health.ts";
import { queryLog } from "./dashboard-log.ts";
import { type DashboardPr, prReader } from "./dashboard-pr.ts";
import { hostTimeZone } from "./host-time.ts";
import { readLine, readLineReceipt, stateAnswer } from "./line-store.ts";
import { readScoreboard, type ScoreboardAnswer } from "./scoreboard.ts";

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
  health(
    params: URLSearchParams,
    nowMs: number,
    viewer: string | null,
  ): Promise<Outcome<LineHealth, string>> | Outcome<LineHealth, string>;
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

/** Local SQLite-backed source for a single host's dashboard. */
export function localDashboardSource(
  root: string,
  readPrImpl?: ReturnType<typeof prReader>,
  liveWorkers = true,
): DashboardSource {
  const fetchPr = readPrImpl ?? prReader(root);
  return {
    // A live source reads the workers beside this root; a snapshot source has
    // no live leases to overlay, so it passes none.
    state: (nowMs) =>
      stateAnswer(nowMs, root, liveWorkers ? workersDirectory(root) : null),
    rows: (params, nowMs) =>
      attempt("log-unreadable", "the outcome log cannot be read", () =>
        queryLog(params, nowMs, root, shownTimeZone(root)),
      ),
    scoreboard: (params, nowMs) => {
      const line = readLine(root);
      return attempt("log-unreadable", "the outcome log cannot be read", () =>
        readScoreboard(params, nowMs, root, line.ok ? line.value : null),
      );
    },
    health: (params, nowMs) => {
      const line = readLine(root);
      // The log's figures still stand without the line, so the answer carries
      // the failure as a gap, and the log its cause.
      if (!line.ok)
        console.error(
          `jig dispatch dashboard: ${line.failure.code}: ${line.failure.reason}`,
          line.failure.cause ?? "",
        );
      return attempt("log-unreadable", "the outcome log cannot be read", () =>
        localHealth(params, nowMs, shownTimeZone(root), root, line),
      );
    },
    receipt: () => readLineReceipt(root),
    readPr: (repo, pr) => fetchPr(repo, pr),
  };
}
