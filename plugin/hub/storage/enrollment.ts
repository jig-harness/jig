import { attempt, Defect, failed, ok } from "../../shared/outcome.ts";
import { and, eq, gt, isNull, sql } from "../../shared/vendor/drizzle.mjs";
import {
  admitJoin,
  approveJoin,
  authenticateHost,
  ensureIdentity,
  findJoin,
  getIdentity,
  listHosts,
  offerRotation,
  promoteHostCredential,
  openJoin,
  redeemJoin,
  revokeHost,
} from "../core/host-operations.ts";
import { asObject, readJoin, readScope } from "../core/host-wire.ts";
import { OWNER_EPOCH } from "../core/owner-proof.ts";
import {
  keepOwnerEpoch,
  readOwnerRecipient,
} from "../core/owner-operations.ts";
import { DIRECTORY_PARTITION } from "../core/partitions.ts";
import {
  type HubDatabase,
  implement,
  type PreparedStatement,
} from "./prepared.ts";
import {
  hubEnrollmentAudit,
  hubEnrollments,
  hubIdentity,
  hubJoinAttempts,
  hubJoins,
} from "./schema.ts";

const HOUR_MS = 60 * 60_000;
const JOIN_LIMIT = 10;
const APPROVAL_LIMIT = 5;

function activeJoin(partition: string, now: number) {
  return and(
    eq(hubJoins.partition, partition),
    gt(hubJoins.expiresAt, now),
    isNull(hubJoins.consumedAt),
    sql`${hubJoins.failures} < ${APPROVAL_LIMIT}`,
  );
}
function hostKey(partition: string, host: string) {
  return and(
    eq(hubEnrollments.partition, partition),
    eq(hubEnrollments.host, host),
  );
}
function parseStored<T>(
  cell: string,
  parse: (body: Record<string, unknown>) => T | null,
): T {
  const decoded = attempt(
    "invalid-enrollment",
    "a stored enrollment is not JSON",
    (): unknown => JSON.parse(cell),
  );
  if (!decoded.ok) throw new Defect("a stored enrollment is not JSON");
  const body = asObject(decoded.value);
  const value = body ? parse(body) : null;
  if (!value) throw new Defect("a stored enrollment has an invalid shape");
  return value;
}

function enrollment(row: typeof hubEnrollments.$inferSelect) {
  return {
    host: row.host,
    enrolledAt: row.enrolledAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    request: parseStored(row.request, readJoin),
    scope: parseStored(row.scope, readScope),
  };
}
function audit(
  partition: string,
  subject: string,
  event: string,
  actor: string,
  occurredAt: number,
  details: unknown,
) {
  return {
    partition,
    subject,
    event,
    actor,
    occurredAt,
    id: crypto.randomUUID(),
    details: JSON.stringify(details),
  };
}

function identityQuery(db: HubDatabase, partition: string) {
  return db
    .select({
      publicKey: hubIdentity.publicKey,
      privateKey: hubIdentity.privateKey,
    })
    .from(hubIdentity)
    .where(eq(hubIdentity.partition, partition))
    .prepare();
}

/** Append the audit event in the same transaction, only when the change applied. */
function auditedChange(
  db: HubDatabase,
  update: PreparedStatement & { get(): unknown },
  event: ReturnType<typeof audit>,
) {
  const trail = db.insert(hubEnrollmentAudit).values(event).prepare();
  return ok({
    statements: [update, trail],
    run: () => {
      if (update.get() === undefined) return false;
      trail.run();
      return true;
    },
  });
}

const CREDENTIAL_COLUMN = {
  host: hubEnrollments.credentialHash,
  watch: hubEnrollments.watchHash,
  pending: hubEnrollments.nextHash,
};

function credentialRead(
  db: HubDatabase,
  partition: string,
  hash: string,
  now: number,
  kind: keyof typeof CREDENTIAL_COLUMN,
) {
  const expiry =
    kind === "pending"
      ? hubEnrollments.nextExpiresAt
      : hubEnrollments.expiresAt;
  return db
    .select()
    .from(hubEnrollments)
    .where(
      and(
        eq(hubEnrollments.partition, partition),
        eq(CREDENTIAL_COLUMN[kind], hash),
        gt(expiry, now),
        isNull(hubEnrollments.revokedAt),
      ),
    )
    .prepare();
}

function authorized(
  row: typeof hubEnrollments.$inferSelect,
  kind: keyof typeof CREDENTIAL_COLUMN,
) {
  return { ...enrollment(row), kind, nextExpiresAt: row.nextExpiresAt };
}

export function enrollmentOperations() {
  return [
    implement(ensureIdentity, (db, partition, keys) => {
      const insert = db
        .insert(hubIdentity)
        .values({ partition, ...keys })
        .onConflictDoNothing()
        .prepare();
      const read = identityQuery(db, partition);
      return ok({
        statements: [insert, read],
        run: () => {
          insert.run();
          const keys = read.get();
          if (!keys) throw new Defect("hub identity was not stored");
          return keys;
        },
      });
    }),
    implement(getIdentity, (db, partition) => {
      const read = identityQuery(db, partition);
      return ok({ statements: [read], run: () => read.get() ?? null });
    }),
    implement(admitJoin, (db, partition, { address, id, now }) => {
      // The aggregate yields one row even when this address has never called.
      const take = db
        .insert(hubJoinAttempts)
        .select(
          db
            .select({
              partition: sql<string>`${partition}`.as("partition"),
              id: sql<string>`${id}`.as("id"),
              address: sql<string>`${address}`.as("address"),
              receivedAt: sql<number>`count(*) * 0 + ${now}`.as("received_at"),
            })
            .from(hubJoinAttempts)
            .where(
              and(
                eq(hubJoinAttempts.partition, partition),
                eq(hubJoinAttempts.address, address),
                gt(hubJoinAttempts.receivedAt, now - HOUR_MS),
              ),
            )
            .having(sql`count(*) < ${JOIN_LIMIT}`),
        )
        .returning({
          id: hubJoinAttempts.id,
        })
        .prepare();
      return ok({ statements: [take], run: () => take.all().length > 0 });
    }),
    implement(
      openJoin,
      (db, partition, { code, pollHash, address, request, expiresAt }) => {
        const insert = db
          .insert(hubJoins)
          .values({
            partition,
            code,
            pollHash,
            address,
            request: JSON.stringify(request),
            expiresAt,
            failures: 0,
          })
          .onConflictDoNothing()
          .returning({ code: hubJoins.code })
          .prepare();
        return ok({ statements: [insert], run: () => insert.all().length > 0 });
      },
    ),
    implement(findJoin, (db, partition, input) => {
      const read = db
        .select()
        .from(hubJoins)
        .where(
          and(
            activeJoin(partition, input.now),
            "code" in input
              ? eq(hubJoins.code, input.code)
              : eq(hubJoins.pollHash, input.pollHash),
          ),
        )
        .prepare();
      return ok({
        statements: [read],
        run: () => {
          const row = read.get();
          return row
            ? {
                code: row.code,
                address: row.address,
                expiresAt: row.expiresAt,
                failures: row.failures,
                grant: row.grant === "" ? null : row.grant,
                refused: row.grant === "",
                request: parseStored(row.request, readJoin),
              }
            : null;
        },
      });
    }),
    implement(
      approveJoin,
      (
        db,
        partition,
        { code, now, actor, grant, refused, scope, fingerprint },
      ) => {
        const update = db
          .update(hubJoins)
          .set(
            refused
              ? { grant: "" }
              : grant === null
                ? { failures: sql`${hubJoins.failures} + 1` }
                : { grant },
          )
          .where(
            and(
              activeJoin(partition, now),
              eq(hubJoins.code, code),
              isNull(hubJoins.grant),
            ),
          )
          .returning({ code: hubJoins.code })
          .prepare();
        return auditedChange(
          db,
          update,
          audit(
            partition,
            code,
            grant === null ? "approval-refused" : "approved",
            actor,
            now,
            { ...scope, fingerprint },
          ),
        );
      },
    ),
    implement(redeemJoin, (db, partition, input) => {
      const {
        code,
        now,
        grant,
        host,
        request,
        scope,
        credentialHash,
        watchHash,
        expiresAt,
      } = input;
      const consume = db
        .update(hubJoins)
        .set({ consumedAt: now, grant: null })
        .where(
          and(
            activeJoin(partition, now),
            eq(hubJoins.code, code),
            eq(hubJoins.grant, grant),
          ),
        )
        .returning({ code: hubJoins.code })
        .prepare();
      const record = {
        request: JSON.stringify(request),
        scope: JSON.stringify(scope),
        credentialHash,
        watchHash,
        expiresAt,
        enrolledAt: now,
        nextHash: null,
        nextExpiresAt: null,
        revokedAt: null,
      };
      const save = db
        .insert(hubEnrollments)
        .values({ partition, host, ...record })
        .onConflictDoUpdate({
          target: [hubEnrollments.partition, hubEnrollments.host],
          set: record,
        })
        .prepare();
      const trail = db
        .insert(hubEnrollmentAudit)
        .values(audit(partition, host, "enrolled", host, now, { code, scope }))
        .prepare();
      return ok({
        statements: [consume, save, trail],
        run: () => {
          if (consume.all().length === 0) return false;
          save.run();
          trail.run();
          return true;
        },
      });
    }),
    implement(authenticateHost, (db, partition, { hash, now }) => {
      const current = credentialRead(db, partition, hash, now, "host");
      const watch = credentialRead(db, partition, hash, now, "watch");
      const pending = credentialRead(db, partition, hash, now, "pending");
      return ok({
        statements: [current, watch, pending],
        run: () => {
          const row = current.get() ?? watch.get() ?? pending.get();
          if (!row) return null;
          const kind =
            row.nextHash === hash
              ? ("pending" as const)
              : row.watchHash === hash
                ? ("watch" as const)
                : ("host" as const);
          return authorized(row, kind);
        },
      });
    }),
    implement(promoteHostCredential, (db, partition, { hash, now }) => {
      const promoted = db
        .update(hubEnrollments)
        .set({
          credentialHash: hash,
          expiresAt: sql<number>`${hubEnrollments.nextExpiresAt}`,
          nextHash: null,
          nextExpiresAt: null,
        })
        .where(
          and(
            eq(hubEnrollments.partition, partition),
            eq(hubEnrollments.nextHash, hash),
            gt(hubEnrollments.nextExpiresAt, now),
            isNull(hubEnrollments.revokedAt),
          ),
        )
        .returning()
        .prepare();
      const credential = and(
        eq(hubEnrollments.partition, partition),
        eq(hubEnrollments.credentialHash, hash),
      );
      const log = db
        .insert(hubEnrollmentAudit)
        .select(
          db
            .select({
              partition: sql<string>`${partition}`.as("partition"),
              id: sql<string>`${crypto.randomUUID()}`.as("id"),
              subject: sql<string>`${hubEnrollments.host}`.as("subject"),
              event: sql<string>`'rotated'`.as("event"),
              actor: sql<string>`${hubEnrollments.host}`.as("actor"),
              details: sql<string>`'{}'`.as("details"),
              occurredAt: sql<number>`${now}`.as("occurred_at"),
            })
            .from(hubEnrollments)
            .where(credential),
        )
        .prepare();
      const current = credentialRead(db, partition, hash, now, "host");
      return ok({
        statements: [promoted, log, current],
        run: () => {
          const rotated = promoted.get();
          if (rotated) log.run();
          // Another request may have promoted the same credential first.
          const row = rotated ?? current.get();
          return row ? authorized(row, "host") : null;
        },
      });
    }),
    implement(
      offerRotation,
      (db, partition, { host, currentHash, nextHash, expiresAt, now }) => {
        const update = db
          .update(hubEnrollments)
          .set({
            nextHash,
            nextExpiresAt: sql<number>`coalesce(${hubEnrollments.nextExpiresAt}, ${expiresAt})`,
          })
          .where(
            and(
              hostKey(partition, host),
              eq(hubEnrollments.credentialHash, currentHash),
              isNull(hubEnrollments.revokedAt),
              gt(hubEnrollments.expiresAt, now),
            ),
          )
          .returning({ expiresAt: hubEnrollments.nextExpiresAt })
          .prepare();
        return ok({
          statements: [update],
          run: () => update.get()?.expiresAt ?? null,
        });
      },
    ),
    implement(revokeHost, (db, partition, { host, actor, now }) => {
      const update = db
        .update(hubEnrollments)
        .set({ revokedAt: now })
        .where(and(hostKey(partition, host), isNull(hubEnrollments.revokedAt)))
        .returning({ host: hubEnrollments.host })
        .prepare();
      return auditedChange(
        db,
        update,
        audit(partition, host, "revoked", actor, now, {}),
      );
    }),
    implement(listHosts, (db, partition) => {
      const read = db
        .select()
        .from(hubEnrollments)
        .where(eq(hubEnrollments.partition, partition))
        .orderBy(hubEnrollments.host)
        .prepare();
      return ok({ statements: [read], run: () => read.all().map(enrollment) });
    }),
    implement(keepOwnerEpoch, (db, partition, { host, epoch }) => {
      if (partition !== DIRECTORY_PARTITION || !OWNER_EPOCH.test(epoch))
        return failed(
          "refused",
          "an owner release epoch belongs to an enrollment",
        );
      const keep = db
        .update(hubEnrollments)
        .set({ ownerEpoch: epoch })
        .where(and(hostKey(partition, host), isNull(hubEnrollments.revokedAt)))
        .prepare();
      return ok({
        statements: [keep],
        run: () => {
          keep.run();
          return null;
        },
      });
    }),
    implement(
      readOwnerRecipient,
      (db, partition, { host, repository, now }) => {
        if (partition !== DIRECTORY_PARTITION)
          return failed(
            "refused",
            "owner release recipients sit in the enrollment directory",
          );
        const read = db
          .select()
          .from(hubEnrollments)
          .where(
            and(
              hostKey(partition, host),
              isNull(hubEnrollments.revokedAt),
              gt(hubEnrollments.expiresAt, now),
            ),
          )
          .prepare();
        return ok({
          statements: [read],
          run: () => {
            const row = read.get();
            if (row === undefined || row.ownerEpoch === null) return null;
            const { request, scope } = enrollment(row);
            if (
              !scope.repositories.includes(repository) ||
              request.machineId === ""
            )
              return null;
            return {
              machineId: request.machineId,
              epoch: row.ownerEpoch,
              credentialHash: row.credentialHash,
              watchHash: row.watchHash,
              expiresAt: row.expiresAt,
            };
          },
        });
      },
    ),
  ];
}
