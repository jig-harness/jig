import { failed, ok } from "../../shared/outcome.ts";
import { and, eq, isNull } from "../../shared/vendor/drizzle.mjs";
import { DRAIN_MS } from "../core/claim-operations.ts";
import { HOST_ID, repoSlug } from "../core/host-wire.ts";
import {
  observeOwnerUndo,
  pendingOwnerUndos,
  readOwnerUndo,
  sealOwnerUndo,
  startOwnerUndo,
} from "../core/owner-operations.ts";
import { DIRECTORY_PARTITION } from "../core/partitions.ts";
import { type HubDatabase, implement } from "./prepared.ts";
import { hubEnrollments, ownerUndoAcks, ownerUndos } from "./schema.ts";

function undoKey(partition: string, repository: string) {
  return and(
    eq(ownerUndos.partition, partition),
    eq(ownerUndos.repository, repository),
  );
}

function readUndo(db: HubDatabase, partition: string, repository: string) {
  return db
    .select()
    .from(ownerUndos)
    .where(undoKey(partition, repository))
    .prepare();
}

function undoOf(row: typeof ownerUndos.$inferSelect | undefined) {
  if (row === undefined) return null;
  const { designatedHost, proofExpiresAt, ...rest } = row;
  return {
    ...rest,
    ...(designatedHost === null ? {} : { designatedHost }),
    ...(proofExpiresAt === null ? {} : { proofExpiresAt }),
  };
}

const wrongDirectory = () =>
  failed(
    "refused",
    "owner undo acknowledgements sit in the enrollment directory",
  );

const startUndoImpl = implement(startOwnerUndo, (db, partition, input) => {
  if (partition !== DIRECTORY_PARTITION) return wrongDirectory();
  const {
    repository,
    token,
    generation,
    requestedAt,
    designatedHost,
    proofExpiresAt,
  } = input;
  if (
    repoSlug(repository) !== repository ||
    token.length === 0 ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    !Number.isSafeInteger(requestedAt) ||
    !validDesignation(designatedHost, proofExpiresAt)
  )
    return failed(
      "refused",
      "an owner undo needs a repository, token, generation and request time",
    );
  const replace = db
    .insert(ownerUndos)
    .values({ partition, ...input, state: "pending" })
    .onConflictDoUpdate({
      target: [ownerUndos.partition, ownerUndos.repository],
      set: {
        token,
        generation,
        requestedAt,
        designatedHost: designatedHost ?? null,
        proofExpiresAt: proofExpiresAt ?? null,
        state: "pending",
      },
    })
    .prepare();
  const clear = db
    .delete(ownerUndoAcks)
    .where(
      and(
        eq(ownerUndoAcks.partition, partition),
        eq(ownerUndoAcks.repository, repository),
      ),
    )
    .prepare();
  return ok({
    statements: [replace, clear],
    run: () => {
      replace.run();
      clear.run();
      return null;
    },
  });
});

function validDesignation(
  host: string | undefined,
  expiresAt: number | undefined,
): boolean {
  if (host === undefined) return expiresAt === undefined;
  return (
    HOST_ID.test(host) &&
    expiresAt !== undefined &&
    Number.isSafeInteger(expiresAt) &&
    expiresAt > 0
  );
}

const readUndoImpl = implement(
  readOwnerUndo,
  (db, partition, { repository }) => {
    if (partition !== DIRECTORY_PARTITION) return wrongDirectory();
    const read = readUndo(db, partition, repository);
    return ok({ statements: [read], run: () => undoOf(read.all()[0]) });
  },
);

const pendingUndosImpl = implement(pendingOwnerUndos, (db, partition) => {
  if (partition !== DIRECTORY_PARTITION) return wrongDirectory();
  const read = db
    .select()
    .from(ownerUndos)
    .where(
      and(eq(ownerUndos.partition, partition), eq(ownerUndos.state, "pending")),
    )
    .limit(500)
    .prepare();
  return ok({
    statements: [read],
    run: () => read.all().flatMap((row) => undoOf(row) ?? []),
  });
});

const observeUndoImpl = implement(observeOwnerUndo, (db, partition, input) => {
  if (partition !== DIRECTORY_PARTITION) return wrongDirectory();
  const { repository, token, host, now, state } = input;
  const read = readUndo(db, partition, repository);
  const cancel = db
    .update(ownerUndos)
    .set({ state: "cancelled" })
    .where(and(undoKey(partition, repository), eq(ownerUndos.token, token)))
    .prepare();
  const acknowledge = db
    .insert(ownerUndoAcks)
    .values({ partition, repository, host, acknowledgedAt: now })
    .onConflictDoNothing()
    .returning({ host: ownerUndoAcks.host })
    .prepare();
  const retract = db
    .delete(ownerUndoAcks)
    .where(
      and(
        eq(ownerUndoAcks.partition, partition),
        eq(ownerUndoAcks.repository, repository),
        eq(ownerUndoAcks.host, host),
      ),
    )
    .returning({ host: ownerUndoAcks.host })
    .prepare();
  const record =
    state === "claimed" ? cancel : state === "clean" ? acknowledge : retract;
  return ok({
    statements: [read, record],
    run: () => {
      const [undo] = read.all();
      if (
        undo?.token !== token ||
        undo.state !== "pending" ||
        now < undo.requestedAt
      )
        return false;
      if (state === "claimed") {
        cancel.run();
        return true;
      }
      return (state === "clean" ? acknowledge : retract).all().length > 0;
    },
  });
});

const sealUndoImpl = implement(
  sealOwnerUndo,
  (db, partition, { repository, token, now }) => {
    if (partition !== DIRECTORY_PARTITION) return wrongDirectory();
    const request = readUndo(db, partition, repository);
    const acknowledgements = db
      .select({ acknowledgedAt: ownerUndoAcks.acknowledgedAt })
      .from(hubEnrollments)
      .leftJoin(
        ownerUndoAcks,
        and(
          eq(ownerUndoAcks.partition, partition),
          eq(ownerUndoAcks.repository, repository),
          eq(ownerUndoAcks.host, hubEnrollments.host),
        ),
      )
      .where(
        and(
          eq(hubEnrollments.partition, partition),
          isNull(hubEnrollments.revokedAt),
        ),
      )
      .prepare();
    const seal = db
      .update(ownerUndos)
      .set({ state: "sealed" })
      .where(and(undoKey(partition, repository), eq(ownerUndos.token, token)))
      .prepare();
    // The durable disable can name a host missing from an older enrollment backup.
    const designated = db
      .select({
        acknowledgedAt: ownerUndoAcks.acknowledgedAt,
        enrolled: hubEnrollments.host,
      })
      .from(ownerUndos)
      .leftJoin(
        ownerUndoAcks,
        and(
          eq(ownerUndoAcks.partition, partition),
          eq(ownerUndoAcks.repository, repository),
          eq(ownerUndoAcks.host, ownerUndos.designatedHost),
        ),
      )
      .leftJoin(
        hubEnrollments,
        and(
          eq(hubEnrollments.partition, partition),
          eq(hubEnrollments.host, ownerUndos.designatedHost),
          isNull(hubEnrollments.revokedAt),
        ),
      )
      .where(undoKey(partition, repository))
      .prepare();
    return ok({
      statements: [request, acknowledgements, designated, seal],
      run: () => {
        const [undo] = request.all();
        if (undo?.token !== token) return "superseded";
        if (undo.state !== "pending") return undo.state;
        if (
          undo.designatedHost !== null &&
          !designationDrained(designated.get(), undo.proofExpiresAt, now)
        )
          return "waiting";
        const acks = acknowledgements.all();
        for (const { acknowledgedAt } of acks) {
          if (acknowledgedAt === null || now < acknowledgedAt + DRAIN_MS)
            return "waiting";
        }
        if (now < undo.requestedAt + DRAIN_MS) return "waiting";
        seal.run();
        return "sealed";
      },
    });
  },
);

function designationDrained(
  row: { acknowledgedAt: number | null; enrolled: string | null } | undefined,
  expiresAt: number | null,
  now: number,
): boolean {
  if (row === undefined) return false;
  if (row.acknowledgedAt !== null && now >= row.acknowledgedAt + DRAIN_MS)
    return true;
  return (
    row.enrolled === null && expiresAt !== null && now >= expiresAt + DRAIN_MS
  );
}

export const OWNER_UNDO_IMPLEMENTATIONS = [
  startUndoImpl,
  readUndoImpl,
  pendingUndosImpl,
  observeUndoImpl,
  sealUndoImpl,
] as const;
