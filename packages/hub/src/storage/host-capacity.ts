// Scope: recovered host reports and the separate administrator display name.
import type { HostStatusRequest } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import {
  changed,
  first,
  type Queries,
  readQuery,
  refuse,
  storedInteger,
} from "./connection.ts";
import {
  insertEvent,
  latestEvent,
  readEnrollment,
  type StoredEnrollment,
} from "./enrollment-records.ts";
import {
  cleanHostName,
  currentHostLabel,
  takenHostNames,
} from "./host-names.ts";
import { lastReports } from "./host-reports.ts";
import { payerWalls } from "./launch-payer.ts";
import type { RecoveryMutation } from "./recovered.ts";
import {
  decidedNow,
  hostPartition,
  OPEN_EFFECT,
  parseStoredJson,
} from "./records.ts";

type Report = HostStatusRequest["payload"];

function evidence(read: Queries, hostId: string) {
  const row = first<{ details: string; observed_ms: bigint; event_id: string }>(
    read,
    sql`SELECT o.details,o.observed_ms,o.event_id FROM ${lastReports(hostId)}
      ORDER BY o.observed_ms DESC,o.rowid DESC LIMIT 1`,
  );
  return (
    row && {
      report: (parseStoredJson(row.details) as { payload: Report }).payload,
      seen: storedInteger(row.observed_ms, "host report time"),
      boot: row.event_id,
    }
  );
}

function workload(read: Queries, hostId: string, nowMs: number) {
  const attempts = read.all<{ work_id: string }>(sql`
    SELECT work_id FROM attempt WHERE p='work' AND host_id=${hostId} AND terminal IS NULL`);
  const effects = read.all<{ work_id: string }>(sql`
    SELECT e.work_id FROM effect e JOIN attempt a USING (p,work_id,attempt_no)
    WHERE a.p='work' AND a.host_id=${hostId}
      AND e.status IN (SELECT value FROM json_each(${JSON.stringify([...OPEN_EFFECT, "escalated"])}))`);
  const ownerLeaseRepos = read
    .all<{ repo: string }>(sql`
    SELECT repo FROM owner_lease WHERE p='work' AND host_id=${hostId}
      AND expires_ms>${nowMs} AND released_ms IS NULL ORDER BY repo LIMIT 200`)
    .map(({ repo }) => repo);
  return { attempts, effects, ownerLeaseRepos };
}

export function hostCapacityStorage(
  read: Queries,
  mutate: RecoveryMutation,
  recoveryEpoch: number,
  now: () => number,
) {
  return {
    hostCapacityFacts(hostId: string, nowMs: number) {
      return readQuery(() => {
        const sample = evidence(read, hostId);
        const walls = sample?.report.accountWalls ?? [];
        return {
          sample,
          /** The runners whose account the Hub refused. */
          payerBarred: payerWalls(read, hostId, walls, nowMs),
          label: latestEvent<{ version: 1; label: string }>(
            read,
            "host-label",
            hostId,
          )?.record.label,
          ...workload(read, hostId, nowMs),
        };
      });
    },
    /** When the host's present process last reported. It reads no report, so
     * it can be asked of every host of a large fleet. */
    hostReportedAt({
      hostId,
      boot,
    }: Pick<StoredEnrollment, "hostId" | "boot">): number | undefined {
      return readQuery(() => {
        const row = first<{ observed_ms: bigint }>(
          read,
          sql`SELECT observed_ms FROM observation
            WHERE p=${hostPartition(hostId)} AND source='host-status' AND event_id=${boot}
            ORDER BY revision DESC LIMIT 1`,
        );
        return row && storedInteger(row.observed_ms, "host report time");
      });
    },
    hostRecord(hostId: string) {
      return readQuery(() => {
        const enrollment = readEnrollment(read, hostId);
        if (!enrollment) return undefined;
        return {
          hostId: enrollment.hostId,
          hostKind: enrollment.hostKind,
          status: enrollment.status,
          label: currentHostLabel(read, enrollment),
        };
      });
    },
    renameHost(input: { hostId: string; label: string; nowMs: number }) {
      return mutate("directory", [], (tx) => {
        if (readEnrollment(tx, input.hostId)?.status !== "active")
          return refuse("not-found");
        const decision = decidedNow(input, now);
        const label = cleanHostName(decision.label);
        if (!label || Array.from(label).length > 128)
          return refuse("host-conflict");
        const taken = takenHostNames(
          tx,
          recoveryEpoch,
          decision.nowMs,
          decision.hostId,
        );
        if (taken.has(label.toLowerCase())) return refuse("host-conflict");
        const prior = latestEvent(tx, "host-label", decision.hostId);
        insertEvent(
          tx,
          "host-label",
          decision.hostId,
          (prior?.revision ?? 0) + 1,
          decision.hostId,
          decision.nowMs,
          { version: 1, label },
        );
        return changed;
      });
    },
  };
}
