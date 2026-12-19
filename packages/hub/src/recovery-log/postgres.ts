import { SQL } from "bun";
import {
  type CoordinatorRow,
  decodeFence,
  decodeHead,
  type EntryRow,
  failure,
  type HeadRow,
  matchesFence,
  success,
  validDigest,
  validateAppend,
  validFence,
  validTail,
  validText,
  verifyTail,
} from "./integrity.ts";
import type {
  RecoveryCoordinatorPort,
  RecoveryLogPort,
  RecoveryResult,
} from "./port.ts";

type PostgresOptions = {
  readonly timeoutMs?: number;
  readonly ca?: string | Bun.BunFile;
};
type Connection = { close(): Promise<void> };

class RecoveryLogConfigurationError extends Error {
  readonly code = "invalid-recovery-anchor-configuration";
}

const refusals = [
  "stale-fence",
  "checkpoint-mismatch",
  "unknown-head",
  "payload-missing",
  "payload-digest-mismatch",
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

function open(url: string | URL, options: PostgresOptions) {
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
  const timeoutMs = options.timeoutMs ?? 5_000;
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > 2_147_483_647
  ) {
    throw new RecoveryLogConfigurationError("Invalid recovery anchor timeout");
  }
  const db = new SQL(parsed, {
    username,
    password: () => password,
    database,
    connectionTimeout: Math.ceil(timeoutMs / 1_000),
    bigint: true,
    tls: verifyServer ? { rejectUnauthorized: true, ca: options.ca } : false,
  });

  async function bounded<T>(
    work: (signal: AbortSignal) => Promise<RecoveryResult<T>>,
  ): Promise<RecoveryResult<T>> {
    const deadline = new AbortController();
    const limit = Promise.withResolvers<RecoveryResult<T>>();
    const timer = setTimeout(() => {
      deadline.abort();
      limit.resolve(failure("unavailable"));
    }, timeoutMs);
    try {
      return await Promise.race([work(deadline.signal), limit.promise]);
    } catch {
      return failure("unavailable");
    } finally {
      clearTimeout(timer);
    }
  }

  const write = (
    deadline: AbortSignal,
    run: (query: Bun.TransactionSQL) => Promise<string | undefined>,
  ) =>
    db.begin("isolation level read committed", async (query) => {
      if (deadline.aborted) return undefined;
      await query`SET LOCAL synchronous_commit TO 'on'`;
      // Canceling PostgreSQL's commit wait can leave the mutation locally committed.
      await query`SET LOCAL statement_timeout TO '0'`;
      await query`SELECT set_config('lock_timeout', ${`${timeoutMs}ms`}, true)`;
      return deadline.aborted ? undefined : await run(query);
    });

  return { db, bounded, write, close: () => db.close({ timeout: 0 }) };
}

async function coordinator(db: SQL, instanceId: string) {
  const [row] = await db<CoordinatorRow[]>`
    SELECT instance_id, coordinator_fence_token, recovery_epoch
    FROM public.coordinator WHERE instance_id = ${instanceId} AND NOT pg_is_in_recovery()
  `;
  return decodeFence(row);
}

export function openPostgresRecoveryLog(
  url: string | URL,
  options: PostgresOptions = {},
): RecoveryLogPort & Connection {
  const { db, bounded, write, close } = open(url, options);
  return {
    close,
    async append(input) {
      return bounded(async (deadline) => {
        const request = { ...input };
        const invalid = validateAppend(request);
        if (invalid) return failure(invalid);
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

        const stored = await write(deadline, async (query) => {
          const [row] = await query<{ result: string }[]>`
            SELECT public.recovery_store_payload(
              ${instanceId}, ${coordinatorFenceToken}::bigint, ${recoveryEpoch}::bigint,
              ${payloadDigest}, ${new Uint8Array(payload)}::bytea
            ) AS result
          `;
          return row?.result;
        });
        if (stored !== "ok" || deadline.aborted) return refusal(stored);

        const digest = await write(deadline, async (query) => {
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
    async readTail(input) {
      return bounded((deadline) => {
        const request = { ...input, localHead: { ...input.localHead } };
        if (!validTail(request))
          return Promise.resolve(failure("invalid-input"));
        return db.begin(
          "isolation level repeatable read read only",
          async (query) => {
            if (deadline.aborted) return failure("unavailable");
            const { instanceId, partition } = request;
            const active = await coordinator(query, instanceId);
            if (!active) return failure("unknown-head");
            if (!matchesFence(active, request)) return failure("stale-fence");
            const [row] = await query<HeadRow[]>`
            SELECT seq, digest FROM public.anchor_head
            WHERE instance_id = ${instanceId} AND p = ${partition}
          `;
            const head = decodeHead(row);
            if (!head) return failure("unknown-head");
            if (request.localHead.seq > head.seq) return failure("local-ahead");
            const rows = await query<EntryRow[]>`
            SELECT entry.seq, entry.coordinator_fence_token, entry.prev_seq, entry.prev_digest,
              entry.entry_digest, entry.version, entry.op_id, entry.retry_key,
              entry.payload_digest, entry.decided_transition, payload.bytes
            FROM public.recovery_entry AS entry
            LEFT JOIN public.recovery_payload AS payload
              ON payload.instance_id = entry.instance_id AND payload.digest = entry.payload_digest
            WHERE entry.instance_id = ${instanceId} AND entry.p = ${partition}
            ORDER BY entry.seq
          `;
            return verifyTail(request, head, rows);
          },
        );
      });
    },
  };
}

export function openPostgresRecoveryCoordinator(
  url: string | URL,
  options: PostgresOptions = {},
): RecoveryCoordinatorPort & Connection {
  const { db, bounded, write, close } = open(url, options);
  return {
    close,
    async readCoordinator(instanceId) {
      return bounded(async () => {
        if (!validText(instanceId)) return failure("invalid-input");
        const active = await coordinator(db, instanceId);
        return active ? success(active) : failure("unknown-head");
      });
    },
    async advanceFence(input, reason) {
      return bounded(async (deadline) => {
        const expected = { ...input };
        if (
          !validFence(expected) ||
          (reason !== "reconcile" && reason !== "restore")
        ) {
          return failure("invalid-input");
        }
        const { instanceId, coordinatorFenceToken, recoveryEpoch } = expected;
        const restoring = reason === "restore";
        const advanced = await write(deadline, async (query) => {
          const [row] = await query<{ result: string }[]>`
            SELECT public.recovery_advance_fence(
              ${instanceId}, ${coordinatorFenceToken}::bigint, ${recoveryEpoch}::bigint, ${restoring}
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
