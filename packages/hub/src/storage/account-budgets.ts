// Scope: the latest quota report from each enrolled host's current process.
import type { HostStatusRequest } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { first, type Queries, readQuery, storedInteger } from "./connection.ts";
import { readEnrollments } from "./enrollment-records.ts";
import { payerWalls } from "./launch-payer.ts";
import { hostPartition, parseStoredJson } from "./records.ts";

type Status = HostStatusRequest["payload"];

export function accountReport(
  read: Queries,
  hostId: string,
  boot: string,
  nowMs: number,
) {
  const row = first<{ details: string; observed_ms: bigint }>(
    read,
    sql`
    SELECT details,observed_ms FROM observation
      WHERE p=${hostPartition(hostId)} AND source='host-status' AND event_id=${boot}
      ORDER BY revision DESC LIMIT 1`,
  );
  if (!row) return undefined;
  const { payload } = parseStoredJson(row.details) as { payload: Status };
  if (
    !payload.accountBudgets &&
    !payload.quotaWaits &&
    payload.quotaBlockedUntilMs === undefined
  )
    return undefined;
  // No time ends the wait of an account that may not pay, whatever end the host
  // gave it.
  const endless = new Set(
    [
      ...payerWalls(read, hostId, payload.accountWalls ?? [], nowMs).values(),
    ].map(({ untilMs }) => untilMs),
  );
  const ends = (untilMs: number | null | undefined) =>
    untilMs != null && !endless.has(untilMs);
  return {
    hostId,
    reportedAtMs: storedInteger(row.observed_ms, "quota report time"),
    accounts: (payload.accountBudgets ?? []).map((account) =>
      ends(account.limitUntilMs) ? account : { ...account, limitUntilMs: null },
    ),
    waits: (payload.quotaWaits ?? []).filter(({ untilMs }) => ends(untilMs)),
    blockedUntilMs: ends(payload.quotaBlockedUntilMs)
      ? payload.quotaBlockedUntilMs
      : undefined,
  };
}

export function accountBudgetOperations(read: Queries) {
  return {
    accountReports(nowMs: number) {
      return readQuery(() =>
        readEnrollments(read).flatMap(
          ({ hostId, boot, status, grantExpiresAtMs }) => {
            if (status !== "active" || grantExpiresAtMs <= nowMs) return [];
            const report = accountReport(read, hostId, boot, nowMs);
            return report ? [report] : [];
          },
        ),
      );
    },
    evaluatedCapacityWaits() {
      return readQuery(() =>
        read
          .all<{ work_id: string }>(sql`
        SELECT work_id FROM work_order WHERE p='work' AND json_extract(eligibility,'$.waitingForHost')=1
        LIMIT 2000`)
          .map(({ work_id }) => work_id),
      );
    },
    pendingOfferHosts(workId: string, nowMs: number) {
      return readQuery(() =>
        read
          .all<{ host_id: string }>(sql`
        SELECT DISTINCT host_id FROM offer WHERE p='work' AND work_id=${workId}
          AND status='pending' AND expires_ms>${nowMs}`)
          .map(({ host_id }) => host_id),
      );
    },
  };
}
