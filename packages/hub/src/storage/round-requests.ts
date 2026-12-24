// Scope: what a person asks of a pull request whose repair rounds stopped: one
// more round, or a stop before it ever had one.
import { first, type Queries, refuse } from "./connection.ts";
import { roundState } from "./drive-rounds.ts";
import { canonicalJson } from "./records.ts";
import { latestWatermark } from "./source-fence.ts";
import { sourceItemOf } from "./work-id.ts";
import { sql } from "drizzle-orm/sql";

/** Whether this request still names what a person can ask for. It stands for one
 * round, because the first request already ends that. */
export function admitOneMoreRound(
  tx: Queries,
  workId: string,
  named: string,
  nowMs: number,
) {
  const state = roundState(tx, workId, nowMs);
  if (state?.oneMoreRound === named)
    return { ok: true, attempt: state.newestAttempt } as const;
  const wait =
    state?.decision.kind === "wait" ? state.decision.reason : undefined;
  if (wait === "working") return refuse("already-claimed");
  return refuse(
    wait === "unsettled" ? "publication-unsettled" : "stale-revision",
  );
}

/** The work order a pull request gets with its first offer, for one that this
 * Hub looks after and has not offered yet. */
export function unofferedPull(tx: Queries, workId: string, nowMs: number) {
  const ref = sourceItemOf(workId);
  if (!ref || !roundState(tx, workId, nowMs)) return undefined;
  const { partition, item } = ref;
  return {
    target: canonicalJson([partition, item]),
    evidenceRevision: latestWatermark(tx, { partition, target: item }),
  };
}

/** Keep that order, so a request has work to stand on. */
export function openPullOrder(tx: Queries, workId: string, nowMs: number) {
  if (
    first(
      tx,
      sql`SELECT 1 FROM work_order WHERE p='work' AND work_id=${workId}`,
    )
  )
    return;
  const order = unofferedPull(tx, workId, nowMs);
  if (order)
    tx.run(sql`INSERT INTO work_order (p,work_id,target,evidence_rev,evaluation,remaining,eligibility)
      VALUES ('work',${workId},${order.target},${order.evidenceRevision},1,1,'{}')`);
}
