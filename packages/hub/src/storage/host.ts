import {
  type HostAckRequest,
  type HostStatusRequest,
  isHostAckRequest,
  isHostStatusRequest,
  unplacedReason,
} from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import {
  changed,
  first,
  HubStorageError,
  type Mutate,
  type Queries,
  refuse,
  storedInteger,
  unchanged,
} from "./connection.ts";
import { lastReports } from "./host-reports.ts";
import { payerWalls } from "./launch-payer.ts";
import {
  canonicalJson,
  type CheckedHost,
  decidedNow,
  hostGrantMatches,
  hostPartition,
  parseStoredJson,
} from "./records.ts";

type StatusPayload = HostStatusRequest["payload"];

/** A whole percent. A used share is never shown full before it is. */
const whole = (value: number | null, round: (value: number) => number) =>
  value === null ? null : round(value);

/** A host may report a fractional percent, and stored JSON holds integers
 * only, so its account windows keep whole percents. */
function storedStatus(payload: StatusPayload): StatusPayload {
  if (!payload.accountBudgets) return payload;
  return {
    ...payload,
    accountBudgets: payload.accountBudgets.map((account) => ({
      ...account,
      windows: account.windows.map((window) => ({
        ...window,
        usedPercent: whole(window.usedPercent, Math.floor),
        reservePercent: whole(window.reservePercent, Math.round),
      })),
    })),
  };
}

/** Who may acknowledge the position carried by a verified feed cursor. */
export interface HostCheckpoint {
  readonly hostId: string;
  readonly boot: string;
  readonly grantRevision: number;
  readonly recoveryEpoch: number;
  readonly streamSeq: number;
}

type VerifyCheckpoint = (cursor: string) => HostCheckpoint | undefined;

/** Whether a verified cursor is the asking process's, under its grant and the
 * recovery epoch, at the acknowledged position. */
export function checkpointNamed(
  mark: HostCheckpoint | undefined,
  expected: HostCheckpoint,
): boolean {
  return (
    mark?.hostId === expected.hostId &&
    mark.boot === expected.boot &&
    mark.grantRevision === expected.grantRevision &&
    mark.recoveryEpoch === expected.recoveryEpoch &&
    mark.streamSeq === expected.streamSeq
  );
}

/** The active process's last accepted report, including work-specific walls. */
export function latestHostSample(
  db: Queries,
  { hostId, boot }: Pick<CheckedHost, "hostId" | "boot">,
) {
  const row = first<{ details: string }>(
    db,
    sql`SELECT details FROM observation
    WHERE p=${hostPartition(hostId)} AND source='host-status' AND event_id=${boot}
    ORDER BY revision DESC LIMIT 1`,
  );
  return (
    row &&
    (parseStoredJson(row.details) as { payload: HostStatusRequest["payload"] })
      .payload
  );
}

/** A runner that its host passes over. */
export interface SkippedRunner {
  readonly name: string;
  /** When its account's limit ends, or null while its sign-in fails. */
  readonly untilMs: number | null;
  /** Why its account may not pay, when that is the cause and no time ends it. */
  readonly payerRefusal?: string;
}

/** What a host says of an offered work now, by its newest word: the runners it
 * passes over, and why none of them takes this one. */
export function hostWord(
  db: Queries,
  hostId: string,
  offered: string,
  nowMs: number,
): { skipped: SkippedRunner[]; unplaced?: string } {
  const row = first<{ details: string }>(
    db,
    sql`SELECT o.details FROM ${lastReports(hostId)}
      ORDER BY o.observed_ms DESC,o.revision DESC LIMIT 1`,
  );
  if (!row) return { skipped: [] };
  const { payload } = parseStoredJson(row.details) as {
    payload: HostStatusRequest["payload"];
  };
  const walls = payload.accountWalls ?? [];
  const barred = payerWalls(db, hostId, walls, nowMs);
  const skipped = walls
    .filter(
      ({ state, resetsAtMs }) =>
        state === "exhausted" && (resetsAtMs === null || resetsAtMs > nowMs),
    )
    .map(({ provider, resetsAtMs }) => {
      const refused = barred.get(provider);
      return {
        name: provider,
        untilMs: resetsAtMs,
        ...(refused ? { payerRefusal: refused.reason } : {}),
      };
    });
  const unplaced = payload.unplacedWork?.find(
    ({ workId }) => workId === offered,
  )?.reason;
  return {
    skipped,
    ...(unplaced ? { unplaced: unplacedReason(unplaced) } : {}),
  };
}

export function hostOperations<Result>(
  mutate: Mutate<Result>,
  now?: () => number,
  recoveryEpoch = 0,
) {
  return {
    recordHostStatus(request: CheckedHost, message: HostStatusRequest) {
      if (!isHostStatusRequest(message))
        throw new HubStorageError("invalid-input", "invalid host status");
      const partition = hostPartition(request.hostId);
      const payload = storedStatus(message.payload);
      const { hostSampleSeq: revision, sampledAtMs } = payload;
      const body = canonicalJson({ version: 1, payload });
      return mutate(partition, ["directory"], (tx) => {
        const host = decidedNow(request, now);
        if (!hostGrantMatches(tx, partition, host))
          return refuse("grant-unavailable");
        const prior = first<{ revision: bigint; details: string }>(
          tx,
          sql`SELECT revision,details FROM observation
            WHERE p=${partition} AND source='host-status' AND event_id=${host.boot}
            ORDER BY revision DESC LIMIT 1`,
        );
        if (prior) {
          const previous = storedInteger(
            prior.revision,
            "host sample revision",
            1,
          );
          if (previous > revision) return refuse("stale-revision");
          if (previous === revision)
            return prior.details === body
              ? unchanged
              : refuse("revision-conflict");
        }
        tx.run(sql`INSERT INTO observation(p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,host_id,details)
          VALUES (${partition},'host-status',${host.boot},${revision},${host.boot},${sampledAtMs},${host.nowMs},'complete',${host.hostId},${body})`);
        tx.run(sql`INSERT INTO stream_delta (p,audience,stream_seq,part,revision,binding,delta)
          SELECT p,'dispatcher',applied_seq+1,0,${revision},${host.hostId},${body}
          FROM partition_head WHERE p=${partition}`);
        return changed;
      });
    },

    acknowledgeHostFeed(
      request: CheckedHost,
      message: HostAckRequest,
      verify?: VerifyCheckpoint,
    ) {
      if (!isHostAckRequest(message))
        throw new HubStorageError("invalid-input", "invalid host checkpoint");
      const partition = hostPartition(request.hostId);
      const { cursor, streamSeq } = message.payload;
      const { hostId, boot, grantRevision } = request;
      return mutate(partition, ["directory"], (tx) => {
        const host = decidedNow(request, now);
        if (!hostGrantMatches(tx, partition, host))
          return refuse("grant-unavailable");
        const expected = { hostId, boot, grantRevision, recoveryEpoch };
        if (!checkpointNamed(verify?.(cursor), { ...expected, streamSeq }))
          return refuse("invalid-cursor");
        // Earlier checkpoint formats carried no verified grant or epoch.
        const stream = canonicalJson([boot, grantRevision, recoveryEpoch]);
        if (
          first(
            tx,
            sql`SELECT 1 FROM observation WHERE p=${partition}
          AND source='host-ack' AND event_id=${stream} AND revision>=${streamSeq}`,
          )
        )
          return unchanged;
        const body = canonicalJson({ version: 1, streamSeq });
        tx.run(sql`INSERT INTO observation(p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,host_id,details)
          VALUES (${partition},'host-ack',${stream},${streamSeq},${boot},${host.nowMs},${host.nowMs},'complete',${hostId},${body})`);
        return changed;
      });
    },
  };
}
