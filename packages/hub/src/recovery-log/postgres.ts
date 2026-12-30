import type { SQL } from "bun";
import {
  appendEvidenceItems,
  cloneAppendEvidence,
  totalEvidenceBytes,
} from "./evidence-list.ts";
import {
  addedPartitionKind,
  type CoordinatorRow,
  decodeFence,
  decodeHead,
  digestBytes,
  type EntryRow,
  failure,
  type HeadRow,
  matchesFence,
  success,
  synchronousValue,
  validAdvance,
  validDigest,
  validEvidenceKey,
  validateAppend,
  validateEvidence,
  validFence,
  validPurgeMarker,
  validTail,
  validText,
  tailVerifier,
} from "./integrity.ts";
import { verifyRetainedChain } from "./postgres-chain.ts";
import type {
  AppendRecoveryEntry,
  HostedRecoveryLog,
  RecoveryCoordinatorPort,
  RecoveryEvidence,
  RecoveryPurgeMarker,
  RecoveryResult,
  RecoveryFence,
  ReadRecoveryTail,
  RecoveryCheckpoint,
} from "./port.ts";

type PostgresOptions = {
  readonly timeoutMs?: number;
  readonly ca?: string | Bun.BunFile;
  readonly maxTailBytes?: number;
  readonly onDiagnostic?: (event: {
    readonly kind: "deadline" | "database-error";
    readonly code?: string;
  }) => void;
};
type Connection = { close(): Promise<void> };

class RecoveryLogConfigurationError extends Error {
  readonly code = "invalid-recovery-anchor-configuration";
}

/** Takes a refused routine's answer out of the transaction it rolls back. */
class RefusedWrite extends Error {
  readonly result: string | undefined;

  constructor(result: string | undefined) {
    super("The recovery anchor refused a write");
    this.result = result;
  }
}

const refusals = [
  "stale-fence",
  "checkpoint-mismatch",
  "unknown-head",
  "history-gap",
  "payload-missing",
  "payload-digest-mismatch",
  "evidence-purged",
  "unsupported-version",
  "duplicate-operation",
  "invalid-input",
] as const;

function refusal(code: string | undefined) {
  return failure(refusals.find((refusal) => refusal === code) ?? "unavailable");
}

function anchorUrl(url: string | URL) {
  const address = String(url);
  if (!URL.canParse(address)) {
    throw new RecoveryLogConfigurationError("Invalid recovery anchor URL");
  }
  const parsed = new URL(address);
  if (!["postgresql:", "postgres:"].includes(parsed.protocol)) {
    throw new RecoveryLogConfigurationError(
      "The recovery anchor requires a PostgreSQL connection URL",
    );
  }
  const { hostname } = parsed;
  if (!/^[a-z0-9._-]+$/i.test(hostname) && !hostname.startsWith("[")) {
    throw new RecoveryLogConfigurationError(
      "The recovery anchor requires a single TCP hostname or address",
    );
  }
  return parsed;
}

function pinTransport(parsed: URL, options: PostgresOptions) {
  const { hostname } = parsed;
  const loopback = hostname === "127.0.0.1" || hostname === "[::1]";
  const mode = parsed.searchParams.get("sslmode");
  const verifyServer =
    !loopback || mode === "verify-full" || options.ca !== undefined;
  const sslMode = verifyServer ? "verify-full" : "disable";
  if (
    parsed.searchParams.size !== Number(mode !== null) ||
    (mode !== null && mode !== sslMode)
  ) {
    throw new RecoveryLogConfigurationError(
      "The recovery anchor URL only accepts sslmode=verify-full or loopback sslmode=disable",
    );
  }
  // Pin the SQL driver's mode even when its environment selects another mode.
  parsed.search = `?sslmode=${sslMode}`;
  return verifyServer;
}

/** What an entry counts for against the tail limit, as `fetchTailPage` adds it
 * up. */
function entryBytes({
  opId,
  retryKey,
  decidedTransition,
  payload,
}: AppendRecoveryEntry): number {
  return (
    payload.byteLength +
    Buffer.byteLength(opId) +
    Buffer.byteLength(retryKey ?? "") +
    Buffer.byteLength(decidedTransition) +
    256
  );
}

function recoveryLimits(options: PostgresOptions) {
  const timeoutMs = options.timeoutMs ?? 5_000;
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > 2_147_483_647
  ) {
    throw new RecoveryLogConfigurationError("Invalid recovery anchor timeout");
  }
  const maxTailBytes = options.maxTailBytes ?? 64 * 1024 * 1024;
  if (!Number.isSafeInteger(maxTailBytes) || maxTailBytes <= 0) {
    throw new RecoveryLogConfigurationError("Invalid recovery tail byte limit");
  }
  return { timeoutMs, maxTailBytes };
}

export function parseRecoveryConnection(
  url: string | URL,
  options: PostgresOptions = {},
) {
  const parsed = anchorUrl(url);
  const verifyServer = pinTransport(parsed, options);
  const username = decodeURIComponent(parsed.username);
  const password = decodeURIComponent(parsed.password);
  const database = decodeURIComponent(parsed.pathname.slice(1));
  if (!validText(username) || !validText(database)) {
    throw new RecoveryLogConfigurationError(
      "The recovery anchor URL must name its database and login role",
    );
  }
  return { parsed, verifyServer, username, password, database };
}

function open(url: string | URL, options: PostgresOptions) {
  const { parsed, verifyServer, username, password, database } =
    parseRecoveryConnection(url, options);
  const { timeoutMs, maxTailBytes } = recoveryLimits(options);
  const connect = () =>
    new Bun.SQL(parsed, {
      username,
      password: () => password,
      database,
      connectionTimeout: Math.ceil(timeoutMs / 1_000),
      bigint: true,
      tls: verifyServer ? { rejectUnauthorized: true, ca: options.ca } : false,
    });

  const db = connect();
  let closed = false;
  function diagnose(kind: "deadline" | "database-error", error?: unknown) {
    const { code: driverCode, errno } = (error ?? {}) as Record<
      string,
      unknown
    >;
    // Only the server gives a five-character code, and it says more.
    const code = typeof errno === "string" ? errno : driverCode;
    try {
      options.onDiagnostic?.({
        kind,
        ...(typeof code === "string" &&
        /^(?:[0-9A-Z]{5}|ERR_POSTGRES_[A-Z_]+)$/.test(code)
          ? { code }
          : {}),
      });
    } catch {
      // The diagnostic sink cannot change the operation's failure semantics.
    }
  }

  async function bounded<T>(
    work: (
      signal: AbortSignal,
      connection: SQL,
      /** Starts the limit again: a long read is bounded page by page. */
      nextPage: () => void,
    ) => Promise<RecoveryResult<T>>,
  ): Promise<RecoveryResult<T>> {
    if (closed) return failure("unavailable");
    const deadline = new AbortController();
    const limit = Promise.withResolvers<RecoveryResult<T>>();
    let connection: Bun.ReservedSQL | undefined;
    let backend: { pid: number; started: string } | undefined;
    const arm = () =>
      setTimeout(() => {
        deadline.abort();
        limit.resolve(failure("unavailable"));
        diagnose("deadline");
        if (connection) void disconnect(connection, backend);
      }, timeoutMs);
    let timer = arm();
    const nextPage = () => {
      if (deadline.signal.aborted) return;
      clearTimeout(timer);
      timer = arm();
    };
    const operation = async () => {
      try {
        connection = await db.reserve({ signal: deadline.signal });
        if (deadline.signal.aborted) {
          await connection.close({ timeout: 0 });
          return failure("unavailable");
        }
        [backend] = await connection<{ pid: number; started: string }[]>`
          SELECT pid, backend_start::text AS started FROM pg_stat_activity
          WHERE pid = pg_backend_pid()
        `;
        if (!backend || deadline.signal.aborted) return failure("unavailable");
        return await work(deadline.signal, connection, nextPage);
      } catch (error) {
        diagnose("database-error", error);
        return failure("unavailable");
      } finally {
        if (!deadline.signal.aborted) await connection?.release();
      }
    };
    try {
      return await Promise.race([operation(), limit.promise]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function disconnect(
    connection: Bun.ReservedSQL,
    backend: { pid: number; started: string } | undefined,
  ) {
    // A disconnected backend can remain in SyncRep with locks held. Termination
    // releases those locks, but any COMMIT already sent has an unknown outcome.
    const cleanup = connect();
    const timer = setTimeout(
      () => void cleanup.close({ timeout: 0 }),
      timeoutMs,
    );
    try {
      if (backend) {
        await cleanup`
          SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE pid = ${backend.pid} AND backend_start::text = ${backend.started}
        `;
      }
    } catch (error) {
      diagnose("database-error", error);
    } finally {
      clearTimeout(timer);
      await Promise.allSettled([
        cleanup.close({ timeout: 0 }),
        connection.close({ timeout: 0 }),
      ]);
    }
  }

  /** Commits only what every routine in `run` accepted. A refusal rolls back. */
  async function write(
    connection: SQL,
    deadline: AbortSignal,
    run: (query: Bun.TransactionSQL) => Promise<string | undefined>,
  ) {
    try {
      return await connection.begin(
        "isolation level read committed",
        async (query) => {
          if (deadline.aborted) return undefined;
          await query`SET LOCAL synchronous_commit TO 'on'`;
          // A server-side timeout during synchronous COMMIT can acknowledge a local-only commit.
          await query`SET LOCAL statement_timeout TO '0'`;
          await query`SELECT set_config('lock_timeout', ${`${timeoutMs}ms`}, true)`;
          if (deadline.aborted) return undefined;
          const result = await run(query);
          if (result !== "ok" && !validDigest(result ?? ""))
            throw new RefusedWrite(result);
          return result;
        },
      );
    } catch (error) {
      if (error instanceof RefusedWrite) return error.result;
      throw error;
    }
  }

  return {
    bounded,
    write,
    maxTailBytes,
    close: () => {
      closed = true;
      return db.close({ timeout: 0 });
    },
  };
}

async function coordinator(
  db: SQL,
  instanceId: string,
): Promise<RecoveryResult<RecoveryFence>> {
  const [row] = await db<(Partial<CoordinatorRow> & { standby: boolean })[]>`
    SELECT pg_is_in_recovery() AS standby, c.instance_id, c.coordinator_fence_token, c.recovery_epoch
    FROM (SELECT 1) AS probe LEFT JOIN public.coordinator AS c ON c.instance_id = ${instanceId}
  `;
  if (!row || row.standby) return failure("unavailable");
  if (row.instance_id == null) return failure("unknown-head");
  const fence = decodeFence(row as CoordinatorRow);
  return fence ? success(fence) : failure("invalid-anchor-evidence");
}

function fetchTailPage(
  query: Bun.TransactionSQL,
  { instanceId, partition }: ReadRecoveryTail,
  cursor: number | null,
  maxTailBytes: number,
) {
  return query<(EntryRow & { size: bigint })[]>`
      WITH page AS (
        SELECT entry.*, payload.bytes,
          (coalesce(octet_length(payload.bytes), 0)::bigint + octet_length(entry.op_id)
            + coalesce(octet_length(entry.retry_key), 0) + octet_length(entry.decided_transition)
            + 256) AS size
        FROM public.recovery_entry AS entry
        LEFT JOIN public.recovery_payload AS payload
          ON payload.instance_id = entry.instance_id AND payload.digest = entry.payload_digest
        WHERE entry.instance_id = ${instanceId} AND entry.p = ${partition} AND (${cursor}::bigint IS NULL OR entry.seq > ${cursor}::bigint)
        ORDER BY entry.seq LIMIT 32
      ), budget AS (
        SELECT *, sum(size) OVER (ORDER BY seq) AS page_bytes, row_number() OVER (ORDER BY seq) AS slot
        FROM page
      )
      SELECT seq, coordinator_fence_token, prev_seq, prev_digest, entry_digest, version,
        CASE WHEN size <= ${maxTailBytes} THEN op_id END AS op_id,
        CASE WHEN size <= ${maxTailBytes} THEN retry_key END AS retry_key,
        payload_digest,
        CASE WHEN size <= ${maxTailBytes} THEN decided_transition END AS decided_transition,
        CASE WHEN size <= ${maxTailBytes} THEN bytes END AS bytes,
        size
      FROM budget WHERE slot = 1 OR page_bytes <= ${maxTailBytes}
      ORDER BY seq
    `;
}

async function* tailRows(
  query: Bun.TransactionSQL,
  deadline: AbortSignal,
  request: ReadRecoveryTail,
  maxTailBytes: number,
  nextPage: () => void,
) {
  // Start at the checkpoint's own entry, which the verifier checks.
  let cursor: number | null =
    request.localHead.seq > 0 ? request.localHead.seq - 1 : null;
  while (!deadline.aborted) {
    nextPage();
    const rows = await fetchTailPage(query, request, cursor, maxTailBytes);
    if (rows.length === 0) return;
    for (const row of rows) {
      yield row;
      cursor = Number(row.seq);
    }
  }
}

async function readVerifiedTail(
  query: Bun.TransactionSQL,
  deadline: AbortSignal,
  request: ReadRecoveryTail,
  head: RecoveryCheckpoint,
  maxTailBytes: number,
  nextPage: () => void,
) {
  // The entries up to the checkpoint are verified inside PostgreSQL, and those
  // from the checkpoint on, which replay needs, as they arrive.
  const retained = await verifyRetainedChain(
    query,
    deadline,
    request,
    nextPage,
  );
  if (!retained.ok) return retained;
  const verifier = tailVerifier(request, head, true);
  let tailBytes = 0;
  for await (const row of tailRows(
    query,
    deadline,
    request,
    maxTailBytes,
    nextPage,
  )) {
    const size = Number(row.size);
    if (size > maxTailBytes)
      return failure("tail-limit-exceeded", Number(row.seq));
    const checked = verifier.add(row);
    if (!checked.ok) return checked;
    if (checked.value.seq > request.localHead.seq) tailBytes += size;
    if (tailBytes > maxTailBytes)
      return failure("tail-limit-exceeded", checked.value.seq);
  }
  return deadline.aborted ? failure("unavailable") : verifier.finish();
}

export function openPostgresRecoveryLog(
  url: string | URL,
  options: PostgresOptions = {},
): HostedRecoveryLog & Connection {
  const { bounded, write, close, maxTailBytes } = open(url, options);
  const fencedRead = <T>(
    expected: RecoveryFence,
    read: (query: Bun.TransactionSQL) => Promise<RecoveryResult<T>>,
  ) =>
    bounded((deadline, db) =>
      db.begin("isolation level repeatable read read only", async (query) => {
        if (!validFence(expected)) return failure("invalid-input");
        if (deadline.aborted) return failure("unavailable");
        const active = await coordinator(query, expected.instanceId);
        if (!active.ok) return active;
        if (!matchesFence(active.value, expected))
          return failure("stale-fence");
        return read(query);
      }),
    );
  return {
    close,
    // Each call takes a new connection when the last one broke.
    isStopped: () => false,
    async append(input) {
      const request = cloneAppendEvidence(input);
      const invalid = validateAppend(request);
      if (invalid) return failure(invalid);
      // An entry that no recovery can read back must never be written.
      if (
        entryBytes(request) > maxTailBytes ||
        totalEvidenceBytes(request) > maxTailBytes
      )
        return failure("tail-limit-exceeded");
      return bounded(async (deadline, db) => {
        const {
          instanceId,
          partition,
          coordinatorFenceToken,
          recoveryEpoch,
          expectedPrevSeq,
          expectedPrevDigest,
          version,
          opId,
          retryKey,
          payloadDigest,
          payload,
          decidedTransition,
        } = request;
        const items = appendEvidenceItems(request);

        const stored = await write(db, deadline, async (query) => {
          const [row] = await query<{ result: string }[]>`
            SELECT public.recovery_store_payload(
              ${instanceId}, ${coordinatorFenceToken}::bigint, ${recoveryEpoch}::bigint,
              ${payloadDigest}, ${payload}::bytea
            ) AS result
          `;
          return row?.result;
        });
        if (stored !== "ok" || deadline.aborted) return refusal(stored);

        const storeEvidenceRows = async (query: Bun.TransactionSQL) => {
          for (const item of items) {
            const [checked] = await query<{ result: string }[]>`
              SELECT public.recovery_store_evidence(
                ${instanceId}, ${coordinatorFenceToken}::bigint, ${recoveryEpoch}::bigint,
                ${item.objectId}, ${item.revision}::bigint, ${item.digest}, ${item.bytes}::bytea
              ) AS result
            `;
            if (checked?.result !== "ok") return checked?.result;
            if (deadline.aborted) return undefined;
          }
          return "ok";
        };

        // All evidence rows commit with the entry that names them or not at all.
        // Stored alone, no purge could reach them.
        const digest = await write(db, deadline, async (query) => {
          const evResult = await storeEvidenceRows(query);
          if (evResult !== "ok") return evResult;
          const [row] = await query<{ result: string }[]>`
            SELECT public.recovery_append(
              ${instanceId}, ${partition}, ${coordinatorFenceToken}::bigint, ${recoveryEpoch}::bigint,
              ${expectedPrevSeq}::bigint, ${expectedPrevDigest}, ${version}::integer, ${opId},
              ${retryKey}::text, ${payloadDigest}, ${decidedTransition}
            ) AS result
          `;
          return row?.result;
        });
        return digest !== undefined && validDigest(digest)
          ? success({ seq: expectedPrevSeq + 1, digest })
          : refusal(digest);
      });
    },
    // The server itself checks the retained payloads, with their entries.
    checkPayloads: async () => undefined,
    async readTail(input) {
      const request = { ...input, localHead: { ...input.localHead } };
      if (!validTail(request)) return failure("invalid-input");
      return bounded((deadline, db, nextPage) => {
        return db.begin(
          "isolation level repeatable read read only",
          async (query) => {
            if (deadline.aborted) return failure("unavailable");
            const { instanceId, partition } = request;
            const active = await coordinator(query, instanceId);
            if (!active.ok) return active;
            if (!matchesFence(active.value, request))
              return failure("stale-fence");
            const [row] = await query<HeadRow[]>`
            SELECT seq, digest FROM public.anchor_head
            WHERE instance_id = ${instanceId} AND p = ${partition}
          `;
            const head = decodeHead(row);
            if (!row) return failure("unknown-head");
            if (!head) return failure("invalid-anchor-evidence");
            if (request.localHead.seq > head.seq)
              return failure("local-ahead", request.localHead.seq);
            return readVerifiedTail(
              query,
              deadline,
              request,
              head,
              maxTailBytes,
              nextPage,
            );
          },
        );
      });
    },
    async readPartitions(input) {
      const expected = { ...input };
      return fencedRead(expected, async (query) => {
        const rows = await query<{ p: string }[]>`
          SELECT p FROM public.anchor_head WHERE instance_id=${expected.instanceId} ORDER BY p COLLATE "C"
        `;
        return rows.every(({ p }) => validText(p))
          ? success(rows.map(({ p }) => p))
          : failure("invalid-anchor-evidence");
      });
    },
    async addPartition(input, partition) {
      const expected = { ...input };
      if (!validFence(expected) || !addedPartitionKind(partition))
        return failure("invalid-input");
      return bounded(async (deadline, db) => {
        const result = await write(db, deadline, async (query) => {
          const [row] = await query<{ result: string }[]>`
            SELECT public.recovery_add_partition(
              ${expected.instanceId}, ${expected.coordinatorFenceToken}::bigint, ${expected.recoveryEpoch}::bigint,
              ${partition}
            ) AS result
          `;
          return row?.result;
        });
        return result === "ok" ? success(undefined) : refusal(result);
      });
    },
    async recordRun(input, stoppedCommits) {
      const expected = { ...input };
      if (
        !validFence(expected) ||
        (stoppedCommits !== null &&
          (!Number.isSafeInteger(stoppedCommits) || stoppedCommits < 0))
      )
        return failure("invalid-input");
      return bounded(async (deadline, db) => {
        const result = await write(db, deadline, async (query) => {
          const [row] = await query<{ result: string }[]>`
            SELECT public.recovery_record_run(
              ${expected.instanceId}, ${expected.coordinatorFenceToken}::bigint, ${expected.recoveryEpoch}::bigint,
              ${stoppedCommits}::bigint
            ) AS result
          `;
          return row?.result;
        });
        return result === "ok" ? success(undefined) : refusal(result);
      });
    },
    async withCurrentFence(input, emit) {
      const expected = { ...input };
      if (!validFence(expected)) return failure("invalid-input");
      return bounded((deadline, db) =>
        db.begin(async (query) => {
          const [row] = await query<{ result: string }[]>`
          SELECT public.recovery_hold_fence(
            ${expected.instanceId}, ${expected.coordinatorFenceToken}::bigint, ${expected.recoveryEpoch}::bigint
          ) AS result
        `;
          if (deadline.aborted) return failure("unavailable");
          return row?.result === "ok"
            ? synchronousValue(emit)
            : refusal(row?.result);
        }),
      );
    },
    async readEvidence(input, evidenceKey) {
      const expected = { ...input };
      const key = { ...evidenceKey };
      if (!validEvidenceKey(key)) return failure("invalid-input");
      return fencedRead(expected, async (query) => {
        const [row] = await query<{ digest: string; bytes: Uint8Array }[]>`
          SELECT e.digest,e.bytes FROM public.recovery_evidence AS e
          WHERE e.instance_id=${expected.instanceId} AND e.object_id=${key.objectId} AND e.revision=${key.revision}::bigint
            AND NOT EXISTS (SELECT 1 FROM public.purge_marker AS m WHERE m.instance_id=e.instance_id
              AND m.object_id=e.object_id AND m.through_rev>=e.revision)
        `;
        if (!row) return success(undefined);
        return digestBytes(row.bytes) === row.digest
          ? success({ ...key, ...row })
          : failure("payload-digest-mismatch");
      });
    },
    async readEvidencePrefix(input, prefix) {
      const expected = { ...input };
      if (!validText(prefix)) return failure("invalid-input");
      return fencedRead(expected, async (query) => {
        const rows = await query<
          {
            object_id: string;
            revision: bigint | number;
            digest: string;
            bytes: Uint8Array;
          }[]
        >`
          SELECT e.object_id,e.revision,e.digest,e.bytes FROM public.recovery_evidence AS e
          WHERE e.instance_id=${expected.instanceId} AND starts_with(e.object_id, ${prefix})
            AND NOT EXISTS (SELECT 1 FROM public.purge_marker AS m WHERE m.instance_id=e.instance_id
              AND m.object_id=e.object_id AND m.through_rev>=e.revision)
          ORDER BY e.object_id COLLATE "C", e.revision
        `;
        return success(
          rows.map((row) => ({
            objectId: row.object_id,
            revision: Number(row.revision),
            digest: row.digest,
            bytes: row.bytes,
          })),
        );
      });
    },
    async storeEvidence(input, evidence: RecoveryEvidence) {
      const expected = { ...input };
      const item: RecoveryEvidence = {
        objectId: evidence.objectId,
        revision: evidence.revision,
        digest: evidence.digest,
        bytes:
          evidence.bytes instanceof Uint8Array
            ? new Uint8Array(evidence.bytes)
            : evidence.bytes,
      };
      if (!validFence(expected)) return failure("invalid-input");
      const invalid = validateEvidence(item);
      if (invalid) return failure(invalid);
      return bounded(async (deadline, db) => {
        const result = await write(db, deadline, async (query) => {
          const [row] = await query<{ result: string }[]>`
            SELECT public.recovery_store_evidence(
              ${expected.instanceId}, ${expected.coordinatorFenceToken}::bigint, ${expected.recoveryEpoch}::bigint,
              ${item.objectId}, ${item.revision}::bigint, ${item.digest}, ${item.bytes}::bytea
            ) AS result
          `;
          return row?.result;
        });
        return result === "ok" ? success(undefined) : refusal(result);
      });
    },
    async readPurgeMarkers(input) {
      const expected = { ...input };
      return fencedRead(expected, async (query) => {
        const rows = await query<{ object_id: string; through_rev: bigint }[]>`
          SELECT object_id,through_rev FROM public.purge_marker WHERE instance_id=${expected.instanceId} ORDER BY object_id COLLATE "C"
        `;
        const markers: RecoveryPurgeMarker[] = rows.map(
          ({ object_id, through_rev }) => ({
            objectId: object_id,
            throughRevision: Number(through_rev),
          }),
        );
        return markers.every(validPurgeMarker)
          ? success(markers)
          : failure("invalid-anchor-evidence");
      });
    },
    async purgeEvidence(input, marker) {
      const expected = { ...input };
      const purge = { ...marker };
      if (!validFence(expected) || !validPurgeMarker(purge))
        return failure("invalid-input");
      return bounded(async (deadline, db) => {
        const result = await write(db, deadline, async (query) => {
          const [row] = await query<{ result: string }[]>`
            SELECT public.recovery_purge_evidence(
              ${expected.instanceId}, ${expected.coordinatorFenceToken}::bigint, ${expected.recoveryEpoch}::bigint,
              ${purge.objectId}, ${purge.throughRevision}::bigint
            ) AS result
          `;
          return row?.result;
        });
        return result === "ok" ? success(undefined) : refusal(result);
      });
    },
  };
}

export function openPostgresRecoveryCoordinator(
  url: string | URL,
  options: PostgresOptions = {},
): RecoveryCoordinatorPort & Connection {
  const { bounded, write, close } = open(url, options);
  return {
    close,
    async readCoordinator(instanceId) {
      return bounded(async (_deadline, db) => {
        if (!validText(instanceId)) return failure("invalid-input");
        return coordinator(db, instanceId);
      });
    },
    async readRun(instanceId) {
      return bounded(async (_deadline, db) => {
        if (!validText(instanceId)) return failure("invalid-input");
        const active = await coordinator(db, instanceId);
        if (!active.ok) return active;
        const [row] = await db<
          { coordinator_fence_token: bigint; stopped_commits: bigint | null }[]
        >`
          SELECT coordinator_fence_token, stopped_commits FROM public.recovery_run WHERE instance_id = ${instanceId}
        `;
        return success(
          row && {
            coordinatorFenceToken: Number(row.coordinator_fence_token),
            stoppedCommits:
              row.stopped_commits === null ? null : Number(row.stopped_commits),
          },
        );
      });
    },
    async readAuthorityGeneration(instanceId) {
      return bounded(async (_deadline, db) => {
        if (!validText(instanceId)) return failure("invalid-input");
        const active = await coordinator(db, instanceId);
        if (!active.ok) return active;
        const [row] = await db<{ latest: bigint | null }[]>`
          SELECT max(authority_generation) AS latest FROM public.authority_advance WHERE instance_id = ${instanceId}
        `;
        return success(row?.latest == null ? undefined : Number(row.latest));
      });
    },
    async advanceFence(input, advance) {
      const expected = { ...input };
      return bounded(async (deadline, db) => {
        if (!validAdvance(expected, advance)) return failure("invalid-input");
        const { instanceId, coordinatorFenceToken, recoveryEpoch } = expected;
        const restoring = advance !== "reconcile";
        const generation = restoring ? advance.authorityGeneration : null;
        const advanced = await write(db, deadline, async (query) => {
          const [row] = await query<{ result: string }[]>`
            SELECT public.recovery_advance_fence(
              ${instanceId}, ${coordinatorFenceToken}::bigint, ${recoveryEpoch}::bigint, ${generation}::bigint
            ) AS result
          `;
          return row?.result;
        });
        return advanced === "ok"
          ? success({
              instanceId,
              coordinatorFenceToken: coordinatorFenceToken + 1,
              recoveryEpoch: recoveryEpoch + Number(restoring),
            })
          : refusal(advanced);
      });
    },
  };
}
