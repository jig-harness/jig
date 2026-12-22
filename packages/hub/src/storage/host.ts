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

function recordHostObservation<Result>(
  mutate: Mutate<Result>,
  now: (() => number) | undefined,
  request: CheckedHost,
  source: "host-status" | "host-ack",
  revision: number,
  payload: HostStatusRequest["payload"] | HostAckRequest["payload"],
) {
  const partition = hostPartition(request.hostId);
  const body = canonicalJson({ version: 1, payload });
  return mutate(partition, ["directory"], (tx) => {
    const host = decidedNow(request, now);
    if (!hostGrantMatches(tx, partition, host))
      return refuse("grant-unavailable");
    const prior = first<{ revision: bigint; details: string }>(
      tx,
      sql`SELECT revision,details FROM observation
      WHERE p=${partition} AND source=${source} AND event_id=${host.boot}
      ORDER BY revision DESC LIMIT 1`,
    );
    if (prior) {
      const previous = storedInteger(
        prior.revision,
        "host observation revision",
        1,
      );
      if (previous > revision)
        return source === "host-status" ? refuse("stale-revision") : unchanged;
      if (previous === revision)
        return prior.details === body ? unchanged : refuse("revision-conflict");
    }
    const occurred =
      "sampledAtMs" in payload ? payload.sampledAtMs : host.nowMs;
    tx.run(sql`INSERT INTO observation(p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,host_id,details)
      VALUES (${partition},${source},${host.boot},${revision},${host.boot},${occurred},${host.nowMs},'complete',${host.hostId},${body})`);
    if (source === "host-status")
      tx.run(sql`INSERT INTO stream_delta (p,audience,stream_seq,part,revision,binding,delta)
        SELECT p,'dispatcher',applied_seq+1,0,${revision},${host.hostId},${body}
        FROM partition_head WHERE p=${partition}`);
    return changed;
  });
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
    sql`SELECT details FROM observation WHERE p=${hostPartition(hostId)}
      AND source='host-status' ORDER BY observed_ms DESC,revision DESC LIMIT 1`,
  );
  if (!row) return { skipped: [] };
  const { payload } = parseStoredJson(row.details) as {
    payload: HostStatusRequest["payload"];
  };
  const skipped = (payload.accountWalls ?? [])
    .filter(
      ({ state, resetsAtMs }) =>
        state === "exhausted" && (resetsAtMs === null || resetsAtMs > nowMs),
    )
    .map(({ provider, resetsAtMs }) => ({
      name: provider,
      untilMs: resetsAtMs,
    }));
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
) {
  return {
    recordHostStatus(host: CheckedHost, request: HostStatusRequest) {
      if (!isHostStatusRequest(request))
        throw new HubStorageError("invalid-input", "invalid host status");
      return recordHostObservation(
        mutate,
        now,
        host,
        "host-status",
        request.payload.hostSampleSeq,
        storedStatus(request.payload),
      );
    },

    acknowledgeHostFeed(host: CheckedHost, request: HostAckRequest) {
      if (!isHostAckRequest(request))
        throw new HubStorageError("invalid-input", "invalid host checkpoint");
      return recordHostObservation(
        mutate,
        now,
        host,
        "host-ack",
        request.payload.streamSeq,
        request.payload,
      );
    },
  };
}
