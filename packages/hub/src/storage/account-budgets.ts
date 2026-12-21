// Scope: the latest quota report from each enrolled host's current process.
import type { HostStatusRequest } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { first, type Queries, readQuery, storedInteger } from "./connection.ts";
import { readEnrollments } from "./enrollment-records.ts";
import { hostPartition, parseStoredJson } from "./records.ts";

type Status = HostStatusRequest["payload"];

function accountReport(read: Queries, hostId: string, boot: string) {
  const row = first<{ details: string; observed_ms: bigint }>(
    read,
    sql`
    SELECT details,observed_ms FROM observation
      WHERE p=${hostPartition(hostId)} AND source='host-status' AND event_id=${boot}
      ORDER BY revision DESC LIMIT 1`,
  );
  if (!row) return undefined;
  const { payload } = parseStoredJson(row.details) as { payload: Status };
  if (!payload.accountBudgets && !payload.quotaWaits) return undefined;
  return {
    hostId,
    reportedAtMs: storedInteger(row.observed_ms, "quota report time"),
    accounts: payload.accountBudgets ?? [],
    waits: payload.quotaWaits ?? [],
    blockedUntilMs: payload.quotaBlockedUntilMs,
  };
}

export function accountBudgetOperations(read: Queries) {
  return {
    accountReports(nowMs: number) {
      return readQuery(() =>
        readEnrollments(read).flatMap(
          ({ hostId, boot, status, grantExpiresAtMs }) => {
            if (status !== "active" || grantExpiresAtMs <= nowMs) return [];
            const report = accountReport(read, hostId, boot);
            return report ? [report] : [];
          },
        ),
      );
    },
    evaluatedCapacityWaits() {
      return readQuery(() =>
        read
          .all<{ work_id: string }>(sql`
        SELECT work_id FROM work_order w WHERE w.p='work' AND EXISTS (
          SELECT 1 FROM json_each(json_extract(w.eligibility,'$.waiting.reasons'))
          WHERE json_extract(value,'$.code')='capacity-limit')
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
