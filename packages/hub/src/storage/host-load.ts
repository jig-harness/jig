// Scope: what the choice of a host for an offer reads of each enrolled host:
// whether it may claim with its present grant, the attempts it holds, the
// offers it may still claim, and the capacity its process reported when
// paused or passing over an exhausted runner. A host's feed requests are kept in memory only:
// they say who is there now, which a restart of the Hub cannot know anyway.
import { sql } from "drizzle-orm/sql";
import {
  first,
  type Queries,
  readQuery,
  safeInteger,
  storedInteger,
} from "./connection.ts";
import type { StoredEnrollment } from "./enrollment-records.ts";
import { claimable, type PendingOffer } from "./offers.ts";
import { opensPull } from "./publication.ts";
import { hostGrantMatches, hostPartition, parseStoredJson } from "./records.ts";

export interface HostLoad {
  /** The host has connected with its present grant, so it may claim. */
  readonly ready: boolean;
  /** Its attempts that have not ended, a proposal waiting for its owner too. */
  readonly held: number;
  /** The offers to it that it may still claim. */
  readonly waiting: number;
  /** The newest degraded status, when one was reported by this process. */
  readonly capacity:
    | Pick<StatusSample, "availableSlots" | "activeAttempts">
    | undefined;
}

type Host = Pick<
  StoredEnrollment,
  "hostId" | "boot" | "grantRevision" | "grantExpiresAtMs"
>;

interface StatusSample {
  readonly availableSlots: number;
  readonly activeAttempts: number;
  readonly degraded?: boolean;
}

/** The newest status of the host's present process. */
function reportedCapacity(
  db: Queries,
  { hostId, boot }: Host,
): HostLoad["capacity"] {
  const row = first<{ details: string }>(
    db,
    sql`SELECT details FROM observation WHERE p=${hostPartition(hostId)}
      AND source='host-status' AND event_id=${boot}
      ORDER BY revision DESC LIMIT 1`,
  );
  if (!row) return undefined;
  const { payload } = parseStoredJson(row.details) as {
    payload?: StatusSample;
  };
  if (payload?.degraded !== true) return undefined;
  const { availableSlots, activeAttempts } = payload;
  return { availableSlots, activeAttempts };
}

function loadOf(db: Queries, host: Host, nowMs: number): HostLoad {
  const { hostId, boot, grantRevision } = host;
  const held = first<{ n: bigint }>(
    db,
    sql`SELECT count(*) AS n FROM attempt WHERE p='work' AND host_id=${hostId} AND terminal IS NULL`,
  );
  const pending = db.all<PendingOffer>(
    sql`SELECT work_id,host_id,boot,grant_rev,payload FROM offer
      WHERE p='work' AND host_id=${hostId} AND status='pending' AND expires_ms>${nowMs}`,
  );
  return {
    ready: hostGrantMatches(db, "work", { hostId, boot, grantRevision, nowMs }),
    held: storedInteger(held?.n ?? 0n, "held attempts"),
    waiting: pending.filter((offer) => claimable(db, offer, nowMs)).length,
    capacity: reportedCapacity(db, host),
  };
}

export function hostLoadOperations(read: Queries, now: () => number) {
  const askedAt = new Map<string, number>();
  return {
    /** Each host's load, read at one moment. */
    hostLoads(hosts: readonly Host[]): ReadonlyMap<string, HostLoad> {
      return readQuery(() => {
        const nowMs = safeInteger(now(), "Hub clock");
        return new Map(
          hosts.map((host) => [host.hostId, loadOf(read, host, nowMs)]),
        );
      });
    },

    /** How recently each host let an offer go unclaimed since the last claim. */
    expiredOfferTurns(workId: string): ReadonlyMap<string, number> {
      return readQuery(() => {
        const nowMs = safeInteger(now(), "Hub clock");
        const rows = read.all<{ host_id: string; evaluation: bigint }>(
          sql`SELECT host_id, MAX(evaluation) AS evaluation FROM offer
            WHERE p='work' AND work_id=${workId} AND status IN ('pending','invalidated')
              AND expires_ms <= ${nowMs} AND evaluation > COALESCE((
                SELECT MAX(evaluation) FROM offer
                WHERE p='work' AND work_id=${workId} AND status='claimed'
              ), 0)
            GROUP BY host_id`,
        );
        return new Map(
          rows.map(({ host_id, evaluation }) => [
            host_id,
            storedInteger(evaluation, "offer.evaluation", 1),
          ]),
        );
      });
    },

    /** The host of the work's latest attempt, or of the one that opened the
     * pull request, which a round or follow-up of it prefers. */
    lastHostOf: (workId: string): string | undefined =>
      readQuery(
        () =>
          first<{ host_id: string }>(
            read,
            sql`SELECT host_id FROM (
                SELECT host_id,1 AS own,attempt_no FROM attempt
                  WHERE p='work' AND work_id=${workId}
                UNION ALL SELECT a.host_id,0,a.attempt_no FROM effect AS e
                  JOIN attempt AS a ON a.p=e.p AND a.work_id=e.work_id
                    AND a.attempt_no=e.attempt_no WHERE ${opensPull(workId)})
              ORDER BY own DESC,attempt_no DESC LIMIT 1`,
          )?.host_id,
      ),

    /** A host asked for its feed now. */
    feedAsked(hostId: string): void {
      askedAt.set(hostId, safeInteger(now(), "Hub clock"));
    },

    /** When the host last asked for its feed since this Hub started. */
    feedAskedAt: (hostId: string): number | undefined => askedAt.get(hostId),
  };
}
